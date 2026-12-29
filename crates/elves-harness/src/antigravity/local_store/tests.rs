use super::*;

fn background_rows(commands: &[&str]) -> Vec<Value> {
    let mut calls = vec![json!({"name":"read_file","args":{"Path":"sample.txt"}})];
    calls.extend(commands.iter().map(
        |command| json!({"name":"run_command","args":{"CommandLine":command,"IsDaemon":true}}),
    ));
    let mut rows = vec![
        json!({"type":"USER_INPUT","step_index":0,"content":"测试"}),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":1,"tool_calls":calls}),
        json!({"type":"GENERIC","source":"MODEL","status":"DONE","step_index":2,"content":"普通文件内容"}),
    ];
    for (i, command) in commands.iter().enumerate() {
        let step = i + 3;
        rows.push(json!({"type":"GENERIC","source":"MODEL","status":"RUNNING","step_index":step,
            "created_at":"2026-11-30T01:00:00Z",
            "content":format!("Created At: 2026-11-30T01:00:00Z\nTool is running as a background task with task id: local/task-{step}\nTask Description: {command}\nTask logs are available at: file:///native/task-{step}.log")}));
    }
    rows
}

fn background_end(
    step: usize,
    task: usize,
    priority: &str,
    disposition: &str,
    result: &str,
) -> Value {
    json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE","step_index":step,
        "content":format!("The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T01:00:05Z sender=local/task-{task} priority=MESSAGE_PRIORITY_{priority} content=Task id \"local/task-{task}\" {disposition}\n{result}\n\nCommand output:\n  原始输出\n第二行  \n</SYSTEM_MESSAGE>")})
}

fn bg_exit(step: usize, task: usize, code: i32) -> Value {
    background_end(
        step,
        task,
        "HIGH",
        "finished with result:",
        &format!("Command exited with code {code}."),
    )
}

fn bg_canceled(step: usize, task: usize) -> Value {
    background_end(
        step,
        task,
        "LOW",
        "was canceled with result:",
        "Tool execution was canceled",
    )
}

fn parse_rows(rows: &[Value], session_id: &str) -> LocalTranscript {
    parse_transcript_jsonl(
        &rows
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
        session_id,
    )
}

fn parse_background_rows(rows: &[Value]) -> LocalTranscript {
    parse_rows(rows, "local")
}

fn assert_two_bg_tasks_completed_and_cancelled(parsed: &LocalTranscript) {
    assert_eq!(parsed.background_tasks.len(), 2);
    assert_eq!(parsed.background_tasks[0]["backgroundStatus"], "completed");
    assert_eq!(
        parsed.background_tasks[1]["backgroundDisposition"],
        "cancelled"
    );
}

fn planner_tool_step(
    step_index: usize,
    created_at: &str,
    tool_calls: Vec<Value>,
    content: Option<&str>,
) -> Value {
    let mut row = json!({
        "type": "PLANNER_RESPONSE",
        "step_index": step_index,
        "created_at": created_at,
        "tool_calls": tool_calls,
    });
    if let Some(text) = content {
        row["content"] = json!(text);
    }
    row
}

#[test]
fn background_task_timer_yields_and_only_its_own_native_message_settles_it() {
    let mut rows = vec![
        json!({"type":"USER_INPUT","step_index":0,"content":"测试"}),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":1,
            "tool_calls":[{"name":"schedule","args":{"DurationSeconds":1800,"Prompt":"检查结果","TimerCondition":"any"}}]}),
        json!({"type":"GENERIC","source":"MODEL","status":"RUNNING","step_index":2,"created_at":"2026-12-01T08:33:41Z",
            "content":"Tool is running as a background task with task id: local/task-2\nTask Description: Timer: 30m, Prompt: 检查结果\nTask logs are available at: file:///native/task-2.log"}),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":3,"content":"等待"}),
    ];
    let open = parse_background_rows(&rows);
    assert!(
        open.background_tasks.is_empty(),
        "schedule 定时器与 live_tasks 同口径，不混入 UI 历史后台任务列表"
    );
    assert_eq!(open.turns[0]["items"][1]["backgroundKind"], "timer");
    assert_eq!(
        open.turns[0]["items"][1]["backgroundTaskId"],
        "local/task-2"
    );
    assert_eq!(open.turns[0]["items"][1]["backgroundStatus"], "unknown");
    // 2026-12-01T08:33:45Z（created_at 后 4s），位于 30m + 60s 宽限窗口内。
    let within_deadline = 1_796_114_025_000;
    assert!(super::super::task_notices::has_pending_wait(
        &open.turns[0],
        "local",
        within_deadline
    ));
    let signal = |sender: &str, body: &str| {
        json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE","step_index":4,
        "content":format!("The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-01T09:03:41Z sender={sender} priority=MESSAGE_PRIORITY_HIGH content={body}\n</SYSTEM_MESSAGE>")})
    };
    let reply = json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":5,"content":"继续工作"});
    for wrong in [
        signal("other/task-2", "检查结果"),
        signal("local/task-2", "不相关"),
    ] {
        let mut sample = rows.clone();
        sample.extend([wrong, reply.clone()]);
        assert_eq!(
            parse_background_rows(&sample).turns[0]["items"][1]["backgroundStatus"],
            "unknown"
        );
    }
    rows.push(signal("local/task-2", "检查结果"));
    let ended = parse_background_rows(&rows);
    assert_eq!(ended.turns[0]["items"][1]["backgroundStatus"], "completed");
    assert!(!super::super::task_notices::has_pending_wait(
        &ended.turns[0],
        "local",
        within_deadline
    ));
    assert!(
        !ended.turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["type"] == "backgroundTaskContinuation")
    );
    rows.push(reply);
    let parsed = parse_background_rows(&rows);
    let notice = parsed.turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["type"] == "backgroundTaskContinuation")
        .unwrap();
    assert_eq!(
        (&notice["kind"], &notice["status"]),
        (&json!("timer"), &json!("triggered"))
    );
    assert!(parsed.background_tasks.is_empty());
    let records = crate::background_tasks::historical(&parsed.turns, None);
    assert_eq!(records["local/task-2"]["kind"], "timer");
}

#[test]
fn background_tasks_include_mixed_parallel_commands_and_low_priority_cancellation() {
    let mut rows = background_rows(&["first\nsecond", "another"]);
    rows.push(bg_canceled(5, 4));
    rows.push(bg_exit(6, 3, 0));
    let parsed = parse_background_rows(&rows);
    assert_two_bg_tasks_completed_and_cancelled(&parsed);
    assert_eq!(parsed.background_tasks[0]["command"], "first\nsecond");
    assert_eq!(
        parsed.background_tasks[0]["aggregatedOutput"],
        "  原始输出\n第二行  "
    );
    assert_eq!(
        parsed.turns[0]["items"][2]["backgroundTaskId"],
        "local/task-3"
    );
    assert_eq!(
        parsed.turns[0]["items"][3]["backgroundTaskId"],
        "local/task-4"
    );
    assert!(
        parsed.turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["type"] != "backgroundTaskContinuation")
    );
}

#[test]
fn background_task_native_progress_and_child_replies_require_a_yield_and_real_output() {
    let model = |step, text: &str| {
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE",
        "model":"m","step_index":step,"content":text})
    };
    let note = |step, sender: &str, body: &str| {
        json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE",
        "step_index":step,"content":format!("The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-01T08:42:02Z sender={sender} priority=MESSAGE_PRIORITY_HIGH content={body}\n</SYSTEM_MESSAGE>")})
    };
    let mut rows = background_rows(&["audit"]);
    rows.extend([
        model(4, "等回执"),
        note(
            5,
            "local/task-3",
            "Background command is still running after 900s: audit",
        ),
        model(6, "处理进度"),
    ]);
    let parsed = parse_background_rows(&rows);
    let items = parsed.turns[0]["items"].as_array().unwrap();
    assert!(
        items
            .iter()
            .any(|i| i["kind"] == "progress" && i["status"] == "notified")
    );
    assert_eq!(
        parsed.background_tasks[0]["backgroundStatus"], "unknown",
        "进度不是命令完成"
    );
    rows[5] = note(
        5,
        "local/task-3",
        "Background command is still running after 900s: other",
    );
    assert!(
        !parse_background_rows(&rows).turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["kind"] == "progress")
    );
    rows.truncate(1);
    rows.extend([
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":1,
            "tool_calls":[{"name":"invoke_subagent","args":{"Role":"worker","Prompt":"核查"}}]}),
        json!({"type":"GENERIC","source":"MODEL","status":"DONE","step_index":2,
            "content":"Created the following subagent:\n{\"conversationId\":\"worker\"}"}),
        model(3,"等回信"), note(4,"worker","完成核查"), model(5,"处理回信"),
    ]);
    let parsed = parse_background_rows(&rows);
    assert!(
        parsed.turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["kind"] == "agentReply" && i["status"] == "received")
    );
    rows[4] = note(4, "other", "完成核查");
    assert!(
        !parse_background_rows(&rows).turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["kind"] == "agentReply")
    );
}

#[test]
fn background_task_managed_wait_from_native_turn_does_not_need_card_output() {
    let mut rows = background_rows(&["same", "same"]);
    rows[0]["created_at"] = json!("2026-11-30T01:00:00Z");
    let mut saved = vec![json!({"id":"agy-turn-managed","items":[
        {"id":"user","type":"userMessage","content":[{"type":"text","text":"测试"}]},
        {"id":"cmd-a","type":"commandExecution","command":"same"},
        {"id":"cmd-b","type":"commandExecution","command":"same"}]})];
    let parsed = parse_background_rows(&rows);
    saved[0]["turnStartedAtMs"] = parsed.turns[0]["turnStartedAtMs"].clone();
    super::super::task_notices::merge_managed(&mut saved, &parsed.turns);
    assert!(super::super::task_notices::has_pending_wait(
        &saved[0], "local", 0
    ));
    assert!(
        saved[0]["items"][1]["backgroundTaskId"].is_null(),
        "并行同文不猜卡片，但宿主仍需保护"
    );
    super::super::task_notices::merge_managed(&mut saved, &parse_background_rows(&rows[..1]).turns);
    assert!(
        super::super::task_notices::has_pending_wait(&saved[0], "local", 0),
        "缺少启动的快照不能释放连接"
    );
    rows.push(bg_exit(5, 3, 0));
    rows.push(bg_canceled(6, 4));
    super::super::task_notices::merge_managed(&mut saved, &parse_background_rows(&rows).turns);
    assert!(!super::super::task_notices::has_pending_wait(
        &saved[0], "local", 0
    ));
    super::super::task_notices::merge_managed(&mut saved, &parsed.turns);
    assert!(
        !super::super::task_notices::has_pending_wait(&saved[0], "local", 0),
        "迟到启动不能复活已结算的等待"
    );
}

#[test]
fn background_task_from_earlier_turn_explains_only_the_later_native_reply_once() {
    let mut rows = background_rows(&["audit"]);
    rows[0]["created_at"] = json!("2026-11-30T00:59:59Z");
    rows.extend([
        json!({"type":"USER_INPUT","step_index":4,"created_at":"2026-11-30T01:00:03Z","content":"第二轮输入"}),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":5,"content":"稍等"}),
        background_end(6,3,"HIGH","finished with result:","Command exited with code 0."),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":7,"content":"收到结果"}),
    ]);
    let parsed = parse_background_rows(&rows);
    let mut saved = parsed.turns.clone();
    for (index, turn) in saved.iter_mut().enumerate() {
        turn["id"] = json!(format!("agy-turn-{index}"));
        turn["items"]
            .as_array_mut()
            .unwrap()
            .retain(|i| i["type"] != "backgroundTaskContinuation");
    }
    for _ in 0..2 {
        super::super::task_notices::merge_managed(&mut saved, &parsed.turns);
    }
    let notices = |t: &Value| {
        t["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|i| i["type"] == "backgroundTaskContinuation")
            .count()
    };
    assert_eq!((notices(&saved[0]), notices(&saved[1])), (0, 1));
}

#[test]
fn background_tasks_keep_duplicate_commands_separate_without_guessing_chat_owners() {
    let mut rows = background_rows(&["same", "same"]);
    rows.push(bg_exit(5, 3, 0));
    rows.push(bg_exit(6, 4, 7));
    rows.push(rows[5].clone());
    let parsed = parse_background_rows(&rows);
    assert_eq!(parsed.background_tasks.len(), 2);
    assert_eq!(parsed.background_tasks[0]["exitCode"], 0);
    assert_eq!(parsed.background_tasks[1]["exitCode"], 7);
    assert!(
        parsed.turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["backgroundTaskId"].is_null())
    );
    let view =
        crate::background_tasks::historical(&[json!({"items":parsed.background_tasks})], None);
    assert_eq!(view.len(), 2);
    assert!(
        view.values()
            .all(|row| row["canStop"] == false && row.get("output").is_none())
    );
}

#[test]
fn background_tasks_accept_verified_receipts_between_parallel_results() {
    let mut rows = background_rows(&["first", "second"]);
    let mut second = rows.pop().unwrap();
    rows.push(bg_exit(4, 3, 0));
    second["step_index"] = json!(5);
    second["content"] = json!(
        second["content"]
            .as_str()
            .unwrap()
            .replace("task-4", "task-5")
    );
    rows.push(second);
    rows.push(bg_canceled(6, 5));
    let parsed = parse_background_rows(&rows);
    assert_two_bg_tasks_completed_and_cancelled(&parsed);
}

#[test]
fn background_tasks_require_native_launch_scope_and_exact_command_description() {
    let original = background_rows(&["work"]);
    for (field, value) in [
        ("source", json!("USER")),
        ("status", json!("DONE")),
        ("step_index", json!(99)),
        (
            "content",
            json!(
                original[3]["content"]
                    .as_str()
                    .unwrap()
                    .replace("local/task-", "other/task-")
            ),
        ),
        (
            "content",
            json!(
                original[3]["content"]
                    .as_str()
                    .unwrap()
                    .replace("Task Description: work", "Task Description: workload")
            ),
        ),
        (
            "content",
            json!("stdout\nTool is running as a background task with task id: local/task-3"),
        ),
    ] {
        let mut rows = original.clone();
        rows[3][field] = value;
        rows.push(bg_exit(4, 3, 0));
        assert!(
            parse_background_rows(&rows).background_tasks.is_empty(),
            "{field}"
        );
    }
    let mut rows = original;
    rows.push(bg_exit(4, 3, 0));
    let text = format!(
        "{}\n{{broken",
        rows.iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
    );
    let parsed = parse_transcript_jsonl(&text, "local");
    assert_eq!(
        parsed.background_tasks[0]["backgroundStatus"], "completed",
        "截断尾行不能清除已经核实的结果"
    );
}

#[test]
fn background_task_receipts_only_explain_a_verified_native_continuation() {
    const LAUNCH: &str = "Tool is running as a background task with task id: local/task-2";
    let receipt = |tail: &str, first: &str| {
        format!(
            "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T02:56:50Z sender=local/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id \"local/task-2\" {tail}\n{first}\n\nCommand output:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>"
        )
    };
    let rows = vec![
        json!({"type":"USER_INPUT","step_index":0,"content":"跑测试"}),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":1,
            "tool_calls":[{"name":"run_command","args":{"CommandLine":"test","IsDaemon":true}}]}),
        json!({"type":"GENERIC","source":"MODEL","status":"RUNNING","step_index":2,"content":LAUNCH}),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":3,"content":"已转入后台"}),
        json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE","step_index":4,
            "content":receipt("finished with result:", "Command exited with code 0.")}),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":5,"content":"原生回复"}),
    ];
    let parse = |rows: &[Value]| parse_background_rows(rows).turns;
    let count = |turns: &[Value]| {
        turns
            .iter()
            .flat_map(|turn| turn["items"].as_array().unwrap())
            .filter(|item| item["type"] == "backgroundTaskContinuation")
            .count()
    };
    assert_eq!(count(&parse(&rows[..5])), 0, "只有回执，没有续跑");
    let projected = parse(&rows);
    let items = projected[0]["items"].as_array().unwrap();
    assert_eq!(
        items[1]["isDaemon"], true,
        "本地转录 IsDaemon:true 命令必须写入 isDaemon:true"
    );
    assert_eq!(items[1]["backgroundStatus"], "completed");
    assert_eq!(items[1]["aggregatedOutput"], "Command exited with code 0.");
    assert_eq!(items[3]["type"], "backgroundTaskContinuation");
    assert_eq!(items[4]["text"], "原生回复");
    // 运行中（尚无 backgroundSummary）的托管守护命令亦须经 merge_managed 即时补齐 isDaemon: true
    let mut running_managed = vec![json!({"id":"agy-turn-running-daemon","items":[
        {"type":"commandExecution","id":"agy-tool-run","command":"test","status":"inProgress","aggregatedOutput":LAUNCH}]})];
    let running_projected = parse(&rows[..4]);
    assert_eq!(running_projected[0]["items"][1]["isDaemon"], true);
    assert!(super::super::task_notices::merge_managed(
        &mut running_managed,
        &running_projected
    ));
    assert_eq!(
        running_managed[0]["items"][0]["isDaemon"], true,
        "运行中托管守护命令在终态回执到达前也必须补齐 isDaemon:true"
    );
    let mut managed = vec![
        json!({"id":"agy-turn-test","error":{"message":"原错误"},"items":[
        {"type":"commandExecution","id":"agy-tool-one","command":"test","aggregatedOutput":LAUNCH},
        {"type":"agentMessage","id":"agy-msg-one","text":"原生回复"}]}),
    ];
    assert!(super::super::task_notices::has_pending_wait(
        &managed[0],
        "local",
        0
    ));
    assert!(!super::super::task_notices::has_pending_wait(
        &managed[0],
        "different",
        0
    ));
    for _ in 0..2 {
        super::super::task_notices::merge_managed(&mut managed, &projected);
    }
    assert_eq!(count(&managed), 1);
    assert_eq!(managed[0]["items"][0]["isDaemon"], true);
    assert_eq!(managed[0]["items"][1]["id"], items[3]["id"]);
    assert_eq!(managed[0]["items"][2]["id"], "agy-msg-one");
    assert_eq!(
        managed[0]["items"][0]["aggregatedOutput"],
        "Command exited with code 0."
    );
    assert_eq!(managed[0]["error"]["message"], "原错误");
    assert!(!super::super::task_notices::has_pending_wait(
        &managed[0],
        "local",
        0
    ));
    for (tail, line, expected) in [
        (
            "finished with result:",
            "Command exited with code 1.",
            "failed",
        ),
        (
            "was canceled with result:",
            "Tool execution was canceled",
            "stopped",
        ),
        ("finished with result:", "arbitrary tool output", "unknown"),
    ] {
        let mut sample = rows.clone();
        sample[4]["content"] = json!(receipt(tail, line));
        let result = parse(&sample);
        assert_eq!(count(&result), 0);
        assert_eq!(result[0]["items"][1]["backgroundStatus"], expected);
        let records = crate::background_tasks::historical(&result, Some("local/task-2"));
        let row = records.get("local/task-2").expect("已核实的所属命令");
        assert_eq!(
            row["status"],
            if expected == "stopped" {
                "cancelled"
            } else {
                expected
            }
        );
        assert_eq!(row["canStop"], false);
        let view =
            crate::background_tasks::result("local", records.into_values().collect(), None, None);
        assert_eq!(
            view["records"].as_array().unwrap().len(),
            usize::from(expected != "unknown")
        );
        assert_eq!(
            result[0]["items"].as_array().unwrap().last().unwrap()["text"],
            "原生回复"
        );
    }
    for (row, key, value) in [
        (4, "source", json!("USER")),
        (5, "step_index", json!(7)),
        (3, "tool_calls", json!([{"name":"read_file"}])),
        (2, "content", json!("lookalike")),
        (
            4,
            "content",
            json!(
                receipt("finished with result:", "Command exited with code 0.")
                    .replace("sender=local", "sender=other")
            ),
        ),
    ] {
        let mut sample = rows.clone();
        sample[row][key] = value;
        assert_eq!(count(&parse(&sample)), 0, "{key}");
    }
}

#[test]
fn background_task_receipts_accept_native_duration_hook_banner_and_reject_invalid_duration() {
    let cases = [
        (
            "Duration: 2m17s\nCommand exited with code 0.",
            "completed",
            Some(0),
        ),
        (
            "A pre-tool hook changed the arguments of this tool call before it ran. Changed: NotificationTimeoutSeconds.\n\nDuration: 13s\nCommand exited with code 0.",
            "completed",
            Some(0),
        ),
        (
            "A pre-tool hook changed the arguments of this tool call before it ran. Changed: NotificationTimeoutSeconds.\n\nThe tool's output was truncated due to being too long. You can find the full output in a file at file:///home/elves-test/steps/435/output.txt.\n\nHere is a preview with the middle of the output truncated:\nDuration: 7s\nCommand exited with code 0.",
            "completed",
            Some(0),
        ),
        (
            "The tool's output was truncated due to being too long. You can find the full output in a file at file:///C:/tmp/steps/3/output.txt.\n\nHere is a preview with the middle of the output truncated:\nDuration: 1h2m3.5s\nCommand exited with code 1.",
            "failed",
            Some(1),
        ),
        (
            "Duration: 450ms\nCommand exited with code 0.",
            "completed",
            Some(0),
        ),
        (
            "Duration: 850µs\nCommand exited with code 0.",
            "completed",
            Some(0),
        ),
        (
            "Duration: 0s\nCommand exited with code 2.",
            "failed",
            Some(2),
        ),
        (
            "Duration: invalid\nCommand exited with code 0.",
            "unknown",
            None,
        ),
        ("Duration: 1m\nCommand exited with code 0.", "unknown", None),
        ("Duration: \nCommand exited with code 0.", "unknown", None),
    ];
    for (result, expected_status, expected_code) in cases {
        let mut rows = background_rows(&["npm run check"]);
        rows.push(background_end(
            4,
            3,
            "HIGH",
            "finished with result:",
            result,
        ));
        let parsed = parse_background_rows(&rows);
        assert_eq!(
            parsed.background_tasks[0]["backgroundStatus"], expected_status,
            "{result}"
        );
        assert_eq!(
            parsed.background_tasks[0]["exitCode"],
            json!(expected_code),
            "{result}"
        );
        let turns = [json!({"items": parsed.background_tasks})];
        let records = crate::background_tasks::historical(&turns, None);
        let view =
            crate::background_tasks::result("local", records.into_values().collect(), None, None);
        assert_eq!(
            view["records"].as_array().unwrap().len(),
            usize::from(expected_status != "unknown"),
            "{result}"
        );
    }
}

