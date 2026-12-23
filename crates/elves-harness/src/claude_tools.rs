//! Claude 原生工具调用投影。
//!
//! 用户要求远程会话兼容 Claude 实例的会话格式，而不是把所有工具都显示成“动态工具”：
//! - 命令、文件修改、网页搜索和 MCP 工具复用网页已有的 Codex 条目类型及渲染；
//! - 任务清单工具（TaskCreate / TaskUpdate / TodoWrite）合成为轮次计划，不逐条显示卡片；
//! - 其余原生工具保留通用卡片并标记 `source: "claude"`，由网页 `claudeToolPresentation` 按工具名显示摘要。
//!
//! 结构化补丁、后台任务 ID、任务 ID 由连接端 `claude_shared.py` 的 `native_tool_result` 精简后转发，
//! 两侧字段需同步核对。

use elves_protocol_types::{ItemMut, ItemRef, TurnMut, TurnRef};
use serde_json::{Value, json};
use std::collections::HashMap;

/// 由轮次计划接管、不单独显示卡片的原生任务清单工具。
const PLAN_TOOLS: [&str; 3] = ["TaskCreate", "TaskUpdate", "TodoWrite"];

/// 原生 tool_use 投影为网页条目；任务清单工具返回 None，由 [`observe_plan_call`] 记入轮次计划。
pub(super) fn tool_item(block: &Value) -> Option<Value> {
    let id = &block["id"];
    let input = &block["input"];
    let name = block["name"].as_str().unwrap_or_default();
    let item = match name {
        "Agent" | "Task" => json!({"id":id,"type":"collabAgentToolCall","tool":"spawn_agent",
            "displayName":input["description"],"arguments":input,"status":"inProgress","contentItems":[]}),
        "Bash" => json!({"id":id,"type":"commandExecution","source":"claude","tool":name,
            "command":input["command"].as_str().unwrap_or_default(),"commandActions":[],
            "description":input["description"],"background":input["run_in_background"] == true,
            "status":"inProgress","aggregatedOutput":"","exitCode":null}),
        "Edit" | "MultiEdit" | "Write" => {
            // Write 在结果返回前无法区分新建或覆盖：先按新建记录全文，结果确认覆盖时改用原生结构化补丁。
            let (kind, diff) = if name == "Write" {
                (
                    json!({"type":"add"}),
                    input["content"].as_str().unwrap_or_default(),
                )
            } else {
                (json!({"type":"update","move_path":null}), "")
            };
            json!({"id":id,"type":"fileChange","source":"claude","tool":name,"status":"inProgress",
                "changes":[{"path":input["file_path"].as_str().unwrap_or_default(),"kind":kind,"diff":diff}]})
        }
        "WebSearch" => {
            let query = input["query"].as_str().unwrap_or_default();
            json!({"id":id,"type":"webSearch","source":"claude","tool":name,"query":query,
                "action":{"type":"search","query":query},"status":"inProgress","contentItems":[]})
        }
        // 计划模式提交的计划按 Markdown 计划正文展示；没有计划正文的版本保留通用卡片。
        "ExitPlanMode"
            if input["plan"]
                .as_str()
                .is_some_and(|plan| !plan.trim().is_empty()) =>
        {
            json!({"id":id,"type":"plan","source":"claude","tool":name,"text":input["plan"],
                "status":"inProgress"})
        }
        name if PLAN_TOOLS.contains(&name) => return None,
        name => match name
            .strip_prefix("mcp__")
            .and_then(|rest| rest.split_once("__"))
        {
            Some((server, tool)) if !server.is_empty() && !tool.is_empty() => {
                let mut mcp_item = json!({"id":id,"type":"mcpToolCall","source":"claude","server":server,"tool":tool,
                    "arguments":input,"status":"inProgress","result":null});
                crate::elves_cmd_projection::upgrade_mcp_item_if_elves_cmd(&mut mcp_item);
                mcp_item
            }
            _ => json!({"id":id,"type":"dynamicToolCall","source":"claude","tool":name,
                "arguments":input,"status":"inProgress","contentItems":[]}),
        },
    };
    Some(item)
}

