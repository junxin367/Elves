use super::*;

#[test]
fn attachment_read_locations_do_not_become_file_changes_and_keep_native_tool_name() {
    let started = project_tool_call(
        "read",
        None,
        &json!({
            "kind":"read","name":"read_file","title":"File /tmp/sample.md","status":"in_progress",
            "rawInput":{"Path":"/tmp/sample.md","StartLine":1,"EndLine":1},
            "locations":[{"path":"/tmp/sample.md"}]
        }),
        10,
    );
    assert_eq!(started["type"], "dynamicToolCall");
    assert_eq!(started["tool"], "read_file");
    assert_eq!(started["arguments"]["Path"], "/tmp/sample.md");
    assert!(started["changes"].is_null());
    let completed = project_tool_call(
        "read",
        Some(&started),
        &json!({"status":"completed","rawOutput":"first line","locations":[{"path":"/tmp/sample.md"}]}),
        20,
    );
    assert_eq!(completed["type"], "dynamicToolCall");
    assert_eq!(completed["tool"], "read_file");
    assert_eq!(completed["result"]["text"], "first line");
    assert_eq!(completed["completedAtMs"], 20);
    for kind in ["read", "search"] {
        let preview = project_tool_call(
            "preview",
            None,
            &json!({"kind":kind,
            "locations":[{"path":"/tmp/sample.md"}],
            "content":[{"type":"diff","path":"/tmp/sample.md","oldText":"a","newText":"b"}]}),
            1,
        );
        assert_eq!(preview["type"], "dynamicToolCall");
    }
}

#[test]
fn attachment_edits_keep_location_fallback_and_actual_diff() {
    let update = project_tool_call(
        "edit",
        None,
        &json!({"kind":"edit",
        "locations":[{"path":"/tmp/sample.md"}]}),
        1,
    );
    assert_eq!(update["type"], "fileChange");
    assert_eq!(update["changes"][0]["path"], "/tmp/sample.md");
    let diff = project_tool_call(
        "edit",
        None,
        &json!({"kind":"other",
        "content":[{"type":"diff","path":"/tmp/sample.md","oldText":"a","newText":"b"}]}),
        1,
    );
    assert_eq!(diff["type"], "fileChange");
    assert_eq!(
        diff["changes"][0]["diff"].as_str().unwrap(),
        "@@ -1,1 +1,1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file"
    );
}

#[test]
fn agy_file_change_emits_standard_hunks_past_line_60_and_raw_content_for_adds() {
    let mut old_lines: Vec<String> = (1..=80).map(|i| format!("line-{i}")).collect();
    let mut new_lines = old_lines.clone();
    new_lines[67] = "line-68-updated".into();
    new_lines.insert(68, "line-68-added".into());
    old_lines.push(String::new());
    new_lines.push(String::new());
    let old_text = old_lines.join("\n");
    let new_text = new_lines.join("\n");

    let edit = project_tool_call(
        "agy-edit-1",
        None,
        &json!({
            "kind": "edit",
            "name": "edit_file",
            "status": "completed",
            "content": [{
                "type": "diff",
                "path": "/E:/code/repo/src/activity.js",
                "oldText": old_text,
                "newText": new_text,
            }],
        }),
        100,
    );
    assert_eq!(edit["type"], "fileChange");
    assert_eq!(edit["changes"][0]["path"], r"E:\code\repo\src\activity.js");
    assert_eq!(edit["changes"][0]["kind"], "update");
    let diff = edit["changes"][0]["diff"].as_str().unwrap();
    assert!(
        diff.starts_with("@@ -65,7 +65,8 @@\n"),
        "应输出带精确行号的 unified hunk: {diff}"
    );
    assert!(diff.contains("-line-68\n+line-68-updated\n+line-68-added\n"));
    assert!(!diff.contains("line-1\n"), "不得输出与修改无关的前 60 行");

    // 新建文件（oldText 为空且非 update 工具）保留原始正文，不夹带 --- / +++ 伪头。
    let add = project_tool_call(
        "agy-add-1",
        None,
        &json!({
            "kind": "edit",
            "name": "write_file",
            "status": "completed",
            "rawInput": {"Path": "E:\\code\\repo\\src\\fresh.rs", "Content": "fn a() {}\nfn b() {}\n"},
            "content": [{
                "type": "diff",
                "path": "/E:/code/repo/src/fresh.rs",
                "oldText": "",
                "newText": "fn a() {}\nfn b() {}\n",
            }],
        }),
        200,
    );
    assert_eq!(add["changes"][0]["path"], r"E:\code\repo\src\fresh.rs");
    assert_eq!(add["changes"][0]["kind"], "add");
    assert_eq!(add["changes"][0]["diff"], "fn a() {}\nfn b() {}\n");
}

