use super::*;
use std::time::Duration;

#[test]
fn conversation_naming_defaults_and_validation() {
    let mut value = serde_json::to_value(Settings::default()).unwrap();
    assert_eq!(value["enabled"], false);
    assert_eq!(value["maxTitleChars"], 36);
    assert_eq!(value["refreshEnabled"], true);
    assert!(value.get("refreshEveryMessages").is_none());
    assert!(value.get("refreshAfterChars").is_none());
    assert!(validate(&value, false).is_ok());
    value["enabled"] = json!(true);
    assert!(validate(&value, false).is_err());
    value["model"] = json!("fixture-model");
    assert!(validate(&value, false).is_ok());
    // 历史存档含 enabled && antigravity:* 时，读取校验允许通过（不锁死升级/共享设置），但显式保存必须拒绝。
    let mut legacy_agy = value.clone();
    legacy_agy["instanceId"] = json!("antigravity:local");
    assert!(validate(&legacy_agy, false).is_ok());
    assert!(validate(&legacy_agy, true).is_err());
    for patch in [
        json!({"maxTitleChars":9}),
        json!({"maxTitleChars":121}),
        json!({"refreshEveryMessages":10}),
        json!({"refreshAfterChars":200}),
        json!({"systemPrompt":""}),
        json!({"instanceId":"../../other"}),
        json!({"unknown":true}),
    ] {
        let mut invalid = value.clone();
        for (key, entry) in patch.as_object().unwrap() {
            invalid[key] = entry.clone();
        }
        assert!(validate(&invalid, false).is_err(), "{patch}");
    }
}

