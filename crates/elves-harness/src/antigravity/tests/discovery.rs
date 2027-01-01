//! Antigravity 会话发现、身份重绑、配置/投影基础与实例管理测试。

use super::super::*;
use super::helpers::*;

fn assert_permission_settings_event(
    ag: &Antigravity,
    thread_id: &str,
    instance_id: &str,
    expected_mode: &str,
    expected_revision: u64,
) {
    let events = ag.published_events.lock().unwrap();
    let params = &events
        .iter()
        .find(|ev| {
            ev["method"] == "thread/settings/updated" && ev["params"]["threadId"] == thread_id
        })
        .expect("setPermissions 必须广播 thread/settings/updated 事件")["params"];
    assert_eq!(params["instanceId"], instance_id);
    assert_eq!(params["permissionMode"], expected_mode);
    assert_eq!(params["permissionRevision"], expected_revision);
    assert_eq!(params["appliesTo"], "immediate");
    assert_eq!(params["permissionPending"], false);
    assert_eq!(params["nativeSettings"]["permissionMode"], expected_mode);
}

fn assert_sidebar_rate_limit_error_row(row: &Value) {
    assert_eq!(
        (
            row["lastTurnOutcome"]["status"].as_str(),
            row["lastTurnOutcome"]["kind"].as_str(),
            row["priority"]["attentionState"].as_str(),
            row["priority"]["error"].as_bool(),
        ),
        (Some("failed"), Some("rateLimit"), Some("error"), Some(true))
    );
}

fn build_local_and_wsl_environments(distro: &str) -> Vec<crate::preferences::Environment> {
    vec![
        test_environment("local", "本机", "", "", "C:\\Users\\junes"),
        test_environment(
            &format!("wsl:{distro}"),
            &format!("WSL · {distro}"),
            distro,
            "junes",
            "/home/junes",
        ),
    ]
}

fn open_conversation_summaries_db(db_path: &std::path::Path) -> rusqlite::Connection {
    let conn = rusqlite::Connection::open(db_path).unwrap();
    let ddl = [
        "conversation_id TEXT PRIMARY KEY",
        "title TEXT NOT NULL DEFAULT ''",
        "preview TEXT NOT NULL DEFAULT ''",
        "step_count INTEGER NOT NULL DEFAULT 0",
        "last_modified_time DATETIME NOT NULL",
        "workspace_uris TEXT NOT NULL DEFAULT ''",
        "parent_conversation_id TEXT NOT NULL DEFAULT ''",
        "nesting_depth INTEGER NOT NULL DEFAULT 0",
        "killed NUMERIC NOT NULL DEFAULT 0",
        "app_data_dir TEXT NOT NULL DEFAULT ''",
        "raw_summary BLOB",
    ]
    .join(", ");
    conn.execute_batch(&format!("CREATE TABLE conversation_summaries ({ddl});"))
        .unwrap();
    conn
}

#[test]
fn agy_discovery_reuses_edited_identity_without_reimporting_or_resetting_state() {
    let config = EnvConfig::default();
    let mut saved = edited_discovery_store(&config);
    let turns = saved.conversations["antigravity-before-edit"].turns.clone();
    let entry = discovery_entry("after-edit", "2026-11-30T02:00:00Z");
    assert!(Antigravity::merge_discovered_session(
        &mut saved,
        &config,
        &entry,
        &json!({})
    ));
    assert_eq!(
        saved.conversations.len(),
        1,
        "原生 ID 更换后仍只有原 Elves 会话"
    );
    let c = &saved.conversations["antigravity-before-edit"];
    assert_eq!(c.native_id, "after-edit");
    assert_eq!(c.title, "保留用户标题");
    assert!(c.pinned);
    assert_eq!(c.permission_mode.as_deref(), Some("bypassPermissions"));
    assert_eq!(c.active_turn_id.as_deref(), Some("managed-turn"));
    assert_eq!(c.turns, turns);
    assert!(!Antigravity::merge_discovered_session(
        &mut saved,
        &config,
        &entry,
        &json!({})
    ));
    let mut restored: SavedStore =
        serde_json::from_value(serde_json::to_value(&saved).unwrap()).unwrap();
    assert!(!Antigravity::merge_discovered_session(
        &mut restored,
        &config,
        &entry,
        &json!({})
    ));
    assert_eq!(
        restored.conversations.len(),
        1,
        "重读持久化身份后仍不能重复导入"
    );
}

#[test]
fn agy_discovery_old_native_entry_cannot_update_rebound_record() {
    let config = EnvConfig::default();
    let mut saved = edited_discovery_store(&config);
    let before = serde_json::to_value(&saved).unwrap();
    assert!(!Antigravity::merge_discovered_session(
        &mut saved,
        &config,
        &discovery_entry("before-edit", "2026-11-30T03:00:00Z"),
        &json!({})
    ));
    assert_eq!(serde_json::to_value(&saved).unwrap(), before);
}

#[test]
fn agy_discovery_native_identity_is_scoped_to_instance_not_executable() {
    let config = EnvConfig::default();
    let mut saved = edited_discovery_store(&config);
    let entry = discovery_entry("after-edit", "2026-11-30T02:00:00Z");
    let moved_cli = EnvConfig {
        executable: "another-agy-executable".into(),
        ..config.clone()
    };
    assert!(Antigravity::merge_discovered_session(
        &mut saved,
        &moved_cli,
        &entry,
        &json!({})
    ));
    assert_eq!(
        saved.conversations.len(),
        1,
        "同一实例升级 CLI 不改变会话身份"
    );
    let wsl = EnvConfig {
        distribution: "isolated-wsl".into(),
        user: "tester".into(),
        executable: "/bin/agy".into(),
    };
    assert!(Antigravity::merge_discovered_session(
        &mut saved,
        &wsl,
        &entry,
        &json!({})
    ));
    assert_eq!(
        saved.conversations.len(),
        2,
        "其他实例的同名原生 ID 不得合并进本机"
    );
    assert_eq!(
        saved.conversations["antigravity-before-edit"].config,
        config
    );
    assert_eq!(saved.conversations["antigravity-after-edit"].config, wsl);
    let before = serde_json::to_value(&saved).unwrap();
    assert!(!Antigravity::merge_discovered_session(
        &mut saved,
        &wsl,
        &discovery_entry("before-edit", "2026-11-30T03:00:00Z"),
        &json!({})
    ));
    assert_eq!(
        serde_json::to_value(&saved).unwrap(),
        before,
        "内部 ID 冲突时不能更新其他实例"
    );
}

#[test]
fn agy_discovery_does_not_revive_removed_alias_or_override_live_binding() {
    let config = EnvConfig::default();
    let mut saved = edited_discovery_store(&config);
    let entry = discovery_entry("after-edit", "2026-11-30T02:00:00Z");
    saved
        .conversations
        .get_mut("antigravity-before-edit")
        .unwrap()
        .deleted = true;
    let before = serde_json::to_value(&saved).unwrap();
    assert!(!Antigravity::merge_discovered_session(
        &mut saved,
        &config,
        &entry,
        &json!({})
    ));
    assert_eq!(serde_json::to_value(&saved).unwrap(), before);
    let mut removed = saved.conversations["antigravity-before-edit"].clone();
    removed.id = "antigravity-after-edit".into();
    saved.conversations.insert(removed.id.clone(), removed);
    saved
        .conversations
        .get_mut("antigravity-before-edit")
        .unwrap()
        .deleted = false;
    assert!(Antigravity::merge_discovered_session(
        &mut saved,
        &config,
        &entry,
        &json!({})
    ));
    assert_eq!(saved.conversations.len(), 2);
    assert!(saved.conversations["antigravity-after-edit"].deleted);
    assert!(!saved.conversations["antigravity-before-edit"].deleted);
    assert_eq!(
        saved.conversations["antigravity-before-edit"].title,
        "保留用户标题"
    );
}