#[test]
fn agy_ask_question_preserves_confirmed_answers_and_dedups_strictly_by_titles() {
    let mut turn = json!({
        "id": "turn-ask",
        "status": "inProgress",
        "items": [
            {
                "id": "agy-question-reply-req1",
                "type": "dynamicToolCall",
                "source": "antigravity",
                "tool": "ask_question",
                "status": "completed",
                "questionAnswers": [{"question": "选择方案？", "answer": "方案 A"}]
            },
            {
                "id": "agy-question-reply-req2",
                "type": "dynamicToolCall",
                "source": "antigravity",
                "tool": "ask_question",
                "status": "completed",
                "questionAnswers": [{"question": "确认发布？", "answer": "立即发布"}]
            }
        ]
    });

    // 1) 第二题以无 rawOutput 的 completed 到达：仅按题干精准匹配 req2，继承答复并原位替换，不误删同样为 1 题的 req1。
    apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-2",
            "name": "ask_question",
            "title": "ask_question",
            "status": "completed",
            "rawInput": { "questions": [{"question": "确认发布？", "options": ["立即发布", "暂缓"]}] }
        }),
        200,
    );
    let items = turn["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(
        items[0]["id"], "agy-question-reply-req1",
        "不同题干的更早问答气泡绝不可被误删"
    );
    assert_eq!(items[1]["id"], "agy-tool-tc-2");
    assert_eq!(
        items[1]["questionAnswers"],
        json!([{"question": "确认发布？", "answer": "立即发布"}])
    );

    // 2) 已确认气泡收到乱序 in_progress 或工具名变更更新时，不得丢失 questionAnswers 或回退为 inProgress。
    apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-2",
            "name": "interaction_confirm",
            "status": "in_progress"
        }),
        250,
    );
    assert_eq!(turn["items"][1]["status"], "completed");
    assert_eq!(turn["items"][1]["tool"], "ask_question");
    assert_eq!(
        turn["items"][1]["questionAnswers"],
        json!([{"question": "确认发布？", "answer": "立即发布"}])
    );

    // 3) 第一题以 rawOutput 对象格式后到（乱序完成）：跨过 tc-2 精准原位替换 req1。
    apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-1",
            "name": "ask_question",
            "status": "completed",
            "rawInput": { "questions": [{"question": "选择方案？", "options": ["方案 A", "方案 B"]}] },
            "rawOutput": { "output": "A1: 1" }
        }),
        300,
    );
    let items_after = turn["items"].as_array().unwrap();
    assert_eq!(items_after.len(), 2);
    assert_eq!(
        items_after[0]["id"], "agy-tool-tc-1",
        "应保持原时间线位置原位替换兜底项"
    );
    assert_eq!(
        items_after[0]["questionAnswers"],
        json!([{"question": "选择方案？", "answer": "方案 A"}])
    );
    assert_eq!(items_after[1]["id"], "agy-tool-tc-2");
}

#[test]
fn agy_large_file_edit_falls_back_to_raw_input_and_preserves_diff_across_location_updates() {
    // 大文件编辑时 ACP 仅提供 rawInput 与 locations（省略 content[].diff），应从 Target/Replacement 还原标准 diff。
    let started = project_tool_call(
        "agy-big-1",
        None,
        &json!({
            "kind": "edit",
            "name": "edit_file",
            "status": "in_progress",
            "rawInput": {
                "Path": "E:\\code\\repo\\scripts\\big.test.mjs",
                "Target": "const a = 1;\nconst b = 2;\n",
                "Replacement": "const a = 1;\nconst b = 20;\nconst c = 30;\n",
            },
            "locations": [{"path": "/E:/code/repo/scripts/big.test.mjs"}],
        }),
        100,
    );
    assert_eq!(
        started["changes"][0]["path"],
        r"E:\code\repo\scripts\big.test.mjs"
    );
    assert_eq!(
        started["changes"][0]["diff"],
        "@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 20;\n+const c = 30;"
    );

    // 后续完成更新仅带 locations 且无 content，不得把已有 diff 覆盖成空串。
    let completed = project_tool_call(
        "agy-big-1",
        Some(&started),
        &json!({
            "status": "completed",
            "locations": [{"path": "/E:/code/repo/scripts/big.test.mjs"}],
        }),
        200,
    );
    assert_eq!(completed["status"], "completed");
    assert_eq!(
        completed["changes"][0]["diff"],
        started["changes"][0]["diff"]
    );

    // 若收到来自 ACP content[].diff 的整文件精确 diff，应升级覆盖先前的 rawInput 局部 diff，
    // 且此后即使再收到无 content 的完成包也必须继续保留整文件精确 diff。
    let upgraded = project_tool_call(
        "agy-big-1",
        Some(&started),
        &json!({
            "status": "in_progress",
            "content": [{
                "type": "diff",
                "path": "/E:/code/repo/scripts/big.test.mjs",
                "oldText": "h1\nh2\nh3\nh4\nconst a = 1;\nconst b = 2;\n",
                "newText": "h1\nh2\nh3\nh4\nconst a = 1;\nconst b = 20;\nconst c = 30;\n",
            }],
        }),
        150,
    );
    assert!(
        upgraded["changes"][0]["diff"]
            .as_str()
            .unwrap()
            .starts_with("@@ -3,4 +3,5 @@\n")
    );
    let final_update = project_tool_call(
        "agy-big-1",
        Some(&upgraded),
        &json!({
            "status": "completed",
            "locations": [{"path": "/E:/code/repo/scripts/big.test.mjs"}],
        }),
        250,
    );
    assert_eq!(
        final_update["changes"][0]["diff"],
        upgraded["changes"][0]["diff"]
    );
}