#[test]
fn conversation_naming_output_is_plain_json_and_unicode_bounded() {
    assert_eq!(
        checked_title(
            r#"{"title":"修复共享设置同步问题","description":"设置"}"#,
            6
        )
        .unwrap(),
        "修复共享设置"
    );
    // 清理标题中的反引号、换行、制表符、C0/C1/不可见格式字符以及外层 JSON 围栏/BOM，避免误判可用标题
    assert_eq!(
        checked_title(
            r#"{"title":"修复 `<br>` 表格换行显示","description":"Markdown 表格 br 换行"}"#,
            36
        )
        .unwrap(),
        "修复 <br> 表格换行显示"
    );
    assert_eq!(
        checked_title(r#"{"title":"`code`","description":"valid"}"#, 36).unwrap(),
        "code"
    );
    assert_eq!(
        checked_title(r#"{"title":"one\ntwo","description":"valid"}"#, 36).unwrap(),
        "one two"
    );
    assert_eq!(
        checked_title(
            "{\"title\":\"第一行\\r\\n\\t第二行\\u0000\\u0085\\u009F\\u200B\\u202E\",\"description\":\"valid\"}",
            36
        )
        .unwrap(),
        "第一行 第二行"
    );
    // 外层围栏（多行、CRLF、带空格语言、大小写混合单行、无语言、前导 BOM）均应安全解析
    for fenced in [
        "```json\n{\"title\":\"修复 `flowchart` 预览\",\"description\":\"图表预览\"}\n```",
        "```json\r\n{\"title\":\"修复 `flowchart` 预览\",\"description\":\"图表预览\"}\r\n```",
        "``` json\n{\"title\":\"修复 `flowchart` 预览\",\"description\":\"图表预览\"}\n```",
        "``` Json {\"title\":\"修复 `flowchart` 预览\",\"description\":\"图表预览\"}```",
        "```\n{\"title\":\"修复 `flowchart` 预览\",\"description\":\"图表预览\"}\n```",
        "\u{FEFF}{\"title\":\"修复 `flowchart` 预览\",\"description\":\"图表预览\"}",
    ] {
        assert_eq!(
            checked_title(fenced, 36).unwrap(),
            "修复 flowchart 预览",
            "{fenced}"
        );
    }
    assert_eq!(
        checked_title(r#"{"title":"修复 `abc` 同步问题","description":"设置"}"#, 7).unwrap(),
        "修复 abc"
    );
    // 保留完整 ZWJ emoji 序列；若 max 落在 ZWJ 位置则裁剪末尾孤立 ZWJ
    assert_eq!(
        checked_title(r#"{"title":"修复 👨‍💻 图标","description":"图标"}"#, 36).unwrap(),
        "修复 👨‍💻 图标"
    );
    assert_eq!(
        checked_title(r#"{"title":"修复 👨‍💻 图标","description":"图标"}"#, 5).unwrap(),
        "修复 👨"
    );
    for invalid in [
        "plain text",
        "[]",
        "null",
        "\"str\"",
        "123",
        "```json\nplain text\n```",
        "说明文字 ```json\n{\"title\":\"a\",\"description\":\"b\"}\n```",
        "```json\n{\"title\":\"a\",\"description\":\"b\"}\n```\n```json\n{\"title\":\"c\",\"description\":\"d\"}\n```",
        r#"{"title":"","description":"valid"}"#,
        "{\"title\":\"   \\n\\t `` \\u0000\\u00AD\\u061C\\u200B\\u200C\\u200D\\uFE0F\\u{E0001}\",\"description\":\"valid\"}",
        r#"{"title":"valid"}"#,
        r#"{"title":"valid","description":""}"#,
        "{\"title\":\"valid\",\"description\":\"  \\n\\t ``\\u200B\\u200D \"}",
    ] {
        assert!(checked_title(invalid, 36).is_err(), "{invalid}");
    }
}

#[test]
fn conversation_naming_context_contains_only_bounded_text() {
    let turns = vec![json!({"items":[
        {"type":"userMessage","content":[{"type":"text","text":"设置会话命名"},{"type":"image","url":"secret-image"}]},
        {"type":"commandExecution","output":"private command output"},
        {"type":"agentMessage","text":"已实现"},{"type":"userMessage","text":"字".repeat(3000)}
    ]})];
    let result = messages(&turns);
    assert_eq!(result.len(), 1);
    assert_eq!(result[0]["users"][0], "设置会话命名");
    assert_eq!(
        result[0]["users"][1].as_str().unwrap().chars().count(),
        FIRST_INPUT_CHARS
    );
    assert_eq!(result[0]["assistantSummary"], "已实现");
    assert!(!serde_json::to_string(&result).unwrap().contains("secret"));
    assert!(!serde_json::to_string(&result).unwrap().contains("private"));
    assert_eq!(first_user_message(&turns).as_deref(), Some("设置会话命名"));
    assert!(
        first_user_message(&[json!({"items":[{"type":"agentMessage","text":"无法读取仓库"}]})])
            .is_none()
    );
    assert_eq!(
        first_user_message(&[
            json!({"items":[{"type":"userMessage","content":[{"type":"image","url":"image"}]}]}),
            json!({"items":[{"type":"userMessage","text":"/compact"}]}),
            json!({"items":[{"type":"userMessage","text":"第一条有效文字"}]})
        ])
        .as_deref(),
        Some("第一条有效文字")
    );
}

#[test]
fn conversation_naming_refresh_prioritizes_latest_turns_and_strips_commentary() {
    // 复现 0ba1bec7645d 场景：前 6 轮每轮含 20 条长过程播报（总计 >10 万字符），
    // 新逻辑必须剥离过程播报、保留最新第 7/8 轮，并优先提取 phase=final_answer（<=300 字）。
    let mut turns = Vec::new();
    for idx in 0..6 {
        let mut items = vec![json!({"type": "userMessage", "text": format!("旧任务步骤 {idx}")})];
        for step in 0..20 {
            items.push(json!({
                "type": "agentMessage",
                "phase": "commentary",
                "text": format!("过程播报-{idx}-{step}-{}", "播".repeat(800))
            }));
        }
        items.push(json!({
            "type": "agentMessage",
            "phase": "final_answer",
            "text": format!("最终结论-{idx}-{}", "结".repeat(400))
        }));
        turns.push(json!({"items": items}));
    }
    turns.push(json!({"items": [
        {"type": "userMessage", "text": "任务记录改名为后台任务，修改后提交代码"},
        {"type": "agentMessage", "text": "已完成改名并提交"}
    ]}));
    turns.push(json!({"items": [
        {"type": "userMessage", "text": "后续标题更新改为命名更新，双条件合并为一行"}
    ]}));

    let ctx = refresh_context(&turns);
    assert_eq!(ctx.turns_passed, 8);
    assert_eq!(ctx.turns_included, 8);
    assert!(!ctx.truncated);
    assert_eq!(
        ctx.turns[6]["users"][0],
        "任务记录改名为后台任务，修改后提交代码"
    );
    assert_eq!(
        ctx.turns[7]["users"][0],
        "后续标题更新改为命名更新，双条件合并为一行"
    );
    assert!(ctx.turns[7].get("assistantSummary").is_none());
    let summary0 = ctx.turns[0]["assistantSummary"].as_str().unwrap();
    assert!(
        summary0.starts_with("最终结论-0-"),
        "应优先保留 final_answer 而非过程播报"
    );
    assert_eq!(summary0.chars().count(), ASSISTANT_SUMMARY_CHARS);
    assert!(
        !serde_json::to_string(&ctx.turns)
            .unwrap()
            .contains("过程播报")
    );

    // 新增边界拆分：增量 2 条用户消息应精准切出最后 2 轮
    let (earlier, newer) = split_refresh_turns(&ctx.turns, 2);
    assert_eq!(earlier.len(), 6);
    assert_eq!(newer.len(), 2);
    assert_eq!(
        newer[1]["users"][0],
        "后续标题更新改为命名更新，双条件合并为一行"
    );
    // 增量为 0（手动重新生成）时至少把最新 1 轮放进 newTurnsSinceLastCheck
    let (earlier_manual, newer_manual) = split_refresh_turns(&ctx.turns, 0);
    assert_eq!(earlier_manual.len(), 7);
    assert_eq!(newer_manual.len(), 1);

    // 极端超长用户消息场景（每轮超 1200/2000 字，总计超 12000 预算）：倒序保底最新轮，仅淘汰最旧轮
    let huge_turns: Vec<Value> = (0..12)
        .map(|idx| {
            json!({"items": [
                {"type": "userMessage", "text": format!("轮次{idx}-{}", "文".repeat(2500))}
            ]})
        })
        .collect();
    let huge_ctx = refresh_context(&huge_turns);
    assert!(huge_ctx.truncated);
    assert!(huge_ctx.turns_included < 12);
    let newest_text = huge_ctx.turns.last().unwrap()["users"][0].as_str().unwrap();
    assert!(
        newest_text.starts_with("轮次11-"),
        "预算耗尽时最新轮次绝不可被截断丢弃"
    );
    assert_eq!(newest_text.chars().count(), FIRST_INPUT_CHARS);
    let second_newest = huge_ctx.turns[huge_ctx.turns.len() - 2]["users"][0]
        .as_str()
        .unwrap();
    assert!(second_newest.starts_with("轮次10-"));
    assert_eq!(second_newest.chars().count(), FIRST_INPUT_CHARS);
    assert!(huge_ctx.user_chars <= REFRESH_TOTAL_CHARS);
}

#[test]
fn conversation_naming_extract_filters_async_inprogress_commentary_and_unconfirmed_steering() {
    // 1) 过滤异步后台通知、流式未终态消息、纯 commentary 过程播报、未确认引导与占位输入，并兼容 steering.input 数组
    let turns = vec![
        json!({"items": [{"type": "userMessage", "text": "/compact"}]}),
        json!({"items": [
            {"type": "userMessage", "text": "未确认占位", "remotePendingInput": true},
            {"type": "userMessage", "text": "排查同步状态卡滞"},
            {"type": "steeringUserMessage", "status": "pending", "text": "未接收引导不应进入"},
            {"type": "steeringUserMessage", "status": "rejected", "text": "被拒引导不应进入"},
            {"type": "steeringUserMessage", "status": "accepted", "input": [{"type": "text", "text": "优先看 AGY 分支"}]},
            {"type": "agentMessage", "phase": "commentary", "text": "正在排查代码……"},
            {"type": "agentMessage", "delivery": "async", "text": "后台任务已完成通知"},
            {"type": "agentMessage", "requestUserInputAsync": {"id": "req-1"}, "text": "异步提问卡片"},
            {"type": "agentMessage", "status": "inProgress", "text": "半截流式输出……"}
        ]}),
        json!({"items": [
            {"type": "userMessage", "text": "确认修复"},
            {"type": "agentMessage", "phase": "commentary", "text": "先跑单测"},
            {"type": "agentMessage", "status": "completed", "text": "已修复 AGY 状态同步"}
        ]}),
    ];
    let ctx = refresh_context(&turns);
    assert_eq!(ctx.turns_passed, 3);
    assert_eq!(ctx.valid_turns, 2);
    assert_eq!(ctx.turns_included, 2);
    assert!(!ctx.truncated);
    assert_eq!(
        ctx.turns[0]["users"],
        json!(["排查同步状态卡滞", "优先看 AGY 分支"])
    );
    assert!(
        ctx.turns[0].get("assistantSummary").is_none(),
        "仅含 commentary / async / inProgress / requestUserInputAsync 时不得误填 assistantSummary"
    );
    assert_eq!(ctx.turns[1]["assistantSummary"], "已修复 AGY 状态同步");

    // 2) 单轮多条超长引导消息不得吃光全部 12,000 预算，必须保底留住该轮首条原始需求及较早轮次
    let mut multi_steer_items =
        vec![json!({"type": "userMessage", "text": format!("原始主任务-{}", "主".repeat(1800))})];
    for i in 0..7 {
        multi_steer_items.push(json!({
            "type": "steeringUserMessage",
            "status": "accepted",
            "text": format!("引导{i}-{}", "引".repeat(1900))
        }));
    }
    let multi_turns = vec![
        json!({"items": [{"type": "userMessage", "text": "较早的背景任务"}]}),
        json!({"items": multi_steer_items}),
    ];
    let multi_ctx = refresh_context(&multi_turns);
    assert!(multi_ctx.truncated);
    assert_eq!(multi_ctx.turns_included, 2, "单轮多条引导不得挤掉前序轮次");
    assert_eq!(multi_ctx.turns[0]["users"][0], "较早的背景任务");
    assert!(
        multi_ctx.turns[1]["users"][0]
            .as_str()
            .unwrap()
            .starts_with("原始主任务-"),
        "单轮预算受限时必须保底保留该轮首条原始 userMessage"
    );

    // 3) 总预算仅余 <300 字导致 assistantSummary 被部分裁剪时，truncated 必须为 true
    let partial_summary_turns: Vec<Value> = (0..10)
        .map(|idx| {
            if idx == 0 {
                json!({"items": [
                    {"type": "userMessage", "text": "u".repeat(1100)},
                    {"type": "agentMessage", "text": "s".repeat(250)}
                ]})
            } else {
                json!({"items": [{"type": "userMessage", "text": "x".repeat(1200)}]})
            }
        })
        .collect();
    let partial_ctx = refresh_context(&partial_summary_turns);
    assert!(
        partial_ctx.truncated,
        "assistantSummary 被总预算裁剪时必须置 truncated=true"
    );
    assert!(partial_ctx.user_chars + partial_ctx.assistant_chars <= REFRESH_TOTAL_CHARS);
}

#[test]
fn conversation_naming_acceptance_requires_delivered_user_text_and_stable_identity() {
    use workflow::accepted_input;
    let payload = json!({"threadId":"t","prompt":"新增文字","clientUserMessageId":"c1"});
    let accepted = json!({"ok":true,"threadId":"t","deliveryState":"accepted","confirmed":true});
    let first = accepted_input("send", &payload, &accepted).unwrap();
    assert_eq!(first.2.chars().count(), 4);
    for patch in [
        json!({"queued":true}),
        json!({"deliveryState":"queued"}),
        json!({"outcomeUnknown":true}),
        json!({"confirmed":false}),
        json!({"ok":false}),
        json!({"deliveryState":"unknown"}),
    ] {
        let mut response = accepted.clone();
        response
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert!(accepted_input("send", &payload, &response).is_none());
    }
    for action in ["compact", "editMessage", "editQueued", "beginQueuedEdit"] {
        assert!(accepted_input(action, &payload, &accepted).is_none());
    }
    for text in [
        "",
        "  ",
        "/compact",
        "/compact 保留关键信息",
        "Side conversation boundary.\nparent",
    ] {
        let mut input = payload.clone();
        input["prompt"] = json!(text);
        assert!(accepted_input("send", &input, &accepted).is_none());
    }
    let mut files = payload.clone();
    files["prompt"] = json!("新增文字\n路径附件");
    files["inputPrompt"] = json!("新增文字");
    assert_eq!(accepted_input("send", &files, &accepted).unwrap(), first);
}

#[test]
fn conversation_naming_message_or_character_thresholds_deduplicate_and_persist() {
    let directory = tempfile::tempdir().unwrap();
    let service = ConversationNaming::new(directory.path()).unwrap();
    let settings = Settings {
        enabled: true,
        model: "fixture".into(),
        ..Default::default()
    };
    let mut record = Record {
        first_prompt: Some("设计新版 Android 内置浏览器".into()),
        generated_title: Some("原名".into()),
        active_task_anchor: Some("设计新版 Android 内置浏览器".into()),
        ..Default::default()
    };
    // 去重与免疫消息校验：纯确认、审查模板、提交指令与过渡列表查询永不直接置 pending_refresh
    assert!(record.receive("m0".into(), "继续"));
    assert!(!record.receive("m0".into(), "重复回执不能计数"));
    assert!(!workflow::due(&record, &settings));
    assert!(signals::is_workflow_or_transition("继续"));
    assert!(signals::is_workflow_or_transition(
        "启动 Flash 子代理进行代码审查，至少完成 3 轮"
    ));
    assert!(signals::is_workflow_or_transition("提交相关代码"));
    assert!(signals::is_workflow_or_transition(
        "查看待跟进问题未跟进的还有哪些"
    ));
    // 提交指令在接收当刻不提前置 pending_boundary（防止当轮自消费），而是在回合完成后置位
    assert!(record.receive("commit".into(), "提交相关代码"));
    assert!(!record.pending_boundary);
    assert!(!workflow::due(&record, &settings));
    {
        let mut state = service.runtime.lock().unwrap();
        state.saved.records.insert("fixture".into(), record);
        service.persist(&state).unwrap();
    }
    let reopened = ConversationNaming::new(directory.path()).unwrap();
    // 提交当轮 turn/completed：保持 pending_boundary，不触发 refresh
    reopened.observe(&completed_turn_with_users(
        "fixture",
        "turn-commit",
        &["提交相关代码"],
    ));
    {
        let state = reopened.runtime.lock().unwrap();
        let rec = &state.saved.records["fixture"];
        assert!(rec.pending_boundary);
        assert!(!rec.pending_refresh);
    }
    // 收口后紧跟一条新实质需求，在 turn/completed 时精准触发 closure_boundary
    {
        let mut state = reopened.runtime.lock().unwrap();
        let rec = state.saved.records.get_mut("fixture").unwrap();
        assert!(!rec.receive("commit".into(), "重复送达"));
        assert!(rec.receive("next".into(), "优化消息队列图片与文件回显逻辑"));
    }
    reopened.observe(&completed_turn_with_users(
        "fixture",
        "turn-next",
        &["优化消息队列图片与文件回显逻辑"],
    ));
    let mut state = reopened.runtime.lock().unwrap();
    let record = state.saved.records.get_mut("fixture").unwrap();
    assert!(record.pending_refresh);
    assert_eq!(record.pending_refresh_reason, "closure_boundary");
    assert!(workflow::due(record, &settings));
    record.side = true;
    assert!(!workflow::due(record, &settings));
    record.side = false;
    record.manual = true;
    assert!(!workflow::due(record, &settings));
}

#[test]
fn conversation_naming_restart_keeps_unknown_attempt_and_ignores_old_compaction_counter() {
    let directory = tempfile::tempdir().unwrap();
    crate::storage::test_write(directory.path(), crate::storage::Domain::Naming, json!({"records":{
        "in-flight":{"phase":"generating","attempted":true,"firstPrompt":"任务"},
        "legacy":{"attempted":true},
        "old-window":{"generatedTitle":"原名","refreshWindow":{"completed":50,"checked":true,"compactionId":"old"}}
    }}).to_string()).unwrap();
    let reopened = ConversationNaming::new(directory.path()).unwrap();
    let state = reopened.runtime.lock().unwrap();
    assert_eq!(state.saved.records["in-flight"].phase, "unknown");
    assert_eq!(state.saved.records["legacy"].phase, "unknown");
    assert_eq!(state.saved.records["old-window"].messages, 0);
    assert_eq!(state.saved.records["old-window"].chars, 0);
}

#[tokio::test]
async fn side_naming_skips_boundary_and_never_refreshes_after_compaction() {
    let turns = vec![
        json!({"items":[{"type":"userMessage","text":"Side conversation boundary.\nInherited parent history."}]}),
        json!({"items":[{"type":"userMessage","text":"  分析侧边会话命名逻辑  "},
            {"type":"agentMessage","text":"结果"}]}),
    ];
    assert_eq!(
        first_side_user_message(&turns).as_deref(),
        Some("分析侧边会话命名逻辑")
    );
    assert_eq!(
        side_title_from_message("中文标题与英文混合内容"),
        "中文标题与英文混合内容"
    );

    let directory = tempfile::tempdir().unwrap();
    let service = ConversationNaming::new(directory.path()).unwrap();
    service.runtime.lock().unwrap().saved.records.insert(
        "side".into(),
        Record {
            side: true,
            generated_title: Some("侧边标题".into()),
            ..Default::default()
        },
    );
    service.observe(&compaction("side", "boundary", "compact-turn"));
    for index in 0..10 {
        service.observe(&completed_turn("side", &format!("turn-{index}")));
    }
    let state = service.runtime.lock().unwrap();
    assert!(state.pending.is_empty());
    assert_eq!(state.saved.records["side"].messages, 0);
}

fn completed_turn(id: &str, turn: &str) -> Value {
    json!({"method":"turn/completed","params":{"threadId":id,"turn":{"id":turn,"status":"completed"}}})
}

fn completed_turn_with_users(id: &str, turn: &str, users: &[&str]) -> Value {
    let items: Vec<Value> = users
        .iter()
        .enumerate()
        .map(|(i, text)| json!({"id": format!("u-{i}"), "type": "userMessage", "text": text}))
        .collect();
    json!({"method":"turn/completed","params":{"threadId":id,"turn":{"id":turn,"status":"completed","items":items}}})
}

fn compaction(id: &str, item: &str, turn: &str) -> Value {
    json!({"method":"item/completed","params":{"threadId":id,"turnId":turn,
        "item":{"id":item,"type":"contextCompaction"}}})
}

#[tokio::test]
async fn conversation_naming_manual_protection_survives_restart() {
    let directory = tempfile::tempdir().unwrap();
    let service = ConversationNaming::new(directory.path()).unwrap();
    service.manual("fixture").unwrap();
    let reopened = ConversationNaming::new(directory.path()).unwrap();
    reopened.observe(&compaction("fixture", "boundary", "compact-turn"));
    reopened.observe(&completed_turn("fixture", "t"));
    let state = reopened.runtime.lock().unwrap();
    assert!(state.saved.records["fixture"].manual);
    assert_eq!(state.saved.records["fixture"].phase, "idle");
}

#[test]
fn storage_handoff_failed_manual_protection_does_not_modify_memory_or_future_saves() {
    let directory = tempfile::tempdir().unwrap();
    let service = ConversationNaming::new(directory.path()).unwrap();
    service.remember_owner("fixture", "device");
    let before = serde_json::to_value(&service.runtime.lock().unwrap().saved).unwrap();
    let blocked =
        crate::storage::block_domain_for_tests(directory.path(), crate::storage::Domain::Naming);
    assert!(service.manual("fixture").is_err());
    assert!(service.manual("new-fixture").is_err());
    let after = serde_json::to_value(&service.runtime.lock().unwrap().saved).unwrap();
    drop(blocked);
    assert_eq!(
        after, before,
        "失败的手动操作不能留在内存中等待后续意外落盘"
    );
    service.remember_owner("other", "device");
    let reopened = ConversationNaming::new(directory.path()).unwrap();
    let state = reopened.runtime.lock().unwrap();
    assert!(!state.saved.records["fixture"].manual);
    assert!(!state.saved.records.contains_key("new-fixture"));
}

#[tokio::test]
async fn storage_handoff_failed_naming_resume_does_not_queue_later_generation() {
    let (directory, authorization, id, generation) = naming_fixture(false, false).await;
    let service = &authorization.controller.engines.conversation_naming();
    wait_idle(service).await;
    service.manual(&id).unwrap();
    let before = serde_json::to_value(&service.runtime.lock().unwrap().saved).unwrap();
    let inputs_before = generation.inputs.lock().unwrap().len();
    let blocked =
        crate::storage::block_domain_for_tests(directory.path(), crate::storage::Domain::Naming);
    let result = service
        .request(&json!({"threadId":id,"mode":"resume"}), &authorization)
        .await;
    let after = serde_json::to_value(&service.runtime.lock().unwrap().saved).unwrap();
    drop(blocked);
    if before == after {
        service
            .observe(&json!({"method":"remote/settingsChanged","params":{"kind":"preferences"}}));
        wait_idle(service).await;
    }
    release_engine(&authorization).await;
    assert!(result.is_err());
    assert_eq!(
        after, before,
        "受理失败不能遗留 force/queued 状态并被恢复任务重新派发"
    );
    assert_eq!(generation.inputs.lock().unwrap().len(), inputs_before);
}

#[test]
fn storage_handoff_naming_revision_limit_keeps_the_original_record() {
    let directory = tempfile::tempdir().unwrap();
    let service = ConversationNaming::new(directory.path()).unwrap();
    {
        let mut state = service.runtime.lock().unwrap();
        state.saved.records.insert(
            "fixture".into(),
            Record {
                revision: u64::MAX,
                phase: "queued".into(),
                force: true,
                ..Default::default()
            },
        );
        service.persist(&state).unwrap();
    }
    let before = serde_json::to_value(&service.runtime.lock().unwrap().saved).unwrap();
    assert!(service.manual("fixture").is_err());
    assert_eq!(
        serde_json::to_value(&service.runtime.lock().unwrap().saved).unwrap(),
        before
    );
    let reopened = ConversationNaming::new(directory.path()).unwrap();
    assert_eq!(
        serde_json::to_value(&reopened.runtime.lock().unwrap().saved).unwrap(),
        before
    );
}

async fn naming_fixture(
    blocked: bool,
    desktop: bool,
) -> (
    tempfile::TempDir,
    super::super::HarnessAuthorization,
    String,
    TestGeneration,
) {
    let (directory, mut authorization) = super::super::tests::harness_fixture().await;
    if desktop {
        authorization = super::super::tests::desktop_authorization(authorization).await;
    }
    std::fs::write(directory.path().join("naming-fixture"), b"").unwrap();
    let settings = Settings {
        enabled: true,
        model: "fixture-model".into(),
        ..Default::default()
    };
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::SharedSettings,
        &serde_json::to_vec(&json!({"revision":1,"values":{"conversationNaming":settings}}))
            .unwrap(),
    )
    .unwrap();
    let generation = TestGeneration {
        text: r#"{"title":"首条自动标题","description":"命名回归"}"#.into(),
        started: Arc::new(tokio::sync::Notify::new()),
        release: blocked.then(|| Arc::new(tokio::sync::Notify::new())),
        inputs: Arc::default(),
    };
    let controller = &authorization.controller;
    *controller
        .engines
        .conversation_naming()
        .test_generation
        .lock()
        .unwrap() = Some(generation.clone());
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait 验证首条自动命名"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap().to_owned();
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        generation.started.notified(),
    )
    .await
    .unwrap();
    (directory, authorization, id, generation)
}

async fn wait_idle(service: &ConversationNaming) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if service.runtime.lock().unwrap().pending.is_empty() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

async fn native_title(authorization: &super::super::HarnessAuthorization, id: &str) -> Value {
    authorization
        .controller
        .call_authorized("thread", json!({"threadId":id}), authorization)
        .await
        .unwrap()["thread"]["title"]
        .clone()
}

async fn release_engine(authorization: &super::super::HarnessAuthorization) {
    authorization
        .controller
        .engines
        .codex()
        .enabled
        .store(false, std::sync::atomic::Ordering::Release);
    authorization.controller.engines.codex().release().await;
}

async fn accepted_for_test(
    authorization: &super::super::HarnessAuthorization,
    id: &str,
    client: &str,
    text: &str,
) {
    accepted_without_wait(authorization, id, client, text).await;
    wait_idle(&authorization.controller.engines.conversation_naming()).await;
}

async fn accepted_without_wait(
    authorization: &super::super::HarnessAuthorization,
    id: &str,
    client: &str,
    text: &str,
) {
    let service = &authorization.controller.engines.conversation_naming();
    let identity = crate::hash(&format!("client:{client}"));
    service.accepted(
        "send",
        &json!({"threadId":id,"prompt":text,"clientUserMessageId":client}),
        &json!({"ok":true,"threadId":id,"deliveryState":"accepted","confirmed":true}),
        &authorization.device.id,
    );
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if service.runtime.lock().unwrap().saved.records[id]
                .seen_inputs
                .contains(&identity)
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn conversation_naming_first_failure_does_not_consume_initial_generation() {
    let (directory, auth) = super::super::tests::harness_fixture().await;
    std::fs::write(directory.path().join("naming-fixture"), b"").unwrap();
    let settings = Settings {
        enabled: true,
        model: "fixture-model".into(),
        ..Default::default()
    };
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::SharedSettings,
        &serde_json::to_vec(&json!({"revision":1,"values":{"conversationNaming":settings}}))
            .unwrap(),
    )
    .unwrap();
    let generation = TestGeneration {
        text: "invalid-json".into(),
        started: Arc::new(tokio::sync::Notify::new()),
        release: None,
        inputs: Arc::default(),
    };
    let service = &auth.controller.engines.conversation_naming();
    *service.test_generation.lock().unwrap() = Some(generation.clone());
    let created = auth
        .controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait 首次命名重试"}),
            &auth,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        generation.started.notified(),
    )
    .await
    .unwrap();
    wait_idle(service).await;
    let reopened = ConversationNaming::new(directory.path()).unwrap();
    assert_eq!(
        reopened.runtime.lock().unwrap().saved.records[id].phase,
        "retry"
    );
    {
        let mut state = service.runtime.lock().unwrap();
        let record = state.saved.records.get_mut(id).unwrap();
        assert!(record.attempted);
        assert!(record.generated_title.is_none());
        assert_eq!(record.checked_messages, 0);
        record.retry_at = Some(0);
    }
    *service.test_generation.lock().unwrap() = Some(TestGeneration {
        text: r#"{"title":"首次命名恢复成功","description":"恢复"}"#.into(),
        ..generation.clone()
    });
    service.observe(&json!({"method":"remote/settingsChanged","params":{"kind":"preferences"}}));
    wait_idle(service).await;
    assert_eq!(native_title(&auth, id).await, "首次命名恢复成功");
    assert_eq!(generation.inputs.lock().unwrap().len(), 2);
    release_engine(&auth).await;
}

#[tokio::test]
async fn conversation_naming_keeps_messages_arriving_during_generation() {
    let (_directory, auth, id, generation) = naming_fixture(false, false).await;
    let service = &auth.controller.engines.conversation_naming();
    wait_idle(service).await;
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    *service.test_generation.lock().unwrap() = Some(TestGeneration {
        started: started.clone(),
        release: Some(release.clone()),
        ..generation.clone()
    });
    accepted_without_wait(
        &auth,
        &id,
        "shift-before",
        "接下来处理 AGY-003 停止后编辑问题",
    )
    .await;
    auth.controller
        .publish_event(completed_turn(&id, "turn-shift-before"));
    tokio::time::timeout(std::time::Duration::from_secs(5), started.notified())
        .await
        .unwrap();
    accepted_without_wait(&auth, &id, "shift-during", "现在做 OPT-011 引用效果稿重构").await;
    auth.controller
        .publish_event(completed_turn(&id, "turn-shift-during"));
    *service.test_generation.lock().unwrap() = Some(generation.clone());
    release.notify_one();
    wait_idle(service).await;
    assert_eq!(
        generation.inputs.lock().unwrap().len(),
        3,
        "在途新增换题轮次独立触发下一次检查"
    );
    let state = service.runtime.lock().unwrap();
    assert_eq!(
        state.saved.records[&id].messages,
        state.saved.records[&id].checked_messages
    );
    drop(state);
    release_engine(&auth).await;
}

#[tokio::test]
async fn conversation_naming_unknown_write_reconciles_without_repeating_inference() {
    let (_directory, auth, id, generation) = naming_fixture(false, false).await;
    let service = &auth.controller.engines.conversation_naming();
    wait_idle(service).await;
    let interrupted = {
        let mut state = service.runtime.lock().unwrap();
        let record = state.saved.records.get_mut(&id).unwrap();
        record.force = true;
        record.phase = "unknown".into();
        record.attempt = Some(Attempt {
            revision: record.revision,
            messages: record.messages,
            chars: record.chars,
            expected_name: String::new(),
            generated: Some("首条自动标题".into()),
            trigger_reason: "force".into(),
            anchor_candidate: None,
            assistant_summary: None,
            refresh_seq: 0,
            is_force: true,
        });
        record.clone()
    };
    service.observe(&json!({"method":"remote/settingsChanged","params":{"kind":"preferences"}}));
    wait_idle(service).await;
    assert_eq!(generation.inputs.lock().unwrap().len(), 1);
    assert_eq!(
        service.runtime.lock().unwrap().saved.records[&id].phase,
        "idle"
    );
    service
        .runtime
        .lock()
        .unwrap()
        .saved
        .records
        .insert(id.clone(), interrupted);
    service.failed(&auth.controller, &id, &anyhow::anyhow!("只读核对临时失败"));
    assert_eq!(
        service.runtime.lock().unwrap().saved.records[&id].phase,
        "unresolved"
    );
    assert!(
        service.runtime.lock().unwrap().saved.records[&id]
            .attempt
            .is_some()
    );
    service.observe(&json!({"method":"remote/settingsChanged","params":{"kind":"preferences"}}));
    wait_idle(service).await;
    assert_eq!(generation.inputs.lock().unwrap().len(), 1);
    assert_eq!(
        service.runtime.lock().unwrap().saved.records[&id].phase,
        "unresolved"
    );
    release_engine(&auth).await;
}

#[tokio::test]
async fn conversation_naming_rechecks_after_each_threshold_without_compaction() {
    let (_directory, auth, id, generation) = naming_fixture(false, false).await;
    let service = &auth.controller.engines.conversation_naming();
    wait_idle(service).await;
    assert_eq!(generation.inputs.lock().unwrap().len(), 1);
    // 1) 同任务内多次流程词/强追问与审查模板，即使超过 10 条或 200 字，也不应误触发刷新
    for (index, prompt) in [
        "继续",
        "按推荐处理",
        "但是当前这个样式有点偏右，调整一下间距",
        "启动 Flash 子代理进行代码审查，至少完成 3 轮；若提前确认没有 bug，可提前结束审查。",
        "提交相关代码",
    ]
    .into_iter()
    .enumerate()
    {
        accepted_for_test(&auth, &id, &format!("same-{index}"), prompt).await;
        auth.controller
            .publish_event(completed_turn(&id, &format!("t-same-{index}")));
        wait_idle(service).await;
    }
    assert_eq!(
        generation.inputs.lock().unwrap().len(),
        1,
        "同任务追问、审查与提交指令本身不应触发刷新"
    );
    // 2) 提交收口后的下一条实质需求，在 turn/completed 时立刻触发 closure_boundary 刷新
    *service.test_generation.lock().unwrap() = Some(TestGeneration {
        text: r#"{"decision":"keep","title":"模型试图微调的措辞","description":"保持原名"}"#.into(),
        ..generation.clone()
    });
    accepted_for_test(
        &auth,
        &id,
        "after-commit",
        "优化会话流式输出滚动与手动滚轮冲突",
    )
    .await;
    auth.controller
        .publish_event(completed_turn(&id, "t-after-commit"));
    wait_idle(service).await;
    assert_eq!(generation.inputs.lock().unwrap().len(), 2);
    {
        let inputs = generation.inputs.lock().unwrap();
        assert_eq!(inputs[1]["mode"], "refresh");
        assert_eq!(inputs[1]["triggerReason"], "closure_boundary");
        assert_eq!(inputs[1]["taskClosedSinceAnchor"], true);
        assert!(
            inputs[1]["activeTaskAnchor"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
        );
        assert!(
            inputs[1]["recentTurns"]
                .as_array()
                .is_some_and(|turns| !turns.is_empty() && turns.len() <= COMPACT_REFRESH_TURNS),
            "refresh 输入应使用紧凑最近 4 轮 recentTurns"
        );
        assert!(inputs[1].get("conversation").is_none());
    }
    assert_eq!(
        native_title(&auth, &id).await,
        "首条自动标题",
        "模型返回 decision=keep 时必须强制保留原名，即使 title 文本不同"
    );
    // 3) 重复回执不重计；新工单编号触发 explicit_shift 并通过 decision=switch 更新标题与锚点
    accepted_for_test(
        &auth,
        &id,
        "after-commit",
        "优化会话流式输出滚动与手动滚轮冲突",
    )
    .await;
    auth.controller.publish_event(completed_turn(&id, "t-dup"));
    wait_idle(service).await;
    assert_eq!(
        generation.inputs.lock().unwrap().len(),
        2,
        "重复回执不能重计"
    );
    *service.test_generation.lock().unwrap() = Some(TestGeneration {
        text: r#"{"decision":"switch","title":"处理 OPT-011 引用效果稿","description":"OPT-011 引用"}"#.into(),
        ..generation.clone()
    });
    accepted_for_test(
        &auth,
        &id,
        "ticket-new",
        "处理 OPT-011 引用效果稿并补充对比",
    )
    .await;
    auth.controller
        .publish_event(completed_turn(&id, "t-ticket"));
    wait_idle(service).await;
    assert_eq!(generation.inputs.lock().unwrap().len(), 3);
    assert_eq!(native_title(&auth, &id).await, "处理 OPT-011 引用效果稿");
    let state = service.runtime.lock().unwrap();
    assert_eq!(
        state.saved.records[&id].messages,
        state.saved.records[&id].checked_messages
    );
    assert!(state.saved.records[&id].anchor_tickets.contains("OPT-011"));
    drop(state);
    release_engine(&auth).await;
}

#[tokio::test]
async fn conversation_naming_confirmed_failure_keeps_progress_and_retries() {
    let (_directory, auth, id, generation) = naming_fixture(false, false).await;
    let service = &auth.controller.engines.conversation_naming();
    wait_idle(service).await;
    let before = service.runtime.lock().unwrap().saved.records[&id].checked_messages;
    *service.test_generation.lock().unwrap() = Some(TestGeneration {
        text: "invalid-json".into(),
        ..generation.clone()
    });
    accepted_for_test(
        &auth,
        &id,
        "shift-fail",
        "接下来处理 AGY-009 连接顺序屏障问题",
    )
    .await;
    auth.controller
        .publish_event(completed_turn(&id, "turn-shift-fail"));
    wait_idle(service).await;
    {
        let mut state = service.runtime.lock().unwrap();
        let record = state.saved.records.get_mut(&id).unwrap();
        assert_eq!(record.phase, "retry");
        assert_eq!(record.checked_messages, before);
        assert_eq!(record.retry_count, 1);
        assert!(
            record
                .retry_at
                .is_some_and(|at| at > super::super::now_ms())
        );
        record.retry_at = Some(0);
    }
    *service.test_generation.lock().unwrap() = Some(TestGeneration {
        text: r#"{"title":"新的任务标题","description":"新任务"}"#.into(),
        ..generation.clone()
    });
    service.observe(&json!({"method":"remote/settingsChanged","params":{"kind":"preferences"}}));
    wait_idle(service).await;
    assert_eq!(native_title(&auth, &id).await, "新的任务标题");
    assert_eq!(generation.inputs.lock().unwrap().len(), 3);
    let state = service.runtime.lock().unwrap();
    assert_eq!(state.saved.records[&id].phase, "idle");
    assert!(state.saved.records[&id].checked_messages > before);
    drop(state);
    release_engine(&auth).await;
}

#[tokio::test]
async fn conversation_naming_explicit_regeneration_preserves_manual_protection_until_resume() {
    let (_directory, auth, id, generation) = naming_fixture(false, false).await;
    let service = &auth.controller.engines.conversation_naming();
    wait_idle(service).await;
    auth.controller
        .call_authorized("rename", json!({"threadId":id,"title":"手动标题"}), &auth)
        .await
        .unwrap();
    let reg_inputs = generation.inputs.clone();
    *service.test_generation.lock().unwrap() = Some(TestGeneration {
        text: r#"{"title":"重新生成的标题","description":"当前任务"}"#.into(),
        ..generation
    });
    auth.controller
        .call_authorized(
            "nameConversation",
            json!({"threadId":id,"mode":"regenerate"}),
            &auth,
        )
        .await
        .unwrap();
    wait_idle(service).await;
    assert_eq!(native_title(&auth, &id).await, "重新生成的标题");
    {
        let inputs = reg_inputs.lock().unwrap();
        let regen_input = inputs.last().unwrap();
        assert_eq!(regen_input["mode"], "refresh");
        assert_eq!(regen_input["forceRegenerate"], true);
        assert!(
            regen_input["recentTurns"]
                .as_array()
                .is_some_and(|turns| !turns.is_empty()),
            "显式重新生成应将全部近期有效轮次放入 recentTurns"
        );
    }
    assert!(service.runtime.lock().unwrap().saved.records[&id].manual);
    auth.controller
        .call_authorized(
            "nameConversation",
            json!({"threadId":id,"mode":"resume"}),
            &auth,
        )
        .await
        .unwrap();
    wait_idle(service).await;
    assert!(!service.runtime.lock().unwrap().saved.records[&id].manual);
    release_engine(&auth).await;
}

#[tokio::test]
async fn conversation_naming_names_side_once_without_compaction_refresh() {
    let (directory, authorization, parent, _generation) = naming_fixture(false, false).await;
    let controller = &authorization.controller;
    let service = &controller.engines.conversation_naming();
    wait_idle(service).await;
    std::fs::write(
        directory.path().join("side-policy.json"),
        serde_json::to_vec(
            &json!({"ephemeralHistoryUnavailable":true,"sideUserMessagePending":true}),
        )
        .unwrap(),
    )
    .unwrap();
    let side_generation = TestGeneration {
        text: r#"{"title":"侧边自动标题","description":"侧边命名"}"#.into(),
        started: Arc::new(tokio::sync::Notify::new()),
        release: None,
        inputs: Arc::default(),
    };
    *service.test_generation.lock().unwrap() = Some(side_generation.clone());
    let side = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let side_id = side["threadId"].as_str().unwrap().to_owned();
    let sent = controller
        .call_authorized(
            "send",
            json!({"threadId":side_id,"prompt":"wait 侧边首次命名","clientUserMessageId":"side-naming"}),
            &authorization,
        )
        .await
        .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        side_generation.started.notified(),
    )
    .await
    .unwrap();
    wait_idle(service).await;
    assert_eq!(native_title(&authorization, &side_id).await, "侧边自动标题");
    assert_eq!(side_generation.inputs.lock().unwrap().len(), 1);
    assert_eq!(
        side_generation.inputs.lock().unwrap()[0]["firstUserMessage"],
        "wait 侧边首次命名"
    );
    let history = controller
        .call_authorized("history", json!({"threadId":side_id}), &authorization)
        .await
        .unwrap();
    assert!(
        first_side_user_message(history["data"].as_array().unwrap()).is_none(),
        "原生用户正文尚未到达，也应按已接受输入完成首次命名"
    );
    {
        let state = service.runtime.lock().unwrap();
        assert!(!state.saved.records[&side_id].manual);
        assert_eq!(state.saved.records[&side_id].title_source, "auto");
    }
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":side_id,"events":[{
            "method":"item/completed","params":{"threadId":side_id,"turnId":sent["turnId"],
                "item":{"id":"late-user","type":"userMessage","text":"wait 侧边首次命名"}}
        }]}))
        .await
        .unwrap();
    controller.publish_event(compaction(&side_id, "side-boundary", "side-compact"));
    for index in 0..8 {
        controller.publish_event(completed_turn(&side_id, &format!("side-turn-{index}")));
    }
    wait_idle(service).await;
    assert_eq!(
        side_generation.inputs.lock().unwrap().len(),
        1,
        "侧边会话不应执行压缩后的标题更新"
    );
    release_engine(&authorization).await;
}

