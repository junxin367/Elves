use super::*;
use crate::antigravity::acp::EnvConfig;
use crate::antigravity::projection;

fn write_jsonl(root: &Path, native_id: &str, filename: &str, rows: &[Value]) {
    let dir = root
        .join("antigravity-cli")
        .join("brain")
        .join(native_id)
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&dir).unwrap();
    let body = rows
        .iter()
        .map(|r| serde_json::to_string(r).unwrap())
        .collect::<Vec<_>>()
        .join("\n");
    std::fs::write(dir.join(filename), format!("{body}\n")).unwrap();
}

fn envelope(ts: &str, sender: &str, body: &str) -> String {
    format!(
        "{SYSTEM_ENVELOPE}\n\n<SYSTEM_MESSAGE>\n[Message] timestamp={ts} sender={sender} priority=MESSAGE_PRIORITY_HIGH content={body}\n</SYSTEM_MESSAGE>"
    )
}

#[test]
fn agy_subagent_ids_bind_parent_and_reject_traversal_or_overlong() {
    let parent_uuid = "027a2c7f-9939-46e3-a555-607bfd5db7c7";
    let child_uuid = "945a55fc-4560-4180-8d04-304de672710a";
    let parent_tid = format!("antigravity-{parent_uuid}");
    let cid = child_id(&parent_tid, child_uuid).unwrap();
    assert_eq!(cid.len(), 92);
    assert!(Antigravity::owns_id(&cid));
    assert!(Antigravity::is_subagent_id(&cid));
    assert!(!Antigravity::is_subagent_id(&parent_tid));
    assert_eq!(parse_id(&cid), Some((parent_tid.clone(), child_uuid)));

    for bad in ["../other", "a/b", "a__b", "", parent_uuid, &"x".repeat(49)] {
        assert!(child_id(&parent_tid, bad).is_none(), "should reject {bad}");
    }
    assert!(parse_id("antigravity-agent-a__b__c").is_none());
    assert!(parse_id("antigravity-agent-中文__x").is_none());
}

#[test]
fn unwrap_args_and_extract_created_subagent_match_compact_and_full_transcripts() {
    assert_eq!(
        unwrap_arg_string(&json!("\"Cross-Crate Dependency Auditor\"")).as_deref(),
        Some("Cross-Crate Dependency Auditor")
    );
    assert_eq!(
        unwrap_arg_string(&json!("Cross-Crate Dependency Auditor")).as_deref(),
        Some("Cross-Crate Dependency Auditor")
    );

    let generic = "Created At: 2026-11-30T20:34:58+08:00\nCompleted At: 2026-11-30T20:35:05+08:00\nCreated the following subagent:\n{\n  \"conversationId\":  \"945a55fc-4560-4180-8d04-304de672710a\",\n  \"logAbsoluteUri\":  \"file:///C:/Users/junes/.gemini/antigravity-cli/brain/945a55fc-4560-4180-8d04-304de672710a/.system_generated/logs/transcript.jsonl\"\n}\nThe subagent will send you a message.";
    assert_eq!(
        extract_created_subagent_id(generic).as_deref(),
        Some("945a55fc-4560-4180-8d04-304de672710a")
    );
    // 普通用户文本里引用的 UUID 不能冒充创建回执
    assert_eq!(
        extract_created_subagent_id("请查看会话 945a55fc-4560-4180-8d04-304de672710a"),
        None
    );
}

#[test]
fn live_acp_invoke_subagent_projects_collab_item_and_signals_related_change() {
    let mut turn = json!({"id": "agy-turn-1", "items": []});
    let e1 = projection::apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call-sub-1",
            "title": "invoke_subagent",
            "kind": "other",
            "status": "in_progress",
            "rawInput": { "Role": "Codebase Researcher", "TypeName": "research", "Prompt": "inspect" }
        }),
        1000,
    );
    assert!(!e1.related_threads_changed);
    assert_eq!(turn["items"][0]["type"], "collabAgentToolCall");
    assert_eq!(turn["items"][0]["displayName"], "Codebase Researcher");
    assert_eq!(turn["items"][0]["displayStatus"], "active");

    let e2 = projection::apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "call-sub-1",
            "status": "completed",
            "rawOutput": "Created the following subagent:\n{\"conversationId\":\"child-live-1\"}"
        }),
        2000,
    );
    assert!(e2.related_threads_changed);
    assert_eq!(turn["items"][0]["type"], "collabAgentToolCall");
    assert_eq!(turn["items"][0]["_agySubagentNativeId"], "child-live-1");
    assert_eq!(turn["items"][0]["displayStatus"], "active");

    let mut displayed = turn.clone();
    decorate_turn("antigravity-parent-1", &mut displayed);
    assert_eq!(
        displayed["items"][0]["agentThreadId"],
        "antigravity-agent-parent-1__child-live-1"
    );
    assert!(displayed["items"][0].get("_agySubagentNativeId").is_none());
}

#[tokio::test]
async fn related_detail_and_history_project_parent_children_grandchild_and_reject_forged_ids() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-root");
    let parent_native = "027a2c7f-9939-46e3-a555-607bfd5db7c7";
    let done_child = "945a55fc-4560-4180-8d04-304de672710a";
    let active_child = "ad3773b1-ed4f-48ba-a634-2dbd269b95d0";
    let killed_child = "1025a74c-9386-452d-a80b-48285223c17e";
    let grandchild = "4d9b595c-744f-44a7-8b6d-8c08ff064488";
    let unrelated = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    let parent_tid = format!("antigravity-{parent_native}");

    // 1) 父会话紧凑转录：含 JSON 编码引号的 Role、3 个子代理创建、killed_child 被终止、done_child 回信
    write_jsonl(
        &gemini_root,
        parent_native,
        "transcript.jsonl",
        &[
            json!({
                "step_index": 0, "source": "USER", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-11-30T12:34:00Z", "content": "<USER_REQUEST>开始盘点</USER_REQUEST>"
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-11-30T12:34:38Z", "model": "gemini-4-neon-xhigh",
                "tool_calls": [
                    {"name": "invoke_subagent", "args": {"Role": "\"Cross-Crate Auditor\"", "TypeName": "\"research\""}},
                    {"name": "invoke_subagent", "args": {"Role": "\"Live Watcher\"", "TypeName": "\"research\""}},
                    {"name": "invoke_subagent", "args": {"Role": "\"Canceled Worker\"", "TypeName": "\"research\""}}
                ]
            }),
            json!({
                "step_index": 2, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                "created_at": "2026-11-30T12:34:58Z",
                "content": format!("Created the following subagent:\n{{\"conversationId\":\"{done_child}\"}}")
            }),
            json!({
                "step_index": 3, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                "created_at": "2026-11-30T12:35:00Z",
                "content": format!("Created the following subagent:\n{{\"conversationId\":\"{active_child}\"}}")
            }),
            json!({
                "step_index": 4, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                "created_at": "2026-11-30T12:35:02Z",
                "content": format!("Created the following subagent:\n{{\"conversationId\":\"{killed_child}\"}}")
            }),
            json!({
                "step_index": 5, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-11-30T12:35:20Z", "model": "gemini-4-neon-xhigh",
                "tool_calls": [
                    {"name": "manage_subagents", "args": {"Action": "\"kill\"", "ConversationIds": format!("[\"{killed_child}\"]")}}
                ]
            }),
            json!({
                "step_index": 6, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                "created_at": "2026-11-30T12:35:21Z", "content": "Killed subagents"
            }),
            json!({
                "step_index": 7, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE",
                "created_at": "2026-11-30T12:41:49Z",
                "content": envelope("2026-11-30T12:41:49Z", done_child, "盘点完成")
            }),
        ],
    );

    // 2) done_child 完整转录：Step 0 来自父会话 + 嵌套派生 grandchild + 最终无 tool_calls 的 PLANNER_RESPONSE DONE
    write_jsonl(
        &gemini_root,
        done_child,
        "transcript_full.jsonl",
        &[
            json!({
                "step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE",
                "created_at": "2026-11-30T12:35:05Z",
                "content": envelope("2026-11-30T12:35:05Z", parent_native, "Audit every cross-crate usage")
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-11-30T12:36:00Z", "model": "gemini-4-neon-xhigh",
                "input_tokens": 100, "cache_read_tokens": 50, "output_tokens": 20,
                "thinking": "delegating nested check",
                "tool_calls": [
                    {"name": "invoke_subagent", "args": {"Role": "Nested Helper", "TypeName": "research"}}
                ]
            }),
            json!({
                "step_index": 2, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                "created_at": "2026-11-30T12:36:02Z",
                "content": format!("Created the following subagent:\n{{\"conversationId\":\"{grandchild}\"}}")
            }),
            json!({
                "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-11-30T12:41:49Z", "model": "gemini-4-neon-xhigh",
                "content": "已通过 send_message 发送报告。"
            }),
        ],
    );

    // 3) grandchild 已完成
    write_jsonl(
        &gemini_root,
        grandchild,
        "transcript.jsonl",
        &[
            json!({
                "step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE",
                "created_at": "2026-11-30T12:36:03Z",
                "content": envelope("2026-11-30T12:36:03Z", done_child, "check leaf")
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-11-30T12:37:00Z", "model": "gemini-4-neon-high",
                "content": "leaf done"
            }),
        ],
    );

    // 4) active_child 正在执行工具中（父会话 active 时应归入 active subagents）
    write_jsonl(
        &gemini_root,
        active_child,
        "transcript.jsonl",
        &[
            json!({
                "step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE",
                "created_at": "2026-11-30T12:35:05Z",
                "content": envelope("2026-11-30T12:35:05Z", parent_native, "watch files")
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-11-30T12:35:10Z", "model": "gemini-4-neon-xhigh",
                "tool_calls": [{"name": "read_file", "args": {"Path": "E:/code/demo.rs"}}]
            }),
        ],
    );

    // 5) 无关会话（不得被越权冒充为父会话的子代理）
    write_jsonl(
        &gemini_root,
        unrelated,
        "transcript.jsonl",
        &[json!({
            "step_index": 0, "source": "USER", "type": "USER_INPUT", "status": "DONE",
            "created_at": "2026-11-30T12:00:00Z", "content": "<USER_REQUEST>private</USER_REQUEST>"
        })],
    );

    let service = Antigravity::open_for_test(dir.path()).unwrap();
    {
        let mut saved = service.saved.lock().await;
        let conv = Conversation {
            backend: "antigravity".to_owned(),
            id: parent_tid.clone(),
            native_id: parent_native.to_owned(),
            project_id: json!("proj-1"),
            cwd: "E:\\code\\demo".to_owned(),
            linux_cwd: String::new(),
            config: EnvConfig {
                executable: dir.path().join("agy.exe").to_string_lossy().into_owned(),
                ..EnvConfig::default()
            },
            title: "主会话".to_owned(),
            model: String::new(),
            effort: String::new(),
            permission_mode: None,
            permission_revision: 0,
            available_modes: Vec::new(),
            created_at: 1000,
            updated_at: 2000,
            pinned: false,
            unread: false,
            deleted: false,
            discovered: false,
            history_loaded: false,
            local_transcript_mtime_ms: 0,
            local_transcript_len: 0,
            local_projection_version: 0,
            observed_checkpoint_step: None,
            observed_usage_step: None,
            edit_history_head: "agy-head-0".to_owned(),
            token_usage: Value::Null,
            goal: Value::Null,
            supports_native_goal: None,
            supports_native_fork: None,
            supports_native_fork_history: None,
            supports_native_side: None,
            forked_from: None,
            side: None,
            remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
            // 模拟父会话正在执行中，使 mid-turn 的 active_child 呈现 active 状态
            active_turn_id: Some("agy-turn-live".to_owned()),
            passive_wakeup: Default::default(),
            compaction: json!({ "state": "idle" }),
            compaction_model_restore: None,
            superseded_native_ids: Vec::new(),
            rewound_transcript_len: None,
            last_turn_outcome: Value::Null,
            turns: Vec::new().into(),
        };
        saved.conversations.insert(parent_tid.clone(), conv);
    }

    // 验证父转录投影时，正文 invoke_subagent 升级为 collabAgentToolCall 且带完整 agentThreadId
    let parent_parsed = local_store::read_local_transcript(&gemini_root, parent_native).unwrap();
    let mut t0 = parent_parsed.turns[0].clone();
    decorate_turn(&parent_tid, &mut t0);
    let collab_items: Vec<&Value> = t0["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|it| it["type"] == "collabAgentToolCall")
        .collect();
    assert_eq!(collab_items.len(), 3);
    assert_eq!(collab_items[0]["displayName"], "Cross-Crate Auditor");
    assert_eq!(collab_items[0]["displayStatus"], "completed");
    assert_eq!(
        collab_items[0]["agentThreadId"],
        child_id(&parent_tid, done_child).unwrap()
    );
    assert_eq!(collab_items[2]["displayStatus"], "interrupted");

    // 验证 related_threads_impl：1 个运行中（active_child）+ 3 个已完成（done_child、killed_child、grandchild）
    let related = service
        .related_threads_impl(&parent_tid, Some(gemini_root.clone()))
        .await
        .unwrap();
    assert_eq!(related["ok"], true);
    assert_eq!(related["subagentsComplete"], true);
    assert_eq!(related["canCreateSideThread"], false);
    assert_eq!(related["subagents"].as_array().unwrap().len(), 1);
    assert_eq!(related["subagents"][0]["name"], "Live Watcher");
    assert_eq!(related["subagents"][0]["status"], "active");
    assert_eq!(related["completedSubagentCount"], 3);
    let completed = related["completedSubagents"].as_array().unwrap();
    let by_native = |n: &str| completed.iter().find(|it| it["nativeId"] == n).unwrap();
    assert_eq!(by_native(done_child)["outcome"], "completed");
    assert_eq!(by_native(done_child)["model"], "gemini-4-neon");
    assert_eq!(by_native(done_child)["reasoningEffort"], "xhigh");
    assert_eq!(by_native(killed_child)["outcome"], "interrupted");
    assert_eq!(
        by_native(grandchild)["parentThreadId"],
        child_id(&parent_tid, done_child).unwrap()
    );

    // 验证只读详情与历史：Step 0 SYSTEM_MESSAGE 投影为只读 userMessage，且不可编辑
    let done_tid = child_id(&parent_tid, done_child).unwrap();
    let detail = service
        .subagent_detail_impl(&done_tid, Some(gemini_root.clone()))
        .await
        .unwrap();
    assert_eq!(detail["thread"]["viewKind"], "subagent");
    assert_eq!(detail["thread"]["readOnly"], true);
    assert_eq!(detail["thread"]["title"], "Cross-Crate Auditor");
    assert_eq!(detail["thread"]["capabilities"]["subagents"], true);
    assert_eq!(detail["thread"]["capabilities"]["queue"], false);
    assert_eq!(detail["thread"]["capabilities"]["messageEdit"], false);

    let history = service
        .subagent_history_impl(
            &json!({"threadId": done_tid, "cursor": null}),
            Some(gemini_root.clone()),
        )
        .await
        .unwrap();
    assert_eq!(history["backend"], "antigravity");
    let data = history["data"].as_array().unwrap();
    assert_eq!(data.len(), 1);
    let items = data[0]["items"].as_array().unwrap();
    assert_eq!(items[0]["type"], "userMessage");
    assert_eq!(
        items[0]["content"][0]["text"],
        "Audit every cross-crate usage"
    );
    assert_eq!(items[0]["messageMetadata"]["editable"], false);
    assert!(items.iter().any(|it| it["type"] == "collabAgentToolCall"
        && it["agentThreadId"] == child_id(&parent_tid, grandchild).unwrap()));
    assert!(
        items.iter().any(
            |it| it["type"] == "agentMessage" && it["text"] == "已通过 send_message 发送报告。"
        )
    );

    // 验证越权伪造的无关会话 ID 被严格拒绝（404）
    let forged = child_id(&parent_tid, unrelated).unwrap();
    let err = service
        .subagent_detail_impl(&forged, Some(gemini_root.clone()))
        .await
        .unwrap_err();
    assert_eq!(err.downcast_ref::<ApiError>().unwrap().status_code(), 404);

    // 验证打开子智能体页时的额度接口解包归属主会话配置（不返回 404）
    let account_usage = service
        .session_account_usage(&done_tid, false)
        .await
        .unwrap();
    assert_eq!(account_usage["ok"], true);
    let sub_usage = service
        .session_subscription_usage_for(&done_tid, false, false, false, None)
        .await
        .unwrap();
    assert_eq!(sub_usage["ok"], true);
}