/// 原生 tool_result 写回对应条目。`frame` 是整条原生 user 记录；连接端只在其中恰有一个工具结果时附带
/// `nativeToolResult`，并以 `toolUseId` 标明归属。
pub(super) fn apply_result(item: &mut Value, block: &Value, frame: &Value) {
    let native =
        Some(&frame["nativeToolResult"]).filter(|meta| meta["toolUseId"] == block["tool_use_id"]);
    let failed = block["is_error"] == true;
    let interrupted = native.is_some_and(|meta| meta["interrupted"] == true);
    let parts = result_parts(&block["content"]);
    item["status"] = json!(if interrupted {
        "interrupted"
    } else if failed {
        "failed"
    } else {
        "completed"
    });
    match item["type"].as_str() {
        Some("commandExecution") => {
            let text = elves_core::join_json_text_parts(&parts);
            if item.get("elvesCmdTool").is_some_and(Value::is_string) {
                let (clean_body, parsed_code) =
                    crate::elves_cmd_projection::parse_elves_cmd_result_text(&text, failed);
                item["aggregatedOutput"] = json!(clean_body);
                item["exitCode"] = match parsed_code {
                    Some(c) => json!(c),
                    None if !failed && !interrupted => json!(0),
                    None => Value::Null,
                };
                if parsed_code.is_some_and(|c| c != 0) && !interrupted {
                    item["status"] = json!("failed");
                }
                return;
            }
            // 原生失败命令的结果以“Exit code N”开头；拆出退出码，正文只保留实际输出。
            let (code, output) = if failed {
                split_exit_code(&text)
            } else {
                (None, text.as_str())
            };
            item["aggregatedOutput"] = json!(output);
            let background = native.and_then(|meta| meta["backgroundTaskId"].as_str());
            item["exitCode"] = match code {
                Some(code) => json!(code),
                // 转入后台的命令只是启动成功，尚无退出码；后台结束由任务通知更新。
                None if !failed && !interrupted && background.is_none() => json!(0),
                None => Value::Null,
            };
            if let Some(task) = background {
                item["backgroundTaskId"] = json!(task);
                // 已转入后台：结束状态由任务通知写回（notification_turn），会话离线时改为未知（settle_background）。
                if item["backgroundStatus"].is_null() {
                    item["backgroundStatus"] = json!("running");
                }
            }
        }
        Some("fileChange") if failed || interrupted => {
            // 修改未落盘（拒绝、报错或中断）：改为通用失败卡片保留原生原文，不计入本轮已编辑文件。
            let path = item["changes"][0]["path"].clone();
            *item = json!({"id":item["id"],"type":"dynamicToolCall","source":"claude","tool":item["tool"],
                "arguments":{"file_path":path},"status":item["status"],"contentItems":parts});
        }
        Some("fileChange") => {
            let change = &mut item["changes"][0];
            match native.filter(|meta| meta["fileChange"].is_string()) {
                Some(meta) => {
                    if let Some(path) = meta["filePath"].as_str() {
                        change["path"] = json!(path);
                    }
                    if meta["fileChange"] == "create" && change["kind"]["type"] == "add" {
                        // 新建文件沿用 Write 输入全文作为新增内容，与 Codex 新增文件记录一致。
                    } else {
                        change["kind"] = json!({"type":"update","move_path":null});
                        change["diff"] = json!(unified_diff(&meta["structuredPatch"]));
                    }
                }
                // 缺少原生补丁元数据时无法确认是否新建，不把覆盖误报为新增，也不伪造差异。
                None => {
                    change["kind"] = json!({"type":"update","move_path":null});
                    change["diff"] = json!("");
                }
            }
        }
        Some("mcpToolCall") => item["result"] = json!({"content":parts,"isError":failed}),
        Some("plan") => {}
        _ => {
            item["contentItems"] = json!(parts);
            // 用户要求经远程会话发出的回复在正文中可见：AskUserQuestion 的原生回答（按题目顺序，未作答为 null，
            // 截图已由连接端转为图片）随条目下发，网页据此在原位置显示问答气泡，而不是只留在折叠的工具分组里。
            if item["tool"] == "AskUserQuestion"
                && let Some(answers) = native
                    .map(|meta| &meta["questionAnswers"])
                    .filter(|answers| answers.is_array())
            {
                item["questionAnswers"] = answers.clone();
            }
        }
    }
}

fn write_command_result(item: &mut Value, status: &str, summary: &str) {
    item["backgroundStatus"] = json!(status);
    if !summary.is_empty() {
        // 终态不再单占正文；原生摘要（尤其是失败原因）留在原命令上，不覆盖命令输出。
        item["backgroundSummary"] = json!(summary);
    }
    let code = summary
        .trim_end()
        .rsplit_once("exit code ")
        .and_then(|(_, rest)| {
            let rest = rest.trim_end_matches('.');
            rest.strip_suffix(')').unwrap_or(rest).parse::<i64>().ok()
        });
    if let Some(code) = code {
        item["exitCode"] = json!(code);
    }
    match status {
        "failed" => item["status"] = json!("failed"),
        "killed" | "stopped" | "canceled" | "cancelled" => item["status"] = json!("interrupted"),
        "completed" if code.is_some_and(|code| code != 0) => {
            item["status"] = json!("failed");
            item["backgroundStatus"] = json!("failed");
        }
        "completed" => item["status"] = json!("completed"),
        _ => {}
    }
}

/// SDK 的 system/task_notification 只更新相同任务和调用的原命令，绝不以它创建轮次或续跑事件。
pub(super) fn apply_command_receipts(turns: &mut [Value], receipts: &Value) {
    let Some(receipts) = receipts.as_array().filter(|list| !list.is_empty()) else {
        return;
    };
    let by_task: HashMap<_, _> = receipts
        .iter()
        .filter_map(|r| Some((r["taskId"].as_str()?, r)))
        .collect();
    for item in turns
        .iter_mut()
        .flat_map(|t| t["items"].as_array_mut().into_iter().flatten())
    {
        if item["type"] != "commandExecution" {
            continue;
        }
        let Some(receipt) = item["backgroundTaskId"]
            .as_str()
            .and_then(|id| by_task.get(id))
        else {
            continue;
        };
        if receipt["toolUseId"]
            .as_str()
            .is_some_and(|id| item["id"] != id)
        {
            continue;
        }
        if let Some(output) = receipt["output"].as_str() {
            item["backgroundOutput"] = json!(output);
            item["backgroundOutputTruncated"] = receipt["outputTruncated"].clone();
            ItemMut::new(item).set_sdk_task_result(true);
        }
        if matches!(
            item["backgroundStatus"].as_str(),
            Some("unknown" | "running")
        ) && let Some(
            status @ ("completed" | "failed" | "killed" | "stopped" | "canceled" | "cancelled"),
        ) = receipt["status"].as_str()
        {
            write_command_result(item, status, receipt["summary"].as_str().unwrap_or(""));
            for (field, key) in [
                ("startedAtMs", "startedAtMs"),
                ("completedAtMs", "backgroundEndedAtMs"),
            ] {
                if receipt[field].is_u64() {
                    item[key] = receipt[field].clone();
                }
            }
            ItemMut::new(item).set_sdk_task_result(true);
        }
    }
}