#[tokio::test]
async fn antigravity_admin_inspect_reload_and_rebind_native_id_safely() {
    let (_dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());

    let full_base_rows = [
        json!({"step_index":0,"type":"USER_INPUT","created_at":"2026-12-01T09:00:00Z","content":"完整第一轮"}),
        json!({"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:00:02Z","content":"完整第一回复"}),
        json!({"step_index":2,"type":"USER_INPUT","created_at":"2026-12-01T09:05:00Z","content":"完整第二轮"}),
        json!({"step_index":3,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:05:02Z","content":"完整第二回复"}),
    ];

    // 为原 nativeId ("audit") 与目标完整轨迹 ("full-native-48e9") 分别构造本地转录文件。
    write_transcript_rows(
        fake_gemini.path(),
        "audit",
        "transcript.jsonl",
        &[
            json!({"step_index":0,"type":"USER_INPUT","created_at":"2026-12-01T10:00:00Z","content":"旧分支消息"}),
            json!({"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T10:00:02Z","content":"旧回复"}),
        ],
    );
    write_transcript_rows(
        fake_gemini.path(),
        "full-native-48e9",
        "transcript.jsonl",
        &full_base_rows,
    );
    // 写入另一条会话占用 "occupied-native"，验证重绑禁止重复归属。
    {
        let mut saved = ag.saved.lock().await;
        let mut other = saved
            .conversations
            .get("antigravity-audit")
            .unwrap()
            .clone();
        other.id = "antigravity-other".into();
        other.native_id = "occupied-native".into();
        saved.conversations.insert(other.id.clone(), other);
        ag.persist_locked(&mut saved, Some("antigravity-audit"))
            .await
            .unwrap();
    }

    // 1. 只读 inspectThread 准确返回内存/磁盘对比、转录投影轮次与最近轨迹候选。
    let inspected = ag.admin_inspect_thread("antigravity-audit").await.unwrap();
    assert_eq!(inspected["memory"]["nativeId"], "audit");
    assert_eq!(inspected["disk"]["nativeId"], "audit");
    assert_eq!(inspected["memoryMatchesDisk"], true);
    assert_eq!(inspected["transcript"]["exists"], true);
    assert_eq!(inspected["transcript"]["projectedTurnsCount"], 1);
    let candidates = inspected["recentNativeCandidates"].as_array().unwrap();
    assert!(
        candidates
            .iter()
            .any(|c| c["nativeId"] == "full-native-48e9" && c["boundToThreadId"].is_null())
    );
    assert!(
        candidates
            .iter()
            .any(|c| c["nativeId"] == "audit" && c["boundToThreadId"] == "antigravity-audit")
    );

    // 2. 重绑安全门禁校验：非法格式 / 同值 / 不存在 / 已被他会话占用 / 活跃中均拒绝。
    for (label, target, expected) in [
        ("非法格式", "../bad", 400),
        ("同值", "audit", 409),
        ("不存在", "missing-id", 404),
        ("已被他会话占用", "occupied-native", 409),
    ] {
        let err = ag
            .admin_rebind_native_id(AUDIT_THREAD_ID, target, None)
            .await
            .unwrap_err();
        assert_api_status(&err, expected, &format!("重绑门禁({label})"));
    }
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut(AUDIT_THREAD_ID)
            .unwrap()
            .active_turn_id = Some("busy-turn".into());
    }
    let busy_err = ag
        .admin_rebind_native_id(AUDIT_THREAD_ID, "full-native-48e9", None)
        .await
        .unwrap_err();
    assert_api_status(&busy_err, 409, "活跃中拒绝重绑");
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(AUDIT_THREAD_ID).unwrap();
        conv.active_turn_id = None;
        // 验证待发送队列非空时拒绝重绑（409），避免原队列误投到新轨迹。
        conv.remote_queue
            .enqueue(json!({ "prompt": "queued-old" }), 10);
    }
    let queued_err = ag
        .admin_rebind_native_id(AUDIT_THREAD_ID, "full-native-48e9", None)
        .await
        .unwrap_err();
    assert_api_status(&queued_err, 409, "待发送队列非空拒绝重绑");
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
            .status_code(),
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
    let backup_json: Value =
        serde_json::from_str(&std::fs::read_to_string(&backup_path).unwrap()).unwrap();
    assert_eq!(backup_json["oldNativeId"], "audit");
    assert_eq!(backup_json["newNativeId"], "full-native-48e9");
    assert_eq!(backup_json["reason"], "恢复原完整轨迹 注入换行 测试");
    assert!(
        !ag.runtimes.lock().await.contains_key("antigravity-audit"),
        "重绑后必须释放旧空闲 ACP 连接"
    );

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
        assert!(events.iter().any(|e| e["method"] == "remote/threadReverted"
            && e["params"]["threadId"] == "antigravity-audit"));
        assert!(
            events
                .iter()
                .any(|e| e["method"] == "remote/sidebarChanged")
        );
    }

    // 4. 在线磁盘重载：转录新增第 3 轮后，不退出服务直接 reloadThreadFromDisk 即可同步到内存与磁盘。
    let mut full_three_rows = full_base_rows.to_vec();
    full_three_rows.extend([
        json!({"step_index":4,"type":"USER_INPUT","created_at":"2026-12-01T09:10:00Z","content":"新增第三轮"}),
        json!({"step_index":5,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T09:10:02Z","content":"新增第三回复"}),
    ]);
    let transcript_file = write_transcript_rows(
        fake_gemini.path(),
        "full-native-48e9",
        "transcript.jsonl",
        &full_three_rows,
    );
    let reloaded = ag
        .admin_reload_thread_from_disk(AUDIT_THREAD_ID)
        .await
        .unwrap();
    assert_eq!(reloaded["reloaded"], true);
    assert_eq!(reloaded["turnsCount"], 3);
    assert_eq!(
        ag.conversation(AUDIT_THREAD_ID).await.unwrap().turns.len(),
        3
    );

    // 5. 磁盘转录缺失时，reloadThreadFromDisk 必须 Fail-Closed 返回 404 且完整保留现有 3 轮正文！
    std::fs::remove_file(&transcript_file).unwrap();
    let missing_reload = ag
        .admin_reload_thread_from_disk(AUDIT_THREAD_ID)
        .await
        .unwrap_err();
    assert_api_status(&missing_reload, 404, "转录缺失 reloadThreadFromDisk");
    assert_eq!(
        ag.conversation("antigravity-audit")
            .await
            .unwrap()
            .turns
            .len(),
        3,
        "预读失败时不得清空已有会话正文"
    );
    rt.client.close().await;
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
    let available_models: Vec<Value> = [
        ("gemini-4-neon-high", "Gemini 4 Neon (High)"),
        ("gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)"),
        ("gemini-4-neon-low", "Gemini 4 Neon (Low)"),
        ("claude-opus-5-5-medium", "Claude Opus 5.5 (Medium)"),
        ("claude-opus-5-5-high", "Claude Opus 5.5 (High)"),
        ("gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"),
    ]
    .into_iter()
    .map(|(id, name)| json!({ "modelId": id, "name": name }))
    .collect();
    let available_modes: Vec<Value> = [
        ("default", "Default"),
        ("accept-edits", "Accept edits"),
        ("auto", "Auto"),
        ("plan", "Plan"),
    ]
    .into_iter()
    .map(|(id, name)| json!({ "id": id, "name": name }))
    .collect();
    let select_opt = |id: &str, current: &str, items: &[(&str, &str)]| {
        let options: Vec<Value> = items
            .iter()
            .map(|(value, name)| json!({ "value": value, "name": name }))
            .collect();
        json!({ "id": id, "category": id, "type": "select", "currentValue": current, "options": options })
    };
    let config_options = vec![
        select_opt(
            "model",
            "gemini-4-neon",
            &[
                ("gemini-4-neon", "Gemini 4 Neon"),
                ("claude-opus-5-5", "Claude Opus 5.5"),
                ("gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"),
            ],
        ),
        select_opt(
            "thought_level",
            "high",
            &[
                ("low", "Low"),
                ("medium", "Medium"),
                ("high", "High"),
                ("xhigh", "Extra"),
            ],
        ),
    ];
    let setup = json!({
        "sessionId": "s1",
        "models": { "availableModels": available_models, "currentModelId": "gemini-4-neon-high" },
        "modes": { "currentModeId": "default", "availableModes": available_modes },
        "configOptions": config_options,
        "_meta": { "antigravity": { "tier": { "id": "g1-pro-tier", "name": "Google AI Pro" } } }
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
    assert_eq!(
        mapped_q.elves_request["method"],
        "item/tool/requestUserInput"
    );
    let resp = projection::build_permission_response(
        &mapped_q,
        "answer",
        &json!({ "answers": { "interaction_1": "opt_dev" } }),
    );
    assert_eq!(resp["outcome"]["optionId"], "opt_dev");
}

#[test]
fn local_and_wsl_instance_ids_and_edit_replay_prompt() {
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

    let wsl = EnvConfig {
        distribution: "claude-us".into(),
        user: "junes".into(),
        executable: "/home/junes/.local/bin/agy".into(),
    };
    assert!(!wsl.is_local());
    assert!(wsl.instance_id().starts_with("antigravity:wsl:"));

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
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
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
            eprintln!(
                "Models for {} ({}): default={}",
                inst.id, count, models["defaultModel"]
            );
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
                    assert!(
                        elapsed_ms < 2500,
                        "打开已发现会话不得被 ACP 冷启动阻塞: {elapsed_ms}ms"
                    );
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
            assert!(
                !skill_rows.is_empty(),
                "已登录实例应返回可用斜杠命令或 Skills"
            );
            assert!(skill_rows.iter().all(|s| {
                s["backend"] == "antigravity"
                    && s["command"] == s["name"]
                    && s["path"]
                        == format!("antigravity-skill:{}", s["command"].as_str().unwrap_or(""))
            }));

            let quota = ag
                .subscription_usage(cfg.clone(), true, true, true)
                .await
                .unwrap();
            eprintln!(
                "Quota for {}: {}",
                inst.id,
                serde_json::to_string(&quota).unwrap()
            );
            assert_eq!(quota["ok"], true);
            assert_eq!(quota["backend"], "antigravity");
            assert_eq!(quota["usage"]["source"], "antigravity-native-usage");
            assert!(
                quota["usage"]["groups"]
                    .as_array()
                    .is_some_and(|g| !g.is_empty()),
                "官方 /usage 应返回模型额度分组"
            );
        }
    }
}

#[tokio::test]
async fn set_permissions_response_includes_instance_id_and_applies_to() {
    let (dir, auth) = crate::tests::service_dispatch_fixture().await;
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(dir.path().to_path_buf());
    let id = "antigravity-perm-test-1";
    let cfg = default_local_env_config();
    {
        let mut conv = test_conversation(id, "perm-test-1", cfg.clone());
        conv.cwd = dir.path().to_string_lossy().into_owned();
        conv.title = "Perm Test".into();
        conv.available_modes = vec![
            "default".into(),
            "accept-edits".into(),
            "auto".into(),
            "bypassPermissions".into(),
        ];
        conv.local_projection_version = 0;
        conv.edit_history_head = "agy-head-0".into();
        let mut saved = ag.saved.lock().await;
        saved.conversations.insert(id.into(), conv);
        ag.persist_locked(&mut saved, Some(id)).await.unwrap();
    }

    ag.published_events.lock().unwrap().clear();
    let res = ag
        .command(
            "setPermissions",
            &json!({ "threadId": id, "permissionMode": "auto" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(res["ok"], true);
    assert_eq!(res["threadId"], id);
    assert_eq!(res["instanceId"], "antigravity:local");
    assert_eq!(res["permissionMode"], "auto");
    assert_eq!(res["permissionRevision"], 1);
    assert_eq!(res["appliesTo"], "immediate");
    assert_eq!(res["permissionPending"], false);
    assert!(res["pendingReason"].is_null());
    assert_eq!(res["nativeSettings"]["permissionMode"], "auto");
    assert!(res["nativeSettings"]["changes"]["permissionMode"].is_null());

    assert_permission_settings_event(&ag, id, "antigravity:local", "auto", 1);

    // 校验读写往返一致性：写接口回执与后续 detail_authorized 读取结果必须完全一致。
    let detail = ag.detail_authorized(id, Some(&auth)).await.unwrap();
    assert_eq!(detail["thread"]["instanceId"], "antigravity:local");
    assert_eq!(detail["thread"]["capabilities"]["compact"], true);
    assert_eq!(detail["thread"]["permissionMode"], "auto");
    assert_eq!(detail["thread"]["permissionRevision"], 1);
    assert_eq!(detail["thread"]["nativeSettings"]["permissionMode"], "auto");
    assert_eq!(
        detail["thread"]["permissionModes"],
        json!(["default", "accept-edits", "auto", "bypassPermissions"])
    );
    assert_eq!(cfg.instance_id(), "antigravity:local");

    // 再次切换到无限制模式（空闲无活跃宿主时立即生效并递增 revision）
    let bypass_res = ag
        .command(
            "setPermissions",
            &json!({ "threadId": id, "permissionMode": "bypassPermissions" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(bypass_res["instanceId"], "antigravity:local");
    assert_eq!(bypass_res["permissionMode"], "bypassPermissions");
    assert_eq!(bypass_res["permissionRevision"], 2);
    assert_eq!(bypass_res["appliesTo"], "immediate");
    assert_eq!(bypass_res["permissionPending"], false);
    assert_eq!(
        bypass_res["nativeSettings"]["permissionMode"],
        "bypassPermissions"
    );

    // 非法权限模式必须返回 400 且不得覆盖已落盘的权限模式与 revision
    let invalid_err = ag
        .command(
            "setPermissions",
            &json!({ "threadId": id, "permissionMode": "plan" }),
            &auth,
        )
        .await
        .unwrap_err();
    assert_api_status(&invalid_err, 400, "Antigravity 必须拒绝非法权限模式 plan");

    let detail_after = ag.detail_authorized(id, Some(&auth)).await.unwrap();
    assert_eq!(
        detail_after["thread"]["permissionMode"],
        "bypassPermissions"
    );
    assert_eq!(detail_after["thread"]["permissionRevision"], 2);
    assert_eq!(
        detail_after["thread"]["nativeSettings"]["permissionMode"],
        "bypassPermissions"
    );
}

#[tokio::test]
async fn open_in_agy_resumes_with_only_the_selected_session_mode() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let id = "antigravity-perm-test-open";
    let mut config = default_local_env_config();
    config.executable = std::env::current_exe()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let _lease = ag
        .acquire_owned_session_lease(&config.instance_id(), "native-id", Some(id), "test")
        .unwrap();
    for (mode, expected) in [
        ("auto", vec!["--mode", "auto"]),
        ("bypassPermissions", vec!["--dangerously-skip-permissions"]),
        ("accept-edits", vec!["--mode", "accept-edits"]),
        ("default", vec![]),
    ] {
        let mut c = test_conversation(id, "native-id", config.clone());
        c.permission_mode = Some(mode.into());
        ag.saved.lock().await.conversations.insert(id.into(), c);
        let (session, _) = ag.open_in_session(id, true).await.unwrap().unwrap();
        assert_eq!(&session.arguments[..2], ["--resume", "native-id"]);
        assert_eq!(&session.arguments[2..], expected, "{mode}");
    }
    let mut invalid = test_conversation(id, "native-id", config);
    invalid.permission_mode = Some("plan".into());
    ag.saved
        .lock()
        .await
        .conversations
        .insert(id.into(), invalid);
    assert!(ag.open_in_session(id, false).await.unwrap().is_some());
    assert!(ag.open_in_session(id, true).await.is_err());
}

#[tokio::test]
async fn naming_context_and_rename_expected_name_support_antigravity() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let id = "antigravity-naming-1";
    {
        let mut conv = test_conversation(id, "naming-1", default_local_env_config());
        conv.cwd = r"C:\work".into();
        conv.title = "检查自动命名为什么失败".into();
        conv.local_projection_version = 0;
        conv.edit_history_head = "agy-head-1".into();
        conv.turns = vec![json!({
            "id": "t1",
            "status": "completed",
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "检查自动命名为什么失败" }] },
                { "id": "a1", "type": "agentMessage", "text": "已定位" }
            ]
        })]
        .into();
        ag.saved.lock().await.conversations.insert(id.into(), conv);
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
    assert_api_status(&stale, 409, "迟到 expectedName 应拒绝覆盖");
    // 已有自定义标题后，初始自动命名 eligible 为 false。
    let ctx_after = ag.naming_context(id, true).await.unwrap();
    assert_eq!(ctx_after["eligible"], false);
}

#[tokio::test]
async fn handle_session_update_delivers_streaming_reply_to_final_thread_id() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let id = "antigravity-final-stream-1";
    {
        let mut conv = test_conversation(id, "final-stream-1", default_local_env_config());
        conv.cwd = r"C:\work".into();
        conv.title = "Antigravity 会话".into();
        conv.local_projection_version = 0;
        conv.edit_history_head = "agy-head-1".into();
        conv.active_turn_id = Some("agy-turn-1".into());
        conv.turns = vec![json!({
            "id": "agy-turn-1",
            "status": "inProgress",
            "items": [
                { "id": "agy-turn-1-user", "type": "userMessage", "content": [{ "type": "text", "text": "hello" }] }
            ]
        })]
        .into();
        ag.saved.lock().await.conversations.insert(id.into(), conv);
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
    let c = saved
        .conversations
        .get_mut("antigravity-managed-ext")
        .unwrap();
    c.discovered = false;
    let base_updated = c.updated_at;

    // 缺少原生 updatedAt 时不得用当前时间推进已有托管会话。
    assert!(!Antigravity::merge_discovered_session(
        &mut saved,
        &config,
        &json!({"sessionId":"managed-ext","cwd":"/work/project","title":"原生标题"}),
        &json!({})
    ));
    assert_eq!(
        saved.conversations["antigravity-managed-ext"].updated_at,
        base_updated
    );

    // 正在 Elves 执行中时不被外部列表推进。
    saved
        .conversations
        .get_mut("antigravity-managed-ext")
        .unwrap()
        .active_turn_id = Some("agy-turn-live".into());
    assert!(!Antigravity::merge_discovered_session(
        &mut saved,
        &config,
        &discovery_entry("managed-ext", "2026-12-01T04:00:00Z"),
        &json!({})
    ));
    assert_eq!(
        saved.conversations["antigravity-managed-ext"].updated_at,
        base_updated
    );

    // 空闲托管会话收到明确更晚的原生 updatedAt 时推进排序时间。
    saved
        .conversations
        .get_mut("antigravity-managed-ext")
        .unwrap()
        .active_turn_id = None;
    assert!(Antigravity::merge_discovered_session(
        &mut saved,
        &config,
        &discovery_entry("managed-ext", "2026-12-01T04:00:00Z"),
        &json!({})
    ));
    assert!(saved.conversations["antigravity-managed-ext"].updated_at > base_updated);
}

#[tokio::test]
async fn agy_sidebar_projects_persistent_error_rate_limit_and_exact_waiting_flags() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let id = "antigravity-status-sync";
    let cfg = default_local_env_config();
    let inst_id = cfg.instance_id();
    {
        let mut conv = test_conversation(id, "native-status-sync", cfg);
        conv.cwd = dir.path().to_string_lossy().into_owned();
        conv.title = "状态图标测试".into();
        conv.model = "gemini-3-pro".into();
        conv.permission_revision = 1;
        conv.created_at = 1_700_000_000_000;
        conv.updated_at = 1_700_000_010_000;
        conv.turns = vec![json!({
            "id": "agy-turn-failed",
            "status": "failed",
            "turnCompletedAtMs": 1_700_000_010_000u64,
            "error": {
                "source": "antigravity",
                "nativeMessage": "RESOURCE_EXHAUSTED",
                "message": "Weekly quota exhausted"
            }
        })]
        .into();
        ag.saved
            .lock()
            .await
            .conversations
            .insert(id.to_owned(), conv);
    }

    // 1) 空闲失败轮次即使已读，侧栏也持续投影 lastTurnOutcome(rateLimit) 与 priority.attentionState = error。
    let mut sidebar = json!({"recent": [], "pinnedThreads": [], "projects": []});
    ag.merge_sidebar_instances(&mut sidebar, Some(&[inst_id.clone()]))
        .await;
    let row = &sidebar["recent"][0];
    assert_sidebar_rate_limit_error_row(row);

    // 2) apply_waiting_requests 精确区分问答与审批，未知方法不猜成审批。
    let conv = ag.conversation(id).await.unwrap();
    let mut reply_view = conv.view(true, "audit", None, None);
    assert_eq!(reply_view["status"]["activeFlags"], json!([]));
    crate::service_history::apply_waiting_requests(
        &mut reply_view,
        vec![json!({ "method": "item/tool/requestUserInput" })],
    );
    assert_eq!(reply_view["status"]["type"], "waiting");
    assert_eq!(
        reply_view["status"]["activeFlags"],
        json!(["waitingOnUserInput"])
    );
    assert_eq!(reply_view["priority"]["attentionState"], "waiting");

    let mut approval_view = conv.view(true, "audit", None, None);
    crate::service_history::apply_waiting_requests(
        &mut approval_view,
        vec![json!({ "method": "item/fileChange/requestApproval" })],
    );
    assert_eq!(
        approval_view["status"]["activeFlags"],
        json!(["waitingOnApproval"])
    );

    // 3) 新一轮运行中时立即清除旧异常标志。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(id).unwrap();
        c.active_turn_id = Some("agy-turn-next".into());
        c.turns
            .push(json!({ "id": "agy-turn-next", "status": "inProgress" }));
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
async fn discovery_reads_local_sqlite_summaries_without_spawning_acp() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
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
    {
        let conn = crate::tests::open_agy_discovery_summaries_db(&cli_dir, true);
        let rows = [
            // 正常顶层会话与回退预览标题会话
            (
                "sess-top-1",
                "顶层标题",
                "旧预览",
                12i64,
                "2026-12-02 10:00:00.1234567+00:00",
                r#"["file:///e%3A/demo/project"]"#,
                "",
                0i64,
                "antigravity-cli",
            ),
            (
                "sess-preview-2",
                "",
                "回退预览标题",
                3,
                "2026-12-02 09:30:00+00:00",
                r#"["file:///E:/demo/other%20dir"]"#,
                "",
                0,
                "",
            ),
            // 子代理必须排除。
            (
                "sess-subagent-3",
                "子代理",
                "",
                5,
                "2026-12-02 10:05:00+00:00",
                r#"["file:///E:/demo/project"]"#,
                "sess-top-1",
                1,
                "antigravity-cli",
            ),
            // 0 步且无标题/预览的空壳行必须排除。
            (
                "sess-empty-4",
                "",
                "",
                0,
                "0001-01-01 00:00:00+00:00",
                "",
                "",
                0,
                "antigravity-cli",
            ),
            // 桌面 App 专用目录行不得混入 CLI 默认目录发现结果。
            (
                "sess-desktop-5",
                "桌面会话",
                "",
                10,
                "2026-12-02 10:06:00+00:00",
                r#"["file:///E:/demo/project"]"#,
                "",
                0,
                "antigravity",
            ),
            // 磁盘已删的幽灵索引行必须排除。
            (
                "sess-missing-6",
                "已删幽灵",
                "",
                4,
                "2026-12-02 10:07:00+00:00",
                r#"["file:///E:/demo/project"]"#,
                "",
                0,
                "antigravity-cli",
            ),
        ];
        for (cid, title, preview, steps, mtime, uris, parent, depth, app_dir) in rows {
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                rusqlite::params![
                    cid, title, preview, steps, mtime, uris, parent, depth, app_dir
                ],
            )
            .unwrap();
        }
    }
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);
    // 故意指向不存在的可执行文件：若尝试启动 agy acp 必然报错，借此证明 100% 纯只读。
    let cfg = missing_agy_env_config(dir.path());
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
    assert!(
        ag.conversation("antigravity-sess-subagent-3")
            .await
            .is_err()
    );
    assert!(ag.conversation("antigravity-sess-empty-4").await.is_err());
    assert!(ag.conversation("antigravity-sess-desktop-5").await.is_err());
    assert!(ag.conversation("antigravity-sess-missing-6").await.is_err());
    {
        let events = ag.published_events.lock().unwrap();
        assert!(
            events
                .iter()
                .any(|e| e["method"] == "remote/sidebarChanged"),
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
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let gemini_root = dir.path().join("empty-gemini");
    std::fs::create_dir_all(&gemini_root).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let cfg = missing_agy_env_config(dir.path());
    let sidebar = json!({ "projects": [], "recent": [], "pinnedThreads": [] });

    // 1) 未初始化的全新环境（无 conversation_summaries.db）应静默返回空列表而非报错。
    ag.discover_in(&cfg, &sidebar).await.unwrap();
    assert!(ag.last_discovery_error("antigravity:local").await.is_none());

    // 2) 损坏的 SQLite 文件应报错并写入 60s 退避冷却，防止高频重复打开损坏文件。
    ag.discoveries.lock().await.clear();
    let cli_dir = gemini_root.join("antigravity-cli");
    std::fs::create_dir_all(cli_dir.join("conversations")).unwrap();
    std::fs::write(cli_dir.join("conversations/s1.db"), b"").unwrap();
    std::fs::write(
        cli_dir.join("conversation_summaries.db"),
        b"not-a-sqlite-file",
    )
    .unwrap();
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
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let gemini_root = dir.path().join("fake-gemini");
    let write_db = |product: &str, id: &str, title: &str| {
        let product_dir = gemini_root.join(product);
        std::fs::create_dir_all(product_dir.join("conversations")).unwrap();
        std::fs::write(
            product_dir.join("conversations").join(format!("{id}.db")),
            b"",
        )
        .unwrap();
        let conn = crate::tests::open_agy_discovery_summaries_db(&product_dir, false);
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
    let cfg = missing_agy_env_config(dir.path());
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
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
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
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let gemini_root = dir.path().join("gemini-proj");
    let cli_dir = gemini_root.join("antigravity-cli");
    let conv_dir = cli_dir.join("conversations");
    std::fs::create_dir_all(&conv_dir).unwrap();
    std::fs::write(conv_dir.join("sess-proj-1.db"), b"").unwrap();
    {
        let conn = crate::tests::open_agy_discovery_summaries_db(&cli_dir, false);
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('sess-proj-1','项目归组测试','',2,'2026-12-02 10:00:00+00:00','[\"file:///E:/demo/shared\"]','',0,'antigravity-cli')",
            [],
        )
        .unwrap();
    }
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);
    let cfg = missing_agy_env_config(dir.path());

    // 1) 启动期仅有 desktopProjectId，随后正式 sidebar 拥有规范 serverProjectId：
    //    merge_sidebar_instances 须映射到规范 id 并挂入 project.threads；下次发现同步升级持久化 project_id。
    let startup_sidebar = json!({
        "projects": [{ "id": "desktop-proj-old", "cwd": r"E:\demo\shared", "threads": [] }],
        "recent": [],
        "pinnedThreads": []
    });
    assert!(
        ag.discover_in_and_notify(&cfg, &startup_sidebar)
            .await
            .unwrap()
    );
    assert_eq!(
        ag.conversation("antigravity-sess-proj-1")
            .await
            .unwrap()
            .project_id,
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
    assert_eq!(
        full_sidebar["projects"][0]["threads"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        full_sidebar["projects"][0]["threads"][0]["projectId"],
        json!("server-proj-canonical")
    );

    // 冷却过后再次发现时，持久化 project_id 也自动升级为规范 id。
    ag.discoveries.lock().await.clear();
    assert!(
        ag.discover_in_and_notify(&cfg, &full_sidebar)
            .await
            .unwrap()
    );
    assert_eq!(
        ag.conversation("antigravity-sess-proj-1")
            .await
            .unwrap()
            .project_id,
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
    assert!(
        ag.discover_in_and_notify(&cfg, &full_sidebar)
            .await
            .is_err()
    );
    assert!(ag.published_events.lock().unwrap().is_empty());
    assert!(!ag.should_schedule_discovery("antigravity:local").await);
    assert!(ag.last_discovery_error("antigravity:local").await.is_some());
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
    assert_eq!(
        calls_ok.load(Ordering::SeqCst),
        0,
        "收到 PTY 就绪通知前不得提前启动预热"
    );
    tx_ok.send(()).unwrap();
    assert_eq!(task.await.unwrap().unwrap(), 7);
    assert_eq!(calls_ok.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn add_known_instances_hides_renamed_or_removed_wsl_distributions() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let wsl_conv = |id: &str, native_id: &str, dist: &str, title: &str| {
        let mut conv = test_conversation(
            id,
            native_id,
            EnvConfig {
                distribution: dist.into(),
                user: "junes".into(),
                executable: "/home/junes/.local/bin/agy".into(),
            },
        );
        conv.cwd = "/home/junes/work".into();
        conv.linux_cwd = "/home/junes/work".into();
        conv.title = title.into();
        conv.model = "gemini-4-neon".into();
        conv.effort = "high".into();
        conv.available_modes.clear();
        conv.local_projection_version = 0;
        conv.compaction = Value::Null;
        conv.created_at = 1000;
        conv.updated_at = 2000;
        conv
    };
    {
        let mut saved = ag.saved.lock().await;
        for conv in [
            wsl_conv(
                "antigravity-old-wsl",
                "old-wsl-native",
                "claude-us",
                "旧 WSL 会话",
            ),
            wsl_conv(
                "antigravity-new-wsl",
                "new-wsl-native",
                "wsl-cc-us",
                "现存 WSL 会话",
            ),
        ] {
            saved.conversations.insert(conv.id.clone(), conv);
        }
    }
    let environments = build_local_and_wsl_environments("wsl-cc-us");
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
async fn discovery_blocks_new_non_main_sessions_while_preserving_already_imported_entries() {
    // 用户要求（2026-12-23）：只拦截新扫描的非主会话（隐藏 run_workflow / 无头 agy -p、子智能体、/swarm worker 等），
    // 不用清理已经进入 SavedStore 的既有会话。
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let cfg = missing_agy_env_config(dir.path());
    let gemini_root = dir.path().join("gemini-main-only");
    let cli_dir = gemini_root.join("antigravity-cli");
    let conv_dir = cli_dir.join("conversations");
    std::fs::create_dir_all(&conv_dir).unwrap();
    for cid in [
        "main-parent-1",
        "legacy-imported-qa",
        "new-hidden-qa",
        "new-memory-subagent",
    ] {
        std::fs::write(conv_dir.join(format!("{cid}.db")), b"").unwrap();
    }

    // 预置两个已落盘会话，并执行 `persist_locked` 将已完结父会话轮次提交进 `TurnSlot`（`active=false`、`staged=None`）：
    // 1) 刚结束轮次的空闲父主会话 `main-parent-1`，其 `TurnSlot` 驻留轮次已记录 `_agySubagentNativeId = "new-memory-subagent"`；
    // 2) 历史升级前已误导入进来的非主会话 `legacy-imported-qa`（此次摘要库中已被标为 hide_from_conversation_list）。
    {
        let mut saved = ag.saved.lock().await;
        let mut parent =
            test_conversation("antigravity-main-parent-1", "main-parent-1", cfg.clone());
        parent.title = "种草带货AI分拍分镜工作流改造".into();
        parent.turns = vec![json!({
            "id": "turn-1",
            "status": "completed",
            "items": [{
                "id": "item-sub-1",
                "type": "collabAgentToolCall",
                "tool": "invoke_subagent",
                "_agySubagentNativeId": "new-memory-subagent"
            }]
        })]
        .into();
        parent.active_turn_id = None;

        let mut legacy = test_conversation(
            "antigravity-legacy-imported-qa",
            "legacy-imported-qa",
            cfg.clone(),
        );
        legacy.title = "You are a concise QA auditor for legacy".into();
        legacy.discovered = true;

        saved.conversations.insert(parent.id.clone(), parent);
        saved.conversations.insert(legacy.id.clone(), legacy);
        ag.persist_locked(&mut saved, None).await.unwrap();
        assert!(
            !saved.conversations["antigravity-main-parent-1"]
                .turns
                .has_inline_staged_content(),
            "persist_locked 后父会话正文应已移交 TurnSlot 而非滞留 staged"
        );
    }

    // 构造摘要库（含 raw_summary 列）：
    // - legacy-imported-qa 与 new-hidden-qa 均携带 hide_from_conversation_list=true（0x8a010462021801）；
    // - new-memory-subagent 摘要库尚未写入父 ID / raw_summary，但已被父会话内存轮次登记为子代理；
    // - new-real-main 为真实新增主会话。
    std::fs::write(conv_dir.join("new-real-main.db"), b"").unwrap();
    {
        let conn = open_conversation_summaries_db(&cli_dir.join("conversation_summaries.db"));
        let hidden_raw: &[u8] = &[0x8a, 0x01, 0x04, 0x62, 0x02, 0x18, 0x01];
        for (cid, title, raw) in [
            ("main-parent-1", "种草带货AI分拍分镜工作流改造", None),
            (
                "legacy-imported-qa",
                "You are a concise QA auditor for legacy",
                Some(hidden_raw),
            ),
            (
                "new-hidden-qa",
                "You are a concise QA auditor for new run",
                Some(hidden_raw),
            ),
            ("new-memory-subagent", "内存刚派发的子代理", None),
            ("new-real-main", "新创建的真实主会话", None),
        ] {
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1,?2,'',3,'2026-12-23 11:00:00+00:00','[\"file:///E:/demo/python\"]','',0,0,'antigravity-cli',?3)",
                rusqlite::params![cid, title, raw],
            )
            .unwrap();
        }
    }

    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);
    let sidebar = json!({ "projects": [], "recent": [], "pinnedThreads": [] });
    assert!(ag.discover_in_and_notify(&cfg, &sidebar).await.unwrap());

    // 1) 已经进入 SavedStore 的旧会话保持原样，不被自动清理或删除。
    let legacy = ag
        .conversation("antigravity-legacy-imported-qa")
        .await
        .expect("已进入 SavedStore 的既有会话不得被自动清理");
    assert_eq!(legacy.title, "You are a concise QA auditor for legacy");
    assert!(!legacy.deleted);

    // 2) 新产生的隐藏会话 / 内存已知子代理一律不得导入为主会话。
    assert!(ag.conversation("antigravity-new-hidden-qa").await.is_err());
    assert!(
        ag.conversation("antigravity-new-memory-subagent")
            .await
            .is_err()
    );

    // 3) 真实新增主会话正常导入。
    let real_main = ag
        .conversation("antigravity-new-real-main")
        .await
        .expect("真实主会话应正常导入");
    assert_eq!(real_main.title, "新创建的真实主会话");
}

#[tokio::test]
async fn opt061_skills_in_persisted_instance_commands_across_restart_and_cwd_switch() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let cfg = missing_agy_env_config(dir.path());
    let inst_id = cfg.instance_id();
    let sample_models = json!({
        "data": [
            { "id": "gemini-4-neon", "displayName": "Gemini 4 Neon" }
        ]
    });
    let persisted_cmds = vec![json!({
        "name": "review",
        "command": "review",
        "path": "antigravity-skill:review",
        "description": "Built-in review command",
        "argumentHint": "",
        "backend": "antigravity",
        "source": "antigravity"
    })];
    let initial_account = ag.quota_identity(&cfg).await;
    let initial_scope_hash = Antigravity::hash_account_scope(&initial_account.scope);
    let record = crate::model_catalog_cache::PersistedModelCatalog::from_fresh_models(
        &inst_id,
        "antigravity",
        &sample_models,
        crate::model_catalog_cache::PersistedCatalogExtras {
            tier: None,
            agent_info: json!({ "name": "antigravity", "version": "1.6.0" }),
            supports_session_fork: Some(true),
            supports_side_threads: Some(true),
        },
    )
    .unwrap()
    .with_commands(persisted_cmds.clone(), Some(true), Some(initial_scope_hash));
    crate::model_catalog_cache::save(&ag.storage, &record);
    assert!(
        crate::model_catalog_cache::load(&ag.storage, &inst_id, "antigravity").is_some(),
        "持久化命令目录应经写栅栏可读"
    );
    drop(ag);

    // 1) 模拟服务重启并切换到全新 cwd_b（含本地 .agents/skills）：0 次拉起 agy acp，毫秒级返回内置命令 + cwd_b 技能。
    let ag_restarted = Antigravity::open_for_test(dir.path()).unwrap();
    let gemini_root = dir.path().join("fake-gemini-skills");
    std::fs::create_dir_all(&gemini_root).unwrap();
    *ag_restarted.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

    let cwd_b = dir.path().join("workspace-b");
    let skill_b_dir = cwd_b.join(".agents").join("skills").join("ws-local-skill");
    std::fs::create_dir_all(&skill_b_dir).unwrap();
    std::fs::write(
        skill_b_dir.join("SKILL.md"),
        "---\nname: ws-local-skill\ndescription: Workspace B local skill\n---\nbody\n",
    )
    .unwrap();

    let started = Instant::now();
    let res_b = ag_restarted
        .skills_in(cfg.clone(), &cwd_b.to_string_lossy(), false)
        .await
        .expect("跨重启与跨工作区命中磁盘实例级命令快照不得尝试冷启假 executable");
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "命中磁盘实例级快照应毫秒级返回，实际 {:?}",
        started.elapsed()
    );
    assert_eq!(
        ag_restarted.catalog_probe_attempts(),
        0,
        "新鲜实例级快照跨目录切换必须 0 次拉起 agy acp"
    );
    assert_eq!(res_b["nativeCapabilities"]["goal"], true);
    let names_b: Vec<&str> = res_b["data"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["name"].as_str())
        .collect();
    assert!(
        names_b.contains(&"review") && names_b.contains(&"ws-local-skill"),
        "应合并返回持久化内置命令与 cwd_b 本地技能，实际: {names_b:?}"
    );
    // 复核 M-3：重启零探测恢复后，cached_goal_support 与 command_names() 同步可见，消除同屏撕裂与引用漏转义。
    assert_eq!(
        ag_restarted
            .cached_goal_support(&cfg, &cwd_b.to_string_lossy())
            .await,
        Some(true),
        "新工作区 cwd_b 的 cached_goal_support 应回退命中实例级新鲜快照，与 skills_in 一致"
    );
    let escaped_review = ag_restarted
        .command_names()
        .await
        .escape("请参考 /review 规范");
    assert_eq!(
        escaped_review.as_deref(),
        Some("请参考 `/review` 规范"),
        "重启零探测恢复后 command_names() 必须已包含磁盘恢复的动态命令 /review"
    );
    // 若某工作区存在同名自定义 goal 技能，skills_in 必须自动关闭原生 goal 入口防止重名冲突。
    let cwd_custom_goal = dir.path().join("workspace-custom-goal");
    let custom_goal_dir = cwd_custom_goal.join(".agents").join("skills").join("goal");
    std::fs::create_dir_all(&custom_goal_dir).unwrap();
    std::fs::write(
        custom_goal_dir.join("SKILL.md"),
        "---\nname: goal\ndescription: Custom goal override\n---\nbody\n",
    )
    .unwrap();
    let res_custom_goal = ag_restarted
        .skills_in(cfg.clone(), &cwd_custom_goal.to_string_lossy(), false)
        .await
        .unwrap();
    assert_eq!(
        res_custom_goal["nativeCapabilities"]["goal"], false,
        "工作区存在同名自定义 goal 技能时必须自动关闭原生 goal"
    );
    drop(ag_restarted);

    // 2) 模拟快照已超过 5 分钟 TTL 后重启并切换到全新 cwd_c：仍毫秒级返回（不阻塞等待假 executable），后台单飞刷新。
    {
        let ag_seed_expired = Antigravity::open_for_test(dir.path()).unwrap();
        let mut expired_record = record.clone();
        expired_record.collected_at_ms = now_ms().saturating_sub(10 * 60 * 1000);
        crate::model_catalog_cache::save(&ag_seed_expired.storage, &expired_record);
        assert!(
            crate::model_catalog_cache::load(&ag_seed_expired.storage, &inst_id, "antigravity")
                .is_some()
        );
    }
    let ag_expired = Antigravity::open_for_test(dir.path()).unwrap();
    *ag_expired.test_gemini_root.lock().unwrap() = Some(gemini_root);
    let cwd_c = dir.path().join("workspace-c");
    let skill_c_dir = cwd_c.join(".agents").join("skills").join("ws-c-skill");
    std::fs::create_dir_all(&skill_c_dir).unwrap();
    std::fs::write(
        skill_c_dir.join("SKILL.md"),
        "---\nname: ws-c-skill\ndescription: Workspace C local skill\n---\nbody\n",
    )
    .unwrap();
    let cwd_c_str = cwd_c.to_string_lossy().into_owned();
    let started_exp = Instant::now();
    let (res_c1, res_c2) = tokio::join!(
        ag_expired.skills_in(cfg.clone(), &cwd_c_str, false),
        ag_expired.skills_in(cfg.clone(), &cwd_c_str, false),
    );
    let res_c1 = res_c1.expect("过期快照 SWR 必须秒返，不得同步等待假 executable 报错");
    let res_c2 = res_c2.expect("并发第二次过期快照 SWR 也必须秒返");
    assert!(
        started_exp.elapsed() < Duration::from_millis(500),
        "过期快照 SWR 必须毫秒级返回，实际 {:?}",
        started_exp.elapsed()
    );
    for res in [&res_c1, &res_c2] {
        let names: Vec<&str> = res["data"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["name"].as_str())
            .collect();
        assert!(
            names.contains(&"review") && names.contains(&"ws-c-skill"),
            "过期 SWR 返回应含内置命令与 cwd_c 本地技能，实际: {names:?}"
        );
    }
    // 复核 M-5：轮询确认后台单飞 SWR 刷新确实已触发恰好 1 次（防 0 <= 1 漏报），并静置复核不再增至 2 次。
    let probe_deadline = Instant::now() + Duration::from_secs(2);
    while ag_expired.catalog_probe_attempts() < 1 && Instant::now() < probe_deadline {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert_eq!(
        ag_expired.catalog_probe_attempts(),
        1,
        "过期快照 SWR 必须真实触发恰好 1 次后台刷新，不能为 0 漏报"
    );
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        ag_expired.catalog_probe_attempts(),
        1,
        "并发过期 SWR 后台刷新必须按 inst_id 单飞去重保持严格 1 次"
    );

    // 3) model_catalog_cache::save 同版本继承命令快照；CLI 版本变更、缺版本号（Null）及超 256 KiB 降级、残缺命令帧边界核验。
    // 3a) M-2：残缺快照（空命令 + Some(false) 或 非空命令 + None）绝不被 has_usable_snapshot / with_commands 接受。
    let empty_cmds_cached = CachedCommands {
        at: Instant::now(),
        commands: Vec::new(),
        supports_native_goal: Some(false),
    };
    assert!(
        !empty_cmds_cached.has_usable_snapshot(),
        "空命令列表不得被视为可用内置命令快照"
    );
    let none_goal_cached = CachedCommands {
        at: Instant::now(),
        commands: persisted_cmds.clone(),
        supports_native_goal: None,
    };
    assert!(
        !none_goal_cached.has_usable_snapshot(),
        "未观测到 supports_native_goal 的半截帧不得被视为可用内置命令快照"
    );
    let partial_persisted = build_opt061_persisted_catalog(&inst_id, &sample_models, Some("1.6.0"))
        .with_commands(Vec::new(), Some(false), Some(initial_scope_hash));
    assert!(
        !partial_persisted.has_usable_commands()
            && partial_persisted.commands.is_empty()
            && partial_persisted.supports_native_goal.is_none(),
        "with_commands 不得落盘空命令残缺快照"
    );

    // 3b) 同非空版本号仅更新模型目录的 save 自动继承命令快照；版本号缺失（Null）或升级版本绝不继承。
    crate::model_catalog_cache::save(&ag_expired.storage, &record);
    let same_ver_models_only =
        build_opt061_persisted_catalog(&inst_id, &sample_models, Some("1.6.0"))
            .with_account_scope_hash(Some(initial_scope_hash));
    crate::model_catalog_cache::save(&ag_expired.storage, &same_ver_models_only);
    let after_same_ver =
        crate::model_catalog_cache::load(&ag_expired.storage, &inst_id, "antigravity").unwrap();
    assert_eq!(
        after_same_ver.commands.len(),
        1,
        "同 CLI 版本仅更新模型目录的 save 必须自动继承旧盘命令快照"
    );
    assert_eq!(after_same_ver.supports_native_goal, Some(true));

    let missing_ver_models_only = build_opt061_persisted_catalog(&inst_id, &sample_models, None);
    crate::model_catalog_cache::save(&ag_expired.storage, &missing_ver_models_only);
    let after_missing_ver =
        crate::model_catalog_cache::load(&ag_expired.storage, &inst_id, "antigravity").unwrap();
    assert!(
        after_missing_ver.commands.is_empty(),
        "缺失版本号（Null）时绝不得因 Null==Null 误继承旧盘命令快照"
    );

    crate::model_catalog_cache::save(&ag_expired.storage, &record);
    let next_ver_models_only =
        build_opt061_persisted_catalog(&inst_id, &sample_models, Some("1.7.0"));
    crate::model_catalog_cache::save(&ag_expired.storage, &next_ver_models_only);
    let after_next_ver =
        crate::model_catalog_cache::load(&ag_expired.storage, &inst_id, "antigravity").unwrap();
    assert!(
        after_next_ver.commands.is_empty(),
        "CLI 版本升级后仅更新模型目录的 save 不得继承旧版本命令快照"
    );
    assert_eq!(after_next_ver.supports_native_goal, None);

    // 3c) 携带超 256 KiB 命令时降级剥离命令并保留模型目录持久化。
    let huge_cmds = vec![json!({
        "name": "huge",
        "description": "X".repeat(300 * 1024),
    })];
    let oversized = build_opt061_persisted_catalog(&inst_id, &sample_models, Some("1.8.0"))
        .with_commands(huge_cmds, Some(true), Some(initial_scope_hash));
    crate::model_catalog_cache::save(&ag_expired.storage, &oversized);
    let after_oversized =
        crate::model_catalog_cache::load(&ag_expired.storage, &inst_id, "antigravity").unwrap();
    assert_eq!(after_oversized.agent_info["version"], json!("1.8.0"));
    assert!(
        after_oversized.commands.is_empty(),
        "命令超 256 KiB 应降级剥离命令但保留最新模型目录"
    );
}