#[test]
fn parse_system_message_envelope_handles_truncated_only_when_marked() {
    let truncated = format!(
        "{SYSTEM_ENVELOPE}\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T12:35:05Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=very long body cut off..."
    );
    assert!(parse_system_message_envelope(&truncated, false).is_none());
    let (ts, sender, body) = parse_system_message_envelope(&truncated, true).unwrap();
    assert!(ts > 0);
    assert_eq!(sender, "parent-1");
    assert_eq!(body, "very long body cut off...");

    // 截断模式下仍拒绝非法 sender（含空白）或无头部文本
    let bad = format!(
        "{SYSTEM_ENVELOPE}\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T12:35:05Z sender=bad sender priority=MESSAGE_PRIORITY_HIGH content=x"
    );
    assert!(parse_system_message_envelope(&bad, true).is_none());
}

#[test]
fn observer_survives_interleaved_system_message_and_orphan_generic() {
    let mut observer = SubagentObserver::default();
    let mut turns = Vec::new();
    let parent = "parent-native-1";
    let child_a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let child_b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let child_orphan = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    observer.observe(
        parent,
        &json!({
            "step_index": 1,
            "type": "PLANNER_RESPONSE",
            "source": "MODEL",
            "tool_calls": [
                { "name": "invoke_subagent", "args": { "Role": "\"Worker A\"", "TypeName": "\"research\"" } },
                { "name": "invoke_subagent", "args": { "Role": "\"Worker B\"", "TypeName": "\"research\"" } }
            ]
        }),
        1000,
        &mut turns,
    );
    observer.observe(
        parent,
        &json!({
            "step_index": 2,
            "type": "GENERIC",
            "source": "MODEL",
            "status": "DONE",
            "content": format!("Created the following subagent:\n{{\"conversationId\":\"{child_a}\"}}")
        }),
        1001,
        &mut turns,
    );
    // 并行批次中穿插 SYSTEM_MESSAGE（例如前序子代理回信）不能丢弃尚未消费的第二个 invoke_subagent
    observer.observe(
        parent,
        &json!({
            "step_index": 3,
            "type": "SYSTEM_MESSAGE",
            "source": "SYSTEM",
            "content": envelope("2026-11-30T12:35:05Z", child_a, "done early")
        }),
        1002,
        &mut turns,
    );
    observer.observe(
        parent,
        &json!({
            "step_index": 4,
            "type": "GENERIC",
            "source": "MODEL",
            "status": "DONE",
            "content": format!("Created the following subagent:\n{{\"conversationId\":\"{child_b}\"}}")
        }),
        1003,
        &mut turns,
    );
    // 批次中断后遇到孤立 GENERIC 创建回执仍兜底登记子智能体
    observer.interrupt();
    observer.observe(
        parent,
        &json!({
            "step_index": 10,
            "type": "GENERIC",
            "source": "MODEL",
            "status": "DONE",
            "content": format!("Created the following subagent:\n{{\"conversationId\":\"{child_orphan}\"}}")
        }),
        2000,
        &mut turns,
    );

    let discovered = observer.into_discovered();
    assert_eq!(discovered.len(), 3);
    assert_eq!(discovered[0].native_id, child_a);
    assert_eq!(discovered[0].name, "Worker A");
    assert_eq!(discovered[1].native_id, child_b);
    assert_eq!(discovered[1].name, "Worker B");
    assert_eq!(discovered[2].native_id, child_orphan);
    assert_eq!(discovered[2].name, "子智能体");
}

#[test]
fn same_second_send_message_reactivation_does_not_falsely_complete_from_turn1() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-root");
    let parent_native = "11111111-1111-4111-8111-111111111111";
    let child_native = "22222222-2222-4222-8222-222222222222";
    let parent_tid = format!("antigravity-{parent_native}");

    // 父会话在 12:35:05 同秒内收到 Turn 1 完成并立刻 send_message 续发 Turn 2
    write_jsonl(
        &gemini_root,
        parent_native,
        "transcript.jsonl",
        &[
            json!({
                "step_index": 0, "type": "PLANNER_RESPONSE", "source": "MODEL",
                "created_at": "2026-11-30T12:35:00Z",
                "tool_calls": [{ "name": "invoke_subagent", "args": { "Role": "\"Reused Worker\"" } }]
            }),
            json!({
                "step_index": 1, "type": "GENERIC", "source": "MODEL", "status": "DONE",
                "created_at": "2026-11-30T12:35:00Z",
                "content": format!("Created the following subagent:\n{{\"conversationId\":\"{child_native}\"}}")
            }),
            json!({
                "step_index": 2, "type": "SYSTEM_MESSAGE", "source": "SYSTEM",
                "created_at": "2026-11-30T12:35:05Z",
                "content": envelope("2026-11-30T12:35:05Z", child_native, "turn 1 done")
            }),
            json!({
                "step_index": 3, "type": "PLANNER_RESPONSE", "source": "MODEL",
                "created_at": "2026-11-30T12:35:05Z",
                "tool_calls": [{ "name": "send_message", "args": { "Recipient": format!("\"{child_native}\""), "Message": "\"turn 2\"" } }]
            }),
            json!({
                "step_index": 4, "type": "GENERIC", "source": "MODEL", "status": "DONE",
                "created_at": "2026-11-30T12:35:05Z",
                "content": "Message sent"
            }),
        ],
    );

    // 子转录目前只落盘了 Turn 1 的终态（parent_message_count == 1，但父级 activation_count == 2）
    write_jsonl(
        &gemini_root,
        child_native,
        "transcript.jsonl",
        &[
            json!({
                "step_index": 0, "type": "SYSTEM_MESSAGE", "source": "SYSTEM",
                "created_at": "2026-11-30T12:35:00Z",
                "content": envelope("2026-11-30T12:35:00Z", parent_native, "turn 1 prompt")
            }),
            json!({
                "step_index": 1, "type": "PLANNER_RESPONSE", "source": "MODEL", "status": "DONE",
                "created_at": "2026-11-30T12:35:05Z",
                "content": "turn 1 answer"
            }),
        ],
    );

    let scanned = scan_parent_subagents(&parent_tid, parent_native, &[], Some(&gemini_root), true);
    let resolved = finalize_scanned_subagents(scanned.entries, true, &BTreeMap::new());
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].status, "active");
    assert_eq!(
        resolved[0].outcome, None,
        "同秒续发不能被 Turn 1 旧终态误判已完成"
    );

    // 补齐子转录 Turn 2 的 SYSTEM_MESSAGE 与终态后，即使仍在同一秒也应准确判为 completed
    write_jsonl(
        &gemini_root,
        child_native,
        "transcript.jsonl",
        &[
            json!({
                "step_index": 0, "type": "SYSTEM_MESSAGE", "source": "SYSTEM",
                "created_at": "2026-11-30T12:35:00Z",
                "content": envelope("2026-11-30T12:35:00Z", parent_native, "turn 1 prompt")
            }),
            json!({
                "step_index": 1, "type": "PLANNER_RESPONSE", "source": "MODEL", "status": "DONE",
                "created_at": "2026-11-30T12:35:05Z",
                "content": "turn 1 answer"
            }),
            json!({
                "step_index": 2, "type": "SYSTEM_MESSAGE", "source": "SYSTEM",
                "created_at": "2026-11-30T12:35:05Z",
                "content": envelope("2026-11-30T12:35:05Z", parent_native, "turn 2 prompt")
            }),
            json!({
                "step_index": 3, "type": "PLANNER_RESPONSE", "source": "MODEL", "status": "DONE",
                "created_at": "2026-11-30T12:35:05Z",
                "content": "turn 2 answer"
            }),
        ],
    );
    let scanned2 = scan_parent_subagents(&parent_tid, parent_native, &[], Some(&gemini_root), true);
    let resolved2 = finalize_scanned_subagents(scanned2.entries, true, &BTreeMap::new());
    assert_eq!(resolved2[0].outcome, Some("completed"));
}

#[test]
fn finalize_turn_items_preserves_spawned_subagent_and_reconcile_updates_cards() {
    let parent_tid = "antigravity-33333333-3333-4333-8333-333333333333";
    let child_native = "44444444-4444-4444-8444-444444444444";
    let mut turn = json!({
        "id": "agy-turn-1",
        "items": [
            {
                "id": "agy-tool-spawned",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "tool": "spawn_agent",
                "displayName": "Silent Worker",
                "displayStatus": "active",
                "status": "inProgress",
                "_agySubagentNativeId": child_native
            },
            {
                "id": "agy-tool-unspawned",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "tool": "spawn_agent",
                "displayName": "Unfinished Spawn",
                "displayStatus": "active",
                "status": "inProgress"
            }
        ]
    });

    // 父轮中断时：已建成的子代理卡片不能被误改成 interrupted，未建成的调用仍应收尾
    projection::finalize_turn_items(&mut turn, false, true, 5000);
    assert_eq!(turn["items"][0]["status"], "inProgress");
    assert_eq!(turn["items"][0]["displayStatus"], "active");
    assert_eq!(turn["items"][1]["status"], "interrupted");

    decorate_turn(parent_tid, &mut turn);
    let mut turns = vec![turn];
    let resolved = vec![ResolvedSubagent {
        thread_id: child_id(parent_tid, child_native).unwrap(),
        parent_thread_id: parent_tid.to_owned(),
        native_id: child_native.to_owned(),
        parent_native_id: "33333333-3333-4333-8333-333333333333".to_owned(),
        name: "Silent Worker".to_owned(),
        model: String::new(),
        effort: String::new(),
        status: "idle",
        outcome: Some("completed"),
        started_at_ms: 1000,
        updated_at_ms: 9000,
        completed_at_ms: Some(9000),
        elapsed_ms: 8000,
        token_usage: Value::Null,
    }];
    reconcile_turn_subagent_cards(&mut turns, &resolved);
    assert_eq!(turns[0]["items"][0]["displayStatus"], "completed");
    assert_eq!(turns[0]["items"][0]["status"], "completed");
    assert_eq!(turns[0]["items"][0]["completedAtMs"], 9000);
}