/// SDK 的终态可能不写入 JSONL；旧快照或重启不能把同一命令恢复为“已转入后台”。
pub(super) fn retain_command_receipts<T: std::borrow::Borrow<Value>>(
    previous: &[T],
    turns: &mut [Value],
) {
    let receipts: HashMap<_, _> = previous
        .iter()
        .flat_map(|t| t.borrow()["items"].as_array().into_iter().flatten())
        .filter(|item| ItemRef::new(item).is_sdk_task_result())
        .filter_map(|item| Some((item["id"].as_str()?, item)))
        .collect();
    if receipts.is_empty() {
        return;
    }
    for item in turns
        .iter_mut()
        .flat_map(|t| t["items"].as_array_mut().into_iter().flatten())
    {
        if item["type"] != "commandExecution" {
            continue;
        }
        let Some(old) = item["id"].as_str().and_then(|id| receipts.get(id)).copied() else {
            continue;
        };
        if old["backgroundTaskId"] != item["backgroundTaskId"] {
            continue;
        }
        if item["backgroundOutput"].is_null() && old["backgroundOutput"].is_string() {
            item["backgroundOutput"] = old["backgroundOutput"].clone();
            item["backgroundOutputTruncated"] = old["backgroundOutputTruncated"].clone();
            ItemMut::new(item).set_sdk_task_result(true);
        }
        if !matches!(
            item["backgroundStatus"].as_str(),
            Some("running" | "unknown")
        ) {
            continue;
        }
        for field in [
            "backgroundStatus",
            "backgroundSummary",
            "status",
            "exitCode",
            "startedAtMs",
            "backgroundEndedAtMs",
        ] {
            if let Some(value) = old.get(field) {
                item[field] = value.clone();
            }
        }
        ItemMut::new(item).set_sdk_task_result(true);
    }
}

/// 保留通知对应的不可编辑轮次和回复归属。终态本身不证明续跑；子代理状态由 subagents 同步。
pub(super) fn notification_turn(
    turns: &mut [Value],
    row: &Value,
    generation: &str,
) -> Option<Value> {
    let notification = &row["nativeTaskNotification"];
    let task = notification["taskId"].as_str()?;
    let uuid = row["uuid"].as_str()?;
    let tool = notification["toolUseId"].as_str();
    let summary = notification["summary"].as_str().unwrap_or_default();
    let mut status = notification["status"].clone();
    // 连接端可直接给出类别（如定时任务 schedule）；否则带 event 的是监控事件，其余按所属工具卡片判断。
    let mut kind = match notification["kind"].as_str() {
        Some(kind) => kind,
        None if notification["event"].is_string() => "monitor",
        None => "task",
    };
    for item in turns
        .iter_mut()
        .flat_map(|turn| turn["items"].as_array_mut().into_iter().flatten())
    {
        if !(tool.is_some_and(|tool| item["id"] == tool) || item["backgroundTaskId"] == task) {
            continue;
        }
        match item["type"].as_str() {
            Some("commandExecution") => {
                kind = "command";
                if let Some(state) = notification["status"].as_str() {
                    write_command_result(item, state, summary);
                    status = item["backgroundStatus"].clone();
                }
            }
            Some("collabAgentToolCall") => kind = "agent",
            // Monitor 结束通知带 tool-use-id（2.1.323 实测），对应其工具卡片。
            Some("dynamicToolCall") if item["tool"] == "Monitor" => kind = "monitor",
            _ => {}
        }
    }
    let mut turn = json!({
        "id": uuid,
        "status": "completed",
        "itemsView": "full",
        "itemsComplete": true,
        "turnStartedAtMs": row["timestampMs"],
        "items": [{
            "id": format!("{uuid}-notification"),
            "type": "claudeTaskNotification",
            "source": "claude",
            "kind": kind,
            "taskId": task,
            "status": status,
            "summary": summary,
            "event": notification["event"],
            "statusOnly": notification["statusOnly"] == true,
            "ambient": notification["ambient"] == true,
            "completedAtMs": row["timestampMs"]
        }]
    });
    {
        let mut turn_mut = TurnMut::new(&mut turn);
        turn_mut.set_native_user_id(json!(uuid));
        turn_mut.set_native_editable(false);
        turn_mut.set_claude_auto_turn(true);
        turn_mut.set_process(generation);
    }
    Some(turn)
}

/// 用户要求只有成功完成并真正唤醒原生模型才显示续跑行；不能按通知后的时间顺序认领另一分支的回复。
pub(super) fn confirm_task_continuation(turn: &mut Value, row: &Value) {
    let turn_ref = TurnRef::new(turn);
    if !turn_ref.is_claude_auto_turn()
        || turn_ref.native_done()
        || row["type"] != "assistant"
        || row["isApiErrorMessage"] == true
        || row["message"]["model"]
            .as_str()
            .is_none_or(|model| model.is_empty() || model == "<synthetic>")
        || !row["message"]["content"].as_array().is_some_and(|blocks| {
            blocks.iter().any(|block| match block["type"].as_str() {
                Some("text") => block["text"].as_str().is_some_and(|s| !s.trim().is_empty()),
                Some("thinking") => block["thinking"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty()),
                Some("tool_use") => block["id"].as_str().is_some_and(|s| !s.is_empty()),
                _ => false,
            })
        })
    {
        return;
    }
    let Some(parent) = row["parentUuid"].as_str() else {
        return;
    };
    let id = format!("{parent}-notification");
    if let Some(item) = turn["items"]
        .as_array_mut()
        .into_iter()
        .flatten()
        .find(|item| {
            item["type"] == "claudeTaskNotification"
                && item["id"] == id
                && item["status"] == "completed"
                && item["statusOnly"] != true
                && item["kind"] != "schedule"
        })
    {
        item["type"] = json!("backgroundTaskContinuation");
    }
}