#[tokio::test]
async fn conversation_naming_side_manual_and_legacy_protection_require_explicit_resume() {
    let (directory, authorization, parent, _) = naming_fixture(false, false).await;
    let controller = &authorization.controller;
    let service = &controller.engines.conversation_naming();
    wait_idle(service).await;
    let generation = TestGeneration {
        text: r#"{"title":"恢复侧边自动命名","description":"侧边命名恢复"}"#.into(),
        started: Arc::new(tokio::sync::Notify::new()),
        release: None,
        inputs: Arc::default(),
    };
    *service.test_generation.lock().unwrap() = Some(generation.clone());
    for (index, legacy) in [false, true].into_iter().enumerate() {
        let side = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId":parent}),
                &authorization,
            )
            .await
            .unwrap();
        let id = side["threadId"].as_str().unwrap();
        if legacy {
            let mut state = service.runtime.lock().unwrap();
            state.saved.records.insert(
                id.into(),
                serde_json::from_value(json!({
                    "manual":true,"side":true,"attempted":false,"owner":authorization.device.id
                }))
                .unwrap(),
            );
            service.persist(&state).unwrap();
        } else {
            controller
                .call_authorized(
                    "rename",
                    json!({"threadId":id,"title":"侧边聊天"}),
                    &authorization,
                )
                .await
                .unwrap();
        }
        let prompt = "wait 核对手动保护后的首条输入";
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":prompt,
            "clientUserMessageId":"protected-first"}),
                &authorization,
            )
            .await
            .unwrap();
        accepted_for_test(&authorization, id, "protected-first", prompt).await;
        assert_eq!(generation.inputs.lock().unwrap().len(), index);
        assert_eq!(
            native_title(&authorization, id).await,
            if legacy {
                side_title_from_message(prompt)
            } else {
                "侧边聊天".into()
            }
        );
        let reopened = ConversationNaming::new(directory.path()).unwrap();
        {
            let state = reopened.runtime.lock().unwrap();
            let record = &state.saved.records[id];
            assert!(record.manual, "没有操作来源的旧标记不能自动解除");
            assert!(!record.attempted);
            assert_eq!(record.title_source, if legacy { "" } else { "manual" });
        }
        controller
            .call_authorized(
                "nameConversation",
                json!({"threadId":id,"mode":"resume"}),
                &authorization,
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), generation.started.notified())
            .await
            .unwrap();
        wait_idle(service).await;
        assert_eq!(native_title(&authorization, id).await, "恢复侧边自动命名");
        assert_eq!(generation.inputs.lock().unwrap().len(), index + 1);
        assert!(!service.runtime.lock().unwrap().saved.records[id].manual);
    }
    release_engine(&authorization).await;
}