#[tokio::test]
async fn related_threads_reports_incomplete_on_corrupt_transcript_and_preserves_memory_subagents() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-root");
    let parent_native = "55555555-5555-4555-8555-555555555555";
    let mem_child = "66666666-6666-4666-8666-666666666666";
    let parent_tid = format!("antigravity-{parent_native}");

    // 写入含损坏行的父转录，不应伪装为 subagentsComplete: true
    let logs = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join(parent_native)
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs).unwrap();
    std::fs::write(logs.join("transcript.jsonl"), "{corrupt json line\n").unwrap();

    let service = Antigravity::open_for_test(dir.path()).unwrap();
    {
        let mut saved = service.saved.lock().await;
        saved.conversations.insert(
            parent_tid.clone(),
            Conversation {
                backend: "antigravity".to_owned(),
                id: parent_tid.clone(),
                native_id: parent_native.to_owned(),
                project_id: Value::Null,
                cwd: dir.path().to_string_lossy().into_owned(),
                linux_cwd: String::new(),
                config: EnvConfig::default(),
                title: "Corrupt Parent".to_owned(),
                model: String::new(),
                effort: String::new(),
                permission_mode: None,
                permission_revision: 0,
                available_modes: Vec::new(),
                created_at: 1000,
                updated_at: 2000,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: 4,
                observed_checkpoint_step: None,
                observed_usage_step: None,
                edit_history_head: "agy-head-1".to_owned(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
                active_turn_id: Some("agy-turn-live".to_owned()),
                passive_wakeup: Default::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
                last_turn_outcome: Value::Null,
                turns: vec![json!({
                    "id": "agy-turn-live",
                    "turnStartedAtMs": 2000,
                    "items": [{
                        "id": "agy-tool-mem",
                        "type": "collabAgentToolCall",
                        "displayName": "Memory Worker",
                        "displayStatus": "active",
                        "status": "inProgress",
                        "_agySubagentNativeId": mem_child,
                    }]
                })]
                .into(),
            },
        );
    }

    let related = service
        .related_threads_impl(&parent_tid, Some(gemini_root))
        .await
        .unwrap();
    assert_eq!(related["subagentsComplete"], false);
    assert!(
        related["subagentsError"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert_eq!(related["subagents"].as_array().unwrap().len(), 1);
    assert_eq!(related["subagents"][0]["nativeId"], mem_child);
}

#[test]
fn truncated_prompt_prefix_decoding_and_matching_handles_escapes_and_rejects_mismatch() {
    let saved = "第一行 \"引用\" \\路径\\file\n第二行 🚀 排查 Antigravity 子代理卡片点击问题";
    let encoded = serde_json::to_string(saved).unwrap();
    assert_eq!(prompt_match_kind(saved, &encoded), PromptMatch::Exact);
    assert_eq!(prompt_match_kind(saved, saved), PromptMatch::Exact);

    // 模拟 AGY 紧凑转录截断双层 JSON 字符串，并在转义序列或 UTF-8 边界处截断
    let cut = encoded.find("Antigravity").unwrap();
    let truncated = format!("{}\n<truncated 128 bytes>", &encoded[..cut]);
    assert_eq!(
        prompt_match_kind(saved, &truncated),
        PromptMatch::TruncatedPrefix
    );

    let cut_mid_escape = format!("{}\\\n<truncated 99 bytes>", &encoded[..cut]);
    assert_eq!(
        prompt_match_kind(saved, &cut_mid_escape),
        PromptMatch::TruncatedPrefix
    );

    let other = "完全不同的子代理任务提示词内容，长度足够长用于校验不误匹配";
    assert_eq!(prompt_match_kind(other, &truncated), PromptMatch::Mismatch);
}

#[test]
fn sync_local_turns_backfills_managed_subagent_cards_with_truncation_duplicates_and_failures() {
    let parent_native = "77777777-7777-4777-8777-777777777777";
    let child_1 = "88888888-8888-4888-8888-888888888881";
    let child_2 = "88888888-8888-4888-8888-888888888882";
    let child_3 = "88888888-8888-4888-8888-888888888883";

    let prompt_a = "请检查前端流式数据渲染与 DOM 更新链路是否存在攒批和延迟问题";
    let prompt_b = "请检查 Antigravity ACP 协议输出与托管轮次同步逻辑是否存在截断问题";
    let prompt_c = "请检查 Codex 与 Claude 子代理状态核对和缓存失效逻辑是否存在竞态";
    let trunc_b = format!(
        "{}\n<truncated 512 bytes>",
        &serde_json::to_string(prompt_b).unwrap()[..48]
    );

    let parsed_turns = vec![json!({
        "id": "agy-local-turn-0",
        "turnStartedAtMs": 1_700_000_000_000u64,
        "items": [
            {
                "id": "agy-local-user-0",
                "type": "userMessage",
                "sentAtMs": 1_700_000_000_000u64,
                "content": [{ "type": "text", "text": "帮我排查三个实例" }]
            },
            {
                "id": "agy-local-tool-1-1",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "tool": "spawn_agent",
                "displayName": "Shared Auditor",
                "displayStatus": "completed",
                "_agySubagentNativeId": child_1,
                "arguments": {
                    "Role": "\"Shared Auditor\"",
                    "TypeName": "\"research\"",
                    "Prompt": serde_json::to_string(prompt_a).unwrap(),
                }
            },
            {
                "id": "agy-local-tool-1-2",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "tool": "spawn_agent",
                "displayName": "Shared Auditor",
                "displayStatus": "active",
                "_agySubagentNativeId": child_2,
                "arguments": {
                    "Role": "\"Shared Auditor\"",
                    "TypeName": "\"research\"",
                    "Prompt": trunc_b,
                }
            },
            {
                "id": "agy-local-tool-1-3",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "tool": "spawn_agent",
                "displayName": "Extra Auditor",
                "displayStatus": "active",
                "_agySubagentNativeId": child_3,
                "arguments": {
                    "Role": "\"Extra Auditor\"",
                    "TypeName": "\"research\"",
                    "Prompt": serde_json::to_string(prompt_c).unwrap(),
                }
            }
        ]
    })];

    let mut saved_turns = vec![
        // 继承历史轮次绝不能被当前转录的候选误绑
        json!({
            "id": "agy-turn-inherited",
            "_agyInheritedHistory": true,
            "turnStartedAtMs": 1_699_000_000_000u64,
            "items": [
                {
                    "id": "u-old",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "帮我排查三个实例" }]
                },
                {
                    "id": "agy-tool-old",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Shared Auditor",
                    "displayStatus": "active",
                    "status": "completed",
                    "arguments": { "Role": "Shared Auditor", "TypeName": "research", "Prompt": prompt_a }
                }
            ]
        }),
        json!({
            "id": "agy-turn-managed-1",
            "turnStartedAtMs": 1_700_000_000_500u64,
            "items": [
                {
                    "id": "u-1",
                    "type": "userMessage",
                    "sentAtMs": 1_700_000_000_500u64,
                    "content": [{ "type": "text", "text": "帮我排查三个实例" }]
                },
                // 失败的启动调用不能抢占后续成功子代理的 ID
                {
                    "id": "agy-tool-failed",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Shared Auditor",
                    "displayStatus": "failed",
                    "status": "failed",
                    "arguments": { "Role": "Shared Auditor", "TypeName": "research", "Prompt": prompt_a }
                },
                // 同名 Role 两个并行子代理，按完整 Prompt 与截断前缀精确区分
                {
                    "id": "agy-tool-b",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Shared Auditor",
                    "displayStatus": "active",
                    "status": "completed",
                    "arguments": { "Role": "Shared Auditor", "TypeName": "research", "Prompt": prompt_b }
                },
                {
                    "id": "agy-tool-a",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Shared Auditor",
                    "displayStatus": "active",
                    "status": "completed",
                    "arguments": { "Role": "Shared Auditor", "TypeName": "research", "Prompt": prompt_a }
                },
                {
                    "id": "agy-tool-c",
                    "type": "collabAgentToolCall",
                    "source": "antigravity",
                    "tool": "spawn_agent",
                    "displayName": "Extra Auditor",
                    "displayStatus": "active",
                    "status": "completed",
                    "arguments": { "Role": "Extra Auditor", "TypeName": "research", "Prompt": prompt_c }
                }
            ]
        }),
    ];

    assert!(sync_managed_turns_from_transcript(
        parent_native,
        &mut saved_turns,
        &parsed_turns,
        &[],
        None,
    ));
    assert!(
        saved_turns[0]["items"][1]
            .get("_agySubagentNativeId")
            .is_none(),
        "继承轮次不得误绑"
    );
    assert!(
        saved_turns[1]["items"][1]
            .get("_agySubagentNativeId")
            .is_none(),
        "失败卡片不得绑定"
    );
    assert_eq!(saved_turns[1]["items"][2]["_agySubagentNativeId"], child_2);
    assert_eq!(saved_turns[1]["items"][2]["status"], "inProgress");
    assert!(saved_turns[1]["items"][2].get("completedAtMs").is_none());
    assert_eq!(saved_turns[1]["items"][3]["_agySubagentNativeId"], child_1);
    assert_eq!(saved_turns[1]["items"][3]["displayStatus"], "completed");
    assert_eq!(saved_turns[1]["items"][3]["status"], "completed");
    assert_eq!(saved_turns[1]["items"][4]["_agySubagentNativeId"], child_3);
    assert_eq!(saved_turns[1]["items"][4]["status"], "inProgress");
}

#[tokio::test]
async fn live_acp_without_raw_output_backfills_from_transcript_and_syncs_status_on_related_read() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-root");
    let parent_native = "99999999-9999-4999-8999-999999999999";
    let child_native = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let parent_tid = format!("antigravity-{parent_native}");
    let expected_child_tid = child_id(&parent_tid, child_native).unwrap();
    let prompt = "核查 Antigravity 子代理卡片实时点击回填与终态更新全链路";
    let base_ms = now_ms().saturating_sub(5_000);
    let ts = |delta_ms: u64| {
        chrono::DateTime::from_timestamp_millis((base_ms + delta_ms) as i64)
            .unwrap()
            .to_rfc3339()
    };

    // 1) 写入父会话本地转录（模拟 agy 在 invoke_subagent 完成瞬间已落盘 GENERIC 创建回执）
    write_jsonl(
        &gemini_root,
        parent_native,
        "transcript.jsonl",
        &[
            json!({
                "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": ts(0),
                "content": "<USER_REQUEST>\n帮我检查子代理\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": ts(1_000), "model": "gemini-4-neon-xhigh",
                "tool_calls": [{
                    "name": "invoke_subagent",
                    "args": {
                        "Role": "\"Stream Auditor\"",
                        "TypeName": "\"research\"",
                        "Prompt": serde_json::to_string(prompt).unwrap(),
                    }
                }]
            }),
            json!({
                "step_index": 2, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                "created_at": ts(2_000),
                "content": format!(
                    "Created At: {}\nCompleted At: {}\nCreated the following subagent:\n{{\n  \"conversationId\":  \"{child_native}\"\n}}\nThe subagent will send you a message.",
                    ts(2_000),
                    ts(3_000)
                )
            }),
        ],
    );

    let service = Antigravity::open_for_test(dir.path()).unwrap();
    *service.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    {
        let mut saved = service.saved.lock().await;
        saved.conversations.insert(
            parent_tid.clone(),
            Conversation {
                backend: "antigravity".to_owned(),
                id: parent_tid.clone(),
                native_id: parent_native.to_owned(),
                project_id: Value::Null,
                cwd: dir.path().to_string_lossy().into_owned(),
                linux_cwd: String::new(),
                config: EnvConfig::default(),
                title: "Live Parent".to_owned(),
                model: "gemini-4-neon".to_owned(),
                effort: "xhigh".to_owned(),
                permission_mode: None,
                permission_revision: 0,
                available_modes: Vec::new(),
                created_at: base_ms,
                updated_at: base_ms,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: super::super::TRANSCRIPT_PROJECTION_VERSION,
                observed_checkpoint_step: None,
                observed_usage_step: None,
                edit_history_head: "agy-head-1".to_owned(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
                active_turn_id: Some("agy-turn-live".to_owned()),
                passive_wakeup: Default::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
                last_turn_outcome: Value::Null,
                turns: vec![json!({
                    "id": "agy-turn-live",
                    "status": "inProgress",
                    "turnStartedAtMs": base_ms,
                    "items": [{
                        "id": "u-live",
                        "type": "userMessage",
                        "sentAtMs": base_ms,
                        "content": [{ "type": "text", "text": "帮我检查子代理" }]
                    }]
                })]
                .into(),
            },
        );
    }

    // 2) 模拟真实 agy acp：tool_call + 无 rawOutput/content 的 tool_call_update(completed)
    service
        .handle_session_update(
            &parent_tid,
            &json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_live_1",
                "kind": "other",
                "title": "Run invoke_subagent",
                "status": "in_progress",
                "rawInput": { "Role": "Stream Auditor", "TypeName": "research", "Prompt": prompt }
            }),
        )
        .await;
    service
        .handle_session_update(
            &parent_tid,
            &json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_live_1",
                "kind": "other",
                "title": "Run invoke_subagent",
                "status": "completed"
            }),
        )
        .await;

    // 3) 等待异步实时回填完成：内存轮次写入 _agySubagentNativeId，且已向前端推送带 agentThreadId 的 item/updated 与 relatedThreadsChanged
    let mut bound_event = None;
    for _ in 0..40 {
        let events = service.published_events.lock().unwrap().clone();
        bound_event = events.into_iter().find(|ev| {
            ev["method"] == "item/updated"
                && ev["params"]["item"]["id"] == "agy-tool-call_live_1"
                && ev["params"]["item"]["agentThreadId"] == expected_child_tid
        });
        if bound_event.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    let bound_item = &bound_event
        .as_ref()
        .expect("实时回填应立即推送携带 agentThreadId 的 item/updated")["params"]["item"];
    assert!(
        bound_item.get("completedAtMs").is_none(),
        "活跃子代理卡片不应暴露 completedAtMs"
    );
    assert!(
        bound_item.get("_agySpawnAccepted").is_none(),
        "内部字段不得泄露给前端"
    );
    assert!(
        bound_item.get("_agySpawnCompletedAtMs").is_none(),
        "内部字段不得泄露给前端"
    );
    assert!(
        service
            .published_events
            .lock()
            .unwrap()
            .iter()
            .any(|ev| ev["method"] == "remote/relatedThreadsChanged"
                && ev["params"]["threadId"] == parent_tid),
        "实时回填成功后应通知会话菜单刷新"
    );

    // 4) 活跃期间读取 history 也必须直接返回可点击的 agentThreadId，且不含 completedAtMs
    let history = service
        .history_authorized(&json!({ "threadId": parent_tid }), None)
        .await
        .unwrap();
    let card = history["data"][0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == "agy-tool-call_live_1")
        .unwrap();
    assert_eq!(card["agentThreadId"], expected_child_tid);
    assert_eq!(card["displayStatus"], "active");
    assert_eq!(card["status"], "inProgress");
    assert!(card.get("completedAtMs").is_none());

    // 5) 写入子代理完成转录，随后会话菜单查询 relatedThreads 时应同步把正文卡片由 active 推成 completed
    write_jsonl(
        &gemini_root,
        child_native,
        "transcript.jsonl",
        &[
            json!({
                "step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE",
                "created_at": ts(3_000),
                "content": envelope(&ts(3_000), parent_native, prompt)
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": ts(4_000), "model": "gemini-4-neon-xhigh",
                "content": "审查完成"
            }),
        ],
    );
    service.published_events.lock().unwrap().clear();
    let related = service
        .related_threads_impl(&parent_tid, Some(gemini_root))
        .await
        .unwrap();
    assert_eq!(related["completedSubagentCount"], 1);

    let done_event = service
        .published_events
        .lock()
        .unwrap()
        .iter()
        .find(|ev| {
            ev["method"] == "item/updated"
                && ev["params"]["item"]["id"] == "agy-tool-call_live_1"
                && ev["params"]["item"]["agentThreadId"] == expected_child_tid
                && ev["params"]["item"]["displayStatus"] == "completed"
                && ev["params"]["item"]["status"] == "completed"
        })
        .cloned();
    assert!(
        done_event.is_some(),
        "会话菜单核对出子代理终态后应同步推送正文卡片 completed 状态"
    );
    assert!(done_event.unwrap()["params"]["item"]["completedAtMs"].is_u64());
}

