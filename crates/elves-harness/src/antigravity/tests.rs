use super::*;

fn discovery_entry(native_id: &str, updated_at: &str) -> Value {
    json!({"sessionId": native_id, "cwd": "/work/project",
        "title": "原生标题", "updatedAt": updated_at})
}

fn edited_discovery_store(config: &EnvConfig) -> SavedStore {
    let mut saved = SavedStore::default();
    assert!(Antigravity::merge_discovered_session(&mut saved, config,
        &discovery_entry("before-edit", "2026-11-30T01:00:00Z"), &json!({})));
    let c = saved.conversations.get_mut("antigravity-before-edit").unwrap();
    c.native_id = "after-edit".into();
    c.title = "保留用户标题".into();
    c.pinned = true;
    c.permission_mode = Some("bypassPermissions".into());
    c.active_turn_id = Some("managed-turn".into());
    c.turns = vec![json!({"id":"managed-turn","status":"inProgress",
        "items":[{"id":"kept","type":"userMessage"}],"_agyInheritedHistory":true})].into();
    saved
}

#[test]
fn agy_discovery_reuses_edited_identity_without_reimporting_or_resetting_state() {
    let config = EnvConfig::default();
    let mut saved = edited_discovery_store(&config);
    let turns = saved.conversations["antigravity-before-edit"].turns.clone();
    let entry = discovery_entry("after-edit", "2026-11-30T02:00:00Z");
    assert!(Antigravity::merge_discovered_session(&mut saved, &config, &entry, &json!({})));
    assert_eq!(saved.conversations.len(), 1, "原生 ID 更换后仍只有原 Elves 会话");
    let c = &saved.conversations["antigravity-before-edit"];
    assert_eq!(c.native_id, "after-edit");
    assert_eq!(c.title, "保留用户标题");
    assert!(c.pinned);
    assert_eq!(c.permission_mode.as_deref(), Some("bypassPermissions"));
    assert_eq!(c.active_turn_id.as_deref(), Some("managed-turn"));
    assert_eq!(c.turns, turns);
    assert!(!Antigravity::merge_discovered_session(&mut saved, &config, &entry, &json!({})));
    let mut restored: SavedStore = serde_json::from_value(serde_json::to_value(&saved).unwrap()).unwrap();
    assert!(!Antigravity::merge_discovered_session(&mut restored, &config, &entry, &json!({})));
    assert_eq!(restored.conversations.len(), 1, "重读持久化身份后仍不能重复导入");
}

#[test]
fn agy_discovery_old_native_entry_cannot_update_rebound_record() {
    let config = EnvConfig::default();
    let mut saved = edited_discovery_store(&config);
    let before = serde_json::to_value(&saved).unwrap();
    assert!(!Antigravity::merge_discovered_session(&mut saved, &config,
        &discovery_entry("before-edit", "2026-11-30T03:00:00Z"), &json!({})));
    assert_eq!(serde_json::to_value(&saved).unwrap(), before);
}

#[test]
fn agy_discovery_native_identity_is_scoped_to_instance_not_executable() {
    let config = EnvConfig::default();
    let mut saved = edited_discovery_store(&config);
    let entry = discovery_entry("after-edit", "2026-11-30T02:00:00Z");
    let moved_cli = EnvConfig { executable: "another-agy-executable".into(), ..config.clone() };
    assert!(Antigravity::merge_discovered_session(&mut saved, &moved_cli, &entry, &json!({})));
    assert_eq!(saved.conversations.len(), 1, "同一实例升级 CLI 不改变会话身份");
    let wsl = EnvConfig {
        distribution: "isolated-wsl".into(), user: "tester".into(), executable: "/bin/agy".into(),
    };
    assert!(Antigravity::merge_discovered_session(&mut saved, &wsl, &entry, &json!({})));
    assert_eq!(saved.conversations.len(), 2, "其他实例的同名原生 ID 不得合并进本机");
    assert_eq!(saved.conversations["antigravity-before-edit"].config, config);
    assert_eq!(saved.conversations["antigravity-after-edit"].config, wsl);
    let before = serde_json::to_value(&saved).unwrap();
    assert!(!Antigravity::merge_discovered_session(&mut saved, &wsl,
        &discovery_entry("before-edit", "2026-11-30T03:00:00Z"), &json!({})));
    assert_eq!(serde_json::to_value(&saved).unwrap(), before, "内部 ID 冲突时不能更新其他实例");
}

#[test]
fn agy_discovery_does_not_revive_removed_alias_or_override_live_binding() {
    let config = EnvConfig::default();
    let mut saved = edited_discovery_store(&config);
    let entry = discovery_entry("after-edit", "2026-11-30T02:00:00Z");
    saved.conversations.get_mut("antigravity-before-edit").unwrap().deleted = true;
    let before = serde_json::to_value(&saved).unwrap();
    assert!(!Antigravity::merge_discovered_session(&mut saved, &config, &entry, &json!({})));
    assert_eq!(serde_json::to_value(&saved).unwrap(), before);
    let mut removed = saved.conversations["antigravity-before-edit"].clone();
    removed.id = "antigravity-after-edit".into();
    saved.conversations.insert(removed.id.clone(), removed);
    saved.conversations.get_mut("antigravity-before-edit").unwrap().deleted = false;
    assert!(Antigravity::merge_discovered_session(&mut saved, &config, &entry, &json!({})));
    assert_eq!(saved.conversations.len(), 2);
    assert!(saved.conversations["antigravity-after-edit"].deleted);
    assert!(!saved.conversations["antigravity-before-edit"].deleted);
    assert_eq!(saved.conversations["antigravity-before-edit"].title, "保留用户标题");
}

#[test]
fn agy_metrics_same_text_next_day_and_corrected_transcript_do_not_keep_stale_total() {
    let mut saved = vec![json!({"id":"managed","turnStartedAtMs":1000,
        "items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}],
        "_acpUsage":{"source":"transcript","totalTokens":900}})];
    let mut native = json!({"id":"agy-local-turn-0","turnStartedAtMs":86_401_000,
        "_metricsUserHash":crate::hash("继续"),
        "_acpUsage":{"inputTokens":10,"uncachedInputTokens":10,"cachedReadTokens":0,
            "outputTokens":1,"totalTokens":11,"source":"transcript"}});
    sync_turn_usage_from_transcript(&mut saved, &[native.clone()]);
    assert_eq!(saved[0]["_acpUsage"]["totalTokens"], 900, "隔天同文不能匹配旧轮");
    native["turnStartedAtMs"] = json!(1000);
    sync_turn_usage_from_transcript(&mut saved, &[native.clone()]);
    assert_eq!(saved[0]["_acpUsage"]["totalTokens"], 11, "同身份原生补正可以降低错误累计");
    saved[0]["_acpUsage"] = json!({"totalTokens":900});
    sync_turn_usage_from_transcript(&mut saved, &[native.clone()]);
    assert_eq!(saved[0]["_acpUsage"]["totalTokens"], 11, "无来源范围的旧存量数字也不能压住补正");
    saved[0]["status"] = json!("inProgress");
    saved[0]["_acpUsage"] = json!({"totalTokens":900,"source":"usage-update"});
    sync_turn_usage_from_transcript(&mut saved, &[native]);
    assert_eq!(saved[0]["_acpUsage"]["totalTokens"], 11, "单次通知不能冒充整轮累计");
}

#[tokio::test]
async fn agy_metrics_complete_native_branch_overrides_unmatched_old_totals_and_missing_source_is_unknown() {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let logs = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    let rows = [
        json!({"type":"USER_INPUT","step_index":0,"created_at":"1970-01-01T00:00:01Z","content":"新分支"}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"created_at":"1970-01-01T00:00:02Z",
            "input_tokens":10,"cache_read_tokens":0,"output_tokens":1}),
    ];
    std::fs::write(logs.join("transcript_full.jsonl"), format!("{}\n", rows.map(|r| r.to_string()).join("\n"))).unwrap();
    let mut c = ag.conversation("antigravity-audit").await.unwrap();
    c.turns = vec![json!({"id":"old","turnStartedAtMs":1000,
        "items":[{"type":"userMessage","content":[{"type":"text","text":"旧分支"}]}],
        "_acpUsage":{"inputTokens":800,"cachedReadTokens":0,"outputTokens":100,"totalTokens":900}})].into();
    let metrics = ag.session_metrics_from_root(c.clone(), Some(dir.path().to_owned())).await.unwrap();
    assert_eq!(metrics["totalTokens"], 11, "完整有效分支不能被旧分支更大总数压住");
    assert_ne!(metrics["totalIncomplete"], true);
    let missing = ag.session_metrics_from_root(c, None).await.unwrap();
    assert!(missing["totalTokens"].is_null(), "无原生覆盖证据时不把托管数字冒充会话全量");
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
    assert!(saved[1]["_acpUsage"].is_null(), "迟到的上一轮日志不能填进本轮");
}

#[test]
fn token_001_rewound_resets_observed_step_and_reconciled_handles_empty_native_and_wsl_clock_lag() {
    // 1. retire_rewound_turns 回退时必须清空 observed_usage_step，避免新分支步号倒退被忽略。
    let mut conv = edited_discovery_store(&EnvConfig::default())
        .conversations
        .remove("antigravity-before-edit")
        .unwrap();
    conv.observed_usage_step = Some(9);
    conv.turns = vec![
        json!({"id":"t0","turnStartedAtMs":1000,"items":[{"type":"userMessage","content":[{"type":"text","text":"Q0"}]}]}),
        json!({"id":"t1","turnStartedAtMs":2000,"items":[{"type":"userMessage","content":[{"type":"text","text":"Q1"}]}]}),
    ]
    .into();
    let active = vec![json!({"id":"agy-local-turn-0","turnStartedAtMs":1000,"items":[{"type":"userMessage","content":[{"type":"text","text":"Q0"}]}]})];
    let rewound = vec![json!({"id":"agy-local-turn-1","turnStartedAtMs":2000,"items":[{"type":"userMessage","content":[{"type":"text","text":"Q1"}]}]})];
    assert!(conv.retire_rewound_turns(&active, &rewound));
    assert_eq!(
        conv.observed_usage_step, None,
        "原生回退清空后续轮次后必须重置 observed_usage_step"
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
    let snapshot = transcript_metrics::Snapshot {
        request_steps: Default::default(),
        turns: vec![json!({
            "id": "agy-local-turn-0",
            // 比宿主机 turnStartedAtMs 早 2 秒（模拟 WSL 时钟偏移）
            "turnStartedAtMs": 98_000,
            "_metricsUserHash": crate::hash("wsl clock test"),
            "_acpUsage": null
        })],
        checkpoints: Vec::new(),
        usage: Value::Null,
        unassigned_usage: Value::Null,
        last_context_usage: None,
        complete: true,
    };
    let reconciled = reconciled_session_usage(&saved_turns, &snapshot);
    assert_eq!(
        reconciled["totalTokens"], 350,
        "原生空轮且 WSL 时钟早 2s 时应能匹配并带出托管 PromptResponse 用量"
    );

    // 超出 10s 负向容差（如早 20s）不得误匹配历史轮。
    let too_old = transcript_metrics::Snapshot {
        request_steps: Default::default(),
        turns: vec![json!({
            "id": "agy-local-turn-0",
            "turnStartedAtMs": 80_000,
            "_metricsUserHash": crate::hash("wsl clock test"),
            "_acpUsage": {"totalTokens": 999, "source": "transcript"}
        })],
        checkpoints: Vec::new(),
        usage: Value::Null,
        unassigned_usage: Value::Null,
        last_context_usage: None,
        complete: true,
    };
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
        "_metricsUserHash": crate::hash("继续"),
        "_acpUsage": {
            "inputTokens": 4500, "uncachedInputTokens": 4500, "cachedReadTokens": 0,
            "outputTokens": 500, "totalTokens": 5000, "source": "transcript"
        }
    })];
    sync_turn_usage_from_transcript(&mut two_same, &first_native);
    assert_eq!(two_same[0]["_acpUsage"]["totalTokens"], 5000, "第 1 轮必须拿到 5000");
    assert_eq!(two_same[1]["_acpUsage"]["totalTokens"], 300, "第 2 轮不得抢占第 1 轮用量");
    let snap_two = transcript_metrics::Snapshot {
        request_steps: Default::default(),
        turns: first_native,
        checkpoints: Vec::new(),
        usage: Value::Null,
        unassigned_usage: Value::Null,
        last_context_usage: None,
        complete: true,
    };
    let combined_two = reconciled_session_usage(&two_same, &snap_two);
    assert_eq!(combined_two["totalTokens"], 5000, "第 2 轮不得通过错配把第 1 轮 5000 覆盖成 300");

    // 4. WSL -2s 时钟滞后下 5 秒内连发两轮同文（98s 与 103s 对应 100s 与 105s）：
    //    必须一对一精准归属第 1 轮与第 2 轮，不得将两轮合并进第 1 轮或吞掉第 2 轮。
    let mut wsl_two = vec![
        json!({"id":"w1","turnStartedAtMs":100_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}]}),
        json!({"id":"w2","turnStartedAtMs":105_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}]}),
    ];
    let wsl_native = vec![
        json!({"id":"n0","turnStartedAtMs":98_000,"_metricsUserHash":crate::hash("继续"),
            "_acpUsage":{"inputTokens":4500,"uncachedInputTokens":4500,"cachedReadTokens":0,"outputTokens":500,"totalTokens":5000,"source":"transcript"}}),
        json!({"id":"n1","turnStartedAtMs":103_000,"_metricsUserHash":crate::hash("继续"),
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
        json!({"id":"ne0","turnStartedAtMs":98_000,"_metricsUserHash":crate::hash("继续"),"_acpUsage":null}),
        json!({"id":"ne1","turnStartedAtMs":103_000,"_metricsUserHash":crate::hash("继续"),
            "_acpUsage":{"inputTokens":250,"uncachedInputTokens":250,"cachedReadTokens":0,"outputTokens":50,"totalTokens":300,"source":"transcript"}}),
    ];
    sync_turn_usage_from_transcript(&mut wsl_empty_then_retry, &wsl_empty_native);
    assert!(wsl_empty_then_retry[0]["_acpUsage"].is_null(), "第 2 轮用量不得串账进空用量第 1 轮");
    assert_eq!(wsl_empty_then_retry[1]["_acpUsage"]["totalTokens"], 300);

    // 5. 负向容差不得越过前序不同文本轮次吸附早于前序轮的旧原生记录；且后续 turnStartedAtMs == 0 不封杀前序轮。
    let saved_with_prev = vec![
        json!({"id":"p0","turnStartedAtMs":100_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"问题A"}]}]}),
        json!({"id":"p1","status":"inProgress","turnStartedAtMs":105_000,"items":[{"type":"userMessage","content":[{"type":"text","text":"继续"}]}],
            "_acpUsage":{"inputTokens":250,"uncachedInputTokens":250,"cachedReadTokens":0,"outputTokens":50,"totalTokens":300,"source":"prompt","promptScope":"single","turnId":"p1"}}),
        json!({"id":"p2","turnStartedAtMs":0,"items":[{"type":"userMessage","content":[{"type":"text","text":"无时间戳轮"}]}]}),
    ];
    let snap_prev = transcript_metrics::Snapshot {
        request_steps: Default::default(),
        turns: vec![
            json!({"id":"n-old","turnStartedAtMs":97_000,"_metricsUserHash":crate::hash("继续"),
                "_acpUsage":{"inputTokens":4500,"uncachedInputTokens":4500,"cachedReadTokens":0,"outputTokens":500,"totalTokens":5000,"source":"transcript"}}),
            json!({"id":"n-a","turnStartedAtMs":100_000,"_metricsUserHash":crate::hash("问题A"),
                "_acpUsage":{"inputTokens":90,"uncachedInputTokens":90,"cachedReadTokens":0,"outputTokens":10,"totalTokens":100,"source":"transcript"}}),
            json!({"id":"n-b","turnStartedAtMs":105_000,"_metricsUserHash":crate::hash("继续"),
                "_acpUsage":{"inputTokens":250,"uncachedInputTokens":250,"cachedReadTokens":0,"outputTokens":50,"totalTokens":300,"source":"transcript"}}),
        ],
        checkpoints: Vec::new(),
        usage: Value::Null,
        unassigned_usage: Value::Null,
        last_context_usage: None,
        complete: true,
    };
    let combined_prev = reconciled_session_usage(&saved_with_prev, &snap_prev);
    assert_eq!(combined_prev["totalTokens"], 5400, "97s 旧记录不得越过 100s 前序轮被 105s 吞掉，且 0 时间戳后继轮不得封杀 105s");
}

#[tokio::test]
async fn background_task_records_read_native_identity_without_replacing_managed_history() {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let id = "antigravity-audit";
    let logs = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    let path = logs.join("transcript_full.jsonl");
    let rows = [
        json!({"type":"USER_INPUT","step_index":0,"content":"测试"}),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":1,
            "tool_calls":[{"name":"run_command","args":{"CommandLine":"test"}}]}),
        json!({"type":"GENERIC","source":"MODEL","status":"RUNNING","step_index":2,
            "content":"Tool is running as a background task with task id: audit/task-2"}),
        json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE","step_index":3,
            "content":"The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T01:00:05Z sender=audit/task-2 priority=MESSAGE_PRIORITY_LOW content=Task id \"audit/task-2\" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>"}),
    ];
    std::fs::write(&path, rows.map(|row| row.to_string()).join("\n")).unwrap();
    let before = ag.conversation(id).await.unwrap();
    let view = ag.task_records_from_root(id, &before, dir.path().to_owned(), None).await.unwrap();
    assert_eq!(view["records"].as_array().unwrap().len(), 1);
    assert_eq!(view["records"][0]["id"], "audit/task-2");
    assert_eq!(view["records"][0]["status"], "cancelled");
    let detail = ag.task_records_from_root(id, &before, dir.path().to_owned(), Some("audit/task-2")).await.unwrap();
    assert_eq!(detail["task"]["command"], "test");
    assert_eq!(detail["task"]["canStop"], false);
    let foreign = ag.task_records_from_root(id, &before, dir.path().to_owned(), Some("other/task-2")).await.unwrap();
    assert!(foreign["task"].is_null());
    assert_eq!(ag.conversation(id).await.unwrap().turns, before.turns);
    let mut stale = before.clone();
    stale.edit_history_head.push_str("-old");
    assert!(ag.task_records_from_root(id, &stale, dir.path().to_owned(), None).await.is_err());
    std::fs::remove_file(&path).unwrap();
    assert!(ag.task_records_from_root(id, &before, dir.path().to_owned(), None).await.is_err(),
        "读取失败不能变成空任务列表");
    rt.client.close().await;
}

#[tokio::test]
async fn automatic_checkpoint_live_projection_is_scoped_idempotent_and_survives_reread() {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let id = "antigravity-audit";
    let logs = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    let path = logs.join("transcript_full.jsonl");
    let rows = [
        json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":0,"created_at":"1970-01-01T00:00:02Z","content":"检查"}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"created_at":"1970-01-01T00:00:03Z","content":"before"}),
        json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":2,"created_at":"1970-01-01T00:00:04Z"}),
        json!({"type":"PLANNER_RESPONSE","step_index":3,"created_at":"1970-01-01T00:00:05Z","content":"after"}),
    ];
    std::fs::write(&path, format!("{}\n",rows.map(|r| r.to_string()).join("\n"))).unwrap();
    let raw = json!([
        {"type":"userMessage","id":"input","sentAtMs":2090,"content":[{"type":"text","text":"检查"}]},
        {"type":"commandExecution","id":"tool","startedAtMs":3012},
        {"type":"agentMessage","id":"reply","startedAtMs":5488,"text":"after","status":"inProgress"}]);
    {
        let mut held = ag.saved.lock().await;
        let c = held.conversations.get_mut(id).unwrap();
        c.active_turn_id = Some("agy-turn-test".into());
        c.turns[0] = json!({"id":"agy-turn-test","status":"inProgress","turnStartedAtMs":2090,"items":raw});
    }
    let evidence = transcript_metrics::read(dir.path(),"audit").unwrap().unwrap();
    let mut sample = ag.conversation(id).await.unwrap();
    let updates = sample.observe_checkpoints(&evidence.checkpoints).unwrap();
    assert_eq!(updates.len(),1);
    assert_eq!(updates[0]["turnId"],"agy-turn-test");
    assert_eq!(updates[0]["item"]["beforeItemId"],"reply");
    assert_eq!(updates[0]["item"]["completed"],true);
    assert_eq!(updates[0]["item"]["durationMs"], 1_000);
    assert_eq!(updates[0]["item"]["compactionDurationSource"], "calculated");
    assert!(serde_json::to_vec(&updates).unwrap().len() < 1024);
    assert!(sample.observe_checkpoints(&evidence.checkpoints).is_none());
    for _ in 0..2 {
        ag.session_metrics_from_root(ag.conversation(id).await.unwrap(),Some(dir.path().to_owned())).await.unwrap();
    }
    let c = ag.conversation(id).await.unwrap();
    assert_eq!(c.turns[0]["items"],raw, "侧带标记不能拆开正在流式更新的回复");
    let shown = c.displayed_turn(&c.turns[0]);
    assert!(shown.get("_agyCheckpoints").is_none());
    assert_eq!(shown["items"].as_array().unwrap().len(),4);
    assert_eq!(shown["items"][2]["source"],"automatic");
    assert_eq!(shown["items"][2]["beforeItemId"],"reply");
    let snapshot = transcript_metrics::read_file(&path).unwrap();
    let mut external = c.clone();
    external.discovered = true;
    external.turns.clear();
    assert_eq!(external.observe_checkpoints(&snapshot.checkpoints), Some(vec![]), "无锚点的外部会话仍补读");
    assert!(external.observe_checkpoints(&snapshot.checkpoints).is_none(), "同一检查点不重复刷新");
    assert!(external.turns.is_empty(), "外部会话等待所属原生历史，不在当前页猜造一轮");
    let mut ambiguous = vec![c.turns[0].clone(),c.turns[0].clone()];
    for t in &mut ambiguous {t.as_object_mut().unwrap().remove("_agyCheckpoints");}
    assert!(!checkpoints::merge(&mut ambiguous,&snapshot.checkpoints));
    assert!(checkpoints::recent_updates(&mut ambiguous,&snapshot.checkpoints).is_empty());
    let mut wrong = ambiguous.remove(0);
    wrong["items"][0]["content"][0]["text"] = json!("别的输入");
    assert!(!checkpoints::merge(std::slice::from_mut(&mut wrong),&snapshot.checkpoints));
    // 旧转录缓存长度/时间完全相同但投影版本落后时，重新读取；不需要改动原生文件。
    let (_,mtime,len) = local_store::find_local_transcript_file(dir.path(),"audit").unwrap();
    {
        let mut held = ag.saved.lock().await;
        let c = held.conversations.get_mut(id).unwrap();
        c.active_turn_id=None; c.discovered=true;
        c.turns=vec![json!({"id":"agy-local-turn-0","items":[],"status":"completed"})].into();
        c.local_transcript_mtime_ms=mtime; c.local_transcript_len=len;
    }
    ag.sync_local_transcript_from_root(id,ag.conversation(id).await.unwrap(),dir.path().to_owned()).await;
    let c=ag.conversation(id).await.unwrap();
    assert_eq!(c.turns.len(),1);
    assert_eq!(c.displayed_turn(&c.turns[0])["items"][2]["source"],"automatic");
    assert_eq!(c.displayed_turn(&c.turns[0])["items"][2]["durationMs"], 1_000);
    assert_eq!(Antigravity::new(dir.path()).unwrap().conversation(id).await.unwrap().turns,c.turns);
    rt.client.close().await;
}

#[tokio::test]
async fn automatic_checkpoint_uses_acp_observation_before_next_step_flushes() {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let id = "antigravity-audit";
    let logs = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    let path = logs.join("transcript_full.jsonl");
    let rows = [
        json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":0,"created_at":"1970-01-01T00:00:02Z","content":"继续"}),
        json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":2,"created_at":"1970-01-01T00:00:04Z","input_tokens":500000,"cache_read_tokens":16524,"output_tokens":4894}),
    ];
    std::fs::write(
        &path,
        format!(
            "{}\n",
            rows.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n")
        ),
    )
    .unwrap();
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
    let evidence = transcript_metrics::read(dir.path(), "audit").unwrap().unwrap();
    let mut sample = ag.conversation(id).await.unwrap();
    let updates = sample.observe_checkpoints(&evidence.checkpoints).unwrap();
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["item"]["durationMs"], 49_000);
    assert_eq!(updates[0]["item"]["compactionDurationSource"], "calculated");
    assert!(sample.observe_checkpoints(&evidence.checkpoints).is_none());

    // 下一步 PLANNER_RESPONSE 刷盘后计算结果与 ACP 观测一致，且补齐推定型号。
    let flushed = [
        rows[0].clone(),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","step_index":1,"created_at":"1970-01-01T00:00:03Z","model":"gemini-4-neon","content":"a"}),
        rows[1].clone(),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","step_index":3,"created_at":"1970-01-01T00:00:53Z","model":"gemini-4-neon","content":"b"}),
    ];
    std::fs::write(&path, format!("{}\n", flushed.map(|r| r.to_string()).join("\n"))).unwrap();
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
        assert_eq!(c.turns[1]["items"][0]["compactionDurationSource"], "observed");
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
    let logs = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    let path = logs.join("transcript_full.jsonl");
    let first = concat!(
        "{\"type\":\"USER_INPUT\",\"step_index\":0,\"created_at\":\"1970-01-01T00:00:01Z\",\"content\":\"first\"}\n",
        "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"created_at\":\"1970-01-01T00:00:01Z\",\"model\":\"gemini-4-neon-high\",\"input_tokens\":100,\"cache_read_tokens\":20,\"output_tokens\":10}\n"
    );
    std::fs::write(&path, first).unwrap();
    {
        let mut saved = ag.saved.lock().await;
        let turn = &mut saved.conversations.get_mut("antigravity-audit").unwrap().turns[0];
        turn["turnStartedAtMs"] = json!(1000);
        turn["firstTokenAtMs"] = json!(1200);
        turn["items"] = json!([{"id":"live-user","type":"userMessage","content":[{"type":"text","text":"first"}]}]);
        turn["_acpUsageObservations"] = json!([{"tokens":130,"atMs":3000},{"tokens":150,"atMs":5000}]);
    }
    let c = ag.conversation("antigravity-audit").await.unwrap();
    let first_metrics = ag.session_metrics_from_root(c, Some(dir.path().to_owned())).await.unwrap();
    assert_eq!(first_metrics["turnTokens"], 130);
    assert_eq!(first_metrics["steps"], 1);
    assert!(first_metrics["tokensPerSecond"].is_null());
    assert_eq!(first_metrics["cacheObservedAtMs"], 3000);
    let mut completed = ag.conversation("antigravity-audit").await.unwrap();
    completed.turns[0]["_acpUsage"] = json!({
        "inputTokens":210,"cachedReadTokens":45,"outputTokens":25,"totalTokens":280
    });
    let before_log_flush = ag.session_metrics_from_root(completed.clone(), Some(dir.path().to_owned())).await.unwrap();
    assert_eq!(before_log_flush["turnTokens"], 280);
    assert_eq!(before_log_flush["totalTokens"], 280, "最终回执先于日志落盘时不能回退已确认累计");
    assert_eq!(before_log_flush["sessionTokens"]["inputTokens"], 255);
    completed.turns[0]["status"] = json!("completed");
    completed.turns[0]["_acpUsage"]["source"] = json!("prompt");
    completed.turns[0]["_acpUsage"]["promptScope"] = json!("single");
    let prompt_turn_id = completed.turns[0]["id"].clone();
    completed.turns[0]["_acpUsage"]["turnId"] = prompt_turn_id;
    let final_before_flush = ag.session_metrics_from_root(completed, Some(dir.path().to_owned())).await.unwrap();
    assert_eq!(final_before_flush["totalTokens"], 280, "已完成且范围已确认的最终回执仍可先于日志");
    let second = "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":3,\"created_at\":\"1970-01-01T00:00:03Z\",\"model\":\"gemini-4-neon-high\",\"input_tokens\":110,\"cache_read_tokens\":25,\"output_tokens\":15}\n";
    let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
    file.write_all(second.as_bytes()).unwrap();
    let c = ag.conversation("antigravity-audit").await.unwrap();
    let second_metrics = ag.session_metrics_from_root(c, Some(dir.path().to_owned())).await.unwrap();
    assert_eq!(second_metrics["turnTokens"], 280);
    assert_eq!(second_metrics["totalTokens"], 280);
    assert_eq!(second_metrics["cachedInputTokens"], 45);
    assert_eq!(second_metrics["steps"], 2);
    assert!(second_metrics["tokensPerSecond"].is_null());
    assert_eq!(second_metrics["cacheObservedAtMs"], 5000);
    assert_eq!(second_metrics["_billingParts"].as_array().unwrap().len(), 2);
    file.write_all(second.as_bytes()).unwrap();
    let c = ag.conversation("antigravity-audit").await.unwrap();
    let repeated = ag.session_metrics_from_root(c, Some(dir.path().to_owned())).await.unwrap();
    let saved = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    assert_eq!(repeated["totalTokens"], 280);
    assert_eq!(repeated["steps"], 2);
    assert!(saved.active());
    assert_eq!(saved.turns[0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(saved.turns[0]["items"][0]["id"], "live-user");
    assert!(saved.turns[0]["_acpUsage"].is_null(), "统计读取不写回正文或伪造完成状态");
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
    let (step, restored) = restore_prefix_token_usage_after_rewind(&turns, &existing, "gemini-4-neon");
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
    let (step_cp, usage_cp) = restore_prefix_token_usage_after_rewind(&compacted, &existing, "gemini-4-neon");
    assert_eq!(step_cp, None);
    assert!(usage_cp.is_null());

    // 单轮清空后无剩余前缀，返回空值。
    let (step_empty, usage_empty) = restore_prefix_token_usage_after_rewind(&[], &existing, "gemini-4-neon");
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
    let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
    file.write_all(b"\n").unwrap();
    let complete = transcript_metrics::read_file(&path).unwrap();
    assert_eq!(complete.usage["totalTokens"], 130);
    assert!(complete.turns[0].get("items").is_none(), "统计缓存只存输入指纹，不复制正文");
    let cached = transcript_metrics::read_file(&path).unwrap();
    assert!(Arc::ptr_eq(&complete, &cached), "未变化文件复用统计快照");
    writeln!(file, "{}", json!({"type":"USER_INPUT","step_index":2,
        "created_at":"1970-01-01T00:00:03Z","content":"second"})).unwrap();
    writeln!(file, "{call}").unwrap();
    let repeated = transcript_metrics::read_file(&path).unwrap();
    assert_eq!(repeated.turns[0]["_acpUsage"]["totalTokens"], 130, "迟到旧步骤仍属于原输入");
    assert!(repeated.turns[1]["_acpUsage"].is_null(), "旧步骤重复写入不能转移到新轮次");
    assert_eq!(repeated.usage["totalTokens"], 130);
    drop(file);
    std::fs::write(&path, user).unwrap();
    let rewritten = transcript_metrics::read_file(&path).unwrap();
    assert!(rewritten.usage.is_null(), "截断后的原文件不能沿用旧累计");
}

#[test]
fn agy_metrics_large_transcript_tail_does_not_claim_a_session_total() {
    use std::io::{Seek, SeekFrom, Write};
    let dir = tempfile::tempdir().unwrap();
    let logs = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    let path = logs.join("transcript_full.jsonl");
    let mut file = std::fs::File::create(&path).unwrap();
    file.set_len(33 * 1024 * 1024).unwrap();
    file.seek(SeekFrom::End(0)).unwrap();
    file.write_all(concat!("\n",
        "{\"type\":\"USER_INPUT\",\"step_index\":100,\"created_at\":\"1970-01-01T00:00:01Z\",\"content\":\"tail\"}\n",
        "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":101,\"created_at\":\"1970-01-01T00:00:01Z\",\"input_tokens\":10,\"cache_read_tokens\":5,\"output_tokens\":2}\n"
    ).as_bytes()).unwrap();
    let snapshot = transcript_metrics::read(dir.path(), "audit").unwrap().unwrap();
    assert!(!snapshot.complete);
    assert_eq!(snapshot.turns[0]["_acpUsage"]["totalTokens"], 17);
}

#[test]
fn agy_metrics_retiring_call_details_keeps_totals_and_deduplicates_old_steps() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("transcript.jsonl");
    let mut file = std::fs::File::create(&path).unwrap();
    writeln!(file, "{}", json!({"type":"USER_INPUT","step_index":0,
        "created_at":"1970-01-01T00:00:01Z","content":"long"})).unwrap();
    let count = crate::session_metrics_cost::MAX_PARTS as u64 + 2;
    for step in 1..=count {
        writeln!(file, "{}", json!({"type":"PLANNER_RESPONSE","step_index":step,
            "created_at":"1970-01-01T00:00:02Z","model":"gemini-4-neon-high",
            "input_tokens":1,"cache_read_tokens":1,"output_tokens":1})).unwrap();
    }
    let before = transcript_metrics::read_file(&path).unwrap();
    assert!(before.complete);
    assert_eq!(before.usage["totalTokens"], count * 3);
    assert_eq!(before.turns[0]["_acpUsage"]["steps"], count);
    assert_eq!(before.turns[0]["_acpUsage"]["billingComplete"], false);
    writeln!(file, "{}", json!({"type":"PLANNER_RESPONSE","step_index":1,
        "created_at":"1970-01-01T00:00:02Z","model":"gemini-4-neon-high",
        "input_tokens":1,"cache_read_tokens":1,"output_tokens":1})).unwrap();
    let repeated = transcript_metrics::read_file(&path).unwrap();
    assert_eq!(repeated.usage["totalTokens"], count * 3);
    assert_eq!(repeated.turns[0]["_acpUsage"]["steps"], count);
}

#[tokio::test]
async fn agy_metrics_rejects_snapshot_after_native_session_changes() {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let old = ag.conversation("antigravity-audit").await.unwrap();
    ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap().native_id = "changed".into();
    let stale = ag.session_metrics_from_root(old, Some(dir.path().to_owned())).await.unwrap();
    rt.client.close().await;
    assert!(stale.is_null());
}

#[test]
fn agy_metrics_ambiguous_repeated_input_does_not_cross_turns() {
    let mut turns = vec![json!({"id":"one","turnStartedAtMs":1100,
        "items":[{"type":"userMessage","content":[{"type":"text","text":"same"}]}]}),
        json!({"id":"two","turnStartedAtMs":1500,
        "items":[{"type":"userMessage","content":[{"type":"text","text":"same"}]}]})];
    let parsed = vec![json!({"turnStartedAtMs":1000,
        "items":[{"type":"userMessage","content":[{"type":"text","text":"same"}]}],
        "_acpUsage":{"inputTokens":10,"uncachedInputTokens":5,"cachedReadTokens":5,"outputTokens":2,"totalTokens":12}})];
    sync_turn_usage_from_transcript(&mut turns, &parsed);
    assert!(turns.iter().all(|t| t["_acpUsage"].is_null()));
}

// Windows 并行用例的进程启动和首次写盘不计入动作死锁判断；5 秒仍可检测锁重入，避免 2 秒调度抖动误报。
pub(super) const AUDIT_ACTION_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) async fn audit_fixture(
    reply: &str,
    active: bool,
    steering: bool,
) -> (tempfile::TempDir, Arc<Antigravity>, HarnessAuthorization, Arc<ActiveRuntime>) {
    let (dir, auth) = crate::tests::service_dispatch_fixture().await;
    let ag = Antigravity::new(dir.path()).unwrap();
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .args(["-e", &format!(
            "require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);if(q.id===undefined)return;if(q.method==='fixture/ready'){{console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));return;}}{reply}}});"
        )])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
    client.request_with_timeout("fixture/ready", json!({}), Some(Duration::from_secs(10))).await.unwrap();
    let rt = Arc::new(ActiveRuntime::standalone(
        client,
        "audit".into(),
        input_receipt::Source::new(dir.path().to_owned(), "antigravity-cli", "audit", true),
        Value::Null,
        false,
        steering,
        false,
    ));
    let c: Conversation = serde_json::from_value(json!({
        "id":"antigravity-audit", "nativeId":"audit", "projectId":null,
        "cwd":dir.path(), "linuxCwd":"",
        "config":{"executable":dir.path().join("missing-agy.exe")},
        "title":"隔离协议验证", "model":"test-model", "effort":"high",
        "permissionMode":"default", "createdAt":1, "updatedAt":1,
        "pinned":false, "unread":false, "deleted":false, "historyLoaded":true,
        "activeTurnId":if active {json!("turn-1")} else {Value::Null},
        "turns":if active {json!([{"id":"turn-1","status":"inProgress","items":[]}])} else {json!([])},
    })).unwrap();
    ag.saved.lock().await.conversations.insert(c.id.clone(), c);
    {
        let mut saved = ag.saved.lock().await;
        ag.persist_locked(&mut saved, Some("antigravity-audit")).await.unwrap();
    }
    ag.runtimes.lock().await.insert("antigravity-audit".into(), rt.clone());
    ag.spawn_runtime_pumps("antigravity-audit".into(), rt.clone(), channels);
    (dir, ag, auth, rt)
}

const AUDIT_REJECT: &str = r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,error:{code:-32602,message:"rejected for regression"}}));"#;
const AUDIT_ACCEPT: &str = r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result:{}}));"#;

const ELICITATION_AUDIT: &str = r#"
        if(!q.method){(globalThis.replies??=[]).push(q);return;}
        if(q.method==="initialize")globalThis.capabilities=q.params.clientCapabilities;
        if(q.method==="session/prompt")globalThis.prompts=(globalThis.prompts??0)+1;
        if(q.method==="fixture/emit")for(const frame of q.params.frames)console.log(JSON.stringify(frame));
        console.log(JSON.stringify({id:q.id,result:q.method==="fixture/state"
            ?{replies:globalThis.replies??[],prompts:globalThis.prompts??0,capabilities:globalThis.capabilities}:{}}));
    "#;

fn elicitation_frame(id: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":"elicitation/create",
        "params":{"sessionId":"audit","mode":"form","message":"请分别作答",
            "requestedSchema":{"type":"object","properties":{
                "branch":{"type":"string","oneOf":[{"const":"a","title":"主分支"},{"const":"b","title":"开发分支"}]},
                "checks":{"type":"array","items":{"anyOf":[{"const":"1","title":"编译"},{"const":"2","title":"测试"}]}},
                "other":{"type":"string","title":"其他说明"}}}}})
}

async fn emit_elicitation(runtime: &Arc<ActiveRuntime>, frames: Vec<Value>) {
    runtime.client.request_with_timeout("fixture/emit", json!({"frames":frames}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
}

async fn wait_elicitations(ag: &Antigravity, count: usize) {
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            if ag.requests.lock().await.get("antigravity-audit").map_or(0, |map| map.len()) == count { break; }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }).await.unwrap();
}

async fn elicitation_state(runtime: &ActiveRuntime) -> Value {
    runtime.client.request_with_timeout("fixture/state", json!({}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap()
}

#[tokio::test]
async fn agy_elicitation_roundtrip_uses_original_rpc_and_typed_answers() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    rt.client.initialize().await.unwrap();
    emit_elicitation(&rt, vec![elicitation_frame(json!("native-question"))]).await;
    wait_elicitations(&ag, 1).await;
    let request = ag.requests.lock().await["antigravity-audit"].values().next().unwrap().view().clone();
    assert_eq!(request["method"], "item/tool/requestUserInput");
    assert_eq!(request["params"]["nativeForm"], true);
    emit_elicitation(&rt, vec![elicitation_frame(json!("native-question"))]).await;
    let payload = json!({"threadId":"antigravity-audit","requestId":request["id"],
        "response":{"action":"accept","content":{"branch":"开发分支","checks":"1, 2"}}});
    assert!(ag.command("answer", &payload, &auth).await.is_err());
    assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
    let payload = json!({"threadId":"antigravity-audit","requestId":request["id"],
        "response":{"action":"accept","content":{"branch":"b","checks":["1","2"],"other":"保留配置"}}});
    ag.command("answer", &payload, &auth).await.unwrap();
    assert!(ag.command("answer", &payload, &auth).await.is_err());
    let state = elicitation_state(&rt).await;
    rt.client.close().await;
    assert_eq!(state["capabilities"]["elicitation"], json!({"form":{}}));
    assert_eq!(state["replies"].as_array().unwrap().len(), 1);
    assert_eq!(state["replies"][0]["id"], "native-question");
    assert_eq!(state["replies"][0]["result"], payload["response"]);
    assert_eq!(state["prompts"], 0);
}

#[tokio::test]
async fn agy_elicitation_accept_emits_question_answers_and_dedups_on_tool_completion() {
    let (dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    rt.client.initialize().await.unwrap();
    let paired_frame = json!({
        "jsonrpc": "2.0",
        "id": "native-bubble-1",
        "method": "elicitation/create",
        "params": {
            "sessionId": "audit",
            "mode": "form",
            "message": "The agent has 2 questions.",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": {
                        "type": "string",
                        "title": "优先解决哪项体验问题？",
                        "oneOf": [
                            {"const": "1", "title": "统一弹窗样式"},
                            {"const": "2", "title": "补齐回答气泡"}
                        ]
                    },
                    "q1_other": { "type": "string", "title": "Other" },
                    "q2": {
                        "type": "array",
                        "title": "需要覆盖哪些场景？",
                        "items": {
                            "anyOf": [
                                {"const": "1", "title": "实时问答"},
                                {"const": "2", "title": "历史记录"}
                            ]
                        }
                    }
                },
                "required": ["q1", "q2"]
            }
        }
    });
    emit_elicitation(&rt, vec![paired_frame]).await;
    wait_elicitations(&ag, 1).await;
    let request = ag.requests.lock().await["antigravity-audit"].values().next().unwrap().view().clone();
    let payload = json!({
        "threadId": "antigravity-audit",
        "requestId": request["id"],
        "response": {
            "action": "accept",
            "content": { "q1": "2", "q1_other": "同时兼容手机端", "q2": ["1", "2"] }
        }
    });
    ag.command("answer", &payload, &auth).await.unwrap();

    let expected_answers = json!([
        { "question": "优先解决哪项体验问题？", "answer": "补齐回答气泡, 同时兼容手机端" },
        { "question": "需要覆盖哪些场景？", "answer": "实时问答, 历史记录" }
    ]);
    let completed_events: Vec<Value> = ag.published_events.lock().unwrap().iter()
        .filter(|ev| ev["method"] == "item/completed" && ev["params"]["item"]["tool"] == "ask_question")
        .cloned()
        .collect();
    assert_eq!(completed_events.len(), 1, "确认提交后应立即推送 ask_question 气泡完成事件");
    assert_eq!(completed_events[0]["params"]["item"]["source"], "antigravity");
    assert_eq!(completed_events[0]["params"]["item"]["questionAnswers"], expected_answers);
    assert!(completed_events[0]["params"]["item"].get("_acpRawInput").is_none(), "推送项不得泄露内部 _acp* 字段");

    // 重建服务读盘验证：确认答复气泡已实际落盘到 antigravity-session-turns/{id}.json，重启不丢失。
    let reloaded = Antigravity::new(dir.path()).unwrap();
    let disk_conv = reloaded.conversation("antigravity-audit").await.unwrap();
    assert!(
        disk_conv.turns[0]["items"].as_array().unwrap().iter().any(|item|
            item["id"].as_str().is_some_and(|id| id.starts_with("agy-question-reply-"))
                && item["questionAnswers"] == expected_answers),
        "确认答复后必须落盘 turns 防止重启丢失气泡"
    );

    // 随后原生 ask_question tool_call 完成到达时，应精准原位替换临时兜底项且无重复气泡。
    ag.handle_session_update("antigravity-audit", &json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "tc-ask-1",
        "name": "ask_question",
        "title": "ask_question",
        "status": "completed",
        "rawInput": {
            "questions": serde_json::to_string(&json!([
                {"question": "优先解决哪项体验问题？", "options": ["统一弹窗样式", "补齐回答气泡"]},
                {"question": "需要覆盖哪些场景？", "options": ["实时问答", "历史记录"], "is_multi_select": true}
            ])).unwrap()
        },
        "rawOutput": "A1: 补齐回答气泡, 同时兼容手机端\nA2: 1, 2"
    })).await;

    let conv_after = ag.conversation("antigravity-audit").await.unwrap();
    let ask_items: Vec<&Value> = conv_after.turns[0]["items"].as_array().unwrap().iter()
        .filter(|item| item["tool"] == "ask_question")
        .collect();
    assert_eq!(ask_items.len(), 1, "原生 ask_question 完成到达后不应残留临时兜底气泡");
    assert_eq!(ask_items[0]["id"], "agy-tool-tc-ask-1");
    assert_eq!(ask_items[0]["questionAnswers"], expected_answers);
    rt.client.close().await;
}

#[tokio::test]
async fn agy_elicitation_answer_race_with_native_completion_avoids_duplicate_bubble() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    rt.client.initialize().await.unwrap();
    let frame = json!({
        "jsonrpc": "2.0",
        "id": "race-1",
        "method": "elicitation/create",
        "params": {
            "sessionId": "audit",
            "mode": "form",
            "message": "请选择",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": {
                        "type": "string",
                        "title": "竞态确认题？",
                        "oneOf": [{"const": "1", "title": "保留原生"}]
                    }
                },
                "required": ["q1"]
            }
        }
    });
    emit_elicitation(&rt, vec![frame]).await;
    wait_elicitations(&ag, 1).await;
    let request = ag.requests.lock().await["antigravity-audit"].values().next().unwrap().view().clone();

    // 模拟后台 handle_session_update 在 command("answer") 拿 saved 锁前抢先落位原生已完成 ask_question。
    ag.handle_session_update("antigravity-audit", &json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "tc-race-1",
        "name": "ask_question",
        "status": "completed",
        "rawInput": { "questions": [{"question": "竞态确认题？", "options": ["保留原生"]}] },
        "rawOutput": "A1: 1"
    })).await;

    ag.command("answer", &json!({
        "threadId": "antigravity-audit",
        "requestId": request["id"],
        "response": { "action": "accept", "content": { "q1": "1" } }
    }), &auth).await.unwrap();

    let conv = ag.conversation("antigravity-audit").await.unwrap();
    let ask_items: Vec<&Value> = conv.turns[0]["items"].as_array().unwrap().iter()
        .filter(|item| item["tool"] == "ask_question")
        .collect();
    assert_eq!(ask_items.len(), 1, "后台先落位原生气泡后不得再追加 agy-question-reply-* 造成永久双气泡");
    assert_eq!(ask_items[0]["id"], "agy-tool-tc-race-1");
    rt.client.close().await;
}

#[test]
fn agy_sync_local_turns_backfills_managed_history_question_answers() {
    let mut saved_turns = vec![json!({
        "id": "agy-turn-1",
        "status": "completed",
        "items": [
            { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "旧托管会话提问" }] },
            {
                "id": "agy-tool-old-1",
                "type": "dynamicToolCall",
                "source": "antigravity",
                "tool": "ask_question",
                "status": "completed",
                "arguments": { "questions": [{ "question": "升级前旧问题？", "options": ["方案一"] }] }
            }
        ]
    })];
    let parsed_turns = vec![json!({
        "id": "agy-local-turn-0",
        "status": "completed",
        "items": [
            { "id": "lu0", "type": "userMessage", "content": [{ "type": "text", "text": "旧托管会话提问" }] },
            {
                "id": "agy-local-tool-1-0",
                "type": "dynamicToolCall",
                "source": "antigravity",
                "tool": "ask_question",
                "status": "completed",
                "questionAnswers": [{ "question": "升级前旧问题？", "answer": "方案一" }]
            }
        ]
    })];
    sync_turn_question_answers_from_transcript(&mut saved_turns, &parsed_turns);
    assert_eq!(
        saved_turns[0]["items"][1]["questionAnswers"],
        json!([{ "question": "升级前旧问题？", "answer": "方案一" }]),
        "升级后应为受保护历史托管轮次只增不删地回填 questionAnswers"
    );
}

#[tokio::test]
async fn agy_elicitation_decline_and_cancel_do_not_create_question_reply_item() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    rt.client.initialize().await.unwrap();
    for (idx, action) in ["decline", "cancel"].iter().enumerate() {
        emit_elicitation(&rt, vec![elicitation_frame(json!(format!("skip-{idx}")))]).await;
        wait_elicitations(&ag, 1).await;
        let request = ag.requests.lock().await["antigravity-audit"].values().next().unwrap().view().clone();
        ag.command("answer", &json!({
            "threadId": "antigravity-audit",
            "requestId": request["id"],
            "response": { "action": action }
        }), &auth).await.unwrap();
    }
    let conv = ag.conversation("antigravity-audit").await.unwrap();
    let ask_items: Vec<&Value> = conv.turns[0]["items"].as_array().unwrap().iter()
        .filter(|item| item["tool"] == "ask_question" || item.get("questionAnswers").is_some())
        .collect();
    assert!(ask_items.is_empty(), "拒绝或取消问答时不得伪造用户回答气泡");
    rt.client.close().await;
}

#[tokio::test]
async fn agy_elicitation_blocks_transport_before_business_registration() {
    let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    let saved = ag.saved.lock().await;
    emit_elicitation(&rt, vec![elicitation_frame(json!(7))]).await;
    assert!(ag.has_pending_form("antigravity-audit").await);
    let failure = rt.client.session_prompt("audit", vec![]).await.unwrap_err();
    assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 409);
    assert_eq!(elicitation_state(&rt).await["prompts"], 0);
    drop(saved);
    wait_elicitations(&ag, 1).await;
    emit_elicitation(&rt, vec![json!({"method":"$/cancel_request","params":{"requestId":7}})]).await;
    wait_elicitations(&ag, 0).await;
    rt.client.session_prompt("audit", vec![]).await.unwrap();
    let state = elicitation_state(&rt).await;
    rt.client.close().await;
    assert_eq!(state["replies"][0], json!({"jsonrpc":"2.0","id":7,"result":{"action":"cancel"}}));
    assert_eq!(state["prompts"], 1);
}

#[tokio::test]
async fn agy_elicitation_ordered_cancel_and_invalid_schema_release_waiting_gate() {
    let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    let mut invalid = elicitation_frame(json!("foreign"));
    invalid["params"]["sessionId"] = json!("foreign-session");
    emit_elicitation(&rt, vec![elicitation_frame(json!("immediate")),
        json!({"method":"$/cancel_request","params":{"requestId":"immediate"}}), invalid]).await;
    let state = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let state = elicitation_state(&rt).await;
            if state["replies"].as_array().unwrap().len() == 2 { break state; }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }).await.unwrap();
    assert_eq!(state["replies"][0]["result"]["action"], "cancel");
    assert_eq!(state["replies"][1]["error"]["code"], -32602);
    wait_elicitations(&ag, 0).await;
    rt.client.session_prompt("audit", vec![]).await.unwrap();
    rt.client.close().await;
}

#[tokio::test]
async fn agy_elicitation_queue_waits_without_consuming_messages() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("waiting"))]).await;
    wait_elicitations(&ag, 1).await;
    let sent = ag.command("send", &json!({"threadId":"antigravity-audit",
        "clientUserMessageId":"queued-form","prompt":"下一步"}), &auth).await.unwrap();
    assert_eq!(sent["queued"], true);
    let before = ag.conversation("antigravity-audit").await.unwrap().remote_queue;
    let failure = ag.command("steerQueued", &json!({"threadId":"antigravity-audit","messageId":"queued-form"}), &auth).await.unwrap_err();
    assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 409);
    let after = ag.conversation("antigravity-audit").await.unwrap().remote_queue;
    assert_eq!(serde_json::to_value(before).unwrap(), serde_json::to_value(after).unwrap());
    assert_eq!(elicitation_state(&rt).await["prompts"], 0);
    ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap();
    wait_elicitations(&ag, 0).await;
    assert_eq!(elicitation_state(&rt).await["replies"][0]["result"]["action"], "cancel");
    rt.client.close().await;
}

#[tokio::test]
async fn agy_elicitation_turn_completion_keeps_forms_and_isolates_new_turn() {
    let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("first"))]).await;
    wait_elicitations(&ag, 1).await;
    ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":"end_turn"}))).await;
    assert!(ag.has_pending_form("antigravity-audit").await);
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.turns.push(json!({"id":"turn-2","status":"inProgress","items":[]}));
        c.active_turn_id = Some("turn-2".into());
    }
    emit_elicitation(&rt, vec![elicitation_frame(json!("second"))]).await;
    wait_elicitations(&ag, 2).await;
    ag.finish_turn("antigravity-audit", "turn-1", Err(anyhow::anyhow!("late failure"))).await;
    assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
    assert_eq!(ag.requests.lock().await["antigravity-audit"].values().next().unwrap().rpc_id, "second");
    ag.finish_turn("antigravity-audit", "turn-2", Ok(json!({"stopReason":"cancelled"}))).await;
    wait_elicitations(&ag, 0).await;
    let state = elicitation_state(&rt).await;
    rt.client.close().await;
    assert_eq!(state["replies"].as_array().unwrap().len(), 2);
    assert!(state["replies"].as_array().unwrap().iter().all(|reply| reply["result"]["action"] == "cancel"));
}

#[tokio::test]
async fn agy_elicitation_disconnect_expires_only_the_owning_runtime() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("old"))]).await;
    wait_elicitations(&ag, 1).await;
    let old = ag.requests.lock().await["antigravity-audit"].keys().next().unwrap().clone();
    let replacement = Arc::new(ActiveRuntime::standalone(
        rt.client.clone(),
        "audit".into(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    ag.runtimes.lock().await.insert("antigravity-audit".into(), replacement.clone());
    assert!(ag.command("answer", &json!({"threadId":"antigravity-audit","requestId":old,
        "response":{"action":"cancel"}}), &auth).await.is_err());
    let next = elicitation_frame(json!("new"));
    ag.handle_incoming_request("antigravity-audit", &replacement, AcpIncomingRequest {
        id: next["id"].clone(), method: "elicitation/create".into(), params: next["params"].clone(),
    }).await;
    ag.expire_runtime_requests("antigravity-audit", &rt).await;
    assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
    assert_eq!(ag.requests.lock().await["antigravity-audit"].values().next().unwrap().rpc_id, "new");
    ag.expire_runtime_requests("antigravity-audit", &replacement).await;
    rt.client.close().await;
    wait_elicitations(&ag, 0).await;
}

#[tokio::test]
async fn agy_elicitation_closed_connection_does_not_keep_queue_blocked() {
    let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("disconnected"))]).await;
    wait_elicitations(&ag, 1).await;
    rt.client.close().await;
    wait_elicitations(&ag, 0).await;
    assert!(!ag.has_pending_form("antigravity-audit").await);
}

#[tokio::test]
async fn agy_elicitation_after_cancelled_turn_is_cancelled_without_reopening_question() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap();
    ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":"cancelled"}))).await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("late"))]).await;
    let state = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let state = elicitation_state(&rt).await;
            if state["replies"].as_array().unwrap().len() == 1 { break state; }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }).await.unwrap();
    assert_eq!(state["replies"][0]["result"]["action"], "cancel");
    wait_elicitations(&ag, 0).await;
    rt.client.close().await;
}

#[tokio::test]
async fn agy_elicitation_write_failure_preserves_request_and_does_not_confirm_answer() {
    let (_dir, ag, auth, rt) = audit_fixture(ELICITATION_AUDIT, true, true).await;
    emit_elicitation(&rt, vec![elicitation_frame(json!("pending"))]).await;
    wait_elicitations(&ag, 1).await;
    let unavailable = Arc::new(ActiveRuntime::standalone(
        AcpClient::test_closed_writer(),
        "audit".into(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    ag.runtimes.lock().await.insert("antigravity-audit".into(), unavailable.clone());
    let id = {
        let mut requests = ag.requests.lock().await;
        let (id, request) = requests.get_mut("antigravity-audit").unwrap().iter_mut().next().unwrap();
        request.runtime = unavailable;
        id.clone()
    };
    let failure = ag.command("answer", &json!({"threadId":"antigravity-audit","requestId":id,
        "response":{"action":"accept","content":{"branch":"b"}}}), &auth).await.unwrap_err();
    assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 503);
    assert!(!failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
    assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
    assert_eq!(elicitation_state(&rt).await["replies"], json!([]));
    rt.client.close().await;
}

#[tokio::test]
async fn failed_business_commit_restores_queue_and_pauses_further_dispatch() {
    let (directory, service, auth, runtime) = audit_fixture(AUDIT_ACCEPT, true, false).await;
    let before = service.conversation("antigravity-audit").await.unwrap().remote_queue.messages.len();
    let blocked = crate::storage::block_writes_for_tests(directory.path());
    let result = service.command("send",
        &json!({"threadId":"antigravity-audit","prompt":"不能保存的队列","clientUserMessageId":"not-committed"}), &auth).await;
    assert!(result.is_err());
    assert!(service.storage_failed.load(Ordering::Acquire));
    assert_eq!(service.conversation("antigravity-audit").await.unwrap().remote_queue.messages.len(), before);
    drop(blocked);
    assert!(service.command("send",
        &json!({"threadId":"antigravity-audit","prompt":"不得自动重试"}), &auth).await.is_err());
    let persisted = crate::storage::read_only(directory.path(), crate::storage::Domain::Antigravity).unwrap().unwrap();
    assert!(!persisted.to_string().contains("not-committed"));
    let failure = service.command("stop",
        &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap_err();
    let api = failure.downcast_ref::<ApiError>().unwrap();
    assert!(api.message.contains("停止请求已发送，但状态保存失败"));
    assert!(api.outcome_unknown);
    let current = service.conversation("antigravity-audit").await.unwrap();
    assert!(current.active(), "没有原生终态时不能伪造已经停止");
    assert!(current.stop_requested(), "存储保护不能阻止向原生发送取消");
    assert!(current.remote_queue.paused);
    let queue_event = service
        .published_events
        .lock()
        .unwrap()
        .iter()
        .rev()
        .find(|event| event["method"] == "thread/queue/changed")
        .cloned()
        .expect("stop 应广播 thread/queue/changed");
    assert_eq!(
        queue_event["params"]["queuePaused"], true,
        "storage_failed 下 stop 广播的队列快照必须同步反映 queuePaused=true"
    );
    // 空闲态带 goal 在 storage_failed 下执行 stop：必须保持未落盘的 goal 不被污染且不误广播 goal/cleared，同时保留 paused=true。
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
        conv.active_turn_id = None;
        if let Some(last) = conv.turns.last_mut() {
            last["status"] = json!("completed");
        }
        conv.remote_queue.paused = false;
        conv.goal = json!({"status":"active","objective":"keep-on-storage-fail"});
    }
    service.published_events.lock().unwrap().clear();
    let idle_stop = service
        .command("stop", &json!({"threadId":"antigravity-audit"}), &auth)
        .await
        .unwrap_err();
    assert!(idle_stop.to_string().contains("队列暂停状态保存失败"));
    let after_idle_stop = service.conversation("antigravity-audit").await.unwrap();
    assert!(after_idle_stop.remote_queue.paused, "空闲态 stop 落盘失败仍须在 published 保留 paused=true");
    assert_eq!(
        after_idle_stop.goal["objective"], "keep-on-storage-fail",
        "storage_failed 下空闲态 stop 不得把未落盘的 goal=null 泄露到 published"
    );
    assert!(
        !service
            .published_events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["method"] == "thread/goal/cleared"),
        "goal 未落盘时不得误广播 thread/goal/cleared"
    );
    assert_eq!(crate::storage::read_only(directory.path(), crate::storage::Domain::Antigravity).unwrap().unwrap(), persisted);
    runtime.client.close().await;
}

#[test]
fn agy_native_error_preserves_text_and_only_explicit_details() {
    let message = "RESOURCE_EXHAUSTED";
    let detail = "Your weekly quota is exhausted.\nResets 2:40pm (America/Los_Angeles)";
    for data in [json!(detail), json!({"message":detail}), json!({"details":detail}),
        json!({"error":{"message":detail}}), json!({"message":"","details":detail}),
        json!({"message":message,"details":detail})] {
        let failure = acp::map_acp_rpc_error(-32603, message, Some(&data));
        let api = failure.downcast_ref::<ApiError>().unwrap();
        assert!(!api.outcome_unknown);
        assert_eq!(api.message, message, "HTTP 回执也不能拼接或改写实例主错误");
        let projected = acp::turn_error(&failure);
        assert_eq!(projected["source"], "antigravity");
        assert_eq!(projected["nativeMessage"], message);
        assert_eq!(projected["nativeDetails"].as_array().unwrap().last().unwrap(), detail);
        assert_eq!(projected["code"], -32603);
    }
    let opaque = json!({"headers":{"Authorization":"fixture-secret"},"retryAfter":60});
    let failure = acp::map_acp_rpc_error(429, message, Some(&opaque));
    assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 429);
    assert_eq!(acp::turn_error(&failure)["nativeMessage"], message);
    assert!(!acp::turn_error(&failure).to_string().contains("fixture-secret"));
    let duplicate = acp::map_acp_rpc_error(429, detail, Some(&json!({"message":detail})));
    assert_eq!(acp::turn_error(&duplicate)["nativeMessage"], detail);
    assert!(acp::turn_error(&duplicate).get("nativeDetails").is_none());
    for (code, raw) in [
        (-32603, " \tQuota  exceeded\r\n重置时间：2:40pm (America/Los_Angeles)  \n"),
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
        c.remote_queue.enqueue(json!({"clientUserMessageId":"later","prompt":"queued"}), 1);
    }
    let result = ag.dispatch_turn("antigravity-audit", &rt, &json!({
        "prompt":"limited","clientUserMessageId":"limited"
    })).await;
    let failure = result.unwrap_err();
    assert!(!failure.downcast_ref::<ApiError>().unwrap().outcome_unknown,
        "原生明确拒绝即使映射到 503 也不属于送达未知");
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while ag.conversation("antigravity-audit").await.unwrap().active() {
            tokio::task::yield_now().await;
        }
    }).await.unwrap();
    ag.drain_queues().await;
    let count = rt.client.request_with_timeout("fixture/count", json!({}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
    rt.client.close().await;
    assert_eq!(count["prompts"], 1, "限额后不得自动续发或派发后续队列");
    let c = ag.conversation("antigravity-audit").await.unwrap();
    assert_eq!(c.turns.len(), 1);
    assert_eq!(c.turns[0]["status"], "failed");
    assert_eq!(c.turns[0]["error"]["nativeMessage"], "RESOURCE_EXHAUSTED");
    assert_eq!(c.turns[0]["error"]["nativeDetails"], json!([
        "Weekly quota exhausted.\nResets 2:40pm (America/Los_Angeles)"
    ]));
    assert!(c.turns[0]["items"].as_array().unwrap().is_empty(), "拒绝不能伪造已接收的用户消息");
    assert!(c.remote_queue.paused);
    assert!(c.goal.is_null(), "单轮目标失败结束时应自动清空，不伪造 paused");
    let reopened = Antigravity::new(dir.path()).unwrap();
    let history = reopened.history_authorized(&json!({"threadId":"antigravity-audit"}), None).await.unwrap();
    assert_eq!(history["data"][0]["error"], c.turns[0]["error"]);
    assert!(history["data"][0].get("_promptError").is_none());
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
    ag.finish_turn("antigravity-audit", "agy-turn-managed", Err(failure)).await;
    assert!(ag.conversation("antigravity-audit").await.unwrap().active());
    ag.finish_turn("antigravity-audit", "agy-turn-managed", Ok(json!({"stopReason":"end_turn"}))).await;
    rt.client.close().await;
    let mut c = ag.conversation("antigravity-audit").await.unwrap();
    let before = c.turns.clone();
    c.sync_local_turns(vec![json!({"id":"agy-local-turn-0","status":"completed","items":[]})], &[]);
    assert_eq!(c.turns, before, "转录刷新不能清除已确认正文与最终原生错误");
    assert_eq!(c.turns[0]["status"], "failed");
    assert_eq!(c.turns[0]["error"]["nativeMessage"], "Quota exceeded");
    c.turns.clear();
    c.sync_local_turns(vec![json!({"id":"agy-local-turn-0","items":[]})], &[]);
    assert_eq!(c.turns[0]["id"], "agy-local-turn-0", "尚未接续执行的外部历史仍正常导入");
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
        c.active_turn_id = Some("agy-compact-audit".into());
        c.compaction = json!({"state":"running"});
        c.turns.push(json!({"id":"agy-compact-audit","status":"inProgress","items":[
            {"id":"compact-item","type":"contextCompaction","status":"inProgress","completed":false}
        ]}));
        c.remote_queue.enqueue(json!({"clientUserMessageId":"later","prompt":"queued"}), 1);
    }
    let result = rt.client.session_prompt("audit", vec![json!({"type":"text","text":"/compact"})]).await;
    assert!(result.is_err());
    ag.finish_compaction(
        "antigravity-audit", "agy-compact-audit", "compact-item", &rt, None, 1200, 200, result,
    ).await;
    rt.client.close().await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    assert!(!c.active());
    assert!(c.remote_queue.paused);
    assert_eq!(c.turns[0]["status"], "failed");
    assert_eq!(c.turns[0]["items"][0]["status"], "failed");
    let event=&c.turns[0]["items"][0];
    assert_eq!(event["durationMs"],200);
    assert_eq!(event["recordedAtMs"],1200);
    assert_eq!(event["compactionDurationSource"],"observed");
    assert!(event["postTokens"].is_null() && event["summaryOutputTokens"].is_null());
    assert_eq!(c.turns[0]["error"]["source"], "antigravity");
    assert_eq!(c.turns[0]["error"]["nativeMessage"], raw);
    assert_eq!(c.turns[0]["error"]["nativeDetails"], json!([detail]));
    let reopened = Antigravity::new(dir.path()).unwrap();
    let history = reopened.history_authorized(&json!({"threadId":"antigravity-audit"}), None).await.unwrap();
    assert_eq!(history["data"][0]["error"], c.turns[0]["error"]);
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
            events.iter().any(|ev| ev["method"] == "thread/settings/updated"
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
async fn audit_rejected_options_do_not_claim_applied() {
    let script = r#"const reject=q.method==="session/set_mode"||q.params.value==="max";
            console.log(JSON.stringify({id:q.id,...(reject?{error:{code:-32602,message:"rejected"}}:{result:{}})}));"#;
    let (_dir, ag, _auth, rt) = audit_fixture(script, false, true).await;
    let mut c = ag.conversation("antigravity-audit").await.unwrap();
    let mode = Antigravity::apply_acp_options(&rt, &mut c, &json!({"permissionMode":"auto"})).await;
    let effort = Antigravity::apply_acp_options(&rt, &mut c, &json!({"reasoningEffort":"max"})).await;
    rt.client.close().await;
    assert!(mode.is_err(), "原生权限拒绝必须传回调用者");
    assert!(effort.is_err(), "原生思考深度拒绝必须传回调用者");
    assert_eq!(c.permission_mode.as_deref(), Some("default"));
    assert_eq!(c.effort, "high");
}

#[tokio::test]
async fn audit_rejected_permission_command_preserves_previous_mode() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_REJECT, false, true).await;
    let result = ag.command("setPermissions", &json!({
        "threadId":"antigravity-audit","permissionMode":"auto"
    }), &auth).await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    assert!(result.is_err(), "不能把原生拒绝伪装成下一轮生效");
    assert_eq!(c.permission_mode.as_deref(), Some("default"));
}

#[tokio::test]
async fn audit_idle_bypass_transition_releases_runtime_without_deadlock() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let result = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag.command("setPermissions", &json!({
        "threadId":"antigravity-audit","permissionMode":"bypassPermissions"
    }), &auth)).await;
    rt.client.close().await;
    assert!(result.is_ok(), "切换无限制模式不能重复持有 runtimes 锁");
    assert_eq!(result.unwrap().unwrap()["appliesTo"], "nextTurn");
}

#[tokio::test]
async fn audit_queued_preparation_failure_preserves_message() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap()
        .remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"image",
            "images":[{"dataUrl":"data:image/png;base64,AQ=="}]}), 1);
    let result = ag.command("steerQueued", &json!({
        "threadId":"antigravity-audit","messageId":"queued-1"
    }), &auth).await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    assert!(result.is_err());
    assert_eq!(c.remote_queue.messages.len(), 1, "图片预检失败不能丢失队列");
    assert_eq!(c.active_turn_id.as_deref(), Some("turn-1"));
}

#[tokio::test]
async fn audit_rejected_steering_does_not_claim_success() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_REJECT, true, true).await;
    ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap()
        .remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
    let result = ag.command("steerQueued", &json!({
        "threadId":"antigravity-audit","messageId":"queued-1"
    }), &auth).await;
    rt.client.close().await;
    assert!(result.is_err(), "引导 RPC 被拒绝时不得立即返回 steered=true");
    assert_eq!(ag.conversation("antigravity-audit").await.unwrap().remote_queue.messages.len(), 1);
}

#[tokio::test]
async fn audit_unsupported_steering_preserves_running_turn() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, false).await;
    ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap()
        .remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
    let result = ag.command("steerQueued", &json!({
        "threadId":"antigravity-audit","messageId":"queued-1"
    }), &auth).await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    assert!(result.is_err(), "不支持引导时不能取消原任务另开一轮");
    assert_eq!(c.active_turn_id.as_deref(), Some("turn-1"));
    assert_eq!(c.remote_queue.messages.len(), 1);
}

#[tokio::test]
async fn audit_automatic_queue_runtime_failure_preserves_message() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    rt.client.close().await;
    ag.runtimes.lock().await.clear();
    ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap()
        .remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
    ag.drain_queues().await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    assert_eq!(c.remote_queue.messages.len(), 1, "运行时启动失败不能吞掉待发消息");
    assert!(c.remote_queue.paused);
}

#[tokio::test]
async fn audit_idle_queue_only_does_not_enqueue() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let result = ag.command("send", &json!({
        "threadId":"antigravity-audit","prompt":"direct","queueOnly":true
    }), &auth).await;
    rt.client.close().await;
    assert_ne!(result.unwrap()["queued"], true, "空闲会话不因旧 queueOnly 入队");
    assert!(ag.conversation("antigravity-audit").await.unwrap().remote_queue.messages.is_empty());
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
    assert!(data[1].get("plan").is_none(), "未更新计划的后续轮次不得继承前序轮次清单");
    assert_eq!(data[2]["id"], "turn-1");
    assert_eq!(data[2]["plan"], json!([{"step":"old","status":"completed"}]));
}

#[test]
fn audit_zero_cache_is_known_but_missing_cache_is_unknown() {
    let base = json!({"id":"t","_acpUsage":{"inputTokens":100,"outputTokens":10,"cachedReadTokens":0}});
    let metrics = projection::compute_session_metrics(&[base.clone()], &Value::Null, "", 1);
    assert_eq!(metrics["cacheHitRate"], 0.0);
    let mut missing = base;
    missing["_acpUsage"].as_object_mut().unwrap().remove("cachedReadTokens");
    let metrics = projection::compute_session_metrics(&[missing], &Value::Null, "", 1);
    assert!(metrics["cacheHitRate"].is_null());
}

#[test]
fn audit_invalid_reorder_does_not_change_queue() {
    let mut q = AntigravityQueue::default();
    for id in ["c", "a", "b"] {
        q.enqueue(json!({"clientUserMessageId":id,"prompt":id}), 1);
    }
    assert!(q.reorder(&["a".into(), "a".into(), "b".into()]).is_err());
    assert_eq!(q.messages.iter().map(|m|m.id.as_str()).collect::<Vec<_>>(), ["c","a","b"]);
}

#[test]
fn audit_question_accepts_shared_frontend_response_shape() {
    let mapped = projection::map_permission_request("thread", "request", &json!({
        "toolCall":{"toolCallId":"interaction_1","title":"选择"},
        "options":[{"optionId":"one","kind":"allow_once","name":"第一项"}]
    }));
    let response = projection::build_permission_response(&mapped, "answer", &json!({
        "response":{"answers":{"interaction_1":{"answers":["one"]}}}
    }));
    assert_eq!(response["outcome"]["optionId"], "one");
    assert_eq!(mapped.elves_request["params"]["questions"][0]["optionsOnly"], true);
}

#[tokio::test]
async fn audit_rejected_send_does_not_insert_user_message() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_REJECT, false, true).await;
    let result = ag.dispatch_turn("antigravity-audit", &rt, &json!({
        "prompt":"direct","clientUserMessageId":"direct-1"
    })).await;
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while ag.conversation("antigravity-audit").await.unwrap().active() { tokio::task::yield_now().await; }
    }).await.unwrap();
    let c = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    assert!(result.is_err());
    assert!(c.turns.iter().all(|t| t["items"].as_array().unwrap().is_empty()));
    assert!(c.turns.iter().all(|t| c.displayed_turn(t).get("_pendingUserItem").is_none()));
    let restored = Antigravity::new(_dir.path()).unwrap();
    let state = restored.queue_send_state(&json!({"threadId":"antigravity-audit",
        "clientUserMessageId":"direct-1"})).await.unwrap();
    assert_eq!(state["deliveryState"], "failed", "迟到或重连后的明确拒绝也要结束核对");
    assert_eq!(state["confirmed"], false);
    assert_eq!(state["message"], "rejected for regression");
}

#[tokio::test]
async fn audit_send_confirms_on_native_activity_before_completion() {
    let script = r#"if(q.method==="session/prompt"){
            console.log(JSON.stringify({method:"session/update",params:{sessionId:"audit",update:{
                sessionUpdate:"agent_message_chunk",content:{type:"text",text:"native"}}}}));
        } else {console.log(JSON.stringify({id:q.id,result:{}}));}"#;
    let (_dir, ag, _auth, rt) = audit_fixture(script, false, true).await;
    let result = tokio::time::timeout(AUDIT_ACTION_TIMEOUT,
        ag.dispatch_turn("antigravity-audit", &rt, &json!({"prompt":"direct","clientUserMessageId":"direct-1"}))).await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    assert!(result.unwrap().is_ok());
    assert!(c.active());
    assert_eq!(c.turns[0]["items"][0]["clientId"], "direct-1");
}

// 用户要求（AGY-009）：同一条原生回复不得因轮次先收尾而被拆成两条助手消息，否则 Markdown 链接会被切成两段。
// 复现方式：占住 saved 锁让通知泵停在第一帧，模拟会话很大时通知处理慢于结束回执；
// 修复前结束回执会先拿到锁并收尾，第二帧随后落成新的 agentMessage。
#[tokio::test]
async fn audit_reply_tail_chunks_are_processed_before_turn_finishes() {
    let script = r#"if(q.method==="session/prompt"){
            for(const text of ["前半段 [构建信息](file:///E:/dist/Elves-1.0.0-windows","-x64-build-info.json)"])
                console.log(JSON.stringify({method:"session/update",params:{sessionId:"audit",update:{
                    sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}}));
            console.log(JSON.stringify({id:q.id,result:{stopReason:"end_turn"}}));
        } else {console.log(JSON.stringify({id:q.id,result:{}}));}"#;
    let (_dir, ag, _auth, rt) = audit_fixture(script, true, false).await;
    let held = ag.saved.lock().await;
    let service = ag.clone();
    let runtime = rt.clone();
    let finished = tokio::spawn(async move {
        let result = runtime.client
            .session_prompt("audit", vec![json!({"type":"text","text":"go"})]).await;
        service.finish_turn("antigravity-audit", "turn-1", result).await;
    });
    // 给模拟进程足够时间写出两帧通知和回执；此时通知泵被 saved 锁挡在第一帧。
    tokio::time::sleep(Duration::from_millis(600)).await;
    drop(held);
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, finished).await.unwrap().unwrap();
    let c = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    let messages: Vec<&Value> = c.turns[0]["items"].as_array().unwrap().iter()
        .filter(|item| item["type"] == "agentMessage").collect();
    assert_eq!(messages.len(), 1, "回执前到达的通知必须先于轮次收尾处理，不能另起第二条消息");
    assert_eq!(messages[0]["text"],
        "前半段 [构建信息](file:///E:/dist/Elves-1.0.0-windows-x64-build-info.json)");
    assert_eq!(c.turns[0]["status"], "completed");
    assert!(!c.passive_wakeup.is_active(), "尾帧不应被当成被动唤醒而让会话重新显示执行中");
}

// 通知泵已退出（例如连接已被新连接替换）时，屏障必须立即放行，不能让发送任务白等 5 秒上限。
#[tokio::test]
async fn audit_prompt_barrier_is_released_when_update_pump_exits() {
    let script = r#"console.log(JSON.stringify({id:q.id,result:{stopReason:"end_turn"}}));"#;
    let (_dir, ag, _auth, rt) = audit_fixture(script, true, false).await;
    // 摘掉当前连接登记：泵读到屏障帧时发现自己已不是当前连接并退出，由守卫放行等待方。
    ag.runtimes.lock().await.remove("antigravity-audit");
    let started = Instant::now();
    let result = tokio::time::timeout(AUDIT_ACTION_TIMEOUT,
        rt.client.session_prompt("audit", vec![json!({"type":"text","text":"go"})])).await;
    rt.client.close().await;
    assert!(result.unwrap().is_ok());
    // 阈值必须明显小于屏障上限：守卫放行被删掉时，等待会停在上限处，3 秒这类大于上限的阈值抓不到。
    let limit = order_barrier::ORDER_BARRIER_TIMEOUT.saturating_sub(Duration::from_millis(500));
    assert!(started.elapsed() < limit, "泵退出后不应等到屏障超时，实际 {:?}", started.elapsed());
}

// 通知泵被长时间卡住（例如落盘极慢）时，屏障等待到上限就放行并按原行为收尾，不能把整轮结束永久挡住；
// 泵恢复后积压的通知仍会被处理，不丢帧、不报错。
#[tokio::test]
async fn audit_prompt_barrier_times_out_when_update_pump_is_stalled() {
    let script = r#"if(q.method==="session/prompt"){
            console.log(JSON.stringify({method:"session/update",params:{sessionId:"audit",update:{
                sessionUpdate:"agent_message_chunk",content:{type:"text",text:"尾帧"}}}}));
            console.log(JSON.stringify({id:q.id,result:{stopReason:"end_turn"}}));
        } else {console.log(JSON.stringify({id:q.id,result:{}}));}"#;
    let (_dir, ag, _auth, rt) = audit_fixture(script, true, false).await;
    let held = ag.saved.lock().await;
    let started = Instant::now();
    // 外层 8 秒只是防止修复失效时测试挂死；正常应在约 2 秒屏障上限处放行。
    let result = tokio::time::timeout(Duration::from_secs(8),
        rt.client.session_prompt("audit", vec![json!({"type":"text","text":"go"})])).await;
    let waited = started.elapsed();
    assert!(result.expect("屏障必须有上限").is_ok());
    assert!(waited >= Duration::from_millis(1800), "泵被卡住时应先等屏障上限，实际 {waited:?}");
    assert!(waited < Duration::from_secs(6), "放行不应远超屏障上限，实际 {waited:?}");
    drop(held);
    // 泵恢复后积压的尾帧照常处理。
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            let c = ag.conversation("antigravity-audit").await.unwrap();
            if c.turns[0]["items"].as_array().is_some_and(|items| items.iter()
                .any(|item| item["type"] == "agentMessage" && item["text"] == "尾帧")) { break; }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.unwrap();
    rt.client.close().await;
}

// 同一连接上同时有两个 `session/prompt`（引导场景）时，每个回执各自等自己之前的通知，互不串扰。
#[tokio::test]
async fn audit_concurrent_prompts_each_wait_for_their_own_preceding_updates() {
    let script = r#"if(q.method==="session/prompt"){
            (globalThis.pending??=[]).push(q.id);
            if(globalThis.pending.length===2){
                const [first,second]=globalThis.pending;
                const chunk=text=>console.log(JSON.stringify({method:"session/update",params:{sessionId:"audit",update:{
                    sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}}));
                chunk("甲");
                console.log(JSON.stringify({id:first,result:{stopReason:"end_turn"}}));
                chunk("乙");
                console.log(JSON.stringify({id:second,result:{stopReason:"end_turn"}}));
            }
        } else {console.log(JSON.stringify({id:q.id,result:{}}));}"#;
    let (_dir, ag, _auth, rt) = audit_fixture(script, true, true).await;
    let prompt = |client: Arc<AcpClient>| tokio::spawn(async move {
        client.session_prompt("audit", vec![json!({"type":"text","text":"go"})]).await
    });
    let first = prompt(rt.client.clone());
    tokio::time::sleep(Duration::from_millis(100)).await;
    let second = prompt(rt.client.clone());
    // 第二个回执的屏障排在第一个之后，只在两个都返回后断言会掩盖“第一个根本没等”；
    // 所以第一个回执一返回就核对它之前的通知（“甲”）已经处理。
    let first = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, first).await.unwrap();
    assert!(first.unwrap().is_ok());
    let at_first_return: String = ag.conversation("antigravity-audit").await.unwrap().turns[0]["items"]
        .as_array().unwrap().iter()
        .filter(|item| item["type"] == "agentMessage")
        .map(|item| item["text"].as_str().unwrap_or("")).collect();
    assert!(at_first_return.starts_with('甲'), "第一个回执返回时，它之前的通知必须已处理，实际 {at_first_return:?}");
    let second = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, second).await.unwrap();
    assert!(second.unwrap().is_ok());
    let c = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    let text: String = c.turns[0]["items"].as_array().unwrap().iter()
        .filter(|item| item["type"] == "agentMessage")
        .map(|item| item["text"].as_str().unwrap_or("")).collect();
    assert_eq!(text, "甲乙", "两个回执返回时，各自之前的通知都已处理");
}

// 用户要求（AGY-009 / 同源问题）：审批卡不能早于它所属的工具调用卡出现。
// 通知泵被占住的这段时间里请求已经到达；请求必须等通知泵处理完排在它之前的 tool_call 更新后才登记，
// 所以一旦审批请求出现，对应的工具卡一定已经在轮次里。
#[tokio::test]
async fn audit_permission_request_is_registered_after_its_tool_call_item() {
    let (_dir, ag, _auth, rt) = audit_fixture(ELICITATION_AUDIT, true, false).await;
    let held = ag.saved.lock().await;
    emit_elicitation(&rt, vec![
        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"audit","update":{
            "sessionUpdate":"tool_call","toolCallId":"t1","kind":"execute","title":"运行命令","status":"pending"}}}),
        json!({"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{
            "sessionId":"audit","toolCall":{"toolCallId":"t1","title":"运行命令"},
            "options":[{"optionId":"allow","kind":"allow_once","name":"允许"}]}}),
    ]).await;
    // 给读取任务足够时间把两帧交付到各自队列，此时通知泵仍被 saved 锁挡着。
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(ag.requests.lock().await.get("antigravity-audit").is_none_or(|map| map.is_empty()),
        "通知泵尚未处理 tool_call 时，审批请求不能先登记");
    drop(held);
    wait_elicitations(&ag, 1).await;
    let c = ag.conversation("antigravity-audit").await.unwrap();
    let has_tool = c.turns[0]["items"].as_array().unwrap().iter().any(|item| item["id"] == "agy-tool-t1");
    rt.client.close().await;
    assert!(has_tool, "审批请求登记时，所属工具卡必须已经存在");
}

#[tokio::test]
async fn audit_send_confirms_new_native_input_without_waiting_for_output() {
    // 隔离 CLI 只向本次临时转录追加用户输入，不发任何思考、工具或 prompt 成功回包。
    let script = r#"if(q.method==='fixture/path'){globalThis.path=q.params.path;console.log(JSON.stringify({id:q.id,result:{}}))}
            if(q.method==='session/prompt'){globalThis.promptId=q.id;
                require('fs').appendFileSync(globalThis.path,JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',
                    created_at:new Date().toISOString(),step_index:6,content:'<USER_REQUEST>\n'+q.params.prompt[0].text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA></ADDITIONAL_METADATA>'})+'\n');}
            if(q.method==='fixture/reject'){console.log(JSON.stringify({id:globalThis.promptId,error:{code:-32603,message:'fixture native failure'}}));
                console.log(JSON.stringify({id:q.id,result:{}}));}"#;
    let (dir, ag, _auth, rt) = audit_fixture(script, false, false).await;
    let path = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs/transcript_full.jsonl");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n").unwrap();
    rt.client.request_with_timeout("fixture/path", json!({"path":path}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
    let payload = json!({"threadId":"antigravity-audit","clientUserMessageId":"client-native","prompt":"精确核对\n第二行"});
    let result = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag.dispatch_turn("antigravity-audit", &rt, &payload))
        .await.expect("原生输入已落盘，无需等首条输出").unwrap();
    let state = ag.queue_send_state(&payload).await.unwrap();
    assert_eq!(state["deliveryState"], "accepted");
    assert_eq!(state["confirmed"], true);
    assert_eq!(state["turnId"], result["turnId"]);
    assert_eq!(state["messageId"], result["item"]["id"]);
    let c = ag.conversation("antigravity-audit").await.unwrap();
    assert!(c.active());
    assert_eq!(c.turns[0]["items"].as_array().unwrap().len(), 1);
    assert!(c.turns[0]["firstTokenAtMs"].is_null(), "原生输入不能算作首 Token");
    rt.client.request_with_timeout("fixture/reject", json!({}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while ag.conversation("antigravity-audit").await.unwrap().active() { tokio::task::yield_now().await; }
    }).await.unwrap();
    let c = ag.conversation("antigravity-audit").await.unwrap();
    assert_eq!(c.turns[0]["error"]["nativeMessage"], "fixture native failure");
    assert_eq!(c.turns[0]["items"].as_array().unwrap().len(), 1);
    rt.client.close().await;
}

#[tokio::test]
async fn audit_send_confirms_text_with_images_via_native_transcript_without_waiting_for_output() {
    let script = r#"if(q.method==='fixture/path'){globalThis.path=q.params.path;console.log(JSON.stringify({id:q.id,result:{}}))}
            if(q.method==='session/prompt'){globalThis.promptId=q.id;
                const text=q.params.prompt.find(b=>b.type==='text').text;
                const images=q.params.prompt.filter(b=>b.type==='image');
                const media=images.map((_,i)=>({mime_type:i===0?'image/png':'image/jpeg',
                    uri:`C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/uploaded_media_${i}.jpg`}));
                require('fs').appendFileSync(globalThis.path,JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',
                    created_at:new Date().toISOString(),step_index:6,
                    content:'<USER_REQUEST>\n'+text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded '+images.length+' image(s):\n</ADDITIONAL_METADATA>',
                    media})+'\n');}"#;
    let (dir, ag, _auth, base_rt) = audit_fixture(script, false, false).await;
    let rt = Arc::new(ActiveRuntime::standalone(
        base_rt.client.clone(),
        base_rt.native_session_id.clone(),
        base_rt.receipt_source.clone(),
        Value::Null,
        true,
        false,
        false,
    ));
    ag.runtimes.lock().await.insert("antigravity-audit".into(), rt.clone());
    let path = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs/transcript_full.jsonl");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n").unwrap();
    rt.client.request_with_timeout("fixture/path", json!({"path":path}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
    let payload = json!({
        "threadId": "antigravity-audit",
        "clientUserMessageId": "client-img-2",
        "prompt": "优化 / 菜单",
        "images": [
            {"dataUrl": "data:image/png;base64,iVBORw0KGgo="},
            {"dataUrl": "data:image/png;base64,iVBORw0KGgo="}
        ]
    });
    let result = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag.dispatch_turn("antigravity-audit", &rt, &payload))
        .await.expect("带图片原生输入落盘后应直接确认送达，不等待首段输出").unwrap();
    let state = ag.queue_send_state(&payload).await.unwrap();
    let c = ag.conversation("antigravity-audit").await.unwrap();
    rt.client.close().await;
    assert_eq!(state["deliveryState"], "accepted");
    assert_eq!(state["confirmed"], true);
    assert_eq!(state["turnId"], result["turnId"]);
    assert!(c.active());
    assert_eq!(c.turns[0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(c.turns[0]["items"][0]["content"].as_array().unwrap().len(), 3);
    assert!(c.turns[0]["firstTokenAtMs"].is_null());
}

#[tokio::test]
async fn audit_send_confirms_repeated_text_after_completed_turn_without_waiting_for_output() {
    let script = r#"if(q.method==='fixture/path'){globalThis.path=q.params.path;console.log(JSON.stringify({id:q.id,result:{}}))}
            if(q.method==='session/prompt'){
                require('fs').appendFileSync(globalThis.path,JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',
                    created_at:new Date().toISOString(),step_index:6,
                    content:'<USER_REQUEST>\n'+q.params.prompt[0].text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA></ADDITIONAL_METADATA>'})+'\n');}"#;
    let (dir, ag, _auth, rt) = audit_fixture(script, false, false).await;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.turns.push(json!({
            "id": "turn-prev",
            "status": "completed",
            "_pendingPrompts": 0,
            "items": [{"id": "prev-u", "type": "userMessage", "content": [{"type": "text", "text": "提交相关代码"}]}]
        }));
    }
    let path = dir.path().join("antigravity-cli/brain/audit/.system_generated/logs/transcript_full.jsonl");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n").unwrap();
    rt.client.request_with_timeout("fixture/path", json!({"path":path}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
    let payload = json!({"threadId":"antigravity-audit","clientUserMessageId":"repeat-2","prompt":"提交相关代码"});
    let result = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag.dispatch_turn("antigravity-audit", &rt, &payload))
        .await.expect("已完成历史后的同文指令仍可通过基线后新增转录快速确认").unwrap();
    let state = ag.queue_send_state(&payload).await.unwrap();
    rt.client.close().await;
    assert_eq!(state["deliveryState"], "accepted");
    assert_eq!(state["confirmed"], true);
    assert_eq!(state["turnId"], result["turnId"]);
}

#[tokio::test]
async fn audit_slow_send_without_transcript_releases_locks_for_stop_and_shutdown() {
    let spawn_hold = |cancel_replies: bool| async move {
        let (dir, auth) = crate::tests::service_dispatch_fixture().await;
        let ag = Antigravity::new(dir.path()).unwrap();
        let mut command = crate::process::hidden_tokio_command("node");
        let on_cancel = if cancel_replies {
            "if(q.method==='session/cancel'&&globalThis.promptId!==undefined){console.log(JSON.stringify({id:globalThis.promptId,result:{stopReason:'cancelled'}}));return;}"
        } else { "" };
        command
            .args(["-e", &format!(
                "require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);{on_cancel}if(q.id===undefined)return;if(q.method==='session/prompt'){{globalThis.promptId=q.id;return;}}console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));}});"
            )])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
        client.request_with_timeout("fixture/ready", json!({}), Some(Duration::from_secs(10))).await.unwrap();
        let rt = Arc::new(ActiveRuntime::standalone(
            client,
            "audit".into(),
            None,
            Value::Null,
            false,
            false,
            false,
        ));
        let c: Conversation = serde_json::from_value(json!({
            "id":"antigravity-audit", "nativeId":"audit", "projectId":null,
            "cwd":dir.path(), "linuxCwd":"",
            "config":{"executable":dir.path().join("missing-agy.exe")},
            "title":"隔离协议验证", "model":"test-model", "effort":"high",
            "permissionMode":"default", "createdAt":1, "updatedAt":1,
            "pinned":false, "unread":false, "deleted":false, "historyLoaded":true,
            "activeTurnId":null, "turns":[]
        })).unwrap();
        ag.saved.lock().await.conversations.insert(c.id.clone(), c);
        {
            let mut saved = ag.saved.lock().await;
            ag.persist_locked(&mut saved, Some("antigravity-audit")).await.unwrap();
        }
        ag.runtimes.lock().await.insert("antigravity-audit".into(), rt.clone());
        ag.spawn_runtime_pumps("antigravity-audit".into(), rt.clone(), channels);
        (dir, ag, auth, rt)
    };

    // 1) 无快速转录且首包未到达时：不阻塞停止，停止取消原 prompt 后可干净结案。
    let (_dir1, ag1, auth1, rt1) = spawn_hold(true).await;
    let send_ag = ag1.clone();
    let send_auth = auth1.clone();
    let send = tokio::spawn(async move {
        send_ag.command("send", &json!({
            "threadId": "antigravity-audit", "clientUserMessageId": "slow-1", "prompt": "/slow"
        }), &send_auth).await
    });
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while !ag1.conversation("antigravity-audit").await.unwrap().active() {
            tokio::task::yield_now().await;
        }
    }).await.unwrap();
    let stop = tokio::time::timeout(
        AUDIT_ACTION_TIMEOUT,
        ag1.command("stop", &json!({"threadId": "antigravity-audit"}), &auth1),
    ).await.expect("等待确认不得持有会话锁阻塞停止").unwrap();
    assert_eq!(stop["stopRequested"], true);
    let send_res = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, send)
        .await.expect("取消后原发送应结束等待").unwrap();
    assert!(send_res.is_ok(), "原生取消成功返回不应标为送达未知");
    rt1.client.close().await;

    // 2) 服务释放期间：不阻塞 lifecycle_gate，连接真正断开后原发送按 outcome_unknown=true 结案。
    let (_dir2, ag2, auth2, _rt2) = spawn_hold(false).await;
    let send_ag2 = ag2.clone();
    let send_auth2 = auth2.clone();
    let send2 = tokio::spawn(async move {
        send_ag2.command("send", &json!({
            "threadId": "antigravity-audit", "clientUserMessageId": "slow-2", "prompt": "/slow"
        }), &send_auth2).await
    });
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while !ag2.conversation("antigravity-audit").await.unwrap().active() {
            tokio::task::yield_now().await;
        }
    }).await.unwrap();
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag2.release())
        .await.expect("等待确认不得持有生命周期锁阻塞服务释放");
    let failure = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, send2)
        .await.expect("连接关闭后等待方应立即唤醒").unwrap().unwrap_err();
    assert!(
        failure.downcast_ref::<ApiError>().is_some_and(|e| e.outcome_unknown),
        "ACP 连接真正断开时必须保留 outcome_unknown=true 防止重复发送"
    );
}

#[tokio::test]
async fn audit_send_state_does_not_confirm_placeholders_or_uncertain_queue() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, false).await;
    let id = "antigravity-audit";
    let query = |client| json!({"threadId":id,"clientUserMessageId":client});
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        c.turns[0]["_pendingUserItem"] = json!({"type":"userMessage","clientId":"unwritten"});
        c.turns[0]["items"] = json!([{"type":"reasoning","clientId":"tool"},
            {"type":"userMessage","clientId":"placeholder","remotePendingInput":true}]);
        for key in ["waiting", "inflight", "uncertain"] { c.remote_queue.enqueue(query(key), now_ms()); }
        c.remote_queue.mark_sending("inflight").unwrap();
        c.remote_queue.delivery_failed("uncertain", true, "unknown");
    }
    for key in ["turn-1","unwritten","tool","placeholder","inflight","uncertain"] {
        let r = ag.queue_send_state(&query(key)).await.unwrap();
        assert_eq!(r["deliveryState"], "unknown", "{key}");
        assert_eq!(r["confirmed"], false, "{key}");
    }
    let queued = ag.queue_send_state(&query("waiting")).await.unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    assert_eq!(queued["confirmed"], true);
    assert!(queued["queuedMessages"].is_array());
    rt.client.close().await;
}

#[tokio::test]
async fn audit_steering_disconnect_is_unknown_and_not_retryable() {
    let (_dir, ag, auth, rt) = audit_fixture("process.exit(0);", true, true).await;
    ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap()
        .remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
    let result = ag.command("steerQueued", &json!({
        "threadId":"antigravity-audit","messageId":"queued-1"
    }), &auth).await;
    rt.client.close().await;
    assert!(result.unwrap_err().downcast_ref::<ApiError>().unwrap().outcome_unknown);
    let c = ag.conversation("antigravity-audit").await.unwrap();
    assert_eq!(c.remote_queue.messages[0].state, "unknown");
    assert!(c.remote_queue.ready_by_id("queued-1").is_err());
    assert!(c.remote_queue.next_ready().is_none());
}

#[tokio::test]
async fn audit_pending_steering_does_not_block_stop_or_finish_original_early() {
    let (_dir, ag, auth, rt) = audit_fixture("if(q.method!=='session/prompt')console.log(JSON.stringify({id:q.id,result:{}}));", true, true).await;
    ag.saved.lock().await.conversations.get_mut("antigravity-audit").unwrap()
        .remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
    let service = ag.clone();
    let steering_auth = auth.clone();
    let send = tokio::spawn(async move {
        service.command("steerQueued", &json!({"threadId":"antigravity-audit","messageId":"queued-1"}), &steering_auth).await
    });
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            if ag.conversation("antigravity-audit").await.unwrap().remote_queue.messages[0].state == "sending" { break }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":"end_turn"}))).await;
    let active_before_stop = ag.conversation("antigravity-audit").await.unwrap().active();
    let stop = tokio::time::timeout(AUDIT_ACTION_TIMEOUT,
        ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth)).await;
    let released = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, ag.release()).await;
    rt.client.close().await;
    let _ = send.await;
    assert!(active_before_stop, "原 prompt 返回时引导尚未结束，不能显示空闲");
    assert!(stop.unwrap().is_ok(), "等待引导回执不应占用停止所需会话锁");
    assert!(released.is_ok(), "等待引导回执不应阻塞服务释放");
}

#[tokio::test]
async fn audit_stop_disconnected_or_missing_runtime_preserves_native_state() {
    for remove_runtime in [false, true] {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut("antigravity-audit").unwrap();
            c.remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
            c.goal = json!({"status":"active","objective":"continue"});
        }
        rt.client.close().await;
        if remove_runtime {
            ag.runtimes.lock().await.remove("antigravity-audit");
        }
        let result = ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await;
        assert!(result.unwrap_err().to_string().contains("无法确认任务已停止"));
        let c = ag.conversation("antigravity-audit").await.unwrap();
        assert!(c.active());
        assert!(!c.stop_requested());
        assert_eq!(c.turns[0]["status"], "inProgress");
        assert!(c.remote_queue.paused);
        assert_eq!(c.remote_queue.messages.len(), 1);
        assert!(!c.remote_queue.messages[0].reason.contains("已停止"));
        assert_eq!(c.goal["status"], "active", "执行中停止失败不应提前将单轮目标改写为 paused");
        ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":"end_turn"}))).await;
        let ended = ag.conversation("antigravity-audit").await.unwrap();
        assert_eq!(ended.turns[0]["status"], "completed");
        assert!(ended.goal.is_null(), "本轮结束后自动清空单轮运行态目标");
    }
}

#[tokio::test]
async fn audit_stop_closed_writer_returns_failure_without_marking_cancelled() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let unavailable = Arc::new(ActiveRuntime::standalone(
        AcpClient::test_closed_writer(),
        rt.native_session_id.clone(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    ag.runtimes.lock().await.insert("antigravity-audit".into(), unavailable);
    rt.client.close().await;
    let failure = ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap_err();
    let api = failure.downcast_ref::<ApiError>().unwrap();
    assert_eq!(api.status_code(), 503);
    assert!(api.message.contains("停止请求发送失败"));
    assert!(!api.outcome_unknown, "写入队列未接收取消请求时仍可明确返回发送失败");
    let c = ag.conversation("antigravity-audit").await.unwrap();
    assert!(c.active());
    assert!(!c.stop_requested());
    assert!(c.turns[0]["completedAt"].is_null());
}

#[tokio::test]
async fn audit_stop_acceptance_waits_for_native_terminal_result() {
    for (stop_reason, expected_status) in [("cancelled", "interrupted"), ("end_turn", "completed")] {
        let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
        let response = ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap();
        assert_eq!(response["stopRequested"], true);
        assert_ne!(response["stopped"], true);
        let c = ag.conversation("antigravity-audit").await.unwrap();
        assert!(c.active());
        assert!(c.stop_requested());
        assert_eq!(c.turns[0]["status"], "inProgress");
        ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":stop_reason}))).await;
        let c = ag.conversation("antigravity-audit").await.unwrap();
        rt.client.close().await;
        assert!(!c.active());
        assert_eq!(c.turns[0]["status"], expected_status);
    }
}

#[tokio::test]
async fn audit_stop_cancels_pending_and_late_permissions_without_touching_next_turn() {
    let script = r#"
            if(!q.method){(globalThis.replies??=[]).push(q);return;}
            console.log(JSON.stringify({id:q.id,result:q.method==="fixture/replies"?(globalThis.replies??[]):{}}));
        "#;
    let (_dir, ag, auth, rt) = audit_fixture(script, true, true).await;
    let permission = |id: &str| AcpIncomingRequest {
        id: json!(id), method: "session/request_permission".into(),
        params: json!({"toolCall":{"toolCallId":id,"title":"执行命令"},
            "options":[{"optionId":"allow","kind":"allow_once","name":"允许"}]}),
    };
    ag.handle_incoming_request("antigravity-audit", &rt, permission("before-stop")).await;
    ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap();
    ag.handle_incoming_request("antigravity-audit", &rt, permission("after-stop")).await;
    assert!(ag.requests.lock().await["antigravity-audit"].is_empty());
    assert!(ag.conversation("antigravity-audit").await.unwrap().active());
    let replies = rt.client.request_with_timeout(
        "fixture/replies", json!({}), Some(AUDIT_ACTION_TIMEOUT),
    ).await.unwrap();
    assert_eq!(replies.as_array().unwrap().len(), 2);
    assert_eq!(replies[0]["id"], "before-stop");
    assert_eq!(replies[1]["id"], "after-stop");
    assert!(replies.as_array().unwrap().iter().all(|reply|
        reply["result"]["outcome"]["outcome"] == "cancelled"));
    ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":"cancelled"}))).await;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.turns.push(json!({"id":"turn-2","status":"inProgress","items":[]}));
        c.active_turn_id = Some("turn-2".into());
    }
    ag.handle_incoming_request("antigravity-audit", &rt, permission("next-turn")).await;
    assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
    rt.client.close().await;
}

#[tokio::test]
async fn audit_stop_failed_permission_reply_keeps_pending_request() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    ag.handle_incoming_request("antigravity-audit", &rt, AcpIncomingRequest {
        id:json!("pending"), method:"session/request_permission".into(),
        params:json!({"toolCall":{"toolCallId":"pending","title":"确认"},
            "options":[{"optionId":"allow","kind":"allow_once","name":"允许"}]}),
    }).await;
    let unavailable = Arc::new(ActiveRuntime::standalone(
        AcpClient::test_closed_writer(),
        "audit".into(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    // 写入失败必须属于原问题的连接；不能借另一个 runtime 取消它。
    for pending in ag.requests.lock().await.get_mut("antigravity-audit").unwrap().values_mut() {
        pending.runtime = unavailable.clone();
    }
    let lock = ag.lock("antigravity-audit").await;
    let _guard = lock.lock().await;
    let failure = ag.cancel_pending_permissions("antigravity-audit", &unavailable).await.unwrap_err();
    assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
    assert_eq!(ag.requests.lock().await["antigravity-audit"].len(), 1);
    assert!(ag.conversation("antigravity-audit").await.unwrap().active());
    rt.client.close().await;
}

#[tokio::test]
async fn audit_stop_idle_session_only_pauses_future_dispatch() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.remote_queue.enqueue(json!({"clientUserMessageId":"queued-1","prompt":"queued"}), 1);
        c.goal = json!({"status":"active","objective":"continue"});
    }
    ag.runtimes.lock().await.remove("antigravity-audit");
    rt.client.close().await;
    let response = ag.command("stop", &json!({"threadId":"antigravity-audit"}), &auth).await.unwrap();
    assert_eq!(response["stopped"], true);
    let c = ag.conversation("antigravity-audit").await.unwrap();
    assert!(c.remote_queue.paused);
    assert!(c.goal.is_null(), "空闲会话停止时应清理残留单轮目标，不伪造 paused");
    assert!(c.turns.is_empty());
}

#[tokio::test]
async fn audit_failed_answer_keeps_request() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    let params = json!({"toolCall":{"toolCallId":"interaction_1","title":"选择"},
        "options":[{"optionId":"one","kind":"allow_once","name":"第一项"}]});
    ag.handle_incoming_request("antigravity-audit", &rt, AcpIncomingRequest {
        id:json!("rpc-1"), method:"session/request_permission".into(), params
    }).await;
    let request_id = ag.requests.lock().await["antigravity-audit"].keys().next().unwrap().clone();
    let invalid = ag.command("answer", &json!({"threadId":"antigravity-audit",
        "requestId":request_id,"response":{"answers":{"interaction_1":{"answers":["not-an-option"]}}}}), &auth).await;
    let retained = ag.requests.lock().await["antigravity-audit"].contains_key(&request_id);
    rt.client.close().await;
    assert!(invalid.is_err());
    assert!(retained);
}

#[tokio::test]
async fn antigravity_native_goal_plan_a_passthrough_lifecycle_and_guardrails() {
    let script = r#"
            if(q.method==="session/prompt"){
                (globalThis.prompts??=[]).push(q.params.prompt);
                if(globalThis.holdPrompt){
                    globalThis.heldId=q.id;
                    return;
                }
                console.log(JSON.stringify({id:q.id,result:{stopReason:"end_turn"}}));
                return;
            }
            if(q.method==="fixture/release"&&globalThis.heldId){
                console.log(JSON.stringify({id:globalThis.heldId,result:{stopReason:"end_turn"}}));
                globalThis.heldId=null;
                console.log(JSON.stringify({id:q.id,result:{ok:true}}));
                return;
            }
            if(q.method==="fixture/hold"){
                globalThis.holdPrompt=!!q.params.hold;
                console.log(JSON.stringify({id:q.id,result:{ok:true}}));
                return;
            }
            console.log(JSON.stringify({id:q.id,result:{prompts:globalThis.prompts??[]}}));
        "#;
    let (dir, ag, auth, rt) = audit_fixture(script, false, true).await;

    // 1. 能力探测：ACP 未宣告原生 /goal 时关闭能力并拒绝 setGoal。
    ag.handle_session_update("antigravity-audit", &json!({
        "sessionUpdate": "available_commands_update",
        "availableCommands": [
            { "name": "compact", "description": "Compact the conversation now." }
        ]
    })).await;
    let initial_view = ag.conversation("antigravity-audit").await.unwrap().view(false, "audit", None, None);
    assert_eq!(initial_view["capabilities"]["goalComposer"], false);
    assert_eq!(initial_view["capabilities"]["goalPause"], false);
    assert_eq!(initial_view["capabilities"]["goalResume"], false);
    assert_eq!(initial_view["capabilities"]["goalClear"], false);
    assert_eq!(initial_view["capabilities"]["goalEdit"], false);
    let rejected = ag.command("setGoal", &json!({
        "threadId": "antigravity-audit",
        "goalMode": true,
        "prompt": "修好所有单测",
    }), &auth).await.unwrap_err();
    assert_eq!(rejected.downcast_ref::<ApiError>().unwrap().code, 409);

    // 2. 重名冲突校验：存在 2 条同名 goal 时不启用原生 goal；唯一原生 goal 才启用。
    ag.handle_session_update("antigravity-audit", &json!({
        "sessionUpdate": "available_commands_update",
        "availableCommands": [
            { "name": "goal", "description": "Run until the specified goal is completely finished." },
            { "name": "goal", "description": "User custom goal skill" }
        ]
    })).await;
    assert_eq!(
        ag.conversation("antigravity-audit").await.unwrap().view(false, "audit", None, None)["capabilities"]["goalComposer"],
        false,
        "存在同名自定义 goal 命令时应关闭原生目标以避免冲突"
    );
    ag.handle_session_update("antigravity-audit", &json!({
        "sessionUpdate": "available_commands_update",
        "availableCommands": [
            { "name": "goal", "description": "Run until the specified goal is completely finished." },
            { "name": "compact", "description": "Compact the conversation now." }
        ]
    })).await;
    let enabled_view = ag.conversation("antigravity-audit").await.unwrap().view(false, "audit", None, None);
    assert_eq!(enabled_view["capabilities"]["goalComposer"], true);
    assert_eq!(enabled_view["capabilities"]["goalPause"], false);
    assert_eq!(enabled_view["capabilities"]["goalResume"], false);
    assert_eq!(enabled_view["capabilities"]["goalClear"], false);
    assert_eq!(enabled_view["capabilities"]["goalEdit"], false);

    // 3. 非法 /goal 控制子命令防呆拦截（send / setGoal 均拦截，且不误伤 /goals）。
    for bad in ["/goal", "/goal clear", "/goal PAUSE", "/goal resume", "/goal edit"] {
        let err = ag.command("send", &json!({
            "threadId": "antigravity-audit",
            "prompt": bad,
        }), &auth).await.unwrap_err();
        assert_eq!(err.downcast_ref::<ApiError>().unwrap().code, 400, "send 应拦截 {bad}");
    }
    for bad_arg in ["", "clear", "pause", "resume", "edit", "/goal clear"] {
        let err = ag.command("setGoal", &json!({
            "threadId": "antigravity-audit",
            "goalMode": true,
            "prompt": bad_arg,
        }), &auth).await.unwrap_err();
        assert_eq!(err.downcast_ref::<ApiError>().unwrap().code, 400, "setGoal 应拦截 {bad_arg}");
    }
    // updateGoal 一律返回 409 拒绝。
    for op in ["edit", "pause", "resume", "delete"] {
        let err = ag.command("updateGoal", &json!({
            "threadId": "antigravity-audit",
            "objective": "修好所有单测",
            "expectedCreatedAt": 1,
            "expectedObjective": "修好所有单测",
            "expectedStatus": "active",
            "operation": op,
        }), &auth).await.unwrap_err();
        assert_eq!(err.downcast_ref::<ApiError>().unwrap().code, 409, "updateGoal({op}) 应拒绝");
    }

    // 4. 合法 setGoal：原文透传 `/goal <objective>`，运行中挂单轮只读目标，本轮结束后自动清空且不自动续跑。
    rt.client.request_with_timeout("fixture/hold", json!({"hold":true}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
    let ag_set = ag.clone();
    let auth_set = auth.clone();
    let set_task = tokio::spawn(async move {
        ag_set.command("setGoal", &json!({
            "threadId": "antigravity-audit",
            "goalMode": true,
            "prompt": "修好所有单测",
        }), &auth_set).await
    });
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while !ag.conversation("antigravity-audit").await.unwrap().active() {
            tokio::task::yield_now().await;
        }
    }).await.unwrap();
    ag.confirm_active_turn_message("antigravity-audit", "first_event").await;
    let set_res = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, set_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(set_res["goal"]["objective"], "修好所有单测");
    assert_eq!(set_res["goal"]["status"], "active");
    assert_eq!(set_res["goal"]["source"], "antigravity");
    assert!(set_res["goal"].get("iterations").is_none(), "不得编造宿主 iterations");
    assert_eq!(set_res["goalSubmission"]["action"], "setGoal");
    assert_eq!(set_res["goalSubmission"]["goalSet"], "succeeded");

    let running = ag.conversation("antigravity-audit").await.unwrap();
    let running_view = running.view(false, "audit", None, None);
    assert_eq!(running_view["goal"]["objective"], "修好所有单测");
    assert_eq!(running_view["goal"]["status"], "active");

    rt.client.request_with_timeout("fixture/release", json!({}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while ag.conversation("antigravity-audit").await.unwrap().active() {
            tokio::task::yield_now().await;
        }
    }).await.unwrap();
    let ended = ag.conversation("antigravity-audit").await.unwrap();
    assert!(ended.goal.is_null(), "本轮结束后单轮目标必须自动清除");
    assert!(ended.view(false, "audit", None, None)["goal"].is_null());

    // 5. drain_queues 绝不自动续跑 goal；确认发给 ACP 的是原生 `/goal 修好所有单测` 而非 [GOAL_COMPLETE]。
    ag.drain_queues().await;
    let recorded = rt.client.request_with_timeout("fixture/prompts", json!({}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
    let prompts = recorded["prompts"].as_array().unwrap();
    assert_eq!(prompts.len(), 1, "不得触发宿主多轮自动续跑");
    assert_eq!(prompts[0][0]["text"], "/goal 修好所有单测");

    // 6. 普通斜杠技能 `/goals` 不应被误拦。
    rt.client.request_with_timeout("fixture/hold", json!({"hold":false}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
    let slash_ok = ag.command("send", &json!({
        "threadId": "antigravity-audit",
        "prompt": "/goals 列出目标清单",
    }), &auth).await;
    assert!(slash_ok.is_ok(), "/goals 自定义技能不应被 /goal 护栏误拦");
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while ag.conversation("antigravity-audit").await.unwrap().active() {
            tokio::task::yield_now().await;
        }
    }).await.unwrap();

    // 7. 服务重启恢复时清空历史残留 goal（不恢复为假 paused）。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.goal = json!({"status":"active","objective":"legacy"});
        ag.persist_locked(&mut saved, None).await.unwrap();
    }
    rt.client.close().await;
    let reopened = Antigravity::new(dir.path()).unwrap();
    assert!(reopened.conversation("antigravity-audit").await.unwrap().goal.is_null());
}

#[tokio::test]
async fn antigravity_native_goal_edge_cases_race_cwd_isolation_and_attachments() {
    let script = r#"
            const prompts = (globalThis.prompts ??= []);
            if (q.method === "fixture/prompts") {
                console.log(JSON.stringify({ id: q.id, result: { prompts } }));
                return;
            }
            if (q.method === "session/prompt") {
                prompts.push(q.params?.prompt ?? []);
                // 立即返回 end_turn，复现“极快完成轮次”场景。
                console.log(JSON.stringify({ id: q.id, result: { stopReason: "end_turn" } }));
                return;
            }
            console.log(JSON.stringify({ id: q.id, result: {} }));
        "#;
    let (_dir, ag, auth, rt) = audit_fixture(script, false, true).await;

    // 1. 静态模型归一化不再硬编码 goal: true；has_native_goal_command 兼容前导 `/` 且识别重名冲突。
    assert_eq!(
        projection::normalize_models_from_setup(&json!({}))["nativeCapabilities"]["goal"],
        false
    );
    assert!(projection::has_native_goal_command(&[
        json!({ "name": "/goal", "description": "Native goal" }),
        json!({ "name": "/compact", "description": "Compact" }),
    ]));
    assert!(!projection::has_native_goal_command(&[
        json!({ "name": "/goal", "description": "Native goal" }),
        json!({ "name": "goal", "description": "Custom skill" }),
    ]));
    let normalized_cmds = projection::normalize_available_commands(&[
        json!({ "name": "/goal" }),
        json!({ "name": "/compact" }),
        json!({ "name": "/review", "description": "Code review" }),
    ]);
    assert_eq!(normalized_cmds.len(), 1);
    assert_eq!(normalized_cmds[0]["name"], "review");

    // 2. 按 (instance_id, cwd) 隔离命令缓存；空命令列表清旧缓存；未收到能力帧仅短退避不固化 300s。
    let cfg = ag.conversation("antigravity-audit").await.unwrap().config;
    let inst = cfg.instance_id();
    {
        let mut map = ag.command_catalogs.lock().await;
        map.insert(
            (inst.clone(), Antigravity::command_catalog_cwd_key(&cfg, r"E:\proj-a")),
            CachedCommands {
                at: Instant::now(),
                commands: vec![json!({"name": "lint"})],
                supports_native_goal: Some(true),
            },
        );
        map.insert(
            (inst.clone(), Antigravity::command_catalog_cwd_key(&cfg, r"E:\proj-b")),
            CachedCommands {
                at: Instant::now(),
                commands: vec![],
                supports_native_goal: Some(false),
            },
        );
    }
    assert_eq!(ag.cached_goal_support(&cfg, r"E:\proj-a").await, Some(true));
    assert_eq!(ag.cached_goal_support(&cfg, r"E:\proj-b").await, Some(false));
    assert_eq!(ag.cached_goal_support(&cfg, r"E:\proj-c").await, None);
    let timed_out_old = CachedCommands {
        at: Instant::now() - Duration::from_secs(20),
        commands: vec![],
        supports_native_goal: None,
    };
    assert!(!timed_out_old.is_fresh(), "超时未收到能力帧不得固化 300s 假阴性");
    let confirmed_old = CachedCommands {
        at: Instant::now() - Duration::from_secs(20),
        commands: vec![],
        supports_native_goal: Some(false),
    };
    assert!(confirmed_old.is_fresh(), "明确观测到的 false 在 CATALOG_TTL 内有效");

    // 实时 available_commands_update 触发能力变化通知，且空列表覆盖旧命令缓存。
    ag.published_events.lock().unwrap().clear();
    ag.handle_session_update("antigravity-audit", &json!({
        "sessionUpdate": "available_commands_update",
        "availableCommands": [
            { "name": "/goal", "description": "Native goal" },
            { "name": "deploy", "description": "Deploy" }
        ]
    })).await;
    {
        let events = ag.published_events.lock().unwrap();
        assert!(
            events.iter().any(|ev| ev["method"] == "thread/settings/updated"
                && ev["params"]["nativeCapabilities"]["goal"] == true),
            "能力首次确认应通知前端刷新"
        );
    }
    let conv_cwd = ag.conversation("antigravity-audit").await.unwrap().cwd;
    let conv_key = (inst.clone(), Antigravity::command_catalog_cwd_key(&cfg, &conv_cwd));
    assert_eq!(ag.command_catalogs.lock().await.get(&conv_key).unwrap().commands.len(), 1);
    ag.handle_session_update("antigravity-audit", &json!({
        "sessionUpdate": "available_commands_update",
        "availableCommands": []
    })).await;
    assert!(
        ag.command_catalogs.lock().await.get(&conv_key).unwrap().commands.is_empty(),
        "空命令列表必须清空旧缓存命令"
    );
    // 恢复支持原生 goal 供后续测试使用。
    ag.handle_session_update("antigravity-audit", &json!({
        "sessionUpdate": "available_commands_update",
        "availableCommands": [{ "name": "goal", "description": "Native goal" }]
    })).await;

    // 3. 带图片/文件附件的非法 /goal 控制子命令不得穿透（send / setGoal / editQueued / deliver_queued）。
    let tiny_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    let send_img_err = ag.command("send", &json!({
        "threadId": "antigravity-audit",
        "prompt": "/goal clear",
        "images": [{ "dataUrl": tiny_png }]
    }), &auth).await.unwrap_err();
    assert_eq!(send_img_err.downcast_ref::<ApiError>().unwrap().code, 400);

    let set_img_err = ag.command("setGoal", &json!({
        "threadId": "antigravity-audit",
        "goalMode": true,
        "prompt": "/goal pause",
        "images": [{ "dataUrl": tiny_png }]
    }), &auth).await.unwrap_err();
    assert_eq!(set_img_err.downcast_ref::<ApiError>().unwrap().code, 400);

    let edit_q_err = ag.command("editQueued", &json!({
        "threadId": "antigravity-audit",
        "editId": "edit-1",
        "prompt": "/goal resume",
        "images": [{ "dataUrl": tiny_png }]
    }), &auth).await.unwrap_err();
    assert_eq!(edit_q_err.downcast_ref::<ApiError>().unwrap().code, 400);

    // 带图片发送合法 `/goal <objective>` 仍能正确识别为 Set。
    assert_eq!(
        parse_antigravity_goal_prompt(&json!({
            "prompt": "/goal 修好样式",
            "images": [{ "dataUrl": tiny_png }]
        })),
        Some(AgyGoalCommand::Set("修好样式".into()))
    );
    // 模拟遗留队列中存在 `/goal clear`：deliver_queued 无论空闲或引导均须拦截。
    let legacy_msg = {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.remote_queue.enqueue(json!({
            "prompt": "/goal clear",
            "images": [{ "dataUrl": tiny_png }]
        }), now_ms())
    };
    let lifecycle = ag.lifecycle_gate.read().await;
    let lock = ag.lock("antigravity-audit").await.lock_owned().await;
    let queued_err = ag
        .deliver_queued("antigravity-audit", legacy_msg, true, lock, lifecycle)
        .await
        .unwrap_err();
    assert_eq!(queued_err.downcast_ref::<ApiError>().unwrap().code, 400);

    // 4. 极快完成轮次竞态回归：thread/goal/updated 必须严格早于 thread/goal/cleared，且不会复活已结束的目标条。
    ag.published_events.lock().unwrap().clear();
    let set_res = ag.command("setGoal", &json!({
        "threadId": "antigravity-audit",
        "goalMode": true,
        "prompt": "快速完成目标",
    }), &auth).await.unwrap();
    assert_eq!(set_res["goalSubmission"]["goalSet"], "succeeded");
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while ag.conversation("antigravity-audit").await.unwrap().active() {
            tokio::task::yield_now().await;
        }
    }).await.unwrap();
    assert!(ag.conversation("antigravity-audit").await.unwrap().goal.is_null());
    {
        let events = ag.published_events.lock().unwrap();
        let updated_idx = events.iter().position(|e| e["method"] == "thread/goal/updated")
            .expect("应发布 thread/goal/updated");
        let cleared_idx = events.iter().position(|e| e["method"] == "thread/goal/cleared")
            .expect("应发布 thread/goal/cleared");
        assert!(
            updated_idx < cleared_idx,
            "thread/goal/updated ({updated_idx}) 必须严格早于 thread/goal/cleared ({cleared_idx})"
        );
        assert!(
            !events[cleared_idx + 1..].iter().any(|e| e["method"] == "thread/goal/updated"),
            "cleared 之后不得再补发 thread/goal/updated 复活目标条"
        );
    }

    // 5. 前导空白手打 `/goal` 派发给 ACP 时必须剥离前导空白，且定时消息/定时任务前置校验一致拦截非法控制子命令。
    let leading_ws_res = ag.command("send", &json!({
        "threadId": "antigravity-audit",
        "prompt": "   /goal 清理前导空格目标",
    }), &auth).await.unwrap();
    assert_eq!(leading_ws_res["confirmed"], true);
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while ag.conversation("antigravity-audit").await.unwrap().active() {
            tokio::task::yield_now().await;
        }
    }).await.unwrap();
    let recorded = rt.client.request_with_timeout("fixture/prompts", json!({}), Some(AUDIT_ACTION_TIMEOUT)).await.unwrap();
    let last_prompt = recorded["prompts"].as_array().unwrap().last().unwrap()[0]["text"].as_str().unwrap();
    assert_eq!(last_prompt, "/goal 清理前导空格目标");

    for bad in ["/goal", "  /goal clear", "/goal PAUSE", "/goal resume", "/goal edit"] {
        assert_eq!(validate_goal_control_prompt(bad).unwrap_err().code, 400);
        assert_eq!(
            validate_goal_control_payload(&json!({ "prompt": bad, "images": [{ "dataUrl": tiny_png }] })).unwrap_err().code,
            400
        );
    }
    assert!(validate_goal_control_prompt("/goal 修好测试").is_ok());
    assert!(validate_goal_control_prompt("/goals 列出清单").is_ok());
    rt.client.close().await;
}

#[tokio::test]
async fn antigravity_admin_inspect_reload_and_rebind_native_id_safely() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());

    let write_transcript = |root: &Path, native_id: &str, lines: &[Value]| {
        let logs_dir = root
            .join("antigravity-cli")
            .join("brain")
            .join(native_id)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let content = lines
            .iter()
            .map(|v| serde_json::to_string(v).unwrap())
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        std::fs::write(logs_dir.join("transcript.jsonl"), content).unwrap();
    };

    // 为原 nativeId ("audit") 与目标完整轨迹 ("full-native-48e9") 分别构造本地转录文件。
    write_transcript(
        fake_gemini.path(),
        "audit",
        &[
            json!({"step_index":0,"type":"USER_INPUT","created_at":"2026-12-01T10:00:00Z","content":"旧分支消息"}),
            json!({"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T10:00:02Z","content":"旧回复"}),
        ],
    );
    write_transcript(
        fake_gemini.path(),
        "full-native-48e9",
        &[
            json!({"step_index":0,"type":"USER_INPUT","created_at":"2026-12-01T09:00:00Z","content":"完整第一轮"}),
            json!({"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:00:02Z","content":"完整第一回复"}),
            json!({"step_index":2,"type":"USER_INPUT","created_at":"2026-12-01T09:05:00Z","content":"完整第二轮"}),
            json!({"step_index":3,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:05:02Z","content":"完整第二回复"}),
        ],
    );
    // 写入另一条会话占用 "occupied-native"，验证重绑禁止重复归属。
    {
        let mut saved = ag.saved.lock().await;
        let mut other = saved.conversations.get("antigravity-audit").unwrap().clone();
        other.id = "antigravity-other".into();
        other.native_id = "occupied-native".into();
        saved.conversations.insert(other.id.clone(), other);
        ag.persist_locked(&mut saved, Some("antigravity-audit")).await.unwrap();
    }

    // 1. 只读 inspectThread 准确返回内存/磁盘对比、转录投影轮次与最近轨迹候选。
    let inspected = ag.admin_inspect_thread("antigravity-audit").await.unwrap();
    assert_eq!(inspected["memory"]["nativeId"], "audit");
    assert_eq!(inspected["disk"]["nativeId"], "audit");
    assert_eq!(inspected["memoryMatchesDisk"], true);
    assert_eq!(inspected["transcript"]["exists"], true);
    assert_eq!(inspected["transcript"]["projectedTurnsCount"], 1);
    let candidates = inspected["recentNativeCandidates"].as_array().unwrap();
    assert!(candidates.iter().any(|c| c["nativeId"] == "full-native-48e9" && c["boundToThreadId"].is_null()));
    assert!(candidates.iter().any(|c| c["nativeId"] == "audit" && c["boundToThreadId"] == "antigravity-audit"));

    // 2. 重绑安全门禁校验：非法格式 / 同值 / 不存在 / 已被他会话占用 / 活跃中均拒绝。
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "../bad", None).await.unwrap_err().downcast_ref::<ApiError>().unwrap().code,
        400
    );
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "audit", None).await.unwrap_err().downcast_ref::<ApiError>().unwrap().code,
        409
    );
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "missing-id", None).await.unwrap_err().downcast_ref::<ApiError>().unwrap().code,
        404
    );
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "occupied-native", None).await.unwrap_err().downcast_ref::<ApiError>().unwrap().code,
        409
    );
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut("antigravity-audit").unwrap().active_turn_id = Some("busy-turn".into());
    }
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "full-native-48e9", None).await.unwrap_err().downcast_ref::<ApiError>().unwrap().code,
        409
    );
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
        conv.active_turn_id = None;
        // 验证待发送队列非空时拒绝重绑（409），避免原队列误投到新轨迹。
        conv.remote_queue.enqueue(json!({ "prompt": "queued-old" }), 10);
    }
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "full-native-48e9", None).await.unwrap_err().downcast_ref::<ApiError>().unwrap().code,
        409
    );
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
        conv.remote_queue.messages.clear();
        conv.model = "stale-old-model".into();
        conv.effort = "xhigh".into();
        conv.supports_native_goal = Some(true);
        conv.compaction_model_restore = Some(CompactionModelRestore {
            original_model: "stale-old-model".into(),
            original_effort: "xhigh".into(),
            compaction_model: "stale-compact".into(),
        });
    }

    // 验证原连接持有的是 "audit"，不得豁免对目标 "full-native-48e9" 的真实外部占用检查（模拟外部 OS 排他锁）。
    let target_lock_dir = fake_gemini.path().join("antigravity-cli").join("presence");
    std::fs::create_dir_all(&target_lock_dir).unwrap();
    let target_lock_path = target_lock_dir.join("full-native-48e9.lock");
    let held_target_lock = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(&target_lock_path)
        .unwrap();
    held_target_lock.try_lock().unwrap();
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "full-native-48e9", None)
            .await
            .unwrap_err()
            .downcast_ref::<ApiError>()
            .unwrap()
            .code,
        409,
        "旧连接 live 不得豁免新目标 nativeId 的外部锁占用检查"
    );
    drop(held_target_lock);
    let _ = std::fs::remove_file(&target_lock_path);

    // 3. 合法在线重绑：生成备份（清洗控制字符）、优雅关闭旧空闲连接、清除旧模型/能力缓存、原子切换并投影 2 轮历史。
    ag.published_events.lock().unwrap().clear();
    let rebound = ag
        .admin_rebind_native_id(
            "antigravity-audit",
            "full-native-48e9",
            Some("恢复原完整轨迹\r\n注入换行\t测试"),
        )
        .await
        .unwrap();
    assert_eq!(rebound["oldNativeId"], "audit");
    assert_eq!(rebound["newNativeId"], "full-native-48e9");
    assert_eq!(rebound["reloaded"], true);
    assert_eq!(rebound["turnsCount"], 2);
    let backup_path = PathBuf::from(rebound["backupPath"].as_str().unwrap());
    assert!(backup_path.is_file(), "重绑前必须生成可回滚备份文件");
    let backup_json: Value = serde_json::from_str(&std::fs::read_to_string(&backup_path).unwrap()).unwrap();
    assert_eq!(backup_json["oldNativeId"], "audit");
    assert_eq!(backup_json["newNativeId"], "full-native-48e9");
    assert_eq!(backup_json["reason"], "恢复原完整轨迹 注入换行 测试");
    assert!(!ag.runtimes.lock().await.contains_key("antigravity-audit"), "重绑后必须释放旧空闲 ACP 连接");

    let conv_after_rebind = ag.conversation("antigravity-audit").await.unwrap();
    assert_eq!(conv_after_rebind.model, "");
    assert_eq!(conv_after_rebind.effort, "");
    assert_eq!(conv_after_rebind.supports_native_goal, None);
    assert_eq!(conv_after_rebind.compaction_model_restore, None);

    let inspected_after = ag.admin_inspect_thread("antigravity-audit").await.unwrap();
    assert_eq!(inspected_after["memory"]["nativeId"], "full-native-48e9");
    assert_eq!(inspected_after["disk"]["nativeId"], "full-native-48e9");
    assert_eq!(inspected_after["memoryMatchesDisk"], true);
    assert_eq!(inspected_after["memory"]["turnsCount"], 2);
    {
        let events = ag.published_events.lock().unwrap();
        assert!(events.iter().any(|e| e["method"] == "remote/threadReverted" && e["params"]["threadId"] == "antigravity-audit"));
        assert!(events.iter().any(|e| e["method"] == "remote/sidebarChanged"));
    }

    // 4. 在线磁盘重载：转录新增第 3 轮后，不退出服务直接 reloadThreadFromDisk 即可同步到内存与磁盘。
    write_transcript(
        fake_gemini.path(),
        "full-native-48e9",
        &[
            json!({"step_index":0,"type":"USER_INPUT","created_at":"2026-12-01T09:00:00Z","content":"完整第一轮"}),
            json!({"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:00:02Z","content":"完整第一回复"}),
            json!({"step_index":2,"type":"USER_INPUT","created_at":"2026-12-01T09:05:00Z","content":"完整第二轮"}),
            json!({"step_index":3,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:05:02Z","content":"完整第二回复"}),
            json!({"step_index":4,"type":"USER_INPUT","created_at":"2026-12-01T09:10:00Z","content":"新增第三轮"}),
            json!({"step_index":5,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:10:02Z","content":"新增第三回复"}),
        ],
    );
    let reloaded = ag.admin_reload_thread_from_disk("antigravity-audit").await.unwrap();
    assert_eq!(reloaded["reloaded"], true);
    assert_eq!(reloaded["turnsCount"], 3);
    assert_eq!(ag.conversation("antigravity-audit").await.unwrap().turns.len(), 3);

    // 5. 磁盘转录缺失时，reloadThreadFromDisk 必须 Fail-Closed 返回 404 且完整保留现有 3 轮正文！
    let transcript_file = fake_gemini
        .path()
        .join("antigravity-cli")
        .join("brain")
        .join("full-native-48e9")
        .join(".system_generated")
        .join("logs")
        .join("transcript.jsonl");
    std::fs::remove_file(&transcript_file).unwrap();
    assert_eq!(
        ag.admin_reload_thread_from_disk("antigravity-audit")
            .await
            .unwrap_err()
            .downcast_ref::<ApiError>()
            .unwrap()
            .code,
        404
    );
    assert_eq!(
        ag.conversation("antigravity-audit").await.unwrap().turns.len(),
        3,
        "预读失败时不得清空已有会话正文"
    );
    rt.client.close().await;
}

#[tokio::test]
async fn audit_completion_clears_pending_approval_without_deadlock() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, true, true).await;
    ag.handle_incoming_request("antigravity-audit", &rt, AcpIncomingRequest {
        id:json!("rpc-1"), method:"session/request_permission".into(),
        params:json!({"toolCall":{"toolCallId":"tool","title":"审批"},
            "options":[{"optionId":"allow","kind":"allow_once","name":"允许"}]})
    }).await;
    let finished = tokio::time::timeout(AUDIT_ACTION_TIMEOUT,
        ag.finish_turn("antigravity-audit", "turn-1", Ok(json!({"stopReason":"cancelled"})))).await;
    rt.client.close().await;
    assert!(finished.is_ok());
    assert!(ag.requests.lock().await.get("antigravity-audit").is_none());
    assert!(!ag.conversation("antigravity-audit").await.unwrap().active());
}

#[tokio::test]
async fn antigravity_last_message_edit_via_rewind_enforces_gates_and_handles_both_outcomes() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    // 构造真实可启动的伪 ACP CLI 垫片，验证 editMessage 关闭旧连接后重新起进程执行 session/resume 与 session/new。
    let fake_acp_js = fake_gemini.path().join("fake-acp.js");
    std::fs::write(
        &fake_acp_js,
        r#"const readline=require('readline');
let n=0;
const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
rl.on('line',line=>{
  if(!line.trim())return;
  const q=JSON.parse(line);
  if(q.method==='initialize'){
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{
      protocolVersion:1,
      agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{}},promptCapabilities:{image:true}}
    }}));
  }else if(q.method==='session/resume'||q.method==='session/load'){
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{sessionId:q.params.sessionId}}));
  }else if(q.method==='session/new'){
    n+=1;
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{sessionId:'native-new-after-rewind-'+n}}));
  }else if(q.method==='session/prompt'){
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{stopReason:'end_turn'}}));
  }else if(q.id!==undefined){
    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{}}));
  }
});
"#,
    )
    .unwrap();
    #[cfg(windows)]
    let fake_exe = {
        let cmd = fake_gemini.path().join("fake-agy.cmd");
        std::fs::write(&cmd, format!("@echo off\r\nnode \"{}\"\r\n", fake_acp_js.display())).unwrap();
        cmd
    };
    #[cfg(not(windows))]
    let fake_exe = {
        use std::os::unix::fs::PermissionsExt;
        let sh = fake_gemini.path().join("fake-agy.sh");
        std::fs::write(&sh, format!("#!/bin/sh\nexec node \"{}\"\n", fake_acp_js.display())).unwrap();
        std::fs::set_permissions(&sh, std::fs::Permissions::from_mode(0o755)).unwrap();
        sh
    };
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut("antigravity-audit").unwrap().config.executable =
            fake_exe.to_string_lossy().into_owned();
    }
    let old_native_id = ag.conversation("antigravity-audit").await.unwrap().native_id;
    let tiny_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let logs_dir = fake_gemini
        .path()
        .join("antigravity-cli")
        .join("brain")
        .join(&old_native_id)
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let initial_transcript = [
        json!({
            "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
            "created_at": "2026-12-02T00:50:00Z", "content": "<USER_REQUEST>\nturn1\n</USER_REQUEST>"
        }),
        json!({
            "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
            "created_at": "2026-12-02T00:50:02Z", "content": "ok1"
        }),
        json!({
            "step_index": 2, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
            "created_at": "2026-12-02T00:51:00Z", "content": "<USER_REQUEST>\nturn2\n</USER_REQUEST>"
        }),
        json!({
            "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
            "created_at": "2026-12-02T00:51:02Z", "content": "ok2"
        }),
    ]
    .iter()
    .map(|row| serde_json::to_string(row).unwrap())
    .collect::<Vec<_>>()
    .join("\n");
    std::fs::write(logs_dir.join("transcript_full.jsonl"), format!("{initial_transcript}\n")).unwrap();

    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.turns = vec![
            json!({
                "id": "turn-1", "status": "completed",
                "items": [{"id": "user-1", "type": "userMessage", "content": [{"type": "text", "text": "turn1"}]}]
            }),
            json!({
                "id": "turn-2", "status": "completed",
                "items": [{"id": "user-2", "type": "userMessage", "content": [
                    {"type": "text", "text": "turn2"},
                    {"type": "image", "url": tiny_png}
                ]}]
            }),
        ].into();
        c.edit_history_head = "agy-head-2".into();
    }

    // 1. 仅最后一条已正常完成消息标记 editable: true，较早轮次与异常/未落盘/继承轮次均不可编辑。
    let c = ag.conversation("antigravity-audit").await.unwrap();
    let view = c.view(false, "audit", None, None);
    assert_eq!(view["capabilities"]["messageEdit"], true);
    assert_eq!(view["capabilities"]["messageEditHistory"], false);
    assert_eq!(view["capabilities"]["messageEditRevertsFiles"], true);
    assert_eq!(view["capabilities"]["messageEditModelSettings"], true);
    assert_eq!(view["messageEditReady"], true);
    assert_eq!(view["editableMessage"]["turnId"], "turn-2");
    assert_eq!(view["editableMessage"]["messageId"], "user-2");
    assert_eq!(c.displayed_turn(&c.turns[0])["items"][0]["messageMetadata"]["editable"], false);
    assert_eq!(c.displayed_turn(&c.turns[1])["items"][0]["messageMetadata"]["editable"], true);
    assert_eq!(c.displayed_turn_with_edit(&c.turns[1], false)["items"][0]["messageMetadata"]["editable"], false);
    // 存在等待审批时 messageEditReady 必须为 false。
    assert_eq!(c.view(true, "audit", None, None)["messageEditReady"], false);
    // 失败/服务重启补记的中断/未落盘/历史继承轮次一律禁止进入 /rewind 编辑，防止误回退上一轮。
    // 用户点“停止”后原生确认取消、无 error 的 interrupted 末轮可编辑（AGY-003），见 `editable_last_message_allows_native_cancelled_last_turn`。
    for bad_turn in [
        json!({"id":"t-fail","status":"failed","items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
        json!({"id":"t-int","status":"interrupted","error":{"source":"antigravity","statusCodeSource":"localFallback","message":"服务曾重启，请核对上下文后继续；未自动重发消息"},"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
        json!({"id":"t-err","status":"completed","error":{"message":"boom"},"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
        json!({"id":"t-pend","status":"completed","_pendingUserItem":{"id":"u"},"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
        json!({"id":"t-cnt","status":"completed","_pendingPrompts":1,"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
        json!({"id":"t-inh","status":"completed","_agyInheritedHistory":true,"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"x"}]}]}),
    ] {
        let mut probe = c.clone();
        probe.turns = vec![bad_turn].into();
        assert!(probe.editable_last_message().is_none());
    }

    // 2. 缺省/过期 historyHead 及尝试编辑第一条（非最后一条）消息必须在触发 /rewind 前直接被拒，且不关闭现有 ACP 连接。
    let rewind_calls = Arc::new(AtomicU64::new(0));
    let seen_expected_texts = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let calls_for_hook = rewind_calls.clone();
    let texts_for_hook = seen_expected_texts.clone();
    *ag.test_rewind_override.lock().unwrap() = Some(Arc::new(move |_, expected_text| {
        calls_for_hook.fetch_add(1, Ordering::SeqCst);
        texts_for_hook.lock().unwrap().push(expected_text.to_owned());
        Ok(rewind_tui::RewindOutcome::RewoundInPlace)
    }));
    let err_missing_head = ag.command("editMessage", &json!({
        "threadId": "antigravity-audit", "turnId": "turn-2", "messageId": "user-2", "prompt": "edited-no-head"
    }), &auth).await.unwrap_err();
    assert!(err_missing_head.to_string().contains("最后一条消息已变化"));
    let err_first = ag.command("editMessage", &json!({
        "threadId": "antigravity-audit", "turnId": "turn-1", "messageId": "user-1",
        "historyHead": "agy-head-2", "prompt": "edited-1"
    }), &auth).await.unwrap_err();
    assert!(err_first.to_string().contains("仅支持编辑最后一条消息"));
    assert_eq!(rewind_calls.load(Ordering::SeqCst), 0);
    assert!(ag.runtimes.lock().await.get("antigravity-audit").is_some_and(|cur| Arc::ptr_eq(cur, &rt)));

    // 2.5 实例运行态 supports_image == false 时，带图末条消息必须在触发 `/rewind` 前被预检拦截。
    let err_no_image = ag.command("editMessage", &json!({
        "threadId": "antigravity-audit",
        "turnId": "turn-2",
        "messageId": "user-2",
        "historyHead": "agy-head-2",
        "prompt": "edited-2-no-image-cap"
    }), &auth).await.unwrap_err();
    assert!(err_no_image.to_string().contains("图片"));
    assert_eq!(rewind_calls.load(Ordering::SeqCst), 0);
    // 替换为支持图片输入的空闲运行态继续验证多轮原位回退。
    ag.runtimes.lock().await.insert(
        "antigravity-audit".into(),
        Arc::new(ActiveRuntime::standalone(
            rt.client.clone(),
            rt.native_session_id.clone(),
            rt.receipt_source.clone(),
            rt.initialize_result.clone(),
            true,
            rt.supports_steering,
            rt.dangerously_skip_permissions,
        )),
    );

    // 3. 多轮原位回退（RewoundInPlace）：同时验证存在已暂停排队消息时仍可编辑，回退后保留旧暂停项不被自动续发且解除整队 paused。
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
        conv.remote_queue.enqueue(
            json!({ "prompt": "queued-after-stop", "clientUserMessageId": "agy-paused-keep" }),
            1000,
        );
        conv.remote_queue.pause("收到停止请求，队列已暂停");
    }
    let view_with_paused = ag
        .conversation("antigravity-audit")
        .await
        .unwrap()
        .view(false, "audit", None, None);
    assert_eq!(
        view_with_paused["messageEditReady"], true,
        "存在已暂停排队消息时仍须开放末条编辑（与 Claude 一致）"
    );
    assert_eq!(view_with_paused["editableMessage"]["turnId"], "turn-2");
    ag.published_events.lock().unwrap().clear();
    let res_in_place = ag.command("editMessage", &json!({
        "threadId": "antigravity-audit",
        "turnId": "turn-2",
        "messageId": "user-2",
        "historyHead": "agy-head-2",
        "prompt": "edited-2"
    }), &auth).await.unwrap();
    assert_eq!(res_in_place["edited"], true);
    assert_eq!(rewind_calls.load(Ordering::SeqCst), 1);
    assert_eq!(seen_expected_texts.lock().unwrap().as_slice(), ["turn2"]);
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while ag.conversation("antigravity-audit").await.unwrap().active() {
            tokio::task::yield_now().await;
        }
    }).await.unwrap();
    let after_in_place = ag.conversation("antigravity-audit").await.unwrap();
    assert_eq!(after_in_place.native_id, old_native_id, "多轮原位回退应继续复用原 native_id");
    assert_ne!(after_in_place.edit_history_head, "agy-head-2", "重发后 historyHead 必须更新为唯一标识");
    assert!(after_in_place.rewound_transcript_len.is_some(), "转录文件未增长前 finish_turn 不得提前清除 rewound_transcript_len");
    assert_eq!(after_in_place.turns.len(), 2, "原 turn-1 保留 + 编辑后新 turn-2");
    assert_eq!(after_in_place.turns[0]["id"], "turn-1");
    assert_ne!(after_in_place.turns[1]["id"], "turn-2");
    assert!(
        !after_in_place.remote_queue.paused,
        "编辑重发启动新轮次后须解除整队 paused，同时保持原暂停消息固化为 paused"
    );
    assert_eq!(after_in_place.remote_queue.messages.len(), 1);
    assert_eq!(after_in_place.remote_queue.messages[0].id, "agy-paused-keep");
    assert_eq!(after_in_place.remote_queue.messages[0].state, "paused");
    assert!(
        after_in_place.remote_queue.next_ready().is_none(),
        "旧暂停排队消息在编辑重发完成后不得被自动续发"
    );
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .remote_queue
            .messages
            .clear();
    }
    let new_user_content = after_in_place.turns[1]["items"][0]["content"].as_array().unwrap();
    assert!(new_user_content.iter().any(|p| p["type"] == "text" && p["text"] == "edited-2"));
    assert!(new_user_content.iter().any(|p| p["type"] == "image" && p["url"] == tiny_png), "编辑必须保留原消息附带图片");
    assert!(
        ag.published_events.lock().unwrap().iter().any(|e| e["method"] == "remote/threadReverted"),
        "回退后必须广播 remote/threadReverted"
    );
    // 验证 rewound_transcript_len 保护：在文件未增长时，sync_local_transcript_if_available 与 session_metrics 均不得把旧磁盘尾部补回。
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
        conv.turns.truncate(1);
        conv.rewound_transcript_len = Some(std::fs::metadata(logs_dir.join("transcript_full.jsonl")).unwrap().len());
        conv.local_transcript_len = 0;
    }
    assert!(!ag.sync_local_transcript_if_available("antigravity-audit").await);
    assert_eq!(ag.conversation("antigravity-audit").await.unwrap().turns.len(), 1);
    let metrics_while_rewound = ag.session_metrics("antigravity-audit").await.unwrap();
    assert!(metrics_while_rewound["totalTokens"].is_null(), "rewound 水位未突破前轮询指标不得读回旧尾部用量");

    // 4. 单轮清空回退（ClearedToNewSession）：先落盘旧 native_id 到 superseded_native_ids 并清空状态，再新建原生会话接续。
    let sole_conv = ag.conversation("antigravity-audit").await.unwrap();
    let sole_turn_id = sole_conv.turns[0]["id"].as_str().unwrap().to_owned();
    let sole_msg_id = sole_conv.turns[0]["items"][0]["id"].as_str().unwrap().to_owned();
    let sole_head = sole_conv.edit_history_head.clone();
    let calls_for_single = rewind_calls.clone();
    let texts_for_single = seen_expected_texts.clone();
    *ag.test_rewind_override.lock().unwrap() = Some(Arc::new(move |_, expected_text| {
        calls_for_single.fetch_add(1, Ordering::SeqCst);
        texts_for_single.lock().unwrap().push(expected_text.to_owned());
        Ok(rewind_tui::RewindOutcome::ClearedToNewSession)
    }));
    let res_single = ag.command("editMessage", &json!({
        "threadId": "antigravity-audit",
        "turnId": sole_turn_id,
        "messageId": sole_msg_id,
        "historyHead": sole_head,
        "prompt": "edited-sole"
    }), &auth).await.unwrap();
    assert_eq!(res_single["edited"], true);
    assert_eq!(rewind_calls.load(Ordering::SeqCst), 2);
    assert_eq!(seen_expected_texts.lock().unwrap().as_slice(), ["turn2", "turn1"]);
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while ag.conversation("antigravity-audit").await.unwrap().active() {
            tokio::task::yield_now().await;
        }
    }).await.unwrap();
    let after_single = ag.conversation("antigravity-audit").await.unwrap();
    assert_eq!(after_single.id, "antigravity-audit");
    assert_eq!(after_single.native_id, "native-new-after-rewind-1");
    assert!(after_single.superseded_native_ids.iter().any(|s| s == &old_native_id));
    assert_eq!(after_single.turns.len(), 1);
    assert_eq!(after_single.turns[0]["items"][0]["content"][0]["text"], "edited-sole");
    // superseded_native_ids 中的旧原生 ID 不得被历史发现重新导入。
    {
        let mut saved = ag.saved.lock().await;
        let (cfg_clone, cwd_clone) = {
            let conv = saved.conversations.get("antigravity-audit").unwrap();
            (conv.config.clone(), conv.cwd.clone())
        };
        let imported = Antigravity::merge_discovered_session(
            &mut saved,
            &cfg_clone,
            &json!({"sessionId": old_native_id, "cwd": cwd_clone}),
            &json!({"projects": []}),
        );
        assert!(!imported, "superseded_native_ids 中的旧原生 ID 不得被历史发现重新导入");
    }

    // 5. 外部带图用户消息编辑时须安全还原 .user_uploaded 图片；若图片缺失则 Fail-Closed 拒绝避免静默丢图。
    let ext_native = "11111111-2222-4333-8444-555555555555";
    let ext_upload_dir = fake_gemini
        .path()
        .join("antigravity-cli")
        .join("brain")
        .join(ext_native)
        .join(".user_uploaded");
    std::fs::create_dir_all(&ext_upload_dir).unwrap();
    std::fs::write(ext_upload_dir.join("pic.png"), [137u8, 80, 78, 71]).unwrap();
    let ext_row = json!({
        "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
        "created_at": "2026-12-02T01:00:00Z", "content": "<USER_REQUEST>\n带图外部消息\n</USER_REQUEST>",
        "media": [{"mime_type": "image/png", "uri": format!("file:///C:/Users/demo/.gemini/antigravity-cli/brain/{ext_native}/.user_uploaded/pic.png")}]
    });
    let ext_parsed = local_store::parse_transcript_jsonl(&format!("{ext_row}\n"), ext_native);
    let ext_user_item = &ext_parsed.turns[0]["items"][0];
    let mut ext_conv = ag.conversation("antigravity-audit").await.unwrap();
    ext_conv.native_id = ext_native.into();
    let restored = ag.resolve_external_media_images(&ext_conv, ext_user_item).await.unwrap();
    assert_eq!(restored.len(), 1);
    assert!(restored[0]["dataUrl"].as_str().unwrap().starts_with("data:image/png;base64,"));
    std::fs::remove_file(ext_upload_dir.join("pic.png")).unwrap();
    assert!(ag.resolve_external_media_images(&ext_conv, ext_user_item).await.is_err(), "外部图片缺失时必须 Fail-Closed 拒绝编辑");

    // 6. 永久删除计划（session_deletion::agy::call）同步纳入 extraNativeIds（superseded_native_ids）一并清理。
    let del_root = tempfile::tempdir().unwrap();
    let prod_dir = del_root.path().join("antigravity-cli");
    let conv_dir = prod_dir.join("conversations");
    let brain_dir = prod_dir.join("brain");
    std::fs::create_dir_all(&conv_dir).unwrap();
    let cur_uuid = "22222222-2222-4222-8222-222222222222";
    let old_uuid = "33333333-3333-4333-8333-333333333333";
    let gone_uuid = "44444444-4444-4444-8444-444444444444";
    std::fs::write(conv_dir.join(format!("{cur_uuid}.pb")), b"cur").unwrap();
    std::fs::write(conv_dir.join(format!("{old_uuid}.pb")), b"old").unwrap();
    std::fs::create_dir_all(brain_dir.join(old_uuid)).unwrap();
    let summary_db = rusqlite::Connection::open(prod_dir.join("conversation_summaries.db")).unwrap();
    summary_db.execute_batch(
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, not_fully_idle INTEGER, status TEXT, step_count INTEGER, app_data_dir TEXT);"
    ).unwrap();
    summary_db.execute(
        "INSERT INTO conversation_summaries VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 1, 'antigravity-cli')",
        [cur_uuid],
    ).unwrap();
    summary_db.execute(
        "INSERT INTO conversation_summaries VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 1, 'antigravity-cli')",
        [old_uuid],
    ).unwrap();
    drop(summary_db);
    let prepared = crate::session_deletion::agy::call(del_root.path(), json!({
        "backend": "antigravity", "action": "prepare", "nativeId": cur_uuid,
        "extraNativeIds": [old_uuid, gone_uuid]
    }));
    assert_eq!(prepared["ok"], true, "应兼容已不在磁盘的旧 ID 并纳入尚存的 superseded ID：{prepared}");
    let plan_ids: Vec<&str> = prepared["plan"]["ids"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
    assert!(plan_ids.contains(&cur_uuid) && plan_ids.contains(&old_uuid) && !plan_ids.contains(&gone_uuid));
    let deleted = crate::session_deletion::agy::call(del_root.path(), json!({
        "backend": "antigravity", "action": "delete", "plan": prepared["plan"]
    }));
    assert_eq!(deleted["ok"], true);
    assert_eq!(deleted["deleted"], true);
    assert!(!conv_dir.join(format!("{cur_uuid}.pb")).exists());
    assert!(!conv_dir.join(format!("{old_uuid}.pb")).exists());
    assert!(!brain_dir.join(old_uuid).exists());

    if let Some(live_rt) = ag.runtimes.lock().await.remove("antigravity-audit") {
        live_rt.client.close().await;
    }
    rt.client.close().await;
}

#[tokio::test]
async fn audit_model_without_thought_option_does_not_inherit_previous_effort() {
    let script = r#"if(q.params.configId==="thought_level"){
            console.log(JSON.stringify({id:q.id,error:{code:-32602,message:"unexpected effort"}}));
        }else{console.log(JSON.stringify({id:q.id,result:{configOptions:[]}}));}"#;
    let (_dir, ag, _auth, rt) = audit_fixture(script, false, true).await;
    let mut c = ag.conversation("antigravity-audit").await.unwrap();
    let result = Antigravity::apply_acp_options(&rt, &mut c, &json!({"model":"no-thinking"})).await;
    rt.client.close().await;
    assert!(result.is_ok());
    assert_eq!(c.model, "no-thinking");
    assert!(c.effort.is_empty());
}

#[test]
fn normalizes_windows_uri_and_wsl_acp_cwds() {
    assert_eq!(
        projection::normalize_acp_cwd("/e%3A/code/junes/github/CodexPlusPlus", false),
        r"E:\code\junes\github\CodexPlusPlus"
    );
    assert_eq!(
        projection::normalize_acp_cwd("/C:/Users/junes", false),
        r"C:\Users\junes"
    );
    assert_eq!(
        projection::normalize_acp_cwd("/home/junes/repo", true),
        "/home/junes/repo"
    );
}

#[test]
fn extracts_models_efforts_modes_and_tier_from_real_acp_setup() {
    let setup = json!({
        "sessionId": "s1",
        "models": {
            "availableModels": [
                { "modelId": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)" },
                { "modelId": "gemini-4-neon-xhigh", "name": "Gemini 4 Neon (XHigh)" },
                { "modelId": "gemini-4-neon-low", "name": "Gemini 4 Neon (Low)" },
                { "modelId": "claude-opus-5-5-medium", "name": "Claude Opus 5.5 (Medium)" },
                { "modelId": "claude-opus-5-5-high", "name": "Claude Opus 5.5 (High)" },
                { "modelId": "gpt-oss-120b-medium", "name": "GPT-OSS 120B (Medium)" }
            ],
            "currentModelId": "gemini-4-neon-high"
        },
        "modes": {
            "currentModeId": "default",
            "availableModes": [
                { "id": "default", "name": "Default" },
                { "id": "accept-edits", "name": "Accept edits" },
                { "id": "auto", "name": "Auto" },
                { "id": "plan", "name": "Plan" }
            ]
        },
        "configOptions": [
            {
                "id": "model",
                "category": "model",
                "type": "select",
                "currentValue": "gemini-4-neon",
                "options": [
                    { "value": "gemini-4-neon", "name": "Gemini 4 Neon" },
                    { "value": "claude-opus-5-5", "name": "Claude Opus 5.5" },
                    { "value": "gpt-oss-120b-medium", "name": "GPT-OSS 120B (Medium)" }
                ]
            },
            {
                "id": "thought_level",
                "category": "thought_level",
                "type": "select",
                "currentValue": "high",
                "options": [
                    { "value": "low", "name": "Low" },
                    { "value": "medium", "name": "Medium" },
                    { "value": "high", "name": "High" },
                    { "value": "xhigh", "name": "Extra" }
                ]
            }
        ],
        "_meta": {
            "antigravity": {
                "tier": { "id": "g1-pro-tier", "name": "Google AI Pro" }
            }
        }
    });
    let normalized = projection::normalize_models_from_setup(&setup);
    assert_eq!(normalized["backend"], "antigravity");
    assert_eq!(normalized["defaultModel"], "gemini-4-neon");
    assert_eq!(normalized["defaultReasoningEffort"], "high");
    assert_eq!(
        normalized["permissionModes"],
        json!(["default", "accept-edits", "auto", "bypassPermissions"])
    );
    let rows = normalized["data"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(
        rows[0]["supportedReasoningEfforts"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        rows[1]["supportedReasoningEfforts"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        rows[2]["supportedReasoningEfforts"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let tier = projection::extract_tier(&setup).unwrap();
    assert_eq!(tier["name"], "Google AI Pro");
}

#[test]
fn projects_acp_updates_and_permission_requests_cleanly() {
    let mut turn = json!({ "id": "t1", "status": "inProgress", "items": [] });
    let e1 = projection::apply_session_update(
        &mut turn,
        &json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "thinking..." } }),
        1000,
    );
    assert_eq!(e1.changed_items.len(), 1);
    assert_eq!(e1.changed_items[0]["type"], "reasoning");

    let e2 = projection::apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_1",
            "kind": "execute",
            "title": "Run tests",
            "status": "in_progress",
            "rawInput": { "CommandLine": "cargo test" }
        }),
        1010,
    );
    assert_eq!(e2.changed_items[0]["type"], "commandExecution");
    assert_eq!(e2.changed_items[0]["command"], "cargo test");

    let e3 = projection::apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "plan",
            "entries": [
                { "content": "Inspect ACP", "status": "completed" },
                { "content": "Wire backend", "status": "in_progress" }
            ]
        }),
        1020,
    );
    assert_eq!(e3.plan_changed.as_ref().unwrap().len(), 2);
    assert_eq!(e3.plan_changed.as_ref().unwrap()[1]["status"], "inProgress");

    let e4 = projection::apply_session_update(
        &mut turn,
        &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "All done." } }),
        1030,
    );
    assert_eq!(e4.changed_items[0]["type"], "agentMessage");
    assert_eq!(e4.changed_items[0]["text"], "All done.");

    let mapped_q = projection::map_permission_request(
        "antigravity-s1",
        "req-1",
        &json!({
            "toolCall": { "toolCallId": "interaction_1", "title": "Choose branch?" },
            "options": [
                { "optionId": "opt_main", "kind": "allow_once", "name": "main" },
                { "optionId": "opt_dev", "kind": "allow_once", "name": "dev" }
            ]
        }),
    );
    assert!(mapped_q.is_user_input);
    assert_eq!(mapped_q.elves_request["method"], "item/tool/requestUserInput");
    let resp = projection::build_permission_response(
        &mapped_q,
        "answer",
        &json!({ "answers": { "interaction_1": "opt_dev" } }),
    );
    assert_eq!(resp["outcome"]["optionId"], "opt_dev");
}

#[test]
fn queue_supports_enqueue_reorder_edit_and_pause() {
    let mut q = AntigravityQueue::default();
    let m1 = q.enqueue(json!({ "prompt": "first", "clientUserMessageId": "m1" }), 10);
    let m2 = q.enqueue(json!({ "prompt": "second", "clientUserMessageId": "m2" }), 20);
    assert_eq!(m1.id, "m1");
    assert_eq!(m2.id, "m2");
    q.reorder(&["m2".into(), "m1".into()]).unwrap();
    assert_eq!(q.messages[0].id, "m2");
    q.begin_edit("m2", "edit-1", &json!({"originalText":"second","clientUserMessageId":"m2","createdAt":20})).unwrap();
    assert_eq!(q.snapshot("thread", "epoch")["queuedMessages"].as_array().unwrap().len(), 1);
    assert_eq!(q.next_ready().unwrap().id, "m1", "取回草稿不能阻塞其他消息");
    q.reorder(&["m1".into()]).unwrap();
    q.commit_edit("edit-1", &json!({ "prompt": "second edited" }))
        .unwrap();
    assert_eq!(q.messages[0].payload["prompt"], "second edited");
    assert!(q.commit_edit("edit-1", &json!({"prompt":"second edited","skills":[]})).is_err(),
        "完成后的不同输入不得当作同一次提交");
    let next = q.next_ready().unwrap();
    assert_eq!(next.id, "m2");
    q.mark_sending(&next.id).unwrap();
    assert!(q.next_ready().is_none());
    q.confirm_sent(&next.id);
    q.pause("stopped");
    assert!(q.next_ready().is_none());

    let mut cq = AntigravityQueue::default();
    let compact_item = cq.enqueue_compact(json!({ "command": "compact" }), 30);
    assert!(compact_item.compact);
    let view = compact_item.view(false);
    assert_eq!(view["action"], "compact");
    assert_eq!(view["text"], "压缩上下文");
    let err = cq.begin_edit(&compact_item.id, "edit-compact", &json!({"originalText":null,"clientUserMessageId":null,"createdAt":30})).unwrap_err();
    assert_eq!(err.status_code(), 400);
}

#[test]
fn validates_local_and_wsl_configs_and_edit_replay_prompt() {
    let local = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: if cfg!(windows) {
            r"C:\Users\junes\AppData\Local\agy\bin\agy.exe".into()
        } else {
            "/usr/local/bin/agy".into()
        },
    };
    assert!(local.is_local());
    assert_eq!(local.instance_id(), "antigravity:local");
    assert!(local.validate().is_ok());

    let wsl = EnvConfig {
        distribution: "claude-us".into(),
        user: "junes".into(),
        executable: "/home/junes/.local/bin/agy".into(),
    };
    assert!(!wsl.is_local());
    assert!(wsl.instance_id().starts_with("antigravity:wsl:"));
    assert!(wsl.validate().is_ok());

    let replayed = projection::collect_replay_turns(
        &[
            json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "Ping" } }),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Pong" } }),
        ],
        1234,
    );
    assert_eq!(replayed.len(), 1);
    assert_eq!(replayed[0]["items"][0]["content"][0]["text"], "Ping");
    assert_eq!(replayed[0]["items"][1]["text"], "Pong");
}

#[tokio::test]
#[ignore = "需要本机或 WSL 已安装官方 agy CLI 的真实 ACP 联调验收"]
async fn live_real_agy_acp_local_and_wsl_smoke() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    let envs = crate::preferences::detect(dir.path(), true).await;
    let instances: Vec<_> = crate::instances::catalog(&envs)
        .into_iter()
        .filter(|inst| inst.backend == "antigravity")
        .collect();
    eprintln!(
        "Detected Antigravity instances: {}",
        serde_json::to_string_pretty(&instances).unwrap()
    );
    assert!(
        !instances.is_empty(),
        "至少应识别到一个本机或 WSL Antigravity 实例"
    );
    for inst in &instances {
        assert!(inst.ready, "Antigravity 实例应就绪: {}", inst.id);
        assert_eq!(inst.connection_modes, vec!["acp"]);
        let cfg = EnvConfig {
            distribution: inst.distribution.clone(),
            user: inst.user.clone(),
            executable: inst.executable.clone(),
        };
        let usage = ag.account_usage(cfg.clone(), true).await.unwrap();
        eprintln!(
            "Usage for {}: {}",
            inst.id,
            serde_json::to_string(&usage).unwrap()
        );
        assert_eq!(usage["ok"], true);
        assert_eq!(usage["backend"], "antigravity");
        assert_eq!(usage["usage"]["source"], "antigravity-acp");

        if usage["usage"]["authenticated"] == true {
            let models = ag.models_in(cfg.clone(), "", true).await.unwrap();
            let count = models["data"].as_array().map_or(0, Vec::len);
            eprintln!("Models for {} ({}): default={}", inst.id, count, models["defaultModel"]);
            assert!(count > 0, "已登录实例应通过 ACP 返回至少一个模型");

            let sidebar_stub = json!({"projects": [], "recent": [], "pinnedThreads": []});
            ag.discover_in(&cfg, &sidebar_stub).await.unwrap();
            let mut merged = sidebar_stub;
            ag.merge_sidebar_instances(&mut merged, Some(&[inst.id.clone()]))
                .await;
            let recents = merged["recent"].as_array().cloned().unwrap_or_default();
            eprintln!("Discovered recent count for {}: {}", inst.id, recents.len());
            for row in &recents {
                if let Some(tid) = row["id"].as_str() {
                    let started = Instant::now();
                    let detail = ag.detail_authorized(tid, None).await.unwrap();
                    let history = ag
                        .history_authorized(&json!({"threadId": tid}), None)
                        .await
                        .unwrap();
                    let elapsed_ms = started.elapsed().as_millis();
                    let turn_count = history["data"].as_array().map_or(0, Vec::len);
                    eprintln!(
                        "Session {tid}: externalWriter={}, readOnly={}, turns={}, elapsed={}ms",
                        detail["thread"]["externalWriter"],
                        detail["thread"]["readOnly"],
                        turn_count,
                        elapsed_ms
                    );
                    assert_eq!(detail["ok"], true);
                    assert_eq!(detail["thread"]["instanceId"], inst.id);
                    assert!(elapsed_ms < 2500, "打开已发现会话不得被 ACP 冷启动阻塞: {elapsed_ms}ms");
                    if turn_count > 0 {
                        let sm = ag.session_metrics(tid).await.unwrap();
                        eprintln!("Session metrics for {tid}: {sm}");
                        assert_eq!(sm["source"], "antigravity-acp");
                        assert!(sm["turnId"].as_str().is_some_and(|s| !s.is_empty()));
                    }
                }
            }

            let skills = ag.skills_in(cfg.clone(), "", false).await.unwrap();
            let skill_rows = skills["data"].as_array().unwrap();
            eprintln!("Skills for {}: count={}", inst.id, skill_rows.len());
            assert_eq!(skills["instanceId"], inst.id);
            assert!(skills["globalPaths"].is_array());
            assert!(!skill_rows.is_empty(), "已登录实例应返回可用斜杠命令或 Skills");
            assert!(skill_rows.iter().all(|s| {
                s["backend"] == "antigravity"
                    && s["command"] == s["name"]
                    && s["path"] == format!("antigravity-skill:{}", s["command"].as_str().unwrap_or(""))
            }));

            let quota = ag.subscription_usage(cfg.clone(), true, true, true).await.unwrap();
            eprintln!("Quota for {}: {}", inst.id, serde_json::to_string(&quota).unwrap());
            assert_eq!(quota["ok"], true);
            assert_eq!(quota["backend"], "antigravity");
            assert_eq!(quota["usage"]["source"], "antigravity-native-usage");
            assert!(
                quota["usage"]["groups"].as_array().is_some_and(|g| !g.is_empty()),
                "官方 /usage 应返回模型额度分组"
            );
        }
    }
}

#[tokio::test]
async fn set_permissions_response_includes_instance_id_and_applies_to() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    let id = "antigravity-perm-test-1";
    let cfg = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: r"C:\agy\bin\agy.exe".into(),
    };
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(
            id.into(),
            Conversation {
                backend: antigravity_backend(),
                id: id.into(),
                native_id: "perm-test-1".into(),
                project_id: Value::Null,
                cwd: r"C:\work".into(),
                linux_cwd: String::new(),
                config: cfg.clone(),
                title: "Perm Test".into(),
                model: String::new(),
                effort: String::new(),
                permission_mode: Some("default".into()),
                permission_revision: 0,
                available_modes: vec![
                    "default".into(),
                    "accept-edits".into(),
                    "auto".into(),
                    "bypassPermissions".into(),
                ],
                created_at: 1,
                updated_at: 1,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: 0,
                observed_checkpoint_step: None,
        observed_usage_step: None,
                edit_history_head: "agy-head-0".into(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: AntigravityQueue::default(),
                active_turn_id: None,
                passive_wakeup: PassiveWakeupState::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
            last_turn_outcome: Value::Null,
                turns: Vec::new().into(),
            },
        );
    }
    let detail = ag.detail_authorized(id, None).await.unwrap();
    assert_eq!(detail["thread"]["instanceId"], "antigravity:local");
    assert_eq!(detail["thread"]["capabilities"]["compact"], true);
    assert_eq!(detail["thread"]["permissionMode"], "default");
    assert_eq!(
        detail["thread"]["permissionModes"],
        json!(["default", "accept-edits", "auto", "bypassPermissions"])
    );
    assert_eq!(cfg.instance_id(), "antigravity:local");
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
    assert_eq!(metrics["cacheObservedAtMs"], 3_400, "缓存依据实际结束时间，不采用原生请求开始时间");
    assert!(metrics["cacheRemainingMs"].as_u64().unwrap() > 0);
}

#[tokio::test]
async fn naming_context_and_rename_expected_name_support_antigravity() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    let id = "antigravity-naming-1";
    let cfg = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: r"C:\agy\bin\agy.exe".into(),
    };
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(
            id.into(),
            Conversation {
                backend: antigravity_backend(),
                id: id.into(),
                native_id: "naming-1".into(),
                project_id: Value::Null,
                cwd: r"C:\work".into(),
                linux_cwd: String::new(),
                config: cfg,
                title: "检查自动命名为什么失败".into(),
                model: String::new(),
                effort: String::new(),
                permission_mode: Some("default".into()),
                permission_revision: 0,
                available_modes: vec!["default".into()],
                created_at: 1,
                updated_at: 1,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: 0,
                observed_checkpoint_step: None,
        observed_usage_step: None,
                edit_history_head: "agy-head-1".into(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: AntigravityQueue::default(),
                active_turn_id: None,
                passive_wakeup: PassiveWakeupState::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
            last_turn_outcome: Value::Null,
                turns: vec![json!({
                    "id": "t1",
                    "status": "completed",
                    "items": [
                        { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "检查自动命名为什么失败" }] },
                        { "id": "a1", "type": "agentMessage", "text": "已定位" }
                    ]
                })].into(),
            },
        );
    }
    let ctx = ag.naming_context(id, true).await.unwrap();
    assert_eq!(ctx["eligible"], true);
    assert_eq!(ctx["expectedName"], "检查自动命名为什么失败");
    assert_eq!(ctx["firstUserMessage"], "检查自动命名为什么失败");

    // expectedName 匹配时允许自动命名改名。
    ag.change_metadata(
        "rename",
        id,
        &json!({ "title": "排查自动命名失败", "expectedName": "检查自动命名为什么失败" }),
    )
    .await
    .unwrap();
    assert_eq!(ag.conversation(id).await.unwrap().title, "排查自动命名失败");

    // 标题已变后，迟到的旧 expectedName 必须返回 409 拒绝覆盖。
    let stale = ag
        .change_metadata(
            "rename",
            id,
            &json!({ "title": "迟到标题", "expectedName": "检查自动命名为什么失败" }),
        )
        .await
        .unwrap_err();
    assert_eq!(
        stale.downcast_ref::<ApiError>().map(|e| e.status_code()),
        Some(409)
    );
    // 已有自定义标题后，初始自动命名 eligible 为 false。
    let ctx_after = ag.naming_context(id, true).await.unwrap();
    assert_eq!(ctx_after["eligible"], false);
}

#[tokio::test]
async fn handle_session_update_delivers_streaming_reply_to_final_thread_id() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    let id = "antigravity-final-stream-1";
    let cfg = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: r"C:\agy\bin\agy.exe".into(),
    };
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(
            id.into(),
            Conversation {
                backend: antigravity_backend(),
                id: id.into(),
                native_id: "final-stream-1".into(),
                project_id: Value::Null,
                cwd: r"C:\work".into(),
                linux_cwd: String::new(),
                config: cfg,
                title: "Antigravity 会话".into(),
                model: String::new(),
                effort: String::new(),
                permission_mode: Some("default".into()),
                permission_revision: 0,
                available_modes: vec!["default".into()],
                created_at: 1,
                updated_at: 1,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: 0,
                observed_checkpoint_step: None,
        observed_usage_step: None,
                edit_history_head: "agy-head-1".into(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: AntigravityQueue::default(),
                active_turn_id: Some("agy-turn-1".into()),
                passive_wakeup: PassiveWakeupState::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
            last_turn_outcome: Value::Null,
                turns: vec![json!({
                    "id": "agy-turn-1",
                    "status": "inProgress",
                    "items": [
                        { "id": "agy-turn-1-user", "type": "userMessage", "content": [{ "type": "text", "text": "hello" }] }
                    ]
                })].into(),
            },
        );
    }
    ag.handle_session_update(
        id,
        &json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "thinking..." } }),
    )
    .await;
    ag.handle_session_update(
        id,
        &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "你好！" } }),
    )
    .await;
    let conv = ag.conversation(id).await.unwrap();
    assert_eq!(conv.turns[0]["items"].as_array().unwrap().len(), 3);
    assert_eq!(conv.turns[0]["items"][1]["type"], "reasoning");
    assert_eq!(conv.turns[0]["items"][2]["type"], "agentMessage");
    assert_eq!(conv.turns[0]["items"][2]["text"], "你好！");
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
        })].into();
        c.token_usage = json!({
            "last": { "totalTokens": 120_000 },
            "modelContextWindow": 1_048_576,
            "modelContextWindowSource": { "kind": "native", "key": "acp.usage_update.size" }
        });
    }
    // 未设置 contextWindow 时保留原生 1M 上下文窗口。
    let before = ag.detail_authorized("antigravity-audit", Some(&auth)).await.unwrap();
    assert_eq!(before["thread"]["tokenUsage"]["modelContextWindow"], 1_048_576);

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
    let after = ag.detail_authorized("antigravity-audit", Some(&auth)).await.unwrap();
    assert_eq!(after["thread"]["tokenUsage"]["modelContextWindow"], 600_000);
    assert_eq!(after["thread"]["tokenUsage"]["modelContextWindowSource"]["kind"], "instance-setting");
    let metrics = ag.session_metrics("antigravity-audit").await.unwrap();
    assert_eq!(metrics["modelContextWindow"], 600_000);

    // 切到原生 200k 模型时，取 min(600k, 200k) = 200k，不误显示为 600k。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut("antigravity-audit").unwrap();
        c.model = "claude-sonnet-4-6".into();
        c.token_usage["modelContextWindow"] = json!(200_000);
    }
    let small_model = ag.detail_authorized("antigravity-audit", Some(&auth)).await.unwrap();
    assert_eq!(small_model["thread"]["tokenUsage"]["modelContextWindow"], 200_000);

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
    let cleared = ag.detail_authorized("antigravity-audit", Some(&auth)).await.unwrap();
    assert_eq!(cleared["thread"]["tokenUsage"]["modelContextWindow"], 1_048_576);

    // on_context_settings_changed 应关闭空闲 runtime，避免沿用旧 AGY_CLI_AUTO_COMPACT_OVERRIDE 环境变量。
    assert!(ag.runtimes.lock().await.contains_key("antigravity-audit"));
    ag.on_context_settings_changed("antigravity:local").await;
    assert!(!ag.runtimes.lock().await.contains_key("antigravity-audit"));
    rt.client.close().await;
}

#[tokio::test]
async fn external_rewind_on_disk_removes_displayed_turn_and_publishes_thread_reverted() {
    // AGY-008：外部 CLI `/rewind` 后重新发送，读取路径必须移除 Elves 已展示的旧轮次，
    // 并按“先 threadReverted、再由调用方 resync”的顺序通知前端（threadReverted 才会清掉前端缓存与已发送展示）。
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let id = "antigravity-audit";
    let logs = dir
        .path()
        .join("antigravity-cli/brain/audit/.system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    let rows = [
        json!({"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T00:00:00Z","content":"<USER_REQUEST>\n第一轮保留\n</USER_REQUEST>"}),
        json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T00:00:03Z","model":"gemini-4-neon","content":"回答一"}),
        json!({"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T00:01:00Z","content":"<USER_REQUEST>\n被回退的旧第二轮\n</USER_REQUEST>"}),
        json!({"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T00:01:03Z","model":"gemini-4-neon","content":"旧回答"}),
        json!({"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T00:10:00Z","content":"<USER_REQUEST>\n回退后的新第二轮\n</USER_REQUEST>"}),
        json!({"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T00:10:03Z","model":"gemini-4-neon","content":"新回答"}),
    ];
    std::fs::write(
        logs.join("transcript_full.jsonl"),
        format!(
            "{}\n",
            rows.iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join("\n")
        ),
    )
    .unwrap();
    let ts = |s: &str| {
        u64::try_from(
            chrono::DateTime::parse_from_rfc3339(s)
                .unwrap()
                .timestamp_millis(),
        )
        .unwrap()
    };
    let old_head;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        c.discovered = false;
        c.history_loaded = true;
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        c.turns = vec![
            managed_saved_turn(
                "agy-turn-1",
                "第一轮保留",
                "2026-12-02T00:00:00Z",
                "2026-12-02T00:00:05Z",
            ),
            managed_saved_turn(
                "agy-turn-2",
                "被回退的旧第二轮",
                "2026-12-02T00:01:00Z",
                "2026-12-02T00:01:05Z",
            ),
        ]
        .into();
        c.updated_at = ts("2026-12-02T00:01:05Z");
        old_head = c.edit_history_head.clone();
    }
    ag.published_events.lock().unwrap().clear();
    let c0 = ag.conversation(id).await.unwrap();
    assert!(
        ag.sync_local_transcript_from_root(id, c0, dir.path().to_path_buf())
            .await
    );
    let c1 = ag.conversation(id).await.unwrap();
    assert_eq!(turn_user_texts(&c1), ["第一轮保留", "回退后的新第二轮"]);
    assert_eq!(c1.turns[0]["id"], "agy-turn-1");
    assert_ne!(c1.edit_history_head, old_head);
    let reverted_events = ag
        .published_events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e["method"] == "remote/threadReverted" && e["params"]["threadId"] == id)
        .count();
    assert_eq!(reverted_events, 1, "回退只通知一次，且必须在落盘之后发出");

    // 同一份转录再读一遍：不再重复通知。
    ag.published_events.lock().unwrap().clear();
    let c2 = ag.conversation(id).await.unwrap();
    ag.sync_local_transcript_from_root(id, c2, dir.path().to_path_buf())
        .await;
    assert!(
        !ag.published_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["method"] == "remote/threadReverted"),
        "已稳定的会话不得重复发 threadReverted"
    );
    rt.client.close().await;
}

#[tokio::test]
async fn managed_session_appends_and_updates_external_cli_turns_preserving_managed_prefix() {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let id = "antigravity-audit";
    let logs = dir
        .path()
        .join("antigravity-cli/brain/audit/.system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    let path = logs.join("transcript_full.jsonl");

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
    std::fs::write(
        &path,
        format!(
            "{}\n",
            rows_v1.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n")
        ),
    )
    .unwrap();
    let (_, mtime_v1, len_v1) = local_store::find_local_transcript_file(dir.path(), "audit").unwrap();

    let ts = |s: &str| {
        u64::try_from(chrono::DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis())
            .unwrap()
    };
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
    let synced = ag.sync_local_transcript_from_root(id, c0, dir.path().to_path_buf()).await;
    assert!(synced, "v4 缓存升级到 v5 后必须触发重读并补回外部轮次");
    assert!(
        !ag.runtimes.lock().await.contains_key(id),
        "外部新增轮次后应关闭旧的空闲 ACP runtime"
    );
    let c1 = ag.conversation(id).await.unwrap();
    assert_eq!(c1.turns.len(), 5, "3 条托管轮次 + 2 条 CLI 新增轮次");
    assert_eq!(c1.turns[0]["id"], "agy-turn-1");
    assert_eq!(c1.turns[1]["id"], "agy-turn-2");
    assert_eq!(c1.turns[1]["error"]["nativeMessage"], "ACP exited", "保留原有托管错误");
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
    std::fs::write(
        &path,
        format!(
            "{}\n",
            rows_v2.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n")
        ),
    )
    .unwrap();
    let synced2 = ag.sync_local_transcript_from_root(id, c1, dir.path().to_path_buf()).await;
    assert!(synced2);
    let c2 = ag.conversation(id).await.unwrap();
    assert_eq!(c2.turns.len(), 6);
    assert_eq!(c2.turns[4]["id"], "agy-local-turn-30");
    assert!(
        c2.turns[4]["items"].as_array().unwrap().iter().any(|i| i["text"] == "补充说明"),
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
    std::fs::write(
        &path,
        format!(
            "{}\n",
            rows_v3.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n")
        ),
    )
    .unwrap();
    let c3_before = ag.conversation(id).await.unwrap();
    assert!(ag.sync_local_transcript_from_root(id, c3_before, dir.path().to_path_buf()).await);
    let c3 = ag.conversation(id).await.unwrap();
    let ids: Vec<&str> = c3
        .turns
        .iter()
        .filter_map(|t| t["id"].as_str())
        .collect();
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
    let mk_conv = |turns: Vec<Value>, discovered: bool| Conversation {
        backend: antigravity_backend(),
        id: "antigravity-edge".into(),
        native_id: "edge".into(),
        project_id: Value::Null,
        cwd: String::new(),
        linux_cwd: String::new(),
        config: EnvConfig::default(),
        title: String::new(),
        model: String::new(),
        effort: String::new(),
        permission_mode: None,
        permission_revision: 0,
        available_modes: vec![],
        created_at: 1_000,
        updated_at: 1_000,
        pinned: false,
        unread: false,
        deleted: false,
        discovered,
        history_loaded: true,
        local_transcript_mtime_ms: 0,
        local_transcript_len: 0,
        local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
        observed_checkpoint_step: None,
        observed_usage_step: None,
        edit_history_head: "agy-head-0".into(),
        token_usage: Value::Null,
        goal: Value::Null,
        supports_native_goal: None,
        supports_native_fork: None,
        supports_native_fork_history: None,
        supports_native_side: None,
        forked_from: None,
        side: None,
        remote_queue: AntigravityQueue::default(),
        active_turn_id: None,
        passive_wakeup: PassiveWakeupState::default(),
        compaction: json!({"state":"idle"}),
        compaction_model_restore: None,
        superseded_native_ids: Vec::new(),
        rewound_transcript_len: None,
            last_turn_outcome: Value::Null,
        turns: turns.into(),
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
    assert!(!failed_conv.sync_local_turns(only_old.clone(), &[]).tail_changed);
    assert_eq!(failed_conv.turns.len(), 2);

    let mut with_cli = only_old;
    with_cli.push(json!({"id":"agy-local-turn-8","status":"completed","createdAt":30_000,"turnStartedAtMs":30_000,"completedAt":32_000,"items":[{"id":"u8","type":"userMessage","content":[{"type":"text","text":"CLI 新轮"}]}]}));
    let out2 = failed_conv.sync_local_turns(with_cli, &[]);
    assert!(out2.tail_changed);
    assert_eq!(failed_conv.turns.len(), 3);
    assert_eq!(failed_conv.turns[1]["error"]["nativeMessage"], "RESOURCE_EXHAUSTED");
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
    assert!(edited_conv.sync_local_turns(new_native_parsed, &[]).tail_changed);
    assert_eq!(edited_conv.turns.len(), 3);
    assert_eq!(edited_conv.turns[0]["id"], "agy-turn-old");
    assert_eq!(edited_conv.turns[1]["id"], "agy-turn-edited");
    assert_eq!(edited_conv.turns[2]["id"], "agy-local-turn-2");
}

/// AGY-008：用真实解析器处理含 `/rewind` 的转录，再按真实调用口径合并到已保存会话。
fn rewind_sync_conversation(turns: Vec<Value>, discovered: bool) -> Conversation {
    Conversation {
        backend: antigravity_backend(),
        id: "antigravity-rewind".into(),
        native_id: "rewind".into(),
        project_id: Value::Null,
        cwd: String::new(),
        linux_cwd: String::new(),
        config: EnvConfig::default(),
        title: String::new(),
        model: String::new(),
        effort: String::new(),
        permission_mode: None,
        permission_revision: 0,
        available_modes: vec![],
        created_at: 1_000,
        updated_at: 1_000,
        pinned: false,
        unread: false,
        deleted: false,
        discovered,
        history_loaded: true,
        local_transcript_mtime_ms: 0,
        local_transcript_len: 0,
        local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
        observed_checkpoint_step: None,
        observed_usage_step: None,
        edit_history_head: "agy-head-0".into(),
        token_usage: Value::Null,
        goal: Value::Null,
        supports_native_goal: None,
        supports_native_fork: None,
        supports_native_fork_history: None,
        supports_native_side: None,
        forked_from: None,
        side: None,
        remote_queue: AntigravityQueue::default(),
        active_turn_id: None,
        passive_wakeup: PassiveWakeupState::default(),
        compaction: json!({"state":"idle"}),
        compaction_model_restore: None,
        superseded_native_ids: Vec::new(),
        rewound_transcript_len: None,
            last_turn_outcome: Value::Null,
        turns: turns.into(),
    }
}

fn rewind_transcript(rows: &[(u64, &str, &str, &str)]) -> local_store::LocalTranscript {
    let text = rows
        .iter()
        .map(|(step, ty, ts, content)| {
            let user = *ty == "USER_INPUT";
            serde_json::to_string(&json!({
                "step_index": step,
                "source": if user { "USER_EXPLICIT" } else { "MODEL" },
                "type": ty, "status": "DONE", "created_at": ts,
                "content": if user {
                    format!("<USER_REQUEST>\n{content}\n</USER_REQUEST>")
                } else {
                    (*content).to_owned()
                },
            }))
            .unwrap()
        })
        .collect::<Vec<_>>()
        .join("\n");
    local_store::parse_transcript_jsonl(&text, "rewind")
}

fn rfc_ms(ts: &str) -> u64 {
    u64::try_from(
        chrono::DateTime::parse_from_rfc3339(ts)
            .unwrap()
            .timestamp_millis(),
    )
    .unwrap()
}

fn managed_saved_turn(id: &str, text: &str, started: &str, completed: &str) -> Value {
    json!({
        "id": id, "status": "completed",
        "turnStartedAtMs": rfc_ms(started), "turnCompletedAtMs": rfc_ms(completed),
        "items": [{
            "id": format!("{id}-user"), "type": "userMessage", "sentAtMs": rfc_ms(started),
            "content": [{"type": "text", "text": text}]
        }]
    })
}

fn turn_user_texts(conv: &Conversation) -> Vec<String> {
    conv.turns
        .iter()
        .map(|turn| parsed_turn_user_text(turn).unwrap_or_default())
        .collect()
}

fn sync_parsed(
    conv: &mut Conversation,
    parsed: local_store::LocalTranscript,
) -> SyncLocalTurnsOutcome {
    conv.sync_local_turns_with_spawns(
        parsed.turns,
        &parsed.checkpoints,
        &parsed.subagent_spawns,
        &parsed.rewound_turns,
    )
}

#[test]
fn external_rewind_retires_displayed_managed_turn_and_appends_new_branch() {
    // 复现事故形态：Elves 托管会话的第二轮被外部 CLI `/rewind` 回退并改写。
    let mut conv = rewind_sync_conversation(
        vec![
            managed_saved_turn(
                "agy-turn-1",
                "第一轮保留",
                "2026-12-02T00:00:00Z",
                "2026-12-02T00:00:05Z",
            ),
            managed_saved_turn(
                "agy-turn-2",
                "被回退的旧第二轮",
                "2026-12-02T00:01:00Z",
                "2026-12-02T00:01:05Z",
            ),
        ],
        false,
    );
    // 真实事故里旧托管轮次带 `_acpUsage.lastStepIndex`：旧逻辑靠它把旧轮次兜底匹配到新分支，外部新轮次因此一直追加不进来。
    conv.turns[0]["_acpUsage"] = json!({"lastStepIndex": 1});
    conv.turns[1]["_acpUsage"] = json!({"lastStepIndex": 3});
    let parsed = rewind_transcript(&[
        (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
        (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
        (2, "USER_INPUT", "2026-12-02T00:01:00Z", "被回退的旧第二轮"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:01:03Z", "旧回答"),
        (2, "USER_INPUT", "2026-12-02T00:10:00Z", "回退后的新第二轮"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:10:03Z", "新回答"),
    ]);
    let old_head = conv.edit_history_head.clone();
    let outcome = sync_parsed(&mut conv, parsed);
    assert!(outcome.reverted && outcome.tail_changed);
    assert_eq!(turn_user_texts(&conv), ["第一轮保留", "回退后的新第二轮"]);
    assert_eq!(
        conv.turns[0]["id"], "agy-turn-1",
        "未被回退的托管轮次必须原样保留"
    );
    assert_ne!(
        conv.edit_history_head, old_head,
        "回退后历史头必须换成新的唯一值"
    );

    // 再次读到同一份转录：已稳定，不再重复判定为回退。
    let again = rewind_transcript(&[
        (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
        (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
        (2, "USER_INPUT", "2026-12-02T00:01:00Z", "被回退的旧第二轮"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:01:03Z", "旧回答"),
        (2, "USER_INPUT", "2026-12-02T00:10:00Z", "回退后的新第二轮"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:10:03Z", "新回答"),
    ]);
    let head_after = conv.edit_history_head.clone();
    let outcome = sync_parsed(&mut conv, again);
    assert!(!outcome.reverted && !outcome.tail_changed);
    assert_eq!(conv.edit_history_head, head_after);
    assert_eq!(turn_user_texts(&conv), ["第一轮保留", "回退后的新第二轮"]);
}

#[test]
fn external_rewind_with_same_text_resent_still_retires_old_turn() {
    // 回退后重新发送同一句话：旧轮次靠时间窗口与新轮次区分，不能因为文本相同而被误当成同一轮保留。
    let mut conv = rewind_sync_conversation(
        vec![
            managed_saved_turn(
                "agy-turn-1",
                "第一轮保留",
                "2026-12-02T00:00:00Z",
                "2026-12-02T00:00:05Z",
            ),
            managed_saved_turn(
                "agy-turn-2",
                "同一句话",
                "2026-12-02T00:01:00Z",
                "2026-12-02T00:01:05Z",
            ),
        ],
        false,
    );
    let parsed = rewind_transcript(&[
        (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
        (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
        (2, "USER_INPUT", "2026-12-02T00:01:00Z", "同一句话"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:01:03Z", "旧回答"),
        (2, "USER_INPUT", "2026-12-02T00:10:00Z", "同一句话"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:10:03Z", "新回答"),
    ]);
    let outcome = sync_parsed(&mut conv, parsed);
    assert!(outcome.reverted);
    assert_eq!(conv.turns.len(), 2);
    assert_eq!(conv.turns[0]["id"], "agy-turn-1");
    assert_eq!(
        conv.turns[1]["id"], "agy-local-turn-2",
        "旧托管轮次被新的原生轮次接替"
    );
    assert_eq!(
        turn_start_ms(&conv.turns[1]),
        rfc_ms("2026-12-02T00:10:00Z")
    );
}

#[test]
fn external_rewind_keeps_running_and_inherited_turns_and_plain_appends() {
    // 正在执行的轮次即使内容出现在失效分支中也不移除；继承历史轮次不属于当前转录，永不移除。
    let mut conv = rewind_sync_conversation(
        vec![
            json!({"id":"agy-turn-old","status":"completed","_agyInheritedHistory":true,"turnStartedAtMs":rfc_ms("2026-11-30T00:00:00Z"),"items":[{"id":"uo","type":"userMessage","sentAtMs":rfc_ms("2026-11-30T00:00:00Z"),"content":[{"type":"text","text":"旧历史"}]}]}),
            managed_saved_turn(
                "agy-turn-1",
                "第一轮保留",
                "2026-12-02T00:00:00Z",
                "2026-12-02T00:00:05Z",
            ),
            managed_saved_turn(
                "agy-turn-2",
                "执行中的轮次",
                "2026-12-02T00:01:00Z",
                "2026-12-02T00:01:05Z",
            ),
        ],
        false,
    );
    conv.active_turn_id = Some("agy-turn-2".into());
    let parsed = rewind_transcript(&[
        (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
        (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
        (2, "USER_INPUT", "2026-12-02T00:01:00Z", "执行中的轮次"),
        (2, "USER_INPUT", "2026-12-02T00:10:00Z", "另一边的新输入"),
    ]);
    let outcome = sync_parsed(&mut conv, parsed);
    assert!(!outcome.reverted, "正在执行的轮次不得被移除");
    assert!(conv.turns.iter().any(|t| t["id"] == "agy-turn-old"));
    assert!(conv.turns.iter().any(|t| t["id"] == "agy-turn-2"));

    // 没有 `/rewind` 的普通外部续聊：已保存轮次一个不少，只追加新轮。
    let mut plain = rewind_sync_conversation(
        vec![managed_saved_turn(
            "agy-turn-1",
            "第一轮保留",
            "2026-12-02T00:00:00Z",
            "2026-12-02T00:00:05Z",
        )],
        false,
    );
    let outcome = sync_parsed(
        &mut plain,
        rewind_transcript(&[
            (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
            (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
            (2, "USER_INPUT", "2026-12-02T00:10:00Z", "外部续聊"),
        ]),
    );
    assert!(!outcome.reverted && outcome.tail_changed);
    assert_eq!(turn_user_texts(&plain), ["第一轮保留", "外部续聊"]);
}

#[test]
fn external_rewind_replaces_longer_external_tail_without_shrink_guard() {
    // 已展示的尾部含多个外部轮次：回退后新分支更短，也必须以新分支为准，而不是被“不得缩短”保护拦下。
    let mut conv = rewind_sync_conversation(
        vec![managed_saved_turn(
            "agy-turn-1",
            "第一轮保留",
            "2026-12-02T00:00:00Z",
            "2026-12-02T00:00:05Z",
        )],
        false,
    );
    let before = rewind_transcript(&[
        (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
        (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
        (2, "USER_INPUT", "2026-12-02T00:05:00Z", "外部旧二"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:05:03Z", "答二"),
        (4, "USER_INPUT", "2026-12-02T00:06:00Z", "外部旧三"),
        (5, "PLANNER_RESPONSE", "2026-12-02T00:06:03Z", "答三"),
    ]);
    assert!(sync_parsed(&mut conv, before).tail_changed);
    assert_eq!(
        turn_user_texts(&conv),
        ["第一轮保留", "外部旧二", "外部旧三"]
    );

    let after = rewind_transcript(&[
        (0, "USER_INPUT", "2026-12-02T00:00:00Z", "第一轮保留"),
        (1, "PLANNER_RESPONSE", "2026-12-02T00:00:03Z", "回答一"),
        (2, "USER_INPUT", "2026-12-02T00:05:00Z", "外部旧二"),
        (3, "PLANNER_RESPONSE", "2026-12-02T00:05:03Z", "答二"),
        (4, "USER_INPUT", "2026-12-02T00:06:00Z", "外部旧三"),
        (5, "PLANNER_RESPONSE", "2026-12-02T00:06:03Z", "答三"),
        (
            2,
            "USER_INPUT",
            "2026-12-02T00:20:00Z",
            "回退到第二轮后的新输入",
        ),
    ]);
    let outcome = sync_parsed(&mut conv, after);
    assert!(outcome.reverted);
    assert_eq!(
        turn_user_texts(&conv),
        ["第一轮保留", "回退到第二轮后的新输入"]
    );
}

#[test]
fn merge_discovered_session_updates_idle_managed_updated_at_only_with_native_timestamp() {
    let config = EnvConfig::default();
    let mut saved = SavedStore::default();
    assert!(Antigravity::merge_discovered_session(
        &mut saved,
        &config,
        &discovery_entry("managed-ext", "2026-12-01T02:00:00Z"),
        &json!({})
    ));
    let c = saved.conversations.get_mut("antigravity-managed-ext").unwrap();
    c.discovered = false;
    let base_updated = c.updated_at;

    // 缺少原生 updatedAt 时不得用当前时间推进已有托管会话。
    assert!(!Antigravity::merge_discovered_session(
        &mut saved,
        &config,
        &json!({"sessionId":"managed-ext","cwd":"/work/project","title":"原生标题"}),
        &json!({})
    ));
    assert_eq!(saved.conversations["antigravity-managed-ext"].updated_at, base_updated);

    // 正在 Elves 执行中时不被外部列表推进。
    saved.conversations.get_mut("antigravity-managed-ext").unwrap().active_turn_id = Some("agy-turn-live".into());
    assert!(!Antigravity::merge_discovered_session(
        &mut saved,
        &config,
        &discovery_entry("managed-ext", "2026-12-01T04:00:00Z"),
        &json!({})
    ));
    assert_eq!(saved.conversations["antigravity-managed-ext"].updated_at, base_updated);

    // 空闲托管会话收到明确更晚的原生 updatedAt 时推进排序时间。
    saved.conversations.get_mut("antigravity-managed-ext").unwrap().active_turn_id = None;
    assert!(Antigravity::merge_discovered_session(
        &mut saved,
        &config,
        &discovery_entry("managed-ext", "2026-12-01T04:00:00Z"),
        &json!({})
    ));
    assert!(saved.conversations["antigravity-managed-ext"].updated_at > base_updated);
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
        ].into();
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
    assert_eq!(items[0]["content"][1]["url"], "data:image/png;base64,iVBORw0KGgo=");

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
async fn finish_turn_preserves_last_context_usage_instead_of_overwriting_with_turn_cumulative_prompt_usage() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    let id = "antigravity-context-preserve-1";
    let turn_id = "agy-turn-1";
    let cfg = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: r"C:\agy\bin\agy.exe".into(),
    };
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(
            id.into(),
            Conversation {
                backend: antigravity_backend(),
                id: id.into(),
                native_id: "context-preserve-1".into(),
                project_id: Value::Null,
                cwd: r"C:\work".into(),
                linux_cwd: String::new(),
                config: cfg,
                title: "上下文保护测试".into(),
                model: "gemini-4-neon".into(),
                effort: "xhigh".into(),
                permission_mode: Some("bypassPermissions".into()),
                permission_revision: 1,
                available_modes: vec!["default".into(), "bypassPermissions".into()],
                created_at: 1,
                updated_at: 1,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
                observed_checkpoint_step: None,
                observed_usage_step: None,
                edit_history_head: "agy-head-1".into(),
                token_usage: json!({
                    "last": { "totalTokens": 349_666 },
                    "total": { "totalTokens": 349_666 },
                    "modelContextWindow": 1_048_576,
                    "modelContextWindowSource": { "kind": "native", "key": "acp.usage_update.size" }
                }),
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: AntigravityQueue::default(),
                active_turn_id: Some(turn_id.into()),
                passive_wakeup: PassiveWakeupState::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
            last_turn_outcome: Value::Null,
                turns: vec![json!({
                    "id": turn_id,
                    "status": "inProgress",
                    "turnStartedAtMs": 1_000,
                    "items": [{
                        "id": "u1",
                        "type": "userMessage",
                        "content": [{"type": "text", "text": "五步任务"}]
                    }]
                })].into(),
            },
        );
    }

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
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join(native_id)
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_path = logs_dir.join("transcript.jsonl");
    std::fs::write(
        &transcript_path,
        concat!(
            "{\"type\":\"USER_INPUT\",\"step_index\":0,\"created_at\":\"2026-12-01T04:00:00Z\",\"content\":\"hi\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"created_at\":\"2026-12-01T04:00:01Z\",\"model\":\"gemini-4-neon-xhigh\",\"input_tokens\":100,\"cache_read_tokens\":200,\"output_tokens\":50}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":2,\"created_at\":\"2026-12-01T04:00:05Z\",\"model\":\"gemini-4-neon-xhigh\",\"input_tokens\":200,\"cache_read_tokens\":300,\"output_tokens\":60}\n"
        ),
    )
    .unwrap();

    let ag = Antigravity::new(dir.path()).unwrap();
    let id = "antigravity-context-poll-sync-1";
    let cfg = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: r"C:\agy\bin\agy.exe".into(),
    };
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(
            id.into(),
            Conversation {
                backend: antigravity_backend(),
                id: id.into(),
                native_id: native_id.into(),
                project_id: Value::Null,
                cwd: r"C:\work".into(),
                linux_cwd: String::new(),
                config: cfg,
                title: "转录同步测试".into(),
                model: "gemini-4-neon".into(),
                effort: "xhigh".into(),
                permission_mode: Some("default".into()),
                permission_revision: 1,
                available_modes: vec!["default".into()],
                created_at: 1,
                updated_at: 1,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
                observed_checkpoint_step: None,
                observed_usage_step: None,
                edit_history_head: "agy-head-1".into(),
                token_usage: json!({
                    "last": { "totalTokens": 999 },
                    "modelContextWindow": 1_048_576,
                    "modelContextWindowSource": { "kind": "native", "key": "acp.usage_update.size" }
                }),
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: AntigravityQueue::default(),
                active_turn_id: Some("agy-turn-active".into()),
                passive_wakeup: PassiveWakeupState::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
            last_turn_outcome: Value::Null,
                turns: vec![json!({
                    "id": "agy-turn-active",
                    "status": "inProgress",
                    "turnStartedAtMs": 1_000,
                    "items": []
                })].into(),
            },
        );
    }

    // 1) Elves 托管执行中：统计轮询不能用滞后的本地转录覆写实时 ACP usage_update（999）。
    let active_conv = ag.conversation(id).await.unwrap();
    let _ = ag
        .session_metrics_from_root(active_conv, Some(gemini_root.clone()))
        .await
        .unwrap();
    assert_eq!(ag.conversation(id).await.unwrap().token_usage["last"]["totalTokens"], 999);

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
    assert_eq!(synced.token_usage["modelContextWindowSource"]["kind"], "native");

    // 3) 末步之后紧跟自动压缩 CHECKPOINT 且尚未落盘下一步骤时，不拿压缩前步骤覆写已缩小的上下文。
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().append(true).open(&transcript_path).unwrap();
        writeln!(
            f,
            "{{\"type\":\"CHECKPOINT\",\"source\":\"SYSTEM\",\"status\":\"DONE\",\"step_index\":3,\"created_at\":\"2026-12-01T04:00:10Z\",\"content\":\"# Resuming from a compaction\"}}"
        )
        .unwrap();
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(id).unwrap();
        conv.token_usage["last"]["totalTokens"] = json!(24_000);
        conv.observed_usage_step = None;
    }
    let post_cp_conv = ag.conversation(id).await.unwrap();
    let _ = ag
        .session_metrics_from_root(post_cp_conv, Some(gemini_root))
        .await
        .unwrap();
    assert_eq!(
        ag.conversation(id).await.unwrap().token_usage["last"]["totalTokens"],
        24_000,
        "自动压缩检查点之后尚无新模型调用时，不得把上下文回退到压缩前步数"
    );
}

#[tokio::test]
async fn agy_displayed_turn_projects_real_timestamps_and_skips_streaming_or_replay() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    let id = "antigravity-ts-display";
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(
            id.to_owned(),
            Conversation {
                backend: antigravity_backend(),
                id: id.to_owned(),
                native_id: "native-ts-display".to_owned(),
                project_id: Value::Null,
                cwd: dir.path().to_string_lossy().into_owned(),
                linux_cwd: String::new(),
                config: EnvConfig {
                    distribution: String::new(),
                    user: String::new(),
                    executable: r"C:\agy\bin\agy.exe".into(),
                },
                title: "时间展示测试".to_owned(),
                model: "gemini-3-pro".to_owned(),
                effort: String::new(),
                permission_mode: Some("default".to_owned()),
                permission_revision: 1,
                available_modes: vec!["default".to_owned()],
                created_at: 1_700_000_000_000,
                updated_at: 1_700_000_010_000,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
                observed_checkpoint_step: None,
                observed_usage_step: None,
                edit_history_head: String::new(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: AntigravityQueue::default(),
                active_turn_id: None,
                passive_wakeup: PassiveWakeupState::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
            last_turn_outcome: Value::Null,
                turns: vec![].into(),
            },
        );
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
    assert_eq!(legacy_turn_end["items"][1]["sentAtMs"], 1_700_000_026_000u64);

    // 3) ACP session/load 无时间戳回放轮次：剥离内部标记且绝不投影伪造时间。
    let replayed_turns = projection::collect_replay_turns(
        &[
            json!({ "sessionUpdate": "user_message", "content": { "type": "text", "text": "回放问" } }),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "回放答" } }),
        ],
        1_799_999_999_000,
    );
    let displayed_replay = conv.displayed_turn(&replayed_turns[0]);
    assert!(displayed_replay.get("_agyReplayedWithoutTimestamps").is_none());
    assert!(displayed_replay["items"][0].get("sentAtMs").is_none());
    assert!(displayed_replay["items"][1].get("sentAtMs").is_none());
}

#[tokio::test]
async fn agy_sidebar_projects_persistent_error_rate_limit_and_exact_waiting_flags() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    let id = "antigravity-status-sync";
    let cfg = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: r"C:\agy\bin\agy.exe".into(),
    };
    let inst_id = cfg.instance_id();
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(
            id.to_owned(),
            Conversation {
                backend: antigravity_backend(),
                id: id.to_owned(),
                native_id: "native-status-sync".to_owned(),
                project_id: Value::Null,
                cwd: dir.path().to_string_lossy().into_owned(),
                linux_cwd: String::new(),
                config: cfg,
                title: "状态图标测试".to_owned(),
                model: "gemini-3-pro".to_owned(),
                effort: String::new(),
                permission_mode: Some("default".to_owned()),
                permission_revision: 1,
                available_modes: vec!["default".to_owned()],
                created_at: 1_700_000_000_000,
                updated_at: 1_700_000_010_000,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
                observed_checkpoint_step: None,
                observed_usage_step: None,
                edit_history_head: String::new(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: AntigravityQueue::default(),
                active_turn_id: None,
                passive_wakeup: PassiveWakeupState::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
            last_turn_outcome: Value::Null,
                turns: vec![json!({
                    "id": "agy-turn-failed",
                    "status": "failed",
                    "turnCompletedAtMs": 1_700_000_010_000u64,
                    "error": {
                        "source": "antigravity",
                        "nativeMessage": "RESOURCE_EXHAUSTED",
                        "message": "Weekly quota exhausted"
                    }
                })].into(),
            },
        );
    }

    // 1) 空闲失败轮次即使已读，侧栏也持续投影 lastTurnOutcome(rateLimit) 与 priority.attentionState = error。
    let mut sidebar = json!({"recent": [], "pinnedThreads": [], "projects": []});
    ag.merge_sidebar_instances(&mut sidebar, Some(&[inst_id.clone()]))
        .await;
    let row = &sidebar["recent"][0];
    assert_eq!(row["lastTurnOutcome"]["status"], "failed");
    assert_eq!(row["lastTurnOutcome"]["kind"], "rateLimit");
    assert_eq!(row["priority"]["attentionState"], "error");
    assert_eq!(row["priority"]["error"], true);

    // 2) apply_waiting_requests 精确区分问答与审批，未知方法不猜成审批。
    let conv = ag.conversation(id).await.unwrap();
    let mut reply_view = conv.view(true, "audit", None, None);
    assert_eq!(reply_view["status"]["activeFlags"], json!([]));
    apply_waiting_requests(
        &mut reply_view,
        vec![json!({ "method": "item/tool/requestUserInput" })],
    );
    assert_eq!(reply_view["status"]["type"], "waiting");
    assert_eq!(reply_view["status"]["activeFlags"], json!(["waitingOnUserInput"]));
    assert_eq!(reply_view["priority"]["attentionState"], "waiting");

    let mut approval_view = conv.view(true, "audit", None, None);
    apply_waiting_requests(
        &mut approval_view,
        vec![json!({ "method": "item/fileChange/requestApproval" })],
    );
    assert_eq!(approval_view["status"]["activeFlags"], json!(["waitingOnApproval"]));

    // 3) 新一轮运行中时立即清除旧异常标志。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        c.active_turn_id = Some("agy-turn-next".into());
        c.turns.push(json!({ "id": "agy-turn-next", "status": "inProgress" }));
    }
    let mut active_sidebar = json!({"recent": [], "pinnedThreads": [], "projects": []});
    ag.merge_sidebar_instances(&mut active_sidebar, Some(&[inst_id]))
        .await;
    let active_row = &active_sidebar["recent"][0];
    assert!(active_row["lastTurnOutcome"].is_null());
    assert_eq!(active_row["priority"]["attentionState"], "active");
    assert_eq!(active_row["priority"]["error"], false);
}

#[tokio::test]
async fn antigravity_detail_history_fingerprint_and_page_limit() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    // 隔离宿主机真实 ~/.gemini 目录，避免测试触及开发者本机数据。
    *ag.test_gemini_root.lock().unwrap() = Some(dir.path().to_path_buf());
    let id = "agy-12345678-1234-4123-8123-123456789abc";
    let cfg = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: r"C:\agy\bin\agy.exe".into(),
    };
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
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(
            id.to_owned(),
            Conversation {
                backend: antigravity_backend(),
                id: id.to_owned(),
                native_id: "12345678-1234-4123-8123-123456789abc".to_owned(),
                project_id: Value::Null,
                cwd: dir.path().to_string_lossy().into_owned(),
                linux_cwd: String::new(),
                config: cfg,
                title: "指纹与轻分页测试".to_owned(),
                model: "gemini-4-neon".to_owned(),
                effort: "high".to_owned(),
                permission_mode: Some("default".to_owned()),
                permission_revision: 1,
                available_modes: vec!["default".to_owned()],
                created_at: 1_700_000_000_000,
                updated_at: 1_700_000_060_000,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
                observed_checkpoint_step: None,
                observed_usage_step: None,
                edit_history_head: String::new(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: AntigravityQueue::default(),
                active_turn_id: None,
                passive_wakeup: PassiveWakeupState::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
            last_turn_outcome: Value::Null,
                turns: turns.into(),
            },
        );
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
        .history_authorized(&json!({ "threadId": id, "cursor": Value::Null, "limit": 4 }), None)
        .await
        .unwrap();
    let first_ids: Vec<&str> = first["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap())
        .collect();
    assert_eq!(first_ids, vec!["agy-turn-6", "agy-turn-5", "agy-turn-4", "agy-turn-3"]);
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
            ag.history_authorized(&json!({ "threadId": id, "cursor": Value::Null, "limit": bad }), None)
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
    assert_eq!(hit.resolved.len(), 1, "TTL 内应真实命中缓存返回 sentinel 子代理");

    // 超过 1500ms 后活跃态缓存自动失效并触发重扫（测试隔离目录无子转录 -> 空列表）
    {
        let mut cache = ag.subagent_discovery_cache.lock().await;
        cache.get_mut(id).unwrap().created_at = Instant::now() - std::time::Duration::from_secs(2);
    }
    let expired = ag.discover_resolved_subagents(&conv, None).await.unwrap();
    assert!(expired.resolved.is_empty(), "活跃态或无父转录超过 1500ms 后必须失效重扫");

    // 5) /rewind 缩减轮次后，缓存不得被旧 parent_turn_count 永久锁死，新扫描 scan_seq 更大应正常写回
    let mut rewound = conv.clone();
    rewound.turns.truncate(3);
    let rewound_res = ag.discover_resolved_subagents(&rewound, None).await.unwrap();
    assert!(rewound_res.complete);
    {
        let cache = ag.subagent_discovery_cache.lock().await;
        let entry = cache.get(id).expect("缩轮后新扫描必须成功写回缓存");
        assert_eq!(entry.parent_turn_count, 3, "缩轮后的缓存条目必须更新为新的轮次数");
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
    assert_ne!(base_sig, subagents::turns_subagent_signature(&mutated_output));
    let mut mutated_arg = base_turn.clone();
    mutated_arg[0]["items"][0]["arguments"]["Action"] = json!("kill_all");
    assert_ne!(base_sig, subagents::turns_subagent_signature(&mutated_arg));
    let mut mutated_native = base_turn.clone();
    mutated_native[0]["items"][0]["_agySubagentNativeId"] = json!("child-2");
    assert_ne!(base_sig, subagents::turns_subagent_signature(&mutated_native));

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
    // 1) SharedTurns：clone 零深拷贝共享 Arc，写入时写时复制互不干扰。
    let shared_a: SharedTurns = vec![json!({ "id": "t-1", "status": "completed" })].into();
    let mut shared_b = shared_a.clone();
    assert!(
        Arc::ptr_eq(&shared_a.0, &shared_b.0),
        "SharedTurns clone 必须共享底层 Arc 指针避免锁内深拷贝历史"
    );
    shared_b.push(json!({ "id": "t-2", "status": "completed" }));
    assert!(!Arc::ptr_eq(&shared_a.0, &shared_b.0), "写入时应触发 Arc::make_mut 写时复制");
    assert_eq!(shared_a.len(), 1);
    assert_eq!(shared_b.len(), 2);

    // 2) 已读会话 markRead 幂等短路：不写盘也不广播 remote/sidebarChanged。
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(dir.path().to_path_buf());
    let (_auth_dir, auth) = crate::tests::service_dispatch_fixture().await;
    let id = "agy-mark-read-idempotent";
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(
            id.to_owned(),
            Conversation {
                backend: antigravity_backend(),
                id: id.to_owned(),
                native_id: "11111111-1111-4111-8111-111111111111".to_owned(),
                project_id: Value::Null,
                cwd: dir.path().to_string_lossy().into_owned(),
                linux_cwd: String::new(),
                config: EnvConfig {
                    distribution: String::new(),
                    user: String::new(),
                    executable: r"C:\agy\bin\agy.exe".into(),
                },
                title: "已读幂等测试".to_owned(),
                model: "gemini-4-neon".to_owned(),
                effort: "high".to_owned(),
                permission_mode: Some("default".to_owned()),
                permission_revision: 1,
                available_modes: vec!["default".to_owned()],
                created_at: 1_700_000_000_000,
                updated_at: 1_700_000_060_000,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
                observed_checkpoint_step: None,
                observed_usage_step: None,
                edit_history_head: String::new(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: AntigravityQueue::default(),
                active_turn_id: None,
                passive_wakeup: PassiveWakeupState::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
            last_turn_outcome: Value::Null,
                turns: shared_a,
            },
        );
        ag.persist_locked(&mut saved, None).await.unwrap();
    }
    let before_changes = crate::storage::test_changes(dir.path());
    let mut events = auth.controller.events.subscribe();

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
        matches!(events.try_recv(), Err(tokio::sync::broadcast::error::TryRecvError::Empty)),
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
async fn discovery_reads_local_sqlite_summaries_without_spawning_acp() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    let gemini_root = dir.path().join("fake-gemini");
    let cli_dir = gemini_root.join("antigravity-cli");
    let conv_dir = cli_dir.join("conversations");
    std::fs::create_dir_all(&conv_dir).unwrap();
    // 在盘存在对话轨迹文件（.db 与 .pb 两种均支持）；missing-on-disk 不在盘必须过滤。
    for name in [
        "sess-top-1.db",
        "sess-preview-2.pb",
        "sess-subagent-3.db",
        "sess-empty-4.db",
        "sess-desktop-5.db",
    ] {
        std::fs::write(conv_dir.join(name), b"").unwrap();
    }
    let db_path = cli_dir.join("conversation_summaries.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
                 CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL DEFAULT '',
                    preview TEXT NOT NULL DEFAULT '',
                    step_count INTEGER NOT NULL DEFAULT 0,
                    last_modified_time DATETIME NOT NULL,
                    workspace_uris TEXT NOT NULL DEFAULT '',
                    parent_conversation_id TEXT NOT NULL DEFAULT '',
                    nesting_depth INTEGER NOT NULL DEFAULT 0,
                    app_data_dir TEXT NOT NULL DEFAULT ''
                 );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            rusqlite::params![
                "sess-top-1",
                "顶层标题",
                "旧预览",
                12,
                "2026-12-02 10:00:00.1234567+00:00",
                r#"["file:///e%3A/demo/project"]"#,
                "",
                0,
                "antigravity-cli"
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            rusqlite::params![
                "sess-preview-2",
                "",
                "回退预览标题",
                3,
                "2026-12-02 09:30:00+00:00",
                r#"["file:///E:/demo/other%20dir"]"#,
                "",
                0,
                ""
            ],
        )
        .unwrap();
        // 子代理必须排除。
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            rusqlite::params![
                "sess-subagent-3",
                "子代理",
                "",
                5,
                "2026-12-02 10:05:00+00:00",
                r#"["file:///E:/demo/project"]"#,
                "sess-top-1",
                1,
                "antigravity-cli"
            ],
        )
        .unwrap();
        // 0 步且无标题/预览的空壳行必须排除。
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            rusqlite::params![
                "sess-empty-4",
                "",
                "",
                0,
                "0001-01-01 00:00:00+00:00",
                "",
                "",
                0,
                "antigravity-cli"
            ],
        )
        .unwrap();
        // 桌面 App 专用目录行不得混入 CLI 默认目录发现结果。
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            rusqlite::params![
                "sess-desktop-5",
                "桌面会话",
                "",
                10,
                "2026-12-02 10:06:00+00:00",
                r#"["file:///E:/demo/project"]"#,
                "",
                0,
                "antigravity"
            ],
        )
        .unwrap();
        // 磁盘已删的幽灵索引行必须排除。
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            rusqlite::params![
                "sess-missing-6",
                "已删幽灵",
                "",
                4,
                "2026-12-02 10:07:00+00:00",
                r#"["file:///E:/demo/project"]"#,
                "",
                0,
                "antigravity-cli"
            ],
        )
        .unwrap();
    }
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);
    let cfg = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        // 故意指向不存在的可执行文件：若尝试启动 agy acp 必然报错，借此证明 100% 纯只读。
        executable: dir.path().join("missing-agy.exe").to_string_lossy().into_owned(),
    };
    let sidebar = json!({
        "projects": [{ "id": "proj-1", "cwd": r"E:\demo\project" }],
        "recent": [],
        "pinnedThreads": []
    });
    ag.published_events.lock().unwrap().clear();
    let changed = ag.discover_in_and_notify(&cfg, &sidebar).await.unwrap();
    assert!(changed, "首次只读发现应导入外部会话并返回 changed=true");
    let s1 = ag.conversation("antigravity-sess-top-1").await.unwrap();
    assert_eq!(s1.title, "顶层标题");
    assert_eq!(s1.cwd, r"E:\demo\project");
    assert_eq!(s1.project_id, json!("proj-1"));
    assert!(s1.discovered);
    let s2 = ag.conversation("antigravity-sess-preview-2").await.unwrap();
    assert_eq!(s2.title, "回退预览标题");
    assert_eq!(s2.cwd, r"E:\demo\other dir");
    assert!(ag.conversation("antigravity-sess-subagent-3").await.is_err());
    assert!(ag.conversation("antigravity-sess-empty-4").await.is_err());
    assert!(ag.conversation("antigravity-sess-desktop-5").await.is_err());
    assert!(ag.conversation("antigravity-sess-missing-6").await.is_err());
    {
        let events = ag.published_events.lock().unwrap();
        assert!(
            events.iter().any(|e| e["method"] == "remote/sidebarChanged"),
            "只读发现新增会话后应广播 remote/sidebarChanged"
        );
    }

    // TTL 内再次触发必须短路，不重复扫库也不广播事件。
    assert!(!ag.should_schedule_discovery("antigravity:local").await);
    ag.published_events.lock().unwrap().clear();
    let changed_again = ag.discover_in_and_notify(&cfg, &sidebar).await.unwrap();
    assert!(!changed_again);
    assert!(ag.published_events.lock().unwrap().is_empty());
}

#[tokio::test]
async fn discovery_handles_missing_or_corrupt_sqlite_safely_with_cooldown() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    let gemini_root = dir.path().join("empty-gemini");
    std::fs::create_dir_all(&gemini_root).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let cfg = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: dir.path().join("missing-agy.exe").to_string_lossy().into_owned(),
    };
    let sidebar = json!({ "projects": [], "recent": [], "pinnedThreads": [] });

    // 1) 未初始化的全新环境（无 conversation_summaries.db）应静默返回空列表而非报错。
    ag.discover_in(&cfg, &sidebar).await.unwrap();
    assert!(ag.last_discovery_error("antigravity:local").await.is_none());

    // 2) 损坏的 SQLite 文件应报错并写入 60s 退避冷却，防止高频重复打开损坏文件。
    ag.discoveries.lock().await.clear();
    let cli_dir = gemini_root.join("antigravity-cli");
    std::fs::create_dir_all(cli_dir.join("conversations")).unwrap();
    std::fs::write(cli_dir.join("conversations/s1.db"), b"").unwrap();
    std::fs::write(cli_dir.join("conversation_summaries.db"), b"not-a-sqlite-file").unwrap();
    assert!(ag.discover_in(&cfg, &sidebar).await.is_err());
    assert!(!ag.should_schedule_discovery("antigravity:local").await);
    assert!(ag.last_discovery_error("antigravity:local").await.is_some());
    // 冷却期内再次调用必须直接短路。
    ag.discover_in(&cfg, &sidebar).await.unwrap();
}

#[tokio::test]
async fn discovery_imports_app_sessions_and_reports_partial_directory_failure() {
    // AGY-002：桌面 App 目录的会话必须进入列表；某个产品目录读取失败时其余目录照常导入，
    // 失败原因写入发现错误状态（侧栏可见），目录恢复后错误清除。
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    let gemini_root = dir.path().join("fake-gemini");
    let write_db = |product: &str, id: &str, title: &str| {
        let product_dir = gemini_root.join(product);
        std::fs::create_dir_all(product_dir.join("conversations")).unwrap();
        std::fs::write(
            product_dir.join("conversations").join(format!("{id}.db")),
            b"",
        )
        .unwrap();
        let conn =
            rusqlite::Connection::open(product_dir.join("conversation_summaries.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL DEFAULT '',
                    preview TEXT NOT NULL DEFAULT '',
                    step_count INTEGER NOT NULL DEFAULT 0,
                    last_modified_time DATETIME NOT NULL,
                    workspace_uris TEXT NOT NULL DEFAULT '',
                    parent_conversation_id TEXT NOT NULL DEFAULT '',
                    nesting_depth INTEGER NOT NULL DEFAULT 0,
                    app_data_dir TEXT NOT NULL DEFAULT ''
                 );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,'',3,'2026-12-02 10:00:00+00:00','','',0,?3)",
            rusqlite::params![id, title, product],
        )
        .unwrap();
    };
    write_db("antigravity-cli", "sess-cli-1", "CLI 会话");
    write_db("antigravity", "sess-app-1", "App 独有会话");
    let ide_db = gemini_root.join("antigravity-ide/conversation_summaries.db");
    std::fs::create_dir_all(ide_db.parent().unwrap()).unwrap();
    std::fs::write(&ide_db, b"not-a-sqlite-file").unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);
    let cfg = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: dir
            .path()
            .join("missing-agy.exe")
            .to_string_lossy()
            .into_owned(),
    };
    let sidebar = json!({ "projects": [], "recent": [], "pinnedThreads": [] });

    assert!(ag.discover_in_and_notify(&cfg, &sidebar).await.unwrap());
    assert_eq!(
        ag.conversation("antigravity-sess-cli-1")
            .await
            .unwrap()
            .title,
        "CLI 会话"
    );
    let app = ag.conversation("antigravity-sess-app-1").await.unwrap();
    assert_eq!(app.title, "App 独有会话");
    assert!(app.discovered);
    let failure = ag.last_discovery_error("antigravity:local").await.unwrap();
    assert!(
        failure.contains("部分产品目录读取失败") && failure.contains("antigravity-ide"),
        "{failure}"
    );
    // 部分失败不进入 60 秒退避冷却，按正常节流周期继续发现。
    assert!(!ag.should_schedule_discovery("antigravity:local").await);

    // 目录恢复后错误清除。
    std::fs::remove_file(&ide_db).unwrap();
    ag.discoveries.lock().await.clear();
    ag.discover_in_and_notify(&cfg, &sidebar).await.unwrap();
    assert!(ag.last_discovery_error("antigravity:local").await.is_none());
}

#[tokio::test]
async fn discovery_inflight_guard_deduplicates_concurrent_triggers() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    assert!(ag.should_schedule_discovery("antigravity:local").await);
    let guard = ag
        .try_acquire_discovery_inflight("antigravity:local")
        .expect("首次应成功拿到在途守卫");
    assert!(
        ag.try_acquire_discovery_inflight("antigravity:local")
            .is_none(),
        "并发第二次申请必须被去重"
    );
    assert!(!ag.should_schedule_discovery("antigravity:local").await);
    drop(guard);
    assert!(ag.should_schedule_discovery("antigravity:local").await);
}

#[tokio::test]
async fn discovery_canonicalizes_legacy_desktop_project_id_and_handles_persist_failure() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    let gemini_root = dir.path().join("gemini-proj");
    let cli_dir = gemini_root.join("antigravity-cli");
    let conv_dir = cli_dir.join("conversations");
    std::fs::create_dir_all(&conv_dir).unwrap();
    std::fs::write(conv_dir.join("sess-proj-1.db"), b"").unwrap();
    {
        let conn = rusqlite::Connection::open(cli_dir.join("conversation_summaries.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL DEFAULT '',
                    preview TEXT NOT NULL DEFAULT '',
                    step_count INTEGER NOT NULL DEFAULT 0,
                    last_modified_time DATETIME NOT NULL,
                    workspace_uris TEXT NOT NULL DEFAULT '',
                    parent_conversation_id TEXT NOT NULL DEFAULT '',
                    nesting_depth INTEGER NOT NULL DEFAULT 0,
                    app_data_dir TEXT NOT NULL DEFAULT ''
                 );
                 INSERT INTO conversation_summaries VALUES (
                    'sess-proj-1', '项目归组测试', '', 2,
                    '2026-12-02 10:00:00+00:00',
                    '[\"file:///E:/demo/shared\"]', '', 0, 'antigravity-cli'
                 );",
        )
        .unwrap();
    }
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);
    let cfg = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: dir.path().join("missing-agy.exe").to_string_lossy().into_owned(),
    };

    // 1) 启动期仅有 desktopProjectId，随后正式 sidebar 拥有规范 serverProjectId：
    //    merge_sidebar_instances 须映射到规范 id 并挂入 project.threads；下次发现同步升级持久化 project_id。
    let startup_sidebar = json!({
        "projects": [{ "id": "desktop-proj-old", "cwd": r"E:\demo\shared", "threads": [] }],
        "recent": [],
        "pinnedThreads": []
    });
    assert!(ag.discover_in_and_notify(&cfg, &startup_sidebar).await.unwrap());
    assert_eq!(
        ag.conversation("antigravity-sess-proj-1").await.unwrap().project_id,
        json!("desktop-proj-old")
    );
    let mut full_sidebar = json!({
        "projects": [{
            "id": "server-proj-canonical",
            "desktopProjectId": "desktop-proj-old",
            "cwd": r"E:\demo\shared",
            "threads": []
        }],
        "recent": [],
        "pinnedThreads": []
    });
    ag.merge_sidebar_instances(&mut full_sidebar, Some(&["antigravity:local".into()]))
        .await;
    assert_eq!(full_sidebar["projects"][0]["threads"].as_array().unwrap().len(), 1);
    assert_eq!(
        full_sidebar["projects"][0]["threads"][0]["projectId"],
        json!("server-proj-canonical")
    );

    // 冷却过后再次发现时，持久化 project_id 也自动升级为规范 id。
    ag.discoveries.lock().await.clear();
    assert!(ag.discover_in_and_notify(&cfg, &full_sidebar).await.unwrap());
    assert_eq!(
        ag.conversation("antigravity-sess-proj-1").await.unwrap().project_id,
        json!("server-proj-canonical")
    );

    // 2) 当 persist_locked 失败（storage_failed=true）时必须返回 Err、写入冷却且不得误广播 remote/sidebarChanged。
    std::fs::write(conv_dir.join("sess-proj-2.db"), b"").unwrap();
    {
        let conn = rusqlite::Connection::open(cli_dir.join("conversation_summaries.db")).unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('sess-proj-2','落盘失败测试','',1,'2026-12-02 10:05:00+00:00','[\"file:///E:/demo/shared\"]','',0,'antigravity-cli')",
            [],
        )
        .unwrap();
    }
    ag.discoveries.lock().await.clear();
    ag.storage_failed.store(true, Ordering::Release);
    ag.published_events.lock().unwrap().clear();
    assert!(ag.discover_in_and_notify(&cfg, &full_sidebar).await.is_err());
    assert!(ag.published_events.lock().unwrap().is_empty());
    assert!(!ag.should_schedule_discovery("antigravity:local").await);
    assert!(ag.last_discovery_error("antigravity:local").await.is_some());
}

#[tokio::test]
async fn passive_wakeup_enters_active_guards_send_and_steer_and_settles_on_yielded_transcript() {
    let (dir, ag, auth, _rt) = audit_fixture("", false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = dir.path().join("gemini-passive");
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_path = logs_dir.join("transcript.jsonl");
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);

    // 初始化一个已完成的托管末轮（模拟 400 错误后 session/prompt 提前返回，active_turn_id = None）。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-completed",
            "status": "completed",
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "执行检查" }] },
                { "id": "agy-msg-1", "type": "agentMessage", "status": "completed", "text": "⚠ FAILED_PRECONDITION" }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.passive_wakeup.clear_active();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.published_events.lock().unwrap().clear();

    // 1) 空闲态下单独收到 usage_update 或已终态 tool_call_update 不得误进入被动活跃态。
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "usage_update", "used": 1000, "size": 1000000 }),
    )
    .await;
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "late-done",
            "status": "completed",
            "title": "read_file"
        }),
    )
    .await;
    assert!(!ag.conversation(tid).await.unwrap().active());

    // 2) 收到真实执行流（agent_message_chunk）立即进入被动活跃态并广播 thread/status/changed(active)。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "后台任务完成，自动继续执行。" }
        }),
    )
    .await;
    let active_conv = ag.conversation(tid).await.unwrap();
    assert!(active_conv.active());
    assert_eq!(active_conv.passive_wakeup.turn_id(), Some("agy-turn-completed"));
    assert!(active_conv.passive_wakeup.started_at_ms.is_some());
    assert!(active_conv.editable_last_message().is_none());
    let view = active_conv.view(false, "ep", None, Some(false));
    assert_eq!(view["status"]["type"], "active");
    assert_eq!(view["priority"]["active"], true);
    assert!(ag.published_events.lock().unwrap().iter().any(|ev| {
        ev["method"] == "thread/status/changed"
            && ev["params"]["threadId"] == tid
            && ev["params"]["status"]["type"] == "active"
    }));

    // 3) 被动活跃态下发送新消息必须走入队，且 steerQueued 返回 409 并保留队列。
    let queued_resp = ag
        .command("send", &json!({ "threadId": tid, "prompt": "稍后检查" }), &auth)
        .await
        .unwrap();
    assert_eq!(queued_resp["queued"], true);
    let msg_id = queued_resp["queuedMessage"]["id"].as_str().unwrap().to_owned();
    let steer_err = ag
        .command("steerQueued", &json!({ "threadId": tid, "messageId": msg_id }), &auth)
        .await
        .unwrap_err();
    assert!(steer_err.to_string().contains("原生异步续跑中"));
    let after_steer_409 = ag.conversation(tid).await.unwrap();
    assert_eq!(after_steer_409.remote_queue.messages.len(), 1);
    assert!(
        !after_steer_409.remote_queue.paused,
        "被动活跃态拒绝 steerQueued(409) 不得误暂停整条队列"
    );
    assert_eq!(
        after_steer_409.remote_queue.messages[0].state, "queued",
        "被动活跃态拒绝 steerQueued(409) 后消息必须保持 queued"
    );

    // 4) 若转录尾行处于 ERROR_MESSAGE（如 4s EOF 重试），usage_update 后必须保持活跃、不闪退空闲。
    std::fs::write(
        &transcript_path,
        concat!(
            r#"{"step_index":10,"type":"PLANNER_RESPONSE","status":"ERROR"}"#,
            "\n",
            r#"{"step_index":11,"type":"ERROR_MESSAGE","status":"DONE","error":"EOF"}"#,
            "\n"
        ),
    )
    .unwrap();
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "usage_update", "used": 2000, "size": 1000000 }),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(160)).await;
    assert!(
        ag.conversation(tid).await.unwrap().active(),
        "ERROR_MESSAGE 重试期不得误判已结束"
    );

    // 5) 转录尾行落盘 PLANNER_RESPONSE(DONE, tool_calls=[]) 后收到 usage_update，快速收敛回 idle 并收尾 inProgress 文本。
    ag.published_events.lock().unwrap().clear();
    std::fs::write(
        &transcript_path,
        r#"{"step_index":12,"type":"PLANNER_RESPONSE","status":"DONE","content":"后台任务完成，自动继续执行。"}"#,
    )
    .unwrap();
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "usage_update", "used": 3000, "size": 1000000 }),
    )
    .await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("被动唤醒应在转录确认 DONE 后收敛回 idle");

    let settled = ag.conversation(tid).await.unwrap();
    assert_eq!(settled.passive_wakeup.turn_id, None);
    assert_eq!(settled.turns[0]["status"], "completed");
    let last_msg = settled.turns[0]["items"].as_array().unwrap().last().unwrap();
    assert_eq!(last_msg["type"], "agentMessage");
    assert_eq!(last_msg["status"], "completed");
    assert!(last_msg["sentAtMs"].as_u64().is_some());
    assert!(ag.published_events.lock().unwrap().iter().any(|ev| {
        ev["method"] == "thread/status/changed"
            && ev["params"]["threadId"] == tid
            && ev["params"]["status"]["type"] == "idle"
    }));
}

#[tokio::test]
async fn passive_wakeup_stop_sends_session_cancel_and_disconnect_finalizes_non_subagent_tools() {
    let dir = tempfile::tempdir().unwrap();
    let cancel_marker = dir.path().join("cancel-called.txt");
    let marker_js = serde_json::to_string(&cancel_marker.to_string_lossy().into_owned()).unwrap();
    let (_auth_dir, auth) = crate::tests::service_dispatch_fixture().await;
    let ag = Antigravity::new(dir.path()).unwrap();
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .args([
            "-e",
            &format!(
                "const fs=require('fs');require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);if(q.method==='session/cancel'){{fs.writeFileSync({marker_js},q.params?.sessionId||'ok');return;}}if(q.id===undefined)return;if(q.method==='fixture/ready'){{console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));return;}}}});"
            ),
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
    client
        .request_with_timeout("fixture/ready", json!({}), Some(Duration::from_secs(10)))
        .await
        .unwrap();
    let tid = "antigravity-passive-stop";
    let rt = Arc::new(ActiveRuntime::standalone(
        client,
        "passive-stop-native".into(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    let c: Conversation = serde_json::from_value(json!({
        "id": tid, "nativeId": "passive-stop-native", "projectId": null,
        "cwd": dir.path(), "linuxCwd": "",
        "config": { "executable": dir.path().join("missing-agy.exe") },
        "title": "被动唤醒停止测试", "model": "test-model", "effort": "high",
        "permissionMode": "default", "createdAt": 1, "updatedAt": 1,
        "pinned": false, "unread": false, "deleted": false, "historyLoaded": true,
        "activeTurnId": null,
        "turns": [{
            "id": "agy-turn-1", "status": "completed", "turnStartedAtMs": 1000, "completedAt": 2000,
            "items": [{
                "id": "agy-tool-sub-1", "type": "collabAgentToolCall", "source": "antigravity",
                "status": "inProgress", "_agySpawnAccepted": true
            }]
        }]
    }))
    .unwrap();
    ag.saved.lock().await.conversations.insert(c.id.clone(), c);
    {
        let mut saved = ag.saved.lock().await;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.runtimes.lock().await.insert(tid.into(), rt.clone());
    ag.spawn_runtime_pumps(tid.into(), rt.clone(), channels);

    // 收到进行中的非子代理工具调用，进入被动活跃态。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "cmd-1",
            "kind": "execute",
            "title": "cargo test",
            "status": "in_progress"
        }),
    )
    .await;
    assert!(ag.conversation(tid).await.unwrap().active());

    // 点击停止必须向存活 ACP 连接下发真实 session/cancel，并在短静默后收敛回 idle。
    let stop_res = ag
        .command("stop", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    assert_eq!(stop_res["stopRequested"], true);
    tokio::time::timeout(Duration::from_secs(2), async {
        while !cancel_marker.exists() || ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("被动活跃态点击停止应发送 session/cancel 并收敛回 idle");
    assert_eq!(std::fs::read_to_string(&cancel_marker).unwrap(), "passive-stop-native");

    // 核实残留命令工具被标为 interrupted，独立生命周期的 collabAgentToolCall 不被误改。
    let settled = ag.conversation(tid).await.unwrap();
    let items = settled.turns[0]["items"].as_array().unwrap();
    let sub = items.iter().find(|it| it["id"] == "agy-tool-sub-1").unwrap();
    let cmd = items.iter().find(|it| it["id"] == "agy-tool-cmd-1").unwrap();
    assert_eq!(sub["status"], "inProgress");
    assert_eq!(cmd["status"], "interrupted");

    // 无本地转录可读时，看门狗也必须能自动收敛回 idle，绝不永久卡死（先清除停止后冷却模拟冷却期结束后的二次唤醒）。
    ag.saved
        .lock()
        .await
        .conversations
        .get_mut(tid)
        .unwrap()
        .passive_wakeup
        .recent_stopped_at_ms = None;
    *ag.test_passive_watchdog_override.lock().unwrap() = Some(Duration::from_millis(120));
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_thought_chunk",
            "content": { "type": "text", "text": "二次唤醒思考" }
        }),
    )
    .await;
    assert!(ag.conversation(tid).await.unwrap().active());
    tokio::time::timeout(Duration::from_secs(3), async {
        while ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("无转录时看门狗必须自动收敛回 idle");
}

#[tokio::test]
async fn passive_wakeup_round1_regressions_failed_turn_permission_stale_done_afterstop_and_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let cancel_log = dir.path().join("rpc-log.jsonl");
    let log_js = serde_json::to_string(&cancel_log.to_string_lossy().into_owned()).unwrap();
    let (_auth_dir, auth) = crate::tests::service_dispatch_fixture().await;
    let ag = Antigravity::new(dir.path()).unwrap();
    let gemini_root = dir.path().join("gemini-r1");
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("passive-r1-native")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_path = logs_dir.join("transcript.jsonl");
    // 先在磁盘预埋旧轮遗留的 PLANNER_RESPONSE(DONE, step_index=5)
    std::fs::write(
        &transcript_path,
        r#"{"step_index":5,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮完成"}"#,
    )
    .unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);

    let mut command = crate::process::hidden_tokio_command("node");
    command
        .args([
            "-e",
            &format!(
                "const fs=require('fs');require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);fs.appendFileSync({log_js},line+'\\n');if(q.id!==undefined&&q.method==='fixture/ready'){{console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));return;}}}});"
            ),
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
    client
        .request_with_timeout("fixture/ready", json!({}), Some(Duration::from_secs(10)))
        .await
        .unwrap();

    let tid = "antigravity-passive-r1";
    let rt = Arc::new(ActiveRuntime::standalone(
        client,
        "passive-r1-native".into(),
        None,
        Value::Null,
        false,
        true,
        false,
    ));
    let baseline_snap =
        local_store::read_local_transcript_tail_snapshot(&dir.path().join("gemini-r1"), "passive-r1-native");
    assert_eq!(baseline_snap.step_index, Some(5));

    // 构造一个因 400 失败的末轮（status = "failed"，且 last_known_tail = step 5）
    let mut c: Conversation = serde_json::from_value(json!({
        "id": tid, "nativeId": "passive-r1-native", "projectId": null,
        "cwd": dir.path(), "linuxCwd": "",
        "config": { "executable": dir.path().join("missing-agy.exe") },
        "title": "Round1回归测试", "model": "test-model", "effort": "high",
        "permissionMode": "default", "createdAt": 1, "updatedAt": 1,
        "pinned": false, "unread": false, "deleted": false, "historyLoaded": true,
        "activeTurnId": null,
        "turns": [{
            "id": "agy-turn-failed", "status": "failed",
            "error": { "source": "antigravity", "message": "HTTP 400" },
            "turnStartedAtMs": 1000, "completedAt": 2000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "执行检查" }] },
                { "id": "agy-tool-sub-keep", "type": "collabAgentToolCall", "source": "antigravity", "status": "inProgress" }
            ]
        }]
    }))
    .unwrap();
    c.passive_wakeup.last_known_tail = Some(baseline_snap.cursor());
    ag.saved.lock().await.conversations.insert(c.id.clone(), c);
    {
        let mut saved = ag.saved.lock().await;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.runtimes.lock().await.insert(tid.into(), rt.clone());
    ag.spawn_runtime_pumps(tid.into(), rt.clone(), channels);
    ag.published_events.lock().unwrap().clear();

    // 1) 推送思考后紧跟工具调用：验证进入被动活跃态携带 passiveActiveTurnId，且前序 reasoning 同步发 item/updated(completed)（Frontend P2-5）
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "先核对结果" } }),
    )
    .await;
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "cmd-r1",
            "kind": "execute",
            "title": "cargo test",
            "status": "in_progress"
        }),
    )
    .await;
    {
        let events = ag.published_events.lock().unwrap();
        assert!(events.iter().any(|ev| {
            ev["method"] == "thread/status/changed"
                && ev["params"]["status"]["type"] == "active"
                && ev["params"]["passiveActiveTurnId"] == "agy-turn-failed"
                && ev["params"]["passiveStartedAtMs"].is_u64()
        }));
        assert!(events.iter().any(|ev| {
            ev["method"] == "item/updated"
                && ev["params"]["item"]["type"] == "reasoning"
                && ev["params"]["item"]["status"] == "completed"
        }), "切入 tool_call 时必须对被关闭的 reasoning 发送 item/updated(completed)");
    }

    // 2) P0-1：failed 末轮的被动唤醒期间，合法 session/request_permission 不得被旧 failed 终态自动取消
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(901),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-r1", "title": "cargo test" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    let pending_req_id = {
        let reqs = ag.requests.lock().await;
        let map = reqs.get(tid).expect("failed 末轮被动唤醒的合法审批必须保留，绝不能被误取消");
        assert_eq!(map.len(), 1);
        map.keys().next().unwrap().clone()
    };

    // 3) P0-3：旧 step_index=5 的 DONE 仍在磁盘 + 有活跃工具与待审批时，usage_update 绝不能提前误判 idle
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "usage_update", "used": 2500, "size": 1000000 }),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(220)).await;
    assert!(ag.conversation(tid).await.unwrap().active(), "旧 DONE 与活跃工具/待审批期间绝不能闪退回 idle");

    // 4) P1-3：批准后刷新看门狗且仍保持活跃（即便此时把工具结束且磁盘仍是旧 step 5 的 DONE，也不得提前误判）
    ag.command(
        "approve",
        &json!({ "threadId": tid, "requestId": pending_req_id, "decision": "accept" }),
        &auth,
    )
    .await
    .unwrap();
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "tool_call_update", "toolCallId": "cmd-r1", "status": "completed" }),
    )
    .await;
    ag.handle_session_update(
        tid,
        &json!({ "sessionUpdate": "usage_update", "used": 2600, "size": 1000000 }),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(220)).await;
    assert!(
        ag.conversation(tid).await.unwrap().active(),
        "磁盘仍停留在进入被动唤醒前的旧 step 5 DONE 时，UsageBoundary 不得提前误判 idle"
    );

    // 5) P0-2：点停止后即便连续收到残余工具与 usage_update 帧，也必须在截止上限内按 AfterStop 收敛并收尾工具
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "cmd-r2",
            "kind": "execute",
            "title": "long_task",
            "status": "in_progress"
        }),
    )
    .await;
    ag.published_events.lock().unwrap().clear();
    let stop_res = ag.command("stop", &json!({ "threadId": tid }), &auth).await.unwrap();
    assert_eq!(stop_res["stopRequested"], true);
    // 模拟取消后原生持续吐出残余 chunk / tool / usage 帧，验证不会作废 AfterStop 退化为 60s 看门狗
    for i in 0..4 {
        tokio::time::sleep(Duration::from_millis(45)).await;
        ag.handle_session_update(
            tid,
            &json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": format!("残余{i}") } }),
        )
        .await;
        ag.handle_session_update(
            tid,
            &json!({ "sessionUpdate": "usage_update", "used": 2700 + i, "size": 1000000 }),
        )
        .await;
    }
    // 验证被动停止后迟到的新审批请求会被立即自动取消（P0-1 对称路径）
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(902),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-r2", "title": "long_task" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    assert!(
        ag.requests.lock().await.get(tid).is_none_or(|m| m.is_empty()),
        "被动停止后迟到的审批必须自动取消，不能残留僵尸等待"
    );
    tokio::time::timeout(Duration::from_secs(2), async {
        while ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("点停后即便有残余更新帧也必须在 AfterStop 截止上限内收敛回 idle");
    let settled = ag.conversation(tid).await.unwrap();
    let items = settled.turns[0]["items"].as_array().unwrap();
    assert_eq!(
        items.iter().find(|it| it["id"] == "agy-tool-cmd-r2").unwrap()["status"],
        "interrupted"
    );
    assert_eq!(
        items.iter().find(|it| it["id"] == "agy-tool-sub-keep").unwrap()["status"],
        "inProgress"
    );
    assert!(ag.published_events.lock().unwrap().iter().any(|ev| {
        ev["method"] == "thread/status/changed"
            && ev["params"]["status"]["type"] == "idle"
            && ev["params"]["passiveSettled"] == true
            && ev["params"]["passiveActiveTurnId"].is_null()
    }));

    // 6) P2-1：模拟崩溃重启时 completed 末轮中残留进行中非子代理工具，Antigravity::new 必须自愈收尾
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.turns[0]["status"] = json!("completed");
        conv.turns[0]["items"].as_array_mut().unwrap().push(json!({
            "id": "agy-tool-orphan",
            "type": "commandExecution",
            "command": "echo orphan",
            "status": "inProgress"
        }));
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let reloaded = Antigravity::new(dir.path()).unwrap();
    let recovered = reloaded.conversation(tid).await.unwrap();
    let rec_items = recovered.turns[0]["items"].as_array().unwrap();
    assert_eq!(
        rec_items.iter().find(|it| it["id"] == "agy-tool-orphan").unwrap()["status"],
        "interrupted",
        "重启恢复必须收尾非 inProgress 末轮中的残留非子代理进行中工具"
    );
    assert_eq!(
        rec_items.iter().find(|it| it["id"] == "agy-tool-sub-keep").unwrap()["status"],
        "inProgress",
        "重启恢复不得误改独立生命周期的 collabAgentToolCall"
    );
}

#[tokio::test]
async fn passive_wakeup_round2_regressions_cross_channel_request_cooldown_merge_error_pause_and_isolation() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-failed-r2",
            "status": "failed",
            "error": { "source": "antigravity", "message": "HTTP 400" },
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "继续检查" }] }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.passive_wakeup.reset_all();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.published_events.lock().unwrap().clear();

    // 1) R2-4：failed 末轮在尚未收到 updates 通道激活帧时，requests 通道抢先送来合法审批：
    //    必须放行并直接拉起被动活跃态，绝不被旧 failed 终态误取消。
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(910),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-first", "title": "run_command" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    let req_id = {
        let reqs = ag.requests.lock().await;
        let map = reqs.get(tid).expect("跨通道先到的合法审批必须保留");
        assert_eq!(map.len(), 1);
        map.keys().next().unwrap().clone()
    };
    assert!(
        ag.conversation(tid).await.unwrap().passive_wakeup.is_active(),
        "空闲态收到合法审批必须直接进入被动活跃态"
    );
    // R2-3：被动活跃态下在线维护关闭连接必须返回 409 拦截，绝不误杀运行中 ACP 连接。
    let close_err = ag
        .close_idle_runtime_for_maintenance(tid, "audit")
        .await
        .unwrap_err();
    assert_eq!(
        close_err.downcast_ref::<ApiError>().map(|e| e.status_code()),
        Some(409)
    );
    assert!(ag.runtimes.lock().await.contains_key(tid));

    // 批准后入队一条新消息，再以 ACP 实时错误帧收尾并结算：验证 R2-7 自动暂停队列。
    ag.command(
        "approve",
        &json!({ "threadId": tid, "requestId": req_id, "decision": "accept" }),
        &auth,
    )
    .await
    .unwrap();
    let queued = ag
        .command("send", &json!({ "threadId": tid, "prompt": "稍后跟进" }), &auth)
        .await
        .unwrap();
    assert_eq!(queued["queued"], true);
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "\n⚠ FAILED_PRECONDITION (code 400): region blocked\n" }
        }),
    )
    .await;
    ag.settle_passive_active(tid, None, true, None, false).await;
    let after_err_settle = ag.conversation(tid).await.unwrap();
    assert!(!after_err_settle.active());
    assert!(
        after_err_settle.remote_queue.paused,
        "被动唤醒以 ACP 实时错误项收尾后必须暂停后续排队消息"
    );

    // 2) R2-6：停止冷却期内连续 3 帧流式文本必须合并到同一条 completed 消息泡且同步落盘跨重启保留。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.passive_wakeup.recent_stopped_at_ms = Some(now_ms());
    }
    for part in ["残余", "分片", "合并"] {
        ag.handle_session_update(
            tid,
            &json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": part }
            }),
        )
        .await;
    }
    let after_cooldown = ag.conversation(tid).await.unwrap();
    assert!(!after_cooldown.active(), "停止冷却期内残余文本不得复活被动活跃态");
    let msg_items: Vec<&Value> = after_cooldown.turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|it| it["type"] == "agentMessage")
        .collect();
    assert_eq!(msg_items.len(), 1, "冷却期多帧流式文本不得裂变成多条碎片气泡");
    assert_eq!(msg_items[0]["text"], "残余分片合并");
    assert_eq!(msg_items[0]["status"], "completed");
    let reloaded = Antigravity::new(_dir.path()).unwrap();
    let persisted_msg = reloaded.conversation(tid).await.unwrap().turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["type"] == "agentMessage")
        .cloned()
        .expect("冷却期收尾条目必须落盘并跨重启保留");
    assert_eq!(persisted_msg["text"], "残余分片合并");
}

#[tokio::test]
async fn passive_wakeup_round3_regressions_queue_409_stale_baseline_and_request_owner_guard() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = _dir.path().join("gemini-r3");
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_path = logs_dir.join("transcript.jsonl");
    std::fs::write(
        &transcript_path,
        r#"{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
    )
    .unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r3",
            "status": "completed",
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "首轮" }] }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.local_transcript_mtime_ms = 1_000;
        c.passive_wakeup.reset_all();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }

    // 1) R3-3：dirty_since_sync=true 时，旧轮遗留的 local_transcript_mtime_ms 不得被当作有效基线，
    //    防止新轮次无新转录落盘时误把旧 DONE 视为“已推进”。
    let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    {
        let mut pw = PassiveWakeupState::default();
        pw.dirty_since_sync = true;
        assert!(pw.effective_baseline(1_000, 100).is_none());
        assert!(
            !old_snap.is_advanced_past(pw.effective_baseline(1_000, 100), None),
            "dirty_since_sync 期间必须 Fail-Closed，不得拿旧 local_transcript_mtime_ms 兜底"
        );
        pw.dirty_since_sync = false;
        assert_eq!(
            pw.effective_baseline(1_000, 100).map(|c| c.mtime_ms),
            Some(1_000)
        );
    }

    // 2) R3-1：被动活跃态下，deliver_queued(allow_steering=false) 与 compact 队列项撞上 409 时，
    //    必须保留原队列 queued 且绝不误暂停整条队列。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "后台续跑中" }
        }),
    )
    .await;
    assert!(ag.conversation(tid).await.unwrap().passive_wakeup.is_active());
    let normal_queued = ag
        .command("send", &json!({ "threadId": tid, "prompt": "自动排队的普通消息" }), &auth)
        .await
        .unwrap();
    assert_eq!(normal_queued["queued"], true);
    let compact_queued = ag
        .command("compact", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    assert_eq!(compact_queued["deliveryState"], "queued");
    let (normal_msg, compact_msg) = {
        let conv = ag.conversation(tid).await.unwrap();
        (
            conv.remote_queue.messages[0].clone(),
            conv.remote_queue.messages[1].clone(),
        )
    };
    let lock = ag.lock(tid).await;
    let lc1 = ag.lifecycle_gate.read().await;
    let guard = lock.clone().lock_owned().await;
    let normal_err = ag
        .deliver_queued(tid, normal_msg, false, guard, lc1)
        .await
        .unwrap_err();
    assert_eq!(normal_err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));
    let lc2 = ag.lifecycle_gate.read().await;
    let guard2 = lock.lock_owned().await;
    let compact_err = ag
        .deliver_queued(tid, compact_msg, false, guard2, lc2)
        .await
        .unwrap_err();
    assert_eq!(compact_err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));
    let after_defer = ag.conversation(tid).await.unwrap();
    assert!(!after_defer.remote_queue.paused, "409 延后不得暂停整条队列");
    assert_eq!(after_defer.remote_queue.messages[0].state, "queued");
    assert_eq!(after_defer.remote_queue.messages[1].state, "queued");

    // 3) R3-2：空闲态非当前 owner 的旧 runtime 送来请求，不得误把会话拉进幽灵被动活跃态。
    ag.settle_passive_active(tid, None, true, None, false).await;
    assert!(!ag.conversation(tid).await.unwrap().active());
    // 先记录 stop 仅命中待审批请求时的冷却戳逻辑：先放入一条无活跃轮次的请求再 stop，随后尾帧不得唤醒。
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(920),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-r3", "title": "check" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    // 模拟会话虽无 active_turn_id 且 passive_wakeup 已清，但 requests 仍非空时执行 stop。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.passive_wakeup.clear_active();
        c.passive_wakeup.recent_stopped_at_ms = None;
    }
    let stop_res = ag.command("stop", &json!({ "threadId": tid }), &auth).await.unwrap();
    assert_eq!(stop_res["stopRequested"], true);
    assert!(
        ag.conversation(tid).await.unwrap().passive_wakeup.recent_stopped_at_ms.is_some(),
        "仅命中待审批请求的 stop 也必须写入停止冷却戳"
    );
    // 清除冷却戳并移除 runtime 后，脱管旧 runtime 即使直接回调 handle_incoming_request 也不得激活被动活跃态。
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().passive_wakeup.recent_stopped_at_ms = None;
    }
    ag.runtimes.lock().await.remove(tid);
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(921),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-stale", "title": "stale" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    assert!(
        !ag.conversation(tid).await.unwrap().active(),
        "已从 runtimes 摘除的旧 runtime 回调不得把会话拉进幽灵被动活跃态"
    );
}

#[tokio::test]
async fn passive_wakeup_round4_regressions_tool_watchdog_bound_rewound_cross_file_and_stale_tail_clear() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = _dir.path().join("gemini-r4");
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r4",
            "status": "completed",
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "执行检查" }] }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.last_known_tail = Some(local_store::TranscriptTailCursor {
            mtime_ms: 1_000,
            file_len: 100,
            step_index: Some(5),
            is_compact: true,
            from_canonical_watermark: false,
        });
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }

    // 1) R4-1：dispatch_turn_releasing 在 pre-commit 409 失败时必须保留调用方传入的 thread_lock 与 lifecycle_gate，
    //    绝不提前 drop 导致无锁回滚竞态。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "cmd-r4-bound",
            "kind": "execute",
            "title": "silent_cmd",
            "status": "in_progress"
        }),
    )
    .await;
    assert!(ag.conversation(tid).await.unwrap().passive_wakeup.is_active());
    {
        let lc = ag.lifecycle_gate.read().await;
        let g = ag.lock(tid).await.lock_owned().await;
        let mut guard_slot = Some(g);
        let mut lc_slot = Some(lc);
        let err = ag
            .dispatch_turn_releasing(
                tid,
                &rt,
                &json!({ "prompt": "撞上被动活跃" }),
                None,
                &mut guard_slot,
                &mut lc_slot,
            )
            .await
            .unwrap_err();
        assert_eq!(err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));
        assert!(
            guard_slot.is_some() && lc_slot.is_some(),
            "pre-commit 409 返回时必须保留 thread_lock 与 lifecycle_gate 供调用方原子回滚"
        );
    }

    // 2) R4-3 & R4-4：存在孤悬进行中工具且无新转录落盘时，看门狗必须有界顺延后自动收尾退出，
    //    且无新游标收敛必须清空陈旧 last_known_tail 并置 dirty_since_sync=true。
    *ag.test_passive_watchdog_override.lock().unwrap() = Some(Duration::from_millis(60));
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "cmd-r4-bound",
            "status": "in_progress"
        }),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(90)).await;
    assert!(
        ag.conversation(tid).await.unwrap().active(),
        "第 1 次看门狗周期内仍在进行中的工具应允许顺延一次"
    );
    tokio::time::timeout(Duration::from_secs(2), async {
        while ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("孤悬工具超过最大顺延次数后必须自动收敛回 idle，绝不永久卡死");
    let settled = ag.conversation(tid).await.unwrap();
    assert!(
        settled.passive_wakeup.last_known_tail.is_none()
            && settled.passive_wakeup.dirty_since_sync,
        "无新游标收敛必须清理旧轮 last_known_tail 并标脏，避免污染下一次被动唤醒"
    );
    let cmd_item = settled.turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["id"] == "agy-tool-cmd-r4-bound")
        .unwrap();
    assert_eq!(cmd_item["status"], "interrupted");

    // 3) R4-6：/rewind 按完整版 transcript_full.jsonl 记录水位后，即使紧凑版 transcript.jsonl 更小且同 mtime，
    //    probe_passive_transcript_tail 必须按同源完整文件校验水位而不误判 Unknown。
    let compact_path = logs_dir.join("transcript.jsonl");
    let full_path = logs_dir.join("transcript_full.jsonl");
    let compact_line = r#"{"step_index":9,"type":"PLANNER_RESPONSE","status":"DONE","content":"ok"}"#;
    let full_line = format!(
        r#"{{"step_index":9,"type":"PLANNER_RESPONSE","status":"DONE","content":"{}"}}"#,
        "x".repeat(480)
    );
    std::fs::write(&full_path, &full_line).unwrap();
    std::fs::write(&compact_path, compact_line).unwrap();
    assert!(compact_line.len() < 400 && full_line.len() > 400);
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.rewound_transcript_len = Some(400);
    }
    let tail = ag.probe_passive_transcript_tail(tid).await;
    assert_eq!(
        tail.state,
        local_store::TranscriptTailState::IdleYielded,
        "同源 transcript_full.jsonl 已超过 rewound_transcript_len 时，不得被紧凑版更小长度误拦"
    );
    assert_eq!(tail.step_index, Some(9));
}

#[tokio::test]
async fn passive_wakeup_round5_regressions_abnormal_settle_pause_approve_gen_and_compaction_stop() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r5",
            "status": "completed",
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "执行检查" }] }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.passive_wakeup.reset_all();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }

    // 1) R5-3c：正常静默仅将 agentMessage 收尾为 completed 时，不得误暂停后续排队消息。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "正常续跑完成" }
        }),
    )
    .await;
    ag.command("send", &json!({ "threadId": tid, "prompt": "M-clean" }), &auth)
        .await
        .unwrap();
    ag.settle_passive_active(tid, None, true, None, false).await;
    assert!(
        !ag.conversation(tid).await.unwrap().remote_queue.paused,
        "正常静默仅收尾文本完成不应暂停队列"
    );

    // 2) R5-3a：被动唤醒期间 ACP 意外断连（abnormal_disconnect=true）必须暂停队列防止自动续发。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "续跑中断前" }
        }),
    )
    .await;
    ag.settle_passive_active(tid, None, true, None, true).await;
    assert!(
        ag.conversation(tid).await.unwrap().remote_queue.paused,
        "被动唤醒意外断连收尾必须暂停已有排队消息"
    );

    // 3) R5-3b：被动唤醒看门狗强制将进行中非子代理工具标为 interrupted 时，必须暂停队列。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.remote_queue.paused = false;
        for m in &mut c.remote_queue.messages {
            m.state = "queued".into();
        }
    }
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "cmd-r5-stuck",
            "kind": "execute",
            "title": "stuck_cmd",
            "status": "in_progress"
        }),
    )
    .await;
    ag.settle_passive_active(tid, None, true, None, false).await;
    assert!(
        ag.conversation(tid).await.unwrap().remote_queue.paused,
        "被看门狗强制中断运行中非子代理工具后必须暂停队列"
    );

    // 4) R5-2：approve 必须在移除请求前先递增 passive_settle_gen，防止旧看门狗抢先结算。
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(950),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-r5-approve", "title": "run" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    let gen_before_approve = ag
        .passive_settle_gen
        .lock()
        .unwrap()
        .get(tid)
        .copied()
        .unwrap_or(0);
    let req_id = ag
        .requests
        .lock()
        .await
        .get(tid)
        .unwrap()
        .keys()
        .next()
        .unwrap()
        .clone();
    ag.command(
        "approve",
        &json!({ "threadId": tid, "requestId": req_id, "decision": "accept" }),
        &auth,
    )
    .await
    .unwrap();
    let gen_after_approve = ag
        .passive_settle_gen
        .lock()
        .unwrap()
        .get(tid)
        .copied()
        .unwrap_or(0);
    assert!(
        gen_after_approve > gen_before_approve,
        "approve 必须刷新 passive_settle_gen 使旧看门狗失效"
    );
    assert!(ag.conversation(tid).await.unwrap().passive_wakeup.is_active());
    ag.settle_passive_active(tid, None, true, None, false).await;

    // 5) R5-1：压缩轮带 _stopRequested=true 但以 end_turn 返回时，finish_compaction 仍须写入冷却戳。
    let compact_turn_id = "agy-compact-turn-r5";
    let compact_item_id = "agy-compact-item-r5";
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.passive_wakeup.recent_stopped_at_ms = None;
        c.active_turn_id = Some(compact_turn_id.into());
        c.compaction = json!({ "state": "running", "turnId": compact_turn_id, "itemId": compact_item_id });
        c.turns.push(json!({
            "id": compact_turn_id,
            "status": "inProgress",
            "_stopRequested": true,
            "items": [{ "id": compact_item_id, "type": "contextCompaction", "status": "inProgress" }]
        }));
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.finish_compaction(
        tid,
        compact_turn_id,
        compact_item_id,
        &rt,
        None,
        now_ms(),
        10,
        Ok(json!({ "stopReason": "end_turn" })),
    )
    .await;
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .recent_stopped_at_ms
            .is_some(),
        "带 _stopRequested 的压缩轮即使以 end_turn 返回也必须写入停止冷却戳"
    );

    // 6) R5-3d：服务重启自愈收尾 completed 末轮中的进行中非子代理工具时，同样必须暂停已有排队消息。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.remote_queue.paused = false;
        for m in &mut c.remote_queue.messages {
            m.state = "queued".into();
        }
        c.turns.last_mut().unwrap()["status"] = json!("completed");
        c.turns
            .last_mut()
            .unwrap()["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id": "agy-tool-r5-restart",
                "type": "commandExecution",
                "command": "echo restart",
                "status": "inProgress"
            }));
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let reloaded = Antigravity::new(_dir.path()).unwrap();
    let rec = reloaded.conversation(tid).await.unwrap();
    assert!(
        rec.remote_queue.paused,
        "重启自愈强行中断被动续跑工具时必须暂停已有排队消息"
    );
}

#[tokio::test]
async fn passive_wakeup_round6_regressions_stale_tail_capture_old_error_disconnect_cancel_req_and_requests_guard() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = _dir.path().join("gemini-r6");
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_path = logs_dir.join("transcript.jsonl");
    std::fs::write(
        &transcript_path,
        r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮1完成"}"#,
    )
    .unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    assert_eq!(old_snap.step_index, Some(2));

    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![
            json!({
                "id": "agy-turn-r6-1",
                "status": "completed",
                "turnStartedAtMs": 1_000,
                "completedAt": 2_000,
                "items": [
                    { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "旧轮1" }] },
                    { "id": "agy-error-1", "type": "error", "source": "antigravity", "message": "HTTP 400" }
                ]
            }),
            json!({
                "id": "agy-turn-r6-2",
                "status": "completed",
                "turnStartedAtMs": 3_000,
                "completedAt": 4_000,
                "items": [
                    { "id": "u2", "type": "userMessage", "content": [{ "type": "text", "text": "新轮2" }] },
                    { "id": "agy-error-old", "type": "error", "source": "antigravity", "message": "旧错" }
                ]
            }),
        ]
        .into();
        c.active_turn_id = None;
        c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        c.history_loaded = true;
        c.local_transcript_mtime_ms = old_snap.mtime_ms;
        c.local_transcript_len = old_snap.file_len;
        c.passive_wakeup.last_known_tail = Some(old_snap.cursor());
        // 模拟新轮2启动并标脏，但磁盘仍停留在旧轮1的 step_index=2 DONE。
        c.passive_wakeup
            .mark_dirty_for_new_work(old_snap.mtime_ms, old_snap.file_len);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }

    // 1) R6-2a：磁盘未推进于 pre_dirty_baseline(step=2) 时，spawn_capture_idle_transcript_tail 不得回填旧 DONE 清脏。
    ag.spawn_capture_idle_transcript_tail(tid);
    tokio::time::sleep(Duration::from_millis(80)).await;
    let still_dirty = ag.conversation(tid).await.unwrap();
    assert!(
        still_dirty.passive_wakeup.last_known_tail.is_none()
            && still_dirty.passive_wakeup.dirty_since_sync,
        "新轮次尚未刷盘时不得误采旧轮 DONE 覆盖 dirty_since_sync"
    );

    // 2) R6-2b：sync_local_transcript_from_root 在 !needs_read 且 dirty_since_sync=true 时同样不得回填旧 DONE。
    let synced = ag
        .sync_local_transcript_from_root(tid, still_dirty, gemini_root.clone())
        .await;
    assert!(!synced);
    let still_dirty2 = ag.conversation(tid).await.unwrap();
    assert!(
        still_dirty2.passive_wakeup.last_known_tail.is_none()
            && still_dirty2.passive_wakeup.dirty_since_sync
    );

    // 磁盘刷盘推进到 step_index=4 后，spawn_capture_idle_transcript_tail 正确捕获并清脏。
    std::fs::write(
        &transcript_path,
        r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"新轮2完成"}"#,
    )
    .unwrap();
    ag.spawn_capture_idle_transcript_tail(tid);
    tokio::time::timeout(Duration::from_secs(2), async {
        while ag.conversation(tid).await.unwrap().passive_wakeup.dirty_since_sync {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("磁盘推进到 step 4 后应成功捕获最新 IdleYielded 并清脏");
    assert_eq!(
        ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .last_known_tail
            .and_then(|c| c.step_index),
        Some(4)
    );

    // 3) R6-3：末轮尾部仍是旧去重错误键（pause_for_error 返回 false）时，本波新发生的意外断连仍须暂停队列。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.remote_queue.pause_for_error("agy-turn-r6-2:agy-error-old", "旧错已暂停");
        c.remote_queue.paused = false;
        c.remote_queue.enqueue(json!({ "prompt": "M-r6" }), now_ms());
        c.passive_wakeup.turn_id = Some("agy-turn-r6-2".into());
        c.passive_wakeup.started_at_ms = Some(now_ms());
    }
    ag.settle_passive_active(tid, None, true, None, true).await;
    assert!(
        ag.conversation(tid).await.unwrap().remote_queue.paused,
        "旧错误键去重返回 false 时不得吞掉本波意外断连的队列暂停"
    );

    // 4) R6-5：Agent 经 $/cancel_request 主动取消被动唤醒中的待处理请求时，必须先递增 passive_settle_gen。
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(960),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-r6-cancel", "title": "check" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    let gen_before_cancel = ag
        .passive_settle_gen
        .lock()
        .unwrap()
        .get(tid)
        .copied()
        .unwrap_or(0);
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(960),
            method: "$/cancel_request".into(),
            params: json!({}),
        },
    )
    .await;
    let gen_after_cancel = ag
        .passive_settle_gen
        .lock()
        .unwrap()
        .get(tid)
        .copied()
        .unwrap_or(0);
    assert!(
        gen_after_cancel > gen_before_cancel,
        "$/cancel_request 移除被动唤醒挂起请求前必须递增 passive_settle_gen 防止旧看门狗误结算"
    );
    assert!(ag.requests.lock().await.get(tid).is_none_or(|m| m.is_empty()));
    assert!(ag.conversation(tid).await.unwrap().passive_wakeup.is_active());
    ag.settle_passive_active(tid, None, true, None, false).await;

    // 5) R6-6：空闲会话仍存在挂起请求时，setPermissions 切换 bypassPermissions 不得误杀承载该请求的存活连接。
    ag.handle_incoming_request(
        tid,
        &rt,
        acp::AcpIncomingRequest {
            id: json!(961),
            method: "session/request_permission".into(),
            params: json!({
                "toolCall": { "toolCallId": "cmd-r6-perm", "title": "perm" },
                "options": [{ "optionId": "allow_once", "kind": "allow_once", "name": "允许一次" }]
            }),
        },
    )
    .await;
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().passive_wakeup.clear_active();
    }
    assert!(!ag.conversation(tid).await.unwrap().active());
    assert!(ag.requests.lock().await.get(tid).is_some_and(|m| !m.is_empty()));
    let perm_res = ag
        .command(
            "setPermissions",
            &json!({ "threadId": tid, "permissionMode": "bypassPermissions" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(perm_res["appliesTo"], "nextTurn");
    assert!(
        ag.runtimes.lock().await.contains_key(tid) && rt.client.is_live(),
        "存在挂起审批/表单时切换 bypassPermissions 绝不得关闭承载该请求的存活 ACP 连接"
    );
}

#[tokio::test]
async fn passive_wakeup_round7_regressions_needs_read_stale_guard_and_queue_error_key_preservation() {
    let (_dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = _dir.path().join("gemini-r7");
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_path = logs_dir.join("transcript.jsonl");
    std::fs::write(
        &transcript_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    assert_eq!(old_snap.step_index, Some(2));

    // 1) R7-1A：settle_passive_active(settled_tail=None) 归零本地水位后，
    //    sync_local_transcript_from_root 走 needs_read=true 若读到的仍是旧轮 step=2 DONE，
    //    必须拒绝把旧 step=2 写回 last_known_tail 并保持 dirty_since_sync=true 与 pre_dirty_baseline=Some(step=2)。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r7-1",
            "status": "failed",
            "error": { "source": "antigravity", "message": "HTTP 400" },
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "第一轮" }] },
                { "id": "agy-error-r7", "type": "error", "source": "antigravity", "message": "旧错" }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        c.history_loaded = true;
        c.local_transcript_mtime_ms = old_snap.mtime_ms;
        c.local_transcript_len = old_snap.file_len;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.last_known_tail = Some(old_snap.cursor());
        c.passive_wakeup.turn_id = Some("agy-turn-r7-1".into());
        c.passive_wakeup.started_at_ms = Some(now_ms());
        c.passive_wakeup.baseline_tail = Some(old_snap.cursor());
        // 先记录原失败轮次键 + 旧 ACP 错误键，再由被动唤醒以断连派生键暂停。
        c.remote_queue.pause_for_error("agy-turn-r7-1", "原失败轮已暂停");
        c.remote_queue.pause_for_error("agy-turn-r7-1:agy-error-r7", "旧错误项已暂停");
        c.remote_queue.paused = false;
        c.remote_queue.enqueue(json!({ "prompt": "M-r7" }), now_ms());
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.settle_passive_active(tid, None, true, None, true).await;
    let after_settle = ag.conversation(tid).await.unwrap();
    assert_eq!(
        after_settle.passive_wakeup.pre_dirty_baseline.and_then(|c| c.step_index),
        Some(2),
        "无游标收敛必须将进入本波前的基线保留至 pre_dirty_baseline"
    );
    assert!(after_settle.passive_wakeup.dirty_since_sync);
    assert!(after_settle.remote_queue.paused);

    let _ = ag
        .sync_local_transcript_from_root(tid, after_settle, gemini_root.clone())
        .await;
    let after_stale_sync = ag.conversation(tid).await.unwrap();
    assert!(
        after_stale_sync.passive_wakeup.last_known_tail.is_none()
            && after_stale_sync.passive_wakeup.dirty_since_sync
            && after_stale_sync
                .passive_wakeup
                .pre_dirty_baseline
                .and_then(|c| c.step_index)
                == Some(2),
        "needs_read=true 读到未推进的旧轮 DONE 时，不得清脏或反向写入旧 last_known_tail"
    );

    // 2) R7-1B：磁盘半途刷盘写入 ActiveOrPending 中间行时，sync_local_transcript_from_root 同样不得清脏或抹掉 pre_dirty_baseline。
    std::fs::write(
        &transcript_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
            "\n",
            r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"新推进中间行"}"#,
            "\n"
        ),
    )
    .unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, after_stale_sync, gemini_root.clone())
        .await;
    let after_partial_sync = ag.conversation(tid).await.unwrap();
    assert!(
        after_partial_sync.passive_wakeup.last_known_tail.is_none()
            && after_partial_sync.passive_wakeup.dirty_since_sync
            && after_partial_sync
                .passive_wakeup
                .pre_dirty_baseline
                .and_then(|c| c.step_index)
                == Some(2),
        "半途 ActiveOrPending 刷盘同步不得清脏或抹掉 pre_dirty_baseline"
    );

    // 真正写入推进后的 step=4 DONE 后，同步即成功捕获并清脏。
    std::fs::write(
        &transcript_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
            "\n",
            r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"新推进中间行"}"#,
            "\n",
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"新推进完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, after_partial_sync, gemini_root.clone())
        .await;
    let after_fresh_sync = ag.conversation(tid).await.unwrap();
    assert_eq!(
        after_fresh_sync.passive_wakeup.last_known_tail.and_then(|c| c.step_index),
        Some(4)
    );
    assert!(!after_fresh_sync.passive_wakeup.dirty_since_sync);
    assert!(after_fresh_sync.passive_wakeup.pre_dirty_baseline.is_none());

    // 3) R7-2：派生被动暂停子键不得覆写原 failed/error 错误键，用户恢复队列后 drain_queues 复检不得误重暂停。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.remote_queue.paused = false;
        assert!(
            !c.remote_queue.pause_for_error("agy-turn-r7-1", "drain_queues 复检原失败键"),
            "原失败轮次键被派生断连子键之后仍须保持去重，不得误重暂停已恢复的队列"
        );
        assert!(
            !c.remote_queue
                .pause_for_error("agy-turn-r7-1:agy-error-r7", "drain_queues 复检旧 ACP 错误键"),
            "原 ACP 错误项键被派生断连子键之后仍须保持去重，不得误重暂停已恢复的队列"
        );
        assert!(!c.remote_queue.paused);
    }
}

#[tokio::test]
async fn handle_session_update_acp_error_chunk_does_not_fake_passive_active_and_pauses_queue() {
    let (_dir, ag, _auth, _rt) = audit_fixture("", false, true).await;
    let tid = "antigravity-audit";
    let turn_id = "agy-turn-live-err";
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": turn_id,
            "status": "completed",
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "检查" }] }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.passive_wakeup.clear_active();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.published_events.lock().unwrap().clear();

    // 1) 空闲态收到孤立 ACP 错误帧：拆成独立 error 项并通过 item/updated 推送，但不误触发被动活跃态。
    let err_text = "FAILED_PRECONDITION (code 400): User location is not supported for the API use.";
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": format!("\n⚠ {err_text}\n") }
        }),
    )
    .await;
    let idle_conv = ag.conversation(tid).await.unwrap();
    assert!(!idle_conv.active(), "孤立错误帧不得把空闲会话误标为被动活跃态");
    assert_eq!(idle_conv.turns[0]["items"][1]["type"], "error");
    assert_eq!(idle_conv.turns[0]["items"][1]["message"], err_text);
    assert!(ag.published_events.lock().unwrap().iter().any(|ev| {
        ev["method"] == "item/updated"
            && ev["params"]["item"]["type"] == "error"
            && ev["params"]["item"]["message"] == err_text
    }));

    // 2) 运行中轮次在正文后收到错误帧并以 end_turn 收尾：前序正文收尾且不拼接错误，同时暂停后续排队消息。
    let active_turn_id = "agy-turn-active-err";
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns.push(json!({
            "id": active_turn_id,
            "status": "inProgress",
            "turnStartedAtMs": 3_000,
            "items": [
                { "id": "u2", "type": "userMessage", "content": [{ "type": "text", "text": "继续审查" }] }
            ]
        }));
        c.active_turn_id = Some(active_turn_id.into());
        c.remote_queue.enqueue(json!({ "prompt": "下一条排队消息" }), 3_100);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "等待审查结果返回。" }
        }),
    )
    .await;
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": format!("\n⚠ {err_text}\n") }
        }),
    )
    .await;
    ag.finish_turn(tid, active_turn_id, Ok(json!({ "stopReason": "end_turn" })))
        .await;

    let finished = ag.conversation(tid).await.unwrap();
    let items = finished.turns[1]["items"].as_array().unwrap();
    assert_eq!(items[1]["type"], "agentMessage");
    assert_eq!(items[1]["text"], "等待审查结果返回。");
    assert_eq!(items[2]["type"], "error");
    assert_eq!(items[2]["message"], err_text);
    assert!(
        finished.remote_queue.paused,
        "以实时 ACP 错误帧收尾的轮次必须暂停后续排队消息"
    );
}

#[tokio::test]
async fn passive_wakeup_round8_regressions_cross_file_watermark_dirty_recovery_and_no_transcript_retry() {
    let (dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = dir.path().join("gemini-r8");
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let full_path = logs_dir.join("transcript_full.jsonl");
    let compact_path = logs_dir.join("transcript.jsonl");

    // 1) R8-1A：多轮非脏会话重读遇到半途 ActiveOrPending 刷盘时，必须保留旧基线到 pre_dirty_baseline，
    //    磁盘后续完成落盘新 DONE 后可正常清脏，绝不进入 (dirty=true, pre_dirty_baseline=None) 永久锁死。
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![
            json!({
                "id": "agy-turn-r8-1",
                "status": "completed",
                "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "第一轮" }] }]
            }),
            json!({
                "id": "agy-turn-r8-2",
                "status": "completed",
                "items": [{ "id": "u2", "type": "userMessage", "content": [{ "type": "text", "text": "第二轮" }] }]
            }),
        ]
        .into();
        c.active_turn_id = None;
        c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        c.history_loaded = true;
        c.local_transcript_mtime_ms = old_snap.mtime_ms;
        c.local_transcript_len = old_snap.file_len;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.last_known_tail = Some(old_snap.cursor());
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
            "\n",
            r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"第二轮半途落盘"}"#,
            "\n"
        ),
    )
    .unwrap();
    let c_before_partial = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_before_partial, gemini_root.clone())
        .await;
    let after_partial = ag.conversation(tid).await.unwrap();
    assert!(after_partial.passive_wakeup.dirty_since_sync);
    assert_eq!(
        after_partial
            .passive_wakeup
            .pre_dirty_baseline
            .and_then(|cur| cur.step_index),
        Some(2),
        "非脏重读遇到半途 ActiveOrPending 置脏前必须保留旧基线到 pre_dirty_baseline"
    );
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
            "\n",
            r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"第二轮半途落盘"}"#,
            "\n",
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"第二轮完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, after_partial, gemini_root.clone())
        .await;
    let recovered_1a = ag.conversation(tid).await.unwrap();
    assert!(
        !recovered_1a.passive_wakeup.dirty_since_sync
            && recovered_1a
                .passive_wakeup
                .last_known_tail
                .and_then(|cur| cur.step_index)
                == Some(4),
        "多轮会话在磁盘落盘新 DONE 后必须正常清脏并捕获 step=4"
    );

    // 2) R8-3B：双文件同毫秒交错落盘（transcript_full.jsonl 先落盘 step=6 DONE，transcript.jsonl 同时间戳先半途 ActiveOrPending），
    //    随后仅 transcript.jsonl 补全为 step=6 DONE 且 transcript_full.jsonl 未再变化（!needs_read）时，必须由 !needs_read O(1) 尾读自愈清脏。
    let t_dual = std::time::SystemTime::now();
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        let prev_mtime = c.local_transcript_mtime_ms;
        let prev_len = c.local_transcript_len;
        c.passive_wakeup.mark_dirty_for_new_work(prev_mtime, prev_len);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"第二轮完成"}"#,
            "\n",
            r#"{"step_index":5,"type":"USER_INPUT","status":"DONE","content":"第三轮"}"#,
            "\n",
            r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"第三轮完整完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    std::fs::write(&compact_path, r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"RUN"#)
        .unwrap();
    std::fs::OpenOptions::new().write(true).open(&full_path).unwrap().set_modified(t_dual).unwrap();
    std::fs::OpenOptions::new().write(true).open(&compact_path).unwrap().set_modified(t_dual).unwrap();
    let c_before_dual = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_before_dual, gemini_root.clone())
        .await;
    let after_half_dual = ag.conversation(tid).await.unwrap();
    assert!(
        after_half_dual.passive_wakeup.dirty_since_sync
            && after_half_dual.passive_wakeup.last_known_tail.is_none(),
        "compact 半行 JSON 导致 ActiveOrPending 时必须保持脏态"
    );
    // 仅更新 compact 完成落盘（保持 full 的 mtime/len 不变，使下一次 sync 命中 !needs_read）
    std::fs::write(
        &compact_path,
        r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"第三轮紧凑完成"}"#,
    )
    .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&compact_path)
        .unwrap()
        .set_modified(t_dual + std::time::Duration::from_millis(20))
        .unwrap();
    let synced_dual = ag
        .sync_local_transcript_from_root(tid, after_half_dual, gemini_root.clone())
        .await;
    assert!(!synced_dual, "full 未变化应走 !needs_read 路径");
    let after_dual_heal = ag.conversation(tid).await.unwrap();
    assert!(
        !after_dual_heal.passive_wakeup.dirty_since_sync
            && after_dual_heal
                .passive_wakeup
                .last_known_tail
                .and_then(|cur| cur.step_index)
                == Some(6),
        "!needs_read 路径必须在推进门禁放行后自愈清脏并捕获 step=6"
    );

    // 3) R8-2B：settle_passive_active(None) 回退保存同源 canonical 水位时，
    //    即使旧轮 compact 比 full 晚 50ms，sync_local_transcript_from_root 也必须拒绝误采旧 DONE。
    let t_old_full = std::time::SystemTime::now() - std::time::Duration::from_secs(3);
    let t_old_compact = t_old_full + std::time::Duration::from_millis(50);
    std::fs::write(
        &full_path,
        r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮6完整"}"#,
    )
    .unwrap();
    std::fs::write(
        &compact_path,
        r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮6紧凑"}"#,
    )
    .unwrap();
    std::fs::OpenOptions::new().write(true).open(&full_path).unwrap().set_modified(t_old_full).unwrap();
    std::fs::OpenOptions::new().write(true).open(&compact_path).unwrap().set_modified(t_old_compact).unwrap();
    let (_, old_full_mtime, old_full_len) =
        local_store::find_local_transcript_file(&gemini_root, "audit").unwrap();
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.local_transcript_mtime_ms = old_full_mtime;
        c.local_transcript_len = old_full_len;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.turn_id = Some("agy-turn-r8-2".into());
        c.passive_wakeup.started_at_ms = Some(now_ms());
        c.passive_wakeup.baseline_tail = c
            .passive_wakeup
            .effective_baseline(c.local_transcript_mtime_ms, c.local_transcript_len);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.settle_passive_active(tid, None, true, None, false).await;
    let after_skew_settle = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, after_skew_settle, gemini_root.clone())
        .await;
    let after_skew_sync = ag.conversation(tid).await.unwrap();
    assert!(
        after_skew_sync.passive_wakeup.dirty_since_sync
            && after_skew_sync.passive_wakeup.last_known_tail.is_none(),
        "compact 比 full 晚 50ms 的同一旧轮不得击穿同源 canonical 水位防护"
    );

    // 4) R8-1B：新建会话首轮尚未落盘转录即失败，第 2 轮（turns.len()==2）首次成功落盘时，
    //    不受 `turns.len() <= 1` 误拦，经 `confirmed_no_transcript_on_disk` / `allow_unbaselined_idle_capture` 正常首捕并清脏。
    let _ = std::fs::remove_file(&full_path);
    let _ = std::fs::remove_file(&compact_path);
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        c.passive_wakeup.reset_all();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    // 模拟重启后第 2 轮派发前 sync 确认磁盘尚无任何转录文件，再调用 mark_dirty_for_new_work。
    let c_no_file = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_no_file, gemini_root.clone())
        .await;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        assert!(
            c.passive_wakeup.confirmed_no_transcript_on_disk,
            "磁盘确认无转录文件后必须记录 confirmed_no_transcript_on_disk"
        );
        c.passive_wakeup.mark_dirty_for_new_work(0, 0);
        assert!(c.passive_wakeup.allow_unbaselined_idle_capture);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第2轮首次落盘"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第2轮完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let c_after_retry_write = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_after_retry_write, gemini_root.clone())
        .await;
    let recovered_1b = ag.conversation(tid).await.unwrap();
    assert!(
        !recovered_1b.passive_wakeup.dirty_since_sync
            && recovered_1b
                .passive_wakeup
                .last_known_tail
                .and_then(|cur| cur.step_index)
                == Some(2),
        "首轮无转录失败后第 2 轮（turns.len()>=2）首次落盘必须正常捕获 step=2 并清脏"
    );
}

#[tokio::test]
async fn passive_wakeup_round9_regressions_settle_gen_toctou_unreachable_root_and_unbaselined_dirty_recovery() {
    let (dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = dir.path().join("gemini-r9");
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let full_path = logs_dir.join("transcript_full.jsonl");

    // 1) R9-3：根目录不可达（如 WSL 停机 / 9P 瞬断）时，sync_local_transcript_from_root 绝不得误置 confirmed_no_transcript_on_disk=true。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        c.passive_wakeup.reset_all();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let unreachable_root = dir.path().join("nonexistent-wsl-root");
    let c_snap = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_snap, unreachable_root)
        .await;
    assert!(
        !ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .confirmed_no_transcript_on_disk,
        "根目录不可达时绝不能误将已有会话标为 confirmed_no_transcript_on_disk=true"
    );

    // 2) R9-4：spawn_capture_idle_transcript_tail 必须核对 passive_settle_gen，
    //    并发经历被动唤醒激活并 settle_passive_active(None) 后，旧尾捕获不得反向清脏写回旧 step。
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r9-1",
            "status": "completed",
            "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "第一轮" }] }]
        })]
        .into();
        c.active_turn_id = None;
        c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        c.history_loaded = true;
        c.local_transcript_mtime_ms = old_snap.mtime_ms;
        c.local_transcript_len = old_snap.file_len;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.last_known_tail = Some(old_snap.cursor());
        c.passive_wakeup
            .mark_dirty_for_new_work(old_snap.mtime_ms, old_snap.file_len);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    // 触发异步尾捕获（此时磁盘仍停留 step=2，进入 20ms 重试窗口）。
    ag.spawn_capture_idle_transcript_tail(tid);
    // 在重试完成前，模拟并发推进到 step=4 并经历一次被动唤醒 + settle_passive_active(None)（递增 passive_settle_gen）。
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn2完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.passive_wakeup.turn_id = Some("agy-turn-r9-1".into());
        c.passive_wakeup.started_at_ms = Some(now_ms());
        let _ = ag.bump_passive_settle_gen(tid);
    }
    ag.settle_passive_active(tid, None, true, None, false).await;
    tokio::time::sleep(Duration::from_millis(60)).await;
    let after_race = ag.conversation(tid).await.unwrap();
    assert!(
        after_race.passive_wakeup.dirty_since_sync
            && after_race.passive_wakeup.last_known_tail.is_none(),
        "并发被动唤醒已递增 passive_settle_gen 后，早先派发的 spawn_capture_idle_transcript_tail 绝不得反向清脏"
    );

    // 3) R9-5A：处于 `(dirty=true, pre_dirty_baseline=None, allow_unbaselined=false)` 时，
    //    首次读到来源不明的 IdleYielded(step=4) 应保持脏态并锚定 pre_dirty_baseline=Some(step=4)，
    //    下一次真正推进到 step=6 时正常清脏；且一次性 allow_unbaselined 在第二波激活时必须撤销。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.dirty_since_sync = true;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let c_stuck = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_stuck, gemini_root.clone())
        .await;
    let after_anchor = ag.conversation(tid).await.unwrap();
    assert!(
        after_anchor.passive_wakeup.dirty_since_sync
            && after_anchor.passive_wakeup.last_known_tail.is_none()
            && after_anchor
                .passive_wakeup
                .pre_dirty_baseline
                .and_then(|cur| cur.step_index)
                == Some(4),
        "来源不明的 IdleYielded(step=4) 必须保守保持脏态并锚定 pre_dirty_baseline=Some(4)"
    );
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn2完成"}"#,
            "\n",
            r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"推进完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, after_anchor, gemini_root.clone())
        .await;
    let after_heal_5a = ag.conversation(tid).await.unwrap();
    assert!(
        !after_heal_5a.passive_wakeup.dirty_since_sync
            && after_heal_5a
                .passive_wakeup
                .last_known_tail
                .and_then(|cur| cur.step_index)
                == Some(6),
        "锚定 pre_dirty_baseline 后磁盘推进到 step=6 必须正常清脏"
    );
    // 验证一次性 allow_unbaselined 在跨波进入 Wave 2 时被撤销。
    {
        let mut pw = PassiveWakeupState::default();
        pw.dirty_since_sync = true;
        pw.allow_unbaselined_idle_capture = true;
        pw.dirty_authorization_consumed = true;
        pw.on_enter_passive_wave();
        assert!(!pw.allow_unbaselined_idle_capture);
        assert!(!pw.dirty_authorization_consumed);
    }

    // 4) R9-2A & R9-2B：转录越过 32 MiB 后，from_canonical_watermark 基线可经 canonical_any 正常清脏，
    //    且 rewound_transcript_len 在越过 32 MiB 后能被 probe_passive_transcript_tail 放行并由 sync 清零。
    let large_base_len: u64 = 33 * 1024 * 1024;
    {
        let mut f = std::fs::File::create(&full_path).unwrap();
        f.set_len(large_base_len).unwrap();
        use std::io::{Seek, Write};
        f.seek(std::io::SeekFrom::End(0)).unwrap();
        f.write_all(
            b"\n{\"step_index\":10,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"content\":\"33MiB\xE5\xAE\x8C\xE6\x88\x90\"}\n",
        )
        .unwrap();
    }
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.local_transcript_mtime_ms = 1_000;
        c.local_transcript_len = 31 * 1024 * 1024;
        c.rewound_transcript_len = Some(31 * 1024 * 1024);
        c.passive_wakeup.reset_all();
        c.passive_wakeup.dirty_since_sync = true;
        c.passive_wakeup.pre_dirty_baseline = Some(
            local_store::TranscriptTailCursor::from_canonical_watermark(1_000, 31 * 1024 * 1024),
        );
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let large_probe = ag.probe_passive_transcript_tail(tid).await;
    assert_eq!(
        large_probe.state,
        local_store::TranscriptTailState::IdleYielded,
        "文件越过 32 MiB 且大于 rewound_transcript_len 时 probe_passive_transcript_tail 不得永久返回 Unknown"
    );
    assert_eq!(large_probe.step_index, Some(10));
    let c_large = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_large, gemini_root.clone())
        .await;
    let after_large_sync = ag.conversation(tid).await.unwrap();
    assert!(
        !after_large_sync.passive_wakeup.dirty_since_sync
            && after_large_sync
                .passive_wakeup
                .last_known_tail
                .and_then(|cur| cur.step_index)
                == Some(10),
        "越过 32 MiB 后 from_canonical_watermark 必须经 canonical_any 正常清脏并捕获 step=10"
    );
    assert!(
        after_large_sync.rewound_transcript_len.is_none(),
        "越过 32 MiB 且大于旧回退水位后 sync_local_transcript_from_root 必须清零 rewound_transcript_len"
    );
}

#[tokio::test]
async fn passive_wakeup_round10_regressions_oneshot_allow_revocation_stale_db_watermark_and_large_rewind_sync() {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = dir.path().join("gemini-r10");
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let full_path = logs_dir.join("transcript_full.jsonl");
    let compact_path = logs_dir.join("transcript.jsonl");

    // 1) R10-2：新建会话（confirmed_no_transcript_on_disk=true）启动 Turn 1 后紧接进入 Wave 1，
    //    on_enter_passive_wave() 必须撤销一次性许可与 confirmed_no_transcript_on_disk，
    //    绝不让 Wave 1 settle_passive_active(None) 后的同步误采 Turn 1 旧 DONE (step=2) 清脏。
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"Turn1"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn1完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r10-1",
            "status": "completed",
            "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "Turn1" }] }]
        })]
        .into();
        c.active_turn_id = None;
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        c.passive_wakeup = PassiveWakeupState::new_without_transcript();
        c.passive_wakeup.mark_dirty_for_new_work(0, 0);
        assert!(c.passive_wakeup.allow_unbaselined_idle_capture);
        assert!(c.passive_wakeup.dirty_authorization_consumed);
        assert!(!c.passive_wakeup.confirmed_no_transcript_on_disk);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "Wave 1 续跑中" }
        }),
    )
    .await;
    let during_wave1 = ag.conversation(tid).await.unwrap();
    assert!(during_wave1.passive_wakeup.is_active());
    assert!(
        !during_wave1.passive_wakeup.allow_unbaselined_idle_capture,
        "进入 Wave 1 时必须撤销 Turn 1 的一次性无基线许可"
    );
    ag.settle_passive_active(tid, None, true, None, false).await;
    let after_wave1_settle = ag.conversation(tid).await.unwrap();
    assert!(!after_wave1_settle.passive_wakeup.allow_unbaselined_idle_capture);
    let _ = ag
        .sync_local_transcript_from_root(tid, after_wave1_settle, gemini_root.clone())
        .await;
    let after_stale_t1_sync = ag.conversation(tid).await.unwrap();
    assert!(
        after_stale_t1_sync.passive_wakeup.dirty_since_sync
            && after_stale_t1_sync.passive_wakeup.last_known_tail.is_none()
            && after_stale_t1_sync
                .passive_wakeup
                .pre_dirty_baseline
                .and_then(|cur| cur.step_index)
                == Some(2),
        "Wave 1 未刷盘前读到 Turn 1 旧 DONE(step=2) 必须保持脏态并锚定 pre_dirty_baseline=Some(2)"
    );

    // 验证 record_observed_tail(ActiveOrPending) 与 RewoundInPlace 同样受一次性撤销保护。
    {
        let mut pw = PassiveWakeupState::default();
        let active_snap = local_store::TranscriptTailSnapshot {
            state: local_store::TranscriptTailState::ActiveOrPending,
            step_index: Some(3),
            file_len: 100,
            mtime_ms: 1_000,
            is_compact: false,
            canonical_mtime_ms: Some(1_000),
            canonical_file_len: 100,
        };
        pw.record_observed_tail(&active_snap, None, None);
        assert!(pw.allow_unbaselined_idle_capture);
        assert!(pw.dirty_authorization_consumed);
        pw.on_enter_passive_wave();
        assert!(!pw.allow_unbaselined_idle_capture);

        let mut rw_pw = PassiveWakeupState::default();
        rw_pw.dirty_since_sync = true;
        rw_pw.allow_unbaselined_idle_capture = true;
        rw_pw.mark_dirty_for_new_work(0, 0);
        assert!(rw_pw.allow_unbaselined_idle_capture);
        assert!(rw_pw.dirty_authorization_consumed);
        rw_pw.on_enter_passive_wave();
        assert!(!rw_pw.allow_unbaselined_idle_capture);
        let done_snap = local_store::TranscriptTailSnapshot {
            state: local_store::TranscriptTailState::IdleYielded,
            step_index: Some(4),
            file_len: 200,
            mtime_ms: 2_000,
            is_compact: false,
            canonical_mtime_ms: Some(2_000),
            canonical_file_len: 200,
        };
        assert!(
            !rw_pw.can_capture_idle_tail(&done_snap),
            "撤销许可后即使 rewound_transcript_len 仍存在也不得绕过一次性门禁放行旧 DONE"
        );
    }

    // 2) R10-3：受管轮次 dispatch_turn_releasing 启动后必须失效持久化到 DB 的旧水位 local_transcript_mtime_ms/len
    //    （同时运行期 pre_dirty_baseline 完整保留），防止服务重启后拿陈旧水位误放行旧 DONE。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.active_turn_id = None;
        c.passive_wakeup.reset_all();
        c.local_transcript_mtime_ms = 1_234_567;
        c.local_transcript_len = 9_876;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    {
        let lc = ag.lifecycle_gate.read().await;
        let g = ag.lock(tid).await.lock_owned().await;
        let mut guard_slot = Some(g);
        let mut lc_slot = Some(lc);
        let _ = ag
            .dispatch_turn_releasing(
                tid,
                &rt,
                &json!({ "prompt": "测试水位失效" }),
                None,
                &mut guard_slot,
                &mut lc_slot,
            )
            .await
            .unwrap();
    }
    let after_dispatch = ag.conversation(tid).await.unwrap();
    assert_eq!(
        (
            after_dispatch.local_transcript_mtime_ms,
            after_dispatch.local_transcript_len
        ),
        (0, 0),
        "dispatch_turn_releasing 必须失效持久化旧水位以防服务重启后 Fail-Open"
    );
    assert_eq!(
        after_dispatch
            .passive_wakeup
            .pre_dirty_baseline
            .map(|cur| (cur.mtime_ms, cur.file_len)),
        Some((1_234_567, 9_876)),
        "运行期 pre_dirty_baseline 仍须完整保留启动前旧水位"
    );
    // 等待测试夹具 turn 结束再测 R10-4。
    tokio::time::timeout(Duration::from_secs(3), async {
        while ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("测试夹具受管轮次应在短时间内结束");

    // 3) R10-4：transcript_full.jsonl 越过 32 MiB 且 transcript.jsonl <= 32 MiB 时，
    //    sync_local_transcript_strict_for_edit 与 !needs_read 均按无上限同源文件长度清零 rewound_transcript_len。
    let large_len: u64 = 33 * 1024 * 1024;
    {
        let mut f = std::fs::File::create(&full_path).unwrap();
        f.set_len(large_len).unwrap();
        use std::io::{Seek, Write};
        f.seek(std::io::SeekFrom::End(0)).unwrap();
        f.write_all(
            b"\n{\"step_index\":8,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"content\":\"33MiB\"}\n",
        )
        .unwrap();
    }
    std::fs::write(
        &compact_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"回退后消息"}"#,
            "\n",
            r#"{"step_index":8,"type":"PLANNER_RESPONSE","status":"DONE","content":"紧凑版回复"}"#,
            "\n"
        ),
    )
    .unwrap();
    let (_, compact_mtime, compact_len) =
        local_store::find_local_transcript_file(&gemini_root, "audit").unwrap();
    assert!(compact_len < 31 * 1024 * 1024);
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.active_turn_id = None;
        c.passive_wakeup.reset_all();
        c.rewound_transcript_len = Some(31 * 1024 * 1024);
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let c_for_edit = ag.conversation(tid).await.unwrap();
    ag.sync_local_transcript_strict_for_edit(tid, &c_for_edit)
        .await
        .unwrap();
    assert!(
        ag.conversation(tid).await.unwrap().rewound_transcript_len.is_none(),
        "sync_local_transcript_strict_for_edit 必须按无上限同源 full 长度清零 rewound_transcript_len"
    );
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        c.history_loaded = true;
        c.local_transcript_mtime_ms = compact_mtime;
        c.local_transcript_len = compact_len;
        c.rewound_transcript_len = Some(31 * 1024 * 1024);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let c_no_read = ag.conversation(tid).await.unwrap();
    let synced = ag
        .sync_local_transcript_from_root(tid, c_no_read, gemini_root.clone())
        .await;
    assert!(!synced);
    assert!(
        ag.conversation(tid).await.unwrap().rewound_transcript_len.is_none(),
        "!needs_read 路径在 canonical_len 越过回退水位时也必须清零 rewound_transcript_len"
    );
}

#[tokio::test]
async fn passive_wakeup_round11_regressions_local_dirty_fail_closed_oneshot_pre_dirty_and_rewind_no_resurrect() {
    let (dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = dir.path().join("gemini-r11");
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let full_path = logs_dir.join("transcript_full.jsonl");

    // 1) R11-1：本机 Windows 实例在 dirty_since_sync=true && baseline_tail=None 时，
    //    probe_advanced_idle_tail 绝不得传递 local_started_at_ms 绕过 Fail-Closed 提前收敛。
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"Turn1"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn1完成"}"#,
            "\n",
            r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"Turn2"}"#,
            "\n",
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn2刚落盘"}"#,
            "\n"
        ),
    )
    .unwrap();
    let snap4 = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        assert!(c.config.is_local(), "夹具必须为本机实例");
        c.turns = vec![json!({
            "id": "agy-turn-r11-1",
            "status": "completed",
            "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "Turn1" }] }]
        })]
        .into();
        c.active_turn_id = None;
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.dirty_since_sync = true;
        c.passive_wakeup.turn_id = Some("agy-turn-r11-1".into());
        c.passive_wakeup.started_at_ms = Some(snap4.mtime_ms.saturating_add(10));
        c.passive_wakeup.baseline_tail = None;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    assert!(
        ag.probe_advanced_idle_tail(tid).await.is_none(),
        "本机实例在 dirty_since_sync=true && baseline_tail=None 时必须 Fail-Closed，不得放行旧 DONE"
    );

    // 2) R11-2：多轮会话 Turn 1(step=2) -> Turn 2(dirty, pre=2) -> 未捕 step=4 即进入 Wave 1 -> settle(None) -> sync，
    //    on_enter_passive_wave() 必须撤销已消费的 pre_dirty_baseline=Some(2)，防止 sync 误采 Turn 2 的 step=4 清脏；
    //    且连续 Turn 2 -> Turn 3 时 mark_dirty_for_new_work 同样必须撤销已消费的 pre_dirty_baseline=Some(2)。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.passive_wakeup.reset_all();
        c.passive_wakeup.last_known_tail = Some(local_store::TranscriptTailCursor {
            step_index: Some(2),
            file_len: 100,
            mtime_ms: 1_000,
            is_compact: false,
            from_canonical_watermark: false,
        });
        c.passive_wakeup.mark_dirty_for_new_work(0, 0);
        assert_eq!(
            c.passive_wakeup.pre_dirty_baseline.and_then(|cur| cur.step_index),
            Some(2)
        );
        assert!(c.passive_wakeup.dirty_authorization_consumed);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "Wave 1 紧随 Turn 2 启动" }
        }),
    )
    .await;
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .pre_dirty_baseline
            .is_none(),
        "进入 Wave 1 时必须撤销 Turn 2 已消费的 pre_dirty_baseline=Some(2)"
    );
    ag.settle_passive_active(tid, None, true, None, false).await;
    let after_wave1 = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, after_wave1, gemini_root.clone())
        .await;
    let after_sync = ag.conversation(tid).await.unwrap();
    assert!(
        after_sync.passive_wakeup.dirty_since_sync
            && after_sync.passive_wakeup.last_known_tail.is_none()
            && after_sync
                .passive_wakeup
                .pre_dirty_baseline
                .and_then(|cur| cur.step_index)
                == Some(4)
            && !after_sync.passive_wakeup.dirty_authorization_consumed,
        "Wave 1 事后同步读到 Turn 2 旧 DONE(step=4) 必须维持脏态并锚定为未消费的 pre_dirty_baseline=Some(4)"
    );

    {
        let mut pw = PassiveWakeupState::default();
        pw.last_known_tail = Some(local_store::TranscriptTailCursor {
            step_index: Some(2),
            file_len: 100,
            mtime_ms: 1_000,
            is_compact: false,
            from_canonical_watermark: false,
        });
        pw.mark_dirty_for_new_work(0, 0);
        assert_eq!(pw.pre_dirty_baseline.and_then(|c| c.step_index), Some(2));
        pw.mark_dirty_for_new_work(0, 0);
        assert!(
            pw.pre_dirty_baseline.is_none() && !pw.allow_unbaselined_idle_capture,
            "连续脏态受管轮次不得续借前序轮次已消费的 pre_dirty_baseline"
        );
    }

    // 3) R11-3：RewoundInPlace 后首轮重发消费一次性许可；未越过旧长度前再派发 Turn 3 / compact
    //    绝不得复活 allow_unbaselined_idle_capture，且已捕获 last_known_tail 不会被清空。
    {
        let mut pw = PassiveWakeupState::default();
        pw.reset_all();
        pw.dirty_since_sync = true;
        pw.allow_unbaselined_idle_capture = true;
        pw.mark_dirty_for_new_work(0, 0);
        assert!(pw.allow_unbaselined_idle_capture);
        assert!(pw.dirty_authorization_consumed);
        pw.mark_dirty_for_new_work(0, 0);
        assert!(
            !pw.allow_unbaselined_idle_capture && pw.pre_dirty_baseline.is_none(),
            "RewoundInPlace 首轮之后再发新轮不得复活已消费的无基线许可"
        );
        pw.reset_all();
        pw.last_known_tail = Some(local_store::TranscriptTailCursor {
            step_index: Some(10),
            file_len: 5_500,
            mtime_ms: 2_000,
            is_compact: false,
            from_canonical_watermark: false,
        });
        pw.mark_dirty_for_new_work(0, 0);
        assert_eq!(
            pw.pre_dirty_baseline.and_then(|c| c.step_index),
            Some(10),
            "已有 last_known_tail 时不得被 rewound 状态误清"
        );
        assert!(!pw.allow_unbaselined_idle_capture);
    }
}

#[tokio::test]
async fn passive_wakeup_round12_regressions_dirty_canonical_no_resurrect_and_edit_sync_settle_gen_guard() {
    let (dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = dir.path().join("gemini-r12");
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let full_path = logs_dir.join("transcript_full.jsonl");

    // 1) R12-1A：脏态经 sync 写回旧 local_transcript_mtime_ms/len 后进入 Wave 1（on_enter_passive_wave 撤销授权并置 consumed=false），
    //    Wave 1 经 settle_passive_active(None) 退出时绝不得拿旧 local_transcript_mtime_ms/len 复活 pre_dirty_baseline。
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"Turn1"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn1完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let snap2 = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r12-1",
            "status": "completed",
            "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "Turn1" }] }]
        })]
        .into();
        c.active_turn_id = None;
        c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        c.history_loaded = true;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.last_known_tail = Some(snap2.cursor());
        c.passive_wakeup.mark_dirty_for_new_work(snap2.mtime_ms, snap2.file_len);
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    // 前端刷新读到旧 Turn 1 文件，写回 local_transcript_mtime_ms/len 但保持 dirty=true, consumed=true。
    let c_dirty = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_dirty, gemini_root.clone())
        .await;
    let after_stale_read = ag.conversation(tid).await.unwrap();
    assert!(after_stale_read.local_transcript_mtime_ms > 0);
    assert!(after_stale_read.passive_wakeup.dirty_since_sync);
    // 进入 Wave 1（on_enter_passive_wave 撤销授权并把 consumed 归 false），随后无游标收敛。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "Wave 1 续跑" }
        }),
    )
    .await;
    ag.settle_passive_active(tid, None, true, None, false).await;
    let after_wave1_settle = ag.conversation(tid).await.unwrap();
    assert!(
        after_wave1_settle.passive_wakeup.dirty_since_sync
            && after_wave1_settle.passive_wakeup.pre_dirty_baseline.is_none()
            && after_wave1_settle.passive_wakeup.last_canonical_watermark.is_none(),
        "脏态经 on_enter_passive_wave 撤销授权后，settle_passive_active(None) 绝不得拿旧 local_transcript_mtime_ms 复活 pre_dirty_baseline"
    );

    // 2) R12-1B：处于 Fail-Closed 脏态 (dirty=true, pre=None, allow=false, consumed=false) 时，
    //    mark_dirty_for_new_work 绝不得拿残留 local_transcript_mtime_ms/len 复活 pre_dirty_baseline。
    {
        let mut pw = PassiveWakeupState::default();
        pw.dirty_since_sync = true;
        pw.mark_dirty_for_new_work(1_000, 100);
        assert!(
            pw.pre_dirty_baseline.is_none()
                && pw.last_canonical_watermark.is_none()
                && !pw.allow_unbaselined_idle_capture,
            "脏态下 mark_dirty_for_new_work 绝不得复活旧 local_transcript_mtime_ms/len"
        );
    }

    // 3) R12-2：sync_local_transcript_strict_for_edit 读盘期间若并发发生被动唤醒并收敛（passive_settle_gen 变化），
    //    必须外层直接返回 409，绝不拿过期读盘覆写刚清零的 local_transcript_mtime_ms/len。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.active_turn_id = None;
        c.passive_wakeup.reset_all();
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    // 在 sync_local_transcript_strict_for_edit 执行期间抢先推进 passive_settle_gen：
    // 为稳定触发读盘后写锁前代次变化，先持住 saved 锁让 edit sync 停在获取 saved 锁处，期间递增 passive_settle_gen。
    let c_for_edit = ag.conversation(tid).await.unwrap();
    let saved_guard = ag.saved.lock().await;
    let ag_clone = ag.clone();
    let edit_sync_task = tokio::spawn(async move {
        ag_clone
            .sync_local_transcript_strict_for_edit(tid, &c_for_edit)
            .await
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    let _ = ag.bump_passive_settle_gen(tid);
    drop(saved_guard);
    let edit_err = edit_sync_task
        .await
        .unwrap()
        .expect_err("并发 passive_settle_gen 变化时 sync_local_transcript_strict_for_edit 必须返回 409");
    assert!(
        edit_err.to_string().contains("核对期间发生了新的原生执行"),
        "错误信息应明确提示并发原生执行: {edit_err}"
    );
    let after_aborted_edit = ag.conversation(tid).await.unwrap();
    assert_eq!(
        (
            after_aborted_edit.local_transcript_mtime_ms,
            after_aborted_edit.local_transcript_len
        ),
        (0, 0),
        "被 409 拒绝的过期编辑同步绝不得覆写已清零的 local_transcript_mtime_ms/len"
    );
}

#[tokio::test]
async fn editable_last_message_blocks_acp_trailing_error_and_allows_mid_turn_error() {
    let (_dir, ag, auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let native_id = ag.conversation(tid).await.unwrap().native_id;
    let logs_dir = fake_gemini
        .path()
        .join("antigravity-cli")
        .join("brain")
        .join(&native_id)
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_row = json!({
        "step_index": 0,
        "source": "USER_EXPLICIT",
        "type": "USER_INPUT",
        "status": "DONE",
        "created_at": "2026-12-04T00:00:00Z",
        "content": "<USER_REQUEST>\ntest prompt\n</USER_REQUEST>"
    });
    std::fs::write(
        logs_dir.join("transcript_full.jsonl"),
        format!("{}\n", serde_json::to_string(&transcript_row).unwrap()),
    )
    .unwrap();
    let meta = std::fs::metadata(logs_dir.join("transcript_full.jsonl")).unwrap();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    // 1) 末轮 status=completed、error=null，但尾项为 ACP 拆出的 error 项：禁止编辑、视图 editableMessage 为 null、editMessage 返回 409。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "turn-acp-err",
            "status": "completed",
            "items": [
                { "id": "user-err", "type": "userMessage", "content": [{ "type": "text", "text": "test prompt" }] },
                { "id": "agy-error-2", "type": "error", "source": "antigravity", "message": "HTTP 400" }
            ]
        })]
        .into();
        c.edit_history_head = "agy-head-err".into();
        c.local_transcript_mtime_ms = mtime_ms;
        c.local_transcript_len = meta.len();
        c.history_loaded = true;
    }
    let rewind_calls = Arc::new(AtomicU64::new(0));
    let calls_hook = rewind_calls.clone();
    *ag.test_rewind_override.lock().unwrap() = Some(Arc::new(move |_, _| {
        calls_hook.fetch_add(1, Ordering::SeqCst);
        Ok(rewind_tui::RewindOutcome::RewoundInPlace)
    }));
    let err_conv = ag.conversation(tid).await.unwrap();
    assert!(
        err_conv.editable_last_message().is_none(),
        "尾项为 ACP error 的已完成末轮必须禁止编辑"
    );
    let err_view = err_conv.view(false, "audit", None, None);
    assert!(err_view["editableMessage"].is_null());
    assert_eq!(err_view["messageEditReady"], false);
    assert_eq!(err_view["lastTurnOutcome"]["status"], "failed");
    assert_eq!(err_view["lastTurnOutcome"]["kind"], "failed");
    assert_eq!(err_view["priority"]["attentionState"], "error");
    assert_eq!(err_view["priority"]["error"], true);
    assert_eq!(
        err_conv.displayed_turn(&err_conv.turns[0])["items"][0]["messageMetadata"]["editable"],
        false
    );
    let edit_err = ag
        .command(
            "editMessage",
            &json!({
                "threadId": tid,
                "turnId": "turn-acp-err",
                "messageId": "user-err",
                "historyHead": "agy-head-err",
                "prompt": "retry prompt"
            }),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        edit_err.downcast_ref::<ApiError>().map(|e| e.status_code()),
        Some(409),
        "报错末轮调用 editMessage 必须返回 409: {edit_err:#}"
    );
    assert_eq!(rewind_calls.load(Ordering::SeqCst), 0);

    // 2) 中途出现 ACP error 项但尾项为正常助手回复的已完成末轮：仍允许编辑。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "turn-mid-err",
            "status": "completed",
            "items": [
                { "id": "user-mid", "type": "userMessage", "content": [{ "type": "text", "text": "test prompt" }] },
                { "id": "agy-error-2", "type": "error", "source": "antigravity", "message": "transient error" },
                { "id": "agy-msg-3", "type": "agentMessage", "status": "completed", "text": "final ok" }
            ]
        })]
        .into();
    }
    let ok_conv = ag.conversation(tid).await.unwrap();
    assert_eq!(
        ok_conv.editable_last_message(),
        Some(("turn-mid-err".into(), "user-mid".into())),
        "中途出现 error 项但尾项正常收尾的末轮仍应允许编辑"
    );
    let ok_view = ok_conv.view(false, "audit", None, None);
    assert_eq!(ok_view["editableMessage"]["turnId"], "turn-mid-err");
    assert_eq!(ok_view["editableMessage"]["messageId"], "user-mid");
    assert_eq!(ok_view["messageEditReady"], true);
    assert_eq!(ok_view["lastTurnOutcome"]["status"], "completed");
    assert_eq!(ok_view["lastTurnOutcome"]["kind"], "completed");
    assert_eq!(ok_view["priority"]["error"], false);
}

/// 用户要求（AGY-003，2026-12-06）：点击“停止”后原生确认取消的最后一条消息仍可编辑。
/// 真实 agy 1.5.24 隔离验证过停止后的末轮能被官方 `/rewind` 原位回退（见 `editable_last_message` 注释），
/// 这里锁定 Elves 侧的边界：只放行无错误的 `interrupted`；服务重启补记的中断（带 error）与 `failed` 继续拒绝。
#[tokio::test]
async fn editable_last_message_allows_native_cancelled_last_turn() {
    let (_dir, ag, auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    // editMessage 在门禁前会先同步本地转录，必须有与已保存水位一致的转录文件，否则返回的是“找不到转录”而不是门禁错误。
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let native_id = ag.conversation(tid).await.unwrap().native_id;
    let logs_dir = fake_gemini
        .path()
        .join("antigravity-cli")
        .join("brain")
        .join(&native_id)
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_row = json!({
        "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
        "created_at": "2026-12-06T00:00:00Z", "content": "<USER_REQUEST>\n写一篇长文\n</USER_REQUEST>"
    });
    std::fs::write(
        logs_dir.join("transcript_full.jsonl"),
        format!("{}\n", serde_json::to_string(&transcript_row).unwrap()),
    )
    .unwrap();
    let meta = std::fs::metadata(logs_dir.join("transcript_full.jsonl")).unwrap();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let transcript_len = meta.len();
    let user = |id: &str| json!({ "id": id, "type": "userMessage", "content": [{ "type": "text", "text": "写一篇长文" }] });
    let set_last_turn = |turn: Value| {
        let ag = ag.clone();
        async move {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.turns = vec![turn].into();
            c.edit_history_head = "agy-head-stop".into();
            c.local_transcript_mtime_ms = mtime_ms;
            c.local_transcript_len = transcript_len;
            c.history_loaded = true;
        }
    };

    // 1) 用户点“停止”：原生 stopReason=cancelled → 末轮 interrupted、无 error，且保留 _stopRequested 标记。
    set_last_turn(json!({
        "id": "turn-stopped", "status": "interrupted", "_stopRequested": true,
        "items": [user("user-stopped"), { "id": "agy-msg-1", "type": "agentMessage", "status": "interrupted", "text": "第一小节……" }]
    })).await;
    let stopped = ag.conversation(tid).await.unwrap();
    assert_eq!(
        stopped.editable_last_message(),
        Some(("turn-stopped".into(), "user-stopped".into())),
        "原生确认取消的末轮必须开放编辑"
    );
    let view = stopped.view(false, "audit", None, None);
    assert_eq!(view["messageEditReady"], true);
    assert_eq!(view["editableMessage"]["turnId"], "turn-stopped");
    assert_eq!(view["editableMessage"]["messageId"], "user-stopped");
    assert_eq!(stopped.displayed_turn(&stopped.turns[0])["items"][0]["messageMetadata"]["editable"], true);
    // 等待审批时仍不可编辑，与已完成末轮一致。
    assert_eq!(stopped.view(true, "audit", None, None)["messageEditReady"], false);

    // 2) 停止时模型还没输出任何内容（只有用户消息）也可编辑。
    set_last_turn(json!({ "id": "turn-stopped-early", "status": "interrupted", "_stopRequested": true, "items": [user("user-early")] })).await;
    assert_eq!(
        ag.conversation(tid).await.unwrap().editable_last_message(),
        Some(("turn-stopped-early".into(), "user-early".into()))
    );

    // 3) 其余中断/失败来源继续拒绝，并且 editMessage 在触发 /rewind 前返回 409。
    let rewind_calls = Arc::new(AtomicU64::new(0));
    let calls_hook = rewind_calls.clone();
    *ag.test_rewind_override.lock().unwrap() = Some(Arc::new(move |_, _| {
        calls_hook.fetch_add(1, Ordering::SeqCst);
        Ok(rewind_tui::RewindOutcome::RewoundInPlace)
    }));
    for (label, turn) in [
        ("服务重启补记的中断（带 error）", json!({
            "id": "turn-restart", "status": "interrupted",
            "error": { "source": "antigravity", "statusCodeSource": "localFallback", "message": "服务曾重启，请核对上下文后继续；未自动重发消息" },
            "items": [user("user-restart")]
        })),
        ("失败轮次", json!({ "id": "turn-failed", "status": "failed", "error": { "message": "boom" }, "items": [user("user-failed")] })),
        ("仍在进行中", json!({ "id": "turn-running", "status": "inProgress", "items": [user("user-running")] })),
    ] {
        let message_id = turn["items"][0]["id"].as_str().unwrap().to_owned();
        let turn_id = turn["id"].as_str().unwrap().to_owned();
        set_last_turn(turn).await;
        let conv = ag.conversation(tid).await.unwrap();
        assert!(conv.editable_last_message().is_none(), "{label}必须继续禁止编辑");
        assert_eq!(conv.view(false, "audit", None, None)["messageEditReady"], false, "{label}");
        let err = ag
            .command(
                "editMessage",
                &json!({ "threadId": tid, "turnId": turn_id, "messageId": message_id, "historyHead": "agy-head-stop", "prompt": "改一下" }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409), "{label}应返回 409: {err:#}");
    }
    assert_eq!(rewind_calls.load(Ordering::SeqCst), 0, "被拒绝的编辑不得触发 /rewind");

    // 4) 队列门控对齐 Claude（2026-12-09）：点击停止后存在已暂停、单条手动暂停、普通排队或取回草稿时仍须开放编辑；
    // 仅在存在 sending / unknown 未确认消息时阻止编辑并在触发 /rewind 前返回 409。
    set_last_turn(json!({
        "id": "turn-stopped-with-queue", "status": "interrupted", "_stopRequested": true,
        "items": [user("user-stopped-q")]
    })).await;
    let base_stopped = ag.conversation(tid).await.unwrap();
    let mut paused_queue_conv = base_stopped.clone();
    paused_queue_conv.remote_queue.enqueue(
        json!({ "prompt": "排队消息", "clientUserMessageId": "q-1" }),
        1000,
    );
    paused_queue_conv.remote_queue.pause("收到停止请求，队列已暂停");
    assert_eq!(
        paused_queue_conv.editable_last_message(),
        Some(("turn-stopped-with-queue".into(), "user-stopped-q".into())),
        "停止后保留已暂停排队消息仍须允许编辑最后一条消息"
    );
    assert_eq!(
        paused_queue_conv.view(false, "audit", None, None)["messageEditReady"],
        true
    );

    let mut manual_paused_conv = base_stopped.clone();
    manual_paused_conv.remote_queue.enqueue(
        json!({ "prompt": "手动暂停", "clientUserMessageId": "q-manual" }),
        1000,
    );
    manual_paused_conv.remote_queue.pause_item("q-manual").unwrap();
    manual_paused_conv.remote_queue.enqueue(
        json!({ "prompt": "后续排队", "clientUserMessageId": "q-next" }),
        1001,
    );
    assert_eq!(
        manual_paused_conv.view(false, "audit", None, None)["messageEditReady"],
        true
    );

    let mut editing_draft_conv = base_stopped.clone();
    editing_draft_conv.remote_queue.enqueue(
        json!({ "prompt": "待取回", "clientUserMessageId": "q-edit" }),
        1000,
    );
    editing_draft_conv
        .remote_queue
        .begin_edit(
            "q-edit",
            "edit-1",
            &json!({ "originalText": "待取回", "clientUserMessageId": "q-edit", "createdAt": 1000 }),
        )
        .unwrap();
    assert_eq!(
        editing_draft_conv.view(false, "audit", None, None)["messageEditReady"],
        true
    );

    for (label, state) in [("发送中消息", "sending"), ("送达未知消息", "unknown")] {
        {
            let mut saved = ag.saved.lock().await;
            let c = saved.conversations.get_mut(tid).unwrap();
            c.remote_queue.messages.clear();
            c.remote_queue.enqueue(
                json!({ "prompt": label, "clientUserMessageId": format!("q-{state}") }),
                1000,
            );
            c.remote_queue.messages[0].state = state.into();
        }
        let conv = ag.conversation(tid).await.unwrap();
        assert!(conv.editable_last_message().is_none(), "{label}必须阻断末条编辑");
        assert_eq!(conv.view(false, "audit", None, None)["messageEditReady"], false, "{label}");
        let err = ag
            .command(
                "editMessage",
                &json!({
                    "threadId": tid,
                    "turnId": "turn-stopped-with-queue",
                    "messageId": "user-stopped-q",
                    "historyHead": "agy-head-stop",
                    "prompt": "改一下"
                }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409), "{label}应返回 409: {err:#}");
    }
    assert_eq!(rewind_calls.load(Ordering::SeqCst), 0, "未确认消息拦截时不得触发 /rewind");
}

#[tokio::test]
async fn run_prewarm_after_pty_ready_waits_for_signal_and_skips_when_dropped() {
    // 1) 通知被丢弃时直接返回 Err，不调用预热。
    let (tx_drop, rx_drop) = tokio::sync::oneshot::channel::<()>();
    drop(tx_drop);
    let calls_drop = Arc::new(AtomicU64::new(0));
    let calls_drop_clone = calls_drop.clone();
    let res_drop: anyhow::Result<u32> = run_prewarm_after_pty_ready(rx_drop, || async move {
        calls_drop_clone.fetch_add(1, Ordering::SeqCst);
        Ok(42)
    })
    .await;
    assert!(res_drop.is_err());
    assert_eq!(calls_drop.load(Ordering::SeqCst), 0);

    // 2) 收到通知后恰好调用一次预热并返回结果。
    let (tx_ok, rx_ok) = tokio::sync::oneshot::channel::<()>();
    let calls_ok = Arc::new(AtomicU64::new(0));
    let calls_ok_clone = calls_ok.clone();
    let task = tokio::spawn(async move {
        run_prewarm_after_pty_ready(rx_ok, || async move {
            calls_ok_clone.fetch_add(1, Ordering::SeqCst);
            Ok(7u32)
        })
        .await
    });
    tokio::task::yield_now().await;
    assert_eq!(calls_ok.load(Ordering::SeqCst), 0, "收到 PTY 就绪通知前不得提前启动预热");
    tx_ok.send(()).unwrap();
    assert_eq!(task.await.unwrap().unwrap(), 7);
    assert_eq!(calls_ok.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn fork_thread_supports_acp_session_fork_and_enforces_latest_turn_and_inheritance() {
    // 1) 校验 ACP initialize 能力判定（支持 camelCase 与 snake_case，拒绝未宣告或 false）。
    assert!(projection::supports_session_fork(&json!({
        "agentCapabilities": { "sessionCapabilities": { "fork": {} } }
    })));
    assert!(projection::supports_session_fork(&json!({
        "agentCapabilities": { "session_capabilities": { "fork": {} } }
    })));
    assert!(!projection::supports_session_fork(&json!({
        "agentCapabilities": { "sessionCapabilities": { "load": {} } }
    })));
    assert!(!projection::supports_session_fork(&json!({
        "agentCapabilities": { "sessionCapabilities": { "fork": false } }
    })));
    assert!(projection::supports_session_fork_at_turn(&json!({
        "agentInfo": { "version": "1.5.28" },
        "agentCapabilities": { "sessionCapabilities": { "fork": {} } }
    })));
    assert!(!projection::supports_session_fork_at_turn(&json!({
        "agentInfo": { "version": "1.5.27" },
        "agentCapabilities": { "sessionCapabilities": { "fork": {} } }
    })));
    assert!(!projection::supports_session_fork_at_turn(&json!({
        "agentInfo": { "version": "1.5.28" },
        "agentCapabilities": { "sessionCapabilities": { "load": {} } }
    })));

    let (_dir, ag, auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let calls_log = fake_gemini.path().join("acp-calls.jsonl");
    let mode_file = fake_gemini.path().join("acp-mode.txt");
    std::fs::write(&mode_file, "ok").unwrap();
    let fake_acp_js = fake_gemini.path().join("fake-fork-acp.js");
    std::fs::write(
        &fake_acp_js,
        format!(
            r#"
const fs = require('fs');
const readline = require('readline');
const callsPath = {calls_path};
const modePath = {mode_path};
const statePath = {state_path};
function nextCounter() {{
  let n = 0;
  try {{ n = parseInt(fs.readFileSync(statePath, 'utf8'), 10) || 0; }} catch {{}}
  n += 1;
  fs.writeFileSync(statePath, String(n));
  return n;
}}
readline.createInterface({{ input: process.stdin }}).on('line', line => {{
  let q;
  try {{ q = JSON.parse(line); }} catch {{ return; }}
  if (q.id === undefined) return;
  fs.appendFileSync(callsPath, JSON.stringify({{ method: q.method, params: q.params }}) + '\n');
  const mode = fs.readFileSync(modePath, 'utf8').trim();
  if (q.method === 'initialize') {{
    const sessionCapabilities = mode === 'unsupported'
      ? {{ resume: {{}}, close: {{}}, load: {{}}, list: {{}} }}
      : {{ resume: {{}}, close: {{}}, load: {{}}, list: {{}}, fork: {{}} }};
    console.log(JSON.stringify({{
      jsonrpc: '2.0', id: q.id,
      result: {{
        protocolVersion: 1,
        agentCapabilities: {{ sessionCapabilities }},
        agentInfo: {{ name: 'Antigravity ACP Server', version: '1.5.25' }}
      }}
    }}));
    return;
  }}
  if (q.method === 'authenticate') {{
    console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{}} }}));
    return;
  }}
  if (q.method === 'session/fork') {{
    if (mode === 'disconnect-on-fork') {{
      process.exit(0);
    }}
    if (mode === 'rpc-error-on-fork') {{
      console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, error: {{ code: -32602, message: 'session fork rejected' }} }}));
      return;
    }}
    const n = nextCounter();
    console.log(JSON.stringify({{
      jsonrpc: '2.0', id: q.id,
      result: {{
        sessionId: 'forked-native-' + n,
        models: {{ currentModelId: 'gemini-4-neon-high', availableModels: [] }},
        modes: {{ currentModeId: 'default', availableModes: [{{ id: 'default' }}, {{ id: 'accept-edits' }}, {{ id: 'auto' }}] }},
        configOptions: [
          {{ id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }}, {{ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }}] }},
          {{ id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{{ value: 'low', name: 'Low' }}, {{ value: 'high', name: 'High' }}] }},
          {{ id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{{ value: 'default' }}, {{ value: 'accept-edits' }}, {{ value: 'auto' }}] }}
        ]
      }}
    }}));
    return;
  }}
  if (q.method === 'session/set_config_option') {{
    if (mode === 'fail-option') {{
      console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, error: {{ code: -32602, message: 'option rejected' }} }}));
      return;
    }}
    console.log(JSON.stringify({{
      jsonrpc: '2.0', id: q.id,
      result: {{
        configOptions: [
          {{ id: 'model', category: 'model', currentValue: q.params.configId === 'model' ? q.params.value : 'gemini-4-carbon' }},
          {{ id: 'thought_level', category: 'thought_level', currentValue: q.params.configId === 'thought_level' ? q.params.value : 'low' }}
        ]
      }}
    }}));
    return;
  }}
  if (q.method === 'session/set_mode') {{
    console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{}} }}));
    return;
  }}
  console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{}} }}));
}});
"#,
            calls_path = serde_json::to_string(&calls_log.to_string_lossy().into_owned()).unwrap(),
            mode_path = serde_json::to_string(&mode_file.to_string_lossy().into_owned()).unwrap(),
            state_path = serde_json::to_string(&fake_gemini.path().join("fork-counter.txt").to_string_lossy().into_owned()).unwrap(),
        ),
    )
    .unwrap();
    #[cfg(windows)]
    let fake_exe = {
        let cmd = fake_gemini.path().join("fake-fork-agy.cmd");
        std::fs::write(&cmd, format!("@echo off\r\nnode \"{}\"\r\n", fake_acp_js.display())).unwrap();
        cmd
    };
    #[cfg(not(windows))]
    let fake_exe = {
        use std::os::unix::fs::PermissionsExt;
        let sh = fake_gemini.path().join("fake-fork-agy.sh");
        std::fs::write(&sh, format!("#!/bin/sh\nexec node \"{}\"\n", fake_acp_js.display())).unwrap();
        std::fs::set_permissions(&sh, std::fs::Permissions::from_mode(0o755)).unwrap();
        sh
    };

    // 准备含 2 轮已完成历史的源会话，设置非默认模型/思考深度/权限模式与上下文用量。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.config.executable = fake_exe.to_string_lossy().into_owned();
        c.model = "gemini-4-carbon".into();
        c.effort = "low".into();
        c.permission_mode = Some("accept-edits".into());
        c.supports_native_fork = Some(true);
        c.token_usage = json!({ "total": { "totalTokens": 20000 }, "modelContextWindow": 1000000 });
        c.turns = vec![
            json!({
                "id": "turn-1",
                "status": "completed",
                "turnStartedAtMs": 1_700_000_001_000u64,
                "turnCompletedAtMs": 1_700_000_002_000u64,
                "items": [
                    { "id": "u1", "type": "userMessage", "sentAtMs": 1_700_000_001_000u64, "content": [{ "type": "text", "text": "第一轮问题" }] },
                    { "id": "a1", "type": "agentMessage", "status": "completed", "text": "第一轮回复" }
                ]
            }),
            json!({
                "id": "turn-2",
                "status": "completed",
                "turnStartedAtMs": 1_700_000_010_000u64,
                "turnCompletedAtMs": 1_700_000_012_000u64,
                "items": [
                    { "id": "u2", "type": "userMessage", "sentAtMs": 1_700_000_010_000u64, "content": [{ "type": "text", "text": "第二轮问题" }] },
                    { "id": "a2", "type": "agentMessage", "status": "completed", "text": "第二轮回复" }
                ]
            }),
        ]
        .into();
    }

    // 2) 参数边界：拒绝 worktree / cwd 等目的地字段（400），拒绝较早轮次 turn-1（409），拒绝未知轮次（409）。
    for bad_payload in [
        json!({ "threadId": tid, "cwd": "C:\\other" }),
        json!({ "threadId": tid, "worktree": true }),
        json!({ "threadId": tid, "beforeTurnId": "turn-2" }),
        json!({ "threadId": tid, "turnId": "" }),
    ] {
        let err = ag.command("forkThread", &bad_payload, &auth).await.unwrap_err();
        assert_eq!(err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(400), "非法载荷应返回 400: {bad_payload}");
    }
    let early_err = ag
        .command("forkThread", &json!({ "threadId": tid, "turnId": "turn-1" }), &auth)
        .await
        .unwrap_err();
    assert_eq!(early_err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));
    assert!(early_err.to_string().contains("仅支持从最新进度分支"));

    let missing_err = ag
        .command("forkThread", &json!({ "threadId": tid, "turnId": "turn-missing" }), &auth)
        .await
        .unwrap_err();
    assert_eq!(missing_err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));

    // 3) 运行中与压缩中必须返回 409 拒绝分支。
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = Some("turn-2".into());
    }
    let active_err = ag.command("forkThread", &json!({ "threadId": tid }), &auth).await.unwrap_err();
    assert_eq!(active_err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.active_turn_id = None;
        c.compaction = json!({ "state": "running" });
    }
    let compact_err = ag.command("forkThread", &json!({ "threadId": tid }), &auth).await.unwrap_err();
    assert_eq!(compact_err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().compaction = json!({ "state": "idle" });
    }

    // 4) 从最后一条已结束回复（turn-2）分支成功：继承历史、模型、思考深度、权限模式、上下文占用并设置递增标题与 forkedFrom。
    let forked1 = ag
        .command("forkThread", &json!({ "threadId": tid, "turnId": "turn-2" }), &auth)
        .await
        .unwrap();
    assert_eq!(forked1["ok"], true);
    assert_eq!(forked1["status"], "created");
    assert_eq!(forked1["sourceThreadId"], tid);
    let fork1_id = forked1["threadId"].as_str().unwrap().to_owned();
    assert_eq!(fork1_id, "antigravity-forked-native-1");
    assert_eq!(forked1["conversationId"], fork1_id);
    assert_eq!(forked1["forkedFrom"]["threadId"], tid);
    assert_eq!(forked1["forkedFrom"]["baseTitle"], "隔离协议验证");
    assert_eq!(forked1["forkedFrom"]["turnId"], "turn-2");
    assert_eq!(forked1["warning"], "");

    let fork1_conv = ag.conversation(&fork1_id).await.unwrap();
    assert_eq!(fork1_conv.title, "隔离协议验证 (2)");
    assert_eq!(fork1_conv.model, "gemini-4-carbon");
    assert_eq!(fork1_conv.effort, "low");
    assert_eq!(fork1_conv.permission_mode.as_deref(), Some("accept-edits"));
    assert_eq!(fork1_conv.turns.len(), 2);
    assert!(fork1_conv.turns.iter().all(is_inherited_turn), "分支继承历史必须全部标为 _agyInheritedHistory");
    assert!(fork1_conv.editable_last_message().is_none(), "刚分支未发新消息前，继承末轮不得开放 /rewind 编辑");
    let fork1_view = fork1_conv.view_with_capabilities(false, "audit", None, None, None, None, None);
    assert_eq!(fork1_view["capabilities"]["forkThread"], true);
    assert_eq!(fork1_view["capabilities"]["forkHistory"], false);
    assert_eq!(fork1_view["forkedFrom"]["threadId"], tid);

    // 验证发给 ACP 的请求包含 session/fork 及继承选项设置。
    let logged: Vec<Value> = std::fs::read_to_string(&calls_log)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(logged.iter().any(|c| c["method"] == "session/fork" && c["params"]["sessionId"] == "audit"));
    assert!(logged.iter().any(|c| c["method"] == "session/set_config_option" && c["params"]["configId"] == "model" && c["params"]["value"] == "gemini-4-carbon"));
    assert!(logged.iter().any(|c| c["method"] == "session/set_config_option" && c["params"]["configId"] == "thought_level" && c["params"]["value"] == "low"));
    assert!(logged.iter().any(|c| c["method"] == "session/set_mode" && c["params"]["modeId"] == "accept-edits"));

    // 5) 在新分支上继续二次分支（不传 turnId，等价 /fork）：标题递增为 (3) 且保留原 baseTitle，不产生 (2) (2)。
    let forked2 = ag
        .command("forkThread", &json!({ "threadId": fork1_id }), &auth)
        .await
        .unwrap();
    assert_eq!(forked2["ok"], true);
    let fork2_id = forked2["threadId"].as_str().unwrap().to_owned();
    let fork2_conv = ag.conversation(&fork2_id).await.unwrap();
    assert_eq!(fork2_conv.title, "隔离协议验证 (3)");
    assert_eq!(fork2_conv.forked_from.as_ref().unwrap()["threadId"], fork1_id);
    assert_eq!(fork2_conv.forked_from.as_ref().unwrap()["baseTitle"], "隔离协议验证");

    // 6) 新分支后续产生仅包含分支点后新步骤的独立 transcript.jsonl 时，merge_local_turns 必须保留 2 轮继承历史并追加新轮次。
    let mut fork1_sync = fork1_conv.clone();
    let new_branch_turns = vec![json!({
        "id": "agy-local-turn-4",
        "status": "completed",
        "turnStartedAtMs": 1_700_000_099_000u64,
        "turnCompletedAtMs": 1_700_000_100_000u64,
        "items": [
            { "id": "u-new", "type": "userMessage", "sentAtMs": 1_700_000_099_000u64, "content": [{ "type": "text", "text": "分支后的新消息" }] },
            { "id": "a-new", "type": "agentMessage", "status": "completed", "text": "分支后的新回复" }
        ]
    })];
    let sync_outcome = fork1_sync.merge_local_turns(new_branch_turns, &[], &[]);
    assert!(sync_outcome.tail_changed);
    assert_eq!(fork1_sync.turns.len(), 3, "必须完整保留 2 轮继承历史并追加新分支轮次");
    assert_eq!(fork1_sync.turns[0]["id"], "turn-1");
    assert_eq!(fork1_sync.turns[1]["id"], "turn-2");
    assert_eq!(fork1_sync.turns[2]["id"], "agy-local-turn-4");

    // 7) 创建成功但模型同步失败：不得报整次失败诱发重复创建，应返回 ok:true + warning 且不挂载坏热连接。
    std::fs::write(&mode_file, "fail-option").unwrap();
    let forked_warn = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    assert_eq!(forked_warn["ok"], true);
    let warn_id = forked_warn["threadId"].as_str().unwrap();
    assert!(forked_warn["warning"].as_str().unwrap().contains("模型或权限同步未确认"));
    assert!(!ag.runtimes.lock().await.contains_key(warn_id), "选项同步失败时应关闭热连接待下次发送重连");

    // 8) 源会话 model/effort 为空且 permissionMode 为 default（与 setup 默认一致）时，不得多发 session/set_config_option / set_mode RPC。
    std::fs::write(&mode_file, "ok").unwrap();
    let before_empty_model_calls = std::fs::read_to_string(&calls_log).unwrap().lines().count();
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.model.clear();
        c.effort.clear();
        c.permission_mode = Some("default".into());
    }
    let forked_default = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    assert_eq!(forked_default["ok"], true);
    let default_fork_id = forked_default["threadId"].as_str().unwrap().to_owned();
    let default_fork_conv = ag.conversation(&default_fork_id).await.unwrap();
    assert_eq!(default_fork_conv.model, "gemini-4-neon", "空模型源会话分支后应回填 setup 默认模型");
    assert_eq!(default_fork_conv.effort, "high");
    assert_eq!(default_fork_conv.permission_mode.as_deref(), Some("default"));
    let added_calls: Vec<Value> = std::fs::read_to_string(&calls_log)
        .unwrap()
        .lines()
        .skip(before_empty_model_calls)
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(
        !added_calls.iter().any(|c| matches!(c["method"].as_str(), Some("session/set_config_option" | "session/set_mode"))),
        "空模型且默认权限源会话分支不应多发 set_config_option / set_mode: {added_calls:?}"
    );

    // 9) 源会话为 bypassPermissions 时正确继承无限制模式，且热连接以 dangerously_skip_permissions=true 启动。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.permission_mode = Some("bypassPermissions".into());
    }
    let forked_bypass = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    assert_eq!(forked_bypass["ok"], true);
    let bypass_id = forked_bypass["threadId"].as_str().unwrap().to_owned();
    assert_eq!(ag.conversation(&bypass_id).await.unwrap().permission_mode.as_deref(), Some("bypassPermissions"));
    assert_eq!(
        ag.runtimes.lock().await.get(&bypass_id).map(|rt| rt.dangerously_skip_permissions),
        Some(true)
    );

    // 10) 旧版 CLI 未宣告 sessionCapabilities.fork：返回 409 并自动将源会话 supports_native_fork 更新为 Some(false)；
    //     随后实时实例级 catalog_supports_fork 变为 Some(true)（如用户手动升级 CLI）时，视图必须优先采用新探测结果。
    //     共享进程池模式下先关停步骤 9 留下的新版共享宿主，模拟真实切换至旧版 CLI 进程。
    ag.acp_pool.shutdown_all(Duration::from_secs(2)).await;
    std::fs::write(&mode_file, "unsupported").unwrap();
    let unsup_err = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap_err();
    assert_eq!(unsup_err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));
    let downgraded = ag.conversation(tid).await.unwrap();
    assert_eq!(downgraded.supports_native_fork, Some(false));
    assert_eq!(
        downgraded.view_with_capabilities(false, "audit", None, None, Some(true), None, None)["capabilities"]["forkThread"],
        true,
        "实时实例级 catalog_supports_fork=true 必须优先于会话历史落盘的 Some(false)"
    );

    // 11) account_usage 实例汇总跳过 _agyInheritedHistory 继承轮次与尚未产生自有轮次的分支会话：
    //     既不重复计入源会话历史 Token，也不被空自有轮的新分支污染为 totalIncomplete。
    let cfg_for_usage = ag.conversation(tid).await.unwrap().config;
    let inst_id_for_usage = cfg_for_usage.instance_id();
    {
        let mut saved = ag.saved.lock().await;
        for conv_id in [tid, fork1_id.as_str()] {
            if let Some(c) = saved.conversations.get_mut(conv_id) {
                c.turns[0]["_acpUsage"] = json!({
                    "inputTokens": 1000, "outputTokens": 100, "cachedReadTokens": 0, "thoughtTokens": 0, "totalTokens": 1100
                });
                c.turns[1]["_acpUsage"] = json!({
                    "inputTokens": 500, "outputTokens": 50, "cachedReadTokens": 0, "thoughtTokens": 0, "totalTokens": 550
                });
            }
        }
        // fork1 新增一条自有轮次（200 in + 20 out = 220），其余新分支保持 0 条自有轮次。
        if let Some(c) = saved.conversations.get_mut(fork1_id.as_str()) {
            c.turns.push(json!({
                "id": "fork1-own-turn-3",
                "status": "completed",
                "_acpUsage": {
                    "inputTokens": 200, "outputTokens": 20, "cachedReadTokens": 0, "thoughtTokens": 0, "totalTokens": 220
                },
                "items": [
                    { "id": "u3", "type": "userMessage", "content": [{ "type": "text", "text": "分支新问题" }] },
                    { "id": "a3", "type": "agentMessage", "status": "completed", "text": "分支新答复" }
                ]
            }));
        }
    }
    ag.usage_cache.lock().await.insert(
        inst_id_for_usage.clone(),
        CachedUsage {
            at: Instant::now(),
            response: json!({
                "ok": true,
                "backend": "antigravity",
                "instanceId": inst_id_for_usage,
                "usage": { "source": "antigravity-acp" }
            }),
        },
    );
    let usage_res = ag.account_usage(cfg_for_usage, false).await.unwrap();
    assert_eq!(usage_res["ok"], true);
    assert_eq!(
        usage_res["usage"]["acpSessionTokens"]["totalIncomplete"], false,
        "仅有继承历史的空自有轮分支会话不得把实例汇总污染为 totalIncomplete"
    );
    assert_eq!(
        usage_res["usage"]["acpSessionTokens"]["sessions"], 2,
        "仅统计存在自有轮次的源会话 tid 与 fork1，跳过无自有轮次的其余分支"
    );
    assert_eq!(
        usage_res["usage"]["acpSessionTokens"]["totalTokens"], 1870,
        "实例总 Token 应仅计入 tid(1650) + fork1自有轮(220)，不重复计入继承历史"
    );

    // 12) R2 回归：`session/fork` 写出后子进程断开连接（503）必须标记 outcome_unknown=true，防止幂等回执被判未发送而放行重复分支。
    std::fs::write(&mode_file, "disconnect-on-fork").unwrap();
    let disc_err = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap_err();
    let disc_api = disc_err.downcast_ref::<ApiError>().expect("应返回 ApiError");
    assert_eq!(disc_api.code, 503);
    assert!(
        disc_api.outcome_unknown,
        "session/fork 写出后断连必须标记 outcome_unknown=true，阻止重复创建"
    );

    // 13) R2 回归：`session/fork` 收到明确原生 JSON-RPC 拒绝时必须保持 outcome_unknown=false（确认未创建，允许修复后重试）。
    std::fs::write(&mode_file, "rpc-error-on-fork").unwrap();
    let rpc_err = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap_err();
    let rpc_api = rpc_err.downcast_ref::<ApiError>().expect("应返回 ApiError");
    assert!(
        !rpc_api.outcome_unknown,
        "明确的原生 JSON-RPC 错误拒绝不得误标为 outcome_unknown"
    );

    // 清理新创建的测试热连接。
    for rt in ag.runtimes.lock().await.drain().map(|(_, rt)| rt) {
        rt.client.close().await;
    }
}

#[test]
fn side_threads_end_to_end_lifecycle_meta_reinject_reclaim_and_deletion() {
    // 该端到端用例覆盖 11 段完整侧边生命周期，Windows 调试构建下未优化的单一 async 状态机帧
    // 容易逼近默认 2 MiB 测试线程栈上限；显式分配 8 MiB 线程栈确保默认 `cargo test` 稳定执行。
    let handle = std::thread::Builder::new()
        .name("side-threads-e2e".into())
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(side_threads_end_to_end_lifecycle_meta_reinject_reclaim_and_deletion_impl())
        })
        .unwrap();
    if let Err(payload) = handle.join() {
        std::panic::resume_unwind(payload);
    }
}

async fn side_threads_end_to_end_lifecycle_meta_reinject_reclaim_and_deletion_impl() {
    // 1) 双能力门禁判定：必须同时宣告 sessionCapabilities.fork 与 _meta.antigravity.systemPrompt.append == true。
    assert!(projection::supports_side_threads(&json!({
        "agentCapabilities": {
            "sessionCapabilities": { "fork": {} },
            "_meta": { "antigravity": { "systemPrompt": { "append": true } } }
        }
    })));
    assert!(!projection::supports_side_threads(&json!({
        "agentCapabilities": {
            "sessionCapabilities": { "fork": {} },
            "_meta": { "antigravity": { "systemPrompt": { "append": false } } }
        }
    })));
    assert!(!projection::supports_side_threads(&json!({
        "agentCapabilities": {
            "sessionCapabilities": { "fork": {} }
        }
    })));
    assert!(!projection::supports_side_threads(&json!({
        "agentCapabilities": {
            "sessionCapabilities": { "load": {} },
            "_meta": { "antigravity": { "systemPrompt": { "append": true } } }
        }
    })));

    let (dir, ag, auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let calls_log = fake_gemini.path().join("side-acp-calls.jsonl");
    let mode_file = fake_gemini.path().join("side-acp-mode.txt");
    std::fs::write(&mode_file, "ok").unwrap();
    let fake_acp_js = fake_gemini.path().join("fake-side-acp.js");
    std::fs::write(
        &fake_acp_js,
        format!(
            r#"
const fs = require('fs');
const readline = require('readline');
const callsPath = {calls_path};
const modePath = {mode_path};
const statePath = {state_path};
function nextCounter() {{
  let n = 0;
  try {{ n = parseInt(fs.readFileSync(statePath, 'utf8'), 10) || 0; }} catch {{}}
  n += 1;
  fs.writeFileSync(statePath, String(n));
  return n;
}}
readline.createInterface({{ input: process.stdin }}).on('line', line => {{
  let q;
  try {{ q = JSON.parse(line); }} catch {{ return; }}
  if (q.id === undefined) return;
  fs.appendFileSync(callsPath, JSON.stringify({{ method: q.method, params: q.params }}) + '\n');
  const mode = fs.readFileSync(modePath, 'utf8').trim();
  if (q.method === 'initialize') {{
    const caps = mode === 'no-append'
      ? {{ sessionCapabilities: {{ resume: {{}}, close: {{}}, load: {{}}, list: {{}}, fork: {{}} }} }}
      : {{
          sessionCapabilities: {{ resume: {{}}, close: {{}}, load: {{}}, list: {{}}, fork: {{}} }},
          _meta: {{ antigravity: {{ systemPrompt: {{ append: true }} }} }}
        }};
    console.log(JSON.stringify({{
      jsonrpc: '2.0', id: q.id,
      result: {{
        protocolVersion: 1,
        agentCapabilities: caps,
        agentInfo: {{ name: 'Antigravity ACP Server', version: '1.5.25' }}
      }}
    }}));
    return;
  }}
  if (q.method === 'authenticate') {{
    console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{}} }}));
    return;
  }}
  if (q.method === 'session/fork') {{
    const n = nextCounter();
    const sid = '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
    console.log(JSON.stringify({{
      jsonrpc: '2.0', id: q.id,
      result: {{
        sessionId: sid,
        models: {{ currentModelId: 'gemini-4-neon-high', availableModels: [] }},
        modes: {{ currentModeId: 'default', availableModes: [{{ id: 'default' }}, {{ id: 'accept-edits' }}, {{ id: 'auto' }}] }},
        configOptions: [
          {{ id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }}, {{ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }}] }},
          {{ id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{{ value: 'low', name: 'Low' }}, {{ value: 'high', name: 'High' }}] }}
        ]
      }}
    }}));
    return;
  }}
  if (q.method === 'session/resume' || q.method === 'session/load') {{
    console.log(JSON.stringify({{
      jsonrpc: '2.0', id: q.id,
      result: {{
        sessionId: q.params.sessionId,
        models: {{ currentModelId: 'gemini-4-neon-high', availableModels: [] }},
        modes: {{ currentModeId: 'default', availableModes: [{{ id: 'default' }}, {{ id: 'accept-edits' }}, {{ id: 'auto' }}] }}
      }}
    }}));
    return;
  }}
  if (q.method === 'session/prompt') {{
    console.log(JSON.stringify({{
      jsonrpc: '2.0', method: 'session/update',
      params: {{ sessionId: q.params.sessionId, update: {{ sessionUpdate: 'agent_message_chunk', content: {{ type: 'text', text: '侧边回复确认' }} }} }}
    }}));
    console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{ stopReason: 'end_turn' }} }}));
    return;
  }}
  console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{}} }}));
}});
"#,
            calls_path = serde_json::to_string(&calls_log.to_string_lossy().into_owned()).unwrap(),
            mode_path = serde_json::to_string(&mode_file.to_string_lossy().into_owned()).unwrap(),
            state_path = serde_json::to_string(&fake_gemini.path().join("side-counter.txt").to_string_lossy().into_owned()).unwrap(),
        ),
    )
    .unwrap();
    #[cfg(windows)]
    let fake_exe = {
        let cmd = fake_gemini.path().join("fake-side-agy.cmd");
        std::fs::write(&cmd, format!("@echo off\r\nnode \"{}\"\r\n", fake_acp_js.display())).unwrap();
        cmd
    };
    #[cfg(not(windows))]
    let fake_exe = {
        use std::os::unix::fs::PermissionsExt;
        let sh = fake_gemini.path().join("fake-side-agy.sh");
        std::fs::write(&sh, format!("#!/bin/sh\nexec node \"{}\"\n", fake_acp_js.display())).unwrap();
        let mut perms = std::fs::metadata(&sh).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&sh, perms).unwrap();
        sh
    };

    // 构造带 2 轮历史且正在执行中的父会话（验证允许父会话执行中并发创建侧边）。
    let parent_inst_id = {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.native_id = "00000000-0000-4000-8000-000000000099".into();
        c.config.executable = fake_exe.to_string_lossy().into_owned();
        c.model = "gemini-4-carbon".into();
        c.effort = "low".into();
        c.permission_mode = Some("accept-edits".into());
        c.supports_native_fork = Some(true);
        c.supports_native_side = Some(true);
        c.active_turn_id = Some("parent-live-turn".into());
        c.turns = vec![
            json!({
                "id": "p-turn-1",
                "status": "completed",
                "turnStartedAtMs": 1_700_000_001_000u64,
                "items": [
                    { "id": "pu1", "type": "userMessage", "sentAtMs": 1_700_000_001_000u64, "content": [{ "type": "text", "text": "父消息 1" }] },
                    { "id": "pa1", "type": "agentMessage", "status": "completed", "text": "父回复 1" }
                ]
            }),
            json!({
                "id": "p-turn-2",
                "status": "inProgress",
                "turnStartedAtMs": 1_700_000_002_000u64,
                "items": [
                    { "id": "pu2", "type": "userMessage", "sentAtMs": 1_700_000_002_000u64, "content": [{ "type": "text", "text": "父消息 2" }] }
                ]
            }),
        ]
        .into();
        let inst = c.config.instance_id();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        inst
    };

    // 2) 仅支持 fork 但缺少 systemPrompt.append 时必须 fail-closed 拒绝创建，绝不降级成普通 fork。
    std::fs::write(&mode_file, "no-append").unwrap();
    let no_append_err = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap_err();
    assert_eq!(no_append_err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));

    // 3) 恢复双能力支持，在父会话执行中并发创建临时侧边（默认 persistentSideThreads=false）。
    std::fs::write(&mode_file, "ok").unwrap();
    let created = ag
        .command(
            "createSideThread",
            &json!({ "threadId": tid, "model": "gemini-4-carbon", "reasoningEffort": "low" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(created["ok"], true);
    let temp_side_id = created["threadId"].as_str().unwrap().to_owned();
    assert_eq!(created["parentThreadId"], tid);
    assert_eq!(created["thread"]["viewKind"], "side");
    assert_eq!(created["thread"]["serviceSide"], true);
    assert_eq!(created["thread"]["ephemeral"], true);
    assert_eq!(created["thread"]["sideHistoryVersion"], 1);
    assert_eq!(created["thread"]["title"], "侧边聊天");
    assert_eq!(created["thread"]["permissionMode"], "accept-edits");
    assert_eq!(created["thread"]["capabilities"]["sessionPermissions"], false);
    assert_eq!(created["thread"]["capabilities"]["forkThread"], false);
    assert_eq!(created["thread"]["capabilities"]["messageEdit"], false);
    assert_eq!(created["thread"]["capabilities"]["sideThreads"], false);
    assert_eq!(created["thread"]["capabilities"]["goalComposer"], false);

    // 验证 session/fork 携带了 _meta.antigravity.systemPrompt.append（含持久隔离规则、真实父原生 ID 与压缩恢复分支，无旧版轮次锚点/wait for one）。
    let calls: Vec<Value> = std::fs::read_to_string(&calls_log)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let fork_call = calls.iter().rfind(|c| c["method"] == "session/fork").expect("应调用 session/fork");
    let append_prompt = fork_call["params"]["_meta"]["antigravity"]["systemPrompt"]["append"]
        .as_str()
        .expect("session/fork 必须携带 _meta.antigravity.systemPrompt.append");
    assert!(append_prompt.contains("You are in a side conversation"));
    assert!(append_prompt.contains("read-only reference context"));
    assert!(append_prompt.contains("Do not continue, execute, or complete"));
    assert!(append_prompt.contains("unless the user explicitly requests that mutation in this side conversation"));
    assert!(append_prompt.contains("Parent session ID: 00000000-0000-4000-8000-000000000099."));
    assert!(append_prompt.contains("00000000-0000-4000-8000-000000000099/"));
    assert!(append_prompt.contains("<side_conversation_boundary>"));
    assert!(append_prompt.contains("# Resuming from a compaction"));
    assert!(!append_prompt.contains("wait for one"));
    assert!(!append_prompt.contains("first 2 user turns"));

    // 4) 侧边正文隔离：创建后 history 为空；防御性过滤剥离早于分叉点的父步骤、保留侧边新步骤。
    let side_hist = ag
        .history_authorized(&json!({ "threadId": temp_side_id }), Some(&auth))
        .await
        .unwrap();
    assert_eq!(side_hist["data"].as_array().unwrap().len(), 0);
    assert_eq!(side_hist["ephemeral"], true);
    assert_eq!(side_hist["sideHistoryVersion"], 1);
    {
        let mut conv = ag.conversation(&temp_side_id).await.unwrap();
        let mixed = vec![
            json!({
                "id": "agy-local-turn-0",
                "status": "completed",
                "turnStartedAtMs": 1_700_000_001_000u64,
                "items": [{ "id": "old", "type": "userMessage", "sentAtMs": 1_700_000_001_000u64, "content": [{ "type": "text", "text": "旧父消息" }] }]
            }),
            json!({
                "id": "agy-local-turn-1",
                "status": "completed",
                "turnStartedAtMs": now_ms().saturating_add(1_000),
                "items": [{ "id": "new", "type": "userMessage", "sentAtMs": now_ms().saturating_add(1_000), "content": [{ "type": "text", "text": "侧边新消息" }] }]
            }),
        ];
        let outcome = conv.merge_local_turns(mixed, &[], &[]);
        assert!(outcome.tail_changed);
        assert_eq!(conv.turns.len(), 1);
        assert_eq!(conv.turns[0]["id"], "agy-local-turn-1");
    }

    // 5) 侧边写保护：禁止改权限、分支、编辑历史、置顶、嵌套侧边及临时侧边目标模式。
    for (action, extra) in [
        ("setPermissions", json!({ "permissionMode": "auto" })),
        ("forkThread", json!({})),
        ("editMessage", json!({ "prompt": "edited" })),
        ("pinThread", json!({ "pinned": true })),
        ("createSideThread", json!({})),
        ("setGoal", json!({ "objective": "test" })),
    ] {
        let mut body = extra;
        body["threadId"] = json!(temp_side_id);
        let err = ag.command(action, &body, &auth).await.unwrap_err();
        assert_eq!(
            err.downcast_ref::<ApiError>().map(|e| e.status_code()),
            Some(409),
            "侧边会话应拒绝 {action}: {err}"
        );
    }

    // 6) 发送首条侧边消息：忽略载荷中的 permissionMode 覆盖，首条非斜杠消息前注入一次性物理分界标记，
    //    并保持前端历史与自动生成的 15 字符默认名干净无边界标签。
    let before_temp_send_calls = std::fs::read_to_string(&calls_log).unwrap().lines().count();
    let sent = ag
        .command(
            "send",
            &json!({
                "threadId": temp_side_id,
                "prompt": "帮我检查这个模块的边界逻辑是否完整无遗漏",
                "permissionMode": "bypassPermissions"
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(sent["ok"], true);
    let after_send = ag.conversation(&temp_side_id).await.unwrap();
    assert_eq!(after_send.permission_mode.as_deref(), Some("accept-edits"), "侧边 send 不得覆盖继承权限");
    assert_eq!(after_send.title, "帮我检查这个模块的边界逻辑是否");
    Box::pin(assert_temp_side_first_prompt_boundary(
        &ag,
        &auth,
        &temp_side_id,
        &after_send,
        &calls_log,
        before_temp_send_calls,
    ))
    .await;
    // R2 回归：侧边 editable_last_message 恒为 None；naming_context(initial=false) 为手动重生标题提供非空消息上下文。
    assert!(
        after_send.editable_last_message().is_none(),
        "侧边会话 editable_last_message 必须恒为 None"
    );
    let side_refresh_ctx = ag.naming_context(&temp_side_id, false).await.unwrap();
    assert!(
        side_refresh_ctx["messages"].as_array().is_some_and(|arr| !arr.is_empty()),
        "侧边会话手动重新生成标题（initial=false）必须返回近期消息上下文"
    );

    // 7) 侧栏聚合隔离：侧边不进 recent/projects，进入顶层 sideThreadIds/sideThreadParents 并聚合到父行 sideThreadAttention。
    {
        let mut saved = ag.saved.lock().await;
        let side_conv = saved.conversations.get_mut(&temp_side_id).unwrap();
        side_conv.active_turn_id = None;
        side_conv.unread = true;
        ag.persist_locked(&mut saved, None).await.unwrap();
    }
    let mut sidebar = json!({
        "recent": [],
        "pinnedThreads": [],
        "projects": [],
        "sideThreadIds": [],
        "sideThreadParents": {},
        "unreadSideThreads": []
    });
    ag.merge_sidebar_instances(&mut sidebar, None).await;
    assert!(
        sidebar["recent"].as_array().unwrap().iter().all(|r| r["id"] != temp_side_id),
        "侧边会话绝不得进入主列表 recent"
    );
    assert!(sidebar["sideThreadIds"].as_array().unwrap().iter().any(|v| v == &temp_side_id));
    assert_eq!(sidebar["sideThreadParents"][&temp_side_id], tid);
    let parent_row = sidebar["recent"].as_array().unwrap().iter().find(|r| r["id"] == tid).unwrap();
    assert_eq!(parent_row["sideThreadAttention"]["unread"], true);

    // 8) sidePresence 查看租约保护临时侧边不被提前退订；租约取消且超过闲置阈值后退订并保留只读正文。
    // R1 回归：同步验证临时侧边 nativeCapabilities.goal == false、editQueued 拦 /goal、current_mode_update 不篡改权限、
    // 退订同步置 sideThreadExpired == true、退订后 rename 返回 409 但 markRead 放行、幽灵摘要回写不阻塞关闭或删父会话、
    // 重复 closeSideThread 幂等、单删持久侧边按父会话 ID 广播及 admin_rebind_native_id 拒绝侧边。
    assert_eq!(
        ag.detail_authorized(&temp_side_id, Some(&auth)).await.unwrap()["thread"]["nativeCapabilities"]["goal"],
        false,
        "临时侧边 nativeCapabilities.goal 必须恒为 false"
    );
    ag.record_available_commands(&temp_side_id, vec![json!({ "name": "goal" })], true)
        .await;
    assert_eq!(
        ag.detail_authorized(&temp_side_id, Some(&auth)).await.unwrap()["thread"]["capabilities"]["goalComposer"],
        false,
        "available_commands_update 不得将临时侧边 goalComposer 改写为 true"
    );
    // 模拟运行中原生推送 current_mode_update 试图改写权限：侧边必须保持继承权限 accept-edits。
    ag.handle_session_update(
        &temp_side_id,
        &json!({ "sessionUpdate": "current_mode_update", "currentModeId": "auto" }),
    )
    .await;
    assert_eq!(
        ag.conversation(&temp_side_id).await.unwrap().permission_mode.as_deref(),
        Some("accept-edits"),
        "current_mode_update 不得覆写侧边锁定权限"
    );
    // 模拟临时侧边执行中入队携带 permissionMode 与 editQueued 注入 /goal：前者剥离权限，后者报 409。
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(&temp_side_id).unwrap().active_turn_id =
            Some("turn-active-queue-check".into());
    }
    let queued_res = ag
        .command(
            "send",
            &json!({
                "threadId": temp_side_id,
                "prompt": "排队消息",
                "permissionMode": "bypassPermissions"
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(queued_res["queued"], true);
    let qmsg_id = queued_res["queuedMessage"]["id"].as_str().unwrap().to_owned();
    let qmsg_created_at = queued_res["queuedMessage"]["createdAt"].clone();
    let qmsg_client_id = queued_res["queuedMessage"]["clientUserMessageId"].clone();
    {
        let conv = ag.conversation(&temp_side_id).await.unwrap();
        let stored = conv.remote_queue.messages.iter().find(|m| m.id == qmsg_id).unwrap();
        assert!(
            stored.payload.get("permissionMode").is_none(),
            "侧边入队载荷必须剥离 permissionMode"
        );
    }
    let _ = ag
        .command(
            "beginQueuedEdit",
            &json!({
                "threadId": temp_side_id,
                "messageId": qmsg_id,
                "editId": "edit-goal-bypass",
                "originalText": "排队消息",
                "clientUserMessageId": qmsg_client_id,
                "createdAt": qmsg_created_at
            }),
            &auth,
        )
        .await
        .unwrap();
    let edit_goal_err = ag
        .command(
            "editQueued",
            &json!({ "threadId": temp_side_id, "editId": "edit-goal-bypass", "prompt": "/goal 绕过测试" }),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        edit_goal_err.downcast_ref::<ApiError>().map(|e| e.status_code()),
        Some(409),
        "临时侧边 editQueued 必须拦截 /goal 目标命令"
    );
    let _ = ag
        .command(
            "cancelQueuedEdit",
            &json!({ "threadId": temp_side_id, "editId": "edit-goal-bypass" }),
            &auth,
        )
        .await
        .unwrap();
    let _ = ag
        .command(
            "removeQueued",
            &json!({ "threadId": temp_side_id, "messageId": qmsg_id }),
            &auth,
        )
        .await
        .unwrap();
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(&temp_side_id).unwrap().active_turn_id = None;
    }
    // 在盘上准备临时侧边的 .db 与摘要库，验证退订清盘后置 native_cleaned=true，且幽灵摘要回写不阻塞关闭。
    let temp_side_native = ag.conversation(&temp_side_id).await.unwrap().native_id;
    let pre_cli_dir = fake_gemini.path().join("antigravity-cli");
    std::fs::create_dir_all(pre_cli_dir.join("conversations")).unwrap();
    std::fs::write(
        pre_cli_dir.join("conversations").join(format!("{temp_side_native}.db")),
        b"temp-db",
    )
    .unwrap();
    {
        let conn = rusqlite::Connection::open(pre_cli_dir.join("conversation_summaries.db")).unwrap();
        conn.execute(
            "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, not_fully_idle INTEGER, status TEXT, step_count INTEGER, nesting_depth INTEGER, app_data_dir TEXT)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO conversation_summaries (conversation_id, parent_conversation_id, not_fully_idle, status, step_count, nesting_depth, app_data_dir) VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 1, 0, 'antigravity-cli')",
            [temp_side_native.as_str()],
        )
        .unwrap();
    }
    let pres = ag
        .side_presence(
            &json!({ "threadId": temp_side_id, "viewId": "pane-1", "sequence": 1, "visible": true }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(pres["known"], true);
    assert_eq!(
        ag.reclaim_idle_ephemeral_sides(Duration::from_millis(0)).await,
        0,
        "有效查看租约内不得退订临时侧边"
    );
    let _ = ag
        .side_presence(
            &json!({ "threadId": temp_side_id, "viewId": "pane-1", "sequence": 2, "visible": false }),
            &auth,
        )
        .await
        .unwrap();
    // R2 回归：刚切离（visible=false）时 last_viewed_ms 已刷新为当前时刻，非零闲置阈值下不得瞬间误退订。
    assert_eq!(
        ag.reclaim_idle_ephemeral_sides(Duration::from_secs(60)).await,
        0,
        "刚结束查看未满闲置阈值时不得立即退订临时侧边"
    );
    assert_eq!(
        ag.reclaim_idle_ephemeral_sides(Duration::from_millis(0)).await,
        1,
        "无查看且超时后应执行临时侧边闲置退订"
    );
    let released_detail = ag.detail_authorized(&temp_side_id, Some(&auth)).await.unwrap();
    assert_eq!(released_detail["thread"]["sideIdleReleased"], true);
    assert_eq!(released_detail["thread"]["sideThreadExpired"], true, "临时侧边闲置退订必须同步置 sideThreadExpired=true");
    assert_eq!(released_detail["thread"]["readOnly"], true);
    // R2 回归：只读/退订侧边调用 naming_context 必须直接返回 409，避免白耗推理。
    let readonly_naming_err = ag.naming_context(&temp_side_id, false).await.unwrap_err();
    assert_eq!(readonly_naming_err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));
    assert!(
        ag.conversation(&temp_side_id).await.unwrap().side.unwrap().native_cleaned,
        "临时侧边闲置退订清盘后必须持久化 native_cleaned=true"
    );
    // 退订态拒绝 rename，但放行 markRead 以便消除未读蓝点。
    let rename_readonly_err = ag
        .command("rename", &json!({ "threadId": temp_side_id, "title": "不应改名" }), &auth)
        .await
        .unwrap_err();
    assert_eq!(rename_readonly_err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));
    let mark_read_ok = ag
        .command("markRead", &json!({ "threadId": temp_side_id }), &auth)
        .await
        .unwrap();
    assert_eq!(mark_read_ok["ok"], true);
    // 模拟同实例其他活跃 agy 回写幽灵摘要行（此时 .db 已不存在），随后关闭临时侧边且再次重放关闭必须幂等成功。
    {
        let conn = rusqlite::Connection::open(pre_cli_dir.join("conversation_summaries.db")).unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO conversation_summaries (conversation_id, parent_conversation_id, not_fully_idle, status, step_count, nesting_depth, app_data_dir) VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 1, 0, 'antigravity-cli')",
            [temp_side_native.as_str()],
        )
        .unwrap();
    }
    let blocked_send = ag
        .command("send", &json!({ "threadId": temp_side_id, "prompt": "再发" }), &auth)
        .await
        .unwrap_err();
    assert_eq!(blocked_send.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));

    // 9) 关闭临时侧边：隐藏条目、验证重复关闭幂等（不报 404），并防止 merge_discovered_session 将其复活进主列表。
    let closed_temp = ag
        .command(
            "closeSideThread",
            &json!({ "threadId": temp_side_id, "parentThreadId": tid }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(closed_temp["ok"], true);
    assert_eq!(closed_temp["closed"], true);
    let closed_temp_replay = ag
        .command(
            "closeSideThread",
            &json!({ "threadId": temp_side_id, "parentThreadId": tid }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(closed_temp_replay["ok"], true, "临时侧边重复关闭必须保持幂等");
    assert_eq!(closed_temp_replay["closed"], true);
    // 额外验证 admin_rebind_native_id 拒绝侧边会话。
    {
        let mut saved = ag.saved.lock().await;
        let temp_native = saved.conversations.get(&temp_side_id).unwrap().native_id.clone();
        let cfg = saved.conversations.get(&temp_side_id).unwrap().config.clone();
        let resurrected = Antigravity::merge_discovered_session(
            &mut saved,
            &cfg,
            &json!({ "projects": [] }),
            &json!({ "sessionId": temp_native, "cwd": "/tmp", "title": "不应复活" }),
        );
        assert!(!resurrected, "已关闭的临时侧边墓碑不得被后台发现复活");
    }

    // 10) 开启实例持久侧边开关后创建持久侧边；关闭标签返回 historyRetained: true；再建一个临时侧边验证重启清理。
    let pref_db = crate::storage::Database::open(dir.path()).unwrap();
    pref_db
        .write(
            crate::storage::Domain::InstancePreferences,
            &json!({ "instances": { &parent_inst_id: { "persistentSideThreads": true } } }),
        )
        .unwrap();
    let persistent_res = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    let persistent_side_id = persistent_res["threadId"].as_str().unwrap().to_owned();
    assert_eq!(persistent_res["thread"]["ephemeral"], false);
    assert_eq!(persistent_res["thread"]["attachedToThreadId"], tid);
    let close_persistent = ag
        .command(
            "closeSideThread",
            &json!({ "threadId": persistent_side_id, "parentThreadId": tid }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(close_persistent["historyRetained"], true);
    assert_eq!(close_persistent["ephemeral"], false);
    // R1 回归：admin_rebind_native_id 拒绝侧边会话；session_deletion::agy 清理仅有幽灵摘要行无 .db 的会话。
    let rebind_side_err = ag
        .admin_rebind_native_id(
            &persistent_side_id,
            "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            Some("regression"),
        )
        .await
        .unwrap_err();
    assert_eq!(
        rebind_side_err.downcast_ref::<ApiError>().map(|e| e.status_code()),
        Some(409),
        "admin_rebind_native_id 必须拒绝侧边会话"
    );
    // R2 回归：仅残存 .db-wal 而无 .db 时，幽灵摘要分支必须 Fail-Closed 拒绝；清除 .db-wal 后方可按幽灵摘要删除。
    let wal_path = pre_cli_dir.join("conversations").join(format!("{temp_side_native}.db-wal"));
    std::fs::write(&wal_path, b"wal-residue").unwrap();
    assert!(
        crate::session_deletion::checked(crate::session_deletion::agy::call(
            fake_gemini.path(),
            json!({
                "backend": "antigravity",
                "action": "prepare",
                "nativeId": temp_side_native,
            }),
        ))
        .is_err(),
        "残存 .db-wal 时不得按纯幽灵摘要静默放行"
    );
    let _ = std::fs::remove_file(&wal_path);
    let ghost_plan = crate::session_deletion::checked(crate::session_deletion::agy::call(
        fake_gemini.path(),
        json!({
            "backend": "antigravity",
            "action": "prepare",
            "nativeId": temp_side_native,
        }),
    ))
    .expect("仅有幽灵摘要行且无 .db/.db-wal 文件时，prepare 应按孤儿摘要放行而非报无法唯一定位");
    let _ = crate::session_deletion::checked(crate::session_deletion::agy::call(
        fake_gemini.path(),
        json!({
            "backend": "antigravity",
            "action": "delete",
            "plan": ghost_plan,
            "deferTrashCleanup": true,
        }),
    ))
    .expect("幽灵摘要行应能被 delete 正常清除");

    // 再建一条临时侧边留在盘上，模拟服务重启。
    pref_db
        .write(
            crate::storage::Domain::InstancePreferences,
            &json!({ "instances": { &parent_inst_id: { "persistentSideThreads": false } } }),
        )
        .unwrap();
    let leftover_temp_id = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();

    // 释放当前实例所有热连接，从同一目录重建 Antigravity 模拟完整服务重启！
    for rt in ag.runtimes.lock().await.drain().map(|(_, rt)| rt) {
        rt.client.close().await;
    }
    let ag_restarted = Antigravity::new(dir.path()).unwrap();
    *ag_restarted.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let rel_after_restart = ag_restarted.related_threads(tid).await.unwrap();
    let side_ids_after: Vec<&str> = rel_after_restart["sideThreads"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["id"].as_str())
        .collect();
    assert!(side_ids_after.contains(&persistent_side_id.as_str()), "持久侧边重启后必须保留");
    assert!(!side_ids_after.contains(&leftover_temp_id.as_str()), "遗留临时侧边重启后必须隐藏失效");

    // 重启后向持久侧边发消息：session/resume 必须重注入持久提示词（含跨重启保留的真实父原生 ID），
    // 且首条普通消息精确注入 1 次 `<side_conversation_boundary>`，第二条追问不得重复注入。
    // 使用 Box::pin 独立异步辅助函数避免巨型端到端测试在 Windows 调试构建下超出默认线程栈上限。
    Box::pin(assert_resumed_persistent_side_boundary(
        &ag_restarted,
        &auth,
        &persistent_side_id,
        &calls_log,
    ))
    .await;

    // 11) 主会话删除联动：关联侧边执行中时拒绝删除（提示“侧边会话执行中，无法删除”）；全部空闲后一并删除主会话与持久侧边。
    {
        let mut saved = ag_restarted.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = None;
        saved.conversations.get_mut(&persistent_side_id).unwrap().active_turn_id =
            Some("side-still-running".into());
    }
    let parent_busy_side_err = ag_restarted
        .command("deleteThread", &json!({ "threadId": tid, "permanent": true }), &auth)
        .await
        .unwrap_err();
    assert_eq!(parent_busy_side_err.downcast_ref::<ApiError>().map(|e| e.status_code()), Some(409));
    assert!(
        parent_busy_side_err.to_string().contains("侧边会话执行中"),
        "侧边运行中必须拒绝删除主会话: {parent_busy_side_err}"
    );

    // 释放全部空闲运行态并构造本地摘要库使原生删除核对通过，验证主会话 + 持久侧边一并永久删除。
    {
        let mut saved = ag_restarted.saved.lock().await;
        saved.conversations.get_mut(&persistent_side_id).unwrap().active_turn_id = None;
    }
    for rt in ag_restarted.runtimes.lock().await.drain().map(|(_, rt)| rt) {
        rt.client.close().await;
    }
    let cli_dir = fake_gemini.path().join("antigravity-cli");
    let conv_dir = cli_dir.join("conversations");
    let brain_dir = cli_dir.join("brain");
    std::fs::create_dir_all(&conv_dir).unwrap();
    std::fs::create_dir_all(&brain_dir).unwrap();
    let parent_native = ag_restarted.conversation(tid).await.unwrap().native_id;
    let persistent_side_native = ag_restarted.conversation(&persistent_side_id).await.unwrap().native_id;
    for nid in [&parent_native, &persistent_side_native] {
        std::fs::write(conv_dir.join(format!("{nid}.db")), b"fake-db").unwrap();
        let bdir = brain_dir.join(nid);
        std::fs::create_dir_all(&bdir).unwrap();
        std::fs::write(bdir.join("note.txt"), b"ok").unwrap();
    }
    let db_path = cli_dir.join("conversation_summaries.db");
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    conn.execute(
        "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, not_fully_idle INTEGER, status TEXT, step_count INTEGER, nesting_depth INTEGER, app_data_dir TEXT)",
        [],
    )
    .unwrap();
    for nid in [&parent_native, &persistent_side_native] {
        conn.execute(
            "INSERT OR REPLACE INTO conversation_summaries (conversation_id, parent_conversation_id, not_fully_idle, status, step_count, nesting_depth, app_data_dir) VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 2, 0, 'antigravity-cli')",
            [nid.as_str()],
        )
        .unwrap();
    }
    drop(conn);
    let deleted_res = ag_restarted
        .command("deleteThread", &json!({ "threadId": tid, "permanent": true }), &auth)
        .await
        .unwrap();
    assert_eq!(deleted_res["ok"], true);
    assert_eq!(deleted_res["deleted"], true);
    assert!(!conv_dir.join(format!("{parent_native}.db")).exists(), "主会话原生 .db 应被永久删除");
    assert!(!conv_dir.join(format!("{persistent_side_native}.db")).exists(), "关联持久侧边原生 .db 应经 extraNativeIds 一并永久删除");
    assert!(!brain_dir.join(&persistent_side_native).exists(), "关联持久侧边 brain 目录应一并删除");
    assert!(ag_restarted.saved.read_snapshot().conversations.get(tid).unwrap().deleted);
    assert!(
        ag_restarted
            .saved
            .read_snapshot()
            .conversations
            .get(&persistent_side_id)
            .unwrap()
            .deleted,
        "删除主会话后必须同步将关联持久侧边标记为已删除"
    );
}

#[tokio::test]
async fn closed_ephemeral_side_atomically_finalizes_turns_and_blocks_steering_writes() {
    let (dir, ag, auth, rt_fixture) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let parent_id = "antigravity-audit";
    let parent_native_uuid = "00000000-1111-4222-8333-444444444444";
    let side_id = "antigravity-temp-side-running";
    let side_native = "11111111-2222-4333-8444-555555555555";
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());

    // 构造一条正在执行（turns.last.status == "inProgress" 且含运行中条目与排队消息）的临时侧边，
    // 且盘上无对应原生文件，模拟共享 ACP 宿主或占用导致 cleanup_ephemeral_side_native 暂缓删盘的场景。
    let (parent_inst_id, queued_msg) = {
        let mut saved = ag.saved.lock().await;
        // 将父会话 native_id 设为合法 UUID，确保第 4 步 deleteThread 走完整原生删除校验路径。
        if let Some(p) = saved.conversations.get_mut(parent_id) {
            p.native_id = parent_native_uuid.to_owned();
            p.active_turn_id = None;
            for turn in &mut p.turns {
                if turn["status"] == "inProgress" {
                    turn["status"] = json!("completed");
                }
            }
        }
        let parent = saved.conversations.get(parent_id).unwrap().clone();
        let inst_id = parent.config.instance_id();
        let mut side_conv = parent.clone();
        side_conv.id = side_id.to_owned();
        side_conv.native_id = side_native.to_owned();
        side_conv.title = sides::SIDE_DEFAULT_TITLE.to_owned();
        side_conv.side = Some(sides::SideConversationState {
            parent_id: parent_id.to_owned(),
            ephemeral: true,
            forked_at_ms: now_ms(),
            ..Default::default()
        });
        side_conv.active_turn_id = Some("side-turn-running".to_owned());
        side_conv.turns = vec![json!({
            "id": "side-turn-running",
            "status": "inProgress",
            "_pendingPrompts": 1,
            "_pendingUserItem": { "id": "pending-u1", "type": "userMessage" },
            "items": [
                { "id": "m1", "type": "agentMessage", "status": "inProgress", "text": "部分回复" },
                { "id": "t1", "type": "commandExecution", "status": "inProgress", "command": "sleep 10" }
            ]
        })].into();
        let queued = queue::QueuedMessage {
            id: "steer-msg-1".to_owned(),
            payload: json!({ "prompt": "迟到的引导消息" }),
            compact: false,
            direct: false,
            created_at: now_ms(),
            state: "delivering".to_owned(),
            reason: String::new(),
            manual_paused: false,
        };
        side_conv.remote_queue.messages.push(queued.clone());
        saved.conversations.insert(side_id.to_owned(), side_conv);
        ag.persist_locked(&mut saved, Some(parent_id)).await.unwrap();
        ag.persist_locked(&mut saved, Some(side_id)).await.unwrap();
        (inst_id, queued)
    };
    for rt in ag.runtimes.lock().await.drain().map(|(_, rt)| rt) {
        rt.client.close().await;
    }

    // 1) 关闭运行中的临时侧边：即使原生清理返回 false（deleted 仍为 false），状态机也必须原子收敛为非活跃终态。
    let closed = ag
        .command(
            "closeSideThread",
            &json!({ "threadId": side_id, "parentThreadId": parent_id }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(closed["ok"], true);
    assert_eq!(closed["threadId"], side_id);
    assert_eq!(closed["parentThreadId"], parent_id);

    let snap_after_close = ag
        .saved
        .read_snapshot()
        .conversations
        .get(side_id)
        .unwrap()
        .clone();
    assert!(snap_after_close.is_closed_side(), "临时侧边应立即标为 closed");
    assert!(!snap_after_close.can_accept_runtime_write(), "已关闭临时侧边必须拒绝后续运行态写入");
    assert!(!snap_after_close.active(), "已关闭临时侧边即使未删盘也绝不能继续返回 active() == true");
    assert_eq!(
        snap_after_close.turns.last().unwrap()["status"],
        "interrupted",
        "残留 inProgress 轮次必须在 closeSideThread 中原子收敛为 interrupted"
    );
    assert!(
        snap_after_close.turns.last().unwrap().get("_pendingUserItem").is_none(),
        "收尾时必须清除 _pendingUserItem 避免残留待确认项"
    );
    assert!(snap_after_close.remote_queue.messages.is_empty());

    // 2) 验证收敛后的 turns 已落盘（重新打开 storage 读取仍为 interrupted）且 active_session_count 不再被阻塞。
    let reloaded = Antigravity::new(dir.path()).unwrap();
    let persisted_side = reloaded
        .saved
        .read_snapshot()
        .conversations
        .get(side_id)
        .unwrap()
        .clone();
    assert_eq!(
        persisted_side.turns.last().unwrap()["status"],
        "interrupted",
        "closeSideThread 必须持久化已收尾的 turns"
    );
    assert_eq!(
        ag.active_session_count(&parent_inst_id).await,
        0,
        "已关闭但暂缓删盘的临时侧边不得阻塞 active_session_count / 升级检测"
    );

    // 3) 迟到的 steering 确认、失败回写与审批请求必须被 can_accept_runtime_write() 真正拦截，绝不污染状态或广播事件。
    let steer_err = ag
        .confirm_steering_message(
            side_id,
            side_native,
            "side-turn-running",
            &queued_msg,
            steering::SteeringConfirmMode::Direct {
                require_active: false,
                confirm_by: "test",
            },
        )
        .await
        .unwrap_err();
    assert!(
        steer_err.to_string().contains("已变化"),
        "已关闭临时侧边必须拒绝 confirm_steering_message 回写: {steer_err}"
    );
    // 放入一条残留队列项用于验证 steering_delivery_failed 是因 can_accept_runtime_write() 主动跳过，而非空表 no-op。
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut(side_id)
            .unwrap()
            .remote_queue
            .messages
            .push(queued_msg.clone());
    }
    ag.published_events.lock().unwrap().clear();
    ag.steering_delivery_failed(side_id, &queued_msg.id, &anyhow::anyhow!("late timeout"))
        .await;
    let after_steering = ag
        .saved
        .read_snapshot()
        .conversations
        .get(side_id)
        .unwrap()
        .clone();
    assert_eq!(
        after_steering.remote_queue.messages[0].state,
        "delivering",
        "已关闭临时侧边上的 steering_delivery_failed 必须被 can_accept_runtime_write() 拦截，不得改写队列状态"
    );
    assert!(
        after_steering.turns.last().unwrap()["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["clientId"] != queued_msg.id),
        "已关闭临时侧边不得插入迟到的引导消息条目"
    );
    // 清理测试注入的模拟消息后验证迟到入站审批请求同样不会写入 self.requests，且全过程未发出 queue/requests 广播。
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(side_id).unwrap().remote_queue.messages.clear();
    }
    ag.handle_incoming_request(
        side_id,
        &rt_fixture,
        acp::AcpIncomingRequest {
            id: json!(9001),
            method: "session/request_permission".to_owned(),
            params: json!({
                "sessionId": side_native,
                "toolCall": { "title": "late tool" },
                "options": [{ "optionId": "allow", "name": "允许", "kind": "allow_once" }]
            }),
        },
    )
    .await;
    assert!(
        ag.requests.lock().await.get(side_id).is_none_or(|m| m.is_empty()),
        "已关闭临时侧边不得再被迟到审批请求写入 self.requests"
    );
    for ev in ag.published_events.lock().unwrap().iter() {
        assert_ne!(
            ev["method"], "thread/queue/changed",
            "已关闭临时侧边不得广播 thread/queue/changed: {ev}"
        );
        assert_ne!(
            ev["method"], "remote/requestsChanged",
            "已关闭临时侧边不得广播 remote/requestsChanged: {ev}"
        );
    }

    // 4) 删除父会话不得被该已关闭但未删盘的临时侧边误拦“侧边会话执行中”。
    let parent_native = ag.conversation(parent_id).await.unwrap().native_id;
    assert_eq!(parent_native, parent_native_uuid);
    let cli_dir = fake_gemini.path().join("antigravity-cli");
    let conv_dir = cli_dir.join("conversations");
    std::fs::create_dir_all(&conv_dir).unwrap();
    std::fs::write(conv_dir.join(format!("{parent_native}.db")), b"fake-parent-db").unwrap();
    let db_path = cli_dir.join("conversation_summaries.db");
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    conn.execute(
        "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, not_fully_idle INTEGER, status TEXT, step_count INTEGER, nesting_depth INTEGER, app_data_dir TEXT)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT OR REPLACE INTO conversation_summaries (conversation_id, parent_conversation_id, not_fully_idle, status, step_count, nesting_depth, app_data_dir) VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 1, 0, 'antigravity-cli')",
        [parent_native.as_str()],
    )
    .unwrap();
    drop(conn);
    let parent_del = ag
        .command("deleteThread", &json!({ "threadId": parent_id, "permanent": true }), &auth)
        .await
        .unwrap();
    assert_eq!(parent_del["ok"], true);
    assert_eq!(parent_del["deleted"], true);
}

#[tokio::test]
async fn host_acquire_intent_and_idle_detach_gate_enforce_invariants() {
    // 1) HostAcquireIntent 类型不变量：ForkFromSession 绝不得携带 exclude_native_dirty / avoid_attached_native。
    let fork = HostAcquireIntent::ForkFromSession;
    assert!(!fork.create_new());
    assert_eq!(fork.exclude_native_dirty(), None);
    assert_eq!(fork.avoid_attached_native(), None);

    let new_sess = HostAcquireIntent::NewSession;
    assert!(new_sess.create_new());
    assert_eq!(new_sess.exclude_native_dirty(), None);
    assert_eq!(new_sess.avoid_attached_native(), None);

    let resume = HostAcquireIntent::ResumeSession {
        native_id: "nid-1",
        force_fresh: false,
    };
    assert!(!resume.create_new());
    assert_eq!(resume.exclude_native_dirty(), None);
    assert_eq!(resume.avoid_attached_native(), Some("nid-1"));

    let resume_fresh = HostAcquireIntent::ResumeSession {
        native_id: "nid-1",
        force_fresh: true,
    };
    assert!(!resume_fresh.create_new());
    assert_eq!(resume_fresh.exclude_native_dirty(), Some("nid-1"));
    assert_eq!(resume_fresh.avoid_attached_native(), Some("nid-1"));

    // 2) try_detach_idle_runtime 单一门禁：活跃 / 未落定后台命令 / 谓词不匹配均不得摘除，空闲时原子带租约摘除。
    let (_dir, ag, _auth, rt) = audit_fixture(
        r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result:{}}));"#,
        false,
        false,
    )
    .await;
    let tid = "antigravity-audit";
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = Some("turn-busy".into());
    }
    assert!(matches!(
        ag.try_detach_idle_runtime(
            tid,
            IdleDetachSpec {
                expected_runtime: Some(&rt),
                protect_unsettled_command: true,
                lease_reason: "test_busy",
            },
            |_| true,
            |_| true,
        )
        .await,
        IdleDetachOutcome::Busy
    ));
    assert!(ag.runtimes.lock().await.contains_key(tid));

    // 恢复为空闲但 runtime_predicate 返回 false 时返回 NotMatched 且不摘除。
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = None;
    }
    assert!(matches!(
        ag.try_detach_idle_runtime(
            tid,
            IdleDetachSpec {
                expected_runtime: Some(&rt),
                protect_unsettled_command: true,
                lease_reason: "test_pred_false",
            },
            |_| true,
            |_| false,
        )
        .await,
        IdleDetachOutcome::NotMatched
    ));
    assert!(ag.runtimes.lock().await.contains_key(tid));

    // 空闲且谓词通过时，原子摘除并签发关闭租约。
    let detached = ag
        .try_detach_idle_runtime(
            tid,
            IdleDetachSpec {
                expected_runtime: Some(&rt),
                protect_unsettled_command: true,
                lease_reason: "test_idle_detach",
            },
            |_| true,
            |_| true,
        )
        .await;
    match detached {
        IdleDetachOutcome::Detached {
            runtime,
            closing_lease,
            ..
        } => {
            assert!(Arc::ptr_eq(&runtime, &rt));
            assert!(!ag.runtimes.lock().await.contains_key(tid));
            drop(closing_lease);
            runtime.client.close().await;
        }
        _ => panic!("空闲会话通过门禁后必须返回 Detached"),
    }
}

#[tokio::test]
async fn send_mode_steer_falls_back_silently_on_restricted_states() {
    let (_dir, ag, auth, rt) = audit_fixture(
        r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result:{}}));"#,
        false,
        false,
    )
    .await;
    let tid = "antigravity-audit";
    let detail_before = ag.detail_authorized(tid, Some(&auth)).await.unwrap();
    assert_eq!(
        detail_before["thread"]["capabilities"]["supportsSteering"],
        json!(rt.supports_steering),
        "detail_authorized() 应透出存活运行时的 supportsSteering 能力"
    );

    // 1) 已知低版本（supports_steering == false）执行中带 sendMode: "steer" 降级入队并附 steeringFallback
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = Some("turn-busy-1".into());
    }
    let mut guard_slot = None;
    let mut lifecycle_slot = None;
    let fallback_old = ag
        .handle_active_send_if_needed(
            tid,
            &json!({"threadId": tid, "prompt": "低版本引导降级", "clientUserMessageId": "agy-fb-1", "sendMode": "steer"}),
            true,
            &mut guard_slot,
            &mut lifecycle_slot,
        )
        .await
        .unwrap()
        .expect("活跃会话应被 handle_active_send_if_needed 接管");
    assert_eq!(fallback_old["queued"], true);
    assert_eq!(fallback_old["steeringFallback"], true);
    assert!(fallback_old["steeringFallbackReason"].as_str().unwrap_or("").contains("版本"));

    // 2) 压缩进行中：降级入队并附压缩原因
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.compaction = json!({ "state": "running" });
    }
    let fallback_cmp = ag
        .handle_active_send_if_needed(
            tid,
            &json!({"threadId": tid, "prompt": "压缩期引导降级", "clientUserMessageId": "agy-fb-2", "sendMode": "steer"}),
            true,
            &mut guard_slot,
            &mut lifecycle_slot,
        )
        .await
        .unwrap()
        .expect("压缩活跃态应降级入队");
    assert_eq!(fallback_cmp["queued"], true);
    assert_eq!(fallback_cmp["steeringFallback"], true);
    assert!(fallback_cmp["steeringFallbackReason"].as_str().unwrap_or("").contains("压缩"));

    // 3) 默认 queue 方式不附 steeringFallback
    let normal_queue = ag
        .handle_active_send_if_needed(
            tid,
            &json!({"threadId": tid, "prompt": "普通排队", "clientUserMessageId": "agy-q-1", "sendMode": "queue"}),
            false,
            &mut guard_slot,
            &mut lifecycle_slot,
        )
        .await
        .unwrap()
        .expect("活跃会话普通队列应入队");
    assert_eq!(normal_queue["queued"], true);
    assert!(normal_queue.get("steeringFallback").is_none());

    // 4) P0 回归：unknown 项在原生 turns 查到匹配 clientId 后由 queue_send_state 自动核销防死锁
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        let u = conv
            .remote_queue
            .enqueue_direct(json!({"prompt": "核销测试", "clientUserMessageId": "agy-unk-1"}), now_ms())
            .unwrap();
        conv.remote_queue.mark_sending(&u.id).unwrap();
        conv.remote_queue.delivery_failed(&u.id, true, "连接断开");
        conv.turns.push(json!({
            "id": "turn-native-1",
            "status": "completed",
            "items": [{ "id": "u-native-1", "type": "userMessage", "clientId": "agy-unk-1", "text": "核销测试" }]
        }));
    }
    let state = ag
        .queue_send_state(&json!({"threadId": tid, "clientUserMessageId": "agy-unk-1"}))
        .await
        .unwrap();
    assert_eq!(state["deliveryState"], "accepted");
    let after_reconcile = ag.conversation(tid).await.unwrap();
    assert!(
        !after_reconcile.remote_queue.messages.iter().any(|m| m.id == "agy-unk-1"),
        "queue_send_state 查到原生送达证据后必须自动核销残留 unknown 项"
    );

    rt.client.close().await;
}

#[tokio::test]
async fn add_known_instances_hides_renamed_or_removed_wsl_distributions() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::new(dir.path()).unwrap();
    let old_conv: Conversation = serde_json::from_value(json!({
        "id": "antigravity-old-wsl",
        "nativeId": "old-wsl-native",
        "projectId": null,
        "cwd": "/home/junes/work",
        "linuxCwd": "/home/junes/work",
        "config": {
            "distribution": "claude-us",
            "user": "junes",
            "executable": "/home/junes/.local/bin/agy"
        },
        "title": "旧 WSL 会话",
        "model": "gemini-4-neon",
        "effort": "high",
        "permissionMode": "default",
        "createdAt": 1000,
        "updatedAt": 2000,
        "pinned": false,
        "unread": false,
        "deleted": false,
        "historyLoaded": true,
        "activeTurnId": null,
        "turns": []
    }))
    .unwrap();
    let active_conv: Conversation = serde_json::from_value(json!({
        "id": "antigravity-new-wsl",
        "nativeId": "new-wsl-native",
        "projectId": null,
        "cwd": "/home/junes/work",
        "linuxCwd": "/home/junes/work",
        "config": {
            "distribution": "wsl-cc-us",
            "user": "junes",
            "executable": "/home/junes/.local/bin/agy"
        },
        "title": "现存 WSL 会话",
        "model": "gemini-4-neon",
        "effort": "high",
        "permissionMode": "default",
        "createdAt": 1000,
        "updatedAt": 2000,
        "pinned": false,
        "unread": false,
        "deleted": false,
        "historyLoaded": true,
        "activeTurnId": null,
        "turns": []
    }))
    .unwrap();
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(old_conv.id.clone(), old_conv);
        saved.conversations.insert(active_conv.id.clone(), active_conv);
    }
    let environments = vec![
        crate::preferences::Environment {
            id: "local".into(),
            label: "本机".into(),
            distribution: String::new(),
            user: String::new(),
            home: "C:\\Users\\junes".into(),
            claude_executable: String::new(),
            executables: BTreeMap::new(),
            configured: false,
            error: None,
            codex_home: String::new(),
            claude_home: String::new(),
        },
        crate::preferences::Environment {
            id: "wsl:wsl-cc-us".into(),
            label: "WSL · wsl-cc-us".into(),
            distribution: "wsl-cc-us".into(),
            user: "junes".into(),
            home: "/home/junes".into(),
            claude_executable: String::new(),
            executables: BTreeMap::new(),
            configured: false,
            error: None,
            codex_home: String::new(),
            claude_home: String::new(),
        },
    ];
    let mut instances = crate::instances::catalog(&environments);
    ag.add_known_instances(&environments, &mut instances).await;

    assert!(
        !instances
            .iter()
            .any(|item| item.distribution.eq_ignore_ascii_case("claude-us")),
        "已改名或移除的旧 WSL 发行版不得再由 Antigravity add_known_instances 回填"
    );
    assert!(
        instances
            .iter()
            .any(|item| item.distribution.eq_ignore_ascii_case("wsl-cc-us")),
        "当前存在的 WSL 发行版仍保留"
    );
}

#[tokio::test]
async fn command_queue_actions_characterization_via_entry() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, false).await;
    let tid = "antigravity-audit";
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.remote_queue.enqueue(
            json!({"threadId": tid, "prompt": "第一条", "clientUserMessageId": "q-1"}),
            100,
        );
        conv.remote_queue.enqueue(
            json!({"threadId": tid, "prompt": "第二条", "clientUserMessageId": "q-2"}),
            200,
        );
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }

    // pauseQueued：首次暂停写盘并广播；重复暂停幂等跳过广播。
    ag.published_events.lock().unwrap().clear();
    let paused = ag
        .command("pauseQueued", &json!({"threadId": tid, "messageId": "q-1"}), &auth)
        .await
        .unwrap();
    assert_eq!(paused["messageId"], "q-1");
    assert!(
        ag.published_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["method"] == "thread/queue/changed")
    );
    ag.published_events.lock().unwrap().clear();
    let paused_again = ag
        .command("pauseQueued", &json!({"threadId": tid, "messageId": "q-1"}), &auth)
        .await
        .unwrap();
    assert_eq!(paused_again["messageId"], "q-1");
    assert!(
        ag.published_events.lock().unwrap().is_empty(),
        "重复 pauseQueued 必须幂等跳过广播"
    );

    // resumeQueued：恢复手动暂停并广播；重复恢复幂等不广播。
    ag.published_events.lock().unwrap().clear();
    let resumed = ag
        .command("resumeQueued", &json!({"threadId": tid, "messageId": "q-1"}), &auth)
        .await
        .unwrap();
    assert_eq!(resumed["messageId"], "q-1");
    assert!(
        ag.published_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["method"] == "thread/queue/changed")
    );
    ag.published_events.lock().unwrap().clear();
    let _ = ag
        .command("resumeQueued", &json!({"threadId": tid, "messageId": "q-1"}), &auth)
        .await
        .unwrap();
    assert!(
        ag.published_events.lock().unwrap().is_empty(),
        "重复 resumeQueued 必须幂等跳过广播"
    );

    // reorderQueued：缺 messageIds 返回 400；expectedMessageIds 冲突返回 409；匹配时成功重排。
    let missing_err = ag
        .command("reorderQueued", &json!({"threadId": tid}), &auth)
        .await
        .unwrap_err();
    assert_eq!(missing_err.downcast_ref::<ApiError>().unwrap().code, 400);
    let conflict_err = ag
        .command(
            "reorderQueued",
            &json!({"threadId": tid, "expectedMessageIds": ["q-2", "q-1"], "messageIds": ["q-2", "q-1"]}),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(conflict_err.downcast_ref::<ApiError>().unwrap().code, 409);
    let reordered = ag
        .command(
            "reorderQueued",
            &json!({"threadId": tid, "expectedMessageIds": ["q-1", "q-2"], "messageIds": ["q-2", "q-1"]}),
            &auth,
        )
        .await
        .unwrap();
    let ids: Vec<&str> = reordered["queuedMessages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert_eq!(ids, vec!["q-2", "q-1"]);

    // removeQueued：成功删除、重复删除报错，以及 confirmed=true 清理 unknown 项。
    let removed = ag
        .command("removeQueued", &json!({"threadId": tid, "messageId": "q-2"}), &auth)
        .await
        .unwrap();
    assert_eq!(removed["messageId"], "q-2");
    assert!(
        ag.command("removeQueued", &json!({"threadId": tid, "messageId": "q-2"}), &auth)
            .await
            .is_err()
    );
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.remote_queue.mark_sending("q-1").unwrap();
        conv.remote_queue.delivery_failed("q-1", true, "网络中断");
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let sys_resume_err = ag
        .command("resumeQueued", &json!({"threadId": tid, "messageId": "q-1"}), &auth)
        .await
        .unwrap_err();
    assert_eq!(sys_resume_err.downcast_ref::<ApiError>().unwrap().code, 409);
    let removed_unknown = ag
        .command(
            "removeQueued",
            &json!({"threadId": tid, "messageId": "q-1", "confirmed": true}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(removed_unknown["messageId"], "q-1");
    assert!(removed_unknown["queuedMessages"].as_array().unwrap().is_empty());

    rt.client.close().await;
}

#[tokio::test]
async fn command_queue_edit_actions_characterization_via_entry() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, true, false).await;
    let tid = "antigravity-audit";
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.remote_queue.enqueue(
            json!({"threadId": tid, "prompt": "原始草稿", "clientUserMessageId": "qe-1"}),
            100,
        );
        conv.remote_queue.enqueue(
            json!({"threadId": tid, "prompt": "待取消草稿", "clientUserMessageId": "qe-2"}),
            200,
        );
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }

    // beginQueuedEdit：合并 editId/editState 并附带 messageId，同 editId+messageId 幂等。
    let begin_1 = json!({
        "threadId": tid,
        "messageId": "qe-1",
        "editId": "edit-1",
        "originalText": "原始草稿",
        "clientUserMessageId": "qe-1",
        "createdAt": 100
    });
    let begun = ag.command("beginQueuedEdit", &begin_1, &auth).await.unwrap();
    assert_eq!(begun["ok"], true);
    assert_eq!(begun["editId"], "edit-1");
    assert_eq!(begun["messageId"], "qe-1");
    assert_eq!(begun["editState"], "editing");
    let begun_again = ag.command("beginQueuedEdit", &begin_1, &auth).await.unwrap();
    assert_eq!(begun_again["editId"], "edit-1");
    assert_eq!(begun_again["messageId"], "qe-1");

    // dismissQueuedEdit：confirmed != true 必须返回 409；confirmed == true 返回 editState="missing"。
    let dismiss_guard = ag
        .command("dismissQueuedEdit", &json!({"threadId": tid, "editId": "edit-1"}), &auth)
        .await
        .unwrap_err();
    assert_eq!(dismiss_guard.downcast_ref::<ApiError>().unwrap().code, 409);

    // editQueued：正常提交合并 editState="committed" 与 message 并广播队列变更。
    ag.published_events.lock().unwrap().clear();
    let committed = ag
        .command(
            "editQueued",
            &json!({"threadId": tid, "editId": "edit-1", "prompt": "修改后正文"}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(committed["ok"], true);
    assert_eq!(committed["editId"], "edit-1");
    assert_eq!(committed["editState"], "committed");
    assert_eq!(committed["message"]["text"], "修改后正文");
    assert!(
        ag.published_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["method"] == "thread/queue/changed")
    );

    // cancelQueuedEdit + dismissQueuedEdit(confirmed=true)
    let _ = ag
        .command(
            "beginQueuedEdit",
            &json!({
                "threadId": tid,
                "messageId": "qe-2",
                "editId": "edit-2",
                "originalText": "待取消草稿",
                "clientUserMessageId": "qe-2",
                "createdAt": 200
            }),
            &auth,
        )
        .await
        .unwrap();
    let canceled = ag
        .command("cancelQueuedEdit", &json!({"threadId": tid, "editId": "edit-2"}), &auth)
        .await
        .unwrap();
    assert_eq!(canceled["ok"], true);
    assert_eq!(canceled["editState"], "canceled");

    // cancelQueuedEdit 后：缺 confirmed=true 仍报 409；带 confirmed=true 清除返回 editState="missing"。
    let dismiss_unconfirmed = ag
        .command("dismissQueuedEdit", &json!({"threadId": tid, "editId": "edit-2"}), &auth)
        .await
        .unwrap_err();
    assert_eq!(dismiss_unconfirmed.downcast_ref::<ApiError>().unwrap().code, 409);
    let dismissed = ag
        .command(
            "dismissQueuedEdit",
            &json!({"threadId": tid, "editId": "edit-2", "confirmed": true}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(dismissed["ok"], true);
    assert_eq!(dismissed["editId"], "edit-2");
    assert_eq!(dismissed["editState"], "missing");

    // 仍在 editing 状态的会话，即便 confirmed=true 也必须由 dismiss_edit 拦截返回 409。
    let _ = ag
        .command(
            "beginQueuedEdit",
            &json!({
                "threadId": tid,
                "messageId": "qe-2",
                "editId": "edit-3",
                "originalText": "待取消草稿",
                "clientUserMessageId": "qe-2",
                "createdAt": 200
            }),
            &auth,
        )
        .await
        .unwrap();
    let dismiss_active = ag
        .command(
            "dismissQueuedEdit",
            &json!({"threadId": tid, "editId": "edit-3", "confirmed": true}),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(dismiss_active.downcast_ref::<ApiError>().unwrap().code, 409);

    rt.client.close().await;
}

#[tokio::test]
async fn command_metadata_guards_warm_and_unknown_characterization() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, false).await;
    let tid = "antigravity-audit";

    // pinThread 与 rename：走前置短路，落盘并广播。
    ag.published_events.lock().unwrap().clear();
    let pinned = ag
        .command("pinThread", &json!({"threadId": tid, "pinned": true}), &auth)
        .await
        .unwrap();
    assert_eq!(pinned["ok"], true);
    assert!(ag.conversation(tid).await.unwrap().pinned);
    assert!(
        ag.published_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["method"] == "remote/sidebarChanged")
    );

    ag.published_events.lock().unwrap().clear();
    let renamed = ag
        .command("rename", &json!({"threadId": tid, "title": "新标题"}), &auth)
        .await
        .unwrap();
    assert_eq!(renamed["ok"], true);
    assert_eq!(ag.conversation(tid).await.unwrap().title, "新标题");
    assert!(
        ag.published_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["method"] == "thread/name/updated")
    );

    // warmSession 与未知动作。
    let warm = ag
        .command("warmSession", &json!({"threadId": tid}), &auth)
        .await
        .unwrap();
    assert_eq!(warm, json!({"ok": true, "threadId": tid, "warm": false}));
    let unknown_err = ag
        .command("nonExistentAction", &json!({"threadId": tid}), &auth)
        .await
        .unwrap_err();
    let api = unknown_err.downcast_ref::<ApiError>().unwrap();
    assert_eq!(api.status_code(), 409);
    assert_eq!(api.message, "此操作暂不支持 Antigravity 会话");

    // storage_failed=true 时非 stop 在入口即被 503 拦截；stop 豁免入口门禁进入 cmd_stop 保留内存暂停意图。
    ag.storage_failed.store(true, Ordering::Release);
    let blocked = ag
        .command("warmSession", &json!({"threadId": tid}), &auth)
        .await
        .unwrap_err();
    let blocked_api = blocked.downcast_ref::<ApiError>().unwrap();
    assert_eq!(blocked_api.code, 503);
    assert!(blocked_api.message.contains("已暂停新操作"));
    let stop_err = ag
        .command("stop", &json!({"threadId": tid}), &auth)
        .await
        .unwrap_err();
    let stop_api = stop_err.downcast_ref::<ApiError>().unwrap();
    assert_eq!(stop_api.code, 503);
    assert!(
        stop_api.message.contains("队列暂停状态保存失败"),
        "stop 必须绕过入口门禁进入 cmd_stop 并执行内存暂停，实际: {}",
        stop_api.message
    );
    assert!(
        ag.conversation(tid).await.unwrap().remote_queue.paused,
        "即使存储故障，cmd_stop 仍须在进程内暂停队列"
    );

    rt.client.close().await;
}

#[tokio::test]
async fn command_delete_thread_guards_and_idle_compact_characterization() {
    let (_dir, ag, auth, rt) = audit_fixture(AUDIT_ACCEPT, false, false).await;
    let tid = "antigravity-audit";

    // deleteThread：缺少 permanent=true 返回 409。
    let non_perm = ag
        .command("deleteThread", &json!({"threadId": tid}), &auth)
        .await
        .unwrap_err();
    assert_eq!(non_perm.downcast_ref::<ApiError>().unwrap().code, 409);

    // compact：空闲会话直接进入 start_compaction，返回 backend/compaction 字段并广播 turn/started + item/started。
    ag.published_events.lock().unwrap().clear();
    let compacted = ag
        .command("compact", &json!({"threadId": tid}), &auth)
        .await
        .unwrap();
    assert_eq!(compacted["ok"], true);
    assert_eq!(compacted["backend"], "antigravity");
    assert!(compacted.get("compaction").is_some());
    {
        let events = ag.published_events.lock().unwrap();
        assert!(events.iter().any(|e| e["method"] == "turn/started"));
        assert!(events.iter().any(|e| e["method"] == "item/started"));
    }

    rt.client.close().await;
}

async fn assert_temp_side_first_prompt_boundary(
    ag: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
    temp_side_id: &str,
    after_send: &Conversation,
    calls_log: &std::path::Path,
    before_temp_send_calls: usize,
) {
    let temp_side_meta = after_send.side.as_ref().expect("侧边状态必须存在");
    assert_eq!(
        temp_side_meta.parent_native_id.as_deref(),
        Some("00000000-0000-4000-8000-000000000099"),
        "创建侧边时必须持久化父会话真实 native_id"
    );
    assert!(
        temp_side_meta.boundary_injected,
        "首条普通消息确认后必须置位 boundary_injected"
    );
    let temp_send_prompts: Vec<Value> = std::fs::read_to_string(calls_log)
        .unwrap()
        .lines()
        .skip(before_temp_send_calls)
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .filter(|c| c["method"] == "session/prompt")
        .collect();
    assert_eq!(temp_send_prompts.len(), 1);
    let first_prompt_text = temp_send_prompts[0]["params"]["prompt"][0]["text"]
        .as_str()
        .expect("首条 session/prompt 应含文本块");
    assert!(first_prompt_text.starts_with("<side_conversation_boundary>\n"));
    assert!(first_prompt_text.contains("00000000-0000-4000-8000-000000000099"));
    assert!(first_prompt_text.contains(
        "Only the user request below and subsequent messages in this side conversation are active instructions."
    ));
    assert!(first_prompt_text.ends_with("帮我检查这个模块的边界逻辑是否完整无遗漏"));
    let temp_hist_after_send = ag
        .history_authorized(&json!({ "threadId": temp_side_id }), Some(auth))
        .await
        .unwrap();
    assert!(
        !temp_hist_after_send.to_string().contains("<side_conversation_boundary>"),
        "前端展示的历史正文中绝不得泄漏物理分界标记"
    );
}

async fn assert_resumed_persistent_side_boundary(
    ag_restarted: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
    persistent_side_id: &str,
    calls_log: &std::path::Path,
) {
    let before_resume_calls = std::fs::read_to_string(calls_log).unwrap().lines().count();
    let resumed_send = ag_restarted
        .command("send", &json!({ "threadId": persistent_side_id, "prompt": "重启后继续提问" }), auth)
        .await
        .unwrap();
    assert_eq!(resumed_send["ok"], true);
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while ag_restarted
            .conversation(persistent_side_id)
            .await
            .unwrap()
            .active_turn_id
            .is_some()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("持久侧边首条追问应在超时内收敛为空闲");
    let second_resumed_send = ag_restarted
        .command("send", &json!({ "threadId": persistent_side_id, "prompt": "第二条普通追问" }), auth)
        .await
        .unwrap();
    assert_eq!(second_resumed_send["ok"], true);
    let resume_calls: Vec<Value> = std::fs::read_to_string(calls_log)
        .unwrap()
        .lines()
        .skip(before_resume_calls)
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let resume_call = resume_calls
        .iter()
        .find(|c| c["method"] == "session/resume")
        .expect("重启恢复持久侧边应调用 session/resume");
    let resume_append = resume_call["params"]["_meta"]["antigravity"]["systemPrompt"]["append"]
        .as_str()
        .expect("持久侧边重启 session/resume 必须重注入 _meta.antigravity.systemPrompt.append");
    assert!(resume_append.contains("You are in a side conversation"));
    assert!(resume_append.contains("read-only reference context"));
    assert!(resume_append.contains("Do not continue, execute, or complete"));
    assert!(resume_append.contains("Parent session ID: 00000000-0000-4000-8000-000000000099."));
    assert!(resume_append.contains("00000000-0000-4000-8000-000000000099/"));
    assert!(resume_append.contains("<side_conversation_boundary>"));
    assert!(resume_append.contains("# Resuming from a compaction"));
    assert!(!resume_append.contains("wait for one"));
    assert!(!resume_append.contains("first 2 user turns"));
    let persistent_prompts: Vec<&str> = resume_calls
        .iter()
        .filter(|c| c["method"] == "session/prompt")
        .filter_map(|c| c["params"]["prompt"][0]["text"].as_str())
        .collect();
    assert_eq!(persistent_prompts.len(), 2, "持久侧边两次发送应产生 2 条 session/prompt");
    assert!(
        persistent_prompts[0].starts_with("<side_conversation_boundary>\n")
            && persistent_prompts[0].contains("00000000-0000-4000-8000-000000000099")
            && persistent_prompts[0].ends_with("重启后继续提问"),
        "持久侧边重启后首条普通消息应携带一次物理分界与真实父原生 ID"
    );
    assert_eq!(
        persistent_prompts[1],
        "第二条普通追问",
        "持久侧边第二条消息绝不得重复注入物理分界"
    );
}

#[tokio::test]
async fn side_slash_first_turn_concurrent_steering_and_rewound_parent_boundary_regression() {
    let (dir, ag, auth, old_rt) = audit_fixture(AUDIT_ACCEPT, false, false).await;
    old_rt.client.close().await;
    let tid = "antigravity-audit";
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let calls_log = fake_gemini.path().join("steer-boundary-calls.jsonl");
    std::fs::write(&calls_log, "").unwrap();
    let state_path = fake_gemini.path().join("steer-boundary-counter.txt");
    let fake_acp_js = fake_gemini.path().join("fake-side-steer-agy.js");
    std::fs::write(
        &fake_acp_js,
        format!(
            r#"
const fs = require('fs');
const readline = require('readline');
const callsPath = {calls_path};
const statePath = {state_path};
const pendingBySession = new Map();
function nextCounter() {{
  let n = 0;
  try {{ n = parseInt(fs.readFileSync(statePath, 'utf8'), 10) || 0; }} catch {{}}
  n += 1;
  fs.writeFileSync(statePath, String(n));
  return n;
}}
readline.createInterface({{ input: process.stdin }}).on('line', line => {{
  let q;
  try {{ q = JSON.parse(line); }} catch {{ return; }}
  if (q.id === undefined) return;
  if (!String(q.method || '').startsWith('fixture/')) {{
    fs.appendFileSync(callsPath, JSON.stringify({{ method: q.method, params: q.params }}) + '\n');
  }}
  if (q.method === 'initialize') {{
    console.log(JSON.stringify({{
      jsonrpc: '2.0', id: q.id,
      result: {{
        protocolVersion: 1,
        agentCapabilities: {{
          sessionCapabilities: {{ resume: {{}}, close: {{}}, load: {{}}, list: {{}}, fork: {{}} }},
          _meta: {{ antigravity: {{ systemPrompt: {{ append: true }} }} }}
        }},
        agentInfo: {{ name: 'Antigravity ACP Server', version: '1.5.25' }}
      }}
    }}));
    return;
  }}
  if (q.method === 'authenticate') {{
    console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{}} }}));
    return;
  }}
  if (q.method === 'session/fork') {{
    const n = nextCounter();
    const sid = '00000000-0000-4000-8000-00000000c00' + String(n);
    console.log(JSON.stringify({{
      jsonrpc: '2.0', id: q.id,
      result: {{
        sessionId: sid,
        models: {{ currentModelId: 'gemini-4-neon-high', availableModels: [] }},
        modes: {{ currentModeId: 'default', availableModes: [{{ id: 'default' }}, {{ id: 'accept-edits' }}] }}
      }}
    }}));
    return;
  }}
  if (q.method === 'session/prompt') {{
    const sid = q.params.sessionId;
    const list = pendingBySession.get(sid) || [];
    list.push(q);
    pendingBySession.set(sid, list);
    const firstText = (q.params.prompt && q.params.prompt[0] && q.params.prompt[0].text) || '';
    // 首条斜杠命令先发一条流式更新让首轮 send 立即确认用户气泡，但保持 session/prompt 在途等待引导。
    if (firstText.trimStart().startsWith('/')) {{
      console.log(JSON.stringify({{
        jsonrpc: '2.0', method: 'session/update',
        params: {{ sessionId: sid, update: {{ sessionUpdate: 'agent_thought_chunk', content: {{ type: 'text', text: '正在执行目标' }} }} }}
      }}));
    }}
    return;
  }}
  if (q.method === 'fixture/status') {{
    const list = pendingBySession.get(q.params.sessionId) || [];
    console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{ pending: list.length }} }}));
    return;
  }}
  if (q.method === 'fixture/resolve') {{
    const list = pendingBySession.get(q.params.sessionId) || [];
    const idx = typeof q.params.index === 'number' ? q.params.index : 0;
    const [target] = list.splice(idx, 1);
    pendingBySession.set(q.params.sessionId, list);
    if (target) {{
      if (q.params.error) {{
        console.log(JSON.stringify({{ jsonrpc: '2.0', id: target.id, error: {{ code: -32603, message: q.params.error }} }}));
      }} else {{
        console.log(JSON.stringify({{ jsonrpc: '2.0', id: target.id, result: {{ stopReason: 'end_turn' }} }}));
      }}
    }}
    console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{ ok: !!target, remaining: list.length }} }}));
    return;
  }}
  console.log(JSON.stringify({{ jsonrpc: '2.0', id: q.id, result: {{}} }}));
}});
"#,
            calls_path = serde_json::to_string(&calls_log.to_string_lossy().into_owned()).unwrap(),
            state_path = serde_json::to_string(&state_path.to_string_lossy().into_owned()).unwrap(),
        ),
    )
    .unwrap();
    #[cfg(windows)]
    let fake_exe = {
        let cmd = fake_gemini.path().join("fake-side-steer-agy.cmd");
        std::fs::write(&cmd, format!("@echo off\r\nnode \"{}\"\r\n", fake_acp_js.display())).unwrap();
        cmd
    };
    #[cfg(not(windows))]
    let fake_exe = {
        use std::os::unix::fs::PermissionsExt;
        let sh = fake_gemini.path().join("fake-side-steer-agy.sh");
        std::fs::write(&sh, format!("#!/bin/sh\nexec node \"{}\"\n", fake_acp_js.display())).unwrap();
        let mut perms = std::fs::metadata(&sh).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&sh, perms).unwrap();
        sh
    };

    // 模拟父会话经过 /rewind 重建：Elves ID 仍为 `antigravity-audit`，但真实原生 ID 已变为全新 UUID。
    let rewound_parent_native = "00000000-0000-4000-8000-00000000beef";
    let parent_inst_id = {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.native_id = rewound_parent_native.into();
        c.config.executable = fake_exe.to_string_lossy().into_owned();
        c.supports_native_fork = Some(true);
        c.supports_native_side = Some(true);
        c.supports_native_goal = Some(true);
        let inst = c.config.instance_id();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        inst
    };
    // 开启持久侧边开关，允许在侧边首轮提交 `/goal` 斜杠命令。
    let pref_db = crate::storage::Database::open(dir.path()).unwrap();
    pref_db
        .write(
            crate::storage::Domain::InstancePreferences,
            &json!({ "instances": { &parent_inst_id: { "persistentSideThreads": true } } }),
        )
        .unwrap();

    async fn wait_pending(rt: &ActiveRuntime, session_id: &str, expected: usize) {
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                let res = rt
                    .client
                    .request_with_timeout(
                        "fixture/status",
                        json!({ "sessionId": session_id }),
                        Some(AUDIT_ACTION_TIMEOUT),
                    )
                    .await
                    .unwrap();
                if res["pending"].as_u64() == Some(expected as u64) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("应在超时内观察到目标在途 session/prompt 数");
    }

    // 场景 A：首轮为 `/goal 修复 A`，在第一条引导尚未收到回执前并发引导第二条，
    // 验证全过程仅第一条引导携带 `<side_conversation_boundary>`，且包含真实父原生 ID 与前置斜杠保留语义。
    let side_a = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let side_a_native = ag.conversation(&side_a).await.unwrap().native_id;
    let side_a_rt = ag.runtimes.lock().await.get(&side_a).unwrap().clone();
    assert!(side_a_rt.supports_steering, "模拟 1.5.25 ACP 必须开启 supports_steering");

    let goal_send = ag
        .command("send", &json!({ "threadId": side_a, "prompt": "/goal 修复 A" }), &auth)
        .await
        .unwrap();
    assert_eq!(goal_send["ok"], true);
    wait_pending(&side_a_rt, &side_a_native, 1).await;
    assert!(
        !ag.conversation(&side_a).await.unwrap().side.unwrap().boundary_injected,
        "首条斜杠命令必须跳过物理分界注入"
    );

    // 将两条引导消息放入队列并按并发在途顺序先后触发 steerQueued。
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(&side_a).unwrap();
        conv.remote_queue
            .enqueue(json!({ "clientUserMessageId": "s1", "prompt": "继续刚才的目标" }), now_ms());
        conv.remote_queue
            .enqueue(json!({ "clientUserMessageId": "s2", "prompt": "顺便检查边界测试" }), now_ms() + 1);
        ag.persist_locked(&mut saved, Some(&side_a)).await.unwrap();
    }
    let ag1 = ag.clone();
    let auth1 = auth.clone();
    let side_a1 = side_a.clone();
    let steer1_task = tokio::spawn(async move {
        ag1.command("steerQueued", &json!({ "threadId": side_a1, "messageId": "s1" }), &auth1)
            .await
    });
    // 等待第一条引导进入 ACP（尚未收到回执），此时 `_sideBoundarySteeringId` 已在锁内登记。
    wait_pending(&side_a_rt, &side_a_native, 2).await;
    assert_eq!(
        ag.conversation(&side_a).await.unwrap().turns[0]["_sideBoundarySteeringId"],
        "s1",
        "第一条在途分界引导必须在释放会话锁前登记 _sideBoundarySteeringId"
    );

    let ag2 = ag.clone();
    let auth2 = auth.clone();
    let side_a2 = side_a.clone();
    let steer2_task = tokio::spawn(async move {
        ag2.command("steerQueued", &json!({ "threadId": side_a2, "messageId": "s2" }), &auth2)
            .await
    });
    // 等待第二条引导也到达 ACP，两条引导同时处于在途未回执状态。
    wait_pending(&side_a_rt, &side_a_native, 3).await;

    let side_a_prompts: Vec<String> = std::fs::read_to_string(&calls_log)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .filter(|c| c["method"] == "session/prompt" && c["params"]["sessionId"] == side_a_native)
        .map(|c| c["params"]["prompt"][0]["text"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(side_a_prompts.len(), 3);
    assert!(!side_a_prompts[0].contains("<side_conversation_boundary>"), "首条斜杠命令不带分界");
    assert!(
        side_a_prompts[1].starts_with("<side_conversation_boundary>\n")
            && side_a_prompts[1].contains(rewound_parent_native)
            && !side_a_prompts[1].contains("audit/task-*")
            && side_a_prompts[1].contains("the preceding 1 side-conversation slash-command message")
            && side_a_prompts[1].contains("The preceding 1 slash-command message(s)")
            && !side_a_prompts[1].contains("Everything before this message is inherited parent-thread history")
            && side_a_prompts[1].ends_with("继续刚才的目标"),
        "首条在途引导必须写入唯一分界、保留前置斜杠任务并引用真实父原生 ID，实际: {}",
        side_a_prompts[1]
    );
    assert_eq!(
        side_a_prompts[2],
        "顺便检查边界测试",
        "第二条并发在途引导绝不得重复写入物理分界"
    );

    // 依次完成两条引导与首轮斜杠 prompt，验证回执确认后 boundary_injected=true 且占位已释放。
    for idx in [1, 1, 0] {
        side_a_rt
            .client
            .request_with_timeout(
                "fixture/resolve",
                json!({ "sessionId": side_a_native, "index": idx }),
                Some(AUDIT_ACTION_TIMEOUT),
            )
            .await
            .unwrap();
    }
    assert_eq!(steer1_task.await.unwrap().unwrap()["ok"], true);
    assert_eq!(steer2_task.await.unwrap().unwrap()["ok"], true);
    let side_a_after = ag.conversation(&side_a).await.unwrap();
    assert!(side_a_after.side.as_ref().unwrap().boundary_injected);
    assert!(side_a_after.turns[0].get("_sideBoundarySteeringId").is_none());

    // 场景 B：首条在途分界引导收到明确失败（非 outcome_unknown）后必须释放占位，
    // 使得后续重试引导能够正常且唯一补发 `<side_conversation_boundary>`。
    let side_b = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let side_b_native = ag.conversation(&side_b).await.unwrap().native_id;
    let side_b_rt = ag.runtimes.lock().await.get(&side_b).unwrap().clone();
    ag.command("send", &json!({ "threadId": side_b, "prompt": "/goal 修复 B" }), &auth)
        .await
        .unwrap();
    wait_pending(&side_b_rt, &side_b_native, 1).await;
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(&side_b).unwrap();
        conv.remote_queue
            .enqueue(json!({ "clientUserMessageId": "f1", "prompt": "会被拒绝的首引导" }), now_ms());
        conv.remote_queue
            .enqueue(json!({ "clientUserMessageId": "f2", "prompt": "补发分界的引导" }), now_ms() + 1);
        ag.persist_locked(&mut saved, Some(&side_b)).await.unwrap();
    }
    let ag_f1 = ag.clone();
    let auth_f1 = auth.clone();
    let side_b1 = side_b.clone();
    let fail_task = tokio::spawn(async move {
        ag_f1
            .command("steerQueued", &json!({ "threadId": side_b1, "messageId": "f1" }), &auth_f1)
            .await
    });
    wait_pending(&side_b_rt, &side_b_native, 2).await;
    side_b_rt
        .client
        .request_with_timeout(
            "fixture/resolve",
            json!({ "sessionId": side_b_native, "index": 1, "error": "explicit steer rejected" }),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
    assert!(fail_task.await.unwrap().is_err(), "被拒绝的引导应返回错误");
    let side_b_mid = ag.conversation(&side_b).await.unwrap();
    assert!(
        !side_b_mid.side.as_ref().unwrap().boundary_injected,
        "明确失败后 boundary_injected 必须保持 false"
    );
    assert!(
        side_b_mid.turns[0].get("_sideBoundarySteeringId").is_none(),
        "明确失败后必须释放 _sideBoundarySteeringId 占位"
    );

    let ag_f2 = ag.clone();
    let auth_f2 = auth.clone();
    let side_b2 = side_b.clone();
    let retry_task = tokio::spawn(async move {
        ag_f2
            .command("steerQueued", &json!({ "threadId": side_b2, "messageId": "f2" }), &auth_f2)
            .await
    });
    wait_pending(&side_b_rt, &side_b_native, 2).await;
    for idx in [1, 0] {
        side_b_rt
            .client
            .request_with_timeout(
                "fixture/resolve",
                json!({ "sessionId": side_b_native, "index": idx }),
                Some(AUDIT_ACTION_TIMEOUT),
            )
            .await
            .unwrap();
    }
    assert_eq!(retry_task.await.unwrap().unwrap()["ok"], true);
    let side_b_prompts: Vec<String> = std::fs::read_to_string(&calls_log)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .filter(|c| c["method"] == "session/prompt" && c["params"]["sessionId"] == side_b_native)
        .map(|c| c["params"]["prompt"][0]["text"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(side_b_prompts.len(), 3);
    assert!(
        side_b_prompts[2].starts_with("<side_conversation_boundary>\n")
            && side_b_prompts[2].contains(rewound_parent_native)
            && side_b_prompts[2].contains("the preceding 1 side-conversation slash-command message")
            && side_b_prompts[2].contains("The preceding 1 slash-command message(s)")
            && side_b_prompts[2].ends_with("补发分界的引导"),
        "首条分界引导明确失败后，后续引导必须成功补发物理分界，实际: {}",
        side_b_prompts[2]
    );
    assert!(ag.conversation(&side_b).await.unwrap().side.unwrap().boundary_injected);

    for rt in ag.runtimes.lock().await.drain().map(|(_, rt)| rt) {
        rt.client.close().await;
    }
}