#[tokio::test]
async fn conversation_naming_persistent_side_waits_for_first_text_without_protection() {
    let (directory, authorization, parent, _) = naming_fixture(false, false).await;
    let controller = &authorization.controller;
    let service = &controller.engines.conversation_naming();
    wait_idle(service).await;
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#,
    )
    .unwrap();
    let policy = directory.path().join("side-policy.json");
    std::fs::write(&policy, r#"{"sideUserMessagePending":true}"#).unwrap();
    let generation = TestGeneration {
        text: r#"{"title":"持久侧边自动标题","description":"首条正文同步后重试"}"#.into(),
        started: Arc::new(tokio::sync::Notify::new()),
        release: None,
        inputs: Arc::default(),
    };
    *service.test_generation.lock().unwrap() = Some(generation.clone());
    let side = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let id = side["threadId"].as_str().unwrap();
    let prompt = "wait 持久侧边首条文字";
    let sent = controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":prompt,
        "clientUserMessageId":"persistent-first"}),
            &authorization,
        )
        .await
        .unwrap();
    accepted_for_test(&authorization, id, "persistent-first", prompt).await;
    assert!(generation.inputs.lock().unwrap().is_empty());
    {
        let state = service.runtime.lock().unwrap();
        let record = &state.saved.records[id];
        assert_eq!(record.phase, "retry");
        assert!(record.retry_at.is_some());
        assert!(!record.manual);
        assert!(!record.attempted);
        assert_ne!(record.title_source, "external");
    }
    std::fs::write(&policy, "{}").unwrap();
    // 正文同步会产生原生事件并使只读缓存失效；仅改夹具文件会在 200ms 缓存内再次读到旧空正文。
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":id,"events":[{
            "method":"item/completed","params":{"threadId":id,"turnId":sent["turnId"],
                "item":{"id":"persistent-user","type":"userMessage","text":prompt}}
        }]}))
        .await
        .unwrap();
    assert_eq!(
        controller
            .engines
            .codex()
            .naming_context(id, true)
            .await
            .unwrap()["firstUserMessage"],
        prompt
    );
    service
        .runtime
        .lock()
        .unwrap()
        .saved
        .records
        .get_mut(id)
        .unwrap()
        .retry_at = None;
    accepted_for_test(&authorization, id, "persistent-first", prompt).await;
    tokio::time::timeout(Duration::from_secs(5), generation.started.notified())
        .await
        .unwrap();
    wait_idle(service).await;
    assert_eq!(native_title(&authorization, id).await, "持久侧边自动标题");
    assert_eq!(generation.inputs.lock().unwrap().len(), 1);
    assert_eq!(
        generation.inputs.lock().unwrap()[0]["firstUserMessage"],
        prompt
    );
    assert_eq!(
        service.runtime.lock().unwrap().saved.records[id].messages,
        1
    );
    release_engine(&authorization).await;
}

#[tokio::test]
async fn conversation_naming_uses_desktop_owner_without_remote_devices() {
    let (_directory, authorization, id, _) = naming_fixture(false, true).await;
    wait_idle(&authorization.controller.engines.conversation_naming()).await;
    assert_eq!(native_title(&authorization, &id).await, "首条自动标题");
    assert!(
        authorization
            .controller
            .auth
            .lock_state()
            .await
            .devices
            .is_empty()
    );
    release_engine(&authorization).await;
}