#[tokio::test]
async fn reconcile_subagent_cards_persists_completed_timestamp_without_redundant_sse_broadcast() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-root");
    let parent_native = "aaaaaaaa-1111-4111-8111-111111111111";
    let child_done_native = "bbbbbbbb-2222-4222-8222-222222222222";
    let child_active_native = "cccccccc-3333-4333-8333-333333333333";
    let parent_tid = format!("antigravity-{parent_native}");
    let ts = |secs: u64| {
        chrono::DateTime::from_timestamp(1_796_150_000 + secs as i64, 0)
            .unwrap()
            .to_rfc3339()
    };
    let done_ts_ms = (1_796_150_000 + 20) * 1000;
    let active_done_ts_ms = (1_796_150_000 + 40) * 1000;

    write_jsonl(
        &gemini_root,
        child_done_native,
        "transcript.jsonl",
        &[json!({
            "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
            "created_at": ts(20), "model": "gemini-4-neon-xhigh",
            "content": "已完成"
        })],
    );
    write_jsonl(
        &gemini_root,
        child_active_native,
        "transcript.jsonl",
        &[json!({
            "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
            "created_at": ts(40), "model": "gemini-4-neon-xhigh",
            "content": "刚刚完成"
        })],
    );

    let mut turns = vec![
        // 旧历史轮次：卡片早已处于 completed，仅缺 completedAtMs 时间戳对齐
        json!({
            "id": "agy-turn-old",
            "status": "completed",
            "items": [{
                "id": "agy-tool-old",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "tool": "spawn_agent",
                "displayName": "Historical Auditor",
                "status": "completed",
                "displayStatus": "completed",
                "_agySubagentNativeId": child_done_native
            }]
        }),
        // 活跃跃迁轮次：卡片仍停在 active/inProgress，需要推送可见终态跃迁
        json!({
            "id": "agy-turn-recent",
            "status": "completed",
            "items": [{
                "id": "agy-tool-recent",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "tool": "spawn_agent",
                "displayName": "Recent Auditor",
                "status": "inProgress",
                "displayStatus": "active",
                "_agySubagentNativeId": child_active_native
            }]
        }),
    ];

    let resolved = vec![
        ResolvedSubagent {
            thread_id: child_id(&parent_tid, child_done_native).unwrap(),
            parent_thread_id: parent_tid.clone(),
            native_id: child_done_native.to_owned(),
            parent_native_id: parent_native.to_owned(),
            name: "Historical Auditor".to_owned(),
            model: String::new(),
            effort: String::new(),
            status: "completed",
            outcome: Some("completed"),
            started_at_ms: done_ts_ms - 5_000,
            updated_at_ms: done_ts_ms,
            completed_at_ms: Some(done_ts_ms),
            elapsed_ms: 5_000,
            token_usage: Value::Null,
        },
        ResolvedSubagent {
            thread_id: child_id(&parent_tid, child_active_native).unwrap(),
            parent_thread_id: parent_tid.clone(),
            native_id: child_active_native.to_owned(),
            parent_native_id: parent_native.to_owned(),
            name: "Recent Auditor".to_owned(),
            model: String::new(),
            effort: String::new(),
            status: "completed",
            outcome: Some("completed"),
            started_at_ms: active_done_ts_ms - 5_000,
            updated_at_ms: active_done_ts_ms,
            completed_at_ms: Some(active_done_ts_ms),
            elapsed_ms: 5_000,
            token_usage: Value::Null,
        },
    ];

    let outcome = reconcile_turn_subagent_cards_with_changes(&mut turns, &resolved);
    assert!(outcome.persisted_any, "时间戳对齐与状态跃迁均须触发持久化");
    assert_eq!(
        turns[0]["items"][0]["completedAtMs"].as_u64(),
        Some(done_ts_ms),
        "旧轮次 completedAtMs 仍须准确写回落盘数据"
    );
    assert_eq!(
        turns[1]["items"][0]["displayStatus"], "completed",
        "新跃迁轮次必须更新为 completed"
    );
    assert_eq!(
        outcome.visible_changes,
        vec![(1, 0)],
        "仅对发生可见状态跃迁的卡片推送 SSE，不得对纯 completedAtMs 对齐的旧轮次广播冗余 item/updated"
    );

    // 仅含纯 completedAtMs 对齐的场景：persisted_any=true，visible_changes 为空
    let mut only_timestamp = vec![json!({
        "id": "agy-turn-old-only",
        "status": "completed",
        "items": [{
            "id": "agy-tool-old-only",
            "type": "collabAgentToolCall",
            "source": "antigravity",
            "tool": "spawn_agent",
            "displayName": "Historical Auditor",
            "status": "completed",
            "displayStatus": "completed",
            "_agySubagentNativeId": child_done_native
        }]
    })];
    let ts_only = reconcile_turn_subagent_cards_with_changes(&mut only_timestamp, &resolved);
    assert!(ts_only.persisted_any);
    assert!(ts_only.visible_changes.is_empty());
    assert_eq!(
        only_timestamp[0]["items"][0]["completedAtMs"].as_u64(),
        Some(done_ts_ms)
    );
}

#[tokio::test]
async fn rewind_watermark_blocks_binding_and_scan_excludes_rewound_branch() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-root");
    let parent_native = "11111111-1111-4111-8111-111111111111";
    let rewound_child = "22222222-2222-4222-8222-222222222222";
    let active_child = "33333333-3333-4333-8333-333333333333";
    let parent_tid = format!("antigravity-{parent_native}");
    let prompt = "请排查 Antigravity 倒带分支子代理是否被错误恢复到活跃列表";

    // 构造含倒带分支的父转录：step 1-2 属于旧分支，后续再次从 step 1 开始的新分支覆盖它
    write_jsonl(
        &gemini_root,
        parent_native,
        "transcript.jsonl",
        &[
            json!({
                "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-02T03:00:00Z",
                "content": "<USER_REQUEST>\n原提问\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-02T03:00:01Z",
                "tool_calls": [{
                    "name": "invoke_subagent",
                    "args": { "Role": "\"Rewound Auditor\"", "Prompt": serde_json::to_string(prompt).unwrap() }
                }]
            }),
            json!({
                "step_index": 2, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                "created_at": "2026-12-02T03:00:02Z",
                "content": format!("Created the following subagent:\n{{\n  \"conversationId\": \"{rewound_child}\"\n}}")
            }),
            // 倒带后重新发送 USER_INPUT（step_index 回退到 0 且时间更新），再重新执行 step 1-2
            json!({
                "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
                "created_at": "2026-12-02T03:05:00Z",
                "content": "<USER_REQUEST>\n编辑后的新提问\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                "created_at": "2026-12-02T03:05:01Z",
                "tool_calls": [{
                    "name": "invoke_subagent",
                    "args": { "Role": "\"Active Auditor\"", "Prompt": serde_json::to_string(prompt).unwrap() }
                }]
            }),
            json!({
                "step_index": 2, "source": "MODEL", "type": "GENERIC", "status": "DONE",
                "created_at": "2026-12-02T03:05:02Z",
                "content": format!("Created the following subagent:\n{{\n  \"conversationId\": \"{active_child}\"\n}}")
            }),
        ],
    );

    let scanned = scan_parent_subagents(&parent_tid, parent_native, &[], Some(&gemini_root), false);
    assert!(scanned.complete);
    let found_ids: Vec<&str> = scanned
        .entries
        .iter()
        .map(|e| e.rec.native_id.as_str())
        .collect();
    assert_eq!(
        found_ids,
        vec![active_child],
        "倒带废弃分支的子代理不得出现在扫描结果中"
    );

    // 设置 rewound_transcript_len >= 文件长度时，backfill_unbound_subagents_from_transcript 必须拦截旧内容回填
    let transcript_len = std::fs::metadata(
        gemini_root
            .join("antigravity-cli/brain")
            .join(parent_native)
            .join(".system_generated/logs/transcript.jsonl"),
    )
    .unwrap()
    .len();
    let service = Antigravity::open_for_test(dir.path()).unwrap();
    *service.test_gemini_root.lock().unwrap() = Some(gemini_root);
    {
        let mut saved = service.saved.lock().await;
        saved.conversations.insert(
            parent_tid.clone(),
            Conversation {
                backend: "antigravity".to_owned(),
                id: parent_tid.clone(),
                native_id: parent_native.to_owned(),
                project_id: Value::Null,
                cwd: dir.path().to_string_lossy().into_owned(),
                linux_cwd: String::new(),
                config: EnvConfig::default(),
                title: "Rewound Parent".to_owned(),
                model: "gemini-4-neon".to_owned(),
                effort: "xhigh".to_owned(),
                permission_mode: None,
                permission_revision: 0,
                available_modes: Vec::new(),
                created_at: 1_796_180_400_000,
                updated_at: 1_796_180_400_000,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: super::super::TRANSCRIPT_PROJECTION_VERSION,
                observed_checkpoint_step: None,
                observed_usage_step: None,
                edit_history_head: "agy-head-rewind".to_owned(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
                active_turn_id: None,
                passive_wakeup: Default::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: Some(transcript_len),
                last_turn_outcome: Value::Null,
                turns: vec![json!({
                    "id": "agy-turn-after-rewind",
                    "status": "completed",
                    "turnStartedAtMs": 1_796_180_700_000u64,
                    "items": [{
                        "id": "agy-tool-after-rewind",
                        "type": "collabAgentToolCall",
                        "source": "antigravity",
                        "tool": "spawn_agent",
                        "displayName": "Active Auditor",
                        "displayStatus": "active",
                        "status": "inProgress",
                        "_agySpawnAccepted": true,
                        "arguments": { "Role": "Active Auditor", "Prompt": prompt }
                    }]
                })]
                .into(),
            },
        );
    }
    assert_eq!(
        service
            .backfill_unbound_subagents_from_transcript(&parent_tid, None, false, false)
            .await,
        0,
        "文件尚未增长越过倒带水位时不得回填旧子代理"
    );
}

#[test]
fn active_turn_skips_unaccepted_sibling_and_parent_failure_preserves_accepted_spawn() {
    let parent_native = "11111111-1111-4111-8111-111111111119";
    let child_native = "44444444-4444-4444-8444-444444444444";
    let prompt = "校验并行启动两个同名子代理时未受理卡片绝不抢绑另一张已受理卡片的 ID";
    let candidates = vec![SubagentSpawnCandidate {
        native_id: child_native.to_owned(),
        display_name: "Twin Auditor".to_owned(),
        role: "Twin Auditor".to_owned(),
        type_name: "research".to_owned(),
        requested_model: String::new(),
        prompt_raw: serde_json::to_string(prompt).unwrap(),
        turn_user_texts: vec!["检查并行子代理".to_owned()],
        turn_started_at_ms: 1_796_182_000_000,
        completed_at_ms: Some(1_796_182_001_000),
        display_status: "active".to_owned(),
    }];
    let mut turns = vec![json!({
        "id": "agy-turn-active",
        "status": "inProgress",
        "turnStartedAtMs": 1_796_182_000_000u64,
        "items": [
            {
                "id": "u-1",
                "type": "userMessage",
                "content": [{ "type": "text", "text": "检查并行子代理" }]
            },
            // 卡片 1 仍在执行中（未收到 tool_call_update completed），不能提前绑定
            {
                "id": "agy-tool-unaccepted",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "tool": "spawn_agent",
                "displayName": "Twin Auditor",
                "displayStatus": "active",
                "status": "inProgress",
                "startedAtMs": 1_796_182_000_100u64,
                "arguments": { "Role": "Twin Auditor", "Prompt": prompt }
            },
            // 卡片 2 已受理（_agySpawnAccepted: true），应绑定 child_native
            {
                "id": "agy-tool-accepted",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "tool": "spawn_agent",
                "displayName": "Twin Auditor",
                "displayStatus": "active",
                "status": "inProgress",
                "startedAtMs": 1_796_182_000_200u64,
                "_agySpawnAccepted": true,
                "_agySpawnCompletedAtMs": 1_796_182_001_000u64,
                "arguments": { "Role": "Twin Auditor", "Prompt": prompt }
            }
        ]
    })];

    let changed = bind_managed_turn_subagents(
        parent_native,
        &mut turns,
        &candidates,
        Some("agy-turn-active"),
    );
    assert_eq!(changed.len(), 1);
    assert!(
        turns[0]["items"][1].get("_agySubagentNativeId").is_none(),
        "活跃轮次里未受理的兄弟卡片不得提前绑定"
    );
    assert_eq!(turns[0]["items"][2]["_agySubagentNativeId"], child_native);

    // 父轮次失败收尾时，已受理但尚未绑定的子代理卡片不得被误改成 failed；未受理卡片则照常收尾为 failed
    let mut fail_turn = json!({
        "id": "agy-turn-fail",
        "status": "inProgress",
        "items": [
            {
                "id": "agy-tool-pending",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "displayStatus": "active",
                "status": "inProgress"
            },
            {
                "id": "agy-tool-accepted-unbound",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "displayStatus": "active",
                "status": "inProgress",
                "_agySpawnAccepted": true
            }
        ]
    });
    projection::finalize_turn_items(&mut fail_turn, true, false, 1_796_182_010_000);
    assert_eq!(fail_turn["items"][0]["status"], "failed");
    assert_eq!(
        fail_turn["items"][1]["status"], "inProgress",
        "已受理但尚未异步回填 ID 的子代理卡片不得被父轮失败覆盖"
    );
}