#[test]
fn normalize_acp_file_path_strips_windows_uri_slash_and_preserves_posix_paths() {
    assert_eq!(
        normalize_acp_file_path("/E:/code/repo/a.rs"),
        r"E:\code\repo\a.rs"
    );
    assert_eq!(
        normalize_acp_file_path("/e%3A/code/repo/a.rs"),
        r"E:\code\repo\a.rs"
    );
    assert_eq!(
        normalize_acp_file_path("file:///c:/Users/a/b.md"),
        r"C:\Users\a\b.md"
    );
    assert_eq!(
        normalize_acp_file_path("e:/code/repo/a.rs"),
        r"E:\code\repo\a.rs"
    );
    assert_eq!(
        normalize_acp_file_path("/home/alice/repo/a.rs"),
        "/home/alice/repo/a.rs"
    );
    assert_eq!(
        normalize_acp_file_path("/tmp/100%25.txt"),
        "/tmp/100%25.txt"
    );
}

#[test]
fn agy_acp_resolves_native_tool_names_web_search_mcp_and_content_items() {
    // 1. read_file（ACP 无 name 字段且 title 为 "File /E:/..."）应还原 tool="read_file" 并写入 contentItems。
    let read_item = project_tool_call(
        "agy-tool-read",
        None,
        &json!({
            "kind": "read",
            "title": "File /E:/code/repo/src/lib.rs",
            "status": "completed",
            "rawInput": { "Path": "E:\\code\\repo\\src\\lib.rs", "StartLine": 1, "EndLine": 10 },
            "rawOutput": "1: fn main() {}",
        }),
        100,
    );
    assert_eq!(read_item["type"], "dynamicToolCall");
    assert_eq!(read_item["tool"], "read_file");
    assert_eq!(read_item["arguments"]["Path"], r"E:\code\repo\src\lib.rs");
    assert_eq!(read_item["contentItems"][0]["type"], "text");
    assert_eq!(read_item["contentItems"][0]["text"], "1: fn main() {}");

    // 2. "Run manage_task" 应剥离 "Run " 前缀命中前端 antigravityToolPresentation。
    let manage_item = project_tool_call(
        "agy-tool-manage",
        None,
        &json!({
            "kind": "other",
            "title": "Run manage_task",
            "status": "completed",
            "rawInput": { "Action": "status", "TaskId": "t-1" },
            "content": [
                { "type": "resource", "resource": { "text": "task output" } },
                { "type": "resource_link", "uri": "file:///tmp/log.txt", "name": "log.txt" }
            ],
        }),
        110,
    );
    assert_eq!(manage_item["tool"], "manage_task");
    assert_eq!(manage_item["contentItems"].as_array().unwrap().len(), 2);
    assert_eq!(manage_item["contentItems"][0]["text"], "task output");
    assert_eq!(manage_item["contentItems"][1]["type"], "resource_link");

    // 3. 网页搜索（kind="search" + query）应投影为 webSearch 并补齐 action.query 与 contentItems。
    let web_item = project_tool_call(
        "agy-tool-web",
        None,
        &json!({
            "kind": "search",
            "title": "\"rust myers diff\" on Web",
            "status": "completed",
            "rawInput": { "query": "rust myers diff" },
            "content": [{ "type": "content", "content": { "type": "text", "text": "Search summary" } }],
        }),
        120,
    );
    assert_eq!(web_item["type"], "webSearch");
    assert_eq!(web_item["source"], "antigravity");
    assert_eq!(web_item["query"], "rust myers diff");
    assert_eq!(web_item["action"]["query"], "rust myers diff");
    assert_eq!(web_item["contentItems"][0]["text"], "Search summary");

    // 4. MCP 工具（"Run mcp__figma__get_design"）应投影为 mcpToolCall 并填充 result.content。
    let mcp_item = project_tool_call(
        "agy-tool-mcp",
        None,
        &json!({
            "kind": "other",
            "title": "Run mcp__figma__get_design",
            "status": "completed",
            "rawInput": { "fileKey": "abc" },
            "rawOutput": "design-ok",
        }),
        130,
    );
    assert_eq!(mcp_item["type"], "mcpToolCall");
    assert_eq!(mcp_item["source"], "antigravity");
    assert_eq!(mcp_item["server"], "figma");
    assert_eq!(mcp_item["tool"], "get_design");
    assert_eq!(mcp_item["result"]["content"][0]["text"], "design-ok");
    assert_eq!(mcp_item["result"]["isError"], false);

    // 5. agy acp 以 kind="execute" + title="MCP Tool <name>" 下发的 call_mcp_tool 须投影为 mcpToolCall，
    //    解包包裹型 rawOutput.output 为纯文本，并在后续精简增量更新中保持 mcpToolCall 不回退。
    let agy_mcp_start = project_tool_call(
        "agy-tool-call-mcp",
        None,
        &json!({
            "kind": "execute",
            "title": "MCP Tool get_browser_state",
            "status": "in_progress",
            "rawInput": {},
        }),
        140,
    );
    assert_eq!(agy_mcp_start["type"], "mcpToolCall");
    assert_eq!(agy_mcp_start["source"], "antigravity");
    assert_eq!(agy_mcp_start["server"], "mcp");
    assert_eq!(agy_mcp_start["tool"], "get_browser_state");
    assert_eq!(
        agy_mcp_start["arguments"]["title"],
        "MCP Tool get_browser_state"
    );

    let agy_mcp_done = project_tool_call(
        "agy-tool-call-mcp",
        Some(&agy_mcp_start),
        &json!({
            "status": "completed",
            "rawOutput": { "output": "refused (browser_route_unavailable)\nNext: use accessibility tree", "exitCode": 1 },
        }),
        150,
    );
    assert_eq!(agy_mcp_done["type"], "mcpToolCall");
    assert_eq!(
        agy_mcp_done["result"]["content"][0]["text"],
        "refused (browser_route_unavailable)\nNext: use accessibility tree"
    );
    assert_eq!(agy_mcp_done["result"]["isError"], false);

    // 6. 含 ServerName/ToolName 的 execute MCP 调用提取真实服务器名与工具名，且业务 JSON rawOutput 保留原样。
    let agy_mcp_named = project_tool_call(
        "agy-tool-call-mcp-named",
        None,
        &json!({
            "kind": "execute",
            "title": "MCP Tool list_windows",
            "status": "failed",
            "rawInput": { "ServerName": "cua-driver", "ToolName": "list_windows" },
            "rawOutput": { "output": "err", "code": "E_FAIL" },
        }),
        160,
    );
    assert_eq!(agy_mcp_named["type"], "mcpToolCall");
    assert_eq!(agy_mcp_named["server"], "cua-driver");
    assert_eq!(agy_mcp_named["tool"], "list_windows");
    assert_eq!(agy_mcp_named["result"]["isError"], true);
    let named_text = agy_mcp_named["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or("");
    assert!(
        named_text.contains("\"code\": \"E_FAIL\""),
        "含业务字段的 rawOutput 对象不得被 output 包裹解包丢弃：{named_text}"
    );

    // 7. 含显式 CommandLine 的 execute 调用绝不得被误判为 mcpToolCall。
    let real_cmd = project_tool_call(
        "agy-tool-real-cmd",
        None,
        &json!({
            "kind": "execute",
            "title": "MCP Tool echo",
            "status": "completed",
            "rawInput": { "CommandLine": "echo MCP Tool test" },
            "rawOutput": "MCP Tool test",
        }),
        170,
    );
    assert_eq!(real_cmd["type"], "commandExecution");
    assert_eq!(real_cmd["command"], "echo MCP Tool test");
}

#[test]
fn agy_acp_failed_edit_preserves_error_and_update_steps_syncs_turn_plan() {
    // 1. 失败的 edit_file 改为通用工具卡片保留原生报错原文，不混入 fileChange。
    let started = project_tool_call(
        "agy-edit-fail",
        None,
        &json!({
            "kind": "edit",
            "title": "File /E:/code/repo/a.txt",
            "status": "in_progress",
            "rawInput": { "Path": "E:\\code\\repo\\a.txt", "Target": "old", "Replacement": "new" },
        }),
        100,
    );
    assert_eq!(started["type"], "fileChange");
    let failed = project_tool_call(
        "agy-edit-fail",
        Some(&started),
        &json!({
            "status": "failed",
            "rawOutput": "target content not found in the file",
        }),
        120,
    );
    assert_eq!(failed["type"], "dynamicToolCall");
    assert_eq!(failed["tool"], "edit_file");
    assert_eq!(failed["status"], "failed");
    assert_eq!(failed["success"], false);
    assert_eq!(failed["arguments"]["Path"], r"E:\code\repo\a.txt");
    assert_eq!(
        failed["contentItems"][0]["text"],
        "target content not found in the file"
    );

    // 2. "Run update_steps" 同步写入 turn["plan"] 与 effect.plan_changed（支持 done/skipped 映射）。
    let mut turn = json!({ "id": "t-plan", "status": "inProgress", "items": [] });
    let effect = apply_session_update(
        &mut turn,
        &json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "steps_1",
            "kind": "other",
            "title": "Run update_steps",
            "status": "completed",
            "rawInput": {
                "steps": [
                    { "title": "审计投影", "status": "done" },
                    { "title": "修复问题", "status": "in_progress" },
                    { "title": "跳过旧项", "status": "skipped" }
                ]
            }
        }),
        200,
    );
    assert_eq!(effect.changed_items[0]["tool"], "update_steps");
    let plan = effect
        .plan_changed
        .expect("update_steps 应触发 plan_changed");
    assert_eq!(plan.len(), 3);
    assert_eq!(
        plan[0],
        json!({ "step": "审计投影", "status": "completed" })
    );
    assert_eq!(
        plan[1],
        json!({ "step": "修复问题", "status": "inProgress" })
    );
    assert_eq!(
        plan[2],
        json!({ "step": "跳过旧项", "status": "cancelled" })
    );
    assert_eq!(turn["plan"], json!(plan));
}