#[test]
fn non_daemon_slow_foreground_command_is_always_excluded_from_records_and_card_bg_labels_but_settles_waits()
 {
    // 1. 非守护普通慢命令跨过 WaitMsBeforeAsync 产生 task-2，无论模型调 manage_task 还是中途发无工具进度提示（4fa9fa00 实机场景）：
    //    一律不得混入后台任务记录列表或污染聊天卡片 backgroundStatus/backgroundTaskId，但必须保留未结算期间的 _agyNativeWaits 保活与终态输出/退出码回填。
    let mut rows = vec![
        json!({"type":"USER_INPUT","step_index":0,"content":"跑单测"}),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":1,
            "tool_calls":[{"name":"run_command","args":{"CommandLine":"cargo test","WaitMsBeforeAsync":5000}}]}),
        json!({"type":"GENERIC","source":"MODEL","status":"RUNNING","step_index":2,
            "created_at":"2026-12-22T10:00:05Z",
            "content":"Created At: 2026-12-22T10:00:05Z\nTool is running as a background task with task id: local/task-2\nTask Description: cargo test\nTask logs are available at: file:///native/task-2.log"}),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":3,
            "content":"检查状态",
            "tool_calls":[{"name":"manage_task","args":{"Action":"status","TaskId":"local/task-2"}}]}),
        json!({"type":"GENERIC","source":"MODEL","status":"DONE","step_index":4,"content":"RUNNING"}),
    ];
    let in_flight = parse_background_rows(&rows);
    assert!(
        in_flight.background_tasks.is_empty(),
        "普通非守护慢命令不得进入后台任务列表"
    );
    assert!(in_flight.turns[0]["items"][1]["backgroundTaskId"].is_null());
    assert!(in_flight.turns[0]["items"][1]["backgroundStatus"].is_null());
    assert!(
        super::super::task_notices::has_pending_wait(&in_flight.turns[0], "local", 0),
        "未结算前仍须维持 _agyNativeWaits 宿主连接保活"
    );

    rows.push(background_end(
        5,
        2,
        "HIGH",
        "finished with result:",
        "A pre-tool hook changed the arguments of this tool call before it ran. Changed: NotificationTimeoutSeconds.\n\nDuration: 13s\nCommand exited with code 0.",
    ));
    rows.push(json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"m","step_index":6,"content":"单测通过"}));
    let finished = parse_background_rows(&rows);
    assert!(
        finished.background_tasks.is_empty(),
        "普通非守护命令结束后也不得污染历史后台任务记录"
    );
    assert!(
        !super::super::task_notices::has_pending_wait(&finished.turns[0], "local", 0),
        "带 PreToolUse 横幅的终态回执必须正常结算并解除宿主等待保护"
    );
    let cmd_card = &finished.turns[0]["items"][1];
    assert!(cmd_card["isDaemon"].is_null());
    assert!(cmd_card["backgroundTaskId"].is_null());
    assert!(cmd_card["backgroundStatus"].is_null());
    assert_eq!(cmd_card["status"], "completed");
    assert_eq!(cmd_card["exitCode"], 0);
    assert_eq!(cmd_card["aggregatedOutput"], "  原始输出\n第二行  ");

    // 2. 实机 4fa9fa00 复现：模型在非守护命令等待期间输出无 tool_calls 的“正在等待…”进度提示（含紧凑转录截断），同样不得误晋升为后台任务。
    let mid_turn_progress_rows = vec![
        rows[0].clone(),
        rows[1].clone(),
        rows[2].clone(),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"gemini-helium","step_index":3,
            "truncated_fields":["content"],"content":"正在等待后台 Rust 定向单元测试完成后汇总最终结果..."}),
        background_end(
            4,
            2,
            "HIGH",
            "finished with result:",
            "A pre-tool hook changed the arguments of this tool call before it ran. Changed: NotificationTimeoutSeconds.\n\nThe tool's output was truncated due to being too long. You can find the full output in a file at file:///home/elves-test/steps/435/output.txt.\n\nHere is a preview with the middle of the output truncated:\nDuration: 44s\nCommand exited with code 0.",
        ),
        json!({"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","model":"gemini-helium","step_index":5,"content":"验证全部通过。"}),
    ];
    let mid_turn = parse_background_rows(&mid_turn_progress_rows);
    assert!(
        mid_turn.background_tasks.is_empty(),
        "中途无工具进度播报绝不能把 IsDaemon:false 前台命令误晋升为后台任务"
    );
    assert!(
        !super::super::task_notices::has_pending_wait(&mid_turn.turns[0], "local", 0),
        "钩子横幅 + 超长截断预览头叠加回执必须可靠结算 _agyNativeWaits"
    );
    assert!(mid_turn.turns[0]["items"][1]["backgroundStatus"].is_null());
    assert_eq!(mid_turn.turns[0]["items"][1]["status"], "completed");
    assert_eq!(mid_turn.turns[0]["items"][1]["exitCode"], 0);
}

#[test]
fn history_error_records_preserve_native_fields_and_record_time() {
    let raw = " \tQuota  exceeded\r\n重置：2:40pm (America/Los_Angeles)  \n";
    let detail = "  <native-detail>\r\n保留原文\t";
    let entries = [
        json!({"type":"USER_INPUT","step_index":0,"content":"question"}),
        json!({"type":"ERROR_MESSAGE","step_index":1,"source":"SYSTEM","status":"DONE",
            "created_at":"1970-01-01T00:00:02Z","error":raw,"content":detail}),
        json!({"type":"ERROR_MESSAGE","step_index":1,"source":"SYSTEM","status":"DONE",
            "created_at":"1970-01-01T00:00:02Z","error":raw,"content":detail}),
        json!({"type":"ERROR_MESSAGE","step_index":2,"content":detail,"created_at":"unknown"}),
    ];
    let parsed = parse_rows(&entries, "test");
    let turn = &parsed.turns[0];
    assert!(turn.get("error").is_none(), "历史单条错误不是整轮终态");
    let items = turn["items"].as_array().unwrap();
    assert_eq!(
        items.len(),
        3,
        "重复步骤按原生身份去重，不能生成重复错误记录"
    );
    assert_eq!(items[1]["type"], "error");
    assert_eq!(items[1]["source"], "antigravity");
    assert_eq!(items[1]["nativeMessage"], raw);
    assert_eq!(items[1]["nativeDetails"], json!([detail]));
    assert_eq!(items[1]["recordedAtMs"], 2000);
    assert_eq!(items[2]["nativeMessage"], detail, "content 原文也不能裁剪");
    assert!(
        items[2].get("recordedAtMs").is_none(),
        "未知时间不能借用轮次结束时间"
    );
}

proptest::proptest! {
    #![proptest_config(proptest::test_runner::Config {
        cases: 64,
        rng_seed: proptest::test_runner::RngSeed::Fixed(184),
        failure_persistence: None,
        ..Default::default()
    })]
    #[test]
    fn history_error_replay_preserves_step_order_and_last_message(
        events in proptest::collection::vec((1u8..9, 0u8..4), 1..25),
    ) {
        use proptest::prop_assert_eq;
        // 同一步可跨多条记录更新，不同步也可能同文；按首次出现的顺序展示各自最后一条原文。
        let mut rows: Vec<_> = events.iter().map(|(step, text)| json!({
            "type": "ERROR_MESSAGE", "step_index": step, "error": text.to_string()
        })).collect();
        let parsed = parse_rows(&rows, "test");
        prop_assert_eq!(parsed.turns.len(), 1);
        let turn = &parsed.turns[0];
        prop_assert_eq!(&turn["status"], "completed");
        prop_assert_eq!(turn.get("error"), None);
        let items = turn["items"].as_array().unwrap();
        let mut seen = std::collections::HashSet::new();
        let steps = events.iter().map(|&(step, _)| step).filter(|step| seen.insert(*step));
        for (index, step) in steps.enumerate() {
            let (_, last) = events.iter().rev().find(|&&(s, _)| s == step).unwrap();
            prop_assert_eq!(&items[index]["id"], &format!("agy-local-error-{step}"));
            prop_assert_eq!(&items[index]["nativeMessage"], &last.to_string());
        }
        prop_assert_eq!(items.len(), seen.len());
        rows.extend_from_within(..);
        let replayed = parse_rows(&rows, "test");
        prop_assert_eq!(replayed.turns, parsed.turns);
    }
}

#[test]
fn history_error_does_not_override_a_later_success_or_invent_a_user_message() {
    let raw = "  temporary upstream failure\r\n";
    let entries = [
        json!({"type":"ERROR_MESSAGE","step_index":3,"source":"SYSTEM","status":"DONE","error":raw}),
        json!({"type":"PLANNER_RESPONSE","step_index":4,"status":"DONE","content":"recovered reply"}),
    ];
    let parsed = parse_rows(&entries, "test");
    let turn = &parsed.turns[0];
    assert_eq!(turn["status"], "completed");
    assert!(turn.get("error").is_none());
    assert_eq!(turn["items"][0]["nativeMessage"], raw);
    assert_eq!(turn["items"][1]["text"], "recovered reply");
    assert!(
        turn["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["type"] != "userMessage")
    );
    let trailing = parse_transcript_jsonl(&json!({
        "type":"ERROR_MESSAGE","step_index":5,"status":"DONE","error":{"message":raw,"details":"detail"}
    }).to_string(), "test");
    assert!(
        trailing.turns[0].get("error").is_none(),
        "文件末尾有错误记录也不能猜测整轮已失败"
    );
    assert_eq!(trailing.turns[0]["items"][0]["nativeMessage"], raw);
    assert_eq!(
        trailing.turns[0]["items"][0]["nativeDetails"],
        json!(["detail"])
    );
}

#[test]
fn agy_metrics_full_history_deduplicates_and_repairs_usage_without_changing_owner() {
    let rows = [
        json!({"type":"USER_INPUT","step_index":0,"content":"a"}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"input_tokens":100,"output_tokens":10}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"input_tokens":100,"cache_read_tokens":20,"output_tokens":10}),
        json!({"type":"USER_INPUT","step_index":2,"content":"b"}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"input_tokens":200,"cache_read_tokens":20,"output_tokens":10}),
        json!({"type":"PLANNER_RESPONSE","step_index":3,"input_tokens":10,"cache_read_tokens":0,"output_tokens":1}),
    ];
    let parsed = parse_transcript_jsonl(&rows.map(|r| r.to_string()).join("\n"), "test");
    assert_eq!(parsed.turns[0]["_acpUsage"]["totalTokens"], 230);
    assert_eq!(parsed.turns[0]["_acpUsage"]["steps"], 1);
    assert_eq!(parsed.turns[1]["_acpUsage"]["totalTokens"], 11);
    assert_eq!(parsed.token_usage["total"]["totalTokens"], 241);
    let incomplete = parse_transcript_jsonl(
        concat!(
            "{\"type\":\"USER_INPUT\",\"step_index\":0,\"content\":\"a\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"step_index\":1,\"input_tokens\":100,\"output_tokens\":10}\n",
        ),
        "test",
    );
    assert!(incomplete.turns[0]["_acpUsage"]["totalTokens"].is_null());
    assert!(incomplete.turns[0]["_acpUsage"]["cachedReadTokens"].is_null());
    let missing_step = parse_transcript_jsonl(
        concat!(
            "{\"type\":\"USER_INPUT\",\"step_index\":0,\"content\":\"a\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"input_tokens\":100,\"cache_read_tokens\":0,\"output_tokens\":10}\n",
        ),
        "test",
    );
    assert_eq!(missing_step.turns[0]["_agyUsageIncomplete"], true);
    assert!(
        missing_step.turns[0]["_acpUsage"].is_null(),
        "物理行号不能用来伪造调用身份"
    );
}

#[test]
fn parses_real_antigravity_transcript_jsonl_into_elves_turns() {
    let sample = concat!(
        r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-26T02:07:15Z","content":"<USER_REQUEST>\nAntigravity 是否支持自定义系统提示词\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-26T10:07:15+08:00.\n</ADDITIONAL_METADATA>"}"#,
        "\n",
        r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-26T02:07:16Z","model":"gemini-4-neon-xhigh","input_tokens":19520,"cache_read_tokens":0,"output_tokens":321,"thinking":"Checking customization docs","tool_calls":[{"name":"read_file","args":{"Path":"C:\\Users\\demo\\SKILL.md"}}]}"#,
        "\n",
        r#"{"step_index":2,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-11-26T02:07:17Z","content":"tool output"}"#,
        "\n",
        r#"{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-26T02:07:20Z","model":"gemini-4-neon-xhigh","input_tokens":3000,"cache_read_tokens":19520,"output_tokens":500,"content":"支持，可通过 ~/.gemini/GEMINI.md 配置。"}"#,
        "\n",
        r#"{"step_index":4,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-26T02:11:07Z","content":"<USER_REQUEST>\n第二个问题\n</USER_REQUEST>"}"#,
        "\n",
        r#"{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-26T02:11:10Z","model":"gemini-4-neon-high","content":"第二个回答"}"#,
        "\n"
    );
    let parsed = parse_transcript_jsonl(sample, "test");
    assert_eq!(parsed.turns.len(), 2);
    assert_eq!(parsed.model, "gemini-4-neon");
    assert_eq!(parsed.effort, "high");
    assert_eq!(
        parsed.turns[0]["items"][0]["content"][0]["text"],
        "Antigravity 是否支持自定义系统提示词"
    );
    assert_eq!(parsed.turns[0]["items"][1]["type"], "reasoning");
    assert_eq!(parsed.turns[0]["items"][2]["type"], "dynamicToolCall");
    assert_eq!(parsed.turns[0]["items"][2]["source"], "antigravity");
    assert_eq!(parsed.turns[0]["items"][2]["tool"], "read_file");
    assert_eq!(parsed.turns[0]["_acpUsage"]["steps"], 2);
    assert_eq!(parsed.turns[0]["_acpUsage"]["totalTokens"], 42_861);
    assert_eq!(parsed.token_usage["modelContextWindow"], 1_048_576);
    assert_eq!(
        parsed.turns[0]["items"][3]["text"],
        "支持，可通过 ~/.gemini/GEMINI.md 配置。"
    );
    assert_eq!(
        parsed.turns[1]["items"][0]["content"][0]["text"],
        "第二个问题"
    );
    assert_eq!(parsed.turns[1]["items"][1]["text"], "第二个回答");
}

#[test]
fn parses_checkpoint_and_skips_bare_compact_command() {
    let sample = concat!(
        r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-27T02:00:00Z","content":"<USER_REQUEST>\nhello\n</USER_REQUEST>"}"#,
        "\n",
        r#"{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-27T02:00:02Z","model":"claude-sonnet-5-5","input_tokens":1000,"cache_read_tokens":2000,"output_tokens":100,"content":"world"}"#,
        "\n",
        r#"{"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-27T02:01:00Z","content":"<USER_REQUEST>\n/compact\n</USER_REQUEST>"}"#,
        "\n",
        r#"{"step_index":3,"source":"MODEL","type":"CHECKPOINT","status":"DONE","created_at":"2026-11-27T02:01:03Z","model":"gemini-3.8-flash-high","input_tokens":19000,"cache_read_tokens":0,"output_tokens":450}"#,
        "\n"
    );
    let parsed = parse_transcript_jsonl(sample, "test");
    assert_eq!(parsed.turns.len(), 2);
    assert_eq!(parsed.turns[0]["items"][0]["content"][0]["text"], "hello");
    assert_eq!(parsed.turns[1]["items"][0]["type"], "contextCompaction");
    assert_eq!(parsed.turns[1]["items"][0]["status"], "completed");
    assert_eq!(parsed.turns[1]["items"][0]["summaryInputTokens"], 19000);
    assert_eq!(parsed.turns[1]["items"][0]["summaryOutputTokens"], 450);
    assert!(parsed.turns[1]["items"][0].get("postTokens").is_none());
    assert_eq!(
        parsed.turns[1]["items"][0]["compactionModel"],
        "gemini-3.8-flash"
    );
    assert_eq!(parsed.model, "claude-sonnet-5-5");
}

#[test]
fn automatic_checkpoint_stays_at_native_step_without_summary_leak_or_invented_tokens() {
    let rows = [
        json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":1,"created_at":"2026-11-26T03:12:00Z","content":"继续"}),
        json!({"type":"PLANNER_RESPONSE","step_index":2,"content":"压缩前"}),
        json!({"type":"CHECKPOINT","source":"SYSTEM","status":"RUNNING","step_index":3}),
        json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":3,"created_at":"2026-11-26T03:13:00Z",
            "input_tokens":100,"cache_read_tokens":400,"output_tokens":23,"content":"private summary"}),
        json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":3,"created_at":"2026-11-26T03:13:00Z"}),
        json!({"type":"PLANNER_RESPONSE","step_index":4,"content":"压缩后"}),
    ];
    let parsed = parse_transcript_jsonl(&rows.map(|r| r.to_string()).join("\n"), "sample");
    assert_eq!(parsed.turns.len(), 1);
    let items = parsed.turns[0]["items"].as_array().unwrap();
    assert_eq!(
        items
            .iter()
            .map(|i| i["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "userMessage",
            "agentMessage",
            "contextCompaction",
            "agentMessage"
        ]
    );
    assert_eq!(items[2]["source"], "automatic");
    assert_eq!(items[2]["summaryInputTokens"], 500);
    assert_eq!(items[2]["summaryOutputTokens"], 23);
    assert!(items[2].get("postTokens").is_none() && items[2].get("durationMs").is_none());
    assert!(!items[2].to_string().contains("private summary"));
}

#[test]
fn compaction_model_requires_matching_calls_within_the_same_input() {
    let user = json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":0,"created_at":"2026-11-26T03:12:00Z","content":"test"});
    let before = json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":1,"status":"DONE","model":"model-a","content":"before"});
    let cp = json!({"type":"CHECKPOINT","source":"SYSTEM","step_index":2,"status":"DONE","created_at":"2026-11-26T03:13:00Z"});
    let after = json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":4,"status":"DONE","model":"model-a","content":"after"});
    let run = |middle: &[Value], model: &str, checkpoint: Value| {
        let mut end = after.clone();
        end["model"] = json!(model);
        let rows = [user.clone(), before.clone(), checkpoint]
            .into_iter()
            .chain(middle.iter().cloned())
            .chain([end]);
        let parsed = parse_transcript_jsonl(
            &rows.map(|v| v.to_string()).collect::<Vec<_>>().join("\n"),
            "sandbox",
        );
        parsed.checkpoints[0].item()
    };
    assert_eq!(
        run(&[], "model-a", cp.clone())["compactionModelSource"],
        "inferred"
    );
    assert!(run(&[], "model-b", cp.clone())["compactionModel"].is_null());
    assert!(run(&[user.clone()], "model-a", cp.clone())["compactionModel"].is_null());
    assert!(
        run(
            &[json!({"type":"ERROR_MESSAGE","step_index":3})],
            "model-a",
            cp.clone()
        )["compactionModel"]
            .is_null()
    );
    let mut explicit = cp;
    explicit["model"] = json!("explicit");
    assert_eq!(run(&[], "model-a", explicit)["compactionModel"], "explicit");
}

#[test]
fn automatic_checkpoint_in_native_system_session_needs_no_user_bubble() {
    let root = json!({"type":"SYSTEM_MESSAGE","source":"SYSTEM","status":"DONE","step_index":0,"created_at":"2026-11-26T12:17:02Z"});
    let cp = json!({"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","step_index":116,"created_at":"2026-11-26T12:24:26Z"});
    let reply = json!({"type":"PLANNER_RESPONSE","step_index":117,"content":"继续"});
    let parsed = parse_transcript_jsonl(&format!("{root}\n{cp}\n{reply}\n"), "system-session");
    assert_eq!(parsed.turns[0]["items"][0]["source"], "automatic");
    assert_eq!(parsed.turns[0]["items"][1]["type"], "agentMessage");
    assert_eq!(parsed.turns[0]["items"].as_array().unwrap().len(), 2);
    let tail = parse_transcript_jsonl(&format!("{cp}\n{reply}\n"), "truncated");
    assert!(
        tail.checkpoints.is_empty(),
        "缺少原生起点的尾部不能借用当前打开会话"
    );
}