/// 本地斜杠命令（claudeLocalCommand：终端执行，或经 SDK 执行时带 via=sdk）与原生系统提示（claudeNotice：
/// 离开期间回顾、原生提示、阻止继续或出错的 Stop Hook）投影为会话事件行；识别规则见连接端
/// native_local_command / native_system_notice。
pub(super) fn event_item(row: &Value) -> Option<Value> {
    let uuid = row["uuid"].as_str()?;
    let command = &row["nativeLocalCommand"];
    if command.is_object() {
        let mut item = json!({"id":uuid,"type":"claudeLocalCommand","source":"claude",
            "name":command["name"],"args":command["args"],"output":null,"completedAtMs":row["timestampMs"]});
        // 经 SDK（网页等客户端）执行的命令不是在终端里执行的：带上 via，网页据此显示“执行了”而不是“终端执行了”。
        if command["via"] == "sdk" {
            item["via"] = json!("sdk");
        }
        return Some(item);
    }
    let notice = &row["nativeSystemNotice"];
    notice.is_object().then(|| {
        let mut item = notice.clone();
        item["id"] = json!(uuid);
        item["type"] = json!("claudeNotice");
        item["source"] = json!("claude");
        item["completedAtMs"] = row["timestampMs"].clone();
        item
    })
}

/// 本地命令输出并入对应的命令事件；找不到命令事件（例如被回退到其他分支）时输出不单独显示。
pub(super) fn attach_local_output(turns: &mut [Value], row: &Value) -> bool {
    let output = &row["nativeLocalOutput"];
    let Some(command) = output["commandId"].as_str() else {
        return false;
    };
    if let Some(item) = turns
        .iter_mut()
        .rev()
        .flat_map(|turn| turn["items"].as_array_mut().into_iter().flatten())
        .find(|item| item["type"] == "claudeLocalCommand" && item["id"] == command)
    {
        item["output"] = output["text"].clone();
        item["outputStream"] = output["stream"].clone();
    }
    true
}

/// 原生任务通知并入会话：连续送达、尚无回复的多条通知由原生合并为同一轮回复（2.1.323 实测），
/// 并入当前自动续跑轮次；否则开启新轮次，任务清单从上一轮延续。返回事件所在轮次与条目 ID。
pub(super) fn push_notification(
    turns: &mut Vec<Value>,
    row: &Value,
    generation: &str,
) -> Option<(usize, String)> {
    let mut turn = notification_turn(turns, row, generation)?;
    let item = turn["items"][0].clone();
    let item_id = item["id"].as_str().unwrap_or_default().to_owned();
    if let Some(last) = turns.last_mut().filter(|last| {
        let last_ref = TurnRef::new(last);
        last_ref.is_claude_auto_turn()
            && !last_ref.native_done()
            && last["items"].as_array().is_some_and(|items| {
                items
                    .iter()
                    .all(|item| item["type"] == "claudeTaskNotification")
            })
    }) && let Some(items) = last["items"].as_array_mut()
    {
        items.push(item);
    } else {
        if let Some(tasks) = turns.last().and_then(carried_tasks) {
            TurnMut::new(&mut turn).set_claude_task_seed(tasks);
        }
        turns.push(turn);
    }
    Some((turns.len() - 1, item_id))
}

/// 后台任务随原生会话进程结束：连接端确认会话已不在线时，仍显示“后台运行”的命令改为结果未知。
pub(super) fn settle_background(turns: &mut [Value], native_status: &Value) {
    if native_status["sessionAlive"] != false {
        return;
    }
    for item in turns
        .iter_mut()
        .flat_map(|turn| turn["items"].as_array_mut().into_iter().flatten())
    {
        if item["backgroundStatus"] == "running" {
            item["backgroundStatus"] = json!("unknown");
        }
    }
}

/// 网页通用工具结果只认 MCP 图片格式；原生 base64 图片与工具引用块在此转换，其余内容原样保留。
fn result_parts(content: &Value) -> Vec<Value> {
    match content {
        Value::Array(parts) => parts
            .iter()
            .map(|part| match part["type"].as_str() {
                Some("image") if part["source"]["type"] == "base64" => {
                    json!({"type":"image","data":part["source"]["data"],
                        "mimeType":part["source"]["media_type"]})
                }
                Some("tool_reference") => json!({"type":"text","text":format!("已加载工具：{}",
                    part["tool_name"].as_str().unwrap_or_default())}),
                _ => part.clone(),
            })
            .collect(),
        other => vec![json!({"type":"text","text":other.as_str().unwrap_or_default()})],
    }
}

fn split_exit_code(text: &str) -> (Option<i64>, &str) {
    let (first, rest) = text.split_once('\n').unwrap_or((text, ""));
    match first
        .strip_prefix("Exit code ")
        .and_then(|code| code.trim().parse::<i64>().ok())
    {
        Some(code) => (Some(code), rest),
        None => (None, text),
    }
}

/// 原生结构化补丁转为统一差异文本，供网页“已编辑文件”统计和差异查看复用。
fn unified_diff(patch: &Value) -> String {
    let mut lines = Vec::new();
    for hunk in patch.as_array().into_iter().flatten() {
        let number = |key: &str| hunk[key].as_u64().unwrap_or_default();
        lines.push(format!(
            "@@ -{},{} +{},{} @@",
            number("oldStart"),
            number("oldLines"),
            number("newStart"),
            number("newLines")
        ));
        lines.extend(
            hunk["lines"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned),
        );
    }
    lines.join("\n")
}

/// 记录任务清单工具调用并重算轮次计划；同一调用重复投影时按 ID 合并。
pub(super) fn observe_plan_call(turn: &mut Value, block: &Value) {
    {
        let mut turn_mut = TurnMut::new(turn);
        let Some(calls) = turn_mut.ensure_claude_plan_calls_mut() else {
            return;
        };
        match calls.iter_mut().find(|call| call["id"] == block["id"]) {
            Some(call) => call["input"] = block["input"].clone(),
            None => calls.push(
                json!({"id":block["id"],"name":block["name"],"input":block["input"],
                "state":"pending"}),
            ),
        }
    }
    recompute_plan(turn);
}