#[tokio::test]
async fn interrupted_card_excluded_and_incomplete_discovery_blocks_status_writeback() {
    let interrupted_card = json!({
        "id": "agy-tool-int",
        "type": "collabAgentToolCall",
        "source": "antigravity",
        "displayStatus": "interrupted",
        "status": "interrupted"
    });
    assert!(
        !is_unbound_managed_subagent_card(&interrupted_card),
        "已中断的未绑定卡片不得再被视为待回填目标"
    );

    // 父转录缺失导致 discovery.complete == false 时，related_threads_impl 不得把已绑定卡片覆写成 interrupted
    let dir = tempfile::tempdir().unwrap();
    let empty_root = dir.path().join("empty-gemini-root");
    let parent_native = "55555555-5555-4555-8555-555555555555";
    let child_native = "66666666-6666-4666-8666-666666666666";
    let parent_tid = format!("antigravity-{parent_native}");
    let service = Antigravity::open_for_test(dir.path()).unwrap();
    *service.test_gemini_root.lock().unwrap() = Some(empty_root.clone());
    {
        let mut saved = service.saved.lock().await;
        saved.conversations.insert(
            parent_tid.clone(),
            Conversation {
                backend: "antigravity".to_owned(),
                id: parent_tid.clone(),
                native_id: parent_native.to_owned(),
                project_id: Value::Null,
                cwd: dir.path().to_string_lossy().into_owned(),
                linux_cwd: String::new(),
                config: EnvConfig::default(),
                title: "Incomplete Discovery Parent".to_owned(),
                model: "gemini-4-neon".to_owned(),
                effort: "xhigh".to_owned(),
                permission_mode: None,
                permission_revision: 0,
                available_modes: Vec::new(),
                created_at: 1_796_182_000_000,
                updated_at: 1_796_182_000_000,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: false,
                history_loaded: true,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: super::super::TRANSCRIPT_PROJECTION_VERSION,
                observed_checkpoint_step: None,
                observed_usage_step: None,
                edit_history_head: "agy-head-inc".to_owned(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
                active_turn_id: None,
                passive_wakeup: Default::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
                last_turn_outcome: Value::Null,
                turns: vec![json!({
                    "id": "agy-turn-1",
                    "status": "completed",
                    "items": [{
                        "id": "agy-tool-bound",
                        "type": "collabAgentToolCall",
                        "source": "antigravity",
                        "displayStatus": "active",
                        "status": "inProgress",
                        "_agySubagentNativeId": child_native
                    }]
                })]
                .into(),
            },
        );
    }
    // 写入含损坏行的父转录以触发 discovery.complete = false
    let logs = empty_root
        .join("antigravity-cli/brain")
        .join(parent_native)
        .join(".system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    std::fs::write(logs.join("transcript.jsonl"), "{corrupt json line\n").unwrap();

    let related = service
        .related_threads_impl(&parent_tid, Some(empty_root))
        .await
        .unwrap();
    assert_eq!(related["subagentsComplete"], false);

    let saved = service.saved.lock().await;
    let card = &saved.conversations[&parent_tid].turns[0]["items"][0];
    assert_eq!(
        card["displayStatus"], "active",
        "discovery 不完整时严禁将正文已绑定卡片错误写回为 interrupted"
    );
}

#[test]
fn prompt_matching_handles_crlf_too_short_literal_marker_and_time_conflict() {
    let parent_native = "11111111-1111-4111-8111-111111111120";
    let full_prompt = "核对 Antigravity 截断提示词前缀与时间冲突保护边界条件是否严密";
    let raw_json = serde_json::to_string(full_prompt).unwrap();
    let prefix: String = raw_json.chars().take(24).collect();
    let crlf_truncated = format!("{prefix}\r\n<truncated 256 bytes>");
    assert_eq!(
        prompt_match_kind(full_prompt, &crlf_truncated),
        PromptMatch::TruncatedPrefix,
        "CRLF 截断尾标应正确解码前缀并命中 TruncatedPrefix"
    );

    assert_eq!(prompt_match_kind("short", "\"short\""), PromptMatch::Exact);
    assert_eq!(
        prompt_match_kind("short", "\"sh\n<truncated 10 bytes>"),
        PromptMatch::TooShort,
        "短于 16 字符的截断前缀应返回 TooShort 而非 Missing"
    );

    // 正文内部包含字面 "\n<truncated " 但没有完整数字尾标时，不得误判为截断前缀
    let literal_prompt = "说明日志格式：\n<truncated 示例文本> 请保留原文";
    assert_eq!(
        prompt_match_kind(literal_prompt, literal_prompt),
        PromptMatch::Exact
    );
    assert_eq!(
        prompt_match_kind(
            "说明日志格式：其它完全不同的任务内容",
            "说明日志格式：\n<truncated 示例文本> 请保留原文"
        ),
        PromptMatch::Mismatch
    );

    // TruncatedPrefix 遇到 >10 分钟时间冲突时不得跨时间段误绑
    let candidates = vec![SubagentSpawnCandidate {
        native_id: "77777777-7777-4777-8777-777777777777".to_owned(),
        display_name: "Auditor".to_owned(),
        role: "Auditor".to_owned(),
        type_name: "research".to_owned(),
        requested_model: String::new(),
        prompt_raw: crlf_truncated,
        turn_user_texts: vec!["核对边界".to_owned()],
        turn_started_at_ms: 1_700_000_000_000,
        completed_at_ms: Some(1_700_000_001_000),
        display_status: "completed".to_owned(),
    }];
    let mut turns = vec![json!({
        "id": "agy-turn-far",
        "status": "completed",
        "turnStartedAtMs": 1_700_001_000_000u64, // 相差 1000s > 600s
        "items": [
            { "id": "u", "type": "userMessage", "content": [{ "type": "text", "text": "核对边界" }] },
            {
                "id": "agy-tool-far",
                "type": "collabAgentToolCall",
                "source": "antigravity",
                "displayName": "Auditor",
                "displayStatus": "active",
                "status": "inProgress",
                "_agySpawnCompletedAtMs": 1_700_001_001_000u64,
                "arguments": { "Role": "Auditor", "Prompt": full_prompt }
            }
        ]
    })];
    assert!(
        bind_managed_turn_subagents(parent_native, &mut turns, &candidates, None).is_empty(),
        "超过 10 分钟时间冲突时不得使用 TruncatedPrefix 跨轮误绑"
    );
}

#[test]
#[ignore = "需通过 ELVES_AGY_REAL_PARENT_ID 指定本机真实 AGY 会话 ID，仅只读核对"]
fn reads_real_local_antigravity_parent_subagents_read_only() {
    let parent_native =
        std::env::var("ELVES_AGY_REAL_PARENT_ID").expect("ELVES_AGY_REAL_PARENT_ID");
    let root = directories::BaseDirs::new()
        .unwrap()
        .home_dir()
        .join(".gemini");
    let parent_tid = format!("antigravity-{parent_native}");
    let scanned = scan_parent_subagents(&parent_tid, &parent_native, &[], Some(&root), false);
    assert!(
        scanned.complete,
        "真实父会话转录扫描应完整: {:?}",
        scanned.error
    );
    let need_ids: Vec<String> = scanned
        .entries
        .iter()
        .filter(|e| e.needs_occupancy)
        .map(|e| e.rec.native_id.clone())
        .collect();
    let occupancy = local_store::local_session_occupancy(&root, &need_ids);
    let resolved = finalize_scanned_subagents(scanned.entries, false, &occupancy);
    assert!(!resolved.is_empty(), "应发现至少一个真实子智能体");
    for item in &resolved {
        eprintln!(
            "real subagent: id={} name={:?} model={:?} effort={:?} status={} outcome={:?} elapsed={}ms",
            item.native_id,
            item.name,
            item.model,
            item.effort,
            item.status,
            item.outcome,
            item.elapsed_ms
        );
        let parsed = local_store::read_subagent_local_transcript(
            &root,
            &item.native_id,
            &item.parent_native_id,
        )
        .expect("子智能体转录应可解析");
        assert!(!parsed.turns.is_empty());
        assert_eq!(parsed.turns[0]["items"][0]["type"], "userMessage");
    }
}

#[test]
fn discovers_run_workflow_children_from_summary_db_while_excluding_rewound_subagents() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let parent_native = "11111111-1111-4111-8111-111111111111";
    let workflow_child = "22222222-2222-4222-8222-222222222222";
    let rewound_child = "33333333-3333-4333-8333-333333333333";

    let cli_dir = root.join("antigravity-cli");
    let parent_logs = cli_dir
        .join("brain")
        .join(parent_native)
        .join(".system_generated/logs");
    let child_logs = cli_dir
        .join("brain")
        .join(workflow_child)
        .join(".system_generated/logs");
    std::fs::create_dir_all(&parent_logs).unwrap();
    std::fs::create_dir_all(&child_logs).unwrap();

    // 父转录包含一段已 /rewind 的 invoke_subagent 与已 /rewind 的 run_workflow，以及生效分支中的 run_workflow。
    let rewound_wf_child = "44444444-4444-4444-8444-444444444444";
    let ghost_wf_child = "55555555-5555-4555-8555-555555555555";
    let rewound_wf_logs = cli_dir
        .join("brain")
        .join(rewound_wf_child)
        .join(".system_generated/logs");
    std::fs::create_dir_all(&rewound_wf_logs).unwrap();

    let parent_jsonl = [
        json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T01:00:00Z","content":"旧请求"}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"2026-12-06T01:00:01Z","tool_calls":[{"name":"invoke_subagent","args":{"Role":"旧代理","TypeName":"research","Prompt":"x"}},{"name":"run_workflow","args":{"Description":"旧工作流"}}]}),
        json!({"type":"GENERIC","step_index":2,"status":"DONE","source":"MODEL","created_at":"2026-12-06T01:00:02Z","content":format!("Created the following subagent:\n{{\"conversationId\":\"{rewound_child}\"}}")}),
        json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T01:05:00Z","content":"新工作流请求"}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"2026-12-06T01:05:01Z","tool_calls":[{"name":"run_workflow","args":{"Description":"并行检查"}}]}),
    ]
    .iter()
    .map(ToString::to_string)
    .collect::<Vec<_>>()
    .join("\n");
    std::fs::write(
        parent_logs.join("transcript_full.jsonl"),
        format!("{parent_jsonl}\n"),
    )
    .unwrap();
    // 真实时序：子转录 01:05:02 开始、01:05:05.100 完成，摘要库晚 400ms 写为 01:05:05.500；
    // finalize 后必须正确识别为 completed 且耗时 ~3.1s（绝非 interrupted / active 或 0ms）。
    std::fs::write(
        child_logs.join("transcript.jsonl"),
        format!(
            "{}\n{}\n",
            json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T01:05:02.000Z","content":"执行检查"}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"2026-12-06T01:05:05.100Z","model":"gemini-4-neon","content":"工作流节点完成"})
        ),
    )
    .unwrap();
    std::fs::write(
        rewound_wf_logs.join("transcript.jsonl"),
        format!(
            "{}\n",
            json!({"type":"PLANNER_RESPONSE","step_index":0,"status":"DONE","created_at":"2026-12-06T01:00:05.000Z","content":"已回退的工作流节点"})
        ),
    )
    .unwrap();

    let conn = rusqlite::Connection::open(cli_dir.join("conversation_summaries.db")).unwrap();
    conn.execute(
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT, preview TEXT, last_modified_time TEXT, app_data_dir TEXT)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
        rusqlite::params![
            workflow_child,
            parent_native,
            "Workflow 检查节点",
            "2026-12-06T01:05:05.500Z"
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
        rusqlite::params![
            rewound_child,
            parent_native,
            "被回退的子代理",
            "2026-12-06T01:00:03Z"
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
        rusqlite::params![
            rewound_wf_child,
            parent_native,
            "被回退的 Workflow",
            "2026-12-06T01:00:05Z"
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
        rusqlite::params![
            ghost_wf_child,
            parent_native,
            "无盘文件幽灵节点",
            "2026-12-06T01:05:06Z"
        ],
    )
    .unwrap();
    drop(conn);

    let parent_tid = format!("antigravity-{parent_native}");
    let scanned = scan_parent_subagents(&parent_tid, parent_native, &[], Some(root), false);
    assert!(scanned.complete, "{:?}", scanned.error);
    let ids: Vec<&str> = scanned
        .entries
        .iter()
        .map(|e| e.rec.native_id.as_str())
        .collect();
    assert_eq!(
        ids,
        vec![workflow_child],
        "应发现有效 run_workflow 子会话，并排除已 /rewind 的子代理、已 /rewind 的 workflow 与无盘文件幽灵行"
    );
    assert_eq!(scanned.entries[0].rec.name, "Workflow 检查节点");
    assert_eq!(scanned.entries[0].rec.type_name, "workflow");

    let resolved = finalize_scanned_subagents(scanned.entries, false, &BTreeMap::new());
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].status, "idle");
    assert_eq!(
        resolved[0].outcome,
        Some("completed"),
        "摘要库晚于末步落盘不得误判为 interrupted"
    );
    assert_eq!(
        resolved[0].elapsed_ms, 3100,
        "workflow 子代理耗时应按首末步差计算，不得恒为 0ms"
    );

    // turns_subagent_signature 必须覆盖 run_workflow 状态变更。
    let sig_empty = turns_subagent_signature(&[] as &[Value]);
    let sig_wf = turns_subagent_signature(&[json!({
        "id": "t1",
        "turnStartedAtMs": 1000,
        "items": [{ "id": "wf-1", "type": "dynamicToolCall", "tool": "run_workflow", "status": "completed" }]
    })]);
    assert_ne!(
        sig_empty, sig_wf,
        "turns_subagent_signature 必须感知 run_workflow"
    );

    // 非本地（WSL）扫描不得直开 9P SQLite，须标记 needs_wsl_workflow_discovery 交由异步 WSL 只读查询处理。
    let wsl_scan = scan_parent_subagents_with_options(
        &parent_tid,
        parent_native,
        &[],
        Some(root),
        false,
        false,
        None,
    );
    assert!(wsl_scan.needs_wsl_workflow_discovery);
    assert!(wsl_scan.entries.is_empty());

    // 两段式时间窗口边界回归：2 秒内的后续回合事件不得覆盖真正前置事件，零时间戳生效事件须保守放行。
    assert!(
        !is_workflow_child_rewound(1100, &[(1000, true), (2900, false)]),
        "生效 Turn 1 子代理不得被 1.8s 后的已回退 Turn 2 误杀"
    );
    assert!(
        is_workflow_child_rewound(1100, &[(1000, false), (2900, true)]),
        "已回退 Turn 1 子代理不得被 1.8s 后的新 Turn 2 复活"
    );
    assert!(
        !is_workflow_child_rewound(1500, &[(1000, false), (0, true)]),
        "生效分支缺少时间戳时应保守不排除有效子代理"
    );
    assert!(
        !is_workflow_child_rewound(100_000, &[(10_000, false), (100_420, true)]),
        "历史回退事件不得架空 2s 容差窗误杀秒级/毫秒级时钟差下新启动的有效子代理"
    );

    // 同 step_index 先 RUNNING（带创建回执）后 ERROR 升级：不得重复建 spawns，且必须传递 spawn_failed；
    // 末槽位停在后台 run_command RUNNING 后出现孤立创建回执时，Overflow 须放行兜底补收。
    let mut obs = SubagentObserver::default();
    let mut turns = vec![json!({
        "id": "t-obs",
        "items": [{
            "id": "agy-local-tool-1-0",
            "type": "collabAgentToolCall",
            "tool": "spawn_agent",
            "status": "completed",
        }]
    })];
    obs.observe(
        parent_native,
        &json!({"type":"PLANNER_RESPONSE","step_index":1,"source":"MODEL","status":"DONE","tool_calls":[{"name":"invoke_subagent","args":{"Role":"校验","TypeName":"research","Prompt":"check"}}]}),
        1000,
        &mut turns,
    );
    let child_dup = "66666666-6666-4666-8666-666666666666";
    obs.observe(
        parent_native,
        &json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"RUNNING","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_dup}\"}}")}),
        1100,
        &mut turns,
    );
    obs.observe(
        parent_native,
        &json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"ERROR","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_dup}\"}}")}),
        1200,
        &mut turns,
    );
    // 后台 run_command 占满末槽位停在 RUNNING 后，更晚的孤立创建回执必须能落入兜底。
    obs.observe(
        parent_native,
        &json!({"type":"PLANNER_RESPONSE","step_index":3,"source":"MODEL","status":"DONE","tool_calls":[{"name":"run_command","args":{"CommandLine":"npm run dev"}}]}),
        1300,
        &mut turns,
    );
    obs.observe(
        parent_native,
        &json!({"type":"GENERIC","step_index":4,"source":"MODEL","status":"RUNNING","content":"background started"}),
        1400,
        &mut turns,
    );
    let child_orphan = "77777777-7777-4777-8777-777777777777";
    obs.observe(
        parent_native,
        &json!({"type":"GENERIC","step_index":7,"source":"MODEL","status":"DONE","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_orphan}\"}}")}),
        1500,
        &mut turns,
    );
    assert_eq!(turns[0]["items"][0]["status"], "failed");
    assert_eq!(
        obs.spawns.len(),
        1,
        "同 step RUNNING+ERROR 不得重复 push spawns"
    );
    assert_eq!(obs.spawns[0].display_status, "failed");
    let discovered = obs.into_discovered();
    assert_eq!(
        discovered.len(),
        2,
        "应同时保留同 step 升级项与 Overflow 兜底项"
    );
    assert!(
        discovered
            .iter()
            .any(|r| r.native_id == child_dup && r.spawn_failed)
    );
    assert!(discovered.iter().any(|r| r.native_id == child_orphan));

    // 回归：卡片回写 status="failed" 的 collect_from_turns 记录经 merge_from 合并到权威 spawn_failed=false 时，
    // 绝不得把恢复/续跑的子代理重新锁死为 spawn_failed=true。
    let mut authoritative = DiscoveredSubagent {
        native_id: "88888888-8888-4888-8888-888888888888".to_owned(),
        parent_native_id: parent_native.to_owned(),
        name: "已恢复子代理".to_owned(),
        type_name: "research".to_owned(),
        requested_model: String::new(),
        started_at_ms: 1000,
        last_activation_ms: 1000,
        fallback_updated_at_ms: 0,
        activation_count: 1,
        last_reply_ms: None,
        reply_count: 0,
        killed_at_ms: None,
        spawn_failed: false,
    };
    let mut stale_failed_card = authoritative.clone();
    stale_failed_card.spawn_failed = true;
    authoritative.merge_from(stale_failed_card);
    assert!(
        !authoritative.spawn_failed,
        "回写失败卡片不得经 merge_from 污染权威 spawn_failed=false"
    );

    // 回归：同 step_index 的 RUNNING 与迟到 DONE/ERROR 之间若已到达该子代理的 SYSTEM_MESSAGE 回信，
    // 卡片与 spawns 必须保持 completed 且清除 spawn_failed，绝不倒退为 active/failed。
    let mut obs_reply = SubagentObserver::default();
    let mut turns_reply = vec![json!({
        "id": "t-reply-race",
        "items": [{
            "id": "agy-local-tool-1-0",
            "type": "collabAgentToolCall",
            "tool": "spawn_agent",
            "status": "inProgress",
        }]
    })];
    let child_reply = "99999999-9999-4999-8999-999999999999";
    obs_reply.observe(
        parent_native,
        &json!({"type":"PLANNER_RESPONSE","step_index":1,"source":"MODEL","status":"DONE","tool_calls":[
            {"name":"invoke_subagent","args":{"Role":"速回","TypeName":"research","Prompt":"fast"}},
            {"name":"read_file","args":{"Path":"a.rs"}}
        ]}),
        0,
        &mut turns_reply,
    );
    let base_ts = 1_796_515_201_000_u64; // 2026-12-06T00:00:01Z
    obs_reply.observe(
        parent_native,
        &json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"RUNNING","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_reply}\"}}")}),
        base_ts,
        &mut turns_reply,
    );
    obs_reply.observe(
        parent_native,
        &json!({"type":"SYSTEM_MESSAGE","step_index":3,"source":"SYSTEM","content":format!("{SYSTEM_ENVELOPE}\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T00:00:02Z sender={child_reply} priority=MESSAGE_PRIORITY_NORMAL content=done\n</SYSTEM_MESSAGE>")}),
        base_ts + 1_000,
        &mut turns_reply,
    );
    obs_reply.observe(
        parent_native,
        &json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"DONE","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_reply}\"}}")}),
        base_ts + 2_000,
        &mut turns_reply,
    );
    assert_eq!(turns_reply[0]["items"][0]["status"], "completed");
    assert_eq!(turns_reply[0]["items"][0]["displayStatus"], "completed");
    assert_eq!(obs_reply.spawns[0].display_status, "completed");
    let reply_disc = obs_reply.into_discovered();
    assert!(!reply_disc[0].spawn_failed);
    assert!(parent_reply_covers_latest_activation(&reply_disc[0]).is_some());

    // 孤立兜底分支（无 batch）下同样须复用已有 last_activation_ms，避免迟到 DONE 破坏回信覆盖判定。
    let mut obs_orphan_reply = SubagentObserver::default();
    let mut empty_turns = Vec::new();
    let child_orphan_reply = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    obs_orphan_reply.observe(
        parent_native,
        &json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"RUNNING","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_orphan_reply}\"}}")}),
        base_ts,
        &mut empty_turns,
    );
    obs_orphan_reply.observe(
        parent_native,
        &json!({"type":"SYSTEM_MESSAGE","step_index":3,"source":"SYSTEM","content":format!("{SYSTEM_ENVELOPE}\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T00:00:02Z sender={child_orphan_reply} priority=MESSAGE_PRIORITY_NORMAL content=done\n</SYSTEM_MESSAGE>")}),
        base_ts + 1_000,
        &mut empty_turns,
    );
    obs_orphan_reply.observe(
        parent_native,
        &json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"DONE","content":format!("Created the following subagent:\n{{\"conversationId\":\"{child_orphan_reply}\"}}")}),
        base_ts + 2_000,
        &mut empty_turns,
    );
    let orphan_disc = obs_orphan_reply.into_discovered();
    assert!(parent_reply_covers_latest_activation(&orphan_disc[0]).is_some());
}

