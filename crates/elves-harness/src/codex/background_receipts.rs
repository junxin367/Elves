//! 后台身份只来自 exec_command 返回的持续执行句柄；普通命令和 stdout 都不能产生任务。
use std::collections::{BTreeMap, HashMap, HashSet};

use anyhow::{Context, ensure};
use serde_json::{Value, json};

use crate::item_ref::{PayloadMut, PayloadRef};

// 完整读取上限 64 MiB；不能只扫尾部而漏掉任务启动证据。详情仅携带最后 64 KiB，并明确标注截取。
pub(super) const MAX_BYTES: u64 = 64 * 1024 * 1024;
const MAX_CALLS: usize = 20_000;
const OUTPUT_BYTES: usize = 64 * 1024;

struct Call {
    name: String,
    args: Value,
    turn: String,
    owner: Option<String>,
}

enum Outcome<'a> {
    Running(&'a str),
    Exited(i64),
}

fn receipt(text: &str) -> Option<(Outcome<'_>, &str)> {
    if !text.starts_with("Chunk ID: ") {
        return None;
    }
    let (header, output) = text
        .split_once("\nOutput:\n")
        .or_else(|| text.split_once("\nFinal output:\n"))?;
    if header.len() > 4096 || !header.lines().any(|line| line.starts_with("Wall time: ")) {
        return None;
    }
    let mut result = None;
    for line in header.lines() {
        let next = if let Some(id) = line.strip_prefix("Process running with session ID ") {
            if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            Some(Outcome::Running(id))
        } else if let Some(code) = line.strip_prefix("Process exited with code ") {
            Some(Outcome::Exited(code.parse().ok()?))
        } else {
            None
        };
        if let Some(next) = next {
            if result.is_some() {
                return None;
            }
            result = Some(next);
        }
    }
    Some((result?, output))
}

fn timestamp(row: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(row["timestamp"].as_str()?)
        .ok()
        .map(|time| time.timestamp_millis())
}

fn append_output(task: &mut Value, output: &str) {
    let combined = format!("{}{output}", task["output"].as_str().unwrap_or(""));
    let (tail, truncated) = crate::background_tasks::bounded_tail(&combined, OUTPUT_BYTES);
    task["output"] = json!(tail);
    task["outputTruncated"] = json!(task["outputTruncated"] == true || truncated);
    task["outputKind"] = json!("recent");
}

fn complete(task: &mut Value, event: &Value, thread: &str, with_output: bool) -> bool {
    let item = &event["item"];
    if event["thread_id"] != thread
        || &event["turn_id"]
            != PayloadRef::new(task)
                .turn_id_value()
                .unwrap_or(&Value::Null)
        || item["type"] != "CommandExecution"
        || item["id"] != task["id"]
        || &item["process_id"]
            != PayloadRef::new(task)
                .process_id_value()
                .unwrap_or(&Value::Null)
    {
        return false;
    }
    let Some(status) = crate::background_tasks::terminal(&item["status"]) else {
        return false;
    };
    task["status"] = json!(status);
    task["exitCode"] = item["exit_code"].clone();
    for (native, field) in [
        ("started_at_ms", "startedAtMs"),
        ("completed_at_ms", "completedAtMs"),
    ] {
        if event[native].as_i64().is_some_and(|ms| ms >= 0) {
            task[field] = event[native].clone();
        }
    }
    if with_output && let Some(output) = item["aggregated_output"].as_str() {
        let (tail, truncated) = crate::background_tasks::bounded_tail(output, OUTPUT_BYTES);
        task["output"] = json!(tail);
        task["outputTruncated"] = json!(truncated);
        task["outputKind"] = json!("final");
    }
    true
}