fn build_opt061_persisted_catalog(
    inst_id: &str,
    models: &Value,
    ver: Option<&str>,
) -> crate::model_catalog_cache::PersistedModelCatalog {
    let agent_info = match ver {
        Some(v) => json!({ "name": "antigravity", "version": v }),
        None => json!({ "name": "antigravity" }),
    };
    crate::model_catalog_cache::PersistedModelCatalog::from_fresh_models(
        inst_id,
        "antigravity",
        models,
        crate::model_catalog_cache::PersistedCatalogExtras {
            tier: None,
            agent_info,
            supports_session_fork: Some(true),
            supports_side_threads: Some(true),
        },
    )
    .unwrap()
}

fn seed_opt061_persisted_catalog(
    svc: &Antigravity,
    inst_id: &str,
    models: &Value,
    cmds: &[Value],
    ver: &str,
    scope_hash: u64,
    expired: bool,
) {
    let mut record = build_opt061_persisted_catalog(inst_id, models, Some(ver)).with_commands(
        cmds.to_vec(),
        Some(true),
        Some(scope_hash),
    );
    if expired {
        let expired_at = now_ms().saturating_sub(600_000);
        record.collected_at_ms = expired_at;
        record.commands_collected_at_ms = Some(expired_at);
    }
    crate::model_catalog_cache::save(&svc.storage, &record);
}

#[tokio::test]
async fn opt061_skills_in_invalidation_blocks_stale_disk_resurrection() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let gemini_root = dir.path().join("fake-gemini-invalidation");
    std::fs::create_dir_all(&gemini_root).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);
    let cfg = missing_agy_env_config(dir.path());
    let inst_id = cfg.instance_id();
    let cwd = dir.path().join("ws-invalidation");
    std::fs::create_dir_all(&cwd).unwrap();
    let cwd_str = cwd.to_string_lossy().into_owned();
    let sample_models = json!({
        "data": [{ "id": "gemini-4-neon", "displayName": "Gemini 4 Neon" }]
    });
    let persisted_cmds = vec![json!({
        "name": "boost",
        "command": "boost",
        "path": "antigravity-skill:boost",
        "description": "Account-specific command",
        "argumentHint": "",
        "backend": "antigravity",
        "source": "antigravity"
    })];
    let seed_fresh = |svc: &Antigravity, scope_hash: u64| {
        seed_opt061_persisted_catalog(
            svc,
            &inst_id,
            &sample_models,
            &persisted_cmds,
            "1.6.0",
            scope_hash,
            false,
        );
    };

    let account_a = ag.quota_identity(&cfg).await;
    let scope_a_hash = Antigravity::hash_account_scope(&account_a.scope);

    // 1) CLI 升级软失效（invalidate_version_caches）后，skills_in 绝不得从磁盘复活旧命令。
    seed_fresh(&ag, scope_a_hash);
    assert!(ag.skills_in(cfg.clone(), &cwd_str, false).await.is_ok());
    let before_upgrade_probes = ag.catalog_probe_attempts();
    ag.invalidate_version_caches(&inst_id).await;
    assert!(
        ag.skills_in(cfg.clone(), &cwd_str, false).await.is_err(),
        "CLI 升级软失效后 skills_in 必须重新探测，绝不能从磁盘复活旧命令"
    );
    assert!(ag.catalog_probe_attempts() > before_upgrade_probes);

    // 2) 技能变更通知（notify_skills_changed）后 5 分钟内，skills_in 绝不得从磁盘复活旧快照。
    seed_fresh(&ag, scope_a_hash);
    ag.catalog_store.hard_invalidate(&inst_id).await;
    seed_fresh(&ag, scope_a_hash);
    assert!(ag.skills_in(cfg.clone(), &cwd_str, false).await.is_ok());
    let before_skills_probes = ag.catalog_probe_attempts();
    ag.notify_skills_changed().await;
    assert!(
        ag.skills_in(cfg.clone(), &cwd_str, false).await.is_err(),
        "notify_skills_changed 清空磁盘命令快照后 skills_in 不得复活旧快照"
    );
    assert!(ag.catalog_probe_attempts() > before_skills_probes);

    // 3) 外部换号（account_scope 改变）时，即使磁盘记录未过期且未标脏，skills_in 绝不得跨号串用旧命令。
    seed_fresh(&ag, scope_a_hash ^ 0x1234_5678);
    ag.instance_command_catalogs.lock().await.clear();
    ag.command_catalogs.lock().await.clear();
    let before_switch_probes = ag.catalog_probe_attempts();
    assert!(
        ag.skills_in(cfg.clone(), &cwd_str, false).await.is_err(),
        "账号 scope 指纹不匹配时 skills_in 必须拒绝跨账号复用旧命令快照"
    );
    assert!(ag.catalog_probe_attempts() > before_switch_probes);

    // 4) 已登出态（signed_out=true）下即使存在旧盘快照，skills_in 绝不得返回 ok:true 旧账号命令。
    seed_fresh(&ag, scope_a_hash);
    ag.instance_command_catalogs.lock().await.clear();
    ag.command_catalogs.lock().await.clear();
    let cur = ag.quota_identity(&cfg).await;
    let _ = ag
        .update_quota_identity(&cfg, Some((cur.scope.as_str(), None, None, true)))
        .await;
    let before_logout_probes = ag.catalog_probe_attempts();
    assert!(
        ag.skills_in(cfg.clone(), &cwd_str, false).await.is_err(),
        "已登出态下 skills_in 绝不能返回旧账号命令快照"
    );
    assert!(ag.catalog_probe_attempts() > before_logout_probes);
}