fn agy_test_ts(secs: u64) -> String {
    chrono::DateTime::from_timestamp(1_797_000_000 + secs as i64, 0)
        .unwrap()
        .to_rfc3339()
}

fn agy_test_uuid(tag: u32, idx: usize) -> String {
    format!("{tag:08x}-0000-4000-8000-{idx:012}")
}

fn make_test_parent_conversation(
    parent_tid: &str,
    parent_native: &str,
    cwd: &Path,
    active: bool,
) -> Conversation {
    Conversation {
        backend: "antigravity".to_owned(),
        id: parent_tid.to_owned(),
        native_id: parent_native.to_owned(),
        project_id: Value::Null,
        cwd: cwd.to_string_lossy().into_owned(),
        linux_cwd: String::new(),
        config: EnvConfig::default(),
        title: "AGY-014 Test Parent".to_owned(),
        model: "gemini-4-neon".to_owned(),
        effort: "xhigh".to_owned(),
        permission_mode: None,
        permission_revision: 0,
        available_modes: Vec::new(),
        created_at: 1_797_000_000_000,
        updated_at: 1_797_000_001_000,
        pinned: false,
        unread: false,
        deleted: false,
        discovered: false,
        history_loaded: true,
        local_transcript_mtime_ms: 0,
        local_transcript_len: 0,
        local_projection_version: super::super::TRANSCRIPT_PROJECTION_VERSION,
        observed_checkpoint_step: None,
        observed_usage_step: None,
        edit_history_head: "agy-head-014".to_owned(),
        token_usage: Value::Null,
        goal: Value::Null,
        supports_native_goal: None,
        supports_native_fork: None,
        supports_native_fork_history: None,
        supports_native_side: None,
        forked_from: None,
        side: None,
        remote_queue: crate::antigravity::queue::AntigravityQueue::default(),
        active_turn_id: active.then(|| "agy-turn-live".to_owned()),
        passive_wakeup: Default::default(),
        compaction: json!({ "state": "idle" }),
        compaction_model_restore: None,
        superseded_native_ids: Vec::new(),
        rewound_transcript_len: None,
        last_turn_outcome: Value::Null,
        turns: Vec::new().into(),
    }
}

fn write_parent_spawns(
    root: &Path,
    parent_native: &str,
    children: &[(String, String, u64, bool)],
    extra_run_workflow: bool,
) {
    let mut rows = vec![json!({
        "step_index": 0,
        "source": "USER",
        "type": "USER_INPUT",
        "status": "DONE",
        "created_at": agy_test_ts(0),
        "content": "<USER_REQUEST>批量派发子智能体</USER_REQUEST>"
    })];
    let mut step = 1u64;
    if extra_run_workflow {
        rows.push(json!({
            "step_index": step,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "created_at": agy_test_ts(1),
            "tool_calls": [{ "name": "run_workflow", "args": { "Description": "workflow check" } }]
        }));
        step += 1;
    }
    for (child_native, role, spawn_sec, has_reply) in children {
        rows.push(json!({
            "step_index": step,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "created_at": agy_test_ts(*spawn_sec),
            "model": "gemini-4-neon-xhigh",
            "tool_calls": [{
                "name": "invoke_subagent",
                "args": { "Role": format!("\"{role}\""), "TypeName": "\"research\"" }
            }]
        }));
        step += 1;
        rows.push(json!({
            "step_index": step,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "DONE",
            "created_at": agy_test_ts(*spawn_sec),
            "content": format!("Created the following subagent:\n{{\"conversationId\":\"{child_native}\"}}")
        }));
        step += 1;
        if *has_reply {
            let reply_ts = agy_test_ts(spawn_sec.saturating_add(1));
            rows.push(json!({
                "step_index": step,
                "source": "SYSTEM",
                "type": "SYSTEM_MESSAGE",
                "status": "DONE",
                "created_at": reply_ts,
                "content": envelope(&reply_ts, child_native, "任务已完成")
            }));
            step += 1;
        }
    }
    write_jsonl(root, parent_native, "transcript.jsonl", &rows);
}

fn write_child_transcript_state(
    root: &Path,
    parent_native: &str,
    child_native: &str,
    start_sec: u64,
    completed: bool,
    nested_children: &[(String, String, u64, bool)],
) {
    let start_ts = agy_test_ts(start_sec);
    let mut rows = vec![json!({
        "step_index": 0,
        "source": "SYSTEM",
        "type": "SYSTEM_MESSAGE",
        "status": "DONE",
        "created_at": start_ts,
        "content": envelope(&start_ts, parent_native, "执行子任务")
    })];
    let mut step = 1u64;
    for (nested_id, role, nested_sec, has_reply) in nested_children {
        rows.push(json!({
            "step_index": step,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "created_at": agy_test_ts(*nested_sec),
            "model": "gemini-4-neon-xhigh",
            "tool_calls": [{
                "name": "invoke_subagent",
                "args": { "Role": format!("\"{role}\""), "TypeName": "\"research\"" }
            }]
        }));
        step += 1;
        rows.push(json!({
            "step_index": step,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "DONE",
            "created_at": agy_test_ts(*nested_sec),
            "content": format!("Created the following subagent:\n{{\"conversationId\":\"{nested_id}\"}}")
        }));
        step += 1;
        if *has_reply {
            let reply_ts = agy_test_ts(nested_sec.saturating_add(1));
            rows.push(json!({
                "step_index": step,
                "source": "SYSTEM",
                "type": "SYSTEM_MESSAGE",
                "status": "DONE",
                "created_at": reply_ts,
                "content": envelope(&reply_ts, nested_id, "子任务完成")
            }));
            step += 1;
        }
    }
    if completed {
        rows.push(json!({
            "step_index": step,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "created_at": agy_test_ts(start_sec.saturating_add(2)),
            "model": "gemini-4-neon-high",
            "content": "完成"
        }));
    } else {
        rows.push(json!({
            "step_index": step,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "created_at": agy_test_ts(start_sec.saturating_add(2)),
            "model": "gemini-4-neon-high",
            "tool_calls": [{ "name": "read_file", "args": { "Path": "src/lib.rs" } }]
        }));
    }
    write_jsonl(root, child_native, "transcript.jsonl", &rows);
}

#[tokio::test]
async fn agy_014_default_limits_discover_63_64_65_and_100_subagents_without_truncation() {
    assert_eq!(MAX_DESCENDANT_COUNT, 2048);
    assert_eq!(MAX_DESCENDANT_DEPTH, 16);

    for total in [63usize, 64, 65, 100] {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini-root");
        let parent_native = agy_test_uuid(0x0140 + total as u32, 0);
        let parent_tid = format!("antigravity-{parent_native}");

        let mut children = Vec::with_capacity(total);
        for i in 1..=total {
            let child_id_str = agy_test_uuid(0x0140 + total as u32, i);
            let sec = (i as u64) * 10;
            write_child_transcript_state(
                &gemini_root,
                &parent_native,
                &child_id_str,
                sec,
                true,
                &[],
            );
            children.push((child_id_str, format!("Worker {i}"), sec, true));
        }
        write_parent_spawns(&gemini_root, &parent_native, &children, false);

        let service = Antigravity::open_for_test(dir.path()).unwrap();
        {
            let mut saved = service.saved.lock().await;
            saved.conversations.insert(
                parent_tid.clone(),
                make_test_parent_conversation(&parent_tid, &parent_native, dir.path(), false),
            );
        }

        let related = service
            .related_threads_impl(&parent_tid, Some(gemini_root))
            .await
            .unwrap();
        assert_eq!(related["ok"], true);
        assert_eq!(
            related["subagentsComplete"], true,
            "total={total} 应全量扫描且标记完整"
        );
        assert!(
            related.get("subagentsError").is_none(),
            "total={total} 不应出现截断或读取错误"
        );
        assert!(related["subagents"].as_array().unwrap().is_empty());
        assert_eq!(related["completedSubagentCount"], total);
        let completed = related["completedSubagents"].as_array().unwrap();
        assert_eq!(completed.len(), total);
        let actual_ids: Vec<&str> = completed
            .iter()
            .map(|item| item["nativeId"].as_str().unwrap())
            .collect();
        let expected_ids: Vec<&str> = children.iter().map(|(id, _, _, _)| id.as_str()).collect();
        assert_eq!(actual_ids, expected_ids, "未超限时应保持原生发现顺序");
    }
}