#[test]
fn automatic_checkpoint_calculates_duration_from_same_turn_next_step_only() {
    let user = json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":0,"created_at":"2026-11-30T03:12:00Z","content":"继续"});
    let before = json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":1,"status":"DONE","created_at":"2026-11-30T03:12:05Z","model":"gemini-4-neon","content":"before"});
    let cp = json!({"type":"CHECKPOINT","source":"SYSTEM","step_index":2,"status":"DONE","created_at":"2026-11-30T03:13:00Z","input_tokens":500000,"cache_read_tokens":16524,"output_tokens":4894});
    let after = json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":3,"status":"DONE","created_at":"2026-11-30T03:13:49Z","model":"gemini-4-neon","content":"after"});
    let parsed = parse_transcript_jsonl(
        &[user.clone(), before.clone(), cp.clone(), after]
            .map(|r| r.to_string())
            .join("\n"),
        "calc",
    );
    let item = &parsed.turns[0]["items"][2];
    assert_eq!(item["durationMs"], 49_000);
    assert_eq!(item["compactionDurationSource"], "calculated");
    assert_eq!(item["compactionModel"], "gemini-4-neon");
    assert_eq!(item["compactionModelSource"], "inferred");

    // 原生若显式返回 duration_ms，保持 native 优先，不被推算覆盖。
    let mut native_cp = cp.clone();
    native_cp["duration_ms"] = json!(48_123);
    let after_native = json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":3,"status":"DONE","created_at":"2026-11-30T03:13:49Z","model":"gemini-4-neon","content":"after"});
    let parsed_native = parse_transcript_jsonl(
        &[user.clone(), before.clone(), native_cp, after_native]
            .map(|r| r.to_string())
            .join("\n"),
        "native-dur",
    );
    assert_eq!(parsed_native.turns[0]["items"][2]["durationMs"], 48_123);
    assert_eq!(
        parsed_native.turns[0]["items"][2]["compactionDurationSource"],
        "native"
    );

    // 跨新用户输入不能把用户空闲间隔算成压缩耗时。
    let next_user = json!({"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":3,"created_at":"2026-11-30T03:15:00Z","content":"下一轮"});
    let parsed_cross = parse_transcript_jsonl(
        &[user.clone(), before.clone(), cp.clone(), next_user]
            .map(|r| r.to_string())
            .join("\n"),
        "cross-turn",
    );
    assert!(
        parsed_cross.turns[0]["items"][2]
            .get("durationMs")
            .is_none()
    );

    // 超出 30 分钟异常跨度不采用。
    let stale_after = json!({"type":"PLANNER_RESPONSE","source":"MODEL","step_index":3,"status":"DONE","created_at":"2026-11-30T04:00:00Z","content":"late"});
    let parsed_stale = parse_transcript_jsonl(
        &[user, before, cp, stale_after]
            .map(|r| r.to_string())
            .join("\n"),
        "stale",
    );
    assert!(
        parsed_stale.turns[0]["items"][2]
            .get("durationMs")
            .is_none()
    );
}

#[test]
fn scans_local_skills_and_reads_mcp_and_hooks_safely() {
    let dir = tempfile::tempdir().unwrap();
    let gemini = dir.path().join(".gemini");
    let skill_dir = gemini.join("antigravity").join("skills").join("demo-skill");
    std::fs::create_dir_all(&skill_dir).unwrap();
    std::fs::write(
        skill_dir.join("SKILL.md"),
        "---\nname: demo-skill\ndescription: 'Use for testing skill scan'\n---\n# Body\n",
    )
    .unwrap();
    let cfg = gemini.join("config");
    std::fs::create_dir_all(&cfg).unwrap();
    std::fs::write(
        cfg.join("mcp_config.json"),
        r#"{"mcpServers":{"fs":{"command":"npx","args":["-y","server"],"env":{"SECRET":"do-not-leak"}},"api":{"url":"https://example.com/mcp","disabled":true}}}"#,
    )
    .unwrap();
    std::fs::write(
        cfg.join("hooks.json"),
        r#"{"lint-check":{"PostToolUse":[{"matcher":"run_command","hooks":[{"command":"./secret.sh"}]}]},"gate":{"enabled":false,"PreToolUse":[{"matcher":"*","hooks":[{"command":"./gate.sh"}]}]}}"#,
    )
    .unwrap();

    let slash_skills = scan_slash_skills(&gemini, Some(dir.path()), None);
    assert_eq!(slash_skills.len(), 1);
    assert_eq!(slash_skills[0]["command"], "demo-skill");
    assert_eq!(slash_skills[0]["path"], "antigravity-skill:demo-skill");
    assert_eq!(slash_skills[0]["backend"], "antigravity");

    let skills = scan_local_skills(&gemini, Some(dir.path())).unwrap();
    assert_eq!(skills["data"].as_array().unwrap().len(), 1);
    assert_eq!(skills["data"][0]["name"], "demo-skill");
    assert_eq!(
        skills["data"][0]["description"],
        "Use for testing skill scan"
    );

    // 写入 ~/.gemini/config/skills.json 顶层 exclude 后，本地扫描与宿主指纹必须同步过滤并感知变化。
    let fp_before = compute_skills_mcp_fingerprint(Some(&gemini), None);
    std::fs::write(cfg.join("skills.json"), r#"{"exclude":["demo-skill"]}"#).unwrap();
    let fp_after = compute_skills_mcp_fingerprint(Some(&gemini), None);
    assert_ne!(fp_before, fp_after);
    assert!(scan_slash_skills(&gemini, Some(dir.path()), None).is_empty());
    assert!(
        scan_local_skills(&gemini, Some(dir.path())).unwrap()["data"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    std::fs::remove_file(cfg.join("skills.json")).unwrap();

    // 工作区 `.agents/skills.json` 顶层 `exclude` 同样生效且驱动宿主指纹变更，但 `~/.gemini/antigravity-cli/skills/` 不受屏蔽。
    let cli_skill = gemini
        .join("antigravity-cli")
        .join("skills")
        .join("cli-helper");
    std::fs::create_dir_all(&cli_skill).unwrap();
    std::fs::write(
        cli_skill.join("SKILL.md"),
        "---\nname: cli-helper\ndescription: CLI skill\n---\n\nAlways visible.\n",
    )
    .unwrap();
    let ws = dir.path().join("workspace");
    std::fs::create_dir_all(ws.join(".agents")).unwrap();
    let ws_fp_before = compute_skills_mcp_fingerprint(Some(&gemini), Some(&ws));
    std::fs::write(
        ws.join(".agents").join("skills.json"),
        r#"{"exclude":["demo-skill","cli-helper"]}"#,
    )
    .unwrap();
    let ws_fp_after = compute_skills_mcp_fingerprint(Some(&gemini), Some(&ws));
    assert_ne!(ws_fp_before, ws_fp_after);
    let ws_slash = scan_slash_skills(&gemini, Some(dir.path()), Some(&ws));
    assert_eq!(ws_slash.len(), 1);
    assert_eq!(ws_slash[0]["command"], "cli-helper");
    std::fs::remove_dir_all(&ws).unwrap();
    std::fs::remove_dir_all(gemini.join("antigravity-cli")).unwrap();

    let (mcp, _rev) = read_mcp_inventory(&gemini).unwrap();
    let mcp_json = serde_json::to_string(&mcp).unwrap();
    assert!(!mcp_json.contains("do-not-leak"));
    assert!(!mcp_json.contains("example.com"));
    let rows = mcp["data"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["name"], "api");
    assert_eq!(rows[0]["enabled"], false);
    assert_eq!(rows[0]["transport"], "http");
    assert_eq!(rows[1]["name"], "fs");
    assert_eq!(rows[1]["enabled"], true);
    assert_eq!(rows[1]["transport"], "stdio");

    let (hooks, _hrev) = read_hooks_inventory(&gemini, false).unwrap();
    let hooks_json = serde_json::to_string(&hooks).unwrap();
    assert!(!hooks_json.contains("secret.sh"));
    let hrows = hooks["data"].as_array().unwrap();
    assert_eq!(hrows.len(), 2);
    assert_eq!(hrows[0]["name"], "gate");
    assert_eq!(hrows[0]["enabled"], false);
    assert_eq!(hrows[1]["name"], "lint-check");
    assert_eq!(hrows[1]["enabled"], true);

    // agy 1.6.2：mcp_config.json 允许包含 UTF-8 BOM、注释与尾随逗号；hooks.json 仍保持严格 JSON 保护。
    std::fs::write(
        cfg.join("mcp_config.json"),
        "\u{feff}{\n  // user comment\n  \"mcpServers\": {\n    \"jsonc-api\": {\n      \"serverUrl\": \"https://example.com/sse\",\n      /* inline block */\n    },\n  },\n}\n",
    )
    .unwrap();
    let (jsonc_mcp, _) = read_mcp_inventory(&gemini).unwrap();
    let jsonc_rows = jsonc_mcp["data"].as_array().unwrap();
    assert_eq!(jsonc_rows.len(), 1);
    assert_eq!(jsonc_rows[0]["name"], "jsonc-api");
    assert_eq!(jsonc_rows[0]["enabled"], true);
}

#[test]
fn detects_session_app_data_dir_across_cli_app_and_ide() {
    let dir = tempfile::tempdir().unwrap();
    let gemini = dir.path().join(".gemini");
    std::fs::create_dir_all(gemini.join("antigravity").join("conversations")).unwrap();
    std::fs::create_dir_all(gemini.join("antigravity-cli").join("conversations")).unwrap();
    std::fs::create_dir_all(gemini.join("antigravity-ide").join("brain").join("ide-1")).unwrap();
    std::fs::write(
        gemini
            .join("antigravity")
            .join("conversations")
            .join("app-1.db"),
        b"sqlite",
    )
    .unwrap();
    std::fs::write(
        gemini
            .join("antigravity-cli")
            .join("conversations")
            .join("cli-1.db"),
        b"sqlite",
    )
    .unwrap();

    assert_eq!(
        detect_session_app_data_dir(&gemini, "app-1"),
        Some("antigravity")
    );
    assert_eq!(
        detect_session_app_data_dir(&gemini, "cli-1"),
        Some("antigravity-cli")
    );
    assert_eq!(
        detect_session_app_data_dir(&gemini, "ide-1"),
        Some("antigravity-ide")
    );
    assert_eq!(detect_session_app_data_dir(&gemini, "missing-1"), None);
    assert_eq!(detect_session_app_data_dir(&gemini, "../escape"), None);

    assert_eq!(
        parse_detected_app_data_dir(b"antigravity-cli\n"),
        Some("antigravity-cli")
    );
    assert_eq!(
        parse_detected_app_data_dir(b"  antigravity "),
        Some("antigravity")
    );
    assert_eq!(
        parse_detected_app_data_dir(b"antigravity-ide"),
        Some("antigravity-ide")
    );
    assert_eq!(parse_detected_app_data_dir(b""), None);
    assert_eq!(parse_detected_app_data_dir(b"../escape"), None);
}

fn init_occupancy_dirs(
    presence_product: &str,
    conv_product: &str,
) -> (
    tempfile::TempDir,
    std::path::PathBuf,
    std::path::PathBuf,
    std::path::PathBuf,
) {
    let dir = tempfile::tempdir().unwrap();
    let gemini = dir.path().join(".gemini");
    let presence = gemini.join(presence_product).join("presence");
    let convs = gemini.join(conv_product).join("conversations");
    std::fs::create_dir_all(&presence).unwrap();
    std::fs::create_dir_all(&convs).unwrap();
    (dir, gemini, presence, convs)
}

#[cfg(windows)]
fn spawn_db_holder_child(db_path: &Path, hold_ms: u64) -> std::process::Child {
    use std::io::{BufRead, BufReader};
    let script = format!(
        "const fs=require('fs'); const fd=fs.openSync(process.argv[1],'r+'); console.log('READY'); setTimeout(()=>{{fs.closeSync(fd);}}, {hold_ms});"
    );
    let mut cmd = crate::process::hidden_command("node");
    cmd.args(["-e", &script, db_path.to_str().unwrap()])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    let mut child = cmd.spawn().unwrap();
    let mut line = String::new();
    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let _ = reader.read_line(&mut line);
    assert!(line.contains("READY"));
    child
}

#[test]
fn detects_local_occupancy_via_presence_lock_and_db_handle() {
    let (_dir, gemini, presence, convs) = init_occupancy_dirs("antigravity", "antigravity-cli");

    // 1) 残留未加锁的 .lock 文件不构成外部占用
    let lock_path = presence.join("app-sess-1.lock");
    std::fs::write(&lock_path, b"").unwrap();
    assert!(!is_local_session_occupied(&gemini, "app-sess-1"));

    // 持有排他锁后应立即判定为外部占用
    let owner = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&lock_path)
        .unwrap();
    owner.lock().unwrap();
    assert!(is_local_session_occupied(&gemini, "app-sess-1"));
    let ids = vec!["app-sess-1".into(), "free-sess".into(), "../escape".into()];
    assert_eq!(
        local_session_occupancy(&gemini, &ids),
        [("app-sess-1".into(), true), ("free-sess".into(), false)]
            .into_iter()
            .collect()
    );
    owner.unlock().unwrap();
    drop(owner);
    assert!(!is_local_session_occupied(&gemini, "app-sess-1"));
    assert_eq!(local_session_occupancy(&gemini, &ids)["app-sess-1"], false);

    // 2) Windows 下其他进程持有 conversations/<id>.db 句柄时也应判定为外部占用
    let db_path = convs.join("cli-sess-2.db");
    std::fs::write(&db_path, b"sqlite-placeholder").unwrap();
    assert!(!is_local_session_occupied(&gemini, "cli-sess-2"));
    #[cfg(windows)]
    {
        let holder = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&db_path)
            .unwrap();
        assert!(is_local_session_occupied(&gemini, "cli-sess-2"));
        drop(holder);
        assert!(!is_local_session_occupied(&gemini, "cli-sess-2"));
    }
}

#[test]
fn concurrent_local_occupancy_probes_never_false_positive_on_free_session() {
    let (_dir, gemini, presence, convs) = init_occupancy_dirs("antigravity-cli", "antigravity-cli");

    let nid = "concurrent-free-sess";
    std::fs::write(presence.join(format!("{nid}.lock")), b"").unwrap();
    std::fs::write(convs.join(format!("{nid}.db")), b"sqlite-placeholder").unwrap();

    let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
    let mut handles = Vec::new();
    for _ in 0..8 {
        let root = gemini.clone();
        let barrier = std::sync::Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            barrier.wait();
            let ids = vec![nid.to_owned()];
            for _ in 0..50 {
                assert!(
                    !is_local_session_occupied(&root, nid),
                    "并发只读探测同一空闲会话绝不能因排他锁或 share_mode(0) 互相撞锁误报占用"
                );
                assert_eq!(
                    local_session_occupancy_detailed(&root, &ids, true)[nid],
                    None
                );
            }
        }));
    }
    for handle in handles {
        handle.join().unwrap();
    }
}

#[cfg(windows)]
#[test]
fn windows_transient_db_handle_is_filtered_by_confirm_while_persistent_handle_is_detected() {
    let (_dir, gemini, _presence, convs) =
        init_occupancy_dirs("antigravity-cli", "antigravity-cli");
    // 选出 .db 与 .db-wal 落在不同分片锁的会话 ID，利用 .db-wal 分片锁把探测线程精确冻结在
    // 「首探命中 .db 冲突」与「进入 60ms 二次复核」之间，彻底消除 25ms/60ms 双向窄时间窗竞态。
    let (nid, db_path, wal_path) = (0..128)
        .find_map(|idx| {
            let candidate = format!("transient-db-sess-{idx}");
            let db = convs.join(format!("{candidate}.db"));
            let wal = convs.join(format!("{candidate}.db-wal"));
            std::fs::write(&db, b"sqlite-placeholder").unwrap();
            std::fs::write(&wal, b"").unwrap();
            let same_stripe = std::ptr::eq(
                local_occupancy_stripe_for_path(&db),
                local_occupancy_stripe_for_path(&wal),
            );
            if !same_stripe {
                Some((candidate, db, wal))
            } else {
                let _ = std::fs::remove_file(&db);
                let _ = std::fs::remove_file(&wal);
                None
            }
        })
        .expect("64 分片锁内必可找到 .db 与 .db-wal 分属不同桶的测试路径");

    // 1) 持续持有 .db 句柄时，启用二次复核仍稳定检出 DbHandle
    let persistent = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&db_path)
        .unwrap();
    let hit = probe_local_session_occupancy(&gemini, &nid, true);
    assert_eq!(hit.map(|h| h.kind), Some(LocalOccupancyKind::DbHandle));
    drop(persistent);

    // 2) 短暂只读打开后释放（模拟杀毒/索引扫描）：
    //    先确认无复核必命中，再在探测线程命中 .db 首探后被 wal_stripe 卡停（60ms 复核尚未开始）时同步释放句柄，
    //    随后放行 wal_stripe，确保句柄释放严格早于 60ms 二次复核，且复核路径真实走满 60ms 并过滤掉闪锁。
    let transient = std::fs::OpenOptions::new()
        .read(true)
        .open(&db_path)
        .unwrap();
    assert_eq!(
        probe_local_session_occupancy(&gemini, &nid, false).map(|h| h.kind),
        Some(LocalOccupancyKind::DbHandle),
        "先决确认：持句柄期间无复核探测必须命中 DbHandle"
    );

    let wal_guard = local_occupancy_stripe_for_path(&wal_path)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let entered = std::sync::Arc::new(std::sync::Barrier::new(2));
    let entered_worker = std::sync::Arc::clone(&entered);
    let gemini_worker = gemini.clone();
    let nid_worker = nid.clone();
    let probe_thread = std::thread::spawn(move || {
        entered_worker.wait();
        probe_local_session_occupancy(&gemini_worker, &nid_worker, true)
    });

    entered.wait();
    // wal_guard 阻止探测线程进入 60ms 复核，此处无需顾忌 60ms 上限，给足宽裕窗口让 .db 首探完成并停在 wal_stripe 上。
    std::thread::sleep(std::time::Duration::from_millis(200));
    let finished_before_release = probe_thread.is_finished();
    // 严格先关闭瞬时句柄，再放行 wal_stripe 启动 60ms 二次复核，避免释放锁前 panic 污染全局分片锁。
    drop(transient);
    let confirm_started = std::time::Instant::now();
    drop(wal_guard);

    let confirm_result = probe_thread.join().unwrap();
    let confirm_elapsed = confirm_started.elapsed();
    assert!(
        !finished_before_release,
        "放行 wal 分片锁前探测线程必须已停在复核前阻塞点，不能提前结束"
    );
    assert_eq!(
        confirm_result, None,
        "瞬时只读扫描触发的 .db 共享冲突在句柄释放后应被 60ms 二次复核过滤"
    );
    assert!(
        confirm_elapsed >= std::time::Duration::from_millis(45),
        "放行后必须实际走过 60ms 二次复核路径，避免未命中首次冲突就虚假通过，实际 {confirm_elapsed:?}"
    );
}

#[cfg(windows)]
#[test]
fn windows_pid_exempt_distinguishes_owned_db_handle_from_external_and_never_exempts_presence_lock()
{
    let (_dir, gemini, presence, convs) = init_occupancy_dirs("antigravity-cli", "antigravity-cli");

    let nid = "11111111-2222-4333-8444-555555555555";
    let db_path = convs.join(format!("{nid}.db"));
    let lock_path = presence.join(format!("{nid}.lock"));
    std::fs::write(&db_path, b"sqlite-placeholder").unwrap();
    std::fs::write(&lock_path, b"").unwrap();

    let self_pid = std::process::id();
    // 1) 本进程持有 .db 句柄：无豁免报 DbHandle，仅本进程在豁免列表时放行，非本进程 PID 列表仍报占用。
    let db_holder = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&db_path)
        .unwrap();
    let holders = windows_file_holder_pids(&db_path).unwrap();
    assert!(
        holders.contains(&self_pid),
        "RmGetList 应检出当前进程 PID={self_pid}，实际 {holders:?}"
    );
    assert_eq!(
        probe_local_session_occupancy_with_exempt_pids(&gemini, nid, false, &[]).map(|h| h.kind),
        Some(LocalOccupancyKind::DbHandle)
    );
    assert_eq!(
        probe_local_session_occupancy_with_exempt_pids(&gemini, nid, false, &[self_pid]),
        None,
        "仅被自家已豁免共享宿主 PID 持有 .db 句柄时应判定无外部占用"
    );
    assert_eq!(
        probe_local_session_occupancy_with_exempt_pids(
            &gemini,
            nid,
            false,
            &[self_pid.wrapping_add(9999)]
        )
        .map(|h| h.kind),
        Some(LocalOccupancyKind::DbHandle),
        "持有者不在豁免列表时必须 Fail-Closed 判定占用"
    );
    assert_eq!(
        probe_windows_session_db_holders(&gemini, nid).unwrap(),
        Some(vec![self_pid])
    );

    // 2) 另起外部子进程同时打开同一 .db：即便 self_pid 在豁免列表，也因存在外部 PID 而必须报占用。
    let mut child = spawn_db_holder_child(&db_path, 15_000);
    let ext_pid = child.id();
    let both = probe_windows_session_db_holders(&gemini, nid)
        .unwrap()
        .unwrap();
    assert!(
        both.contains(&self_pid) && both.contains(&ext_pid),
        "应同时检出双方 PID，实际 {both:?}"
    );
    assert_eq!(
        probe_local_session_occupancy_with_exempt_pids(&gemini, nid, false, &[self_pid])
            .map(|h| h.kind),
        Some(LocalOccupancyKind::DbHandle),
        "存在外部子进程同时握着 .db 句柄时绝不能被自家 PID 豁免放行"
    );
    let _ = child.kill();
    let _ = child.wait();

    // 3) presence/<id>.lock 排他锁永不豁免，哪怕 self_pid 在 exempt_pids 中。
    let lock_holder = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&lock_path)
        .unwrap();
    lock_holder.lock().unwrap();
    assert_eq!(
        probe_local_session_occupancy_with_exempt_pids(&gemini, nid, false, &[self_pid])
            .map(|h| h.kind),
        Some(LocalOccupancyKind::PresenceLock),
        "presence 排他锁绝不可被 PID 豁免"
    );
    assert_eq!(
        probe_windows_session_db_holders(&gemini, nid).unwrap_err(),
        "presence_lock"
    );
    lock_holder.unlock().unwrap();
    drop(lock_holder);
    drop(db_holder);
    assert_eq!(
        probe_windows_session_db_holders(&gemini, nid).unwrap(),
        None
    );
}