/// 任务清单工具结果：成功时记下原生任务 ID；失败时返回通用失败卡片，保留原生报错原文。
pub(super) fn observe_plan_result(turn: &mut Value, block: &Value, frame: &Value) -> Option<Value> {
    let index = TurnRef::new(turn)
        .claude_plan_calls()?
        .iter()
        .position(|call| call["id"] == block["tool_use_id"])?;
    let native =
        Some(&frame["nativeToolResult"]).filter(|meta| meta["toolUseId"] == block["tool_use_id"]);
    let failed = block["is_error"] == true || native.is_some_and(|meta| meta["success"] == false);
    let item = {
        let mut turn_mut = TurnMut::new(turn);
        let call = &mut turn_mut.claude_plan_calls_mut()?[index];
        call["state"] = json!(if failed { "failed" } else { "done" });
        if let Some(task) = native.and_then(|meta| meta["createdTaskId"].as_str()) {
            call["taskId"] = json!(task);
        }
        failed.then(|| {
            json!({"id":call["id"],"type":"dynamicToolCall","source":"claude","tool":call["name"],
                "arguments":call["input"],"status":"failed","contentItems":result_parts(&block["content"])})
        })
    };
    recompute_plan(turn);
    item
}

/// 原生任务清单属于整个会话：新轮次从上一轮的最终清单开始，只在调用过清单工具的轮次显示计划。
pub(super) fn carried_tasks(previous: &Value) -> Option<Value> {
    let prev = TurnRef::new(previous);
    [prev.claude_tasks(), prev.claude_task_seed()]
        .into_iter()
        .flatten()
        // 用户要求明确清空后不能恢复旧清单：空的最终状态优先于本轮开始时的旧 seed。
        .find(|tasks| tasks.is_array())
        .cloned()
}

pub(super) fn session_plan<T: std::borrow::Borrow<Value>>(turns: &[T]) -> Value {
    // 用户要求 Claude 最新清单不受正文分页影响；从完整原生投影取最后一次快照，
    // 包含显式空清单。回退后的 turns 已只含有效分支，不从旧缓存或正文推断。
    turns
        .iter()
        .rev()
        .find_map(|turn| {
            turn.borrow()
                .get("plan")
                .filter(|plan| plan.is_array())
                .cloned()
        })
        .unwrap_or_else(|| json!([]))
}

fn recompute_plan(turn: &mut Value) {
    let mut tasks = TurnRef::new(turn)
        .claude_task_seed()
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for call in TurnRef::new(turn).claude_plan_calls().into_iter().flatten() {
        if call["state"] == "failed" {
            continue;
        }
        let input = &call["input"];
        match call["name"].as_str() {
            // TodoWrite 每次提交完整清单，直接替换。
            Some("TodoWrite") => {
                if let Some(todos) = input["todos"].as_array() {
                    tasks = todos
                        .iter()
                        .enumerate()
                        .filter_map(|(index, todo)| {
                            Some(json!({"id":format!("todo-{index}"),"subject":subject(&todo["content"])?,
                                "status":step_status(&todo["status"]).unwrap_or("pending")}))
                        })
                        .collect();
                }
            }
            // 原生任务 ID 只取 TaskCreate 结果；结果返回前先显示为待办，不推测编号。
            Some("TaskCreate") => {
                if let Some(text) = subject(&input["subject"]) {
                    tasks.push(json!({"id":call["taskId"],"subject":text,"status":"pending"}));
                }
            }
            Some("TaskUpdate") => {
                let Some(id) = task_id(&input["taskId"]) else {
                    continue;
                };
                let Some(index) = tasks.iter().position(|task| task["id"] == id.as_str()) else {
                    continue;
                };
                if input["status"] == "deleted" {
                    tasks.remove(index);
                    continue;
                }
                if let Some(status) = step_status(&input["status"]) {
                    tasks[index]["status"] = json!(status);
                }
                if let Some(text) = subject(&input["subject"]) {
                    tasks[index]["subject"] = json!(text);
                }
            }
            _ => {}
        }
    }
    turn["plan"] = json!(
        tasks
            .iter()
            .map(|task| json!({"step":task["subject"],"status":task["status"]}))
            .collect::<Vec<_>>()
    );
    TurnMut::new(turn).set_claude_tasks(json!(tasks));
}