/// 回执按调用 ID 关联，句柄仅在本会话尚未结束的任务之间使用，复用时不得接到旧任务。
pub(super) fn parse(text: &str, thread: &str, detail: Option<&str>) -> anyhow::Result<Vec<Value>> {
    ensure!(
        text.len() as u64 <= MAX_BYTES,
        "Codex 原生任务记录超过 64 MiB，未返回不完整列表"
    );
    let mut lines = text.split_inclusive('\n');
    let header: Value = serde_json::from_str(lines.next().context("Codex 原生转录为空")?)?;
    ensure!(
        header["type"] == "session_meta" && header["payload"]["id"] == thread,
        "Codex 原生转录不属于当前会话"
    );
    let mut turn = String::new();
    let mut calls = HashMap::<String, Call>::new();
    let mut seen = HashSet::new();
    let mut handles = HashMap::<String, String>::new();
    let mut tasks = BTreeMap::<String, Value>::new();
    let mut completions = HashMap::<String, Value>::new();
    for line in lines {
        // 正在写入的末行不是完整原生证据；内部损坏不能被跳过后继续拼接生命周期。
        if !line.ends_with('\n') {
            break;
        }
        let row: Value = serde_json::from_str(line).context("Codex 原生任务记录格式无效")?;
        let payload = &row["payload"];
        if row["type"] == "event_msg" && payload["type"] == "task_started" {
            turn = payload["turn_id"].as_str().unwrap_or("").to_owned();
        } else if row["type"] == "turn_context" {
            if let Some(id) = payload["turn_id"].as_str() {
                turn = id.to_owned();
            }
        } else if row["type"] == "event_msg"
            && payload["type"] == "item_completed"
            && payload["item"]["type"] == "CommandExecution"
        {
            let Some(id) = payload["item"]["id"].as_str() else {
                continue;
            };
            if let Some(task) = tasks.get_mut(id) {
                if complete(task, payload, thread, detail == Some(id))
                    && let Some(handle) = PayloadRef::new(task).process_id()
                    && handles.get(handle).is_some_and(|owner| owner == id)
                {
                    handles.remove(handle);
                }
            } else if calls.contains_key(id) {
                let mut end = payload.clone();
                // 普通命令的完成事件可能先于调用回执；只保留有界输出到身份确认时。
                if detail != Some(id) {
                    if let Some(item) = end["item"].as_object_mut() {
                        item.remove("aggregated_output");
                    }
                } else if let Some(output) = end["item"]["aggregated_output"].as_str() {
                    let (tail, truncated) =
                        crate::background_tasks::bounded_tail(output, OUTPUT_BYTES);
                    let tail = tail.to_owned();
                    end["item"]["aggregated_output"] = json!(tail);
                    PayloadMut::new(&mut end).set_output_truncated(truncated);
                }
                completions.insert(id.to_owned(), end);
            }
        } else if row["type"] == "response_item" && payload["type"] == "function_call" {
            let name = payload["name"]
                .as_str()
                .unwrap_or("")
                .strip_prefix("functions.")
                .unwrap_or(payload["name"].as_str().unwrap_or(""));
            if !matches!(name, "exec_command" | "write_stdin") {
                continue;
            }
            let Some(id) = payload["call_id"].as_str().filter(|id| !id.is_empty()) else {
                continue;
            };
            ensure!(
                seen.len() < MAX_CALLS,
                "Codex 原生工具调用过多，未返回不完整任务列表"
            );
            ensure!(
                seen.insert(id.to_owned()),
                "Codex 工具调用身份重复，无法可靠关联后台任务"
            );
            let args: Value = payload["arguments"]
                .as_str()
                .and_then(|raw| serde_json::from_str(raw).ok())
                .unwrap_or(Value::Null);
            // 轮询在调用时绑定所属运行，迟到回执不能借用后来复用相同句柄的新任务。
            let owner = args["session_id"]
                .as_u64()
                .map(|id| id.to_string())
                .or_else(|| args["session_id"].as_str().map(str::to_owned))
                .and_then(|handle| handles.get(&handle).cloned());
            calls.insert(
                id.to_owned(),
                Call {
                    name: name.to_owned(),
                    args,
                    turn: turn.clone(),
                    owner,
                },
            );
        } else if row["type"] == "response_item" && payload["type"] == "function_call_output" {
            let Some(id) = payload["call_id"].as_str() else {
                continue;
            };
            let Some(call) = calls.remove(id) else {
                continue;
            };
            let end = completions.remove(id);
            let Some((outcome, output)) = payload["output"].as_str().and_then(receipt) else {
                continue;
            };
            if call.name == "exec_command" {
                let Outcome::Running(handle) = outcome else {
                    continue;
                };
                let Some(command) = call.args["cmd"].as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                // 两个尚未结束的调用共享句柄时拒绝关联，不能用后者覆盖前者。
                ensure!(
                    !handles.contains_key(handle),
                    "Codex 后台句柄归属冲突，无法确认任务身份"
                );
                let mut task = json!({"id":id,"kind":"shell","name":command,"command":command,
                    "status":"unknown","canStop":false});
                {
                    let mut task_mut = PayloadMut::new(&mut task);
                    task_mut.set_process_id(handle);
                    task_mut.set_turn_id(call.turn);
                }
                if detail == Some(id) {
                    append_output(&mut task, output);
                }
                handles.insert(handle.to_owned(), id.to_owned());
                if let Some(end) = end
                    && complete(&mut task, &end, thread, detail == Some(id))
                {
                    task["outputTruncated"] = json!(
                        task["outputTruncated"] == true
                            || PayloadRef::new(&end).is_output_truncated()
                    );
                    handles.remove(handle);
                }
                tasks.insert(id.to_owned(), task);
            } else {
                let handle = call.args["session_id"]
                    .as_u64()
                    .map(|id| id.to_string())
                    .or_else(|| call.args["session_id"].as_str().map(str::to_owned));
                let Some(handle) = handle else {
                    continue;
                };
                let Some(owner) = call
                    .owner
                    .filter(|owner| handles.get(&handle) == Some(owner))
                else {
                    continue;
                };
                if let Outcome::Running(returned) = &outcome
                    && *returned != handle
                {
                    continue;
                }
                let task = tasks.get_mut(&owner).unwrap();
                if detail == Some(owner.as_str()) {
                    append_output(task, output);
                }
                if let Outcome::Exited(code) = outcome {
                    task["status"] = json!(if code == 0 { "completed" } else { "failed" });
                    task["exitCode"] = json!(code);
                    task["completedAtMs"] = json!(timestamp(&row));
                    handles.remove(&handle);
                }
            }
        }
    }
    Ok(tasks
        .into_values()
        .map(|mut task| {
            if detail != task["id"].as_str()
                && let Some(object) = task.as_object_mut()
            {
                for key in ["output", "outputKind", "outputTruncated"] {
                    object.remove(key);
                }
            }
            task
        })
        .collect())
}