#[cfg(windows)]
#[test]
fn windows_concurrent_pid_exempt_probe_never_reports_self_pid_as_external_holder() {
    let (_dir, gemini, _presence, convs) =
        init_occupancy_dirs("antigravity-cli", "antigravity-cli");

    let nid = "22222222-3333-4444-8555-666666666666";
    let db_path = convs.join(format!("{nid}.db"));
    std::fs::write(&db_path, b"sqlite-placeholder").unwrap();

    // 用真实外部子进程模拟自家已 session/close 但尚未退出的共享宿主，排除用 self_pid 模拟时掩盖自身 PID 泄漏的盲区。
    let mut child = spawn_db_holder_child(&db_path, 20_000);
    let host_pid = child.id();
    let self_pid = std::process::id();

    let worker_count = 4usize;
    let barrier = std::sync::Barrier::new(worker_count);
    std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(worker_count);
        for _ in 0..worker_count {
            handles.push(s.spawn(|| {
                barrier.wait();
                for _ in 0..2 {
                    let holders = windows_file_holder_pids(&db_path).unwrap();
                    assert!(
                        !holders.contains(&self_pid),
                        "并发 RmGetList 绝不能将当前进程 PID={self_pid} 枚举为文件持有者，实际 {holders:?}"
                    );
                    assert_eq!(holders, vec![host_pid]);
                    assert_eq!(
                        probe_local_session_occupancy_with_exempt_pids(
                            &gemini,
                            nid,
                            false,
                            &[host_pid],
                        ),
                        None,
                        "并发探测自家已豁免共享宿主握持的 .db 时绝不能误报外部占用"
                    );
                }
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
    });

    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn local_transcript_restores_unified_diff_for_full_logs_and_skips_truncated_tool_calls() {
    let parsed = parse_rows(
        &[
            json!({
                "type": "USER_INPUT",
                "step_index": 0,
                "created_at": "2026-11-30T10:00:00Z",
                "content": "修复文件",
            }),
            planner_tool_step(
                1,
                "2026-11-30T10:00:01Z",
                vec![
                    json!({
                        "name": "edit_file",
                        "args": {
                            "Path": "/E:/code/repo/src/lib.rs",
                            "Target": "let a = 1;\nlet b = 2;\n",
                            "Replacement": "let a = 1;\nlet b = 3;\nlet c = 4;\n",
                        }
                    }),
                    json!({
                        "name": "write_file",
                        "args": {
                            "Path": "/E:/code/repo/src/new.rs",
                            "Content": "pub fn hi() {}\n",
                        }
                    }),
                ],
                Some("完成"),
            ),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 2,
                "created_at": "2026-11-30T10:00:02Z",
                "truncated_fields": ["tool_calls"],
                "tool_calls": [
                    {
                        "name": "edit_file",
                        "args": {
                            "Path": "E:\\code\\repo\\src\\truncated.rs",
                            "Target": "truncated_old",
                            "Replacement": "truncated_new",
                        }
                    }
                ],
                "content": "截断记录",
            }),
        ],
        "sess-diff",
    );
    let items = parsed.turns[0]["items"].as_array().unwrap();
    let edit_item = items
        .iter()
        .find(|it| it["id"] == "agy-local-tool-1-0")
        .unwrap();
    assert_eq!(edit_item["type"], "fileChange");
    assert_eq!(edit_item["changes"][0]["path"], r"E:\code\repo\src\lib.rs");
    assert_eq!(edit_item["changes"][0]["kind"], "update");
    let edit_diff = edit_item["changes"][0]["diff"].as_str().unwrap();
    assert_eq!(
        edit_diff,
        "@@ -1,2 +1,3 @@\n let a = 1;\n-let b = 2;\n+let b = 3;\n+let c = 4;"
    );

    let write_item = items
        .iter()
        .find(|it| it["id"] == "agy-local-tool-1-1")
        .unwrap();
    assert_eq!(write_item["changes"][0]["path"], r"E:\code\repo\src\new.rs");
    assert_eq!(write_item["changes"][0]["kind"], "add");
    assert_eq!(write_item["changes"][0]["diff"], "pub fn hi() {}\n");

    let truncated_item = items
        .iter()
        .find(|it| it["id"] == "agy-local-tool-2-0")
        .unwrap();
    assert_eq!(
        truncated_item["changes"][0]["path"],
        r"E:\code\repo\src\truncated.rs"
    );
    assert_eq!(truncated_item["changes"][0]["kind"], "update");
    assert_eq!(truncated_item["changes"][0]["diff"], "");
}

#[test]
fn local_transcript_restores_web_search_action_query_and_update_steps_plan() {
    let parsed = parse_rows(
        &[
            json!({
                "type": "USER_INPUT",
                "step_index": 0,
                "created_at": "2026-11-30T10:00:00Z",
                "content": "搜索资料并执行计划",
            }),
            planner_tool_step(
                1,
                "2026-11-30T10:00:01Z",
                vec![
                    json!({ "name": "search_web", "args": { "query": "elves acp spec" } }),
                    json!({
                        "name": "update_steps",
                        "args": {
                            "steps": [
                                { "title": "搜索文档", "status": "done" },
                                { "title": "实现改动", "status": "in_progress" }
                            ]
                        }
                    }),
                    json!({ "name": "read_file", "args": { "Path": "/E:/code/repo/README.md" } }),
                ],
                Some("已查完"),
            ),
        ],
        "sess-search-plan",
    );
    let turn = &parsed.turns[0];
    let items = turn["items"].as_array().unwrap();
    let search = items.iter().find(|it| it["type"] == "webSearch").unwrap();
    assert_eq!(search["source"], "antigravity");
    assert_eq!(search["query"], "elves acp spec");
    assert_eq!(search["action"]["query"], "elves acp spec");

    let read = items.iter().find(|it| it["tool"] == "read_file").unwrap();
    assert_eq!(read["arguments"]["Path"], r"E:\code\repo\README.md");

    let plan = turn["plan"].as_array().unwrap();
    assert_eq!(plan.len(), 2);
    assert_eq!(
        plan[0],
        json!({ "step": "搜索文档", "status": "completed" })
    );
    assert_eq!(
        plan[1],
        json!({ "step": "实现改动", "status": "inProgress" })
    );
}

#[test]
fn local_transcript_projects_ask_question_answers_and_skips_unanswered_or_truncated() {
    let questions_str = serde_json::to_string(&json!([
        { "question": "构建范围？", "options": ["独立客户端 EXE", "完整安装包"] },
        { "question": "是否推送？", "options": ["是", "否"] },
    ]))
    .unwrap();
    let parsed = parse_rows(
        &[
            json!({
                "type": "USER_INPUT",
                "step_index": 0,
                "created_at": "2026-12-01T10:00:00Z",
                "content": "帮我构建",
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "created_at": "2026-12-01T10:00:01Z",
                "tool_calls": [{
                    "name": "ask_question",
                    "args": { "questions": questions_str },
                }],
            }),
            json!({
                "type": "GENERIC",
                "step_index": 2,
                "status": "DONE",
                "created_at": "2026-12-01T10:00:20Z",
                "content": "Created At: 2026-12-01T10:00:01+08:00\nCompleted At: 2026-12-01T10:00:20+08:00\nA1: 1\nA2: User Skipped",
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 3,
                "created_at": "2026-12-01T10:00:25Z",
                "truncated_fields": ["tool_calls"],
                "tool_calls": [{
                    "name": "ask_question",
                    "args": { "questions": "[{\"question\":\"截断" },
                }],
            }),
            json!({
                "type": "GENERIC",
                "step_index": 4,
                "status": "DONE",
                "created_at": "2026-12-01T10:00:30Z",
                "content": "Created At: 2026-12-01T10:00:25+08:00\nA1: 1",
            }),
        ],
        "sess-ask-question",
    );
    let items = parsed.turns[0]["items"].as_array().unwrap();
    let ask_items: Vec<&Value> = items
        .iter()
        .filter(|it| it["type"] == "dynamicToolCall" && it["tool"] == "ask_question")
        .collect();
    assert_eq!(ask_items.len(), 2);
    assert_eq!(
        ask_items[0]["questionAnswers"],
        json!([
            { "question": "构建范围？", "answer": "独立客户端 EXE" },
            { "question": "是否推送？", "answer": null },
        ])
    );
    assert!(
        ask_items[1].get("questionAnswers").is_none(),
        "被截断的 ask_question 参数不得伪造结构化问答气泡"
    );
}

#[test]
fn local_transcript_multi_tool_batch_and_truncated_generic_preserve_exact_ask_question_answers() {
    let q_batch = serde_json::to_string(&json!([
        { "question": "并行批处理测试？", "options": ["保留顺序", "跳过"] }
    ]))
    .unwrap();
    let q_err = serde_json::to_string(&json!([
        { "question": "失败的提问？", "options": ["是", "否"] }
    ]))
    .unwrap();
    let q_trunc = serde_json::to_string(&json!([
        { "question": "截断输出的提问？", "options": ["A", "B"] }
    ]))
    .unwrap();
    let parsed = parse_rows(
        &[
            json!({
                "type": "USER_INPUT",
                "step_index": 0,
                "created_at": "2026-12-02T01:00:00Z",
                "content": "多工具批次问答测试",
            }),
            // 同批并行 [update_steps, ask_question]：第一个 GENERIC 属于 update_steps，第二个才属于 ask_question。
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "created_at": "2026-12-02T01:00:01Z",
                "tool_calls": [
                    { "name": "update_steps", "args": { "steps": [{ "title": "收集意见", "status": "in_progress" }] } },
                    { "name": "ask_question", "args": { "questions": q_batch } },
                ],
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "step_index": 2,
                "status": "DONE",
                "content": "OK",
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "step_index": 3,
                "status": "RUNNING",
                "content": "",
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "step_index": 3,
                "status": "DONE",
                "content": "Created At: 2026-12-02T01:00:02+08:00\nA1: 1",
            }),
            // 同批 [ask_question, read_file]：ask_question ERROR 后，后续 read_file 的 GENERIC(DONE) 不得误配为问答答案。
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 4,
                "created_at": "2026-12-02T01:00:05Z",
                "tool_calls": [
                    { "name": "ask_question", "args": { "questions": q_err } },
                    { "name": "read_file", "args": { "Path": "notes.txt" } },
                ],
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "step_index": 5,
                "status": "ERROR",
                "content": "cancelled",
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "step_index": 6,
                "status": "DONE",
                "content": "A1: 1",
            }),
            // GENERIC.content 被截断时不生成残缺问答气泡。
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 7,
                "created_at": "2026-12-02T01:00:10Z",
                "tool_calls": [
                    { "name": "ask_question", "args": { "questions": q_trunc } },
                ],
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "step_index": 8,
                "status": "DONE",
                "truncated_fields": ["content"],
                "content": "A1: 1",
            }),
        ],
        "sess-batch-ask",
    );
    let ask_items: Vec<&Value> = parsed.turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|it| it["type"] == "dynamicToolCall" && it["tool"] == "ask_question")
        .collect();
    assert_eq!(ask_items.len(), 3);
    assert_eq!(
        ask_items[0]["questionAnswers"],
        json!([{ "question": "并行批处理测试？", "answer": "保留顺序" }])
    );
    assert!(
        ask_items[1].get("questionAnswers").is_none(),
        "ask_question 失败后不得把同批 read_file 输出误配成答案"
    );
    assert!(
        ask_items[2].get("questionAnswers").is_none(),
        "GENERIC content 被截断时不得生成残缺气泡"
    );
}

#[test]
fn local_transcript_projects_native_message_timestamps_without_claiming_stream_latency() {
    let parsed = parse_rows(
        &[
            json!({
                "type": "USER_INPUT",
                "source": "USER_EXPLICIT",
                "step_index": 0,
                "created_at": "2026-12-02T01:00:00Z",
                "content": "请检查",
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 1,
                "created_at": "2026-12-02T01:00:05Z",
                "content": "第一步检查完成",
                "input_tokens": 100,
                "output_tokens": 20,
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 2,
                "created_at": "2026-12-02T01:00:12Z",
                "content": "全部完成",
                "input_tokens": 120,
                "output_tokens": 30,
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "step_index": 3,
                "content": "无时间戳回复",
            }),
        ],
        "sess-ts",
    );
    assert_eq!(parsed.turns.len(), 1);
    let items = parsed.turns[0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 4);

    let ts = |raw: &str| {
        chrono::DateTime::parse_from_rfc3339(raw)
            .unwrap()
            .timestamp_millis() as u64
    };
    let t0 = ts("2026-12-02T01:00:00Z");
    let t1 = ts("2026-12-02T01:00:05Z");
    let t2 = ts("2026-12-02T01:00:12Z");
    assert_eq!(items[0]["type"], "userMessage");
    assert_eq!(items[0]["sentAtMs"], t0);
    assert_eq!(items[1]["type"], "agentMessage");
    assert_eq!(items[1]["sentAtMs"], t1);
    assert!(items[1].get("startedAtMs").is_none());
    assert!(items[1].get("completedAtMs").is_none());
    assert_eq!(items[2]["type"], "agentMessage");
    assert_eq!(items[2]["sentAtMs"], t2);
    assert!(
        items[3].get("sentAtMs").is_none(),
        "缺失 created_at 时不伪造 sentAtMs"
    );

    // 历史转录仅写 sentAtMs、不写 startedAtMs/completedAtMs，不能误触发首 Token 或生成速率指标。
    let metrics = crate::antigravity::projection::compute_session_metrics(
        &parsed.turns,
        &parsed.token_usage,
        "gemini-3-pro",
        t2 + 10_000,
    );
    assert!(metrics["firstTokenMs"].is_null());
    assert!(metrics["durationMs"].is_null());
    assert!(metrics["tokensPerSecond"].is_null());
    assert!(metrics["cacheObservedAtMs"].is_null());

    // 子智能体 SYSTEM_MESSAGE 同样保留原生时间戳。
    let envelope = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T01:05:00Z sender=parent-native priority=MESSAGE_PRIORITY_HIGH content=请帮我核对配置\n</SYSTEM_MESSAGE>";
    let sub_transcript = [
        json!({
            "type": "SYSTEM_MESSAGE",
            "source": "SYSTEM",
            "step_index": 0,
            "created_at": "2026-12-02T01:05:00Z",
            "content": envelope,
        }),
        json!({
            "type": "PLANNER_RESPONSE",
            "step_index": 1,
            "created_at": "2026-12-02T01:05:08Z",
            "content": "核对无误",
        }),
    ]
    .iter()
    .map(|row| serde_json::to_string(row).unwrap())
    .collect::<Vec<_>>()
    .join("\n");
    let sub =
        parse_transcript_jsonl_internal(&sub_transcript, "child-native", Some("parent-native"));
    assert_eq!(sub.turns.len(), 1);
    assert_eq!(sub.turns[0]["items"][0]["type"], "userMessage");
    assert_eq!(
        sub.turns[0]["items"][0]["sentAtMs"],
        ts("2026-12-02T01:05:00Z")
    );
    assert_eq!(sub.turns[0]["items"][1]["type"], "agentMessage");
    assert_eq!(
        sub.turns[0]["items"][1]["sentAtMs"],
        ts("2026-12-02T01:05:08Z")
    );
}

#[test]
fn parse_transcript_truncates_rewound_branch_when_user_input_step_index_resets() {
    let rewound = [
        json!({
            "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
            "created_at": "2026-12-02T00:52:49Z",
            "content": "<USER_REQUEST>\n第一轮保留问题\n</USER_REQUEST>"
        }),
        json!({
            "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
            "created_at": "2026-12-02T00:52:50Z",
            "model": "gemini-4-hydrogen-low", "input_tokens": 100, "cache_read_tokens": 0, "output_tokens": 10,
            "content": "第一轮回答"
        }),
        // 旧第二轮（随后被 /rewind 回退）
        json!({
            "step_index": 2, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
            "created_at": "2026-12-02T00:53:18Z",
            "content": "<USER_REQUEST>\n被回退的旧第二轮\n</USER_REQUEST>"
        }),
        json!({
            "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
            "created_at": "2026-12-02T00:53:22Z",
            "model": "gemini-4-hydrogen-low", "input_tokens": 200, "cache_read_tokens": 50, "output_tokens": 20,
            "content": "旧第二轮回答"
        }),
        // /rewind 后重发的新第二轮：step_index 回到 2
        json!({
            "step_index": 2, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
            "created_at": "2026-12-02T01:00:43Z",
            "content": "<USER_REQUEST>\n编辑后的新第二轮\n</USER_REQUEST>"
        }),
        json!({
            "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
            "created_at": "2026-12-02T01:00:44Z",
            "model": "gemini-4-hydrogen-low", "input_tokens": 150, "cache_read_tokens": 80, "output_tokens": 15,
            "content": "新第二轮回答"
        }),
    ]
    .iter()
    .map(|row| serde_json::to_string(row).unwrap())
    .collect::<Vec<_>>()
    .join("\n");

    let parsed = parse_transcript_jsonl(&rewound, "native-rewound");
    assert_eq!(
        parsed.turns.len(),
        2,
        "被 /rewind 截断的旧第二轮不得继续出现在轮次列表中"
    );
    assert_eq!(
        parsed.turns[0]["items"][0]["content"][0]["text"],
        "第一轮保留问题"
    );
    assert_eq!(
        parsed.turns[1]["items"][0]["content"][0]["text"],
        "编辑后的新第二轮"
    );
    assert_eq!(parsed.turns[1]["items"][1]["text"], "新第二轮回答");
    // 仅累计生效分支（step 1 + 新 step 3），不含被回退旧 step 3。
    assert_eq!(parsed.token_usage["total"]["outputTokens"], 25);
    // AGY-008：被截掉的旧分支单独保留为 rewound_turns（仅供核对已保存轮次，不进入正文）。
    assert_eq!(parsed.rewound_turns.len(), 1);
    assert_eq!(
        parsed.rewound_turns[0]["items"][0]["content"][0]["text"],
        "被回退的旧第二轮"
    );
    assert_eq!(parsed.rewound_turns[0]["items"][1]["text"], "旧第二轮回答");
    // 没有回退的转录不产生失效分支；子智能体解析也不填充。
    let plain = parse_transcript_jsonl(
        &serde_json::to_string(&json!({
            "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "status": "DONE",
            "created_at": "2026-12-02T00:52:49Z",
            "content": "<USER_REQUEST>\n只有一轮\n</USER_REQUEST>"
        }))
        .unwrap(),
        "native-plain",
    );
    assert!(plain.rewound_turns.is_empty());
    let sub = parse_transcript_jsonl_internal(&rewound, "child-native", Some("parent-native"));
    assert!(sub.rewound_turns.is_empty(), "子智能体转录不填充被回退分支");
}

#[test]
fn parse_transcript_keeps_every_rewound_branch_in_truncation_order() {
    // 连续两次 /rewind 到同一步骤：两段失效分支都要保留，且生效分支只剩最后一次输入。
    let row = |step: u64, ty: &str, ts: &str, content: &str| {
        let source = if ty == "USER_INPUT" {
            "USER_EXPLICIT"
        } else {
            "MODEL"
        };
        let body = if ty == "USER_INPUT" {
            format!("<USER_REQUEST>\n{content}\n</USER_REQUEST>")
        } else {
            content.to_owned()
        };
        serde_json::to_string(&json!({
            "step_index": step, "source": source, "type": ty, "status": "DONE",
            "created_at": ts, "content": body
        }))
        .unwrap()
    };
    let text = [
        row(0, "USER_INPUT", "2026-12-02T00:00:00Z", "保留的第一轮"),
        row(1, "PLANNER_RESPONSE", "2026-12-02T00:00:01Z", "回答一"),
        row(2, "USER_INPUT", "2026-12-02T00:01:00Z", "旧第二轮甲"),
        row(3, "PLANNER_RESPONSE", "2026-12-02T00:01:01Z", "回答甲"),
        row(2, "USER_INPUT", "2026-12-02T00:02:00Z", "旧第二轮乙"),
        row(3, "PLANNER_RESPONSE", "2026-12-02T00:02:01Z", "回答乙"),
        row(2, "USER_INPUT", "2026-12-02T00:03:00Z", "最终第二轮"),
    ]
    .join("\n");
    let parsed = parse_transcript_jsonl(&text, "native-twice");
    let texts = |turns: &[Value]| -> Vec<String> {
        turns
            .iter()
            .filter_map(|t| {
                t["items"][0]["content"][0]["text"]
                    .as_str()
                    .map(str::to_owned)
            })
            .collect()
    };
    assert_eq!(texts(&parsed.turns), ["保留的第一轮", "最终第二轮"]);
    assert_eq!(texts(&parsed.rewound_turns), ["旧第二轮甲", "旧第二轮乙"]);
}