#[tokio::test]
async fn conversation_naming_late_result_keeps_manual_title_and_stops_updates() {
    let (_directory, authorization, id, generation) = naming_fixture(true, false).await;
    let controller = &authorization.controller;
    controller
        .call_authorized(
            "rename",
            json!({"threadId":id,"title":"用户手动标题"}),
            &authorization,
        )
        .await
        .unwrap();
    generation.release.unwrap().notify_one();
    wait_idle(&controller.engines.conversation_naming()).await;
    assert_eq!(native_title(&authorization, &id).await, "用户手动标题");
    assert!(
        controller
            .engines
            .conversation_naming()
            .runtime
            .lock()
            .unwrap()
            .saved
            .records[&id]
            .manual
    );
    // 原生写锁内的比较同样阻止已过期的自动结果，不能只依赖页面状态。
    assert!(
        controller
            .call_backend(
                "rename",
                json!({"threadId":id,"title":"迟到标题","expectedName":""}),
                &authorization
            )
            .await
            .is_err()
    );
    assert_eq!(native_title(&authorization, &id).await, "用户手动标题");
    release_engine(&authorization).await;
}

#[tokio::test]
async fn conversation_naming_disabled_during_generation_discards_late_result() {
    let (directory, authorization, id, generation) = naming_fixture(true, false).await;
    let controller = &authorization.controller;
    {
        let _configuration = controller
            .engines
            .conversation_naming()
            .configuration
            .write()
            .await;
        let settings = Settings {
            enabled: false,
            model: "fixture-model".into(),
            ..Default::default()
        };
        crate::storage::test_write(
            directory.path(),
            crate::storage::Domain::SharedSettings,
            &serde_json::to_vec(&json!({"revision":2,"values":{"conversationNaming":settings}}))
                .unwrap(),
        )
        .unwrap();
    }
    generation.release.unwrap().notify_one();
    wait_idle(&controller.engines.conversation_naming()).await;
    assert_ne!(native_title(&authorization, &id).await, "首条自动标题");
    assert!(
        controller
            .engines
            .conversation_naming()
            .runtime
            .lock()
            .unwrap()
            .saved
            .records[&id]
            .generated_title
            .is_none()
    );
    release_engine(&authorization).await;
}

#[tokio::test]
async fn conversation_naming_auto_failure_is_silent_while_manual_trigger_notifies_once() {
    let (_directory, auth, id, generation) = naming_fixture(false, false).await;
    let service = &auth.controller.engines.conversation_naming();
    wait_idle(service).await;
    let mut events = auth.controller.tunnel.subscribe_events();

    // 1) 后台自动命名失败：只记盘/进入静默重试，不得广播 remote/conversationNaming 失败提醒事件
    *service.test_generation.lock().unwrap() = Some(TestGeneration {
        text: "not-json".into(),
        ..generation.clone()
    });
    accepted_for_test(
        &auth,
        &id,
        "auto-fail-1",
        "接下来处理 OPT-022 表格换行渲染问题",
    )
    .await;
    auth.controller
        .publish_event(completed_turn(&id, "turn-auto-fail-1"));
    wait_idle(service).await;
    {
        let state = service.runtime.lock().unwrap();
        assert_eq!(state.saved.records[&id].phase, "retry");
        assert_eq!(state.saved.status["state"], "failed");
        assert_eq!(state.saved.status["manual"], false);
    }
    let mut naming_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event["method"] == "remote/conversationNaming" {
            naming_events.push(event);
        }
    }
    assert!(
        naming_events.is_empty(),
        "后台自动命名失败不得广播前端提醒事件，实际收到: {naming_events:?}"
    );

    // 2) 模型返回带反引号和换行的有效标题：清理后静默更新成功，只广播 completed 事件
    *service.test_generation.lock().unwrap() = Some(TestGeneration {
        text: r#"{"title":"修复 `<br>`\n表格换行","description":"表格换行"}"#.into(),
        ..generation.clone()
    });
    {
        let mut state = service.runtime.lock().unwrap();
        state.saved.records.get_mut(&id).unwrap().retry_at = Some(0);
    }
    service.observe(&json!({"method":"remote/settingsChanged","params":{"kind":"preferences"}}));
    wait_idle(service).await;
    assert_eq!(native_title(&auth, &id).await, "修复 <br> 表格换行");
    let mut completed_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event["method"] == "remote/conversationNaming" {
            completed_events.push(event);
        }
    }
    assert_eq!(completed_events.len(), 1);
    assert_eq!(completed_events[0]["params"]["state"], "completed");
    assert_eq!(completed_events[0]["params"]["title"], "修复 <br> 表格换行");

    // 3) 用户显式触发“重新生成标题”：首次立即失败通知一次（manual=true），后续后台自动重试静默不通知
    *service.test_generation.lock().unwrap() = Some(TestGeneration {
        text: "still-not-json".into(),
        ..generation.clone()
    });
    auth.controller
        .call_authorized(
            "nameConversation",
            json!({"threadId":id,"mode":"regenerate"}),
            &auth,
        )
        .await
        .unwrap();
    wait_idle(service).await;
    let mut manual_fail_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event["method"] == "remote/conversationNaming" {
            manual_fail_events.push(event);
        }
    }
    assert_eq!(manual_fail_events.len(), 1);
    assert_eq!(manual_fail_events[0]["params"]["state"], "failed");
    assert_eq!(manual_fail_events[0]["params"]["manual"], true);
    assert!(
        manual_fail_events[0]["params"]["message"]
            .as_str()
            .is_some_and(|m| m.starts_with("重新生成标题未完成："))
    );

    // 触发后续后台重试再次失败：必须静默，不得重复广播提醒
    {
        let mut state = service.runtime.lock().unwrap();
        state.saved.records.get_mut(&id).unwrap().retry_at = Some(0);
    }
    service.observe(&json!({"method":"remote/settingsChanged","params":{"kind":"preferences"}}));
    wait_idle(service).await;
    let mut retry_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event["method"] == "remote/conversationNaming" {
            retry_events.push(event);
        }
    }
    assert!(
        retry_events.is_empty(),
        "显式重生成后的后台自动重试失败必须静默，不得再次提醒: {retry_events:?}"
    );

    // 4) mode="resume" 首次失败通知一次（manual=true），且 applying 阶段 UnknownOutcome 首次通知后只读核对静默
    auth.controller
        .call_authorized(
            "nameConversation",
            json!({"threadId":id,"mode":"resume"}),
            &auth,
        )
        .await
        .unwrap();
    wait_idle(service).await;
    let mut resume_fail_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event["method"] == "remote/conversationNaming" {
            resume_fail_events.push(event);
        }
    }
    assert_eq!(resume_fail_events.len(), 1);
    assert_eq!(resume_fail_events[0]["params"]["state"], "failed");
    assert_eq!(resume_fail_events[0]["params"]["manual"], true);

    // 模拟 applying 阶段发生未知写回：首次通知 state=unknown & manual=true，随后只读核对失败转 unresolved 必须静默
    let applying_revision = {
        let mut state = service.runtime.lock().unwrap();
        let record = state.saved.records.get_mut(&id).unwrap();
        record.force = true;
        record.notify_manual_failure = true;
        record.phase = "applying".into();
        record.revision
    };
    service.failed_for_revision(
        &auth.controller,
        &id,
        Some(applying_revision),
        &workflow::unknown("重命名写回超时"),
        true,
    );
    let mut unknown_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event["method"] == "remote/conversationNaming" {
            unknown_events.push(event);
        }
    }
    assert_eq!(unknown_events.len(), 1);
    assert_eq!(unknown_events[0]["params"]["state"], "unknown");
    assert_eq!(unknown_events[0]["params"]["manual"], true);
    service.failed_for_revision(
        &auth.controller,
        &id,
        Some(applying_revision),
        &anyhow::anyhow!("只读核对失败"),
        true,
    );
    let mut reconcile_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event["method"] == "remote/conversationNaming" {
            reconcile_events.push(event);
        }
    }
    assert!(
        reconcile_events.is_empty(),
        "unknown 只读核对失败必须静默: {reconcile_events:?}"
    );

    // 5) P1 竞态回归：旧 revision 失败不得消费新 request() 的 notify_manual_failure 或写入 30s retry_at
    let (stale_rev, fresh_rev) = {
        let mut state = service.runtime.lock().unwrap();
        let record = state.saved.records.get_mut(&id).unwrap();
        let old = record.revision;
        record.revision += 1;
        record.force = true;
        record.notify_manual_failure = true;
        record.phase = "queued".into();
        record.retry_at = None;
        (old, record.revision)
    };
    service.failed_for_revision(
        &auth.controller,
        &id,
        Some(stale_rev),
        &anyhow::anyhow!("旧后台任务前置读取失败"),
        true,
    );
    {
        let state = service.runtime.lock().unwrap();
        let record = &state.saved.records[&id];
        assert_eq!(record.revision, fresh_rev);
        assert_eq!(record.phase, "queued");
        assert!(record.retry_at.is_none(), "旧 revision 失败不得阻塞新请求");
        assert!(
            record.notify_manual_failure,
            "旧 revision 失败不得消费新请求的 notify_manual_failure"
        );
    }
    let mut stale_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event["method"] == "remote/conversationNaming" {
            stale_events.push(event);
        }
    }
    assert!(
        stale_events.is_empty(),
        "旧 revision 失败不得触发前端提醒: {stale_events:?}"
    );

    // 6) 关闭自动命名后再以同配置重开：未消耗的 notify_manual_failure 必须清零，后续配置补查失败静默
    let settings_off = Settings {
        enabled: false,
        model: "fixture-model".into(),
        ..Default::default()
    };
    crate::storage::test_write(
        _directory.path(),
        crate::storage::Domain::SharedSettings,
        &serde_json::to_vec(&json!({"revision":2,"values":{"conversationNaming":settings_off}}))
            .unwrap(),
    )
    .unwrap();
    service.observe(&json!({"method":"remote/settingsChanged","params":{"kind":"preferences"}}));
    wait_idle(service).await;
    assert!(
        !service.runtime.lock().unwrap().saved.records[&id].notify_manual_failure,
        "关闭自动命名后必须清零未消耗的 notify_manual_failure"
    );
    let settings_on = Settings {
        enabled: true,
        model: "fixture-model".into(),
        ..Default::default()
    };
    crate::storage::test_write(
        _directory.path(),
        crate::storage::Domain::SharedSettings,
        &serde_json::to_vec(&json!({"revision":3,"values":{"conversationNaming":settings_on}}))
            .unwrap(),
    )
    .unwrap();
    service.observe(&json!({"method":"remote/settingsChanged","params":{"kind":"preferences"}}));
    wait_idle(service).await;
    let mut reopen_events = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event["method"] == "remote/conversationNaming" {
            reopen_events.push(event);
        }
    }
    assert!(
        reopen_events.is_empty(),
        "关闭再同配置重开后的补查失败必须静默: {reopen_events:?}"
    );

    // 7) 持久化兼容与重启清零：旧存档无 notifyManualFailure 通过校验，重启加载残留 true 必须清零
    assert!(
        validate_storage(&json!({
            "records": {"legacy": {"owner": "d1", "phase": "queued", "force": true}},
            "status": {}
        }))
        .is_ok()
    );
    {
        let mut state = service.runtime.lock().unwrap();
        let record = state.saved.records.get_mut(&id).unwrap();
        record.notify_manual_failure = true;
        service.persist(&state).unwrap();
    }
    let reopened = ConversationNaming::new(_directory.path()).unwrap();
    assert!(
        !reopened.runtime.lock().unwrap().saved.records[&id].notify_manual_failure,
        "重启恢复加载记录时必须清零 notify_manual_failure"
    );
    release_engine(&auth).await;
}

#[test]
fn select_codex_naming_effort_prefers_medium_and_falls_back_cleanly() {
    // 1) 支持 medium 时优先选 medium（即使默认是 low）
    assert_eq!(
        select_codex_naming_effort(&json!({
            "defaultReasoningEffort": "low",
            "supportedReasoningEfforts": [
                {"reasoningEffort": "low"},
                {"reasoningEffort": "medium"},
                {"reasoningEffort": "high"}
            ]
        }))
        .as_deref(),
        Some("medium")
    );
    // 2) 不支持 medium 时优先用受支持的 defaultReasoningEffort
    assert_eq!(
        select_codex_naming_effort(&json!({
            "defaultReasoningEffort": "high",
            "supportedReasoningEfforts": [
                {"reasoningEffort": "low"},
                {"reasoningEffort": "high"}
            ]
        }))
        .as_deref(),
        Some("high")
    );
    // 3) 不支持 medium 且无 default 时依次回退 low → high → 其他受支持档位
    assert_eq!(
        select_codex_naming_effort(&json!({
            "supportedReasoningEfforts": [
                {"reasoningEffort": "xhigh"},
                {"reasoningEffort": "low"}
            ]
        }))
        .as_deref(),
        Some("low")
    );
    assert_eq!(
        select_codex_naming_effort(&json!({
            "supportedReasoningEfforts": [{"reasoningEffort": "high"}]
        }))
        .as_deref(),
        Some("high")
    );
    // 4) 不支持思考深度目录的模型：有 default 用 default，无则省略 effort
    assert_eq!(
        select_codex_naming_effort(&json!({"defaultReasoningEffort": "low"})).as_deref(),
        Some("low")
    );
    assert_eq!(select_codex_naming_effort(&json!({})), None);
    // 5) 过滤合成注入的 ultra（避免非思考 GPT 模型被误发 ultra），并支持 none 回退
    assert_eq!(
        select_codex_naming_effort(&json!({
            "supportedReasoningEfforts": [{"reasoningEffort": "ultra"}]
        })),
        None
    );
    assert_eq!(
        select_codex_naming_effort(&json!({
            "defaultReasoningEffort": "ultra",
            "supportedReasoningEfforts": [
                {"reasoningEffort": "none"},
                {"reasoningEffort": "ultra"}
            ]
        }))
        .as_deref(),
        Some("none")
    );
}