fn subject(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn task_id(value: &Value) -> Option<String> {
    match value {
        Value::String(id) if !id.trim().is_empty() => Some(id.trim().to_owned()),
        Value::Number(id) => Some(id.to_string()),
        _ => None,
    }
}

/// 原生状态映射为网页计划步骤状态（Codex 的 pending / inProgress / completed）。
fn step_status(value: &Value) -> Option<&'static str> {
    match value.as_str()? {
        "pending" => Some("pending"),
        "in_progress" => Some("inProgress"),
        "completed" => Some("completed"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(tool: &str, content: Value, error: bool) -> Value {
        json!({"type":"tool_result","tool_use_id":tool,"content":content,"is_error":error})
    }

    #[test]
    fn bash_uses_command_item_and_splits_native_exit_code() {
        let mut item = tool_item(&json!({"type":"tool_use","id":"t1","name":"Bash",
            "input":{"command":"ls -la","description":"列目录"}}))
        .unwrap();
        assert_eq!(item["type"], "commandExecution");
        assert_eq!(item["command"], "ls -la");
        apply_result(
            &mut item,
            &result("t1", json!("Exit code 2\nls: 无法访问"), true),
            &json!({}),
        );
        assert_eq!(item["status"], "failed");
        assert_eq!(item["exitCode"], 2);
        assert_eq!(item["aggregatedOutput"], "ls: 无法访问");

        let mut ok = tool_item(&json!({"type":"tool_use","id":"t2","name":"Bash",
            "input":{"command":"echo hi"}}))
        .unwrap();
        apply_result(&mut ok, &result("t2", json!("hi"), false), &json!({}));
        assert_eq!(
            (ok["exitCode"].clone(), ok["aggregatedOutput"].clone()),
            (json!(0), json!("hi"))
        );
    }

    #[test]
    fn background_bash_has_no_exit_code_until_the_task_finishes() {
        let mut item = tool_item(&json!({"type":"tool_use","id":"t1","name":"Bash",
            "input":{"command":"sleep 30","run_in_background":true}}))
        .unwrap();
        assert_eq!(item["background"], true);
        let frame = json!({"nativeToolResult":{"toolUseId":"t1","backgroundTaskId":"b1"}});
        apply_result(
            &mut item,
            &result(
                "t1",
                json!("Command running in background with ID: b1."),
                false,
            ),
            &frame,
        );
        assert_eq!(item["status"], "completed");
        assert!(item["exitCode"].is_null());
        assert_eq!(item["backgroundTaskId"], "b1");
    }

    #[test]
    fn ask_user_question_keeps_native_answers_for_the_reply_bubble() {
        let question = |id: &str| {
            tool_item(&json!({"type":"tool_use","id":id,"name":"AskUserQuestion",
                "input":{"questions":[{"question":"第一题？","header":"方案"},{"question":"第二题？","header":"提交"}]}}))
            .unwrap()
        };
        let answers = json!([{"question":"第一题？","answer":"按截图处理","images":[{"url":"data:image/png;base64,AA=="}]},
            {"question":"第二题？","answer":null,"images":[]}]);
        let mut item = question("q1");
        assert_eq!(item["type"], "dynamicToolCall");
        apply_result(
            &mut item,
            &result(
                "q1",
                json!("The user answered: \"第一题？\"=\"按截图处理\"."),
                false,
            ),
            &json!({"nativeToolResult":{"toolUseId":"q1","questionAnswers":answers}}),
        );
        assert_eq!(item["status"], "completed");
        assert_eq!(item["questionAnswers"], answers);
        assert_eq!(
            item["contentItems"][0]["text"],
            "The user answered: \"第一题？\"=\"按截图处理\"."
        );

        // 元数据属于其他工具结果、或拒答没有结构化回答时，不显示问答气泡。
        let mut other = question("q2");
        apply_result(
            &mut other,
            &result("q2", json!("已回答"), false),
            &json!({"nativeToolResult":{"toolUseId":"q1","questionAnswers":answers}}),
        );
        assert!(other["questionAnswers"].is_null());
        let mut declined = question("q3");
        apply_result(
            &mut declined,
            &result(
                "q3",
                json!("The user doesn't want to proceed with this tool use."),
                true,
            ),
            &json!({}),
        );
        assert_eq!(declined["status"], "failed");
        assert!(declined["questionAnswers"].is_null());
    }

    #[test]
    fn edit_uses_native_structured_patch_and_failed_edit_keeps_native_text() {
        let mut item = tool_item(&json!({"type":"tool_use","id":"e1","name":"Edit",
            "input":{"file_path":"/w/a.txt","old_string":"a","new_string":"b"}}))
        .unwrap();
        assert_eq!(item["type"], "fileChange");
        let frame = json!({"nativeToolResult":{"toolUseId":"e1","filePath":"/w/a.txt","fileChange":"update",
            "structuredPatch":[{"oldStart":3,"oldLines":2,"newStart":3,"newLines":2,
                "lines":[" 上文","-a","+b"]}]}});
        apply_result(&mut item, &result("e1", json!("已更新"), false), &frame);
        assert_eq!(item["status"], "completed");
        assert_eq!(item["changes"][0]["kind"]["type"], "update");
        assert_eq!(item["changes"][0]["diff"], "@@ -3,2 +3,2 @@\n 上文\n-a\n+b");

        let mut rejected = tool_item(&json!({"type":"tool_use","id":"e2","name":"Edit",
            "input":{"file_path":"/w/a.txt"}}))
        .unwrap();
        apply_result(
            &mut rejected,
            &result("e2", json!("The user doesn't want to proceed"), true),
            &json!({}),
        );
        assert_eq!(rejected["type"], "dynamicToolCall");
        assert_eq!(rejected["status"], "failed");
        assert_eq!(rejected["arguments"]["file_path"], "/w/a.txt");
        assert_eq!(
            rejected["contentItems"][0]["text"],
            "The user doesn't want to proceed"
        );
    }

    #[test]
    fn write_is_add_only_when_native_result_confirms_creation() {
        let block = json!({"type":"tool_use","id":"w1","name":"Write",
            "input":{"file_path":"/w/new.txt","content":"一\n二\n"}});
        let mut created = tool_item(&block).unwrap();
        let frame = json!({"nativeToolResult":{"toolUseId":"w1","filePath":"/w/new.txt",
            "fileChange":"create","structuredPatch":[]}});
        apply_result(&mut created, &result("w1", json!("ok"), false), &frame);
        assert_eq!(created["changes"][0]["kind"]["type"], "add");
        assert_eq!(created["changes"][0]["diff"], "一\n二\n");

        let mut overwritten = tool_item(&block).unwrap();
        let frame = json!({"nativeToolResult":{"toolUseId":"w1","filePath":"/w/new.txt",
            "fileChange":"update","structuredPatch":[{"oldStart":1,"oldLines":1,"newStart":1,
                "newLines":2,"lines":["-旧","+一","+二"]}]}});
        apply_result(&mut overwritten, &result("w1", json!("ok"), false), &frame);
        assert_eq!(overwritten["changes"][0]["kind"]["type"], "update");
        assert_eq!(
            overwritten["changes"][0]["diff"],
            "@@ -1,1 +1,2 @@\n-旧\n+一\n+二"
        );

        // 元数据属于其他调用或缺失时，不把可能的覆盖误报为新增。
        let mut unknown = tool_item(&block).unwrap();
        let other = json!({"nativeToolResult":{"toolUseId":"other","fileChange":"create"}});
        apply_result(&mut unknown, &result("w1", json!("ok"), false), &other);
        assert_eq!(unknown["changes"][0]["kind"]["type"], "update");
        assert_eq!(unknown["changes"][0]["diff"], "");
    }

    #[test]
    fn search_mcp_and_builtin_tools_keep_native_results_displayable() {
        let search = tool_item(&json!({"type":"tool_use","id":"s1","name":"WebSearch",
            "input":{"query":"rust serde"}}))
        .unwrap();
        assert_eq!(
            (search["type"].clone(), search["action"]["query"].clone()),
            (json!("webSearch"), json!("rust serde"))
        );

        let mut mcp = tool_item(
            &json!({"type":"tool_use","id":"m1","name":"mcp__chrome-devtools__take_screenshot",
            "input":{}}),
        )
        .unwrap();
        assert_eq!(
            (
                mcp["type"].clone(),
                mcp["server"].clone(),
                mcp["tool"].clone()
            ),
            (
                json!("mcpToolCall"),
                json!("chrome-devtools"),
                json!("take_screenshot")
            )
        );
        apply_result(
            &mut mcp,
            &result(
                "m1",
                json!([{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AQID"}}]),
                true,
            ),
            &json!({}),
        );
        assert_eq!(mcp["result"]["isError"], true);
        assert_eq!(
            mcp["result"]["content"][0],
            json!({"type":"image","data":"AQID","mimeType":"image/png"})
        );

        let mut read = tool_item(&json!({"type":"tool_use","id":"r1","name":"ToolSearch",
            "input":{"query":"select:WebSearch"}}))
        .unwrap();
        assert_eq!(
            (read["type"].clone(), read["source"].clone()),
            (json!("dynamicToolCall"), json!("claude"))
        );
        apply_result(
            &mut read,
            &result(
                "r1",
                json!([{"type":"tool_reference","tool_name":"WebSearch"}]),
                false,
            ),
            &json!({}),
        );
        assert_eq!(read["contentItems"][0]["text"], "已加载工具：WebSearch");
    }

    #[test]
    fn task_tools_build_one_session_plan_across_turns() {
        let mut first = json!({"items":[]});
        for (id, subject) in [("c1", "读代码"), ("c2", "写测试")] {
            assert!(tool_item(&json!({"type":"tool_use","id":id,"name":"TaskCreate"})).is_none());
            observe_plan_call(
                &mut first,
                &json!({"id":id,"name":"TaskCreate","input":{"subject":subject}}),
            );
        }
        assert_eq!(
            first["plan"][1],
            json!({"step":"写测试","status":"pending"})
        );
        for (call, task) in [("c1", "1"), ("c2", "2")] {
            let frame = json!({"nativeToolResult":{"toolUseId":call,"createdTaskId":task}});
            assert!(
                observe_plan_result(&mut first, &result(call, json!("ok"), false), &frame)
                    .is_none()
            );
        }
        observe_plan_call(
            &mut first,
            &json!({"id":"u1","name":"TaskUpdate","input":{"taskId":"1","status":"in_progress"}}),
        );
        assert_eq!(first["plan"][0]["status"], "inProgress");

        let mut second = json!({"items":[],"_claudeTaskSeed":carried_tasks(&first)});
        observe_plan_call(
            &mut second,
            &json!({"id":"u2","name":"TaskUpdate","input":{"taskId":1,"status":"completed"}}),
        );
        observe_plan_call(
            &mut second,
            &json!({"id":"u3","name":"TaskUpdate","input":{"taskId":"2","status":"deleted"}}),
        );
        assert_eq!(
            second["plan"],
            json!([{"step":"读代码","status":"completed"}])
        );
        // 失败的更新不改变清单，并以通用失败卡片保留原生报错。
        observe_plan_call(
            &mut second,
            &json!({"id":"u4","name":"TaskUpdate","input":{"taskId":"1","status":"pending"}}),
        );
        let failed = observe_plan_result(
            &mut second,
            &result("u4", json!("Task not found"), true),
            &json!({}),
        )
        .unwrap();
        assert_eq!(
            (failed["status"].clone(), failed["tool"].clone()),
            (json!("failed"), json!("TaskUpdate"))
        );
        assert_eq!(second["plan"][0]["status"], "completed");
        // 第一轮的计划保持当时的快照。
        assert_eq!(first["plan"][0]["status"], "inProgress");
    }

    #[test]
    fn task_plan_clear_survives_new_turn_and_failed_or_unknown_updates() {
        let old = json!({"plan":[{"step":"旧任务","status":"pending"}],
            "_claudeTasks":[{"id":"1","subject":"旧任务","status":"pending"}]});
        let mut cleared = json!({"_claudeTaskSeed":carried_tasks(&old),"items":[]});
        observe_plan_call(
            &mut cleared,
            &json!({"id":"clear","name":"TodoWrite","input":{"todos":[]}}),
        );
        assert_eq!(carried_tasks(&cleared), Some(json!([])));
        let mut next = json!({"_claudeTaskSeed":carried_tasks(&cleared),"items":[]});
        observe_plan_call(
            &mut next,
            &json!({"id":"update","name":"TaskUpdate","input":{"taskId":"1","status":"completed"}}),
        );
        assert_eq!(next["plan"], json!([]));
        assert_eq!(session_plan(&[old.clone(), cleared, next]), json!([]));
        let mut history = vec![old.clone()];
        history.extend((0..25).map(|index| json!({"id":index,"items":[]})));
        assert_eq!(session_plan(&history), old["plan"]);
        history.clear();
        assert_eq!(session_plan(&history), json!([]));
    }

    #[test]
    fn task_notification_starts_auto_turn_and_settles_background_command() {
        let mut item = tool_item(&json!({"type":"tool_use","id":"b1","name":"Bash",
            "input":{"command":"make","run_in_background":true}}))
        .unwrap();
        apply_result(
            &mut item,
            &result("b1", json!("started"), false),
            &json!({"nativeToolResult":{"toolUseId":"b1","backgroundTaskId":"bg1"}}),
        );
        assert_eq!(item["backgroundStatus"], "running");
        let mut turns = vec![json!({"id":"u1","items":[item]})];
        let row = json!({"uuid":"n1","timestampMs":50,"nativeTaskNotification":{"taskId":"bg1",
            "toolUseId":"b1","status":"failed","summary":"Background command \"make\" failed with exit code 2"}});
        let turn = notification_turn(&mut turns, &row, "g").unwrap();
        assert_eq!(
            (
                turn["id"].clone(),
                turn["_nativeEditable"].clone(),
                turn["items"][0]["type"].clone(),
                turn["items"][0]["kind"].clone()
            ),
            (
                json!("n1"),
                json!(false),
                json!("claudeTaskNotification"),
                json!("command")
            )
        );
        let command = &turns[0]["items"][0];
        assert_eq!(
            (
                command["backgroundStatus"].clone(),
                command["exitCode"].clone(),
                command["status"].clone()
            ),
            (json!("failed"), json!(2), json!("failed"))
        );
        // 监控事件没有状态，只开启自动续跑轮次。
        let monitor = notification_turn(
            &mut turns,
            &json!({"uuid":"n2","nativeTaskNotification":{"taskId":"m1",
                "summary":"Monitor event: \"等待\"","event":"第一行"}}),
            "g",
        )
        .unwrap();
        assert_eq!(monitor["items"][0]["kind"], "monitor");
        assert!(notification_turn(&mut turns, &json!({"uuid":"n3"}), "g").is_none());

        let mut running = vec![
            json!({"items":[{"type":"commandExecution","backgroundStatus":"running"},
            {"type":"commandExecution","backgroundStatus":"completed"}]}),
        ];
        for status in [json!({"sessionAlive":true}), json!({})] {
            settle_background(&mut running, &status);
            assert_eq!(running[0]["items"][0]["backgroundStatus"], "running");
        }
        settle_background(&mut running, &json!({"sessionAlive":false}));
        assert_eq!(running[0]["items"][0]["backgroundStatus"], "unknown");
        assert_eq!(running[0]["items"][1]["backgroundStatus"], "completed");
    }

    #[test]
    fn background_task_sdk_receipt_only_settles_the_matching_original_command() {
        let source = json!({"id":"t","items":[{"id":"tool","type":"commandExecution",
            "backgroundTaskId":"bg","backgroundStatus":"running","aggregatedOutput":"original output"}]});
        let result = json!({"toolUseId":"tool","taskId":"bg","status":"failed",
            "summary":" \t原生错误，exit code 2\r\n"});
        let mut turns = vec![source.clone()];
        let mut unrelated = result.clone();
        unrelated["toolUseId"] = json!("other");
        apply_command_receipts(&mut turns, &json!([unrelated]));
        assert_eq!(turns[0], source);
        apply_command_receipts(&mut turns, &json!([result]));
        assert_eq!(turns[0]["items"].as_array().unwrap().len(), 1);
        let card = &turns[0]["items"][0];
        assert_eq!(card["status"], "failed");
        assert_eq!(card["exitCode"], 2);
        assert_eq!(card["aggregatedOutput"], "original output");
        assert_eq!(card["backgroundSummary"], " \t原生错误，exit code 2\r\n");
        let mut restored = vec![source];
        retain_command_receipts(&turns, &mut restored);
        assert_eq!(restored, turns);
    }

    #[test]
    fn consecutive_notifications_share_one_auto_turn_until_claude_replies() {
        let monitor = json!({"id":"m1","type":"dynamicToolCall","source":"claude","tool":"Monitor",
            "status":"completed"});
        let mut turns = vec![json!({"id":"u1","_nativeDone":true,"items":[monitor]})];
        let notification = |uuid: &str, task: &str, extra: Value| {
            let mut value = json!({"taskId":task,"summary":"摘要"});
            for (key, field) in extra.as_object().unwrap() {
                value[key] = field.clone();
            }
            json!({"uuid":uuid,"nativeTaskNotification":value})
        };
        // 2.1.323 实测：监控事件、监控结束、后台命令完成三条通知连续写入，原生只回复一轮。
        let rows = [
            notification("n1", "m-task", json!({"event":"tick-1"})),
            notification(
                "n2",
                "m-task",
                json!({"toolUseId":"m1","status":"completed"}),
            ),
            notification("n3", "b-task", json!({"status":"completed"})),
        ];
        let positions: Vec<_> = rows
            .iter()
            .map(|row| push_notification(&mut turns, row, "g").unwrap())
            .collect();
        assert_eq!(
            positions,
            [
                (1, "n1-notification".into()),
                (1, "n2-notification".into()),
                (1, "n3-notification".into())
            ]
        );
        let kinds: Vec<_> = turns[1]["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["kind"].clone())
            .collect();
        assert_eq!(kinds, [json!("monitor"), json!("monitor"), json!("task")]);
        // Claude 回复后再来的通知开启新的一轮。
        turns[1]["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"r","type":"agentMessage","text":"都完成了"}));
        assert_eq!(
            push_notification(
                &mut turns,
                &notification("n4", "m-task", json!({"event":"tick-2"})),
                "g"
            ),
            Some((2, "n4-notification".into()))
        );
    }

    #[test]
    fn todo_write_replaces_the_whole_plan() {
        let mut turn = json!({"items":[],"_claudeTaskSeed":[{"id":"1","subject":"旧任务","status":"pending"}]});
        observe_plan_call(
            &mut turn,
            &json!({"id":"t1","name":"TodoWrite","input":{"todos":[
            {"content":"甲","status":"completed","activeForm":"做甲"},
            {"content":"乙","status":"in_progress","activeForm":"做乙"},
            {"content":"  ","status":"pending"}]}}),
        );
        assert_eq!(
            turn["plan"],
            json!([{"step":"甲","status":"completed"},{"step":"乙","status":"inProgress"}])
        );
    }
}