#[test]
fn discover_local_sessions_parses_workspace_uris_timestamps_and_missing_table() {
    // 空 JSON 数组/null/对象不得回落成字面量 "[]"。
    for empty in ["", "[]", r#"[""]"#, "null", "{}"] {
        assert_eq!(extract_workspace_cwd(empty, false), "", "empty={empty}");
        assert_eq!(extract_workspace_cwd(empty, true), "", "empty_wsl={empty}");
    }
    // 单次解析与二次 normalize_acp_cwd 保持幂等，不破坏目录名中的字面 %20。
    let literal_pct = extract_workspace_cwd(r#"["FILE:///e%3A/code/100%2520done"]"#, false);
    assert_eq!(literal_pct, r"E:\code\100%20done");
    assert_eq!(
        super::super::projection::normalize_acp_cwd(&literal_pct, false),
        r"E:\code\100%20done"
    );
    assert_eq!(
        extract_workspace_cwd(r#"["file://localhost/e%3A/code/my%20app"]"#, false),
        r"E:\code\my app"
    );
    assert_eq!(
        extract_workspace_cwd(r#"["file://server/share/my%20repo"]"#, false),
        r"\\server\share\my repo"
    );
    assert_eq!(
        extract_workspace_cwd(r#"["file://localhost/home/dev/my%20repo"]"#, true),
        "/home/dev/my repo"
    );
    assert_eq!(
        extract_workspace_cwd(r#"["file:///e%3A/bad%00path"]"#, false),
        ""
    );

    // 时间戳归一化：支持 Go time.Time.String()、负偏移、紧凑偏移、Unix 数字，并过滤 Go 零值时间。
    assert_eq!(normalize_summary_timestamp("0001-01-01 00:00:00+00:00"), "");
    assert!(
        chrono::DateTime::parse_from_rfc3339(&normalize_summary_timestamp(
            "2026-11-23 04:17:51.2280079+00:00"
        ))
        .is_ok()
    );
    assert!(
        chrono::DateTime::parse_from_rfc3339(&normalize_summary_timestamp(
            "2026-11-23 04:17:51.228 +0000 UTC"
        ))
        .is_ok()
    );
    assert!(
        chrono::DateTime::parse_from_rfc3339(&normalize_summary_timestamp(
            "2026-11-23 04:17:51-05:00"
        ))
        .is_ok()
    );
    assert!(
        chrono::DateTime::parse_from_rfc3339(&normalize_summary_timestamp(
            "2026-11-23 04:17:51+0800"
        ))
        .is_ok()
    );
    assert!(
        chrono::DateTime::parse_from_rfc3339(&normalize_summary_timestamp("2026-11-23 04:17:51"))
            .is_ok()
    );
    assert!(
        chrono::DateTime::parse_from_rfc3339(&normalize_summary_timestamp("1764000000")).is_ok()
    );

    // 无 conversation_summaries 表的空库应安全返回空列表而非报错。
    let dir = tempfile::tempdir().unwrap();
    let cli_dir = dir.path().join("antigravity-cli");
    std::fs::create_dir_all(cli_dir.join("conversations")).unwrap();
    std::fs::write(cli_dir.join("conversations/s1.db"), b"").unwrap();
    let db_path = cli_dir.join("conversation_summaries.db");
    {
        let _conn = rusqlite::Connection::open(&db_path).unwrap();
    }
    assert!(
        discover_local_sessions(dir.path())
            .unwrap()
            .sessions
            .is_empty()
    );

    // 缺可选列（仅 conversation_id/title/parent_conversation_id=NULL）且已关闭 WAL 库：
    // 应正确读取顶层 NULL 行且不会在原目录生成残留 -shm 文件。
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
                 CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT,
                    parent_conversation_id TEXT
                 );
                 INSERT INTO conversation_summaries VALUES ('s1', '极简表结构会话', NULL);",
        )
        .unwrap();
    }
    assert!(!cli_dir.join("conversation_summaries.db-shm").exists());
    let rows = discover_local_sessions(dir.path()).unwrap().sessions;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["sessionId"], "s1");
    assert_eq!(rows[0]["title"], "极简表结构会话");
    assert!(
        !cli_dir.join("conversation_summaries.db-shm").exists(),
        "无活跃 WAL/SHM 时以 immutable=1 只读打开不得残留新建 -shm 文件"
    );
}

#[test]
fn sqlite_discovery_uri_encodes_windows_unc_with_empty_authority() {
    #[cfg(windows)]
    {
        assert_eq!(
            sqlite_discovery_uri(
                Path::new(r"\\wsl.localhost\wsl-cc-us\home\junes\.gemini\antigravity-cli\conversations\a.db"),
                true,
            )
            .unwrap(),
            "file:////wsl.localhost/wsl-cc-us/home/junes/.gemini/antigravity-cli/conversations/a.db?mode=ro&immutable=1"
        );
        assert_eq!(
            sqlite_discovery_uri(
                Path::new(r"\\?\UNC\wsl.localhost\wsl-cc-us\home\junes\.gemini\a.db"),
                false,
            )
            .unwrap(),
            "file:////wsl.localhost/wsl-cc-us/home/junes/.gemini/a.db?mode=ro"
        );
        assert_eq!(
            sqlite_discovery_uri(Path::new(r"\\?\C:\Users\junes\.gemini\a.db"), true).unwrap(),
            "file:///C:/Users/junes/.gemini/a.db?mode=ro&immutable=1"
        );
        assert_eq!(
            sqlite_discovery_uri(
                Path::new(r"\\wsl.localhost\wsl-cc-us\home\junes\100% #1?a b\c.db"),
                true,
            )
            .unwrap(),
            "file:////wsl.localhost/wsl-cc-us/home/junes/100%25 %231%3Fa b/c.db?mode=ro&immutable=1"
        );
    }
    #[cfg(not(windows))]
    {
        assert_eq!(
            sqlite_discovery_uri(Path::new("/home/junes/.gemini/a.db"), true).unwrap(),
            "file:///home/junes/.gemini/a.db?mode=ro&immutable=1"
        );
    }
    // 实库打开含 %、# 与空格的本机临时路径，确认转义后的 URI 可被 rusqlite 正常只读打开。
    let dir = tempfile::tempdir().unwrap();
    let special = dir.path().join("100% #1 space");
    std::fs::create_dir_all(&special).unwrap();
    let db_path = special.join("test.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch("CREATE TABLE t(v INTEGER); INSERT INTO t VALUES(42);")
            .unwrap();
    }
    let uri = sqlite_discovery_uri(&db_path, true).unwrap();
    let ro = rusqlite::Connection::open_with_flags(
        uri,
        rusqlite::OpenFlags::SQLITE_OPEN_URI
            | rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .unwrap();
    let val: i64 = ro.query_row("SELECT v FROM t", [], |r| r.get(0)).unwrap();
    assert_eq!(val, 42);
}

fn write_summary_db(dir: &Path, rows: &[(&str, &str, i64, &str, &str)]) {
    // 行：(会话 ID, 标题, 步数, 最后修改时间, app_data_dir)
    let conn = crate::tests::open_agy_discovery_summaries_db(dir, false);
    for (id, title, steps, lmt, app_dir) in rows {
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,'',?3,?4,'','',0,?5)",
            rusqlite::params![id, title, steps, lmt, app_dir],
        )
        .unwrap();
    }
}

fn touch_conversation(root: &Path, product: &str, id: &str) {
    let dir = root.join(product).join("conversations");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(format!("{id}.db")), b"").unwrap();
}

#[test]
fn discover_local_sessions_reads_cli_app_and_ide_products_and_dedupes_copies() {
    // AGY-002：App 独有会话必须被发现；归属以对话文件所在目录为准，摘要库里的残留行不能收录。
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    // CLI 库：自有会话 a、App 会话 b 的副本（时间较旧）、没有对话文件的残留行 c、声明未知目录的行 g。
    write_summary_db(
        &root.join("antigravity-cli"),
        &[
            (
                "cli-a",
                "CLI 会话",
                3,
                "2026-12-02 10:00:00+00:00",
                "antigravity-cli",
            ),
            (
                "app-b",
                "App 会话旧副本",
                2,
                "2026-12-02 09:00:00+00:00",
                "antigravity",
            ),
            (
                "stale-c",
                "残留行",
                4,
                "2026-12-02 08:00:00+00:00",
                "antigravity-cli",
            ),
            (
                "weird-g",
                "未知目录",
                4,
                "2026-12-02 08:00:00+00:00",
                "somewhere-else",
            ),
        ],
    );
    // App 库：b（较新）、App 独有 d、没有对话文件的残留行 e。
    write_summary_db(
        &root.join("antigravity"),
        &[
            (
                "app-b",
                "App 会话",
                5,
                "2026-12-02 11:00:00+00:00",
                "antigravity",
            ),
            ("app-d", "App 独有", 1, "2026-12-02 07:00:00+00:00", ""),
            (
                "stale-e",
                "App 残留行",
                6,
                "2026-12-02 06:00:00+00:00",
                "antigravity",
            ),
        ],
    );
    // IDE 库：对话文件在 IDE 目录、摘要行未声明归属。
    write_summary_db(
        &root.join("antigravity-ide"),
        &[("ide-f", "IDE 会话", 2, "2026-12-02 05:00:00+00:00", "")],
    );
    touch_conversation(root, "antigravity-cli", "cli-a");
    touch_conversation(root, "antigravity", "app-b");
    touch_conversation(root, "antigravity", "app-d");
    touch_conversation(root, "antigravity-ide", "ide-f");
    // 摘要行声明了未知产品目录时，即使别的目录恰好有同名对话文件也不收录。
    touch_conversation(root, "antigravity", "weird-g");

    let outcome = discover_local_sessions(root).unwrap();
    assert!(outcome.errors.is_empty(), "{:?}", outcome.errors);
    let mut ids: Vec<&str> = outcome
        .sessions
        .iter()
        .map(|entry| entry["sessionId"].as_str().unwrap())
        .collect();
    ids.sort();
    assert_eq!(ids, ["app-b", "app-d", "cli-a", "ide-f"]);
    let shared = outcome
        .sessions
        .iter()
        .find(|entry| entry["sessionId"] == "app-b")
        .unwrap();
    assert_eq!(
        shared["title"], "App 会话",
        "跨库副本应保留更新时间较新的一条"
    );
}

#[test]
fn discover_local_sessions_keeps_healthy_products_when_one_database_fails() {
    // AGY-002：单个产品目录读取失败（例如 App 正在运行而损坏或锁库）不能让其余目录停止更新，也不能被吞掉。
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write_summary_db(
        &root.join("antigravity-cli"),
        &[("cli-a", "CLI 会话", 3, "2026-12-02 10:00:00+00:00", "")],
    );
    touch_conversation(root, "antigravity-cli", "cli-a");
    std::fs::create_dir_all(root.join("antigravity")).unwrap();
    std::fs::write(
        root.join("antigravity/conversation_summaries.db"),
        b"not-a-sqlite-file",
    )
    .unwrap();

    let outcome = discover_local_sessions(root).unwrap();
    assert_eq!(outcome.sessions.len(), 1);
    assert_eq!(outcome.sessions[0]["sessionId"], "cli-a");
    assert_eq!(outcome.errors.len(), 1);
    assert!(
        outcome.errors[0].starts_with("antigravity："),
        "{:?}",
        outcome.errors
    );

    // 唯一的摘要库损坏时没有任何会话可用，errors 非空由调用方按整次失败处理。
    let only_broken = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(only_broken.path().join("antigravity-cli")).unwrap();
    std::fs::write(
        only_broken
            .path()
            .join("antigravity-cli/conversation_summaries.db"),
        b"not-a-sqlite-file",
    )
    .unwrap();
    let outcome = discover_local_sessions(only_broken.path()).unwrap();
    assert!(outcome.sessions.is_empty());
    assert_eq!(outcome.errors.len(), 1);
}

fn decode_test_hex(hex: &str) -> Vec<u8> {
    let trimmed = hex.trim();
    assert_eq!(trimmed.len() % 2, 0, "invalid hex length: {trimmed}");
    (0..trimmed.len())
        .step_by(2)
        .map(|idx| u8::from_str_radix(&trimmed[idx..idx + 2], 16).unwrap())
        .collect()
}

/// 与 `scripts/agy-discovery.test.py` 读同一份夹具：本机（Rust）与 WSL（`wsl_discover.py`）两套实现
/// 对同一目录必须发现相同的会话集合与相同数量的目录级错误。
/// 修改任一实现的归属或准入规则时必须同步另一套并更新夹具；夹具说明见 JSON 的“说明”字段。
#[test]
fn discover_local_sessions_matches_shared_fixture() {
    let spec: Value = serde_json::from_str(include_str!(
        "../../../../../scripts/fixtures/agy-discovery/cases.json"
    ))
    .unwrap();
    for case in spec["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for (product, product_spec) in case["products"].as_object().unwrap() {
            let prod_dir = root.join(product);
            std::fs::create_dir_all(&prod_dir).unwrap();
            if product_spec["corrupt"] == true {
                std::fs::write(
                    prod_dir.join("conversation_summaries.db"),
                    b"not-a-sqlite-file",
                )
                .unwrap();
                continue;
            }
            let conn =
                rusqlite::Connection::open(prod_dir.join("conversation_summaries.db")).unwrap();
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
                    killed NUMERIC NOT NULL DEFAULT 0,
                    app_data_dir TEXT NOT NULL DEFAULT '',
                    raw_summary BLOB
                );",
            )
            .unwrap();
            for row in product_spec["rows"].as_array().unwrap() {
                if let Some(arr) = row.as_array() {
                    conn.execute(
                        "INSERT INTO conversation_summaries VALUES (?1,?2,'',?3,?4,'','',0,0,?5,NULL)",
                        rusqlite::params![
                            arr[0].as_str().unwrap(),
                            arr[1].as_str().unwrap(),
                            arr[2].as_i64().unwrap(),
                            arr[3].as_str().unwrap(),
                            arr[4].as_str().unwrap(),
                        ],
                    )
                    .unwrap();
                } else {
                    let raw_blob = row["rawSummaryHex"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(decode_test_hex);
                    let json_to_sql = |v: &Value, default_int: i64| -> rusqlite::types::Value {
                        if let Some(i) = v.as_i64() {
                            rusqlite::types::Value::Integer(i)
                        } else if let Some(s) = v.as_str() {
                            rusqlite::types::Value::Text(s.to_owned())
                        } else if let Some(b) = v.as_bool() {
                            rusqlite::types::Value::Integer(i64::from(b))
                        } else {
                            rusqlite::types::Value::Integer(default_int)
                        }
                    };
                    conn.execute(
                        "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,'',?6,?7,?8,?9,?10)",
                        rusqlite::params![
                            row["id"].as_str().unwrap(),
                            row["title"].as_str().unwrap_or(""),
                            row["preview"].as_str().unwrap_or(""),
                            json_to_sql(&row["steps"], 0),
                            row["lastModifiedTime"].as_str().unwrap(),
                            row["parentConversationId"].as_str().unwrap_or(""),
                            json_to_sql(&row["nestingDepth"], 0),
                            json_to_sql(&row["killed"], 0),
                            row["appDataDir"].as_str().unwrap_or(""),
                            raw_blob,
                        ],
                    )
                    .unwrap();
                }
            }
        }
        for relative in case["files"].as_array().unwrap() {
            let path = root.join(relative.as_str().unwrap());
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"").unwrap();
        }
        if let Some(text_files) = case["textFiles"].as_object() {
            for (relative, content) in text_files {
                let path = root.join(relative);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, content.as_str().unwrap()).unwrap();
            }
        }
        let outcome = discover_local_sessions(root).unwrap();
        let mut ids: Vec<String> = outcome
            .sessions
            .iter()
            .map(|entry| entry["sessionId"].as_str().unwrap().to_owned())
            .collect();
        ids.sort();
        let expected: Vec<String> = case["expect"]["ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|id| id.as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ids, expected, "{name}");
        assert_eq!(
            outcome.errors.len() as u64,
            case["expect"]["errors"].as_u64().unwrap(),
            "{name}: {:?}",
            outcome.errors
        );
    }
}

#[test]
fn raw_summary_protobuf_classifier_identifies_all_non_main_markers_without_false_positives() {
    use super::main_session_filter::{
        RawSummaryClass, classify_raw_summary, raw_summary_marks_non_main_session,
    };

    // 1) 空或正常顶层主会话（仅携带 root_conversation_id field 6 = "main-1"）不拦截。
    assert_eq!(classify_raw_summary(&[]), RawSummaryClass::Unknown);
    assert_eq!(
        classify_raw_summary(&decode_test_hex("8a010832066d61696e2d31")),
        RawSummaryClass::ExplicitVisibleMain
    );
    assert!(!raw_summary_marks_non_main_session(&[]));
    assert!(!raw_summary_marks_non_main_session(&decode_test_hex(
        "8a010832066d61696e2d31"
    )));
    // 损坏截断字节必须安全容错放行，不 panic 也不误杀。
    assert!(!raw_summary_marks_non_main_session(&[0x8a, 0x01, 0x99]));

    // 2) SourceMetadata (field 12): hide_from_conversation_list=true (field 3=1) 为 HiddenUntilResumed；
    //    tool (field 1)、sidecar (field 2)、NOTICE (field 9=2) 为 PermanentNonMain。
    assert_eq!(
        classify_raw_summary(&decode_test_hex("8a010462021801")),
        RawSummaryClass::HiddenUntilResumed
    );
    assert_eq!(
        classify_raw_summary(&decode_test_hex("8a010462020a00")),
        RawSummaryClass::PermanentNonMain
    );
    assert!(raw_summary_marks_non_main_session(&decode_test_hex(
        "8a010462021200"
    )));
    assert!(raw_summary_marks_non_main_session(&decode_test_hex(
        "8a010462024802"
    )));

    // 3) CortexTrajectoryMetadata: parent_conversation_id (field 5 = "p1"), is_battle_mode_fork (field 16 = 1),
    //    AgentScriptItem (field 4): hidden (field 10 = 1) / subagent (field 12 = 1).
    assert!(raw_summary_marks_non_main_session(&decode_test_hex(
        "8a01042a027031"
    )));
    assert!(raw_summary_marks_non_main_session(&decode_test_hex(
        "8a0103800101"
    )));
    assert!(raw_summary_marks_non_main_session(&decode_test_hex(
        "8a010422025001"
    )));
    assert!(raw_summary_marks_non_main_session(&decode_test_hex(
        "8a010422026001"
    )));
}