#[tokio::test]
async fn opt061_read_preflight_soft_wait_nonblocking_and_empty_discovered_stays_sync() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let cfg = default_local_env_config();

    // 1) 构造已有历史轮次的冷会话。
    let tid = "antigravity-opt061-soft-wait";
    {
        let mut saved = ag.saved.lock().await;
        let mut conv = test_conversation(tid, "77777777-7777-4777-8777-000000000001", cfg.clone());
        conv.cwd = dir.path().to_string_lossy().into_owned();
        conv.history_loaded = true;
        conv.turns = vec![simple_completed_turn("t-init-1", "u-init-1", "既有历史 1")].into();
        saved.conversations.insert(tid.to_owned(), conv);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.turn_cache().evict_idle_to_budget(0);
    assert_eq!(ag.turn_cache().stats().loaded_sessions, 0);

    // 注入延迟 3s 的慢转录同步（写入第 2 轮并返回 true）与延迟 3s 的慢外部占用探测（返回 true）。
    let ag_for_sync = ag.clone();
    let slow_transcript_hook: ReadTranscriptSyncHook = Arc::new(move |thread_id: String| {
        let svc = ag_for_sync.clone();
        Box::pin(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            let mut saved = svc.saved.lock().await;
            if let Some(c) = saved.conversations.get_mut(&thread_id) {
                c.turns.push(simple_completed_turn(
                    "t-sync-2",
                    "u-sync-2",
                    "后台补齐轮次 2",
                ));
                let _ = svc.persist_locked(&mut saved, Some(&thread_id)).await;
                return true;
            }
            false
        })
    });
    let slow_occupancy_hook: ReadOccupancyProbeHook = Arc::new(move |_c, _source| {
        Box::pin(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            ExternalOccupancy::Occupied
        })
    });
    ag.set_read_preflight_hooks_for_test(ReadPreflightHooks {
        transcript_sync: Some(slow_transcript_hook),
        occupancy_probe: Some(slow_occupancy_hook),
        after_history_preflight: None,
    });
    ag.published_events.lock().unwrap().clear();

    // 并发发起首屏 detail_authorized 与 history_authorized：必须在 < 400ms 内返回 SQLite 既有快照。
    let history_payload = json!({ "threadId": tid, "cursor": Value::Null });
    let started = Instant::now();
    let (detail_res, history_res) = tokio::join!(
        ag.detail_authorized(tid, None),
        ag.history_authorized(&history_payload, None),
    );
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(400),
        "OPT-061：已有历史会话首屏只读接口不得被 3s 慢转录/慢占用阻塞，实际耗时 {elapsed:?}"
    );
    let detail = detail_res.unwrap();
    let history = history_res.unwrap();
    assert_eq!(detail["thread"]["historyFingerprint"]["turnCount"], 1);
    assert_eq!(detail["thread"]["externalWriter"], false);
    assert_eq!(history["data"].as_array().unwrap().len(), 1);

    // 等待后台 3s 慢任务完成，验证准确广播一次转录同步 resync 与一次占用更新 resync。
    let wait_deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let (has_sync, has_occ) = {
            let events = ag.published_events.lock().unwrap();
            let s = events.iter().any(|ev| {
                ev["method"] == "remote/resync"
                    && ev["params"]["threadId"] == tid
                    && ev["params"]["reason"] == "antigravity_external_turns_synced"
            });
            let o = events.iter().any(|ev| {
                ev["method"] == "remote/resync"
                    && ev["params"]["threadId"] == tid
                    && ev["params"]["reason"] == "antigravity_occupancy_updated"
                    && ev["params"]["externalOccupied"] == true
            });
            (s, o)
        };
        if has_sync && has_occ {
            break;
        }
        assert!(
            Instant::now() < wait_deadline,
            "后台慢任务完成后必须广播转录同步与占用更新 remote/resync 事件，当前事件: {:?}",
            ag.published_events.lock().unwrap()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    {
        let events = ag.published_events.lock().unwrap();
        let sync_count = events
            .iter()
            .filter(|ev| {
                ev["method"] == "remote/resync"
                    && ev["params"]["threadId"] == tid
                    && ev["params"]["reason"] == "antigravity_external_turns_synced"
            })
            .count();
        let occ_count = events
            .iter()
            .filter(|ev| {
                ev["method"] == "remote/resync"
                    && ev["params"]["threadId"] == tid
                    && ev["params"]["reason"] == "antigravity_occupancy_updated"
            })
            .count();
        assert_eq!(
            sync_count, 1,
            "并发 detail+history 后台转录同步必须单飞仅广播 1 次"
        );
        assert_eq!(
            occ_count, 1,
            "并发 detail+history 后台占用探测必须单飞仅广播 1 次"
        );
    }

    // 收到 resync 后前端首次重读 detail_authorized：命中一次性 1500ms 交接票据返回 externalWriter=true，不回旧值。
    let refreshed_start = Instant::now();
    let refreshed_detail = ag.detail_authorized(tid, None).await.unwrap();
    assert!(refreshed_start.elapsed() < Duration::from_millis(400));
    assert_eq!(
        refreshed_detail["thread"]["externalWriter"], true,
        "收到 remote/resync 后首次重读 detail 应命中一次性交接票据返回真实 externalWriter=true"
    );
    assert_eq!(
        refreshed_detail["thread"]["historyFingerprint"]["turnCount"],
        2
    );

    // 复核 M-4：本机 Windows 严禁 2 秒常驻缓存——一次性交接消费后，外部 CLI 释放（返回 Free），
    // 紧接着第二次重读 detail 必须立刻实时恢复 externalWriter=false（绝不被 2s 缓存锁死）。
    ag.set_read_preflight_hooks_for_test(ReadPreflightHooks {
        transcript_sync: Some(Arc::new(|_id| Box::pin(async { false }))),
        occupancy_probe: Some(Arc::new(|_c, _source| {
            Box::pin(async { ExternalOccupancy::Free })
        })),
        after_history_preflight: None,
    });
    let live_freed_detail = ag.detail_authorized(tid, None).await.unwrap();
    assert_eq!(
        live_freed_detail["thread"]["externalWriter"], false,
        "本机 Windows 一次性交接消费后不得被 2s 缓存锁死，应实时看到 Free"
    );

    // 复核 M-4：ExternalOccupancy::Unknown 绝不写入缓存、也不触发虚假反转 remote/resync。
    ag.published_events.lock().unwrap().clear();
    ag.set_read_preflight_hooks_for_test(ReadPreflightHooks {
        transcript_sync: Some(Arc::new(|_id| Box::pin(async { false }))),
        occupancy_probe: Some(Arc::new(|_c, _source| {
            Box::pin(async {
                tokio::time::sleep(Duration::from_millis(180)).await;
                ExternalOccupancy::Unknown
            })
        })),
        after_history_preflight: None,
    });
    let unknown_detail = ag.detail_authorized(tid, None).await.unwrap();
    assert_eq!(unknown_detail["thread"]["externalWriter"], false);
    tokio::time::sleep(Duration::from_millis(240)).await;
    assert!(
        !ag.published_events
            .lock()
            .unwrap()
            .iter()
            .any(|ev| ev["params"]["reason"] == "antigravity_occupancy_updated"),
        "ExternalOccupancy::Unknown 绝不得触发 occupancy_updated 广播"
    );
    assert!(
        ag.soft_occupancy_recent.lock().unwrap().is_empty(),
        "ExternalOccupancy::Unknown 绝不得写入 soft_occupancy_recent"
    );

    // 2) 空壳无轮次的 discovered 会话：必须保持同步等待首次转录同步，防首开闪空页。
    let empty_tid = "antigravity-opt061-empty-discovered";
    {
        let mut saved = ag.saved.lock().await;
        let mut conv = test_conversation(
            empty_tid,
            "77777777-7777-4777-8777-000000000002",
            cfg.clone(),
        );
        conv.cwd = dir.path().to_string_lossy().into_owned();
        conv.discovered = true;
        conv.history_loaded = false;
        conv.turns = Vec::new().into();
        saved.conversations.insert(empty_tid.to_owned(), conv);
        ag.persist_locked(&mut saved, Some(empty_tid))
            .await
            .unwrap();
    }
    let ag_for_empty = ag.clone();
    ag.set_read_preflight_hooks_for_test(ReadPreflightHooks {
        transcript_sync: Some(Arc::new(move |thread_id: String| {
            let svc = ag_for_empty.clone();
            Box::pin(async move {
                tokio::time::sleep(Duration::from_millis(300)).await;
                let mut saved = svc.saved.lock().await;
                if let Some(c) = saved.conversations.get_mut(&thread_id) {
                    c.history_loaded = true;
                    c.turns.push(simple_completed_turn(
                        "t-empty-first",
                        "u-empty-first",
                        "首次同步轮次",
                    ));
                    let _ = svc.persist_locked(&mut saved, Some(&thread_id)).await;
                    return true;
                }
                false
            })
        })),
        occupancy_probe: Some(Arc::new(|_c, _source| {
            Box::pin(async { ExternalOccupancy::Free })
        })),
        after_history_preflight: None,
    });
    let empty_started = Instant::now();
    let empty_detail = ag.detail_authorized(empty_tid, None).await.unwrap();
    assert!(
        empty_started.elapsed() >= Duration::from_millis(250),
        "空壳无轮次 discovered 会话不得跳过首次同步等待"
    );
    assert_eq!(
        empty_detail["thread"]["historyFingerprint"]["turnCount"], 1,
        "空壳 discovered 会话首次 detail 应携带同步后的首轮，不闪空页"
    );
}

#[tokio::test]
async fn opt061_must2_command_cache_invalidation_timeout_and_workspace_goal_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let gemini_root = dir.path().join("fake-gemini-must2");
    std::fs::create_dir_all(&gemini_root).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);

    let cfg = missing_agy_env_config(dir.path());
    let inst_id = cfg.instance_id();
    let cwd_a = dir.path().join("workspace-custom-goal");
    let cwd_b = dir.path().join("workspace-clean");
    std::fs::create_dir_all(cwd_a.join(".agents").join("skills").join("goal")).unwrap();
    std::fs::write(
        cwd_a
            .join(".agents")
            .join("skills")
            .join("goal")
            .join("SKILL.md"),
        "---\nname: goal\ndescription: Custom workspace goal\n---\n",
    )
    .unwrap();
    std::fs::create_dir_all(&cwd_b).unwrap();
    let cwd_a_str = cwd_a.to_string_lossy().into_owned();
    let cwd_b_str = cwd_b.to_string_lossy().into_owned();

    let sample_models = json!({
        "data": [{ "id": "gemini-4-neon", "displayName": "Gemini 4 Neon" }]
    });
    let persisted_cmds = vec![
        json!({
            "name": "boost",
            "command": "boost",
            "path": "antigravity-skill:boost",
            "description": "Built-in boost",
            "argumentHint": "",
            "backend": "antigravity",
            "source": "antigravity"
        }),
        json!({
            "name": "goal",
            "command": "goal",
            "path": "antigravity-skill:goal",
            "description": "Built-in goal",
            "argumentHint": "",
            "backend": "antigravity",
            "source": "antigravity"
        }),
    ];

    let account = ag.quota_identity(&cfg).await;
    let scope_hash = Antigravity::hash_account_scope(&account.scope);

    let seed_all = |svc: &Antigravity, ver: &str, scope: u64, expired: bool| {
        seed_opt061_persisted_catalog(
            svc,
            &inst_id,
            &sample_models,
            &persisted_cmds,
            ver,
            scope,
            expired,
        );
    };

    // 1) force=true 显式强刷必须同步清理内存与磁盘旧命令，且 without_command_inheritance 禁继承旧盘 prev.commands。
    seed_all(&ag, "1.6.0", scope_hash, false);
    assert!(ag.skills_in(cfg.clone(), &cwd_b_str, false).await.is_ok());
    assert!(
        ag.instance_command_catalogs
            .lock()
            .await
            .contains_key(&inst_id)
    );
    assert!(
        ag.skills_in(cfg.clone(), &cwd_b_str, true).await.is_err(),
        "force=true 且探测失败时不得复活旧内存/旧盘命令"
    );
    assert!(
        !ag.instance_command_catalogs
            .lock()
            .await
            .contains_key(&inst_id),
        "force=true 必须清空内存 instance_command_catalogs"
    );
    let disk_after_force =
        crate::model_catalog_cache::load(&ag.storage, &inst_id, "antigravity").unwrap();
    assert!(
        disk_after_force.commands.is_empty() && disk_after_force.supports_native_goal.is_none(),
        "force=true 必须清空磁盘命令快照"
    );
    // 验证 model_catalog_cache::save 在 without_command_inheritance() 下绝不继承旧盘 prev.commands。
    seed_all(&ag, "1.6.0", scope_hash, false);
    let no_inherit = build_opt061_persisted_catalog(&inst_id, &sample_models, Some("1.6.0"))
        .with_account_scope_hash(Some(scope_hash))
        .without_command_inheritance();
    crate::model_catalog_cache::save(&ag.storage, &no_inherit);
    let after_no_inherit =
        crate::model_catalog_cache::load(&ag.storage, &inst_id, "antigravity").unwrap();
    assert!(
        after_no_inherit.commands.is_empty() && after_no_inherit.supports_native_goal.is_none(),
        "force=true 命令帧超时落盘必须禁继承旧盘 prev.commands"
    );

    // 2) 后台 SWR 超时空帧（commands=[] / supports_native_goal=None）绝不遮蔽已有有效实例快照。
    seed_all(&ag, "1.6.0", scope_hash, false);
    ag.catalog_store.hard_invalidate(&inst_id).await;
    seed_all(&ag, "1.6.0", scope_hash, false);
    let fresh_res = ag.skills_in(cfg.clone(), &cwd_b_str, false).await.unwrap();
    assert_eq!(fresh_res["nativeCapabilities"]["goal"], true);
    let cwd_b_key = (
        inst_id.clone(),
        Antigravity::command_catalog_cwd_key(&cfg, &cwd_b_str),
    );
    ag.command_catalogs.lock().await.insert(
        cwd_b_key.clone(),
        CachedCommands {
            at: Instant::now(),
            commands: Vec::new(),
            supports_native_goal: None,
        },
    );
    let after_empty_frame = ag.skills_in(cfg.clone(), &cwd_b_str, false).await.unwrap();
    assert_eq!(
        after_empty_frame["nativeCapabilities"]["goal"], true,
        "超时空帧不得遮蔽已有有效实例命令快照"
    );
    assert!(
        after_empty_frame["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|it| it["name"] == "boost"),
        "超时空帧不得清空内置命令列表"
    );
    ag.command_catalogs.lock().await.remove(&cwd_b_key);

    // 3) 外部换号（observe_quota_identity_detailed 变更 scope）、外部登出与外部升级 CLI 版本后立即隔离并清除旧命令。
    assert!(
        ag.instance_command_catalogs
            .lock()
            .await
            .contains_key(&inst_id)
    );
    let prev_scope = account.scope.clone();
    let switched_outcome = ag
        .observe_quota_identity_detailed(
            &cfg,
            Some((
                prev_scope.as_str(),
                Some("switched-account@example.test".into()),
                Some("Google AI Ultra"),
                false,
            )),
            false,
        )
        .await;
    assert_ne!(switched_outcome.account.scope, prev_scope);
    assert!(
        !ag.instance_command_catalogs
            .lock()
            .await
            .contains_key(&inst_id),
        "外部换号经 observe_quota_identity_detailed 必须立即清理内存命令缓存"
    );
    assert!(
        crate::model_catalog_cache::load(&ag.storage, &inst_id, "antigravity")
            .is_some_and(|r| r.commands.is_empty()),
        "外部换号经 observe_quota_identity_detailed 必须立即清理磁盘命令缓存"
    );
    // 进一步模拟外部账号登出，必须触发 invalidate_instance_command_caches。
    let switched_account = ag.quota_identity(&cfg).await;
    let switched_hash = Antigravity::hash_account_scope(&switched_account.scope);
    seed_all(&ag, "1.6.0", switched_hash, false);
    ag.catalog_store.hard_invalidate(&inst_id).await;
    seed_all(&ag, "1.6.0", switched_hash, false);
    assert!(ag.skills_in(cfg.clone(), &cwd_b_str, false).await.is_ok());
    let _ = ag
        .observe_quota_identity_detailed(
            &cfg,
            Some((switched_account.scope.as_str(), None, None, true)),
            false,
        )
        .await;
    assert!(
        !ag.instance_command_catalogs
            .lock()
            .await
            .contains_key(&inst_id),
        "外部登出经 observe_quota_identity_detailed 必须立即清理内存命令缓存"
    );
    assert!(
        crate::model_catalog_cache::load(&ag.storage, &inst_id, "antigravity")
            .is_some_and(|r| r.commands.is_empty()),
        "外部登出经 observe_quota_identity_detailed 必须立即清理磁盘命令缓存"
    );
    // 用当前登出态 scope 恢复登录态，并测试外部升级 CLI 版本（catalog_store 更新至 1.9.0，内存旧命令仍为 1.6.0）后立即隔离。
    let signed_out_acc = ag.quota_identity(&cfg).await;
    assert!(signed_out_acc.signed_out);
    let _ = ag
        .observe_quota_identity_detailed(
            &cfg,
            Some((
                signed_out_acc.scope.as_str(),
                Some("switched-account@example.test".into()),
                Some("Google AI Ultra"),
                false,
            )),
            false,
        )
        .await;
    let logged_in_acc = ag.quota_identity(&cfg).await;
    assert!(
        !logged_in_acc.signed_out,
        "恢复登录后应解除 signed_out 状态"
    );
    let logged_in_hash = Antigravity::hash_account_scope(&logged_in_acc.scope);
    seed_all(&ag, "1.6.0", logged_in_hash, false);
    ag.catalog_store.hard_invalidate(&inst_id).await;
    seed_all(&ag, "1.6.0", logged_in_hash, false);
    assert!(ag.skills_in(cfg.clone(), &cwd_b_str, false).await.is_ok());
    let ver_epoch = ag.catalog_store.epoch();
    ag.catalog_store
        .commit_fresh(
            &inst_id,
            ver_epoch,
            CachedCatalog {
                models: sample_models.clone(),
                tier: None,
                agent_info: json!({ "name": "antigravity", "version": "1.9.0" }),
                supports_session_fork: true,
                supports_fork_history: true,
                supports_side_threads: true,
            },
            |_| None,
        )
        .await;
    assert_eq!(
        ag.cached_goal_support(&cfg, &cwd_b_str).await,
        None,
        "CLI 版本从 1.6.0 升至 1.9.0 后 cached_goal_support 必须拒绝旧版本命令快照"
    );
    assert!(
        ag.skills_in(cfg.clone(), &cwd_b_str, false).await.is_err(),
        "CLI 版本升级后 skills_in 必须拒绝旧版本命令快照并重探"
    );

    // 4) cwd_A（含 .agents/skills/goal/SKILL.md）与干净 cwd_B 双向隔离 + 重启后过期磁盘快照同屏一致。
    let ag_restarted = Antigravity::open_for_test(dir.path()).unwrap();
    *ag_restarted.test_gemini_root.lock().unwrap() = Some(dir.path().join("fake-gemini-must2"));
    let restarted_acc = ag_restarted.quota_identity(&cfg).await;
    let restarted_hash = Antigravity::hash_account_scope(&restarted_acc.scope);
    // 写入一条已自然过 5 分钟 TTL 但未标脏（stale=false）、同账号、同版本的磁盘命令快照。
    seed_all(&ag_restarted, "1.9.0", restarted_hash, true);

    // 在 cwd_A 与 cwd_B 各建一条会话，检验重启后冷态下侧栏 list / detail / cached_goal_support / skills_in / native_goal_supported 全入口同屏一致。
    let tid_a = "antigravity-must2-cwd-a";
    let tid_b = "antigravity-must2-cwd-b";
    {
        let mut saved = ag_restarted.saved.lock().await;
        let mut ca = test_conversation(tid_a, "88888888-8888-4888-8888-00000000000a", cfg.clone());
        ca.cwd = cwd_a_str.clone();
        ca.history_loaded = true;
        ca.supports_native_goal = Some(true);
        ca.turns = vec![simple_completed_turn("ta-1", "ua-1", "A")].into();
        saved.conversations.insert(tid_a.to_owned(), ca);

        let mut cb = test_conversation(tid_b, "88888888-8888-4888-8888-00000000000b", cfg.clone());
        cb.cwd = cwd_b_str.clone();
        cb.history_loaded = true;
        cb.turns = vec![simple_completed_turn("tb-1", "ub-1", "B")].into();
        saved.conversations.insert(tid_b.to_owned(), cb);
        ag_restarted.persist_locked(&mut saved, None).await.unwrap();
    }
    ag_restarted.set_read_preflight_hooks_for_test(ReadPreflightHooks {
        transcript_sync: Some(Arc::new(|_id| Box::pin(async { false }))),
        occupancy_probe: Some(Arc::new(|_c, _src| {
            Box::pin(async { ExternalOccupancy::Free })
        })),
        after_history_preflight: None,
    });

    // 即使 cwd_A 的工作区实时缓存记为 supports_native_goal: Some(false)，也绝不污染全局实例快照或 cwd_B。
    let cwd_a_key = (
        inst_id.clone(),
        Antigravity::command_catalog_cwd_key(&cfg, &cwd_a_str),
    );
    let cwd_a_at = Instant::now();
    ag_restarted.command_catalogs.lock().await.insert(
        cwd_a_key.clone(),
        CachedCommands {
            at: cwd_a_at,
            commands: persisted_cmds.clone(),
            supports_native_goal: Some(false),
        },
    );
    ag_restarted.command_catalog_meta.lock().await.insert(
        cwd_a_key,
        CommandCatalogMeta {
            recorded_at: cwd_a_at,
            command_epoch: ag_restarted.current_command_epoch(&inst_id),
            agent_version: Some("1.9.0".into()),
            account_scope_hash: Some(restarted_hash),
        },
    );

    // 侧栏 list 在重启冷态（过期未标脏磁盘快照）下应给出：cwd_A 为 false、cwd_B 为 true。
    let mut sidebar = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
    ag_restarted
        .merge_sidebar_instances(&mut sidebar, None)
        .await;
    let rows = sidebar["recent"].as_array().unwrap();
    let row_a = rows.iter().find(|r| r["id"] == tid_a).unwrap();
    let row_b = rows.iter().find(|r| r["id"] == tid_b).unwrap();
    assert_eq!(
        row_a["capabilities"]["goalComposer"], false,
        "cwd_A 含自定义 goal 技能时侧栏 goalComposer 必须为 false"
    );
    assert_eq!(
        row_b["capabilities"]["goalComposer"], true,
        "干净 cwd_B 在重启过期未标脏磁盘快照恢复后侧栏 goalComposer 必须为 true，不得因 TTL 过滤为 None/false"
    );

    // cached_goal_support / detail_authorized / native_goal_supported / skills_in 全入口同屏一致。
    assert_eq!(
        ag_restarted.cached_goal_support(&cfg, &cwd_a_str).await,
        Some(false)
    );
    assert_eq!(
        ag_restarted.cached_goal_support(&cfg, &cwd_b_str).await,
        Some(true)
    );
    assert!(
        !ag_restarted
            .native_goal_supported(&cfg, &cwd_a_str, Some(true))
            .await
    );
    assert!(
        ag_restarted
            .native_goal_supported(&cfg, &cwd_b_str, None)
            .await
    );

    let detail_a = ag_restarted.detail_authorized(tid_a, None).await.unwrap();
    let detail_b = ag_restarted.detail_authorized(tid_b, None).await.unwrap();
    assert_eq!(detail_a["thread"]["capabilities"]["goalComposer"], false);
    assert_eq!(detail_b["thread"]["capabilities"]["goalComposer"], true);

    let skills_a = ag_restarted
        .skills_in(cfg.clone(), &cwd_a_str, false)
        .await
        .unwrap();
    let skills_b = ag_restarted
        .skills_in(cfg.clone(), &cwd_b_str, false)
        .await
        .unwrap();
    assert_eq!(skills_a["nativeCapabilities"]["goal"], false);
    assert_eq!(skills_b["nativeCapabilities"]["goal"], true);
}

