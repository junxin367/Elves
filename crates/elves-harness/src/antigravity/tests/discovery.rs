//! Antigravity 会话发现、身份重绑、配置/投影基础与实例管理测试。

use super::super::*;
use super::helpers::*;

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
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "../bad", None)
            .await
            .unwrap_err()
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        400
    );
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "audit", None)
            .await
            .unwrap_err()
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        409
    );
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "missing-id", None)
            .await
            .unwrap_err()
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        404
    );
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "occupied-native", None)
            .await
            .unwrap_err()
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        409
    );
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .active_turn_id = Some("busy-turn".into());
    }
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "full-native-48e9", None)
            .await
            .unwrap_err()
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        409
    );
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
        conv.active_turn_id = None;
        // 验证待发送队列非空时拒绝重绑（409），避免原队列误投到新轨迹。
        conv.remote_queue
            .enqueue(json!({ "prompt": "queued-old" }), 10);
    }
    assert_eq!(
        ag.admin_rebind_native_id("antigravity-audit", "full-native-48e9", None)
            .await
            .unwrap_err()
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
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
    let reloaded = ag
        .admin_reload_thread_from_disk("antigravity-audit")
        .await
        .unwrap();
    assert_eq!(reloaded["reloaded"], true);
    assert_eq!(reloaded["turnsCount"], 3);
    assert_eq!(
        ag.conversation("antigravity-audit")
            .await
            .unwrap()
            .turns
            .len(),
        3
    );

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
            .status_code(),
        404
    );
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
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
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

#[tokio::test]
async fn naming_context_and_rename_expected_name_support_antigravity() {
    let dir = tempfile::tempdir().unwrap();
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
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
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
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
                })]
                .into(),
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
    assert_eq!(
        reply_view["status"]["activeFlags"],
        json!(["waitingOnUserInput"])
    );
    assert_eq!(reply_view["priority"]["attentionState"], "waiting");

    let mut approval_view = conv.view(true, "audit", None, None);
    apply_waiting_requests(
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
        executable: dir
            .path()
            .join("missing-agy.exe")
            .to_string_lossy()
            .into_owned(),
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
        executable: dir
            .path()
            .join("missing-agy.exe")
            .to_string_lossy()
            .into_owned(),
    };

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
        saved
            .conversations
            .insert(active_conv.id.clone(), active_conv);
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