#[test]
fn truncated_over_64kib_step0_transcript_avoids_user_prompt_substring_false_positives() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write_summary_db(
        &root.join("antigravity-cli"),
        &[
            (
                "user-large-prompt",
                "讨论系统消息的大提示词主会话",
                2,
                "2026-12-23 12:00:00+00:00",
                "antigravity-cli",
            ),
            (
                "real-large-subagent",
                "超长系统信封派发子代理",
                2,
                "2026-12-23 12:01:00+00:00",
                "antigravity-cli",
            ),
        ],
    );
    touch_conversation(root, "antigravity-cli", "user-large-prompt");
    touch_conversation(root, "antigravity-cli", "real-large-subagent");

    let pad = "x".repeat(80 * 1024);
    let user_logs = root.join("antigravity-cli/brain/user-large-prompt/.system_generated/logs");
    std::fs::create_dir_all(&user_logs).unwrap();
    let user_row = json!({
        "step_index": 0,
        "type": "USER_INPUT",
        "source": "USER",
        "content": format!(
            "请帮我审查这段包含 The following is a <SYSTEM_MESSAGE> not actually sent by the user. 与 \"type\": \"SYSTEM_MESSAGE\" 的日志：{pad}"
        ),
    });
    std::fs::write(
        user_logs.join("transcript.jsonl"),
        format!("{}\n", serde_json::to_string(&user_row).unwrap()),
    )
    .unwrap();

    let sub_logs = root.join("antigravity-cli/brain/real-large-subagent/.system_generated/logs");
    std::fs::create_dir_all(&sub_logs).unwrap();
    let sub_row = json!({
        "step_index": 0,
        "type": "USER_INPUT",
        "content": format!(
            "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n{pad}\n</SYSTEM_MESSAGE>"
        ),
    });
    std::fs::write(
        sub_logs.join("transcript.jsonl"),
        format!("{}\n", serde_json::to_string(&sub_row).unwrap()),
    )
    .unwrap();

    let outcome = discover_local_sessions(root).unwrap();
    let ids: Vec<&str> = outcome
        .sessions
        .iter()
        .map(|e| e["sessionId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["user-large-prompt"]);
}

#[test]
fn read_local_transcript_tail_state_distinguishes_yielded_active_error_partial_and_fallback() {
    let dir = tempfile::tempdir().unwrap();
    let native_id = "3231748b-4dfc-4bf0-b1cb-ec3d076ecf56";
    assert_eq!(
        read_local_transcript_tail_state(dir.path(), native_id),
        TranscriptTailState::Unknown
    );

    let logs = dir
        .path()
        .join("antigravity-cli")
        .join("brain")
        .join(native_id)
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs).unwrap();
    let compact = logs.join("transcript.jsonl");
    let full = logs.join("transcript_full.jsonl");

    // 1) PLANNER_RESPONSE(DONE, tool_calls=[]) => IdleYielded
    std::fs::write(
        &compact,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"已完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    assert_eq!(
        read_local_transcript_tail_state(dir.path(), native_id),
        TranscriptTailState::IdleYielded
    );

    // 2) 带 tool_calls 的 PLANNER_RESPONSE => ActiveOrPending
    std::fs::write(
        &compact,
        r#"{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"run_command"}]}"#,
    )
    .unwrap();
    assert_eq!(
        read_local_transcript_tail_state(dir.path(), native_id),
        TranscriptTailState::ActiveOrPending
    );

    // 3) ERROR_MESSAGE（如 4s EOF 重试中）=> ActiveOrPending
    std::fs::write(
        &compact,
        concat!(
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"ERROR"}"#,
            "\n",
            r#"{"step_index":5,"type":"ERROR_MESSAGE","status":"DONE","error":"EOF"}"#,
            "\n"
        ),
    )
    .unwrap();
    assert_eq!(
        read_local_transcript_tail_state(dir.path(), native_id),
        TranscriptTailState::ActiveOrPending
    );

    // 4) 末尾存在半途未落盘残行 => ActiveOrPending（不得跳过并误用上一条旧 DONE）
    std::fs::write(
        &compact,
        concat!(
            r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧完成"}"#,
            "\n",
            r#"{"step_index":7,"type":"SYSTEM_MESSAGE","status":"DO"#,
        ),
    )
    .unwrap();
    assert_eq!(
        read_local_transcript_tail_state(dir.path(), native_id),
        TranscriptTailState::ActiveOrPending
    );

    // 5) 完整版末行超 256 KiB 但未超 1 MiB 上限时可由扩展窗口直接解析
    std::fs::write(
        &compact,
        r#"{"step_index":8,"type":"PLANNER_RESPONSE","status":"DONE","content":"已收尾"}"#,
    )
    .unwrap();
    let huge = format!(
        r#"{{"step_index":8,"type":"PLANNER_RESPONSE","status":"DONE","content":"{}"}}"#,
        "x".repeat(300 * 1024)
    );
    std::fs::write(&full, huge).unwrap();
    let snap8 = read_local_transcript_tail_snapshot(dir.path(), native_id);
    assert_eq!(snap8.state, TranscriptTailState::IdleYielded);
    assert_eq!(snap8.step_index, Some(8));
    assert!(!snap8.is_advanced_past(Some(snap8.cursor()), None));
    let prev_cursor = TranscriptTailCursor {
        step_index: Some(7),
        file_len: 100,
        mtime_ms: snap8.mtime_ms.saturating_add(60_000),
        is_compact: true,
        from_canonical_watermark: false,
    };
    assert!(
        snap8.is_advanced_past(Some(prev_cursor), None),
        "同文件系统 step_index 严格递增时必须免疫跨时钟偏移"
    );

    // 6) 完整版严格晚于紧凑版且末行超 1 MiB 无法解析时，返回 Unknown 且绝不回退读旧紧凑版的历史 DONE
    let older_time = std::time::SystemTime::now() - std::time::Duration::from_secs(10);
    std::fs::write(
        &compact,
        r#"{"step_index":8,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧完成"}"#,
    )
    .unwrap();
    let compact_file = std::fs::OpenOptions::new()
        .write(true)
        .open(&compact)
        .unwrap();
    compact_file.set_modified(older_time).unwrap();
    drop(compact_file);
    let giant_generic = format!(
        r#"{{"step_index":9,"type":"GENERIC","status":"DONE","content":"{}"}}"#,
        "y".repeat(1200 * 1024)
    );
    std::fs::write(&full, giant_generic).unwrap();
    assert_eq!(
        read_local_transcript_tail_state(dir.path(), native_id),
        TranscriptTailState::Unknown,
        "更新时间戳更晚的完整版单行超上限时，绝不能回退旧紧凑版误报 IdleYielded"
    );

    // 7) Fail-Closed：无基线且无本机起点（如重启后尚未建基线的 WSL 会话）或 mtime_ms=0 时，is_advanced_past 必须返回 false
    assert!(
        !snap8.is_advanced_past(None, None),
        "WSL 无基线时不得放行旧 DONE 造成假空闲"
    );
    let zero_mtime = TranscriptTailSnapshot {
        mtime_ms: 0,
        ..snap8
    };
    assert!(
        !zero_mtime.is_advanced_past(None, Some(1_000)),
        "mtime_ms=0 无法证明推进，不得跳过时间核对"
    );

    // 8) R8-2：同轮 transcript.jsonl 比 transcript_full.jsonl 晚落盘数毫秒时，
    //    基于 local_transcript_mtime_ms（来自 transcript_full.jsonl）的同源水位不得把同一旧轮误判为已推进；
    //    同时同毫秒下 transcript_full.jsonl 已写入 ActiveOrPending 时不得被旧 transcript.jsonl 遮蔽。
    let t_full = std::time::SystemTime::now() - std::time::Duration::from_secs(5);
    let t_compact = t_full + std::time::Duration::from_millis(50);
    std::fs::write(
        &full,
        r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮完整版"}"#,
    )
    .unwrap();
    std::fs::write(
        &compact,
        r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮紧凑版"}"#,
    )
    .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&full)
        .unwrap()
        .set_modified(t_full)
        .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&compact)
        .unwrap()
        .set_modified(t_compact)
        .unwrap();
    let (_, persisted_mtime, persisted_len) =
        find_local_transcript_file(dir.path(), native_id).unwrap();
    let persisted_watermark =
        TranscriptTailCursor::from_canonical_watermark(persisted_mtime, persisted_len);
    let skewed_snap = read_local_transcript_tail_snapshot(dir.path(), native_id);
    assert_eq!(skewed_snap.state, TranscriptTailState::IdleYielded);
    assert!(skewed_snap.is_compact);
    assert!(
        skewed_snap.mtime_ms > persisted_mtime,
        "紧凑版时间戳确实晚于完整版"
    );
    assert!(
        !skewed_snap.is_advanced_past(Some(persisted_watermark), None),
        "同源 canonical 水位比对必须拒绝因 transcript.jsonl 晚落盘导致的旧 DONE 误判"
    );
    // 同毫秒下 full 写入新轮 ActiveOrPending 而 compact 仍停留旧 DONE 时，必须识别为 ActiveOrPending。
    std::fs::write(
        &full,
        concat!(
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮完整版"}"#,
            "\n",
            r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"新轮开始"}"#,
            "\n"
        ),
    )
    .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&full)
        .unwrap()
        .set_modified(t_compact)
        .unwrap();
    let same_ms_active = read_local_transcript_tail_snapshot(dir.path(), native_id);
    assert_eq!(
        same_ms_active.state,
        TranscriptTailState::ActiveOrPending,
        "同毫秒下 transcript_full.jsonl 的新轮 ActiveOrPending 不得被旧 transcript.jsonl 遮蔽"
    );
    // 新轮完成落盘后（full 与 compact 均更新），同源水位比对放行。
    let t_new_full = t_compact + std::time::Duration::from_secs(1);
    let t_new_compact = t_new_full + std::time::Duration::from_millis(50);
    std::fs::write(
        &full,
        r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"新轮完整版"}"#,
    )
    .unwrap();
    std::fs::write(
        &compact,
        r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"新轮紧凑版"}"#,
    )
    .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&full)
        .unwrap()
        .set_modified(t_new_full)
        .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&compact)
        .unwrap()
        .set_modified(t_new_compact)
        .unwrap();
    let advanced_snap = read_local_transcript_tail_snapshot(dir.path(), native_id);
    assert!(
        advanced_snap.is_advanced_past(Some(persisted_watermark), None),
        "新轮完整版推进后，同源水位比对必须放行"
    );

    // 9) R9-1：同毫秒下 transcript_full.jsonl 写入超 1 MiB 尾行（Oversized）而 transcript.jsonl 仍停旧 DONE 时，
    //    必须 Fail-Closed 返回 Unknown，绝不把超限对端的新 canonical 水位贴到旧 IdleYielded 上误判推进。
    let giant_peer = format!(
        r#"{{"step_index":5,"type":"USER_INPUT","status":"DONE","content":"{}"}}"#,
        "z".repeat(1200 * 1024)
    );
    std::fs::write(&full, giant_peer).unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&full)
        .unwrap()
        .set_modified(t_new_compact)
        .unwrap();
    let same_ms_oversized = read_local_transcript_tail_snapshot(dir.path(), native_id);
    assert_eq!(
        same_ms_oversized.state,
        TranscriptTailState::Unknown,
        "同毫秒对端出现超 1 MiB 尾行时必须返回 Unknown，杜绝 Fail-Open"
    );
    assert!(
        !same_ms_oversized.is_advanced_past(Some(persisted_watermark), None),
        "同毫秒超限对端不得误判为已推进"
    );

    // 10) R9-3：confirm_transcript_absent 对不可达根目录必须返回 false，对真实可读且确无文件的目录返回 true。
    let missing_root = dir.path().join("unreachable-wsl-root");
    assert!(
        !confirm_transcript_absent(&missing_root, native_id),
        "不可达根目录（模拟 WSL 停机）不得误判为确认无转录"
    );
    assert!(
        !confirm_transcript_absent(dir.path(), native_id),
        "存在转录文件时 confirm_transcript_absent 必须返回 false"
    );
    assert!(
        confirm_transcript_absent(dir.path(), "absent-native-id"),
        "根目录可读且目标会话确无转录文件时 confirm_transcript_absent 应返回 true"
    );

    // 11) R10-1：更晚或同毫秒的 transcript_full.jsonl 返回 EmptyOrUnreadable（如写入中仅含空白）时，
    //     必须直接 Fail-Closed 返回 Unknown，绝不回退旧 transcript.jsonl 并携带新 canonical 水位误判推进。
    std::fs::write(&full, "   \n  ").unwrap();
    let t_ws_newer = t_new_compact + std::time::Duration::from_secs(1);
    std::fs::OpenOptions::new()
        .write(true)
        .open(&full)
        .unwrap()
        .set_modified(t_ws_newer)
        .unwrap();
    let newer_ws_snap = read_local_transcript_tail_snapshot(dir.path(), native_id);
    assert_eq!(
        newer_ws_snap.state,
        TranscriptTailState::Unknown,
        "更晚的新文件返回 EmptyOrUnreadable 时必须返回 Unknown，不得回退旧 compact 并嫁接新水位"
    );
    std::fs::OpenOptions::new()
        .write(true)
        .open(&full)
        .unwrap()
        .set_modified(t_new_compact)
        .unwrap();
    let same_ms_ws_snap = read_local_transcript_tail_snapshot(dir.path(), native_id);
    assert_eq!(
        same_ms_ws_snap.state,
        TranscriptTailState::Unknown,
        "同毫秒对端返回 EmptyOrUnreadable 时必须返回 Unknown，不得携带新 canonical 长度误判推进"
    );
}

#[test]
fn token_001_parse_local_transcript_does_not_keep_pre_checkpoint_context_usage() {
    let rows = [
        json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T01:00:00Z","content":"大上下文问题"}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-12-06T01:00:05Z","model":"gemini-4-neon","input_tokens":180_000,"cache_read_tokens":50_000,"output_tokens":2_000,"content":"回复"}),
        json!({"type":"CHECKPOINT","step_index":2,"created_at":"2026-12-06T01:00:10Z","status":"DONE"}),
    ];
    let parsed = parse_transcript_jsonl(
        &rows
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
        "cp-ctx-test",
    );
    assert!(
        parsed.token_usage["last"].is_null(),
        "最新 CHECKPOINT 之后尚无新的 PLANNER_RESPONSE 时，不得将压缩前的旧上下文占用写回 tokenUsage.last: {}",
        parsed.token_usage
    );

    let after_cp_rows = [
        rows[0].clone(),
        rows[1].clone(),
        rows[2].clone(),
        json!({"type":"USER_INPUT","step_index":3,"created_at":"2026-12-06T01:01:00Z","content":"压缩后继续"}),
        json!({"type":"PLANNER_RESPONSE","step_index":4,"created_at":"2026-12-06T01:01:05Z","model":"gemini-4-neon","input_tokens":12_000,"cache_read_tokens":3_000,"output_tokens":500,"content":"压缩后回复"}),
    ];
    let parsed_after = parse_transcript_jsonl(
        &after_cp_rows
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
        "cp-ctx-test",
    );
    assert_eq!(parsed_after.token_usage["last"]["totalTokens"], 15_500);

    // 失败/取消的 CHECKPOINT 或缺少 step_index 的异常行不得误清空有效上下文环。
    let failed_cp_rows = [
        rows[0].clone(),
        rows[1].clone(),
        json!({"type":"CHECKPOINT","step_index":2,"created_at":"2026-12-06T01:00:10Z","status":"ERROR"}),
        json!({"type":"CHECKPOINT","created_at":"2026-12-06T01:00:11Z","status":"DONE"}),
    ];
    let parsed_failed = parse_transcript_jsonl(
        &failed_cp_rows
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
        "cp-failed-test",
    );
    assert_eq!(
        parsed_failed.token_usage["last"]["totalTokens"], 232_000,
        "ERROR 状态或缺失 step_index 的 CHECKPOINT 不得误清空压缩前有效上下文占用"
    );
}

#[test]
fn canceled_steps_project_interrupted_status_and_tail_idle_yielded() {
    // 1) 末步为 CANCELED 的 PLANNER_RESPONSE：轮次与未完成工具均还原为 interrupted，尾读识别为 IdleYielded。
    let rows = [
        json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T02:00:00Z","content":"修改两个位置"}),
        json!({
            "type":"PLANNER_RESPONSE",
            "step_index":1,
            "status":"CANCELED",
            "created_at":"2026-12-06T02:00:02Z",
            "model":"gemini-4-neon",
            "tool_calls":[{
                "name":"edit_file",
                "args":{
                    "Path":"/repo/a.rs",
                    "Edits":[
                        {"Target":"old1\n","Replacement":"new1\n"},
                        {"Target":"old2\n","Replacement":"new2\n"}
                    ]
                }
            }]
        }),
    ];
    let text = rows
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    let parsed = parse_transcript_jsonl(&text, "cancel-test");
    assert_eq!(parsed.turns.len(), 1);
    assert_eq!(parsed.turns[0]["status"], "interrupted");
    assert_eq!(parsed.turns[0]["items"][1]["type"], "fileChange");
    assert_eq!(parsed.turns[0]["items"][1]["status"], "interrupted");
    let diff = parsed.turns[0]["items"][1]["changes"][0]["diff"]
        .as_str()
        .unwrap();
    assert!(
        diff.contains("-old1")
            && diff.contains("+new1")
            && diff.contains("-old2")
            && diff.contains("+new2"),
        "{diff}"
    );

    // 2) GENERIC(CANCELED) 后若同轮无后续回复保持 interrupted；有后续 DONE 回复则工具保持 interrupted、轮次恢复 completed。
    let recovered_rows = [
        json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T02:00:00Z","content":"运行命令"}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"2026-12-06T02:00:01Z","tool_calls":[{"name":"run_command","args":{"CommandLine":"rm -rf /tmp/x"}}]}),
        json!({"type":"GENERIC","step_index":2,"status":"CANCELED","source":"MODEL","created_at":"2026-12-06T02:00:02Z","content":"canceled"}),
        json!({"type":"PLANNER_RESPONSE","step_index":3,"status":"DONE","created_at":"2026-12-06T02:00:03Z","content":"已取消该命令"}),
    ];
    let recovered = parse_transcript_jsonl(
        &recovered_rows
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
        "cancel-recover-test",
    );
    assert_eq!(recovered.turns[0]["items"][1]["status"], "interrupted");
    assert_eq!(recovered.turns[0]["status"], "completed");

    // 3) 尾读判定：PLANNER_RESPONSE(CANCELED) => IdleYielded；GENERIC(CANCELED) 仍保守为 ActiveOrPending。
    let dir = tempfile::tempdir().unwrap();
    let logs = dir
        .path()
        .join("antigravity-cli/brain/cancel-tail/.system_generated/logs");
    std::fs::create_dir_all(&logs).unwrap();
    std::fs::write(logs.join("transcript.jsonl"), format!("{text}\n")).unwrap();
    assert_eq!(
        read_local_transcript_tail_state(dir.path(), "cancel-tail"),
        TranscriptTailState::IdleYielded
    );
    let mid_cancel = [
        recovered_rows[0].clone(),
        recovered_rows[1].clone(),
        recovered_rows[2].clone(),
    ]
    .iter()
    .map(ToString::to_string)
    .collect::<Vec<_>>()
    .join("\n");
    std::fs::write(logs.join("transcript.jsonl"), format!("{mid_cancel}\n")).unwrap();
    assert_eq!(
        read_local_transcript_tail_state(dir.path(), "cancel-tail"),
        TranscriptTailState::ActiveOrPending
    );
}

#[test]
fn skill_discovery_supports_singular_agent_dir_versioned_packages_and_summary_frontmatter() {
    let dir = tempfile::tempdir().unwrap();
    let gemini = dir.path().join(".gemini");
    let ws = dir.path().join("repo");

    // 1) 单数 .agent/skills + summary 回退
    let singular = ws.join(".agent/skills/local-audit");
    std::fs::create_dir_all(&singular).unwrap();
    std::fs::write(
        singular.join("SKILL.md"),
        "---\nsummary: 审计工作区配置\n---\nbody\n",
    )
    .unwrap();

    let write_versioned_skills = |pkg: &str, versions: &[(&str, &str)]| {
        for (ver, desc) in versions {
            let p = gemini.join("config/skills").join(pkg).join(ver);
            std::fs::create_dir_all(&p).unwrap();
            std::fs::write(
                p.join("SKILL.md"),
                format!("---\ndescription: {desc}\n---\n"),
            )
            .unwrap();
        }
    };

    // 2) 版本化技能目录：stable 优先于更高 SemVer
    write_versioned_skills(
        "pkg-stable",
        &[
            ("1.0.0", "old"),
            ("2.0.0", "newer"),
            ("stable", "stable release"),
        ],
    );

    // 3) 无 stable 时取最高 SemVer（忽略非 SemVer 子目录，正式版高于预发布版）
    write_versioned_skills(
        "pkg-semver",
        &[
            ("v1.9.0", "older"),
            ("1.10.0-rc.1", "prerelease"),
            ("1.10.0", "highest"),
            ("notes", "not-semver"),
        ],
    );

    let slash = scan_slash_skills(&gemini, None, Some(&ws));
    let by_name: BTreeMap<String, String> = slash
        .iter()
        .map(|row| {
            (
                row["name"].as_str().unwrap_or("").to_owned(),
                row["description"].as_str().unwrap_or("").to_owned(),
            )
        })
        .collect();
    assert_eq!(
        by_name.get("local-audit").map(String::as_str),
        Some("审计工作区配置")
    );
    assert_eq!(
        by_name.get("pkg-stable").map(String::as_str),
        Some("stable release")
    );
    assert_eq!(
        by_name.get("pkg-semver").map(String::as_str),
        Some("highest")
    );
    assert!(!by_name.contains_key("notes"));

    let local = scan_local_skills(&gemini, None).unwrap();
    let local_names: Vec<&str> = local["data"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["name"].as_str())
        .collect();
    assert_eq!(local_names, vec!["pkg-semver", "pkg-stable"]);

    // 4) 超过 128 个子目录时仍能直接命中 stable；前导零数字标识符必须被 SemVer 拒绝，确保 Eq/Ord 一致。
    let crowded = gemini.join("config/skills/pkg-crowded");
    for i in 0..140 {
        let p = crowded.join(format!("a-{i:03}"));
        std::fs::create_dir_all(&p).unwrap();
        std::fs::write(p.join("SKILL.md"), "---\ndescription: noise\n---\n").unwrap();
    }
    let stable_dir = crowded.join("stable");
    std::fs::create_dir_all(&stable_dir).unwrap();
    std::fs::write(
        stable_dir.join("SKILL.md"),
        "---\ndescription: stable-wins\n---\n",
    )
    .unwrap();
    let resolved = resolve_skill_entry_file(&crowded).expect("超过 128 个子项仍必须命中 stable");
    assert!(
        resolved.ends_with(Path::new("stable").join("SKILL.md")),
        "{resolved:?}"
    );
    assert!(
        parse_skill_semver("01.2.3").is_none(),
        "前导零版本号应被拒绝"
    );
    assert!(
        parse_skill_semver("1.0.0-01").is_none(),
        "前导零数字预发布标识应被拒绝"
    );
    assert_eq!(parse_skill_semver("1.0.0-1"), parse_skill_semver("1.0.0-1"));
}