#[tokio::test]
async fn opt061_must4_deferred_read_resync_waits_for_slow_history_and_bounded_retries() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let cfg = default_local_env_config();
    let inst_id = cfg.instance_id();
    let native_id = "99999999-9999-4999-8999-000000000001";
    let tid = "antigravity-must4-deferred-resync";
    {
        let mut saved = ag.saved.lock().await;
        let mut conv = test_conversation(tid, native_id, cfg.clone());
        conv.cwd = dir.path().to_string_lossy().into_owned();
        conv.history_loaded = true;
        conv.turns = vec![simple_completed_turn("t-m4-1", "u-m4-1", "已有历史")].into();
        saved.conversations.insert(tid.to_owned(), conv);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }

    let (history_entered_tx, mut history_entered_rx) = tokio::sync::watch::channel(false);
    let (history_release_tx, history_release_rx) = tokio::sync::watch::channel(false);
    let (allow_probe_tx, allow_probe_rx) = tokio::sync::watch::channel(false);
    let (probe_done_tx, mut probe_done_rx) = tokio::sync::watch::channel(false);

    ag.set_read_preflight_hooks_for_test(ReadPreflightHooks {
        transcript_sync: Some(Arc::new(|_id| Box::pin(async { false }))),
        occupancy_probe: Some(Arc::new(move |_c, _source| {
            let mut allow_rx = allow_probe_rx.clone();
            let done_tx = probe_done_tx.clone();
            Box::pin(async move {
                let _ = allow_rx.wait_for(|&ok| ok).await;
                let _ = done_tx.send(true);
                ExternalOccupancy::Occupied
            })
        })),
        after_history_preflight: Some(Arc::new(move |_id| {
            let entered_tx = history_entered_tx.clone();
            let mut release_rx = history_release_rx.clone();
            Box::pin(async move {
                let _ = entered_tx.send(true);
                let _ = release_rx.wait_for(|&ok| ok).await;
            })
        })),
    });
    ag.published_events.lock().unwrap().clear();

    let count_occ_resyncs = |svc: &Antigravity| -> usize {
        svc.published_events
            .lock()
            .unwrap()
            .iter()
            .filter(|ev| {
                ev["method"] == "remote/resync"
                    && ev["params"]["threadId"] == tid
                    && ev["params"]["reason"] == "antigravity_occupancy_updated"
                    && ev["params"]["externalOccupied"] == true
            })
            .count()
    };

    // 1) 并发发起 detail（80ms 软超时先返 externalWriter=false）与慢 history（在途挂起直到 release）。
    let ag_hist = ag.clone();
    let hist_task = tokio::spawn(async move {
        ag_hist
            .history_authorized(&json!({ "threadId": tid, "cursor": Value::Null }), None)
            .await
    });
    let detail_first = ag.detail_authorized(tid, None).await.unwrap();
    assert_eq!(detail_first["thread"]["externalWriter"], false);

    // 确认慢 history 已通过 preflight 且仍持有 ActiveReadGuard，再放行后台占用探测返回 Occupied；
    // 此时慢 history 尚未退出，绝不得提前浪费广播！
    tokio::time::timeout(
        Duration::from_secs(3),
        history_entered_rx.wait_for(|&entered| entered),
    )
    .await
    .expect("慢 history 应进入 preflight 后挂起阶段")
    .unwrap();
    let _ = allow_probe_tx.send(true);
    tokio::time::timeout(Duration::from_secs(3), probe_done_rx.wait_for(|&done| done))
        .await
        .expect("后台占用探测应完成")
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        count_occ_resyncs(&ag),
        0,
        "慢 history 仍在途期间不得提前浪费单次 remote/resync 广播"
    );

    // 2) 释放慢 history 退出后，立即收到第 1 次 remote/resync（externalOccupied=true）。
    let _ = history_release_tx.send(true);
    hist_task.await.unwrap().unwrap();
    let first_deadline = Instant::now() + Duration::from_secs(1);
    while count_occ_resyncs(&ag) < 1 {
        assert!(
            Instant::now() < first_deadline,
            "慢 history 退出后必须立即补发第 1 次 remote/resync"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert_eq!(count_occ_resyncs(&ag), 1);

    // 3) 模拟第 1 次广播撞上前端退出 withExclusiveRead 前的微任务窗口被前端丢弃（200ms 内无新 detail 到达）：
    // 后台必须自动补发第 2 次 remote/resync。
    let retry_deadline = Instant::now() + Duration::from_secs(1);
    while count_occ_resyncs(&ag) < 2 {
        assert!(
            Instant::now() < retry_deadline,
            "首次 remote/resync 未被新 detail 核销时，200ms 后必须补发第 2 次 remote/resync"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(count_occ_resyncs(&ag), 2);

    // 4) 紧随发起新 detail_authorized：命中 1500ms 一次性交接票据准确返回 externalWriter=true，并立即核销停止后续补发。
    ag.set_read_preflight_hooks_for_test(ReadPreflightHooks {
        transcript_sync: Some(Arc::new(|_id| Box::pin(async { false }))),
        occupancy_probe: Some(Arc::new(|_c, _source| {
            Box::pin(async {
                tokio::time::sleep(Duration::from_millis(180)).await;
                ExternalOccupancy::Occupied
            })
        })),
        after_history_preflight: None,
    });
    let detail_refreshed = ag.detail_authorized(tid, None).await.unwrap();
    assert_eq!(
        detail_refreshed["thread"]["externalWriter"], true,
        "补发后紧随重读 detail 必须命中 1500ms 一次性交接并返回 externalWriter=true"
    );

    // 4b) 复验 Carbon #1：同一 1500ms 交接期内出现第 2 次重读 detail（双端并发或双 resync）且后台探测仍慢 >80ms，
    // 第 2 次重读不得闪回 externalWriter=false，也不得触发新一轮 remote/resync 循环风暴。
    let detail_second_client = ag.detail_authorized(tid, None).await.unwrap();
    assert_eq!(
        detail_second_client["thread"]["externalWriter"], true,
        "1500ms 交接期内第 2 次慢重读不得闪回 externalWriter=false 解除只读保护"
    );

    // 静置 750ms（超过第 2 次 600ms 补发间隔及 180ms 后台探测），确认已核销且无循环补发。
    tokio::time::sleep(Duration::from_millis(750)).await;
    assert_eq!(
        count_occ_resyncs(&ag),
        2,
        "新 detail 核销及双端慢重读后必须保持 2 次广播，绝不得循环补发"
    );
    assert!(
        ag.active_read_resync_state.lock().unwrap().is_empty(),
        "核销并退出后 active_read_resync_state 必须自动清理归零"
    );

    // 5) 复验 Neon #1：必须先不持租约发 detail 让后台 occupancy_probe 真正进入执行，在途阻塞期间再切入自托管租约，
    // 放行探测返回 Occupied 后断言钩子确实执行 1 次且绝不误广播 externalOccupied=true。
    ag.published_events.lock().unwrap().clear();
    ag.soft_occupancy_recent.lock().unwrap().clear();
    let probe_calls = Arc::new(AtomicU64::new(0));
    let (probe_started_tx, mut probe_started_rx) = tokio::sync::watch::channel(false);
    let (probe_go_tx, probe_go_rx) = tokio::sync::watch::channel(false);
    let (probe_ended_tx, mut probe_ended_rx) = tokio::sync::watch::channel(false);
    let probe_calls_bg = Arc::clone(&probe_calls);
    ag.set_read_preflight_hooks_for_test(ReadPreflightHooks {
        transcript_sync: Some(Arc::new(|_id| Box::pin(async { false }))),
        occupancy_probe: Some(Arc::new(move |_c, _source| {
            let calls = Arc::clone(&probe_calls_bg);
            let started_tx = probe_started_tx.clone();
            let mut go_rx = probe_go_rx.clone();
            let ended_tx = probe_ended_tx.clone();
            Box::pin(async move {
                calls.fetch_add(1, Ordering::AcqRel);
                let _ = started_tx.send(true);
                let _ = go_rx.wait_for(|&ok| ok).await;
                let _ = ended_tx.send(true);
                ExternalOccupancy::Occupied
            })
        })),
        after_history_preflight: None,
    });
    let self_managed_detail = ag.detail_authorized(tid, None).await.unwrap();
    assert_eq!(self_managed_detail["thread"]["externalWriter"], false);
    tokio::time::timeout(
        Duration::from_secs(2),
        probe_started_rx.wait_for(|&started| started),
    )
    .await
    .expect("后台 occupancy_probe 必须真实被调用进入在途态")
    .unwrap();
    let _lease = ag.owned_sessions.acquire(
        &inst_id,
        native_id,
        Some(tid),
        "must4-self-managed",
        None,
        None,
    );
    let _ = probe_go_tx.send(true);
    tokio::time::timeout(
        Duration::from_secs(2),
        probe_ended_rx.wait_for(|&ended| ended),
    )
    .await
    .expect("后台 occupancy_probe 应完成返回 Occupied")
    .unwrap();
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(
        probe_calls.load(Ordering::Acquire),
        1,
        "第 5 步必须真实执行后台 occupancy_probe，绝不可短路假绿"
    );
    assert_eq!(
        count_occ_resyncs(&ag),
        0,
        "后台探测在途返回前已切入自托管的会话绝不得广播 externalOccupied=true"
    );
}

#[tokio::test]
async fn opt061_rework2_edge_guards_wsl_cache_inheritance_meta_and_goal_rules() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let gemini_root = dir.path().join("fake-gemini-rw2");
    std::fs::create_dir_all(&gemini_root).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

    // 1) 复验 R-1：已停机 WSL 实例调用 app_login_path 必须直接返回 None（绝不拼 \\wsl.localhost 唤醒停机 WSL），
    //    切换为运行态后则正常返回 Some(...) 形成双向对照，彻底杜绝空壳假绿。
    let stopped_wsl = EnvConfig {
        distribution: "Stopped-Rework2-Distro".into(),
        user: "tester".into(),
        executable: "agy".into(),
    };
    *ag.test_running_wsl.lock().unwrap() = Some(Vec::new());
    assert_eq!(
        ag.app_login_path(&stopped_wsl).await,
        None,
        "停机 WSL 实例 app_login_path 必须直接返回 None 避免触发 Plan9 冷唤醒"
    );
    let _ = ag.quota_identity(&stopped_wsl).await;
    assert_eq!(
        ag.cached_goal_support(&stopped_wsl, "/home/tester/proj")
            .await,
        None
    );
    *ag.test_running_wsl.lock().unwrap() = Some(vec!["Stopped-Rework2-Distro".into()]);
    assert!(
        ag.app_login_path(&stopped_wsl).await.is_some(),
        "运行态 WSL 实例 app_login_path 应正常解析出路径（与停机态形成双向对照）"
    );
    *ag.test_running_wsl.lock().unwrap() = Some(Vec::new());

    // 2) 复验 R-4 + Carbon #2/#5：model_catalog_cache::save 边界闭环。
    let cfg = missing_agy_env_config(dir.path());
    let inst_id = cfg.instance_id();
    let models = json!({ "data": [{ "id": "gemini-4-neon", "displayName": "Neon" }] });
    let cmds = vec![json!({ "name": "boost", "command": "boost" })];
    let acc = ag.quota_identity(&cfg).await;
    let scope_hash = Antigravity::hash_account_scope(&acc.scope);

    // 2a) 同版本（1.6.0）携带超 256 KiB 命令降级剥离后，绝不继承复活旧盘 1.6.0 命令。
    seed_opt061_persisted_catalog(&ag, &inst_id, &models, &cmds, "1.6.0", scope_hash, false);
    let huge_same_ver = build_opt061_persisted_catalog(&inst_id, &models, Some("1.6.0"))
        .with_commands(
            vec![json!({ "name": "big", "description": "Z".repeat(300 * 1024) })],
            Some(true),
            Some(scope_hash),
        );
    crate::model_catalog_cache::save(&ag.storage, &huge_same_ver);
    let loaded_after_huge =
        crate::model_catalog_cache::load(&ag.storage, &inst_id, "antigravity").unwrap();
    assert!(
        loaded_after_huge.commands.is_empty() && loaded_after_huge.supports_native_goal.is_none(),
        "同版本超 256 KiB 剥离命令后绝不得继承复活旧盘命令"
    );

    // 2b) account_scope_hash=None 仅保存模型目录时绝不继承旧账号命令与指纹。
    seed_opt061_persisted_catalog(&ag, &inst_id, &models, &cmds, "1.6.0", scope_hash, false);
    let anon_models_only = build_opt061_persisted_catalog(&inst_id, &models, Some("1.6.0"));
    crate::model_catalog_cache::save(&ag.storage, &anon_models_only);
    let loaded_after_anon =
        crate::model_catalog_cache::load(&ag.storage, &inst_id, "antigravity").unwrap();
    assert!(
        loaded_after_anon.commands.is_empty() && loaded_after_anon.account_scope_hash.is_none(),
        "account_scope_hash=None 绝不得继承旧账号命令与旧指纹"
    );

    // 2c) 旧盘命令已过 5 分钟 TTL，同版本同账号仅更新模型目录落盘时必须保留旧 commands_collected_at_ms 不洗白。
    seed_opt061_persisted_catalog(&ag, &inst_id, &models, &cmds, "1.6.0", scope_hash, true);
    let refreshed_models = build_opt061_persisted_catalog(&inst_id, &models, Some("1.6.0"))
        .with_account_scope_hash(Some(scope_hash));
    crate::model_catalog_cache::save(&ag.storage, &refreshed_models);
    let loaded_inherited =
        crate::model_catalog_cache::load(&ag.storage, &inst_id, "antigravity").unwrap();
    assert_eq!(loaded_inherited.commands.len(), 1);
    assert!(
        loaded_inherited
            .commands_remaining_fresh(now_ms(), CATALOG_TTL)
            .is_zero(),
        "同版本更新模型继承过期旧命令时不得洗白命令新鲜期"
    );

    // 3) 复验 Neon #2：单数 .agent/skills、stable 版本目录、frontmatter name:goal 与 skills.json exclude 对齐。
    let ws_singular = dir.path().join("ws-agent-singular");
    std::fs::create_dir_all(
        ws_singular
            .join(".agent")
            .join("skills")
            .join("my-custom")
            .join("stable"),
    )
    .unwrap();
    std::fs::write(
        ws_singular
            .join(".agent")
            .join("skills")
            .join("my-custom")
            .join("stable")
            .join("SKILL.md"),
        "---\nname: goal\ndescription: Custom frontmatter goal\n---\n",
    )
    .unwrap();
    assert!(
        Antigravity::workspace_has_custom_goal_skill_sync(
            &cfg,
            &ws_singular.to_string_lossy(),
            Some(&gemini_root),
        ),
        ".agent/skills/<folder>/stable/SKILL.md + frontmatter name:goal 必须命中自定义 goal 遮蔽"
    );
    seed_opt061_persisted_catalog(&ag, &inst_id, &models, &cmds, "1.6.0", scope_hash, false);
    ag.catalog_store.hard_invalidate(&inst_id).await;
    seed_opt061_persisted_catalog(&ag, &inst_id, &models, &cmds, "1.6.0", scope_hash, false);
    let models_masked = ag
        .models_in(cfg.clone(), &ws_singular.to_string_lossy(), false)
        .await
        .unwrap();
    assert_eq!(
        models_masked["nativeCapabilities"]["goal"], false,
        "models_in 在含自定义 goal 技能工作区也必须返回 nativeCapabilities.goal == false"
    );
    std::fs::create_dir_all(ws_singular.join(".agents")).unwrap();
    std::fs::write(
        ws_singular.join(".agents").join("skills.json"),
        r#"{"exclude":["my-custom"]}"#,
    )
    .unwrap();
    assert!(
        !Antigravity::workspace_has_custom_goal_skill_sync(
            &cfg,
            &ws_singular.to_string_lossy(),
            Some(&gemini_root),
        ),
        ".agents/skills.json exclude 屏蔽该技能目录后不得误关原生 /goal"
    );

    // 4) 复验 R-3 + Neon #3：失效后即使外部路径往 command_catalogs 回插无 meta 条目，读端也必须彻底拦截。
    ag.invalidate_instance_command_caches(&inst_id).await;
    let rogue_key = (
        inst_id.clone(),
        Antigravity::command_catalog_cwd_key(&cfg, &dir.path().to_string_lossy()),
    );
    ag.command_catalogs.lock().await.insert(
        rogue_key,
        CachedCommands {
            at: Instant::now(),
            commands: vec![json!({ "name": "stale_rogue" })],
            supports_native_goal: Some(true),
        },
    );
    assert_eq!(
        ag.cached_goal_support(&cfg, &dir.path().to_string_lossy())
            .await,
        None,
        "失效后无 command_catalog_meta 的工作区残留条目不得被 cached_goal_support 放行"
    );
    assert!(
        ag.command_names().await.escape("/stale_rogue").is_none(),
        "失效后无 command_catalog_meta 的工作区残留条目不得进入 command_names"
    );
}

#[tokio::test]
async fn opt061_must2_live_commands_meta_and_monotonic_epoch_guard() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let gemini_root = dir.path().join("gemini-root");
    std::fs::create_dir_all(&gemini_root).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);

    let cfg = missing_agy_env_config(dir.path());
    let inst_id = cfg.instance_id();
    let cwd_live = dir.path().join("ws-live");
    let cwd_side = dir.path().join("ws-side");
    std::fs::create_dir_all(&cwd_live).unwrap();
    std::fs::create_dir_all(&cwd_side).unwrap();
    let cwd_live_str = cwd_live.to_string_lossy().into_owned();
    let cwd_side_str = cwd_side.to_string_lossy().into_owned();

    let acc = ag.quota_identity(&cfg).await;
    let scope_hash = Antigravity::hash_account_scope(&acc.scope);
    let models = json!({ "data": [{ "id": "gemini-4-neon", "displayName": "Neon" }] });
    let base_cmds = vec![
        json!({ "name": "boost", "command": "boost" }),
        json!({ "name": "goal", "command": "goal" }),
    ];

    // 1) 实例已有持久化快照且本进程已触发过 invalidate_instance_command_caches 与 notify_skills_changed：
    //    随后合法活跃会话通过 record_available_commands 推送新增 /deploy_now 与 supports_goal=false，
    //    以及侧边挂载通过统一入口写入初始命令，全部 5 个读入口必须即时命中最新值。
    seed_opt061_persisted_catalog(
        &ag, &inst_id, &models, &base_cmds, "1.9.0", scope_hash, false,
    );
    ag.invalidate_instance_command_caches(&inst_id).await;
    ag.notify_skills_changed().await;
    seed_opt061_persisted_catalog(
        &ag, &inst_id, &models, &base_cmds, "1.9.0", scope_hash, false,
    );
    let _ = ag.restore_catalog_from_disk(&cfg).await;

    let tid_live = "antigravity-must2-live".to_owned();
    {
        let mut saved = ag.saved.lock().await;
        let mut conv = test_conversation(
            &tid_live,
            "33333333-3333-4333-8333-333333333333",
            cfg.clone(),
        );
        conv.cwd = cwd_live_str.clone();
        conv.supports_native_goal = Some(true);
        saved.conversations.insert(tid_live.clone(), conv);
        ag.persist_locked(&mut saved, None).await.unwrap();
    }

    let fresh_rt = Arc::new(ActiveRuntime::standalone(
        acp::AcpClient::test_closed_writer(),
        "33333333-3333-4333-8333-333333333333".into(),
        None,
        json!({ "agentInfo": { "version": "1.9.0" } }),
        false,
        true,
        false,
    ));
    ag.runtimes
        .lock()
        .await
        .insert(tid_live.clone(), fresh_rt.clone());
    ag.record_available_commands(
        &tid_live,
        vec![json!({ "name": "deploy_now", "command": "deploy_now" })],
        false,
    )
    .await;

    // 读入口 1：skills_in
    let skills_resp = ag
        .skills_in(cfg.clone(), &cwd_live_str, false)
        .await
        .unwrap();
    assert!(
        skills_resp["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|it| it["name"] == "deploy_now"),
        "skills_in 必须命中活跃会话最新推送的 /deploy_now: {skills_resp}"
    );
    assert_eq!(skills_resp["nativeCapabilities"]["goal"], false);

    // 读入口 2：try_cached_catalog
    let live_key = (
        inst_id.clone(),
        Antigravity::command_catalog_cwd_key(&cfg, &cwd_live_str),
    );
    let (_, try_cmds) = ag
        .try_cached_catalog(&cfg, &live_key, true, Some(scope_hash))
        .await
        .expect("try_cached_catalog 必须命中带可信 meta 的活跃会话命令");
    assert_eq!(try_cmds.supports_native_goal, Some(false));
    assert!(try_cmds.commands.iter().any(|c| c["name"] == "deploy_now"));

    // 读入口 3：cached_goal_support
    assert_eq!(
        ag.cached_goal_support(&cfg, &cwd_live_str).await,
        Some(false)
    );

    // 读入口 4：侧栏 list（merge_sidebar_instances）
    let mut sidebar = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
    ag.merge_sidebar_instances(&mut sidebar, None).await;
    let live_row = sidebar["recent"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == tid_live)
        .expect("侧栏应包含活跃会话");
    assert_eq!(live_row["capabilities"]["goalComposer"], false);

    // 读入口 5：command_names().escape
    assert_eq!(
        ag.command_names()
            .await
            .escape("立即 /deploy_now 生效")
            .as_deref(),
        Some("立即 `/deploy_now` 生效")
    );

    // 侧边挂载初始命令（与 sides.rs 同入口）同步写入可信 meta 并在读入口生效。
    let side_epoch = ag.current_command_epoch(&inst_id);
    assert!(
        ag.record_workspace_command_catalog(
            &cfg,
            &cwd_side_str,
            side_epoch,
            Some("1.9.0".into()),
            vec![json!({ "name": "side_fresh", "command": "side_fresh" })],
            false,
        )
        .await
    );
    assert_eq!(
        ag.cached_goal_support(&cfg, &cwd_side_str).await,
        Some(false)
    );
    assert_eq!(
        ag.command_names().await.escape("用 /side_fresh").as_deref(),
        Some("用 `/side_fresh`")
    );

    // 2) 在途探测/挂载采样 start_cmd_epoch 后并发发生失效，以及旧代次宿主 / Draining 宿主迟到尾帧均被严格拦截。
    let stale_epoch = ag.current_command_epoch(&inst_id);
    ag.invalidate_instance_command_caches(&inst_id).await;
    assert!(
        !ag.record_workspace_command_catalog(
            &cfg,
            &cwd_live_str,
            stale_epoch,
            Some("1.9.0".into()),
            vec![json!({ "name": "ghost_inflight", "command": "ghost_inflight" })],
            true,
        )
        .await,
        "失效前采样的在途 start_cmd_epoch 绝不得写回污染缓存"
    );
    assert!(ag.command_names().await.escape("/ghost_inflight").is_none());

    // 失效前已绑定在 runtimes 表中的旧代次运行时发迟到 available_commands_update 尾帧必须被拦截。
    ag.handle_session_update_for_runtime(
        &tid_live,
        Some(&fresh_rt),
        &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [{ "name": "old_epoch_tail", "description": "stale" }]
        }),
    )
    .await;
    assert!(ag.command_names().await.escape("/old_epoch_tail").is_none());

    // 构造挂入共享池的宿主，经 notify_skills_changed 标为 Draining 后，其迟到尾帧必须被严格拦截。
    let host_key = acp_pool::HostKey::new(&cfg, &cwd_live_str, false, None, None);
    let (res, _) = ag
        .acp_pool
        .acquire_or_spawn(
            host_key.clone(),
            None,
            Some(acp_pool::ReadyHostBundle {
                key: host_key,
                client: acp::AcpClient::test_closed_writer(),
                init: json!({ "agentInfo": { "version": "1.9.0" } }),
                auth: json!(null),
                gemini_root: None,
                account: None,
            }),
            || async { unreachable!("测试直接提供预热宿主") },
        )
        .await
        .unwrap();
    let attached = res
        .host()
        .client
        .attach_session("44444444-4444-4444-8444-444444444444");
    let draining_host = res.commit_with_token(
        "44444444-4444-4444-8444-444444444444",
        &tid_live,
        attached.attach_token,
    );
    let draining_rt = Arc::new(ActiveRuntime {
        client: draining_host.client.clone(),
        host: Some(draining_host),
        attach_token: attached.attach_token,
        order: attached.order,
        last_activity_ms: attached.last_activity_ms,
        native_session_id: "44444444-4444-4444-8444-444444444444".into(),
        receipt_source: None,
        initialize_result: json!({ "agentInfo": { "version": "1.9.0" } }),
        supports_image: false,
        supports_audio: false,
        supports_embedded_context: false,
        supports_steering: true,
        dangerously_skip_permissions: false,
        active_acp_mode: std::sync::RwLock::new("default".into()),
    });
    ag.runtimes
        .lock()
        .await
        .insert(tid_live.clone(), draining_rt.clone());
    ag.notify_skills_changed().await;
    assert!(draining_rt.is_host_draining_or_closing());
    ag.handle_session_update_for_runtime(
        &tid_live,
        Some(&draining_rt),
        &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [{ "name": "draining_ghost", "description": "stale" }]
        }),
    )
    .await;
    assert!(ag.command_names().await.escape("/draining_ghost").is_none());
    assert_eq!(ag.cached_goal_support(&cfg, &cwd_live_str).await, None);

    // 3) 复验 F2 + F3：过期模型 SWR 态下 `models_in` 必须优先命中活跃工作区推送（同屏一致），
    //    且已登出态 `models_in` 绝不泄露旧账号 `goal: true`；重启冷态外部换号/登出不泄露旧账号命令，同账号冷启 `command_names` 补读磁盘。
    seed_opt061_persisted_catalog(
        &ag, &inst_id, &models, &base_cmds, "1.9.0", scope_hash, true,
    );
    ag.catalog_store.hard_invalidate(&inst_id).await;
    seed_opt061_persisted_catalog(
        &ag, &inst_id, &models, &base_cmds, "1.9.0", scope_hash, true,
    );
    let swr_epoch = ag.current_command_epoch(&inst_id);
    assert!(
        ag.record_workspace_command_catalog(
            &cfg,
            &cwd_live_str,
            swr_epoch,
            Some("1.9.0".into()),
            vec![json!({ "name": "swr_live", "command": "swr_live" })],
            false,
        )
        .await
    );
    let models_swr = ag
        .models_in(cfg.clone(), &cwd_live_str, false)
        .await
        .unwrap();
    assert_eq!(
        models_swr["nativeCapabilities"]["goal"], false,
        "过期 SWR 态 models_in 必须优先采用当前工作区活跃推送的 supports_goal=false"
    );
    // 已登出态 models_in 绝不泄露旧账号 supports_native_goal=true。
    let _ = ag
        .observe_quota_identity_detailed(&cfg, Some((acc.scope.as_str(), None, None, true)), false)
        .await;
    let models_signed_out = ag
        .models_in(cfg.clone(), &cwd_side_str, false)
        .await
        .unwrap();
    assert_ne!(
        models_signed_out["nativeCapabilities"]["goal"],
        json!(true),
        "已登出态 models_in 绝不得泄露旧账号 supports_native_goal=true"
    );

    // 冷重启无预热态验证：① 同账号直接调 command_names() 从磁盘补读动态命令；② 停机期间已登出重启绝不经 restore/list/command_names 泄露。
    let dir_cold = tempfile::tempdir().unwrap();
    let ag_seed = Antigravity::open_for_test(dir_cold.path()).unwrap();
    let cold_gemini = dir_cold.path().join("gemini-cold");
    std::fs::create_dir_all(&cold_gemini).unwrap();
    *ag_seed.test_gemini_root.lock().unwrap() = Some(cold_gemini.clone());
    let cold_cfg = missing_agy_env_config(dir_cold.path());
    let cold_inst = cold_cfg.instance_id();
    let cold_acc = ag_seed.quota_identity(&cold_cfg).await;
    let cold_hash = Antigravity::hash_account_scope(&cold_acc.scope);
    let acct_a_cmds = vec![
        json!({ "name": "acct_a_only", "command": "acct_a_only" }),
        json!({ "name": "goal", "command": "goal" }),
    ];
    seed_opt061_persisted_catalog(
        &ag_seed,
        &cold_inst,
        &models,
        &acct_a_cmds,
        "1.9.0",
        cold_hash,
        false,
    );
    {
        let mut saved = ag_seed.saved.lock().await;
        let mut conv = test_conversation(
            "antigravity-cold-1",
            "55555555-5555-4555-8555-555555555555",
            cold_cfg.clone(),
        );
        conv.cwd = cwd_side_str.clone();
        saved
            .conversations
            .insert("antigravity-cold-1".into(), conv);
        ag_seed.persist_locked(&mut saved, None).await.unwrap();
    }
    drop(ag_seed);

    let ag_cold_same = Antigravity::open_for_test(dir_cold.path()).unwrap();
    *ag_cold_same.test_gemini_root.lock().unwrap() = Some(cold_gemini.clone());
    assert_eq!(
        ag_cold_same
            .command_names()
            .await
            .escape("跑 /acct_a_only")
            .as_deref(),
        Some("跑 `/acct_a_only`"),
        "冷启未预热态下同账号调用 command_names() 必须从磁盘补读持久化命令"
    );
    let _ = ag_cold_same
        .observe_quota_identity_detailed(
            &cold_cfg,
            Some((cold_acc.scope.as_str(), None, None, true)),
            false,
        )
        .await;
    seed_opt061_persisted_catalog(
        &ag_cold_same,
        &cold_inst,
        &models,
        &acct_a_cmds,
        "1.9.0",
        cold_hash,
        false,
    );
    drop(ag_cold_same);
    let ag_cold_out = Antigravity::open_for_test(dir_cold.path()).unwrap();
    *ag_cold_out.test_gemini_root.lock().unwrap() = Some(cold_gemini);
    let _ = ag_cold_out.restore_catalog_from_disk(&cold_cfg).await;
    assert!(
        ag_cold_out
            .command_names()
            .await
            .escape("/acct_a_only")
            .is_none(),
        "冷重启已登出态绝不得通过 restore_catalog_from_disk 或 command_names 泄露旧账号命令"
    );
    let mut cold_sb = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
    ag_cold_out
        .merge_sidebar_instances(&mut cold_sb, None)
        .await;
    let cold_row = cold_sb["recent"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "antigravity-cold-1")
        .unwrap();
    assert_ne!(cold_row["capabilities"]["goalComposer"], json!(true));
    let mut light_sb = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
    ag_cold_out
        .merge_sidebar_instances_lightweight(&mut light_sb, None)
        .await;
    assert!(!light_sb["recent"].as_array().unwrap().is_empty());

    // 4) 复验 F1 + Carbon #5：真实 `bind_session_on_host -> PendingRuntimeMount::install` 在外部 CLI 版本升级
    //    （1.9.0 -> 2.0.0）触发 `prev_version_mismatch` 失效后，必须同步推进本挂载 command_epoch，
    //    确保新版本宿主初始命令与后续运行期 `available_commands_update` 均即时生效而非被永久自锁。
    let dir_up = tempfile::tempdir().unwrap();
    let ag_up = Antigravity::open_for_test(dir_up.path()).unwrap();
    let up_cfg = missing_agy_env_config(dir_up.path());
    let up_inst = up_cfg.instance_id();
    let up_acc = ag_up.quota_identity(&up_cfg).await;
    let up_hash = Antigravity::hash_account_scope(&up_acc.scope);
    seed_opt061_persisted_catalog(
        &ag_up, &up_inst, &models, &base_cmds, "1.9.0", up_hash, false,
    );
    let _ = ag_up.restore_catalog_from_disk(&up_cfg).await;
    let up_tid = "antigravity-must2-upgrade".to_owned();
    let up_conv = {
        let mut saved = ag_up.saved.lock().await;
        let mut conv = test_conversation(&up_tid, "", up_cfg.clone());
        conv.cwd = cwd_live_str.clone();
        saved.conversations.insert(up_tid.clone(), conv.clone());
        ag_up.persist_locked(&mut saved, None).await.unwrap();
        conv
    };
    let upgrade_script = r#"require('readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);
        if(q.method==='session/new'){
            console.log(JSON.stringify({method:'session/update',params:{sessionId:'66666666-6666-4666-8666-666666666666',update:{sessionUpdate:'available_commands_update',availableCommands:[{name:'v2_initial_cmd',description:'v2'}]}}}));
            console.log(JSON.stringify({id:q.id,result:{sessionId:'66666666-6666-4666-8666-666666666666',models:{availableModels:[{modelId:'gemini-4-neon',name:'Neon'}],currentModelId:'gemini-4-neon'}}}));
            return;
        }
        if(q.id!==undefined){console.log(JSON.stringify({id:q.id,result:{}}));}});"#;
    let up_host_key = acp_pool::HostKey::new(&up_cfg, &cwd_live_str, false, None, None);
    let (up_client, up_res) =
        spawn_test_mock_pool_host(&ag_up, up_host_key, upgrade_script, "2.0.0", up_acc.clone())
            .await;
    let up_mount = ag_up
        .bind_session_on_host(
            up_res,
            &cwd_live_str,
            &up_conv,
            true,
            true,
            runtime_host::RuntimeBindEpochs {
                version_epoch_before: ag_up
                    .quota_version_epoch
                    .load(std::sync::atomic::Ordering::Acquire),
                command_epoch_before: ag_up.current_command_epoch(&up_inst),
            },
        )
        .await
        .expect("2.0.0 宿主挂载应成功");
    let up_rt = up_mount
        .install(&ag_up, up_tid.clone(), &up_inst, Vec::new(), true)
        .await;
    assert_eq!(
        ag_up
            .command_names()
            .await
            .escape("执行 /v2_initial_cmd")
            .as_deref(),
        Some("执行 `/v2_initial_cmd`"),
        "外部 CLI 升级触发 prev_version_mismatch 后，新 2.0.0 宿主初始命令绝不得被旧代次自锁丢弃"
    );
    ag_up
        .handle_session_update_for_runtime(
            &up_tid,
            Some(&up_rt),
            &json!({
                "sessionUpdate": "available_commands_update",
                "availableCommands": [{ "name": "v2_live_cmd", "description": "v2 live" }]
            }),
        )
        .await;
    assert_eq!(
        ag_up
            .command_names()
            .await
            .escape("执行 /v2_live_cmd")
            .as_deref(),
        Some("执行 `/v2_live_cmd`"),
        "新 2.0.0 宿主运行期 available_commands_update 绝不得被旧代次永久拦截"
    );
    up_client.close().await;
}