#[tokio::test]
async fn agy_014_64_completed_plus_65th_active_returns_all_with_active_visible() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-root");
    let parent_native = agy_test_uuid(0x0141, 0);
    let parent_tid = format!("antigravity-{parent_native}");

    let mut children = Vec::with_capacity(65);
    for i in 1..=64 {
        let cid = agy_test_uuid(0x0141, i);
        let sec = (i as u64) * 10;
        write_child_transcript_state(&gemini_root, &parent_native, &cid, sec, true, &[]);
        children.push((cid, format!("Done Worker {i}"), sec, true));
    }
    let active_65 = agy_test_uuid(0x0141, 65);
    write_child_transcript_state(&gemini_root, &parent_native, &active_65, 700, false, &[]);
    children.push((active_65.clone(), "Active Worker 65".to_owned(), 700, false));
    write_parent_spawns(&gemini_root, &parent_native, &children, false);

    let service = Antigravity::open_for_test(dir.path()).unwrap();
    {
        let mut saved = service.saved.lock().await;
        saved.conversations.insert(
            parent_tid.clone(),
            make_test_parent_conversation(&parent_tid, &parent_native, dir.path(), true),
        );
    }

    let related = service
        .related_threads_impl(&parent_tid, Some(gemini_root))
        .await
        .unwrap();
    assert_eq!(related["subagentsComplete"], true);
    assert!(related.get("subagentsError").is_none());
    assert_eq!(related["completedSubagentCount"], 64);
    assert_eq!(related["completedSubagents"].as_array().unwrap().len(), 64);
    let active = related["subagents"].as_array().unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0]["nativeId"], active_65);
    assert_eq!(active[0]["name"], "Active Worker 65");
    assert_eq!(active[0]["status"], "active");
}

#[test]
fn agy_014_custom_max_count_exact_boundary_deduplicates_and_reports_truncation() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-root");
    let parent_native = agy_test_uuid(0x0142, 0);
    let parent_tid = format!("antigravity-{parent_native}");
    let c1 = agy_test_uuid(0x0142, 1);
    let c2 = agy_test_uuid(0x0142, 2);
    let c3 = agy_test_uuid(0x0142, 3);
    let c4 = agy_test_uuid(0x0142, 4);
    let ghost_wf = agy_test_uuid(0x0142, 99);

    // c1 内部重复引用 c2 及回指 parent_native，验证去重与防环不会误报数量超限。
    write_child_transcript_state(
        &gemini_root,
        &parent_native,
        &c1,
        10,
        true,
        &[
            (c2.clone(), "Dup C2".to_owned(), 11, true),
            (parent_native.clone(), "Cycle Parent".to_owned(), 12, true),
        ],
    );
    write_child_transcript_state(&gemini_root, &parent_native, &c2, 20, true, &[]);
    write_child_transcript_state(&gemini_root, &parent_native, &c3, 30, true, &[]);
    write_parent_spawns(
        &gemini_root,
        &parent_native,
        &[
            (c1.clone(), "Worker 1".to_owned(), 10, true),
            (c2.clone(), "Worker 2".to_owned(), 20, true),
            (c3.clone(), "Worker 3".to_owned(), 30, true),
        ],
        true,
    );

    // 内存轮次也包含 c1 重复引用，且摘要库附带一条无盘文件幽灵 workflow（父空闲时会被过滤）。
    let parent_turns = vec![json!({
        "id": "t-dup",
        "turnStartedAtMs": 1_797_000_010_000u64,
        "items": [{
            "id": "card-c1",
            "type": "collabAgentToolCall",
            "displayName": "Worker 1",
            "status": "completed",
            "_agySubagentNativeId": c1
        }]
    })];
    let mut preloaded = BTreeMap::new();
    preloaded.insert(
        parent_native.clone(),
        vec![(ghost_wf.clone(), "Ghost Workflow".to_owned(), 1u64)],
    );

    let limits = ScanLimits {
        max_count: 3,
        max_depth: 4,
    };
    let exact = scan_parent_subagents_with_limits(
        &parent_tid,
        &parent_native,
        &parent_turns,
        Some(&gemini_root),
        false,
        false,
        Some(&preloaded),
        limits,
    );
    assert_eq!(exact.entries.len(), 3);
    assert!(
        exact.complete,
        "恰好 3 个唯一有效条目（含重复引用、自环与被过滤幽灵 workflow）不得误报超限: {:?}",
        exact.error
    );
    assert!(exact.error.is_none());

    // 当 3 个有效条目均无父回信且时间戳晚于幽灵 workflow 时，3 个有效条目会先填满 max_count=3，
    // 队列末尾的幽灵 workflow 在满额后出队并被过滤，仍不得误报数量超限。
    write_parent_spawns(
        &gemini_root,
        &parent_native,
        &[
            (c1.clone(), "Worker 1".to_owned(), 10, false),
            (c2.clone(), "Worker 2".to_owned(), 20, false),
            (c3.clone(), "Worker 3".to_owned(), 30, false),
        ],
        true,
    );
    let exact_at_capacity_ghost = scan_parent_subagents_with_limits(
        &parent_tid,
        &parent_native,
        &[] as &[Value],
        Some(&gemini_root),
        false,
        false,
        Some(&preloaded),
        limits,
    );
    assert_eq!(exact_at_capacity_ghost.entries.len(), 3);
    assert!(
        exact_at_capacity_ghost.complete,
        "满额后队列仅剩被过滤的幽灵 workflow 时不得误报数量超限: {:?}",
        exact_at_capacity_ghost.error
    );
    assert!(exact_at_capacity_ghost.error.is_none());
    let _ = ghost_wf;

    // 新增第 4 个真实唯一子智能体：必须严格截断为 3 条且标记 complete=false 并提供清晰中文原因。
    write_child_transcript_state(&gemini_root, &parent_native, &c4, 40, true, &[]);
    write_parent_spawns(
        &gemini_root,
        &parent_native,
        &[
            (c1, "Worker 1".to_owned(), 10, true),
            (c2, "Worker 2".to_owned(), 20, true),
            (c3, "Worker 3".to_owned(), 30, true),
            (c4, "Worker 4".to_owned(), 40, true),
        ],
        false,
    );
    let overflow = scan_parent_subagents_with_limits(
        &parent_tid,
        &parent_native,
        &[] as &[Value],
        Some(&gemini_root),
        false,
        true,
        None,
        limits,
    );
    assert_eq!(overflow.entries.len(), 3);
    assert!(
        !overflow.complete,
        "第 4 个有效新候选被截断时绝不能伪报完整"
    );
    let err = overflow
        .error
        .as_deref()
        .expect("数量截断必须携带清晰中文提示");
    assert!(
        err.contains("3") && err.contains("未完整"),
        "错误提示应包含上限与未完整说明: {err}"
    );
}

#[test]
fn agy_014_custom_max_depth_reports_deep_truncation_without_false_positives() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-root");
    let parent_native = agy_test_uuid(0x0143, 0);
    let parent_tid = format!("antigravity-{parent_native}");
    let c1 = agy_test_uuid(0x0143, 1);
    let g1 = agy_test_uuid(0x0143, 2);
    let gg1 = agy_test_uuid(0x0143, 3);

    // 1) 两层链 parent -> c1 (depth 0) -> g1 (depth 1)，g1 无更深后代：max_depth=2 时应完整无误报。
    write_parent_spawns(
        &gemini_root,
        &parent_native,
        &[(c1.clone(), "L0".to_owned(), 10, true)],
        false,
    );
    write_child_transcript_state(
        &gemini_root,
        &parent_native,
        &c1,
        10,
        true,
        &[(g1.clone(), "L1".to_owned(), 20, true)],
    );
    write_child_transcript_state(&gemini_root, &c1, &g1, 20, true, &[]);

    let depth_limit = ScanLimits {
        max_count: 16,
        max_depth: 2,
    };
    let ok_depth = scan_parent_subagents_with_limits(
        &parent_tid,
        &parent_native,
        &[] as &[Value],
        Some(&gemini_root),
        false,
        true,
        None,
        depth_limit,
    );
    assert_eq!(ok_depth.entries.len(), 2);
    assert!(
        ok_depth.complete,
        "最深层叶子无更深后代时不应误报深度超限: {:?}",
        ok_depth.error
    );
    assert!(ok_depth.error.is_none());

    // 2) g1 继续派生 gg1 (depth 2)：在 max_depth=2 下必须如实标记不完整并说明深度上限。
    write_child_transcript_state(
        &gemini_root,
        &c1,
        &g1,
        20,
        true,
        &[(gg1.clone(), "L2 Deep".to_owned(), 30, true)],
    );
    write_child_transcript_state(&gemini_root, &g1, &gg1, 30, true, &[]);
    let deep_truncated = scan_parent_subagents_with_limits(
        &parent_tid,
        &parent_native,
        &[] as &[Value],
        Some(&gemini_root),
        false,
        true,
        None,
        depth_limit,
    );
    assert_eq!(deep_truncated.entries.len(), 2);
    assert!(
        !deep_truncated.complete,
        "存在超深层后代被跳过时必须标记不完整"
    );
    let err = deep_truncated
        .error
        .as_deref()
        .expect("深度截断必须携带清晰中文说明");
    assert!(
        err.contains("2") && err.contains("深度"),
        "深度超限提示应包含层数与深度说明: {err}"
    );

    // 3) 共享浅层节点：parent 直接引用 c1 与 shared（均 depth 0），同时 c1 也引用 shared；
    //    在 max_depth=1 下，shared 已通过 depth 0 完整访问，绝不应误报深度截断。
    let shared_parent = agy_test_uuid(0x0144, 0);
    let shared_parent_tid = format!("antigravity-{shared_parent}");
    let sc1 = agy_test_uuid(0x0144, 1);
    let shared = agy_test_uuid(0x0144, 2);
    write_parent_spawns(
        &gemini_root,
        &shared_parent,
        &[
            (sc1.clone(), "Active L0".to_owned(), 10, false),
            (shared.clone(), "Shared Done L0".to_owned(), 20, true),
        ],
        false,
    );
    write_child_transcript_state(
        &gemini_root,
        &shared_parent,
        &sc1,
        10,
        false,
        &[(shared.clone(), "Shared Ref".to_owned(), 15, true)],
    );
    write_child_transcript_state(&gemini_root, &shared_parent, &shared, 20, true, &[]);
    let shared_scan = scan_parent_subagents_with_limits(
        &shared_parent_tid,
        &shared_parent,
        &[] as &[Value],
        Some(&gemini_root),
        true,
        true,
        None,
        ScanLimits {
            max_count: 16,
            max_depth: 1,
        },
    );
    assert_eq!(shared_scan.entries.len(), 2);
    assert!(
        shared_scan.complete,
        "共享浅层节点已完整收录时不应误报深度截断: {:?}",
        shared_scan.error
    );
    assert!(shared_scan.error.is_none());
}

#[tokio::test]
async fn agy_014_count_guardrail_protects_active_subagent_over_older_completed_entries() {
    let limits = ScanLimits {
        max_count: 3,
        max_depth: 4,
    };

    // 场景 A：前 4 个均已向父回信完成，第 5 个排在最后且仍在运行中；触发 max_count=3 时必须保住运行中项。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini-root");
        let parent_native = agy_test_uuid(0x0145, 0);
        let parent_tid = format!("antigravity-{parent_native}");

        let mut children = Vec::new();
        for i in 1..=4 {
            let cid = agy_test_uuid(0x0145, i);
            let sec = (i as u64) * 10;
            write_child_transcript_state(&gemini_root, &parent_native, &cid, sec, true, &[]);
            children.push((cid, format!("Old Done {i}"), sec, true));
        }
        let live_last = agy_test_uuid(0x0145, 5);
        write_child_transcript_state(&gemini_root, &parent_native, &live_last, 50, false, &[]);
        children.push((live_last.clone(), "Tail Active".to_owned(), 50, false));
        write_parent_spawns(&gemini_root, &parent_native, &children, false);

        let service = Antigravity::open_for_test(dir.path()).unwrap();
        {
            let mut saved = service.saved.lock().await;
            saved.conversations.insert(
                parent_tid.clone(),
                make_test_parent_conversation(&parent_tid, &parent_native, dir.path(), true),
            );
        }

        let related = service
            .related_threads_impl_with_limits(&parent_tid, Some(gemini_root), limits)
            .await
            .unwrap();
        assert_eq!(related["subagentsComplete"], false);
        assert!(
            related["subagentsError"]
                .as_str()
                .is_some_and(|s| s.contains("3"))
        );
        let active = related["subagents"].as_array().unwrap();
        assert_eq!(active.len(), 1, "活跃子智能体绝不能被旧完成项挤出");
        assert_eq!(active[0]["nativeId"], live_last);
        assert_eq!(active[0]["status"], "active");
        let completed = related["completedSubagents"].as_array().unwrap();
        assert_eq!(completed.len(), 2);
        assert_eq!(related["completedSubagentCount"], 2);
    }

    // 场景 B：4 个均无父回信，最早创建的 c1 仍在运行中，后续 c2/c3/c4 仅在子转录中已完成；
    // 有界活跃抢救置换必须保住最早的长寿命活跃项 c1，并踢出最旧已完成项 c2。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini-root");
        let parent_native = agy_test_uuid(0x0146, 0);
        let parent_tid = format!("antigravity-{parent_native}");

        let c1_live = agy_test_uuid(0x0146, 1);
        let c2_done = agy_test_uuid(0x0146, 2);
        let c3_done = agy_test_uuid(0x0146, 3);
        let c4_done = agy_test_uuid(0x0146, 4);

        write_child_transcript_state(&gemini_root, &parent_native, &c1_live, 10, false, &[]);
        write_child_transcript_state(&gemini_root, &parent_native, &c2_done, 20, true, &[]);
        write_child_transcript_state(&gemini_root, &parent_native, &c3_done, 30, true, &[]);
        write_child_transcript_state(&gemini_root, &parent_native, &c4_done, 40, true, &[]);
        write_parent_spawns(
            &gemini_root,
            &parent_native,
            &[
                (c1_live.clone(), "Long Live".to_owned(), 10, false),
                (c2_done.clone(), "Silent Done 2".to_owned(), 20, false),
                (c3_done.clone(), "Silent Done 3".to_owned(), 30, false),
                (c4_done.clone(), "Silent Done 4".to_owned(), 40, false),
            ],
            false,
        );

        let service = Antigravity::open_for_test(dir.path()).unwrap();
        {
            let mut saved = service.saved.lock().await;
            saved.conversations.insert(
                parent_tid.clone(),
                make_test_parent_conversation(&parent_tid, &parent_native, dir.path(), true),
            );
        }

        let related = service
            .related_threads_impl_with_limits(&parent_tid, Some(gemini_root), limits)
            .await
            .unwrap();
        assert_eq!(related["subagentsComplete"], false);
        assert!(
            related["subagentsError"]
                .as_str()
                .is_some_and(|s| s.contains("3"))
        );
        let active = related["subagents"].as_array().unwrap();
        assert_eq!(
            active.len(),
            1,
            "无父回信场景下最早的长寿命活跃项也应被抢救保留"
        );
        assert_eq!(active[0]["nativeId"], c1_live);
        let completed = related["completedSubagents"].as_array().unwrap();
        assert_eq!(completed.len(), 2);
        assert_eq!(related["completedSubagentCount"], 2);
        let completed_ids: Vec<&str> = completed
            .iter()
            .map(|item| item["nativeId"].as_str().unwrap())
            .collect();
        assert_eq!(completed_ids, vec![c3_done.as_str(), c4_done.as_str()]);
    }
}