#[test]
fn canceled_planner_response_marks_partial_reasoning_and_message_as_interrupted() {
    let rows = [
        json!({"type":"USER_INPUT","step_index":0,"created_at":"2026-12-06T01:00:00Z","content":"开始"}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"status":"CANCELED","created_at":"2026-12-06T01:00:02Z","thinking":"部分思考","content":"部分输出"}),
    ]
    .iter()
    .map(ToString::to_string)
    .collect::<Vec<_>>()
    .join("\n");
    let parsed = parse_transcript_jsonl(&rows, "cancel-partial-test");
    assert_eq!(parsed.turns[0]["status"], "interrupted");
    let items = parsed.turns[0]["items"].as_array().unwrap();
    assert_eq!(items[1]["type"], "reasoning");
    assert_eq!(
        items[1]["status"], "interrupted",
        "取消态部分思考不得标为 completed"
    );
    assert_eq!(items[2]["type"], "agentMessage");
    assert_eq!(
        items[2]["status"], "interrupted",
        "取消态部分回复不得标为 completed"
    );

    // PLANNER_RESPONSE(CANCELED) 中的 invoke_subagent 与 GENERIC(CANCELED / INTERRUPTED) 取消的 invoke_subagent 均必须标为 interrupted。
    let subagent_cancel_rows = [
        json!({"type":"USER_INPUT","step_index":0,"source":"USER","created_at":"2026-12-06T01:10:00Z","content":"启动代理"}),
        json!({"type":"PLANNER_RESPONSE","step_index":1,"source":"MODEL","status":"CANCELED","created_at":"2026-12-06T01:10:01Z","tool_calls":[{"name":"invoke_subagent","args":{"Role":"审计","TypeName":"research","Prompt":"p"}}]}),
        json!({"type":"USER_INPUT","step_index":2,"source":"USER","created_at":"2026-12-06T01:11:00Z","content":"再次启动代理"}),
        json!({"type":"PLANNER_RESPONSE","step_index":3,"source":"MODEL","status":"DONE","created_at":"2026-12-06T01:11:01Z","tool_calls":[{"name":"invoke_subagent","args":{"Role":"审计2","TypeName":"research","Prompt":"p2"}}]}),
        json!({"type":"GENERIC","step_index":4,"source":"MODEL","status":"CANCELED","created_at":"2026-12-06T01:11:02Z","content":"canceled"}),
        json!({"type":"USER_INPUT","step_index":5,"source":"USER","created_at":"2026-12-06T01:12:00Z","content":"第三次启动代理"}),
        json!({"type":"PLANNER_RESPONSE","step_index":6,"source":"MODEL","status":"DONE","created_at":"2026-12-06T01:12:01Z","tool_calls":[{"name":"invoke_subagent","args":{"Role":"审计3","TypeName":"research","Prompt":"p3"}}]}),
        json!({"type":"GENERIC","step_index":7,"source":"MODEL","status":"INTERRUPTED","created_at":"2026-12-06T01:12:02Z","content":"interrupted"}),
    ]
    .iter()
    .map(ToString::to_string)
    .collect::<Vec<_>>()
    .join("\n");
    let parsed_sub = parse_transcript_jsonl(&subagent_cancel_rows, "cancel-subagent-test");
    assert_eq!(
        parsed_sub.turns[0]["items"][1]["type"],
        "collabAgentToolCall"
    );
    assert_eq!(parsed_sub.turns[0]["items"][1]["status"], "interrupted");
    assert_eq!(
        parsed_sub.turns[0]["items"][1]["displayStatus"],
        "interrupted"
    );
    assert_eq!(
        parsed_sub.turns[1]["items"][1]["type"],
        "collabAgentToolCall"
    );
    assert_eq!(
        parsed_sub.turns[1]["items"][1]["displayStatus"],
        "interrupted"
    );
    assert_eq!(parsed_sub.turns[1]["items"][1]["status"], "interrupted");
    assert_eq!(
        parsed_sub.turns[2]["items"][1]["type"],
        "collabAgentToolCall"
    );
    assert_eq!(
        parsed_sub.turns[2]["items"][1]["displayStatus"],
        "interrupted"
    );
    assert_eq!(parsed_sub.turns[2]["items"][1]["status"], "interrupted");

    // 并行批次包含后台 run_command(RUNNING) + 被取消 edit_file(CANCELED) 时，
    // 共享 TranscriptToolBatch 必须消费 RUNNING 槽位保持游标对齐，不误标后台命令，准确将 edit_file 标为 interrupted。
    let parallel_running_rows = [
        json!({"type":"USER_INPUT","step_index":0,"source":"USER","created_at":"2026-12-06T01:20:00Z","content":"并行执行"}),
        json!({
            "type":"PLANNER_RESPONSE","step_index":1,"source":"MODEL","status":"DONE","created_at":"2026-12-06T01:20:01Z",
            "tool_calls":[
                {"name":"run_command","args":{"CommandLine":"npm run dev"}},
                {"name":"edit_file","args":{"Path":"/repo/a.rs","Target":"old","Replacement":"new"}}
            ]
        }),
        json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"RUNNING","created_at":"2026-12-06T01:20:02Z","content":"background started"}),
        json!({"type":"GENERIC","step_index":3,"source":"MODEL","status":"CANCELED","created_at":"2026-12-06T01:20:03Z","content":"canceled"}),
    ]
    .iter()
    .map(ToString::to_string)
    .collect::<Vec<_>>()
    .join("\n");
    let parsed_parallel = parse_transcript_jsonl(&parallel_running_rows, "parallel-running-test");
    assert_eq!(
        parsed_parallel.turns[0]["items"][1]["type"],
        "commandExecution"
    );
    assert_eq!(
        parsed_parallel.turns[0]["items"][1]["status"], "completed",
        "后台 run_command(RUNNING) 不得被后续槽位的 CANCELED 错位标为 interrupted"
    );
    assert_eq!(parsed_parallel.turns[0]["items"][2]["type"], "fileChange");
    assert_eq!(
        parsed_parallel.turns[0]["items"][2]["status"], "interrupted",
        "槽位 1 被取消的 edit_file 必须准确标为 interrupted"
    );

    // 并行两工具交错 RUNNING -> 终态（且后槽位先于前槽位结束）时，前槽位终态与问答回填不得丢失。
    let q_interleaved = serde_json::to_string(&json!([
        { "question": "交错测试？", "options": ["保留", "丢弃"] }
    ]))
    .unwrap();
    let interleaved_rows = [
        json!({"type":"USER_INPUT","step_index":0,"source":"USER","created_at":"2026-12-06T01:30:00Z","content":"交错执行"}),
        json!({
            "type":"PLANNER_RESPONSE","step_index":1,"source":"MODEL","status":"DONE","created_at":"2026-12-06T01:30:01Z",
            "tool_calls":[
                {"name":"ask_question","args":{"questions": q_interleaved}},
                {"name":"edit_file","args":{"Path":"/repo/b.rs","Target":"a","Replacement":"b"}}
            ]
        }),
        json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"RUNNING","created_at":"2026-12-06T01:30:02Z","content":""}),
        json!({"type":"GENERIC","step_index":3,"source":"MODEL","status":"RUNNING","created_at":"2026-12-06T01:30:03Z","content":""}),
        json!({"type":"GENERIC","step_index":3,"source":"MODEL","status":"CANCELED","created_at":"2026-12-06T01:30:04Z","content":"canceled"}),
        json!({"type":"GENERIC","step_index":2,"source":"MODEL","status":"DONE","created_at":"2026-12-06T01:30:05Z","content":"A1: 1"}),
    ]
    .iter()
    .map(ToString::to_string)
    .collect::<Vec<_>>()
    .join("\n");
    let parsed_interleaved = parse_transcript_jsonl(&interleaved_rows, "interleaved-test");
    assert_eq!(
        parsed_interleaved.turns[0]["items"][1]["questionAnswers"],
        json!([{ "question": "交错测试？", "answer": "保留" }]),
        "后槽位先结束后，前槽位迟到的 DONE 仍须准确回填 ask_question 答案"
    );
    assert_eq!(
        parsed_interleaved.turns[0]["items"][2]["status"],
        "interrupted"
    );

    // find_summary_children 遇到损坏摘要库时必须将 incomplete 置为 true，防止残缺结果写入 15s 缓存。
    let tmp_corrupt = tempfile::tempdir().unwrap();
    let prod_dir = tmp_corrupt.path().join("antigravity-cli");
    std::fs::create_dir_all(&prod_dir).unwrap();
    std::fs::write(
        prod_dir.join("conversation_summaries.db"),
        b"not-a-valid-sqlite-database",
    )
    .unwrap();
    let corrupt_lookup =
        find_summary_children(tmp_corrupt.path(), "11111111-1111-4111-8111-111111111111");
    assert!(
        corrupt_lookup.incomplete,
        "损坏摘要库必须向上传播 incomplete = true"
    );
    assert!(corrupt_lookup.children.is_empty());
}

#[test]
fn local_occupancy_presence_lock_not_bypassed_by_exempt_db_in_earlier_product_dir() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join(".gemini");
    let nid = uuid::Uuid::new_v4().to_string();
    // 在靠前产品目录 `antigravity` 放一个 `.db`（由豁免 PID 握持），
    // 在靠后产品目录 `antigravity-cli` 放一个活跃 `presence/<nid>.lock`：
    // Phase 1 必须优先遍历全部产品目录的 presence.lock，绝不能被前目录的豁免 `.db` 短路漏判。
    let early_conv = gemini_root.join("antigravity").join("conversations");
    let cli_presence = gemini_root.join("antigravity-cli").join("presence");
    std::fs::create_dir_all(&early_conv).unwrap();
    std::fs::create_dir_all(&cli_presence).unwrap();
    let db_path = early_conv.join(format!("{nid}.db"));
    std::fs::write(&db_path, b"dummy").unwrap();
    #[cfg(windows)]
    let mut child = {
        let c = spawn_db_holder_child(&db_path, 20_000);
        let pid = c.id();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let holders = probe_windows_session_db_holders(&gemini_root, &nid)
                .ok()
                .flatten()
                .unwrap_or_default();
            if holders.contains(&pid) {
                break;
            }
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        c
    };
    // 待豁免子进程已确认握有前目录 `.db` 句柄后，再给后目录 `presence/<nid>.lock` 加 OS 排他锁。
    let lock_path = cli_presence.join(format!("{nid}.lock"));
    let lock_holder = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(&lock_path)
        .unwrap();
    lock_holder.lock().unwrap();
    #[cfg(windows)]
    let exempt_pids: Vec<u32> = vec![child.id()];
    #[cfg(not(windows))]
    let exempt_pids: Vec<u32> = Vec::new();

    let mut exempt_map = std::collections::HashMap::new();
    exempt_map.insert(nid.clone(), exempt_pids);
    let detailed = local_session_occupancy_detailed_with_exempt(
        &gemini_root,
        std::slice::from_ref(&nid),
        true,
        &exempt_map,
    );
    let hit = detailed
        .get(&nid)
        .and_then(|v| v.as_ref())
        .expect("跨产品目录的活跃 presence.lock 必须被检测到，不得被前目录豁免 .db 短路");
    assert_eq!(hit.kind, LocalOccupancyKind::PresenceLock);

    lock_holder.unlock().unwrap();
    drop(lock_holder);
    #[cfg(windows)]
    {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[test]
fn wsl_occupancy_python_cmdline_matcher_contract() {
    // 直接从生产内嵌脚本 `WSL_OCCUPANCY_PYTHON_SCRIPT` 抽取 `SHELL_RUNNERS .. def proc_agy_acp_conn_id`，
    // 用真实 Python 解释器校验 `is_agy_acp_cmdline` / `skip_runner_flags` 契约，避免测试与生产脚本漂移。
    let start = WSL_OCCUPANCY_PYTHON_SCRIPT
        .find("SHELL_RUNNERS =")
        .expect("生产脚本应包含 SHELL_RUNNERS 定义");
    let end = WSL_OCCUPANCY_PYTHON_SCRIPT
        .find("def proc_agy_acp_conn_id(")
        .expect("生产脚本应包含 proc_agy_acp_conn_id 定义");
    let extracted = &WSL_OCCUPANCY_PYTHON_SCRIPT[start..end];
    let harness = format!(
        "import json, os\nexe_name = 'antigravity'\n{extracted}\n{}",
        r#"cases = [
    (["agy", "acp"], True),
    (["/opt/custom/antigravity", "acp"], True),
    (["node", "--no-warnings", "/home/u/.local/bin/agy", "acp"], True),
    (["sh", "-e", "/usr/local/bin/agy", "acp"], True),
    (["env", "-u", "FOO", "BAR=1", "node", "--max-old-space-size=4096", "/path/agy", "acp"], True),
    (["python3", "-u", "-W", "ignore", "-Wonce", "/path/agy", "acp"], True),
    (["env", "--", "/usr/bin/agy", "acp"], True),
    (["sh", "-ec", "/path/to/agy acp"], False),
    (["bash", "-c", "agy acp"], False),
    (["node", "-e", 'require("agy"); // acp'], False),
    (["node", "--require", "evil.js", "/path/agy", "acp"], False),
    (["node", "--import=evil.mjs", "/path/agy", "acp"], False),
    (["python3", "-c", 'print("agy acp")'], False),
    (["python3", "-m", "agy", "acp"], False),
    (["env", "-S", "agy acp"], False),
    (["node", "/mcp/server.js"], False),
    (["agy", "--version"], False),
]
failures = []
for argv, expected in cases:
    actual = is_agy_acp_cmdline(argv)
    if actual != expected:
        failures.append({"argv": argv, "expected": expected, "actual": actual})
print(json.dumps(failures))
"#
    );
    let py = if cfg!(windows) { "python" } else { "python3" };
    let output = crate::process::hidden_command(py)
        .args(["-c", &harness])
        .output()
        .expect("运行 Python 校验 WSL 占用脚本命令行匹配契约失败");
    assert!(
        output.status.success(),
        "Python 契约校验执行异常: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let failures: Value =
        serde_json::from_slice(&output.stdout).expect("Python 输出应为 JSON 数组");
    assert_eq!(
        failures,
        json!([]),
        "WSL 命令行匹配契约存在不符用例: {failures}"
    );
}

fn agy_summary_test_ts(secs: u64) -> String {
    chrono::DateTime::from_timestamp(1_797_100_000 + secs as i64, 0)
        .unwrap()
        .to_rfc3339()
}

fn agy_summary_test_uuid(tag: u32, idx: usize) -> String {
    format!("{tag:08x}-0000-4000-8000-{idx:012}")
}

fn create_summary_db_table(db_path: &Path) -> rusqlite::Connection {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    let conn = rusqlite::Connection::open(db_path).unwrap();
    conn.execute(
        "CREATE TABLE IF NOT EXISTS conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            parent_conversation_id TEXT,
            title TEXT,
            preview TEXT,
            last_modified_time TEXT,
            app_data_dir TEXT
        )",
        [],
    )
    .unwrap();
    conn
}

fn touch_summary_child_disk(gemini_root: &Path, product: &str, cid: &str) {
    let conv_dir = gemini_root.join(product).join("conversations");
    std::fs::create_dir_all(&conv_dir).unwrap();
    std::fs::write(conv_dir.join(format!("{cid}.pb")), b"ok").unwrap();
}

fn insert_timed_cli_children(
    gemini_root: &Path,
    conn: &rusqlite::Connection,
    parent_id: &str,
    prefix: &str,
    entries: &[(u64, &str)],
) {
    for &(sec, cid) in entries {
        touch_summary_child_disk(gemini_root, "antigravity-cli", cid);
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
            rusqlite::params![
                cid,
                parent_id,
                format!("{prefix} {sec}"),
                agy_summary_test_ts(sec)
            ],
        )
        .unwrap();
    }
}

#[test]
fn agy_014_find_summary_children_supports_over_64_and_reports_limit_truncation() {
    // 1) 80 个在盘子会话超过历史 LIMIT 64，应全量返回且 incomplete == false。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join(".gemini");
        let parent_id = agy_summary_test_uuid(0x014a, 0);
        let conn = create_summary_db_table(
            &gemini_root
                .join("antigravity-cli")
                .join("conversation_summaries.db"),
        );
        for i in 1..=80usize {
            let cid = agy_summary_test_uuid(0x014a, i);
            touch_summary_child_disk(&gemini_root, "antigravity-cli", &cid);
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
                rusqlite::params![
                    cid,
                    parent_id,
                    format!("WF {i}"),
                    agy_summary_test_ts(i as u64)
                ],
            )
            .unwrap();
        }
        drop(conn);

        let res = find_summary_children(&gemini_root, &parent_id);
        assert!(
            !res.incomplete,
            "80 个在盘子会话不得被 64 截断或误报不完整: {:?}",
            res.incomplete_reason
        );
        assert!(res.incomplete_reason.is_none());
        assert_eq!(res.children.len(), 80);
        assert_eq!(res.children[0].0, agy_summary_test_uuid(0x014a, 80));
        assert_eq!(res.children[79].0, agy_summary_test_uuid(0x014a, 1));
    }

    // 2) 参数化小上限 max_children=3：精确过滤无盘幽灵与跨产品重复行，仅真实超限时报错并保留最新 3 条。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join(".gemini");
        let parent_id = agy_summary_test_uuid(0x014b, 0);
        let c1 = agy_summary_test_uuid(0x014b, 1);
        let c2 = agy_summary_test_uuid(0x014b, 2);
        let c3 = agy_summary_test_uuid(0x014b, 3);
        let c4_newer = agy_summary_test_uuid(0x014b, 4);

        let cli_conn = create_summary_db_table(
            &gemini_root
                .join("antigravity-cli")
                .join("conversation_summaries.db"),
        );
        insert_timed_cli_children(
            &gemini_root,
            &cli_conn,
            &parent_id,
            "CLI",
            &[(10, c1.as_str()), (20, c2.as_str()), (30, c3.as_str())],
        );
        // 插入 3 条无盘幽灵行，均不应计入上限或误报超限。
        for g in 101..=103usize {
            let gid = agy_summary_test_uuid(0x014b, g);
            cli_conn
                .execute(
                    "INSERT INTO conversation_summaries VALUES (?1, ?2, 'Ghost', '', ?3, 'antigravity-cli')",
                    rusqlite::params![gid, parent_id, agy_summary_test_ts(90 + g as u64)],
                )
                .unwrap();
        }
        drop(cli_conn);

        // 另一产品库存在 c2 的跨库重复副本，不应误报超限。
        let app_conn = create_summary_db_table(
            &gemini_root
                .join("antigravity")
                .join("conversation_summaries.db"),
        );
        app_conn
            .execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, 'CLI 20 dup', '', ?3, 'antigravity-cli')",
                rusqlite::params![c2, parent_id, agy_summary_test_ts(25)],
            )
            .unwrap();
        drop(app_conn);

        let exact = find_summary_children_with_limit(&gemini_root, &parent_id, 3);
        assert_eq!(exact.children.len(), 3);
        assert!(
            !exact.incomplete,
            "3 条有效 + 幽灵行 + 跨库重复行不得误报超限: {:?}",
            exact.incomplete_reason
        );
        assert!(exact.incomplete_reason.is_none());

        // 在第二产品库追加第 4 条更新时间戳的在盘子会话：必报 incomplete=true 且保留最新 3 条（置换最旧 c1）。
        touch_summary_child_disk(&gemini_root, "antigravity", &c4_newer);
        let app_conn = create_summary_db_table(
            &gemini_root
                .join("antigravity")
                .join("conversation_summaries.db"),
        );
        app_conn
            .execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, 'Newer 4', '', ?3, 'antigravity')",
                rusqlite::params![c4_newer, parent_id, agy_summary_test_ts(200)],
            )
            .unwrap();
        drop(app_conn);

        let overflow = find_summary_children_with_limit(&gemini_root, &parent_id, 3);
        assert_eq!(overflow.children.len(), 3);
        assert!(
            overflow.incomplete,
            "第 4 条真实在盘子会话必须触发 incomplete"
        );
        let reason = overflow
            .incomplete_reason
            .as_deref()
            .expect("数量超限必须返回清晰中文原因");
        assert!(
            reason.contains("3") && reason.contains("未完整"),
            "原因应包含上限与未完整提示: {reason}"
        );
        let kept_ids: Vec<&str> = overflow
            .children
            .iter()
            .map(|(id, _, _)| id.as_str())
            .collect();
        assert_eq!(
            kept_ids,
            vec![c4_newer.as_str(), c3.as_str(), c2.as_str()],
            "跨产品库超限时应保留全局最新的 3 条"
        );
    }

    // 3) 跨产品库满额后不提前 break：即使第二库首行因跨时区字符串排序靠前但实际时间更旧，
    //    仍须继续扫描并合并已有 ID 的非空标题/较新时间，同时同秒下按 cid 字典序确定性置换。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join(".gemini");
        let parent_id = agy_summary_test_uuid(0x014f, 0);
        let c0_tie = "0000014f-0000-4000-8000-000000000001".to_owned();
        let c1_tie = "0000014f-0000-4000-8000-000000000002".to_owned();
        let c2_blank = "0000014f-0000-4000-8000-000000000003".to_owned();
        let c3_top = "0000014f-0000-4000-8000-000000000004".to_owned();
        let c_tz_older = "0000014f-0000-4000-8000-000000000009".to_owned();

        let cli_conn = create_summary_db_table(
            &gemini_root
                .join("antigravity-cli")
                .join("conversation_summaries.db"),
        );
        for (cid, title, ts) in [
            (&c3_top, "Top 3", "2026-12-12T02:00:30Z"),
            (&c2_blank, "", "2026-12-12T02:00:20Z"),
            (&c1_tie, "Tie 1", "2026-12-12T02:00:10Z"),
        ] {
            touch_summary_child_disk(&gemini_root, "antigravity-cli", cid);
            cli_conn
                .execute(
                    "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
                    rusqlite::params![cid, parent_id, title, ts],
                )
                .unwrap();
        }
        drop(cli_conn);

        let app_conn = create_summary_db_table(
            &gemini_root
                .join("antigravity")
                .join("conversation_summaries.db"),
        );
        // 首行 +08:00 字符串大于 02:00:35Z，在 SQLite DESC 中排最前，但实际 UTC=02:00:09Z 比 c1_tie 旧；
        // 若满额后提前 break，将丢失后续对 c3_top 的时间更新、对 c2_blank 的标题补全与同秒 c0_tie 的确定性置换。
        for (cid, title, ts, owner) in [
            (
                &c_tz_older,
                "Older TZ",
                "2026-12-12T10:00:09+08:00",
                "antigravity",
            ),
            (
                &c3_top,
                "Top 3 Updated",
                "2026-12-12T02:00:35Z",
                "antigravity-cli",
            ),
            (&c0_tie, "Tie Winner", "2026-12-12T02:00:10Z", "antigravity"),
            (
                &c2_blank,
                "Recovered Title",
                "2026-12-12T02:00:05Z",
                "antigravity-cli",
            ),
        ] {
            touch_summary_child_disk(&gemini_root, owner, cid);
            app_conn
                .execute(
                    "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, ?5)",
                    rusqlite::params![cid, parent_id, title, ts, owner],
                )
                .unwrap();
        }
        drop(app_conn);

        let res = find_summary_children_with_limit(&gemini_root, &parent_id, 3);
        assert!(res.incomplete);
        assert_eq!(res.children.len(), 3);
        let ids: Vec<&str> = res.children.iter().map(|(id, _, _)| id.as_str()).collect();
        assert_eq!(
            ids,
            vec![c3_top.as_str(), c2_blank.as_str(), c0_tie.as_str()],
            "同秒下字典序更小的 c0_tie 应确定性置换 c1_tie"
        );
        assert_eq!(res.children[0].1, "Top 3 Updated");
        assert_eq!(
            res.children[1].1, "Recovered Title",
            "满额后不提前 break，应合并补全已有 ID 的非空标题"
        );
    }
}