#[test]
fn agy_acp_command_fallbacks_empty_field_guard_replay_turns_and_edit_approval() {
    // 1. commandExecution 兜底纯字符串 rawOutput 及空字符串 kind/title 防覆盖。
    let cmd_start = project_tool_call(
        "agy-cmd-1",
        None,
        &json!({
            "kind": "execute",
            "title": "cargo test",
            "status": "in_progress",
            "rawInput": { "CommandLine": "cargo test" },
        }),
        10,
    );
    let cmd_done = project_tool_call(
        "agy-cmd-1",
        Some(&cmd_start),
        &json!({
            "kind": "",
            "title": "",
            "status": "failed",
            "rawOutput": "command timed out",
        }),
        20,
    );
    assert_eq!(cmd_done["type"], "commandExecution");
    assert_eq!(cmd_done["command"], "cargo test");
    assert_eq!(cmd_done["aggregatedOutput"], "command timed out");

    // 2. collect_replay_turns：连续离散 user_message 分轮，分片 user_message_chunk 合并。
    let turns = collect_replay_turns(
        &[
            json!({ "sessionUpdate": "user_message", "content": { "type": "text", "text": "第一轮被取消" } }),
            json!({ "sessionUpdate": "user_message", "content": { "type": "text", "text": "第二轮" } }),
            json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "补充" } }),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "收到" } }),
        ],
        500,
    );
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[0]["items"][0]["content"][0]["text"], "第一轮被取消");
    assert_eq!(turns[1]["items"][0]["content"][0]["text"], "第二轮补充");
    assert_eq!(turns[1]["items"][1]["text"], "收到");

    // 3. map_permission_request：kind="edit" 映射为 item/fileChange/requestApproval 且归一化路径。
    let mapped_edit = map_permission_request(
        "antigravity-s1",
        "req-edit",
        &json!({
            "toolCall": {
                "toolCallId": "call-edit-1",
                "kind": "edit",
                "title": "File /E:/code/repo/src/app.rs",
                "locations": [{ "path": "/E:/code/repo/src/app.rs" }]
            },
            "options": [
                { "optionId": "allow_1", "kind": "allow_once", "name": "允许" },
                { "optionId": "deny_1", "kind": "reject_once", "name": "拒绝" }
            ]
        }),
    );
    assert!(!mapped_edit.is_user_input);
    assert_eq!(
        mapped_edit.elves_request["method"],
        "item/fileChange/requestApproval"
    );
    assert_eq!(
        mapped_edit.elves_request["params"]["path"],
        r"E:\code\repo\src\app.rs"
    );
}