#[tokio::test]
async fn agy_014_truncated_discovery_never_caches_as_complete_and_evicts_stale_cache() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-root");
    let parent_native = agy_test_uuid(0x0147, 0);
    let parent_tid = format!("antigravity-{parent_native}");
    let c1 = agy_test_uuid(0x0147, 1);
    let c2 = agy_test_uuid(0x0147, 2);
    let c3 = agy_test_uuid(0x0147, 3);

    write_child_transcript_state(&gemini_root, &parent_native, &c1, 10, true, &[]);
    write_child_transcript_state(&gemini_root, &parent_native, &c2, 20, true, &[]);
    write_parent_spawns(
        &gemini_root,
        &parent_native,
        &[
            (c1.clone(), "Worker 1".to_owned(), 10, true),
            (c2.clone(), "Worker 2".to_owned(), 20, true),
        ],
        false,
    );

    let service = Antigravity::open_for_test(dir.path()).unwrap();
    *service.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    {
        let mut saved = service.saved.lock().await;
        saved.conversations.insert(
            parent_tid.clone(),
            make_test_parent_conversation(&parent_tid, &parent_native, dir.path(), false),
        );
    }

    let limits = ScanLimits {
        max_count: 2,
        max_depth: 4,
    };

    // 1) 恰好 2 条完整结果允许写入 subagent_discovery_cache。
    let first = service
        .related_threads_impl_with_limits(&parent_tid, None, limits)
        .await
        .unwrap();
    assert_eq!(first["subagentsComplete"], true);
    assert_eq!(first["completedSubagentCount"], 2);
    assert!(
        service
            .subagent_discovery_cache
            .lock()
            .await
            .contains_key(&parent_tid),
        "完整发现结果应写入缓存"
    );

    // 2) 父转录新增第 3 条触及上限：必须返回 subagentsComplete=false、不写缓存且驱逐旧完整缓存。
    write_child_transcript_state(&gemini_root, &parent_native, &c3, 30, true, &[]);
    write_parent_spawns(
        &gemini_root,
        &parent_native,
        &[
            (c1, "Worker 1".to_owned(), 10, true),
            (c2, "Worker 2".to_owned(), 20, true),
            (c3, "Worker 3".to_owned(), 30, true),
        ],
        false,
    );
    let second = service
        .related_threads_impl_with_limits(&parent_tid, None, limits)
        .await
        .unwrap();
    assert_eq!(second["subagentsComplete"], false);
    assert!(
        second["subagentsError"]
            .as_str()
            .is_some_and(|s| s.contains("2"))
    );
    assert!(
        !service
            .subagent_discovery_cache
            .lock()
            .await
            .contains_key(&parent_tid),
        "截断结果绝不得写入完整缓存，且应驱逐同会话已过时的旧完整缓存"
    );
}

#[test]
fn agy_014_combined_count_depth_enqueued_truncation_zero_depth_ghost_and_bfs_order() {
    // 1) 数量 + 深度联合截断：节点 target_x 先在深层记入 depth_skipped_ids，后从浅层入队进入 enqueued，
    //    但在出堆前因 max_count 提前结束循环（不在 visited）→ 必须同时报数量与深度联合截断，不得漏报。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini-root");
        let parent_native = agy_test_uuid(0x0148, 0);
        let parent_tid = format!("antigravity-{parent_native}");
        let live_a = agy_test_uuid(0x0148, 1);
        let live_a1 = agy_test_uuid(0x0148, 2);
        let mid_b = agy_test_uuid(0x0148, 3);
        let done_c = agy_test_uuid(0x0148, 4);
        let target_x = agy_test_uuid(0x0148, 5);

        write_parent_spawns(
            &gemini_root,
            &parent_native,
            &[
                (live_a.clone(), "Live A".to_owned(), 50, false),
                (mid_b.clone(), "Mid B".to_owned(), 40, false),
                (done_c.clone(), "Done C".to_owned(), 30, true),
            ],
            false,
        );
        // live_a (depth 0, live, t=50) -> live_a1 (depth 1, live, t=60) -> target_x (depth 2，触及 max_depth=2)
        write_child_transcript_state(
            &gemini_root,
            &parent_native,
            &live_a,
            50,
            false,
            &[(live_a1.clone(), "Live A1".to_owned(), 60, false)],
        );
        write_child_transcript_state(
            &gemini_root,
            &live_a,
            &live_a1,
            60,
            false,
            &[(target_x.clone(), "Deep Target X".to_owned(), 65, true)],
        );
        // mid_b (depth 0, live, t=40) 也以 depth 1 引用 target_x（t=5，已回信），使其在满额前进入 enqueued 但未出堆。
        write_child_transcript_state(
            &gemini_root,
            &parent_native,
            &mid_b,
            40,
            false,
            &[(target_x.clone(), "Shallow Target X".to_owned(), 5, true)],
        );
        write_child_transcript_state(&gemini_root, &parent_native, &done_c, 30, true, &[]);
        write_child_transcript_state(&gemini_root, &mid_b, &target_x, 5, true, &[]);

        let combined = scan_parent_subagents_with_limits(
            &parent_tid,
            &parent_native,
            &[] as &[Value],
            Some(&gemini_root),
            true,
            true,
            None,
            ScanLimits {
                max_count: 3,
                max_depth: 2,
            },
        );
        assert_eq!(combined.entries.len(), 3);
        assert!(!combined.complete);
        let err = combined
            .error
            .as_deref()
            .expect("数量与深度联合截断必须提供清晰中文提示");
        assert!(
            err.contains("3")
                && err.contains("2")
                && err.contains("深度")
                && err.contains("未完整"),
            "仅在 enqueued 未进入 visited 的深层节点必须仍触发联合截断提示: {err}"
        );
    }

    // 2) 参数化 max_depth == 0 时，无盘幽灵 workflow 必须先被过滤，绝不得误报深度截断。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini-root");
        let parent_native = agy_test_uuid(0x0149, 0);
        let parent_tid = format!("antigravity-{parent_native}");
        let ghost_wf = agy_test_uuid(0x0149, 99);

        write_parent_spawns(&gemini_root, &parent_native, &[], true);
        let mut preloaded = BTreeMap::new();
        preloaded.insert(
            parent_native.clone(),
            vec![(ghost_wf, "Ghost WF".to_owned(), 1_797_000_010_000u64)],
        );
        let scan_zero = scan_parent_subagents_with_limits(
            &parent_tid,
            &parent_native,
            &[] as &[Value],
            Some(&gemini_root),
            false,
            false,
            Some(&preloaded),
            ScanLimits {
                max_count: 16,
                max_depth: 0,
            },
        );
        assert!(scan_zero.entries.is_empty());
        assert!(
            scan_zero.complete,
            "max_depth=0 下仅含无盘幽灵 workflow 不应误报深度截断: {:?}",
            scan_zero.error
        );
        assert!(scan_zero.error.is_none());
    }

    // 3) 深度 >= 2 跨分支确定性 origin_order：即便后发现的 branch_1 及其子孙因活跃优先级更早出堆，
    //    未超限时最终顺序仍须严格保持原生 BFS 顺序 [b0, b1, b0_c, b1_c, b0_g, b1_g]。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join("gemini-root");
        let parent_native = agy_test_uuid(0x014a, 0);
        let parent_tid = format!("antigravity-{parent_native}");
        let b0 = agy_test_uuid(0x014a, 1);
        let b1 = agy_test_uuid(0x014a, 2);
        let b0_c = agy_test_uuid(0x014a, 3);
        let b1_c = agy_test_uuid(0x014a, 4);
        let b0_g = agy_test_uuid(0x014a, 5);
        let b1_g = agy_test_uuid(0x014a, 6);

        write_parent_spawns(
            &gemini_root,
            &parent_native,
            &[
                (b0.clone(), "Branch 0 Done".to_owned(), 10, true),
                (b1.clone(), "Branch 1 Live".to_owned(), 50, false),
            ],
            false,
        );
        write_child_transcript_state(
            &gemini_root,
            &parent_native,
            &b0,
            10,
            true,
            &[(b0_c.clone(), "B0 Child".to_owned(), 12, true)],
        );
        write_child_transcript_state(
            &gemini_root,
            &b0,
            &b0_c,
            12,
            true,
            &[(b0_g.clone(), "B0 Grand".to_owned(), 14, true)],
        );
        write_child_transcript_state(&gemini_root, &b0_c, &b0_g, 14, true, &[]);

        write_child_transcript_state(
            &gemini_root,
            &parent_native,
            &b1,
            50,
            false,
            &[(b1_c.clone(), "B1 Child".to_owned(), 52, false)],
        );
        write_child_transcript_state(
            &gemini_root,
            &b1,
            &b1_c,
            52,
            false,
            &[(b1_g.clone(), "B1 Grand".to_owned(), 54, false)],
        );
        write_child_transcript_state(&gemini_root, &b1_c, &b1_g, 54, false, &[]);

        let ordered = scan_parent_subagents_with_limits(
            &parent_tid,
            &parent_native,
            &[] as &[Value],
            Some(&gemini_root),
            true,
            true,
            None,
            ScanLimits {
                max_count: 16,
                max_depth: 4,
            },
        );
        assert!(ordered.complete, "{:?}", ordered.error);
        let actual: Vec<&str> = ordered
            .entries
            .iter()
            .map(|e| e.rec.native_id.as_str())
            .collect();
        assert_eq!(
            actual,
            vec![
                b0.as_str(),
                b1.as_str(),
                b0_c.as_str(),
                b1_c.as_str(),
                b0_g.as_str(),
                b1_g.as_str(),
            ],
            "深度 >= 2 跨分支未超限时必须严格保持确定性原生 BFS 发现顺序"
        );
    }
}

#[test]
fn agy_014_dag_shared_descendant_relaxes_depth_parent_and_bfs_order() {
    // 复现 DAG 共享子孙场景：
    // parent -> A (depth 0, 已完成) -> X (depth 1) -> Y (depth 2 < max_depth=3)
    // parent -> B (depth 0, 运行中) -> B1 (depth 1, 运行中) -> X (depth 2)
    // 即便 B/B1 先出堆在 depth=2 提前访问了 X（触发 depth+1 >= 3），A 出堆后必须把 X 松弛回 depth=1、
    // 修正 parent_thread_id 为 A、补展开 Y，最终返回 [A, B, X, B1, Y] 且 complete == true 不误报深度截断。
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-root");
    let parent_native = agy_test_uuid(0x014b, 0);
    let parent_tid = format!("antigravity-{parent_native}");
    let a = agy_test_uuid(0x014b, 1);
    let b = agy_test_uuid(0x014b, 2);
    let b1 = agy_test_uuid(0x014b, 3);
    let x = agy_test_uuid(0x014b, 4);
    let y = agy_test_uuid(0x014b, 5);

    write_parent_spawns(
        &gemini_root,
        &parent_native,
        &[
            (a.clone(), "Finished A".to_owned(), 10, true),
            (b.clone(), "Live B".to_owned(), 50, false),
        ],
        false,
    );
    write_child_transcript_state(
        &gemini_root,
        &parent_native,
        &a,
        10,
        true,
        &[(x.clone(), "Shared X via A".to_owned(), 12, true)],
    );
    write_child_transcript_state(
        &gemini_root,
        &parent_native,
        &b,
        50,
        false,
        &[(b1.clone(), "Live B1".to_owned(), 52, false)],
    );
    write_child_transcript_state(
        &gemini_root,
        &b,
        &b1,
        52,
        false,
        &[(x.clone(), "Shared X via B1".to_owned(), 54, false)],
    );
    write_child_transcript_state(
        &gemini_root,
        &a,
        &x,
        12,
        true,
        &[(y.clone(), "Child Y of X".to_owned(), 14, true)],
    );
    write_child_transcript_state(&gemini_root, &x, &y, 14, true, &[]);

    let scanned = scan_parent_subagents_with_limits(
        &parent_tid,
        &parent_native,
        &[] as &[Value],
        Some(&gemini_root),
        true,
        true,
        None,
        ScanLimits {
            max_count: 16,
            max_depth: 3,
        },
    );
    assert!(
        scanned.complete,
        "共享子孙 X 经更浅路径 A 松弛后应补展开 Y 且不得误报深度截断: {:?}",
        scanned.error
    );
    assert!(scanned.error.is_none());
    let actual_ids: Vec<&str> = scanned
        .entries
        .iter()
        .map(|e| e.rec.native_id.as_str())
        .collect();
    assert_eq!(
        actual_ids,
        vec![a.as_str(), b.as_str(), x.as_str(), b1.as_str(), y.as_str()],
        "整体顺序必须严格还原为原生 BFS 顺序 [A, B, X, B1, Y]"
    );
    let x_entry = scanned
        .entries
        .iter()
        .find(|e| e.rec.native_id == x)
        .expect("应包含共享节点 X");
    assert_eq!(
        x_entry.parent_thread_id,
        child_id(&parent_tid, &a).unwrap(),
        "共享节点 X 的父归属必须修正为更浅路径父节点 A"
    );
    assert_eq!(x_entry.rec.parent_native_id, a);
    assert_eq!(
        x_entry.summary.parent_message_count, 1,
        "共享节点 X 换父回 A 后，summary.parent_message_count 也应同步为新父 A 的消息计数"
    );
    let y_entry = scanned
        .entries
        .iter()
        .find(|e| e.rec.native_id == y)
        .expect("经松弛补展开后必须包含合法深度 2 的 Y");
    assert_eq!(y_entry.parent_thread_id, child_id(&parent_tid, &x).unwrap());
}