#[test]
fn conversation_naming_plan_a_signals_anti_hijack_and_weak_initial_defer() {
    // 1) 弱首条（纯数字、极短、纯配图泛指）应延迟到首轮 turn/completed，正常明确首条不延迟
    assert!(signals::is_weak_initial_prompt("1"));
    assert!(signals::is_weak_initial_prompt("修复这个问题"));
    assert!(signals::is_weak_initial_prompt("为什么说这个文件不存在"));
    assert!(!signals::is_weak_initial_prompt(
        "排查 AGY 实例误显示占用问题"
    ));

    // 2) 复现 9def8040 场景：T07 提交收口后，T09-T11 设计并落地新版内置浏览器触发一次，
    //    未收口阶段顺带报修 T12 偶发 502 不触发第二次改名，避免覆盖主需求
    let directory = tempfile::tempdir().unwrap();
    let service = ConversationNaming::new(directory.path()).unwrap();
    let record = Record {
        first_prompt: Some("检查安卓app自动逻辑".into()),
        generated_title: Some("调整 Android 自动主题起点".into()),
        active_task_anchor: Some("检查安卓app自动逻辑".into()),
        first_turn_settled: true,
        ..Default::default()
    };
    {
        let mut state = service.runtime.lock().unwrap();
        state.saved.records.insert("t9def".into(), record);
    }
    service.observe(&completed_turn_with_users(
        "t9def",
        "turn-5",
        &["但是当前我不是浅色白屏哦，我是黑色主题。只有顶部位置是白色的"],
    ));
    assert!(
        !service.runtime.lock().unwrap().saved.records["t9def"].pending_refresh,
        "强追问不应触发刷新"
    );
    // T07 提交收口
    service.observe(&completed_turn_with_users(
        "t9def",
        "turn-7",
        &["提交相关代码"],
    ));
    {
        let state = service.runtime.lock().unwrap();
        assert!(state.saved.records["t9def"].pending_boundary);
        assert!(!state.saved.records["t9def"].pending_refresh);
    }
    // T09 切入新版内置浏览器 -> 精准触发 closure_boundary
    service.observe(&completed_turn_with_users(
        "t9def",
        "turn-9",
        &["根据当时app内置的浏览器帮我生成html效果图并设计新版内置浏览器"],
    ));
    {
        let mut state = service.runtime.lock().unwrap();
        let rec = state.saved.records.get_mut("t9def").unwrap();
        assert!(rec.pending_refresh);
        assert_eq!(rec.pending_refresh_reason, "closure_boundary");
        // 模拟命名完成并切换为新版内置浏览器
        rec.pending_refresh = false;
        rec.pending_refresh_reason.clear();
        rec.generated_title = Some("设计并落地新版 Android 内置浏览器".into());
        rec.active_task_anchor = Some("设计新版 Android 内置浏览器".into());
    }
    // T12 未收口期间顺带报修 502（仅 1 条且无收口/无显式换题/无新工单）
    service.observe(&completed_turn_with_users(
        "t9def",
        "turn-12",
        &["手机浏览器访问偶尔进去会显示502，刷新后又正常，需要修复下"],
    ));
    assert!(
        !service.runtime.lock().unwrap().saved.records["t9def"].pending_refresh,
        "未收口期间单条顺带报修 502 不应触发覆盖新版内置浏览器主需求"
    );

    // 3) 紧凑上下文预算测试：最多 4 轮且不超过 6000 字符
    let eight_turns: Vec<Value> = (0..8)
        .map(|i| json!({"users": [format!("轮次-{i}")], "assistantSummary": "摘要"}))
        .collect();
    let (compact, _, _) = compact_refresh_turns(&eight_turns);
    assert_eq!(compact.len(), COMPACT_REFRESH_TURNS);
    assert_eq!(compact[0]["users"][0], "轮次-4");
    assert_eq!(compact[3]["users"][0], "轮次-7");

    // 4) checked_outcome 兼容带 decision 与旧自定义提示词（无 decision）
    let with_keep = checked_outcome(
        r#"{"decision":"keep","title":"旧标题","description":"摘要"}"#,
        36,
    )
    .unwrap();
    assert_eq!(with_keep.decision.as_deref(), Some("keep"));
    let legacy = checked_outcome(r#"{"title":"旧格式标题","description":"摘要"}"#, 36).unwrap();
    assert_eq!(legacy.decision, None);
    assert_eq!(legacy.title, "旧格式标题");
    assert!(
        checked_outcome(
            r#"{"decision":"invalid","title":"标题","description":"摘要"}"#,
            36
        )
        .is_err()
    );
}

#[test]
fn conversation_naming_r1_bugfixes_regression() {
    // Bug #9: extract_ticket_ids 严格边界与全大写前缀，过滤 CSS 类名/日期/小写技术词
    let real = signals::extract_ticket_ids("排查 AGY-003、OPT-011 与 CLAUDE-001 问题");
    assert!(real.contains("AGY-003"));
    assert!(real.contains("OPT-011"));
    assert!(real.contains("CLAUDE-001"));
    let noise = signals::extract_ticket_ids(
        "bg-gray-500 text-slate-700 --surface-200 elves-2026-12-07.log port-3000 err-502 aes-256 line-120 UTF-800 HTTP-502",
    );
    assert!(noise.is_empty(), "非工单技术词不应被提取为工单: {noise:?}");

    // Bug #7: 基于 DEFAULT_PROMPT 微调（含反引号 `decision`）仍启用 3 字段 Schema
    let tweaked_default = format!("{DEFAULT_PROMPT}\n- 标题优先使用简洁中文。");
    let schema = naming_schema_for_prompt(&tweaked_default);
    assert!(
        schema["properties"].get("decision").is_some(),
        "基于默认提示词微调后仍应保留 decision 字段 Schema"
    );
    let legacy_schema = naming_schema_for_prompt("Return JSON with title and description only.");
    assert!(legacy_schema["properties"].get("decision").is_none());

    // Bug #11: 失败的压缩项、非零退出码 git commit 与失败空首轮均不得误判
    assert!(!signals::item_is_runtime_closure(&json!({
        "type": "contextCompaction", "status": "failed"
    })));
    assert!(!signals::item_is_runtime_closure(&json!({
        "type": "contextCompaction", "status": "interrupted"
    })));
    assert!(signals::item_is_runtime_closure(&json!({
        "type": "contextCompaction", "status": "completed"
    })));
    assert!(!signals::item_is_runtime_closure(&json!({
        "type": "commandExecution", "status": "completed", "exitCode": 1, "command": "git commit -m test"
    })));
    assert!(signals::item_is_runtime_closure(&json!({
        "type": "commandExecution", "status": "completed", "exitCode": 0, "command": "git commit -m test"
    })));
    assert!(signals::turn_is_unsuccessful_empty(&json!({
        "id": "t-int", "status": "interrupted", "items": []
    })));

    let directory = tempfile::tempdir().unwrap();
    let service = ConversationNaming::new(directory.path()).unwrap();

    // Bug #2: 明确首条（含【功能】）在首次命名完成后，第 1 轮 on_turn_settled 绝不误触发二次 refresh
    {
        let mut state = service.runtime.lock().unwrap();
        let mut rec = Record::default();
        rec.receive("u1".into(), "【功能】设计新版内置浏览器并支持书签");
        rec.generated_title = Some("设计新版内置浏览器".into());
        rec.active_task_anchor = Some("【功能】设计新版内置浏览器并支持书签".into());
        state.saved.records.insert("t-first".into(), rec);
    }
    service.observe(&completed_turn_with_users(
        "t-first",
        "turn-1",
        &["【功能】设计新版内置浏览器并支持书签"],
    ));
    assert!(
        !service.runtime.lock().unwrap().saved.records["t-first"].pending_refresh,
        "首条消息不得在首轮结束时被当作新消息再次触发 refresh"
    );

    // Bug #1 + #11: Claude 共享模式通过强类型 on_turn_settled：空失败首轮保持延迟，正常完成唤醒且同 turnId 去重
    {
        let mut state = service.runtime.lock().unwrap();
        let mut rec = Record::default();
        rec.receive("c1".into(), "修复这个问题");
        assert!(rec.defer_initial_to_turn_end);
        state.saved.records.insert("claude-shared-1".into(), rec);
    }
    service.on_turn_settled(
        "claude-shared-1",
        SettledTurn::from_turn(
            &json!({"id": "ct-1", "status": "interrupted", "items": []}),
            None,
        ),
    );
    assert!(
        service.runtime.lock().unwrap().saved.records["claude-shared-1"].defer_initial_to_turn_end,
        "失败空首轮不应提前解除弱首条延迟"
    );
    service.on_turn_settled(
        "claude-shared-1",
        SettledTurn::from_turn(
            &json!({
                "id": "ct-2",
                "status": "completed",
                "items": [
                    {"type": "userMessage", "text": "修复这个问题"},
                    {"type": "agentMessage", "text": "已定位并修复登录白屏问题"}
                ]
            }),
            None,
        ),
    );
    {
        let mut state = service.runtime.lock().unwrap();
        let rec = state.saved.records.get_mut("claude-shared-1").unwrap();
        assert!(
            !rec.defer_initial_to_turn_end,
            "Claude 回合终态应唤醒弱首条首命名"
        );
        assert_eq!(rec.phase, "queued");
        rec.generated_title = Some("修复登录白屏问题".into());
        rec.active_task_anchor = Some("修复登录白屏问题".into());
        rec.phase = "idle".into();
    }
    // Bug #6: 本轮收口不自消费，精准留待下一轮实质需求触发 closure_boundary
    service.on_turn_settled(
        "claude-shared-1",
        SettledTurn::from_turn(
            &json!({
                "id": "ct-3",
                "status": "completed",
                "items": [
                    {"type": "userMessage", "text": "提交代码，注意不要包含 temp 目录下的临时截图"},
                    {"type": "commandExecution", "status": "completed", "exitCode": 0, "command": "git commit -m fix"},
                    {"type": "agentMessage", "text": "已完成本地提交"}
                ]
            }),
            None,
        ),
    );
    {
        let state = service.runtime.lock().unwrap();
        let rec = &state.saved.records["claude-shared-1"];
        assert!(
            !rec.pending_refresh,
            "超 24 字收口语句 + git commit 本轮绝不能自消费触发刷新"
        );
        assert!(rec.pending_boundary, "本轮收口应留待下一轮消费");
    }
    // Bug #5 + #6: 下一轮先发实质新需求，再发 steering "继续"，聚合评估仍命中 closure_boundary
    service.on_turn_settled(
        "claude-shared-1",
        SettledTurn::from_turn(
            &json!({
                "id": "ct-4",
                "status": "completed",
                "items": [
                    {"type": "userMessage", "text": "重构侧边栏拖拽排序并支持分组折叠"},
                    {"type": "steeringUserMessage", "status": "accepted", "text": "继续"},
                    {"type": "agentMessage", "text": "完成"}
                ]
            }),
            None,
        ),
    );
    {
        let state = service.runtime.lock().unwrap();
        let rec = &state.saved.records["claude-shared-1"];
        assert!(rec.pending_refresh);
        assert_eq!(rec.pending_refresh_reason, "closure_boundary");
        assert!(
            rec.pending_anchor_candidate
                .as_deref()
                .is_some_and(|a| a.contains("侧边栏拖拽排序")),
            "末尾 steering '继续' 不得覆盖前一条实质需求锚点"
        );
    }

    // Bug #4: 关闭 refresh_enabled 时 on_turn_settled 不应写入 pending_refresh 或 queued
    {
        let mut state = service.runtime.lock().unwrap();
        state.settings_flags = Some((true, false));
        let rec = Record {
            first_prompt: Some("初始需求".into()),
            generated_title: Some("初始标题".into()),
            active_task_anchor: Some("初始需求".into()),
            first_turn_settled: true,
            phase: "idle".into(),
            ..Default::default()
        };
        state.saved.records.insert("t-off".into(), rec);
    }
    service.observe(&completed_turn_with_users(
        "t-off",
        "turn-off-1",
        &["接下来处理 OPT-999 全新独立需求"],
    ));
    {
        let mut state = service.runtime.lock().unwrap();
        let rec = &state.saved.records["t-off"];
        assert!(!rec.pending_refresh);
        assert_eq!(rec.phase, "idle");
        state.settings_flags = Some((true, true));
    }

    // Bug #8 + #10: 升级前存量会话旧工单不误判；phase="failed" 新边界恢复 queued
    {
        let mut state = service.runtime.lock().unwrap();
        let legacy = Record {
            first_prompt: Some("排查 AGY-003 停止后编辑问题".into()),
            generated_title: Some("排查 AGY-003 停止后编辑".into()),
            active_task_anchor: None,
            first_turn_settled: true,
            phase: "failed".into(),
            retry_count: 3,
            ..Default::default()
        };
        state.saved.records.insert("t-legacy".into(), legacy);
    }
    service.observe(&completed_turn_with_users(
        "t-legacy",
        "turn-l2",
        &["但是 AGY-003 这里还有个边界情况"],
    ));
    assert!(
        !service.runtime.lock().unwrap().saved.records["t-legacy"].pending_refresh,
        "升级前存量会话标题中的旧工单 AGY-003 不应被误判为新工单"
    );
    service.observe(&completed_turn_with_users(
        "t-legacy",
        "turn-l3",
        &["接下来处理 OPT-505 新任务"],
    ));
    {
        let state = service.runtime.lock().unwrap();
        let rec = &state.saved.records["t-legacy"];
        assert!(rec.pending_refresh);
        assert_eq!(rec.phase, "queued", "新事件边界到来时应从 failed 恢复排队");
        assert_eq!(rec.retry_count, 0);
    }
}

#[test]
fn conversation_naming_r2_bugfixes_regression() {
    // R2 Bug #3: 进行中/未知状态与未完成压缩不得判为硬收口
    assert!(!signals::item_is_runtime_closure(&json!({
        "type": "commandExecution", "status": "inProgress", "exitCode": null, "command": "git commit -m wip"
    })));
    assert!(!signals::item_is_runtime_closure(&json!({
        "type": "commandExecution", "status": "completed", "background": true, "backgroundStatus": "running", "command": "git push"
    })));
    assert!(!signals::item_is_runtime_closure(&json!({
        "type": "contextCompaction", "status": "inProgress", "completed": false
    })));
    assert!(signals::item_is_runtime_closure(&json!({
        "type": "contextCompaction", "status": "completed", "completed": true
    })));

    // R2 Bug #7: 规则冲突（“先不要处理下一个”不得误判为换题；复合提交+新工单不被流程免疫误吞）
    assert!(
        !signals::has_explicit_shift_text("先不要处理下一个，先把当前这个修完"),
        "“先不要处理下一个”明确表示留在本任务，不应命中显式换题"
    );
    assert!(
        !signals::has_explicit_shift_text("这个问题不再处理了"),
        "单独放弃前题应归属硬收口边界而非立刻当成新主任务"
    );
    assert!(signals::has_hard_closure_text("这个问题不再处理了"));
    assert!(
        !signals::is_workflow_or_transition("先提交代码，接下来处理 OPT-011"),
        "含显式换题或新工单的复合句不应被流程免疫误吞"
    );
    assert!(
        !signals::is_workflow_or_transition("使用 subagent 排查 AGY-005 内存泄漏"),
        "携带新工单的 subagent 排查指令不应被免疫"
    );

    // R2 Bug #9: 放行路径/文件名/分支名中的全大写工单，同时仍拦截小写 CSS/日期/技术词
    let path_tickets = signals::extract_ticket_ids(
        "处理 docs/2026-12-07-AGY-003.md 并切分支 feat/OPT-011-refactor，忽略 bg-gray-500 与 SHA-256-512",
    );
    assert!(path_tickets.contains("AGY-003"));
    assert!(path_tickets.contains("OPT-011"));
    assert_eq!(path_tickets.len(), 2, "应只提取真实工单: {path_tickets:?}");

    // R2 Bug #8: Codex 同轮流式 item/completed 超过 8 条 steering 时优先移除免疫词并保留本轮首条换题需求
    let directory = tempfile::tempdir().unwrap();
    let service = ConversationNaming::new(directory.path()).unwrap();
    {
        let mut state = service.runtime.lock().unwrap();
        state.saved.records.insert(
            "codex-steer".into(),
            Record {
                first_prompt: Some("原需求".into()),
                generated_title: Some("原标题".into()),
                first_turn_settled: true,
                ..Default::default()
            },
        );
    }
    service.observe(&json!({"method": "turn/started", "params": {"threadId": "codex-steer", "turn": {"id": "ts-1"}}}));
    service.observe(&json!({"method": "item/completed", "params": {"threadId": "codex-steer", "turnId": "ts-1", "item": {"type": "userMessage", "text": "接下来重构消息引用与预览体系"}}}));
    for i in 1..=9 {
        service.observe(&json!({"method": "item/completed", "params": {"threadId": "codex-steer", "turnId": "ts-1", "item": {"type": "steeringUserMessage", "status": "accepted", "id": format!("st-{i}"), "text": "继续"}}}));
    }
    service.observe(&completed_turn("codex-steer", "ts-1"));
    {
        let state = service.runtime.lock().unwrap();
        let rec = &state.saved.records["codex-steer"];
        assert!(rec.pending_refresh);
        assert!(
            rec.pending_anchor_candidate
                .as_deref()
                .is_some_and(|a| a.contains("重构消息引用与预览体系")),
            "连续 9 条 steering 后本轮首条换题需求仍应被保留"
        );
    }

    // R2 Bug #2 + #5 + R4 Bug #1/#2: Claude 共享模式 diff_settled_and_compactions 正序全量 diff
    // (a) 已完成旧轮 ct-10 末尾追加手动 /compact 完成项 -> 独立产出 standalone_compactions
    let old_turns = vec![
        json!({"id": "ct-1", "status": "completed", "items": [{"type": "userMessage", "text": "旧需求"}]}),
        json!({"id": "ct-10", "status": "completed", "items": [{"type": "userMessage", "text": "原主需求"}]}),
    ];
    let with_compact = vec![
        old_turns[0].clone(),
        json!({"id": "ct-10", "status": "completed", "items": [
            {"type": "userMessage", "text": "原主需求"},
            {"id": "cmp-10", "type": "contextCompaction", "status": "completed", "completed": true}
        ]}),
    ];
    let (settled_cmp, compactions) = diff_settled_and_compactions(&old_turns, &with_compact);
    assert!(settled_cmp.is_empty());
    assert_eq!(compactions, vec!["cmp-10"]);

    {
        let mut state = service.runtime.lock().unwrap();
        state.saved.records.insert(
            "claude-r2".into(),
            Record {
                first_prompt: Some("原主需求".into()),
                generated_title: Some("原主标题".into()),
                active_task_anchor: Some("原主需求".into()),
                first_turn_settled: true,
                last_observed_turn_id: "ct-10".into(),
                ..Default::default()
            },
        );
    }
    for cmp in compactions {
        service.on_standalone_compaction("claude-r2", &cmp);
    }
    {
        let state = service.runtime.lock().unwrap();
        let rec = &state.saved.records["claude-r2"];
        assert!(
            rec.pending_boundary,
            "已完成轮次末尾的手动 /compact 完成应置位 pending_boundary"
        );
        assert_eq!(rec.last_observed_compaction_id, "cmp-10");
    }

    // (b) 单帧快回合完成（old 无 ct-11，new 直接 completed）-> 精准触发 closure_boundary
    let with_fast_turn = vec![
        with_compact[0].clone(),
        with_compact[1].clone(),
        json!({"id": "ct-11", "status": "completed", "items": [
            {"type": "userMessage", "text": "优化安卓端全屏视频播放器横屏切换体验"},
            {"type": "agentMessage", "text": "已完成横屏优化"}
        ]}),
    ];
    let (settled_fast, _) = diff_settled_and_compactions(&with_compact, &with_fast_turn);
    assert_eq!(settled_fast.len(), 1);
    for s in settled_fast {
        service.on_turn_settled("claude-r2", s);
    }
    {
        let state = service.runtime.lock().unwrap();
        let rec = &state.saved.records["claude-r2"];
        assert!(rec.pending_refresh, "单帧快回合完成应触发 closure_boundary");
        assert_eq!(rec.pending_refresh_reason, "closure_boundary");
        assert_eq!(rec.last_observed_turn_id, "ct-11");
    }

    // R2 Bug #4: remote/settingsChanged 必须立即失效无库缓存
    {
        let mut state = service.runtime.lock().unwrap();
        state.settings_flags = Some((false, false));
    }
    service
        .observe(&json!({"method": "remote/settingsChanged", "params": {"kind": "preferences"}}));
    assert_eq!(
        service.runtime.lock().unwrap().settings_flags,
        None,
        "收到偏好变更事件后必须立即刷新 settings_flags 缓存"
    );
}

#[tokio::test]
async fn conversation_naming_r3_and_architecture_regression() {
    let dir = tempfile::tempdir().unwrap();
    let service = ConversationNaming::new(dir.path()).unwrap();

    // 1) R3 Bug #2 + R4 Bug #4: Codex 区分空闲态独立手动 /compact 与第 1 轮活跃轮中自动压缩
    {
        let mut state = service.runtime.lock().unwrap();
        let mut rec = Record::default();
        rec.receive("first-u".into(), "将整个模块重构为异步管线并补齐测试");
        rec.generated_title = Some("重构模块为异步管线".into());
        rec.active_task_anchor = Some("将整个模块重构为异步管线并补齐测试".into());
        state
            .saved
            .records
            .insert("codex-turn1-compact".into(), rec);
    }
    // 第 1 轮已 turn/started，轮中自动压缩必须留在轮内缓冲，绝不提前置 pending_boundary 造成同轮 steering 自消费
    service.observe(&json!({
        "method": "turn/started",
        "params": {"threadId": "codex-turn1-compact", "turn": {"id": "t1"}}
    }));
    service.observe(&json!({
        "method": "item/completed",
        "params": {
            "threadId": "codex-turn1-compact",
            "turnId": "t1",
            "item": {"id": "cmp-mid-t1", "type": "contextCompaction", "status": "completed"}
        }
    }));
    assert!(
        !service.runtime.lock().unwrap().saved.records["codex-turn1-compact"].pending_boundary,
        "活跃第 1 轮中途自动压缩不得提前置位 pending_boundary"
    );
    service.observe(&json!({
        "method": "item/completed",
        "params": {
            "threadId": "codex-turn1-compact",
            "turnId": "t1",
            "item": {"type": "steeringUserMessage", "status": "accepted", "text": "请确保 Windows 路径分隔符兼容并且保留旧测试"}
        }
    }));
    service.observe(&completed_turn("codex-turn1-compact", "t1"));
    {
        let state = service.runtime.lock().unwrap();
        let rec = &state.saved.records["codex-turn1-compact"];
        assert!(
            !rec.pending_refresh,
            "第 1 轮轮中自动压缩绝不可被同轮 steering 当轮自消费"
        );
        assert!(
            rec.pending_boundary,
            "第 1 轮结束后应把轮中压缩转存为 pending_boundary 供第 2 轮使用"
        );
    }

    // 空闲态独立手动 /compact（无活跃 turn/started）立即持久化 pending_boundary 且跨重启保留
    {
        let mut state = service.runtime.lock().unwrap();
        state.saved.records.insert(
            "codex-compact".into(),
            Record {
                first_prompt: Some("原主需求".into()),
                generated_title: Some("原主标题".into()),
                active_task_anchor: Some("原主需求".into()),
                first_turn_settled: true,
                ..Default::default()
            },
        );
    }
    service.observe(&json!({
        "method": "item/completed",
        "params": {
            "threadId": "codex-compact",
            "turnId": "compact-turn",
            "item": {"id": "cmp-standalone", "type": "contextCompaction", "status": "completed"}
        }
    }));
    assert!(
        service.runtime.lock().unwrap().saved.records["codex-compact"].pending_boundary,
        "空闲态独立手动 /compact 应直接写入 pending_boundary"
    );
    let reopened = ConversationNaming::new(dir.path()).unwrap();
    assert!(
        reopened.runtime.lock().unwrap().saved.records["codex-compact"].pending_boundary,
        "独立手动 /compact 边界应跨重启保留"
    );
    reopened.observe(&completed_turn_with_users(
        "codex-compact",
        "turn-after-compact",
        &["实现设置页快捷键搜索与高亮定位"],
    ));
    {
        let state = reopened.runtime.lock().unwrap();
        let rec = &state.saved.records["codex-compact"];
        assert!(rec.pending_refresh);
        assert_eq!(rec.pending_refresh_reason, "closure_boundary");
    }

    // 2) R4 Bug #1 & #2: Claude 同帧 [T_n(completed, git commit), T_{n+1}(inProgress)] 不串轮；
    //    以及同帧双终态 [T_n(completed, git commit), T_{n+1}(completed, 新需求)] 按正序逐轮结算精准触发 closure_boundary
    {
        let mut state = reopened.runtime.lock().unwrap();
        state.saved.records.insert(
            "claude-multi".into(),
            Record {
                first_prompt: Some("原主需求".into()),
                generated_title: Some("原主标题".into()),
                active_task_anchor: Some("原主需求".into()),
                first_turn_settled: true,
                ..Default::default()
            },
        );
    }
    let before = vec![json!({"id": "ct-1", "status": "inProgress", "items": [
        {"type": "userMessage", "text": "提交相关代码"}
    ]})];
    let mid_frame = vec![
        json!({"id": "ct-1", "status": "completed", "items": [
            {"type": "userMessage", "text": "提交相关代码"},
            {"type": "commandExecution", "status": "completed", "exitCode": 0, "command": "git commit -m done"},
            {"type": "agentMessage", "text": "已完成本地提交"}
        ]}),
        json!({"id": "ct-2", "status": "inProgress", "items": [
            {"type": "userMessage", "text": "优化多标签页拖拽排序与记忆恢复"}
        ]}),
    ];
    let (s1, _) = diff_settled_and_compactions(&before, &mid_frame);
    assert_eq!(s1.len(), 1);
    assert_eq!(s1[0].turn_id.as_deref(), Some("ct-1"));
    for s in s1 {
        reopened.on_turn_settled("claude-multi", s);
    }
    {
        let state = reopened.runtime.lock().unwrap();
        let rec = &state.saved.records["claude-multi"];
        assert!(rec.pending_boundary, "ct-1 提交收口应落定 pending_boundary");
        assert!(
            !rec.pending_refresh,
            "ct-1 结算绝不能提前消费进行中的 ct-2 输入"
        );
    }

    // 另一会话测试同帧双终态 [T_n(completed), T_{n+1}(completed)] 按时间正序逐轮结算
    {
        let mut state = reopened.runtime.lock().unwrap();
        state.saved.records.insert(
            "claude-double".into(),
            Record {
                first_prompt: Some("原主需求".into()),
                generated_title: Some("原主标题".into()),
                active_task_anchor: Some("原主需求".into()),
                first_turn_settled: true,
                ..Default::default()
            },
        );
    }
    let double_final = vec![
        mid_frame[0].clone(),
        json!({"id": "ct-2", "status": "completed", "items": [
            {"type": "userMessage", "text": "重构侧边栏拖拽排序并支持分组折叠"},
            {"type": "agentMessage", "text": "已完成重构"}
        ]}),
    ];
    let (s2, _) = diff_settled_and_compactions(&before, &double_final);
    assert_eq!(s2.len(), 2);
    assert_eq!(s2[0].turn_id.as_deref(), Some("ct-1"));
    assert_eq!(s2[1].turn_id.as_deref(), Some("ct-2"));
    for s in s2 {
        reopened.on_turn_settled("claude-double", s);
    }
    {
        let state = reopened.runtime.lock().unwrap();
        let rec = &state.saved.records["claude-double"];
        assert!(
            rec.pending_refresh,
            "同帧双终态应先结算 ct-1 落边界再由 ct-2 触发 closure_boundary"
        );
        assert_eq!(rec.pending_refresh_reason, "closure_boundary");
        assert!(!rec.pending_boundary, "ct-1 收口不得错留到 ct-2 之后");
        assert_eq!(rec.last_observed_turn_id, "ct-2");
    }

    // 3) 极速快回合弱首条：on_turn_settled 先于 receive() 到达时通过 first_turn_settled 避免卡死
    {
        let mut state = reopened.runtime.lock().unwrap();
        state
            .saved
            .records
            .insert("fast-weak".into(), Record::default());
    }
    reopened.on_turn_settled(
        "fast-weak",
        SettledTurn::from_turn(
            &json!({"id": "fw-1", "status": "completed", "items": [{"type": "agentMessage", "text": "已修复问题"}]}),
            None,
        ),
    );
    {
        let mut state = reopened.runtime.lock().unwrap();
        let rec = state.saved.records.get_mut("fast-weak").unwrap();
        assert!(rec.first_turn_settled);
        rec.receive("fw-u1".into(), "修复这个问题");
        assert!(
            !rec.defer_initial_to_turn_end,
            "首轮已结算后晚到的弱首条不应再推迟，应立即就绪触发带摘要的首命名"
        );
    }

    // 3b) 真实带引用首条（first_prompt 含 quote_refs 附加的 "\n[引用：...]" 后缀）及纯引用首条，
    //     在空失败重试 + 同轮 steering 场景下第 1 轮成功结束时仍仅跳过首条组装正文，绝不误触发二次 refresh。
    {
        let mut state = reopened.runtime.lock().unwrap();
        let mut rec = Record::default();
        rec.receive("q1".into(), "排查日志解析报错\n[引用：AI]");
        rec.receive("q1-steer".into(), "继续");
        rec.generated_title = Some("排查日志解析报错".into());
        rec.active_task_anchor = Some("排查日志解析报错".into());
        state.saved.records.insert("quoted-first".into(), rec);

        let mut pure_quote = Record::default();
        pure_quote.receive("pq1".into(), "a.log 片段摘录");
        pure_quote.generated_title = Some("排查 a.log 片段报错".into());
        pure_quote.active_task_anchor = Some("a.log 片段摘录".into());
        state
            .saved
            .records
            .insert("pure-quoted-first".into(), pure_quote);
    }
    // 先经历一次首轮空失败，再重试成功并带同轮 steering
    reopened.on_turn_settled(
        "quoted-first",
        SettledTurn::from_turn(
            &json!({"id": "qf-fail", "status": "failed", "items": []}),
            None,
        ),
    );
    reopened.on_turn_settled(
        "quoted-first",
        SettledTurn::from_turn(
            &json!({
                "id": "qf-1",
                "status": "completed",
                "items": [
                    {"type": "userMessage", "text": "> [AI]\n> 请针对 OPT-777 排查\n\n排查日志解析报错\n[附件: C:\\tmp\\a.log]"},
                    {"type": "steeringUserMessage", "status": "accepted", "text": "继续"},
                    {"type": "agentMessage", "text": "已定位"}
                ]
            }),
            None,
        ),
    );
    assert!(
        !reopened.runtime.lock().unwrap().saved.records["quoted-first"].pending_refresh,
        "带引用/附件首条在空失败重试+同轮 steering 后，第 1 轮结束仍不应误触发二次 refresh"
    );
    reopened.on_turn_settled(
        "pure-quoted-first",
        SettledTurn::from_turn(
            &json!({"id": "pq-fail", "status": "failed", "items": []}),
            None,
        ),
    );
    reopened.on_turn_settled(
        "pure-quoted-first",
        SettledTurn::from_turn(
            &json!({
                "id": "pq-1",
                "status": "completed",
                "items": [
                    {"type": "userMessage", "text": "> [文件 a.log]\n> 请针对 OPT-888 排查堆栈异常"},
                    {"type": "agentMessage", "text": "已定位"}
                ]
            }),
            None,
        ),
    );
    assert!(
        !reopened.runtime.lock().unwrap().saved.records["pure-quoted-first"].pending_refresh,
        "纯引用首条在空失败重试后第 1 轮结束仍不应误触发二次 refresh"
    );
    {
        let mut state = reopened.runtime.lock().unwrap();
        let old_ended = super::super::now_ms().saturating_sub(signals::IDLE_RESUME_MS + 60_000);
        state.saved.records.insert(
            "idle-retry".into(),
            Record {
                first_prompt: Some("原主需求".into()),
                generated_title: Some("原主标题".into()),
                active_task_anchor: Some("原主需求".into()),
                first_turn_settled: true,
                turn_ended_at: old_ended,
                ..Default::default()
            },
        );
    }
    let prev_ended = reopened.runtime.lock().unwrap().saved.records["idle-retry"].turn_ended_at;
    reopened.on_turn_settled(
        "idle-retry",
        SettledTurn::from_turn(
            &json!({"id": "ir-fail", "status": "failed", "items": []}),
            None,
        ),
    );
    assert_eq!(
        reopened.runtime.lock().unwrap().saved.records["idle-retry"].turn_ended_at,
        prev_ended,
        "空失败回合不得覆写 turn_ended_at"
    );
    reopened.on_turn_settled(
        "idle-retry",
        SettledTurn::from_turn(
            &json!({
                "id": "ir-ok",
                "status": "completed",
                "items": [
                    {"type": "userMessage", "text": "优化工作区快捷键冲突检测与设置提示文案"},
                    {"type": "agentMessage", "text": "已完成"}
                ]
            }),
            None,
        ),
    );
    {
        let state = reopened.runtime.lock().unwrap();
        let rec = &state.saved.records["idle-retry"];
        assert!(
            rec.pending_refresh,
            "空失败重试后应仍能命中 60 分钟 idle_resume"
        );
        assert_eq!(rec.pending_refresh_reason, "idle_resume");
    }

    // 4) R3 Bug #3b: SharedSettings 已有记录时 remote/settingsChanged 同步刷新 settings_flags
    crate::storage::test_write(
        dir.path(),
        crate::storage::Domain::SharedSettings,
        &serde_json::to_vec(&json!({
            "revision": 1,
            "values": {"conversationNaming": Settings { enabled: false, refresh_enabled: false, ..Default::default() }}
        }))
        .unwrap(),
    )
    .unwrap();
    reopened
        .observe(&json!({"method": "remote/settingsChanged", "params": {"kind": "preferences"}}));
    assert_eq!(
        reopened.runtime.lock().unwrap().settings_flags,
        Some((false, false)),
        "已有 SharedSettings 时偏好变更必须同步刷出精确开关值"
    );

    // 5) R3 Bug #1 + R4 Bug #3: 关开关与存量升级残留（enabled=true, refreshEnabled=true, pendingRefresh=false, phase=retry）
    //    经 run() 均必须收敛回 idle 且清零 retry_at，彻底消除 5 秒空转
    let (directory, auth, id, generation) = naming_fixture(false, false).await;
    let naming = &auth.controller.engines.conversation_naming();
    wait_idle(naming).await;
    // 模拟升级存量记录：enabled/refresh_enabled 均为 true，但 pending_refresh=false 且 phase="retry"
    {
        let mut state = naming.runtime.lock().unwrap();
        let rec = state.saved.records.get_mut(&id).unwrap();
        rec.pending_refresh = false;
        rec.phase = "retry".into();
        rec.retry_count = 2;
        rec.retry_at = Some(0);
        naming.persist(&state).unwrap();
    }
    naming.observe(&json!({"method": "remote/settingsChanged", "params": {"kind": "preferences"}}));
    wait_idle(naming).await;
    {
        let state = naming.runtime.lock().unwrap();
        let rec = &state.saved.records[&id];
        assert_eq!(
            rec.phase, "idle",
            "任何 !due 下的残留 retry 都必须收敛回 idle 防止 5 秒空转"
        );
        assert_eq!(rec.retry_count, 0);
        assert!(rec.retry_at.is_none());
    }

    // 再验证刷新失败进入 retry 后关闭 refreshEnabled 同样立即收敛回 idle
    *naming.test_generation.lock().unwrap() = Some(TestGeneration {
        text: "invalid-json".into(),
        ..generation.clone()
    });
    accepted_for_test(&auth, &id, "r3-fail", "接下来处理 OPT-888 重试收敛回归").await;
    auth.controller
        .publish_event(completed_turn(&id, "turn-r3-fail"));
    wait_idle(naming).await;
    assert_eq!(
        naming.runtime.lock().unwrap().saved.records[&id].phase,
        "retry"
    );

    let off_refresh = Settings {
        enabled: true,
        model: "fixture-model".into(),
        refresh_enabled: false,
        ..Default::default()
    };
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::SharedSettings,
        &serde_json::to_vec(&json!({"revision": 2, "values": {"conversationNaming": off_refresh}}))
            .unwrap(),
    )
    .unwrap();
    naming.observe(&json!({"method": "remote/settingsChanged", "params": {"kind": "preferences"}}));
    wait_idle(naming).await;
    {
        let state = naming.runtime.lock().unwrap();
        let rec = &state.saved.records[&id];
        assert_eq!(
            rec.phase, "idle",
            "关闭自动更新命名后 retry 必须收敛回 idle 防止 5 秒空转"
        );
        assert_eq!(rec.retry_count, 0);
        assert!(rec.retry_at.is_none());
        assert!(!rec.pending_refresh);
        assert!(!rec.pending_boundary);
        assert_eq!(state.settings_flags, Some((true, false)));
    }
    release_engine(&auth).await;
}