fn run_wsl_summary_children_script_in_temp_home(
    fake_home: &Path,
    parent_id: &str,
    max_count: usize,
    max_depth: usize,
) -> (Value, WslSummaryChildrenResult) {
    let py = if cfg!(windows) { "python" } else { "python3" };
    let mut child = crate::process::hidden_command(py)
        .args([
            "-c",
            &WSL_SUMMARY_CHILDREN_SCRIPT.bootstrap(),
            parent_id,
            &max_count.to_string(),
            &max_depth.to_string(),
        ])
        .env("HOME", fake_home)
        .env("USERPROFILE", fake_home)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("启动 Python 执行生产 WSL_SUMMARY_CHILDREN_SCRIPT 失败");
    {
        use std::io::Write as _;
        let mut stdin = child.stdin.take().unwrap();
        stdin
            .write_all(&WSL_SUMMARY_CHILDREN_SCRIPT.encode_payload(b""))
            .unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "WSL_SUMMARY_CHILDREN_SCRIPT 执行失败: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let raw: Value = serde_json::from_slice(&output.stdout).expect("脚本输出应为合法 JSON");
    let parsed = parse_wsl_summary_children_output(&output.stdout, max_count, max_depth)
        .expect("parse_wsl_summary_children_output 应成功解析生产脚本输出");
    (raw, parsed)
}

#[test]
fn agy_014_wsl_summary_children_script_and_parser_cover_over_64_and_guardrails() {
    assert_eq!(WSL_SUMMARY_CHILDREN_MAX_BYTES, 4 * 1024 * 1024);

    // 1) 70 个在盘子会话在默认 2048/16 护栏下全量返回且不标记不完整。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join(".gemini");
        let parent_id = agy_summary_test_uuid(0x014c, 0);
        let conn = create_summary_db_table(
            &gemini_root
                .join("antigravity-cli")
                .join("conversation_summaries.db"),
        );
        for i in 1..=70usize {
            let cid = agy_summary_test_uuid(0x014c, i);
            touch_summary_child_disk(&gemini_root, "antigravity-cli", &cid);
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
                rusqlite::params![
                    cid,
                    parent_id,
                    format!("WSL WF {i}"),
                    agy_summary_test_ts(i as u64)
                ],
            )
            .unwrap();
        }
        drop(conn);

        let (raw, parsed) = run_wsl_summary_children_script_in_temp_home(
            dir.path(),
            &parent_id,
            super::super::subagents::MAX_DESCENDANT_COUNT,
            super::super::subagents::MAX_DESCENDANT_DEPTH,
        );
        assert_eq!(raw["incomplete"], false);
        assert_eq!(raw["truncatedByCount"], false);
        assert_eq!(raw["truncatedByDepth"], false);
        assert!(!parsed.incomplete);
        assert!(parsed.incomplete_reason.is_none());
        assert_eq!(parsed.tree.get(&parent_id).map(Vec::len), Some(70));
    }

    // 2) 参数化小上限 max_count=3, max_depth=4：
    //    先测恰好 3 条 + 幽灵 + 跨库重复不误报；再挂 1 条在盘嵌套孙节点（第 4 条），必报 truncatedByCount。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join(".gemini");
        let parent_id = agy_summary_test_uuid(0x014d, 0);
        let c1 = agy_summary_test_uuid(0x014d, 1);
        let c2 = agy_summary_test_uuid(0x014d, 2);
        let c3 = agy_summary_test_uuid(0x014d, 3);
        let g3 = agy_summary_test_uuid(0x014d, 4);
        let ghost = agy_summary_test_uuid(0x014d, 99);

        let cli_conn = create_summary_db_table(
            &gemini_root
                .join("antigravity-cli")
                .join("conversation_summaries.db"),
        );
        insert_timed_cli_children(
            &gemini_root,
            &cli_conn,
            &parent_id,
            "W",
            &[(10, c1.as_str()), (20, c2.as_str()), (30, c3.as_str())],
        );
        cli_conn
            .execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, 'Ghost', '', ?3, 'antigravity-cli')",
                rusqlite::params![ghost, parent_id, agy_summary_test_ts(80)],
            )
            .unwrap();
        drop(cli_conn);

        let app_conn = create_summary_db_table(
            &gemini_root
                .join("antigravity")
                .join("conversation_summaries.db"),
        );
        app_conn
            .execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, 'Dup C2', '', ?3, 'antigravity-cli')",
                rusqlite::params![c2, parent_id, agy_summary_test_ts(22)],
            )
            .unwrap();
        drop(app_conn);

        let (raw_ok, parsed_ok) =
            run_wsl_summary_children_script_in_temp_home(dir.path(), &parent_id, 3, 4);
        assert_eq!(raw_ok["incomplete"], false);
        assert!(!parsed_ok.incomplete);
        assert_eq!(parsed_ok.tree.get(&parent_id).map(Vec::len), Some(3));

        // 挂载第 4 个真实在盘节点到 c3 下：即使 total 已达 3，队列中的 c3 仍须检测出溢出子节点。
        touch_summary_child_disk(&gemini_root, "antigravity-cli", &g3);
        let cli_conn = create_summary_db_table(
            &gemini_root
                .join("antigravity-cli")
                .join("conversation_summaries.db"),
        );
        cli_conn
            .execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, 'Nested 4th', '', ?3, 'antigravity-cli')",
                rusqlite::params![g3, c3, agy_summary_test_ts(40)],
            )
            .unwrap();
        drop(cli_conn);

        let (raw_over, parsed_over) =
            run_wsl_summary_children_script_in_temp_home(dir.path(), &parent_id, 3, 4);
        assert_eq!(raw_over["incomplete"], true);
        assert_eq!(raw_over["truncatedByCount"], true);
        assert_eq!(raw_over["truncatedByDepth"], false);
        assert!(parsed_over.incomplete);
        let reason = parsed_over
            .incomplete_reason
            .as_deref()
            .expect("WSL 数量截断必须产出原因");
        assert!(reason.contains("3") && reason.contains("未完整"));
    }

    // 3) 参数化深度 max_depth=2 与共享浅层节点验证。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join(".gemini");
        let parent_id = agy_summary_test_uuid(0x014e, 0);
        let c1 = agy_summary_test_uuid(0x014e, 1);
        let g1 = agy_summary_test_uuid(0x014e, 2);
        let gg1 = agy_summary_test_uuid(0x014e, 3);
        for cid in [&c1, &g1] {
            touch_summary_child_disk(&gemini_root, "antigravity-cli", cid);
        }
        let conn = create_summary_db_table(
            &gemini_root
                .join("antigravity-cli")
                .join("conversation_summaries.db"),
        );
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, 'L1', '', ?3, 'antigravity-cli')",
            rusqlite::params![c1, parent_id, agy_summary_test_ts(10)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, 'L2', '', ?3, 'antigravity-cli')",
            rusqlite::params![g1, c1, agy_summary_test_ts(20)],
        )
        .unwrap();
        drop(conn);

        let (raw_exact, parsed_exact) =
            run_wsl_summary_children_script_in_temp_home(dir.path(), &parent_id, 16, 2);
        assert_eq!(raw_exact["incomplete"], false);
        assert!(!parsed_exact.incomplete);

        // 追加第 3 层真实在盘节点 gg1：max_depth=2 必须置 truncatedByDepth=true。
        touch_summary_child_disk(&gemini_root, "antigravity-cli", &gg1);
        let conn = create_summary_db_table(
            &gemini_root
                .join("antigravity-cli")
                .join("conversation_summaries.db"),
        );
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, 'L3', '', ?3, 'antigravity-cli')",
            rusqlite::params![gg1, g1, agy_summary_test_ts(30)],
        )
        .unwrap();
        drop(conn);

        let (raw_deep, parsed_deep) =
            run_wsl_summary_children_script_in_temp_home(dir.path(), &parent_id, 16, 2);
        assert_eq!(raw_deep["incomplete"], true);
        assert_eq!(raw_deep["truncatedByDepth"], true);
        assert!(parsed_deep.incomplete);
        let reason = parsed_deep
            .incomplete_reason
            .as_deref()
            .expect("WSL 深度截断必须产出原因");
        assert!(reason.contains("2") && reason.contains("深度"));
    }

    // 3.5) WSL 跨产品库满额后不提前 break：命中 new_in_conn >= remaining 后仍继续扫描并补全 found 中已有条目的标题。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join(".gemini");
        let parent_id = agy_summary_test_uuid(0x0150, 0);
        let c1 = agy_summary_test_uuid(0x0150, 1);
        let c2 = agy_summary_test_uuid(0x0150, 2);
        let x1 = agy_summary_test_uuid(0x0150, 3);
        let x2 = agy_summary_test_uuid(0x0150, 4);
        let x3 = agy_summary_test_uuid(0x0150, 5);

        let cli_conn = create_summary_db_table(
            &gemini_root
                .join("antigravity-cli")
                .join("conversation_summaries.db"),
        );
        for (cid, title, sec) in [(&c1, "", 40u64), (&c2, "C2", 30u64)] {
            touch_summary_child_disk(&gemini_root, "antigravity-cli", cid);
            cli_conn
                .execute(
                    "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
                    rusqlite::params![cid, parent_id, title, agy_summary_test_ts(sec)],
                )
                .unwrap();
        }
        drop(cli_conn);

        let app_conn = create_summary_db_table(
            &gemini_root
                .join("antigravity")
                .join("conversation_summaries.db"),
        );
        for (cid, title, sec, owner) in [
            (&x1, "X1", 25u64, "antigravity"),
            (&x2, "X2", 22u64, "antigravity"),
            (&x3, "X3", 15u64, "antigravity"),
            (&c1, "WSL Merged Title", 10u64, "antigravity-cli"),
        ] {
            touch_summary_child_disk(&gemini_root, owner, cid);
            app_conn
                .execute(
                    "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, ?5)",
                    rusqlite::params![cid, parent_id, title, agy_summary_test_ts(sec), owner],
                )
                .unwrap();
        }
        drop(app_conn);

        let (raw_merge, parsed_merge) =
            run_wsl_summary_children_script_in_temp_home(dir.path(), &parent_id, 2, 4);
        assert_eq!(raw_merge["incomplete"], true);
        assert_eq!(raw_merge["truncatedByCount"], true);
        assert!(parsed_merge.incomplete);
        let list = parsed_merge.tree.get(&parent_id).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].0, c1);
        assert_eq!(
            list[0].1, "WSL Merged Title",
            "WSL 满额后不得提前 break，后续行应补全 found 中已有条目的非空标题"
        );
    }

    // 3.6) WSL 混用 +08:00 与 Z 时区且触发 max_count=2：按解析后的 UTC 毫秒与 cid 升序精确保留全局最新 2 条。
    {
        let dir = tempfile::tempdir().unwrap();
        let gemini_root = dir.path().join(".gemini");
        let parent_id = agy_summary_test_uuid(0x0151, 0);
        let c_tz_old_1 = "00000151-0000-4000-8000-000000000008".to_owned();
        let c_tz_old_2 = "00000151-0000-4000-8000-000000000009".to_owned();
        let c_utc_tie_a = "00000151-0000-4000-8000-000000000001".to_owned();
        let c_utc_tie_b = "00000151-0000-4000-8000-000000000002".to_owned();
        let c_utc_latest = "00000151-0000-4000-8000-000000000003".to_owned();

        let conn = create_summary_db_table(
            &gemini_root
                .join("antigravity-cli")
                .join("conversation_summaries.db"),
        );
        // 两条 +08:00 字符串在 SQLite DESC 排最前，但实际 UTC (02:00:01Z / 02:00:02Z) 均晚于 03:00Z/04:00Z 更早；
        // 必须保留 UTC 最新的 c_utc_latest (04:00Z) 与同毫秒字典序更小的 c_utc_tie_a (03:00Z)。
        for (cid, title, lmt) in [
            (&c_tz_old_1, "TZ Old 1", "2026-12-12T10:00:01+08:00"),
            (&c_tz_old_2, "TZ Old 2", "2026-12-12T10:00:02+08:00"),
            (&c_utc_tie_b, "UTC Tie B", "2026-12-12T03:00:00Z"),
            (&c_utc_tie_a, "UTC Tie A", "2026-12-12T11:00:00+08:00"),
            (&c_utc_latest, "UTC Latest", "2026-12-12T04:00:00Z"),
        ] {
            touch_summary_child_disk(&gemini_root, "antigravity-cli", cid);
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, '', ?4, 'antigravity-cli')",
                rusqlite::params![cid, parent_id, title, lmt],
            )
            .unwrap();
        }
        drop(conn);

        let (raw_tz, parsed_tz) =
            run_wsl_summary_children_script_in_temp_home(dir.path(), &parent_id, 2, 4);
        assert_eq!(raw_tz["incomplete"], true);
        assert_eq!(raw_tz["truncatedByCount"], true);
        assert!(parsed_tz.incomplete);
        let list = parsed_tz.tree.get(&parent_id).unwrap();
        let ids: Vec<&str> = list.iter().map(|(id, _, _)| id.as_str()).collect();
        assert_eq!(
            ids,
            vec![c_utc_latest.as_str(), c_utc_tie_a.as_str()],
            "WSL 混用 +08:00 与 Z 时区超限时必须按 UTC 毫秒降序、同毫秒 cid 升序精确保留 Top-2"
        );
    }

    // 4) 纯 Rust 解析器全部分支校验（同时触发数量+深度、rawScanOverflow、仅读异常、非法 JSON）。
    let both = parse_wsl_summary_children_output(
        br#"{"children":{},"incomplete":true,"truncatedByCount":true,"truncatedByDepth":true,"rawScanOverflow":false,"hadReadError":false}"#,
        2048,
        16,
    )
    .unwrap();
    assert!(both.incomplete);
    let both_reason = both.incomplete_reason.unwrap();
    assert!(both_reason.contains("2048") && both_reason.contains("16"));

    let raw_overflow = parse_wsl_summary_children_output(
        br#"{"children":{},"incomplete":true,"truncatedByCount":false,"truncatedByDepth":false,"rawScanOverflow":true,"hadReadError":false}"#,
        2048,
        16,
    )
    .unwrap();
    assert!(raw_overflow.incomplete);
    assert!(
        raw_overflow
            .incomplete_reason
            .as_deref()
            .is_some_and(|s| s.contains("候选记录超过安全扫描上限")),
        "rawScanOverflow 应映射到与本机对称的中文原因: {:?}",
        raw_overflow.incomplete_reason
    );

    let read_err = parse_wsl_summary_children_output(
        br#"{"children":{},"incomplete":true,"truncatedByCount":false,"truncatedByDepth":false,"rawScanOverflow":false,"hadReadError":true}"#,
        2048,
        16,
    )
    .unwrap();
    assert!(read_err.incomplete);
    assert!(
        read_err
            .incomplete_reason
            .as_deref()
            .is_some_and(|s| s.contains("不可读"))
    );

    assert!(parse_wsl_summary_children_output(b"{not-json", 2048, 16).is_none());
}

#[test]
fn extract_native_external_media_decodes_file_uri_and_blocks_traversal() {
    let native_id = "11111111-2222-4333-8444-555555555555";
    let entry = json!({
        "media": [
            {
                "mime_type": "image/png",
                "uri": format!("file:///C:/Users/demo/.gemini/antigravity-cli/brain/{native_id}/.user_uploaded/%E6%88%AA%E5%9B%BE%201.png")
            },
            {
                "mime_type": "image/png",
                "uri": format!("FILE:///tmp/brain/{native_id}/.user_uploaded/%2e%2e%2fsecret.png")
            },
            {
                "mime_type": "image/png",
                "uri": format!("file:///tmp/brain/{native_id}/.user_uploaded/%2e%2e")
            },
            {
                "mime_type": "image/png",
                "uri": format!("file:///tmp/brain/{native_id}/.user_uploaded/bad%00.png")
            },
            {
                "mime_type": "image/png",
                "uri": format!("file:///tmp/brain/{native_id}/.user_uploaded/bad%ZZ.png")
            },
            {
                "mime_type": "image/png",
                "uri": format!("file:///tmp/brain/{native_id}/.user_uploaded/%FF%FE.png")
            },
            {
                "mime_type": "image/png",
                "uri": format!("/tmp/brain/{native_id}/.user_uploaded/100%done.png")
            }
        ]
    });
    let extracted = extract_native_external_media(&entry, native_id);
    let names: Vec<&str> = extracted
        .iter()
        .map(|item| item["fileName"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(
        names,
        vec!["截图 1.png", "", "", "", "", "", "100%done.png"]
    );
}

#[test]
fn planner_response_places_reply_before_tool_calls_and_preserves_batch_slot_backfill() {
    let parsed = parse_rows(
        &[
            json!({
                "type": "USER_INPUT",
                "step_index": 0,
                "created_at": "2026-12-22T20:00:00Z",
                "content": "/goal 核查版本变更",
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "source": "MODEL",
                "status": "DONE",
                "step_index": 1,
                "created_at": "2026-12-22T20:00:02Z",
                "thinking": "先说明检查范围再读取并发问",
                "content": "我先读取配置并确认细节。\n<!-- GOAL_COMPLETE -->",
                "tool_calls": [
                    { "name": "read_file", "args": { "Path": "/E:/code/repo/CHANGELOG.md" } },
                    {
                        "name": "ask_question",
                        "args": {
                            "questions": [
                                {
                                    "question": "是否同步修复？",
                                    "options": ["是", "否"]
                                }
                            ]
                        }
                    }
                ],
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "status": "DONE",
                "step_index": 2,
                "content": "文件内容",
            }),
            json!({
                "type": "GENERIC",
                "source": "MODEL",
                "status": "DONE",
                "step_index": 3,
                "content": "User answered questions:\n- 是否同步修复？: 是",
            }),
        ],
        "sess-reply-tool-order",
    );
    let items = parsed.turns[0]["items"].as_array().unwrap();
    let summary: Vec<(&str, &str)> = items
        .iter()
        .map(|it| {
            (
                it["type"].as_str().unwrap_or(""),
                it["id"].as_str().unwrap_or(""),
            )
        })
        .collect();
    assert_eq!(
        summary,
        vec![
            ("userMessage", "agy-local-user-0"),
            ("reasoning", "agy-local-thought-1"),
            ("agentMessage", "agy-local-msg-1"),
            ("dynamicToolCall", "agy-local-tool-1-0"),
            ("dynamicToolCall", "agy-local-tool-1-1"),
            ("goalCompleted", "agy-local-goal-1"),
        ],
        "单步同时携带思考、文本回复与工具调用时，必须按 reasoning -> agentMessage -> tool_calls -> goalCompleted 顺序落位"
    );
    assert_eq!(items[2]["text"], "我先读取配置并确认细节。");
    assert_eq!(
        items[4]["questionAnswers"][0]["answers"],
        json!(["是"]),
        "agentMessage 前置后，后续 GENERIC 槽位游标仍须精确回填 ask_question 答案"
    );
}

#[test]
fn call_mcp_tool_local_transcript_projects_to_mcp_tool_call() {
    let compact = project_local_tool_call(
        3,
        0,
        &json!({
            "name": "call_mcp_tool",
            "args": {
                "ServerName": "\"cua-driver\"",
                "ToolName": "\"get_browser_state\"",
                "Arguments": "{}"
            }
        }),
        false,
        "completed",
    )
    .expect("紧凑转录 call_mcp_tool 应投影成功");
    assert_eq!(compact["type"], "mcpToolCall");
    assert_eq!(compact["source"], "antigravity");
    assert_eq!(compact["server"], "cua-driver");
    assert_eq!(compact["tool"], "get_browser_state");

    let full = project_local_tool_call(
        4,
        1,
        &json!({
            "name": "call_mcp_tool",
            "args": {
                "server_name": "fastsh",
                "tool_name": "run_batch"
            }
        }),
        false,
        "completed",
    )
    .expect("完整转录 call_mcp_tool 应投影成功");
    assert_eq!(full["type"], "mcpToolCall");
    assert_eq!(full["server"], "fastsh");
    assert_eq!(full["tool"], "run_batch");
}