#[test]
fn opt061_must3_workspace_goal_skill_single_source_edge_cases() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = missing_agy_env_config(dir.path());
    let gemini_root = dir.path().join("gemini-root");
    std::fs::create_dir_all(&gemini_root).unwrap();

    let eval_case = |ws_name: &str, files: &[(&str, &str)]| -> bool {
        let ws = dir.path().join(ws_name);
        for (rel, body) in files {
            let full = ws.join(rel);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, body).unwrap();
        }
        Antigravity::workspace_has_custom_goal_skill_sync(
            &cfg,
            &ws.to_string_lossy(),
            Some(&gemini_root),
        )
    };

    // ① 非 goal 技能多行 description 块含 "..." 与缩进 "  name: goal" 绝不假阳性关闭原生 /goal。
    assert!(!eval_case(
        "ws-false-pos",
        &[(
            ".agents/skills/helper/SKILL.md",
            "---\nname: helper\ndescription: |\n  ...\n  name: goal\n---\nbody\n",
        )],
    ));

    // ② goal/SKILL.md 无顶层 name: 但缩进块含 "  name: demo" 时必须回退目录名 "goal" 正确遮蔽。
    assert!(eval_case(
        "ws-fallback-dir",
        &[(
            ".gemini/skills/goal/SKILL.md",
            "---\ndescription: |\n  nested example:\n  name: demo\n---\nbody\n",
        )],
    ));

    // ③a 大写 V1.0.0+build1 与多行描述含 "..." 后接顶层 name: goal 必须 100% 命中遮蔽。
    assert!(eval_case(
        "ws-upper-semver",
        &[(
            ".agent/skills/pkg/V1.0.0+build1/SKILL.md",
            "---\ndescription: |\n  line 1\n  ...\nname: goal\n---\nbody\n",
        )],
    ));

    // ③b 多段预发布版本共存：1.0.0-alpha.1 与 1.0.0-rc.2 双向对照验证选中最高 rc.2。
    assert!(eval_case(
        "ws-pre-hit",
        &[
            (
                ".agents/skills/pkg/1.0.0-alpha.1/SKILL.md",
                "---\nname: other\n---\n",
            ),
            (
                ".agents/skills/pkg/1.0.0-rc.2/SKILL.md",
                "---\nname: goal\n---\n",
            ),
        ],
    ));
    assert!(!eval_case(
        "ws-pre-miss",
        &[
            (
                ".agents/skills/pkg/1.0.0-alpha.1/SKILL.md",
                "---\nname: goal\n---\n",
            ),
            (
                ".agents/skills/pkg/1.0.0-rc.2/SKILL.md",
                "---\nname: other\n---\n",
            ),
        ],
    ));

    // ③c 非法前导零 01.0.0 必须拒绝（与 parse_skill_semver 一致）。
    assert!(!eval_case(
        "ws-leading-zero",
        &[(
            ".agents/skills/pkg/01.0.0/SKILL.md",
            "---\nname: goal\n---\n"
        )],
    ));

    // ④ 超 64 KiB 的异常大 SKILL.md 必须与 local_store 一致安全跳过。
    let oversized_body = format!("---\nname: goal\n---\n{}\n", "A".repeat(65 * 1024));
    assert!(!eval_case(
        "ws-oversized",
        &[(".agents/skills/goal/SKILL.md", &oversized_body)],
    ));

    // ⑤ 复验 Neon P4 + Carbon #6：WSL UNC 双路径大小写敏感判定（任一为 WSL UNC 即走大小写敏感）与相对路径拒绝。
    let local_win = Path::new(r"C:\Users\tester\proj");
    for unc in [
        r"\\wsl.localhost\Ubuntu\home\tester\proj",
        r"\\wsl$\Ubuntu\home\tester\proj",
        r"\\?\UNC\wsl.localhost\Ubuntu\home\tester\proj",
    ] {
        let unc_path = Path::new(unc);
        assert!(
            !local_store::exclude_case_insensitive_for(None, Some(unc_path)),
            "gemini_root 为 None 且 workspace_root 为 WSL UNC({unc}) 时必须大小写敏感"
        );
        assert!(
            !local_store::exclude_case_insensitive_for(Some(local_win), Some(unc_path)),
            "workspace_root 为 WSL UNC({unc}) 时必须大小写敏感"
        );
        assert!(
            !local_store::exclude_case_insensitive_for(Some(unc_path), Some(local_win)),
            "gemini_root 为 WSL UNC({unc}) 时必须大小写敏感"
        );
    }
    assert_eq!(
        local_store::exclude_case_insensitive_for(Some(local_win), Some(local_win)),
        cfg!(windows),
        "纯本机路径应按宿主机平台规则判定大小写敏感度"
    );
    assert!(
        !local_store::workspace_has_custom_goal_skill(
            Path::new("relative-workspace"),
            Some(&gemini_root),
        ),
        "非绝对路径 workspace_root 必须与 collect_skill_scan_dirs 一致直接返回 false"
    );
}