pub(super) fn public(mut task: Value) -> Value {
    crate::public_sanitize::strip_object_internal_keys(&mut task, &[]);
    task
}

pub(super) fn confirm_running(records: &mut [Value], terminals: &[Value], now: u64) {
    for task in records {
        if crate::background_tasks::terminal(&task["status"]).is_some() {
            continue;
        }
        let mut matches = terminals.iter().filter(|item| {
            item["itemId"] == task["id"]
                && &item["processId"]
                    == PayloadRef::new(task)
                        .process_id_value()
                        .unwrap_or(&Value::Null)
        });
        if let Some(current) = matches.next()
            && matches.next().is_none()
        {
            task["status"] = json!("running");
            // 模型调用时间可能包含审批等待，不能当作进程开始；只用同一执行连接的原生命令时间。
            if current["startedAtMs"].as_u64().is_some() {
                task["startedAtMs"] = current["startedAtMs"].clone();
            }
            if let Some(start) = task["startedAtMs"].as_u64().filter(|start| *start <= now) {
                task["elapsedMs"] = json!(now - start);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(id: &str, name: &str, args: Value) -> Value {
        json!({"type":"response_item","timestamp":"2026-11-30T01:00:00Z",
            "payload":{"type":"function_call","call_id":id,"name":name,"arguments":args.to_string()}})
    }
    fn output(id: &str, state: &str, stdout: &str) -> Value {
        json!({"type":"response_item","timestamp":"2026-11-30T01:00:02Z",
            "payload":{"type":"function_call_output","call_id":id,
                "output":format!("Chunk ID: abc\nWall time: 1 seconds\n{state}\nOutput:\n{stdout}")}})
    }
    fn sample(rows: &[Value]) -> String {
        let mut all = vec![
            json!({"type":"session_meta","payload":{"id":"thread"}}),
            json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"turn"}}),
        ];
        all.extend_from_slice(rows);
        all.iter().map(|row| format!("{row}\n")).collect()
    }

    #[test]
    fn background_tasks_require_yield_receipt_not_process_or_stdout() {
        let rows = [
            call("foreground", "exec_command", json!({"cmd":"echo sync"})),
            output(
                "foreground",
                "Process exited with code 0",
                "Process running with session ID 7\n",
            ),
            call(
                "background",
                "functions.exec_command",
                json!({"cmd":"sleep 12"}),
            ),
            output("background", "Process running with session ID 7", "first\n"),
            call("poll", "write_stdin", json!({"session_id":7})),
            output("poll", "Process exited with code 0", "last\n"),
        ];
        let records = parse(&sample(&rows), "thread", Some("background")).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["id"], "background");
        assert_eq!(records[0]["status"], "completed");
        assert_eq!(records[0]["output"], "first\nlast\n");
        assert_eq!(
            records[0]["outputKind"], "recent",
            "轮询输出不冒充原生完整聚合输出"
        );
        assert!(parse(&sample(&rows), "other", None).is_err());
    }

    #[test]
    fn background_tasks_confirm_running_only_with_same_call_and_handle() {
        let rows = [
            call("background", "exec_command", json!({"cmd":"sleep 12"})),
            output("background", "Process running with session ID 7", ""),
        ];
        let original = parse(&sample(&rows), "thread", None).unwrap();
        for terminals in [
            json!([{"itemId":"ordinary","processId":"7"}]),
            json!([{"itemId":"background","processId":"8"}]),
            json!([]),
            json!([{"itemId":"background","processId":"7"},{"itemId":"background","processId":"7"}]),
        ] {
            let mut tasks = original.clone();
            confirm_running(&mut tasks, terminals.as_array().unwrap(), u64::MAX);
            assert_eq!(tasks[0]["status"], "unknown");
        }
        let mut tasks = original;
        confirm_running(
            &mut tasks,
            &[json!({"itemId":"background","processId":"7"})],
            u64::MAX,
        );
        assert_eq!(tasks[0]["status"], "running");
        assert!(
            tasks[0].get("startedAtMs").is_none(),
            "不能把模型发起工具的时间当作进程开始"
        );
        assert_eq!(tasks[0]["canStop"], false);
        assert!(public(tasks.remove(0)).get("_processId").is_none());
    }

    #[test]
    fn background_tasks_handle_reuse_does_not_reopen_or_mix_old_output() {
        let rows = [
            call("first", "exec_command", json!({"cmd":"first"})),
            output("first", "Process running with session ID 7", ""),
            call("poll1", "write_stdin", json!({"session_id":7})),
            output("poll1", "Process exited with code 1", ""),
            call("second", "exec_command", json!({"cmd":"second"})),
            output("second", "Process running with session ID 7", "new"),
        ];
        let mut tasks = parse(&sample(&rows), "thread", Some("second")).unwrap();
        confirm_running(
            &mut tasks,
            &[json!({"itemId":"first","processId":"7"})],
            u64::MAX,
        );
        assert_eq!(tasks[0]["status"], "failed");
        assert_eq!(tasks[1]["status"], "unknown");
        assert_eq!(tasks[1]["output"], "new");
        let conflict = [
            rows[0].clone(),
            rows[1].clone(),
            rows[4].clone(),
            rows[5].clone(),
        ];
        assert!(parse(&sample(&conflict), "thread", None).is_err());
    }

    #[test]
    fn background_tasks_native_completion_is_scoped_and_bounds_output() {
        let rows = [
            call("task", "exec_command", json!({"cmd":"test"})),
            output("task", "Process running with session ID 7", "partial"),
            json!({"type":"event_msg","payload":{"type":"item_completed","thread_id":"thread","turn_id":"turn",
                "started_at_ms":1000,"completed_at_ms":3000,
                "item":{"type":"CommandExecution","id":"task","process_id":"7","status":"completed","exit_code":0,
                    "aggregated_output":"好".repeat(OUTPUT_BYTES)}}}),
        ];
        let result = parse(&sample(&rows), "thread", Some("task")).unwrap();
        assert_eq!(result[0]["status"], "completed");
        assert_eq!(result[0]["outputKind"], "final");
        assert_eq!(result[0]["outputTruncated"], true);
        assert!(result[0]["output"].as_str().unwrap().len() <= OUTPUT_BYTES);
        assert_eq!(result[0]["startedAtMs"], 1000);
        let reordered = [rows[0].clone(), rows[2].clone(), rows[1].clone()];
        let early = parse(&sample(&reordered), "thread", Some("task")).unwrap();
        assert_eq!(
            early[0]["status"], "completed",
            "完成事件先于启动回执落盘时仍按身份关联"
        );
        assert_eq!(early[0]["outputTruncated"], true);
        for field in ["thread_id", "turn_id"] {
            let mut changed = rows.clone();
            changed[2]["payload"][field] = json!("other");
            assert_eq!(
                parse(&sample(&changed), "thread", None).unwrap()[0]["status"],
                "unknown"
            );
        }
        assert!(parse(&(sample(&rows) + "{broken\n"), "thread", None).is_err());
        assert_eq!(
            parse(&(sample(&rows) + "{partial"), "thread", None)
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn background_tasks_late_poll_cannot_settle_a_reused_handle() {
        let rows = [
            call("first", "exec_command", json!({"cmd":"first"})),
            output("first", "Process running with session ID 7", ""),
            call("late-poll", "write_stdin", json!({"session_id":7})),
            json!({"type":"event_msg","payload":{"type":"item_completed","thread_id":"thread","turn_id":"turn",
                "item":{"type":"CommandExecution","id":"first","process_id":"7","status":"completed","exit_code":0}}}),
            call("second", "exec_command", json!({"cmd":"second"})),
            output("second", "Process running with session ID 7", "second"),
            output("late-poll", "Process exited with code 9", "old output"),
        ];
        let tasks = parse(&sample(&rows), "thread", Some("second")).unwrap();
        assert_eq!(tasks[0]["status"], "completed");
        assert_eq!(tasks[1]["status"], "unknown");
        assert_eq!(tasks[1]["output"], "second");
    }

    #[test]
    fn public_strips_all_internal_receipt_keys() {
        let cleaned = public(json!({
            "id": "cmd-1",
            "status": "running",
            "_processId": "p-1",
            "_turnId": "turn-1",
            "_futureInternal": true
        }));
        crate::public_sanitize::assert_no_leaked_internal_keys(
            &cleaned,
            crate::public_sanitize::SanitizeProfile::Strict,
        );
        assert_eq!(cleaned["id"], "cmd-1");
        assert!(cleaned.get("_processId").is_none());
        assert!(cleaned.get("_turnId").is_none());
        assert!(cleaned.get("_futureInternal").is_none());
    }
}