async fn spawn_test_mock_pool_host(
    ag: &Antigravity,
    host_key: acp_pool::HostKey,
    script: &str,
    version: &str,
    account: quota_identity::Identity,
) -> (Arc<acp::AcpClient>, acp_pool::HostSlotReservation) {
    let mut cmd = crate::process::hidden_tokio_command("node");
    cmd.args(["-e", script])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let client = acp::AcpClient::spawn_command_multiplexed(cmd)
        .await
        .unwrap();
    let (res, _) = ag
        .acp_pool
        .acquire_or_spawn(
            host_key.clone(),
            None,
            Some(acp_pool::ReadyHostBundle {
                key: host_key,
                client: client.clone(),
                init: json!({ "agentInfo": { "version": version } }),
                auth: json!(null),
                gemini_root: None,
                account: Some(account),
            }),
            || async { unreachable!("测试直接提供模拟宿主") },
        )
        .await
        .unwrap();
    (client, res)
}

async fn persist_test_conv_with_goal(
    svc: &Antigravity,
    tid: &str,
    nid: &str,
    cfg: &EnvConfig,
    cwd: &str,
    saved_goal: Option<bool>,
) -> Conversation {
    let mut saved = svc.saved.lock().await;
    let conv = saved.conversations.entry(tid.into()).or_insert_with(|| {
        let mut c = test_conversation(tid, nid, cfg.clone());
        c.cwd = cwd.to_owned();
        c
    });
    conv.supports_native_goal = saved_goal;
    let cloned = conv.clone();
    svc.persist_locked(&mut saved, None).await.unwrap();
    cloned
}

async fn query_sidebar_goal_composer(svc: &Antigravity, tid: &str, lightweight: bool) -> Value {
    let mut sb = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
    if lightweight {
        svc.merge_sidebar_instances_lightweight(&mut sb, None).await;
    } else {
        svc.merge_sidebar_instances(&mut sb, None).await;
    }
    sb["recent"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == tid)
        .unwrap()["capabilities"]["goalComposer"]
        .clone()
}

async fn push_runtime_command_and_escape(
    ag: &Antigravity,
    tid: &str,
    rt: &Arc<ActiveRuntime>,
    cmd_name: &str,
) -> Option<String> {
    ag.handle_session_update_for_runtime(
        tid,
        Some(rt),
        &json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [{ "name": cmd_name, "description": cmd_name }]
        }),
    )
    .await;
    ag.command_names()
        .await
        .escape(&format!("执行 /{cmd_name}"))
}

async fn init_r3_seeded_env(
    ws_name: &str,
    cmds: &[Value],
    version: &str,
) -> (
    tempfile::TempDir,
    Arc<Antigravity>,
    PathBuf,
    EnvConfig,
    String,
    PathBuf,
    String,
    quota_identity::Identity,
) {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let gemini_root = dir.path().join("gemini-root");
    std::fs::create_dir_all(&gemini_root).unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let cfg = missing_agy_env_config(dir.path());
    let inst_id = cfg.instance_id();
    let ws = dir.path().join(ws_name);
    std::fs::create_dir_all(&ws).unwrap();
    let ws_str = ws.to_string_lossy().into_owned();
    let acc = ag.quota_identity(&cfg).await;
    let scope_hash = Antigravity::hash_account_scope(&acc.scope);
    let models = json!({
        "data": [{ "id": "gemini-4-neon", "displayName": "Neon" }],
        "defaultModel": "gemini-4-neon"
    });
    seed_opt061_persisted_catalog(&ag, &inst_id, &models, cmds, version, scope_hash, false);
    let _ = ag.restore_catalog_from_disk(&cfg).await;
    (dir, ag, gemini_root, cfg, inst_id, ws, ws_str, acc)
}

async fn detail_goal_composer(svc: &Arc<Antigravity>, tid: &str) -> Value {
    svc.detail_authorized(tid, None).await.unwrap()["thread"]["capabilities"]["goalComposer"]
        .clone()
}

#[tokio::test]
async fn opt061_r3_must2_saved_goal_override_and_signed_out_no_leak() {
    let goal_cmds = vec![
        json!({ "name": "goal", "description": "native goal" }),
        json!({ "name": "plan", "description": "plan" }),
    ];
    let (dir, ag, gemini_root, cfg, inst_id, ws, ws_str, _) =
        init_r3_seeded_env("ws-clean", &goal_cmds, "2.0.0").await;
    let tid = "antigravity-r3-must2-conv";
    let nid = "77777777-7777-4777-8777-777777777771";
    let _ = persist_test_conv_with_goal(&ag, tid, nid, &cfg, &ws_str, Some(true)).await;

    // ① 实时活跃推送将工作区目录更新为 supports_native_goal = false 时，全入口压过历史落盘 Some(true)。
    let cur_epoch = ag.current_command_epoch(&inst_id);
    assert!(
        ag.record_workspace_command_catalog(
            &cfg,
            &ws_str,
            cur_epoch,
            Some("2.0.0".into()),
            vec![json!({ "name": "plan", "description": "plan only" })],
            false,
        )
        .await
    );
    assert_eq!(detail_goal_composer(&ag, tid).await, json!(false));
    assert_eq!(
        query_sidebar_goal_composer(&ag, tid, false).await,
        json!(false)
    );
    assert_eq!(
        ag.skills_in(cfg.clone(), &ws_str, false).await.unwrap()["nativeCapabilities"]["goal"],
        json!(false)
    );
    assert_eq!(
        ag.models_in(cfg.clone(), &ws_str, false).await.unwrap()["nativeCapabilities"]["goal"],
        json!(false)
    );
    assert!(!ag.native_goal_supported(&cfg, &ws_str, Some(true)).await);

    // ①b 复验 Carbon #1：清空内存 instance_command_catalogs 后，切到干净 cwd_b 与空 cwd 调用 models_in，
    //    必须补读磁盘实例快照返回 true，绝不被 cwd_a 的工作区级 Some(false) 跨目录污染。
    ag.instance_command_catalogs.lock().await.remove(&inst_id);
    let ws_b = dir.path().join("ws-clean-b");
    std::fs::create_dir_all(&ws_b).unwrap();
    let ws_b_str = ws_b.to_string_lossy().into_owned();
    assert_eq!(
        ag.models_in(cfg.clone(), &ws_b_str, false).await.unwrap()["nativeCapabilities"]["goal"],
        json!(true),
        "models_in 在干净工作区必须补读磁盘实例快照，绝不得借用其他 cwd 的 false"
    );
    assert_eq!(
        ag.models_in(cfg.clone(), "", false).await.unwrap()["nativeCapabilities"]["goal"],
        json!(true),
        "设置页空 cwd 调用 models_in 绝不得被业务工作区的 false 跨目录污染"
    );

    // ③ 消除同响应 2s 缓存撕裂：盘上新增 .agents/skills/goal/SKILL.md 后紧随 skills_in 当次即返 goal: false。
    let _ = ag
        .record_workspace_command_catalog(
            &cfg,
            &ws_str,
            ag.current_command_epoch(&inst_id),
            Some("2.0.0".into()),
            goal_cmds,
            true,
        )
        .await;
    assert_eq!(
        ag.skills_in(cfg.clone(), &ws_str, false).await.unwrap()["nativeCapabilities"]["goal"],
        json!(true)
    );
    let custom_goal_file = ws.join(".agents/skills/goal/SKILL.md");
    std::fs::create_dir_all(custom_goal_file.parent().unwrap()).unwrap();
    std::fs::write(
        &custom_goal_file,
        "---\nname: goal\ndescription: custom\n---\n",
    )
    .unwrap();
    let skills_after_add = ag.skills_in(cfg.clone(), &ws_str, false).await.unwrap();
    assert_eq!(skills_after_add["nativeCapabilities"]["goal"], json!(false));
    std::fs::remove_dir_all(ws.join(".agents")).unwrap();
    let skills_after_remove = ag.skills_in(cfg.clone(), &ws_str, false).await.unwrap();
    assert_eq!(
        skills_after_remove["nativeCapabilities"]["goal"],
        json!(true),
        "删除自定义 goal 技能后紧随 skills_in 必须当次即恢复 goal: true，不得残留 2s 旧缓存"
    );

    // ②a 版本失效与外部换号均须清掉并落盘受影响会话陈旧 supports_native_goal，重启后也绝不复活 true（复验 Neon P2 / Carbon #4）。
    let _ = persist_test_conv_with_goal(&ag, tid, nid, &cfg, &ws_str, Some(true)).await;
    ag.invalidate_version_caches(&inst_id).await;
    assert_eq!(
        ag.conversation(tid).await.unwrap().supports_native_goal,
        None
    );
    assert_ne!(detail_goal_composer(&ag, tid).await, json!(true));
    assert_ne!(
        query_sidebar_goal_composer(&ag, tid, false).await,
        json!(true)
    );
    assert!(!ag.native_goal_supported(&cfg, &ws_str, None).await);
    {
        let ag_reopen = Antigravity::open_for_test(dir.path()).unwrap();
        *ag_reopen.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
        assert_eq!(
            ag_reopen
                .conversation(tid)
                .await
                .unwrap()
                .supports_native_goal,
            None,
            "invalidate_version_caches 清零 supports_native_goal 必须持久化，重启后不得从 harness.db 复活 Some(true)"
        );
        assert_ne!(detail_goal_composer(&ag_reopen, tid).await, json!(true));
    }

    let cur_acc = ag.quota_identity(&cfg).await;
    let out_a = ag
        .observe_quota_identity_detailed(
            &cfg,
            Some((
                cur_acc.scope.as_str(),
                Some("a@example.com".into()),
                None,
                false,
            )),
            false,
        )
        .await;
    let _ = persist_test_conv_with_goal(&ag, tid, nid, &cfg, &ws_str, Some(true)).await;
    let out_b = ag
        .observe_quota_identity_detailed(
            &cfg,
            Some((
                out_a.account.scope.as_str(),
                Some("b@example.com".into()),
                None,
                false,
            )),
            false,
        )
        .await;
    assert_ne!(out_b.account.scope, out_a.account.scope);
    assert_eq!(
        ag.conversation(tid).await.unwrap().supports_native_goal,
        None
    );
    assert_ne!(detail_goal_composer(&ag, tid).await, json!(true));

    // ②b 运行期登出（含曾落盘 Some(true)）：detail / 侧栏（完整+轻量）/ native_goal_supported 一律 false。
    let _ = persist_test_conv_with_goal(&ag, tid, nid, &cfg, &ws_str, Some(true)).await;
    let _ = ag
        .observe_quota_identity_detailed(
            &cfg,
            Some((out_b.account.scope.as_str(), None, None, true)),
            false,
        )
        .await;
    assert_eq!(detail_goal_composer(&ag, tid).await, json!(false));
    assert_eq!(
        query_sidebar_goal_composer(&ag, tid, false).await,
        json!(false)
    );
    assert_eq!(
        query_sidebar_goal_composer(&ag, tid, true).await,
        json!(false)
    );
    assert!(!ag.native_goal_supported(&cfg, &ws_str, Some(true)).await);

    // ②c 停机期外部登出后冷重启（盘上会话仍留存 supports_native_goal = Some(true)）：绝不泄露 true。
    let _ = persist_test_conv_with_goal(&ag, tid, nid, &cfg, &ws_str, Some(true)).await;
    std::fs::write(
        gemini_root.join("google_accounts.json"),
        json!({ "active": null, "old": ["a@example.com"] }).to_string(),
    )
    .unwrap();
    drop(ag);

    let ag_restarted = Antigravity::open_for_test(dir.path()).unwrap();
    *ag_restarted.test_gemini_root.lock().unwrap() = Some(gemini_root);
    assert_eq!(detail_goal_composer(&ag_restarted, tid).await, json!(false));
    assert_eq!(
        query_sidebar_goal_composer(&ag_restarted, tid, false).await,
        json!(false)
    );
    assert!(
        !ag_restarted
            .native_goal_supported(&cfg, &ws_str, Some(true))
            .await
    );
}

#[tokio::test]
async fn opt061_r3_must3_upgrade_concurrent_reuse_and_fork_no_self_lock() {
    let (_dir, ag, _, cfg, inst_id, _, ws_str, acc) = init_r3_seeded_env(
        "ws-upgrade",
        &[json!({ "name": "v1_old", "description": "v1" })],
        "1.9.0",
    )
    .await;

    let epoch_before = ag.current_command_epoch(&inst_id);
    let epochs = runtime_host::RuntimeBindEpochs {
        version_epoch_before: ag
            .quota_version_epoch
            .load(std::sync::atomic::Ordering::Acquire),
        command_epoch_before: epoch_before,
    };
    let v2_script = r#"require('readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);
        if(q.method==='session/new'){globalThis.n=(globalThis.n||0)+1;
            const sid='88888888-8888-4888-8888-00000000000'+globalThis.n;
            const cmdName=globalThis.n===1?'v2_s1_init':'v2_s2_init';
            console.log(JSON.stringify({method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'available_commands_update',availableCommands:[{name:cmdName,description:'v2'}]}}}));
            console.log(JSON.stringify({id:q.id,result:{sessionId:sid,models:{availableModels:[{modelId:'gemini-4-neon',name:'Neon'}],currentModelId:'gemini-4-neon'}}}));
            return;}
        if(q.id!==undefined){console.log(JSON.stringify({id:q.id,result:{}}));}});"#;
    let v1_script = r#"require('readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);
        if(q.method==='session/new'){console.log(JSON.stringify({id:q.id,result:{sessionId:'88888888-8888-4888-8888-000000000099'}}));return;}
        if(q.id!==undefined){console.log(JSON.stringify({id:q.id,result:{}}));}});"#;

    let host_key_v2 = acp_pool::HostKey::new(&cfg, &ws_str, false, None, None);
    let host_key_v1 = acp_pool::HostKey::new(&cfg, &ws_str, true, None, None);
    let acc_clone = acc.clone();
    let (v2_client, res_s1) =
        spawn_test_mock_pool_host(&ag, host_key_v2.clone(), v2_script, "2.0.0", acc.clone()).await;
    let (v1_client, res_v1) =
        spawn_test_mock_pool_host(&ag, host_key_v1, v1_script, "1.9.0", acc).await;

    let c_v1 = persist_test_conv_with_goal(&ag, "antigravity-r3-v1", "", &cfg, &ws_str, None).await;
    let c_s1 = persist_test_conv_with_goal(&ag, "antigravity-r3-s1", "", &cfg, &ws_str, None).await;
    let c_s2 = persist_test_conv_with_goal(&ag, "antigravity-r3-s2", "", &cfg, &ws_str, None).await;
    let _ = persist_test_conv_with_goal(&ag, "antigravity-r3-s3", "", &cfg, &ws_str, None).await;

    // 0) 旧 1.9.0 宿主在升级前挂载；1) S1 在 2.0.0 共享宿主上触发 1.9.0 -> 2.0.0 版本升级失效。
    let rt_v1 = ag
        .bind_session_on_host(res_v1, &ws_str, &c_v1, true, false, epochs)
        .await
        .unwrap()
        .install(&ag, c_v1.id.clone(), &inst_id, Vec::new(), true)
        .await;
    let _rt_s1 = ag
        .bind_session_on_host(res_s1, &ws_str, &c_s1, true, true, epochs)
        .await
        .unwrap()
        .install(&ag, c_s1.id.clone(), &inst_id, Vec::new(), true)
        .await;
    assert!(ag.current_command_epoch(&inst_id) > epoch_before);

    // 2) S2 持同一前置 epoch_before 复用同一 2.0.0 共享宿主（cold_start=false）：初始命令与运行期更新均生效。
    let (res_s2, cold_s2) = ag
        .acp_pool
        .acquire_or_spawn(host_key_v2.clone(), None, None, || async {
            unreachable!("S2 必须复用 2.0.0 共享宿主")
        })
        .await
        .unwrap();
    assert!(!cold_s2);
    let rt_s2 = ag
        .bind_session_on_host(res_s2, &ws_str, &c_s2, true, false, epochs)
        .await
        .unwrap()
        .install(&ag, c_s2.id.clone(), &inst_id, Vec::new(), true)
        .await;
    assert_eq!(
        ag.command_names()
            .await
            .escape("执行 /v2_s2_init")
            .as_deref(),
        Some("执行 `/v2_s2_init`")
    );
    assert_eq!(
        push_runtime_command_and_escape(&ag, &c_s2.id, &rt_s2, "v2_s2_live")
            .await
            .as_deref(),
        Some("执行 `/v2_s2_live`")
    );

    // 3) S3 在同一 2.0.0 宿主上经 commit_forked_session_mount 挂载（仍传入前置 epoch_before）：同样不自锁。
    let (res_s3, _) = ag
        .acp_pool
        .acquire_or_spawn(host_key_v2, None, None, || async { unreachable!() })
        .await
        .unwrap();
    let mut m_s3 = ag
        .commit_forked_session_mount(runtime_host::ForkedSessionMountRequest {
            reservation: res_s3,
            config: &cfg,
            new_native_id: "88888888-8888-4888-8888-000000000003".into(),
            new_id: "antigravity-r3-s3",
            setup: json!({}),
            startup_lease: None,
            command_epoch_before: epoch_before,
        })
        .await;
    m_s3.initial_commands = Some((
        vec![json!({ "name": "v2_s3_fork", "description": "fork" })],
        true,
    ));
    let rt_s3 = m_s3
        .install(&ag, "antigravity-r3-s3".into(), &inst_id, Vec::new(), true)
        .await;
    assert_eq!(
        ag.command_names()
            .await
            .escape("执行 /v2_s3_fork")
            .as_deref(),
        Some("执行 `/v2_s3_fork`")
    );
    assert_eq!(
        push_runtime_command_and_escape(&ag, "antigravity-r3-s3", &rt_s3, "v2_s3_live")
            .await
            .as_deref(),
        Some("执行 `/v2_s3_live`")
    );

    // 4) 旧 1.9.0 宿主迟到尾帧、预热旧 1.9.0 宿主复用（Neon P1）、并发版本探测写回（Helium R-01）与非版本失效拦截校验。
    assert!(
        push_runtime_command_and_escape(&ag, &c_v1.id, &rt_v1, "v1_stale_tail")
            .await
            .is_none()
    );
    assert_eq!(
        ag.resolve_probe_command_commit_epoch(&inst_id, epoch_before, Some("2.0.0")),
        Some(ag.current_command_epoch(&inst_id)),
        "并发版本升级到同一 2.0.0 时，probe_catalog 探测到 2.0.0 命令必须对齐最新代次放行"
    );
    assert_eq!(
        ag.resolve_probe_command_commit_epoch(&inst_id, epoch_before, Some("1.9.0")),
        None,
        "并发版本升级后旧 1.9.0 探测必须被拒绝"
    );
    // 复验 Neon P1：模拟 warm_host_for_conversation 在升级前（epoch_before）预热冷启的 1.9.0 宿主，
    // 升级至 2.0.0 后被复用挂载即使未走 cold_start 也必须因真实 spawn 诞生代次与版本冲突被严格拦截。
    let warm_key_v1 = acp_pool::HostKey::new(&cfg, &format!("{ws_str}-warm"), false, None, None);
    let (warm_v1_client, warm_v1_res) =
        spawn_test_mock_pool_host(&ag, warm_key_v1, v1_script, "1.9.0", acc_clone.clone()).await;
    ag.record_spawned_client_epoch(&warm_v1_client, epoch_before);
    let c_warm =
        persist_test_conv_with_goal(&ag, "antigravity-r3-warm-v1", "", &cfg, &ws_str, None).await;
    let rt_warm_v1 = ag
        .bind_session_on_host(
            warm_v1_res,
            &ws_str,
            &c_warm,
            true,
            false,
            runtime_host::RuntimeBindEpochs {
                version_epoch_before: epochs.version_epoch_before,
                command_epoch_before: ag.current_command_epoch(&inst_id),
            },
        )
        .await
        .unwrap()
        .install(&ag, c_warm.id.clone(), &inst_id, Vec::new(), true)
        .await;
    assert!(
        push_runtime_command_and_escape(&ag, &c_warm.id, &rt_warm_v1, "v1_warm_escaped")
            .await
            .is_none(),
        "升级前预热的旧 1.9.0 宿主在升级后复用绝不得逃逸写入旧命令"
    );
    // 复验 Neon P1：独立覆盖未 Draining 宿主命中 `born_epoch < non_ver_floor` 分支（绕过 drain_all_hosts）。
    let non_ver_next = ag
        .command_catalog_epoch
        .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
        + 1;
    ag.instance_command_invalidated_epoch
        .lock()
        .unwrap()
        .insert(inst_id.clone(), non_ver_next);
    ag.instance_non_version_invalidated_epoch
        .lock()
        .unwrap()
        .insert(inst_id.clone(), non_ver_next);
    assert!(!rt_s2.is_host_draining_or_closing());
    assert!(
        push_runtime_command_and_escape(&ag, &c_s2.id, &rt_s2, "v2_blocked_by_non_ver_floor")
            .await
            .is_none(),
        "未 Draining 宿主在非版本失效水线推进后必须独立由 born_epoch < non_ver_floor 拦截"
    );
    ag.notify_skills_changed().await;
    assert!(
        push_runtime_command_and_escape(&ag, &c_s2.id, &rt_s2, "v2_after_non_version_inv")
            .await
            .is_none()
    );

    warm_v1_client.close().await;
    v2_client.close().await;
    v1_client.close().await;
}

fn open_stopped_wsl_agy_for_test(
    distro: &str,
) -> (
    crate::wsl_gateway::wake_policy::TestWslRunningOverride,
    tempfile::TempDir,
    Arc<Antigravity>,
    EnvConfig,
) {
    let guard = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let cfg = EnvConfig {
        distribution: distro.into(),
        user: "elves-test".into(),
        executable: "/usr/local/bin/agy".into(),
    };
    (guard, dir, ag, cfg)
}

#[tokio::test]
async fn opt046_must1_stopped_wsl_agy_models_skills_detail_history_degrade_without_wake() {
    let distro = "opt046-must1-agy-stopped";
    let (_stopped, dir, ag, cfg) = open_stopped_wsl_agy_for_test(distro);
    let tid = "antigravity-must1-stopped";
    let cwd = format!(r"\\wsl.localhost\{distro}\home\elves-test\proj");
    let _conv = persist_test_conv_with_goal(
        &ag,
        tid,
        "00000000-0000-4000-8000-000000000101",
        &cfg,
        &cwd,
        None,
    )
    .await;

    let before_wakes = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let before_blocked =
        crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    // 1) 无缓存停机 WSL：detail / history / session_models(true, true) / skills_in(true) 全部 Ok + wslStopped=true + 0 唤醒。
    let detail = ag.detail_authorized(tid, None).await.unwrap();
    let history = ag
        .history_authorized(&json!({"threadId": tid}), None)
        .await
        .unwrap();
    assert_eq!(detail["ok"], true);
    assert_eq!(history["ok"], true);

    let sm = ag.session_models(tid, true, true).await.unwrap();
    assert_eq!(sm["ok"], true);
    assert_eq!(sm["wslStopped"], true);
    assert_eq!(sm["catalogComplete"], false);

    let sk_err = ag.skills_in(cfg.clone(), &cwd, true).await.unwrap_err();
    assert_eq!(
        sk_err
            .downcast_ref::<crate::ApiError>()
            .map(crate::ApiError::status_code),
        Some(503),
        "无缓存停机 AGY 调用 skills_in 必须返回 503 避免毒化前端缓存"
    );

    // 2) 写入本机 state_dir L2 持久化目录与内置命令后，即使 force=true 也纯本机恢复并标 wslStopped=true，0 唤醒。
    let inst_id = cfg.instance_id();
    let seed_id = ag.update_quota_identity(&cfg, None).await;
    let id_a = ag
        .update_quota_identity(
            &cfg,
            Some((&seed_id.scope, Some("a@example.test".into()), None, false)),
        )
        .await;
    let scope_a_hash = Antigravity::hash_account_scope(&id_a.scope);
    let models = json!({"ok": true, "data": [{"id": "gemini-4-neon", "displayName": "Neon"}]});
    let cmds = vec![json!({"name": "boost", "command": "boost"})];
    seed_opt061_persisted_catalog(&ag, &inst_id, &models, &cmds, "1.9.0", scope_a_hash, false);

    let sm_cached = ag.session_models(tid, true, true).await.unwrap();
    assert_eq!(sm_cached["wslStopped"], true);
    assert_eq!(sm_cached["catalogComplete"], false);
    assert_eq!(sm_cached["data"][0]["id"], "gemini-4-neon");

    let sk_cached = ag.skills_in(cfg.clone(), &cwd, true).await.unwrap();
    assert_eq!(sk_cached["wslStopped"], true);
    assert_eq!(sk_cached["data"][0]["name"], "boost");

    // 2a) 冷重启正向：空内存 quota_identities 下经本机 SQLite account_profiles 校验仍可恢复同账号 A 命令。
    let ag_cold_a = Antigravity::open_for_test(dir.path()).unwrap();
    let sk_cold_a = ag_cold_a.skills_in(cfg.clone(), &cwd, true).await.unwrap();
    assert_eq!(sk_cold_a["wslStopped"], true);
    assert_eq!(sk_cold_a["data"][0]["name"], "boost");

    // 2b) OPT-061 隔离（热内存）：切至账号 B 后停机降级绝不复活账号 A 命令（skills 返 503）；登出后 models 退回空降级。
    {
        let mut identities = ag.quota_identities.lock().await;
        let entry = identities.get_mut(&inst_id).expect("已缓存账号 A 身份");
        entry.scope = "acct-scope-b".into();
        entry.email = Some("b@example.test".into());
    }
    let sk_other_err = ag.skills_in(cfg.clone(), &cwd, true).await.unwrap_err();
    assert_eq!(
        sk_other_err
            .downcast_ref::<crate::ApiError>()
            .map(crate::ApiError::status_code),
        Some(503)
    );

    {
        let mut identities = ag.quota_identities.lock().await;
        identities
            .get_mut(&inst_id)
            .expect("已缓存账号身份")
            .signed_out = true;
    }
    let sm_signed_out = ag.session_models(tid, true, true).await.unwrap();
    assert_eq!(sm_signed_out["wslStopped"], true);
    assert_eq!(sm_signed_out["catalogComplete"], false);
    assert_eq!(sm_signed_out["data"].as_array().map(Vec::len), Some(0));

    // 2c) OPT-061 隔离（冷重启）：空内存 quota_identities 回退纯本机 SQLite，切号 B 不复活旧命令且不污染内存，登出清空 models 且 skills 返 503。
    let id_b = ag_cold_a
        .update_quota_identity(
            &cfg,
            Some((&id_a.scope, Some("b@example.test".into()), None, false)),
        )
        .await;
    assert_ne!(id_b.scope, id_a.scope);
    let ag_cold_b = Antigravity::open_for_test(dir.path()).unwrap();
    let sk_cold_b_err = ag_cold_b
        .skills_in(cfg.clone(), &cwd, true)
        .await
        .unwrap_err();
    assert_eq!(
        sk_cold_b_err
            .downcast_ref::<crate::ApiError>()
            .map(crate::ApiError::status_code),
        Some(503)
    );
    assert!(
        ag_cold_b.instance_command_catalogs.lock().await.is_empty(),
        "冷重启切号后严禁污染内存命令缓存"
    );

    let id_out = ag_cold_b
        .update_quota_identity(&cfg, Some((&id_b.scope, None, None, true)))
        .await;
    assert!(id_out.signed_out);
    let ag_cold_out = Antigravity::open_for_test(dir.path()).unwrap();
    let sm_cold_out = ag_cold_out.session_models(tid, true, true).await.unwrap();
    assert_eq!(sm_cold_out["wslStopped"], true);
    assert_eq!(sm_cold_out["catalogComplete"], false);
    assert_eq!(sm_cold_out["data"].as_array().map(Vec::len), Some(0));
    let sk_cold_out_err = ag_cold_out
        .skills_in(cfg.clone(), &cwd, true)
        .await
        .unwrap_err();
    assert_eq!(
        sk_cold_out_err
            .downcast_ref::<crate::ApiError>()
            .map(crate::ApiError::status_code),
        Some(503)
    );

    // 3) 网关计数真源：底层 AcpClient::spawn_helper(RequireRunning) 在停机 WSL 必被网关拦住。
    assert!(
        AcpClient::spawn_helper(
            &cfg,
            "",
            "~",
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
        .is_err()
    );

    crate::wsl_gateway::wake_policy::assert_stopped_zero_wake_for_test(
        distro,
        before_wakes,
        before_blocked,
        5,
    );
}

#[tokio::test]
async fn opt046_must2_agy_foreground_wakeup_and_app_data_dir_policy() {
    let distro = "opt046-must2-agy-wake";
    let _stopped = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let gemini_root = dir.path().join("fake-gemini-must2");
    let nid = "00000000-0000-4000-8000-000000000202";
    let ide_conv_dir = gemini_root.join("antigravity-ide").join("conversations");
    std::fs::create_dir_all(&ide_conv_dir).unwrap();
    std::fs::write(ide_conv_dir.join(format!("{nid}.pb")), b"pb").unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);

    let cfg = EnvConfig {
        distribution: distro.into(),
        user: "elves-test".into(),
        executable: "/usr/local/bin/agy".into(),
    };
    let tid = "antigravity-must2-conv";
    let cwd = format!(r"\\wsl.localhost\{distro}\home\elves-test\proj");
    let conv = persist_test_conv_with_goal(&ag, tid, nid, &cfg, &cwd, None).await;

    // a) 先置空闲 600s，随后 Stopped WSL 下调用 resolve_host_launch_spec：
    //    必须走 AllowWake 解析出非默认 antigravity-ide、递增 wake_count 并刷新 idle_duration < 5s。
    crate::wsl_gateway::wake_policy::set_foreground_idle_for_test(distro, Duration::from_secs(600));
    let w0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let spec = ag.resolve_host_launch_spec(&conv, false).await.unwrap();
    let w1 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    assert_eq!(
        spec.app_data_dir,
        Some("antigravity-ide"),
        "Stopped WSL 主动启动宿主不得被 RequireRunning 吞掉非默认 app_data_dir"
    );
    assert!(w1 > w0, "resolve_host_launch_spec 必须递增 wake_count");
    assert!(
        crate::wsl_gateway::idle_duration(distro) < Duration::from_secs(5),
        "主动启动宿主必须刷新前台活跃时钟"
    );

    // 同步对照：无 test_gemini_root 时，RequireRunning 对 Stopped WSL UNC 路径零唤醒拦截；
    // 而 resolve_host_launch_spec 透传 AllowWake 不递增 blocked_stopped_count。
    let ag_unc = Antigravity::open_for_test(tempfile::tempdir().unwrap().path()).unwrap();
    let unc_root = PathBuf::from(format!(r"\\wsl.localhost\{distro}\home\elves-test\.gemini"));
    let w2 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let b2 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    assert!(
        ag_unc
            .probe_session_app_data_dir_with_policy(
                &cfg,
                Some(unc_root),
                nid,
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .await
            .is_err()
    );
    let w3 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let b3 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    assert_eq!(w3, w2);
    assert!(b3 > b2);

    // b) 模拟 Harness 已运行 >5 分钟且无活跃宿主（此时 60s 额度轮询应暂停），
    //    触发一次 AGY WSL 前台会话动作（如复用热宿主路径 setPermissions）后，idle_duration 立刻刷新且额度轮询不提前误停。
    crate::wsl_gateway::wake_policy::set_foreground_idle_for_test(distro, Duration::from_secs(600));
    let now = 2_000_000_000_000u64;
    let usage = json!({"observedAtMs": now - 60_000, "windows": [{"resetAtMs": now + 3_600_000}]});
    assert!(
        crate::preferences::should_pause_running_wsl_quota_poll(distro, false, 0, &usage, now),
        "前置校验：空闲 600s 时应触发 5 分钟保眠暂停"
    );
    let ctrl_dir = tempfile::tempdir().unwrap();
    let controller = crate::HarnessController::new(ctrl_dir.path().to_path_buf()).unwrap();
    let dev = controller
        .auth
        .attach_test_desktop_device("agy-must2-desktop")
        .await;
    let auth = controller.authorization(dev, None);
    let _ = ag
        .command(
            "setPermissions",
            &json!({"threadId": tid, "permissionMode": "default"}),
            &auth,
        )
        .await;
    assert!(
        crate::wsl_gateway::idle_duration(distro) < Duration::from_secs(300),
        "AGY WSL 前台会话动作必须刷新发行版空闲时钟"
    );
    assert!(
        !crate::preferences::should_pause_running_wsl_quota_poll(distro, false, 0, &usage, now),
        "前台动作后 allow_wsl_quota_probe 不得提前误停"
    );
}

#[tokio::test]
async fn opt046_r2_must4_account_profile_for_settings_passive_zero_wake() {
    let distro = "opt046-r2m4-agy-profile";
    let (_stopped, _dir, ag, cfg) = open_stopped_wsl_agy_for_test(distro);
    let inst_id = cfg.instance_id();
    let seed = ag.update_quota_identity(&cfg, None).await;
    let _ = ag
        .update_quota_identity(
            &cfg,
            Some((&seed.scope, Some("a@example.test".into()), None, false)),
        )
        .await;
    {
        let mut map = ag.quota_identities.lock().await;
        let id = map.get_mut(&inst_id).expect("已缓存账号");
        id.native_at = 1;
        assert!(id.needs_email_revalidate());
    }
    assert!(
        crate::instances::validate_instance_env_config(&cfg).is_ok(),
        "测试夹具 WSL 配置必须通过前置校验，避免空测假绿"
    );
    let w0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let b0 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    let (email, _) = ag
        .account_profile_for_settings_with_options(&cfg, true, false)
        .await;
    assert_eq!(email.as_deref(), Some("a@example.test"));
    let b_immediate =
        crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    assert!(
        b_immediate >= b0 + 2,
        "被动 account_profile_for_settings 遇 Stopped WSL 须在 quota_identity(+1) 与早退门控(+1) 同步命中 RequireRunning"
    );
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(
        !ag.quota_usage_cache.lock().await.contains_key(&inst_id),
        "被动设置页查询遇 Stopped WSL 不得派发后台 schedule_quota_probe"
    );
    assert_eq!(
        crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro),
        w0
    );
}
