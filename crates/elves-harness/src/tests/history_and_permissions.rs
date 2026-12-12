//! 历史分页与游标校验、分支/编辑、后台任务 API、外部写入保护、会话权限/默认配置、Fast 切换与只读子代理测试。

use super::helpers::*;
use crate::http_api::*;
use crate::*;

#[tokio::test]
async fn harness_history_running_turn_restores_all_messages() {
    let (directory, authorization, id) = harness_history_fixture("inProgress", false, false).await;
    let controller = &authorization.controller;
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let turn = &history["data"][0];
    assert_eq!(turn["items"].as_array().unwrap().len(), 114);
    assert_eq!(turn["items"][0]["content"][0]["text"], "继续");
    assert_eq!(turn["items"][113]["id"], "item-113");
    assert_eq!(turn["itemsView"], "full");
    assert_eq!(turn["itemsComplete"], true);
    assert_eq!(turn["itemsPageComplete"], true);
    assert!(turn["itemsNextCursor"].is_null());
    let requests = harness_history_requests(directory.path());
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[1]["params"]["cursor"], "items:40");
    assert_eq!(requests[2]["params"]["cursor"], "items:80");
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_history_finished_turn_keeps_input_and_advances_item_cursor() {
    for status in ["completed", "interrupted"] {
        let (directory, authorization, id) = harness_history_fixture(status, false, false).await;
        let controller = &authorization.controller;
        let history = controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        let turn = &history["data"][0];
        assert_eq!(turn["items"].as_array().unwrap().len(), 42);
        assert_eq!(turn["items"][0]["content"][0]["text"], "继续");
        assert_eq!(turn["items"][0]["remoteHistoryContext"], true);
        assert_eq!(turn["itemsView"], "summary");
        assert_eq!(turn["itemsComplete"], false);
        assert_eq!(turn["itemsPageComplete"], true);
        assert_eq!(turn["itemsNextCursor"], "items:40");
        assert_eq!(turn["newestSnapshotItemId"], "item-113");
        assert_eq!(
            history["itemsPaginationByTurnId"]["history-turn"]["nextCursor"],
            turn["itemsNextCursor"]
        );
        let mut ids: std::collections::HashSet<String> = turn["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap().to_owned())
            .collect();
        let mut cursor = turn["itemsNextCursor"].clone();
        for expected in ["items:80", ""] {
            let page = controller.call_authorized("history",
                json!({"threadId":id,"turnId":"history-turn","itemCursor":cursor,"turnStatus":status}),
                &authorization).await.unwrap();
            assert_ne!(page["itemsNextCursor"], cursor);
            assert_eq!(page["itemsNextCursor"].as_str().unwrap_or(""), expected);
            ids.extend(
                page["data"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|item| item["id"].as_str().unwrap().to_owned()),
            );
            cursor = page["itemsNextCursor"].clone();
            assert_eq!(page["itemsComplete"], cursor.is_null());
        }
        assert_eq!(ids.len(), 114);
        let requests = harness_history_requests(directory.path());
        assert_eq!(requests.len(), 4, "终态轮次只补开头，较早过程仍按需翻页");
        assert_eq!(requests[1]["params"]["sortDirection"], "asc");
        assert_eq!(requests[2]["params"]["cursor"], "items:40");
        assert_eq!(requests[3]["params"]["cursor"], "items:80");
        controller
            .engines
            .codex()
            .enabled
            .store(false, Ordering::Release);
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_history_rejects_cursor_cycles_and_invalid_client_cursor() {
    let (directory, authorization, id) = harness_history_fixture("inProgress", true, false).await;
    let controller = &authorization.controller;
    let error = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("游标循环"));
    assert_eq!(harness_history_requests(directory.path()).len(), 3);
    let error = controller
        .call_authorized(
            "history",
            json!({"threadId":id,"turnId":"history-turn","itemCursor":42}),
            &authorization,
        )
        .await
        .unwrap_err();
    assert_eq!(error.downcast_ref::<ApiError>().unwrap().status_code(), 400);
    assert_eq!(harness_history_requests(directory.path()).len(), 3);
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_history_rejects_items_from_another_turn() {
    let (_directory, authorization, id) = harness_history_fixture("completed", false, true).await;
    let controller = &authorization.controller;
    let error = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("归属"));
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
}

async fn harness_history_fixture(
    status: &str,
    cursor_loop: bool,
    foreign_turn: bool,
) -> (tempfile::TempDir, HarnessAuthorization, String) {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"ready"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap().to_owned();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let items: Vec<_> = (0..114).map(|index| {
        let item_id = format!("item-{index:03}");
        if index == 0 {
            json!({"id":item_id,"type":"userMessage","content":[{"type":"text","text":"继续"}]})
        } else if index == 1 || index == 113 {
            json!({"id":item_id,"type":"agentMessage","text":if index==1 {"开始处理"} else {"处理完成"}})
        } else {
            json!({"id":item_id,"type":"commandExecution","command":"echo check","status":"completed"})
        }
    }).collect();
    controller.engines.codex().seed_test_history(
        json!({"threadId":id,"turns":[{"id":"history-turn","status":status,"startedAt":1000,"items":items}],
            "cursorLoop":cursor_loop,"foreignTurn":foreign_turn})).await.unwrap();
    (directory, authorization, id)
}

#[tokio::test]
async fn background_task_api_confirms_native_receipts_and_excludes_foreground_terminals() {
    let (directory, auth) = harness_fixture().await;
    let ctrl = &auth.controller;
    let created = ctrl
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"ready"}),
            &auth,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let home = directory.path().join("codex-home");
    let sessions = home.join("sessions");
    std::fs::create_dir_all(&sessions).unwrap();
    let path = sessions.join("rollout-test.jsonl");
    let rows = [
        json!({"type":"session_meta","payload":{"id":id}}),
        json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"turn"}}),
        json!({"type":"response_item","timestamp":"2026-11-30T00:00:00Z","payload":{
            "type":"function_call","name":"exec_command","call_id":"B","arguments":"{\"cmd\":\"background\"}"}}),
        json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"B",
            "output":"Chunk ID: test\nWall time: 10 seconds\nProcess running with session ID 222\nOutput:\nstarted"}}),
    ];
    std::fs::write(
        &path,
        rows.iter()
            .map(|row| format!("{row}\n"))
            .collect::<String>(),
    )
    .unwrap();
    let db = rusqlite::Connection::open(home.join("state_5.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)")
        .unwrap();
    db.execute(
        "INSERT INTO threads VALUES (?1,?2)",
        rusqlite::params![id, path.to_string_lossy()],
    )
    .unwrap();
    drop(db);
    std::fs::write(
        directory.path().join("fixture-terminals.json"),
        json!({
            (id):[{"itemId":"A","processId":"111","command":"ordinary"},
                {"itemId":"B","processId":"222","command":"background"}]
        })
        .to_string(),
    )
    .unwrap();
    let active = ctrl
        .call_authorized("backgroundTasks", json!({"threadId":id}), &auth)
        .await
        .unwrap();
    assert_eq!(active["supported"], true);
    assert_eq!(active["items"].as_array().unwrap().len(), 1);
    assert_eq!(active["items"][0]["id"], "B");
    assert_eq!(active["items"][0]["canStop"], false);
    assert!(active["items"][0].get("_processId").is_none());
    let sidebar_running = ctrl
        .call_authorized("sidebar", json!({}), &auth)
        .await
        .unwrap();
    let sidebar_row = sidebar_running["recent"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == id)
        .expect("Codex 会话应出现在侧栏");
    assert_eq!(
        sidebar_row["backgroundTaskItems"].as_array().map(Vec::len),
        Some(1),
        "侧栏仅应包含已核对原生转后台回执的运行中任务，不含普通前台命令"
    );
    assert_eq!(sidebar_row["backgroundTaskItems"][0]["id"], "B");
    let detail_running = ctrl
        .call_authorized("thread", json!({"threadId": id}), &auth)
        .await
        .unwrap();
    assert_eq!(
        detail_running["thread"]["backgroundTaskItems"]
            .as_array()
            .map(Vec::len),
        Some(1),
        "详情接口应同步返回 backgroundTaskItems，防止持久侧边 reloadThread 闪烁"
    );
    assert_eq!(
        detail_running["thread"]["backgroundTaskItems"][0]["id"],
        "B"
    );
    let history = ctrl
        .call_authorized("backgroundTaskRecords", json!({"threadId":id}), &auth)
        .await
        .unwrap();
    assert_eq!(history["records"], json!([]));
    let end = json!({"type":"event_msg","payload":{"type":"item_completed","thread_id":id,"turn_id":"turn",
        "started_at_ms":1000,"completed_at_ms":2000,
        "item":{"type":"CommandExecution","id":"B","process_id":"222","status":"completed","exit_code":0,
            "aggregated_output":"final output"}}});
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    writeln!(file, "{end}").unwrap();
    drop(file);
    let history = ctrl
        .call_authorized("backgroundTaskRecords", json!({"threadId":id}), &auth)
        .await
        .unwrap();
    assert_eq!(history["records"].as_array().unwrap().len(), 1);
    assert_eq!(history["records"][0]["status"], "completed");
    assert!(history["records"][0].get("output").is_none());
    let detail = ctrl
        .call_authorized(
            "backgroundTaskDetail",
            json!({"threadId":id,"taskId":"B"}),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(detail["task"]["output"], "final output");
    assert_eq!(detail["task"]["outputKind"], "final");
    let active = ctrl
        .call_authorized("backgroundTasks", json!({"threadId":id}), &auth)
        .await
        .unwrap();
    assert_eq!(
        active["items"],
        json!([]),
        "迟到的终端快照不能复活已完成任务"
    );
    let sidebar_done = ctrl
        .call_authorized("sidebar", json!({}), &auth)
        .await
        .unwrap();
    let sidebar_done_row = sidebar_done["recent"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == id)
        .expect("Codex 会话应出现在侧栏");
    assert_eq!(
        sidebar_done_row["backgroundTaskItems"],
        json!([]),
        "后台任务完成后侧栏应撤下运行中任务明细"
    );
    let detail_done = ctrl
        .call_authorized("thread", json!({"threadId": id}), &auth)
        .await
        .unwrap();
    assert_eq!(detail_done["thread"]["backgroundTaskItems"], json!([]));
    let requests = harness_engine_requests(directory.path());
    assert!(
        !requests
            .iter()
            .any(|q| q["method"] == "thread/backgroundTerminals/terminate"
                || q["method"] == "turn/interrupt")
    );
    ctrl.engines.codex().enabled.store(false, Ordering::Release);
    ctrl.engines.codex().release().await;
}

#[tokio::test]
async fn background_task_api_rejects_codex_terminals_and_quarantines_legacy_records() {
    let (directory, auth) = harness_fixture().await;
    let ctrl = &auth.controller;
    let created = ctrl
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"ready"}),
            &auth,
        )
        .await
        .unwrap();
    let t = created["threadId"].as_str().unwrap();
    let other = ctrl
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"other"}),
            &auth,
        )
        .await
        .unwrap();
    let other = other["threadId"].as_str().unwrap();
    std::fs::write(directory.path().join("fixture-terminals.json"),serde_json::to_vec(&json!({
        (t):[{"itemId":"A","processId":"111","command":"first"},{"itemId":"B","processId":"222","command":"second"}],
        (other):[{"itemId":"A","processId":"333","command":"separate"}]})).unwrap()).unwrap();
    let legacy = json!({"id":"A","status":"completed","elapsedMs":522,"exitCode":0,
        "command":"git status --short --branch","nativeProcessId":"111"});
    ctrl.engines
        .codex()
        .seed_test_background_records(
            t,
            vec![
                legacy.clone(),
                json!({"id":"B","status":"unknown","nativeProcessId":"222"}),
            ],
        )
        .await
        .unwrap();
    ctrl.engines
        .codex()
        .seed_test_background_records(
            other,
            vec![json!({
        "id":"A","status":"completed","command":"separate"})],
        )
        .await
        .unwrap();
    for id in [t, other] {
        for action in ["backgroundTasks", "backgroundTaskRecords"] {
            let failure = ctrl
                .call_authorized(action, json!({"threadId":id}), &auth)
                .await
                .unwrap_err();
            assert_eq!(
                failure.downcast_ref::<ApiError>().unwrap().status_code(),
                503
            );
            assert!(
                failure.to_string().contains("原生后台任务回执"),
                "旧终端记录不能冒充后台任务历史"
            );
        }
        for task in ["A", "B"] {
            let failure = ctrl
                .call_authorized(
                    "backgroundTaskDetail",
                    json!({"threadId":id,"taskId":task}),
                    &auth,
                )
                .await
                .unwrap_err();
            assert_eq!(
                failure.downcast_ref::<ApiError>().unwrap().status_code(),
                503
            );
            assert!(failure.to_string().contains("普通命令"));
        }
    }
    let payload = json!({"threadId":t,"taskId":"A","token":"legacy-token"});
    assert!(
        validate_background_task(
            "stopBackgroundTask",
            &json!({"threadId":t,"taskId":"A","token":"a","processId":"333"})
        )
        .is_err()
    );
    ctrl.auth
        .update_access_policy_for_test(|policy| policy.read_only = true);
    assert!(
        ctrl.call_authorized("stopBackgroundTask", payload.clone(), &auth)
            .await
            .is_err()
    );
    ctrl.auth
        .update_access_policy_for_test(|policy| policy.read_only = false);
    let stopped = ctrl
        .call_authorized("stopBackgroundTask", payload, &auth)
        .await
        .unwrap_err();
    assert_eq!(
        stopped.downcast_ref::<ApiError>().unwrap().status_code(),
        409
    );
    assert!(stopped.to_string().contains("普通命令"));
    // 旧记录由安装程序归档；业务库和后台任务接口均不读取它们。
    let saved: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
    assert!(
        saved.get("taskRecords").is_none(),
        "主存档不再携带旧后台任务记录"
    );
    let kept: Value = serde_json::from_slice(
        &std::fs::read(
            directory
                .path()
                .join("migrations/test-background-records.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(kept[t][0], legacy, "隔离旧记录不能删除或改写");
    assert_eq!(kept[t].as_array().unwrap().len(), 2);
    assert_eq!(kept[other][0]["command"], "separate");
    let requests = harness_engine_requests(directory.path());
    assert!(
        !requests.iter().any(|q| q["method"]
            .as_str()
            .is_some_and(|m| m.starts_with("thread/backgroundTerminals/")
                || m == "thread/items/list"
                || m == "turn/interrupt")),
        "后台任务入口不得查询并误收终端，也不能补查旧记录或停止普通命令"
    );
    ctrl.engines.codex().enabled.store(false, Ordering::Release);
    ctrl.engines.codex().release().await;
}

#[tokio::test]
async fn harness_external_writer_read_preserves_history_and_recovers_without_resume() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let id = uuid::Uuid::new_v4().to_string();
    controller
        .engines
        .codex()
        .seed_test_subagents(json!({"rows":[{
            "id":id,"name":"外部持有的会话","cwd":directory.path(),"ephemeral":false,
            "threadSource":"user","source":"vscode","status":{"type":"idle"},
            "turns":[],"createdAt":1,"updatedAt":1
        }]}))
        .await
        .unwrap();
    let read = || controller.call_authorized("thread", json!({"threadId":id}), &authorization);
    let initial = read().await.unwrap();
    assert_eq!(initial["thread"]["externalWriter"], false);
    let locks = directory.path().join("codex-home/thread-writer-locks");
    assert!(!locks.exists(), "读取不能创建原生锁目录");
    std::fs::create_dir_all(&locks).unwrap();
    let lock_path = locks.join(format!("{id}.lock"));
    let owner = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&lock_path)
        .unwrap();
    std::fs::write(&lock_path, b"native-lock-marker").unwrap();
    assert_eq!(
        read().await.unwrap()["thread"]["externalWriter"],
        false,
        "未被加锁的残留文件不能显示外部占用"
    );
    owner.lock().unwrap();
    let blocked = read().await.unwrap();
    assert_eq!(blocked["thread"]["externalWriter"], true);
    assert_eq!(blocked["thread"]["readOnly"], true);
    assert_eq!(
        blocked["thread"]["readOnlyReason"],
        "请先在那边关闭会话，才能在这里继续。"
    );
    controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    owner.unlock().unwrap();
    let released = read().await.unwrap();
    assert_eq!(released["thread"]["externalWriter"], false);
    assert_eq!(released["thread"]["readOnly"], false);
    assert_eq!(std::fs::read(&lock_path).unwrap(), b"native-lock-marker");
    assert!(
        harness_engine_requests(directory.path())
            .iter()
            .all(|frame| !matches!(
                frame["method"].as_str(),
                Some(
                    "thread/resume"
                        | "turn/start"
                        | "thread/fork"
                        | "thread/delete"
                        | "thread/unsubscribe"
                )
            )),
        "检查和重试只读取，不产生写操作"
    );
    // 模拟原生连接已由本服务恢复并持有 writer；同代次的锁不能阻止本服务继续输入。
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"测试自身写入者"}),
            &authorization,
        )
        .await
        .unwrap();
    owner.lock().unwrap();
    let own = read().await.unwrap();
    assert_eq!(own["thread"]["externalWriter"], false);
    assert_eq!(own["thread"]["readOnly"], false);
    owner.unlock().unwrap();
    drop(owner);
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
}

fn harness_history_requests(directory: &FsPath) -> Vec<Value> {
    harness_engine_requests(directory)
        .into_iter()
        .filter(|frame| frame["method"] == "thread/items/list")
        .collect()
}

#[tokio::test]
async fn harness_fork_history_is_persistent_inclusive_paginated_and_idempotent() {
    let (directory, authorization, id) = harness_history_fixture("completed", false, false).await;
    let controller = &authorization.controller;
    let turns: Vec<_> = (0..105).map(|index| json!({
        "id":format!("fork-turn-{index}"),"status":"completed",
        "items":[{"id":format!("fork-user-{index}"),"type":"userMessage",
            "content":[{"type":"text","text":format!("问题 {index}")}]},
            {"id":format!("fork-agent-{index}"),"type":"agentMessage","text":format!("回复 {index}")}]
    })).collect();
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":id,"turns":turns}))
        .await
        .unwrap();
    let payload = json!({"threadId":id,"turnId":"fork-turn-1"});
    let mut receipt = controller
        .execute(
            authorization.device.clone(),
            "fork-once".into(),
            "forkThread".into(),
            payload.clone(),
        )
        .await
        .unwrap();
    // HTTP 等待窗口可能先返回 pending；后续只能核对同一请求，不能重新生成分支操作 ID。
    tokio::time::timeout(Duration::from_secs(90), async {
        while receipt["state"] == "pending" {
            tokio::time::sleep(Duration::from_millis(100)).await;
            receipt = controller
                .execute(
                    authorization.device.clone(),
                    "fork-once".into(),
                    "forkThread".into(),
                    payload.clone(),
                )
                .await
                .unwrap();
        }
    })
    .await
    .unwrap();
    assert_eq!(receipt["state"], "completed");
    let result = &receipt["result"];
    let branch = result["threadId"].as_str().unwrap();
    assert_ne!(branch, id);
    assert_eq!(result["sourceThreadId"], id);
    let replay = controller
        .execute(
            authorization.device.clone(),
            "fork-once".into(),
            "forkThread".into(),
            payload,
        )
        .await
        .unwrap();
    assert_eq!(replay, receipt);
    let history = controller
        .call_authorized("history", json!({"threadId":branch}), &authorization)
        .await
        .unwrap();
    assert_eq!(history["data"].as_array().unwrap().len(), 2);
    assert_eq!(history["data"][0]["id"], "fork-turn-1");
    assert_eq!(history["data"][1]["id"], "fork-turn-0");
    let detail = controller
        .call_authorized("thread", json!({"threadId":branch}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["ephemeral"], false);
    assert_eq!(detail["thread"]["capabilities"]["forkThread"], true);
    assert_eq!(detail["thread"]["forkedFrom"]["threadId"], id);
    assert_eq!(detail["thread"]["title"], "隔离会话 (2)");
    assert_eq!(
        std::fs::canonicalize(detail["thread"]["cwd"].as_str().unwrap()).unwrap(),
        std::fs::canonicalize(directory.path()).unwrap()
    );
    let original = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(original["data"][0]["id"], "fork-turn-104");
    let persisted: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
    assert_eq!(persisted["forkSources"][branch]["threadId"], id);
    let before_latest = harness_engine_requests(directory.path());
    let write_count = before_latest
        .iter()
        .filter(|frame| frame["method"] == "turn/start")
        .count();
    let latest = controller
        .call_authorized("forkThread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let latest_detail = controller
        .call_authorized(
            "thread",
            json!({"threadId":latest["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(latest_detail["thread"]["title"], "隔离会话 (3)");
    let latest_history = controller
        .call_authorized(
            "history",
            json!({"threadId":latest["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(latest_history["data"][0]["id"], "fork-turn-104");
    let requests = harness_engine_requests(directory.path());
    let forks: Vec<_> = requests
        .iter()
        .filter(|frame| frame["method"] == "thread/fork")
        .collect();
    assert_eq!(forks.len(), 2);
    assert_eq!(forks[0]["params"]["lastTurnId"], "fork-turn-1");
    assert_eq!(forks[0]["params"]["ephemeral"], false);
    assert_eq!(forks[0]["params"]["excludeTurns"], true);
    assert!(forks[1]["params"].get("lastTurnId").is_none());
    assert_eq!(
        requests
            .iter()
            .filter(|frame| frame["method"] == "turn/start")
            .count(),
        write_count
    );
    assert!(
        !requests
            .iter()
            .any(|frame| frame["method"] == "thread/revert")
    );
    assert!(
        requests
            .iter()
            .any(|frame| frame["method"] == "thread/turns/list"
                && frame["params"]["cursor"] == "turns:100")
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_fork_guards_side_running_foreign_turn_and_destination() {
    let (directory, authorization, id) = harness_history_fixture("inProgress", false, false).await;
    let controller = &authorization.controller;
    // 侧边会话从主会话最近轮次的原生 turn_context 继承协作模式（5936c9c8），夹具补写这条记录，
    // 否则下面的 createSideThread 会因缺少模式记录返回 503。
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":id,"contexts":[{"turn_id":"history-turn",
            "collaboration_mode":{"mode":"default","settings":{"developer_instructions":null}}}]}))
        .await
        .unwrap();
    for payload in [
        json!({"threadId":id,"turnId":"history-turn"}),
        json!({"threadId":id,"turnId":"foreign-turn"}),
        json!({"threadId":id,"cwd":"C:/other"}),
        json!({"threadId":id,"worktree":true}),
        json!({"threadId":id,"ephemeral":true}),
    ] {
        assert!(
            controller
                .call_authorized("forkThread", payload, &authorization)
                .await
                .is_err()
        );
    }
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/fork")
    );
    // 最新分支不停止源会话；只有新分支中的执行轮次变成中断快照。
    let latest = controller
        .call_authorized("forkThread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let original = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(original["data"][0]["status"], "inProgress");
    let branch = controller
        .call_authorized(
            "history",
            json!({"threadId":latest["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(branch["data"][0]["status"], "interrupted");
    let side = controller
        .call_authorized("createSideThread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let side_id = side["threadId"].as_str().unwrap();
    assert!(
        controller
            .call_authorized("forkThread", json!({"threadId":side_id}), &authorization)
            .await
            .is_err()
    );
    let requests = harness_engine_requests(directory.path());
    assert!(!requests.iter().any(
        |frame| frame["method"] == "thread/fork" && frame["params"]["threadId"] == side_id
    ));
    assert!(
        !requests
            .iter()
            .any(|frame| frame["method"] == "turn/interrupt")
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_fork_name_failure_keeps_created_thread_and_inherits_permissions() {
    let (directory, authorization, id) = harness_history_fixture("completed", false, false).await;
    let controller = &authorization.controller;
    controller
        .call_authorized(
            "rename",
            json!({"threadId":id,"title":"reject-fork-name"}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .call_authorized(
            "setPermissions",
            json!({"threadId":id,"permissionMode":"full-access"}),
            &authorization,
        )
        .await
        .unwrap();
    let result = controller
        .call_authorized("forkThread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(result["ok"], true);
    assert!(
        result["warning"]
            .as_str()
            .unwrap()
            .contains("标题设置未确认")
    );
    let branch = result["threadId"].as_str().unwrap();
    let detail = controller
        .call_authorized("thread", json!({"threadId":branch}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["permissionMode"], "full-access");
    let requests = harness_engine_requests(directory.path());
    let fork = requests
        .iter()
        .find(|frame| frame["method"] == "thread/fork")
        .unwrap();
    assert_eq!(fork["params"]["sandbox"], "danger-full-access");
    assert_eq!(
        requests
            .iter()
            .filter(|frame| frame["method"] == "thread/fork")
            .count(),
        1
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_history_edit_reverts_paginated_suffix_and_preserves_original_inputs() {
    let (directory, authorization, id) = harness_history_fixture("completed", false, false).await;
    let controller = &authorization.controller;
    let turns: Vec<_> = (0..105).map(|index| json!({
        "id":format!("round-{index}"),"status":"completed","startedAt":1000+index,
        "items":[{"id":format!("user-{index}"),"type":"userMessage","content":[
            {"type":"text","text":format!("问题 {index}"),"text_elements":[{"start":0,"end":1}]},
            {"type":"image","url":"data:image/png;base64,fixture"},
            {"type":"skill","name":"review","path":"C:/fixture/SKILL.md"}
        ]}]
    })).collect();
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":id,"turns":turns}))
        .await
        .unwrap();
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["capabilities"]["messageEditHistory"], true);
    assert_eq!(detail["thread"]["messageEditReady"], true);
    let first_page = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(
        first_page["data"][0]["items"][0]["messageMetadata"]["editable"],
        true
    );
    let older = controller
        .call_authorized(
            "history",
            json!({"threadId":id,"cursor":"turns:102"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(older["data"][1]["id"], "round-1");
    assert_eq!(
        older["data"][1]["items"][0]["messageMetadata"]["editable"],
        true
    );
    let payload = json!({"threadId":id,"turnId":"round-1","messageId":"user-1",
        "historyHead":detail["thread"]["editHistoryHead"],"clientUserMessageId":"historical-edit",
        "prompt":"修改较早的问题","model":"gpt-6.1-sol","reasoningEffort":"low"});
    let result = controller
        .call_authorized("editMessage", payload.clone(), &authorization)
        .await
        .unwrap();
    assert_eq!(result["deliveryState"], "accepted");
    assert_eq!(result["clientUserMessageId"], "historical-edit");
    let replay = controller
        .call_authorized("editMessage", payload.clone(), &authorization)
        .await
        .unwrap();
    assert_eq!(replay, result);
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(history["data"].as_array().unwrap().len(), 2);
    assert_eq!(history["data"][1]["id"], "round-0");
    assert!(!history["data"].to_string().contains("user-1\""));
    let requests = harness_engine_requests(directory.path());
    let edits: Vec<_> = requests
        .iter()
        .filter(|frame| frame["method"] == "thread/revert")
        .collect();
    assert_eq!(edits.len(), 1);
    assert_eq!(edits[0]["params"]["beforeTurnId"], "round-1");
    assert!(
        requests
            .iter()
            .any(|frame| frame["method"] == "thread/turns/list"
                && frame["params"]["cursor"] == "turns:100")
    );
    let start = requests
        .iter()
        .rfind(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(start["params"]["input"][0]["text"], "修改较早的问题");
    assert_eq!(start["params"]["input"][0]["text_elements"], json!([]));
    assert_eq!(
        start["params"]["input"].as_array().unwrap()[1..],
        turns[1]["items"][0]["content"].as_array().unwrap()[1..]
    );
    assert_eq!(start["params"]["effort"], "low");
    assert!(
        !requests.iter().any(
            |frame| frame["method"] == "thread/read" && frame["params"]["includeTurns"] == true
        )
    );
    let mut collision = payload;
    collision["prompt"] = json!("同 ID 不同内容");
    assert!(
        controller
            .call_authorized("editMessage", collision, &authorization)
            .await
            .is_err()
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_history_edit_rejects_stale_foreign_and_running_targets_before_revert() {
    let (directory, authorization, id) = harness_history_fixture("completed", false, false).await;
    let controller = &authorization.controller;
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let baseline = json!({"threadId":id,"turnId":"history-turn","messageId":"item-000",
        "historyHead":detail["thread"]["editHistoryHead"],"clientUserMessageId":"stale-edit","prompt":"新内容"});
    let mut stale = baseline.clone();
    stale["historyHead"] = json!("old-history-head");
    assert!(
        controller
            .call_authorized("editMessage", stale, &authorization)
            .await
            .is_err()
    );
    let mut foreign = baseline.clone();
    foreign["messageId"] = json!("another-message");
    assert!(
        controller
            .call_authorized("editMessage", foreign, &authorization)
            .await
            .is_err()
    );
    controller.engines.codex().seed_test_history(json!({"threadId":id,"turns":[{
        "id":"history-turn","status":"inProgress","items":[{"id":"item-000","type":"userMessage",
            "content":[{"type":"text","text":"继续"}]}]
    }]})).await.unwrap();
    assert!(
        controller
            .call_authorized("editMessage", baseline, &authorization)
            .await
            .is_err()
    );
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/revert")
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_history_edit_unknown_send_confirms_only_the_same_new_message_without_replay() {
    let (directory, authorization, id) = harness_history_fixture("completed", false, false).await;
    let controller = &authorization.controller;
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let payload = json!({"threadId":id,"turnId":"history-turn","messageId":"item-000",
        "historyHead":detail["thread"]["editHistoryHead"],"clientUserMessageId":"uncertain-edit",
        "prompt":"uncertain 历史编辑"});
    assert!(
        controller
            .call_authorized("editMessage", payload.clone(), &authorization)
            .await
            .is_err()
    );
    let replay = controller
        .call_authorized("editMessage", payload.clone(), &authorization)
        .await
        .unwrap();
    assert_eq!(replay["outcomeUnknown"], true);
    let state = controller
        .call_authorized(
            "sendState",
            json!({"threadId":id,"clientUserMessageId":"uncertain-edit"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(state["deliveryState"], "accepted");
    assert_eq!(state["clientUserMessageId"], "uncertain-edit");
    let replay = controller
        .call_authorized("editMessage", payload, &authorization)
        .await
        .unwrap();
    assert_eq!(replay, state);
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "thread/revert")
            .count(),
        1
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_history_edit_allows_paused_queue_and_blocks_unconfirmed_messages() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let wait_idle = |thread_id: &str| {
        let controller = controller.clone();
        let authorization = authorization.clone();
        let tid = thread_id.to_owned();
        async move {
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    let detail = controller
                        .call_authorized("thread", json!({"threadId":tid}), &authorization)
                        .await
                        .unwrap();
                    if detail["thread"]["status"]["type"] == "idle" {
                        return detail;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .unwrap()
        }
    };
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait 首轮执行"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap().to_owned();
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"排队待保留","clientUserMessageId":"codex-paused-q1"}),
            &authorization,
        )
        .await
        .unwrap();
    let q2_resp = controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"排队草稿待保留","clientUserMessageId":"codex-paused-q2"}),
            &authorization,
        )
        .await
        .unwrap();
    let q2_msg = q2_resp["queuedMessages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["clientUserMessageId"] == "codex-paused-q2")
        .unwrap()
        .clone();
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let detail = wait_idle(&id).await;
    assert_eq!(
        detail["thread"]["messageEditReady"], true,
        "点击停止后保留已暂停排队消息时，Codex 仍须允许编辑历史消息"
    );
    assert!(
        detail["thread"]["editableMessage"].is_object(),
        "兼容字段 editableMessage 须与 messageEditReady 同口径保持可用"
    );
    assert_eq!(
        detail["thread"]["queuedMessages"].as_array().unwrap().len(),
        2
    );
    assert_eq!(detail["thread"]["queuedMessages"][0]["paused"], true);
    assert_eq!(detail["thread"]["queuedMessages"][1]["paused"], true);
    // 取回其中一条作为排队编辑草稿后，仍须允许编辑历史；重发后再撤销取回仍保持系统暂停。
    controller
        .call_authorized(
            "beginQueuedEdit",
            json!({
                "threadId": id,
                "messageId": q2_msg["id"],
                "editId": "draft-paused-q2",
                "originalText": q2_msg["text"],
                "clientUserMessageId": "codex-paused-q2",
                "createdAt": q2_msg["createdAt"]
            }),
            &authorization,
        )
        .await
        .unwrap();
    let detail_with_draft = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(
        detail_with_draft["thread"]["messageEditReady"], true,
        "存在排队取回草稿（editing）时，Codex 仍须允许编辑历史消息"
    );
    assert_eq!(
        detail_with_draft["thread"]["queuedEdits"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let first_turn = &history["data"][0];
    let turn_id = first_turn["id"].as_str().unwrap().to_owned();
    let message_id = first_turn["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "userMessage")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let edited = controller
        .call_authorized(
            "editMessage",
            json!({
                "threadId": id,
                "turnId": turn_id,
                "messageId": message_id,
                "historyHead": detail_with_draft["thread"]["editHistoryHead"],
                "clientUserMessageId": "codex-edit-with-paused-queue",
                "prompt": "修改首轮内容"
            }),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(edited["deliveryState"], "accepted");
    let uncertain_detail = wait_idle(&id).await;
    let queue_after = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(
        queue_after["queuedMessages"].as_array().unwrap().len(),
        1,
        "编辑重发完成后，原已暂停排队消息必须保留且不被自动续发"
    );
    assert_eq!(queue_after["queuedMessages"][0]["paused"], true);
    let canceled_draft = controller
        .call_authorized(
            "cancelQueuedEdit",
            json!({"threadId":id,"editId":"draft-paused-q2"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(
        canceled_draft["queuedMessages"].as_array().unwrap().len(),
        2
    );
    assert_eq!(canceled_draft["queuedMessages"][1]["paused"], true);
    let reverts = harness_engine_requests(directory.path())
        .into_iter()
        .filter(|frame| frame["method"] == "thread/revert" && frame["params"]["threadId"] == id)
        .count();
    assert_eq!(reverts, 1);

    // 存在送达状态未确认消息（direct-unknown）时，必须阻断历史编辑并下发 messageEditReady=false。
    let uncertain_history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let latest_turn = &uncertain_history["data"][0];
    let latest_turn_id = latest_turn["id"].as_str().unwrap().to_owned();
    let latest_msg_id = latest_turn["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "userMessage")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(
        controller
            .call_authorized(
                "send",
                json!({
                    "threadId": id,
                    "prompt": "uncertain 未确认发送",
                    "clientUserMessageId": "codex-uncertain-block"
                }),
                &authorization,
            )
            .await
            .is_err()
    );
    let blocked_detail = wait_idle(&id).await;
    assert_eq!(blocked_detail["thread"]["status"]["type"], "idle");
    assert_eq!(blocked_detail["thread"]["messageEditReady"], false);
    assert!(blocked_detail["thread"]["editableMessage"].is_null());
    let blocked_err = controller
        .call_authorized(
            "editMessage",
            json!({
                "threadId": id,
                "turnId": latest_turn_id,
                "messageId": latest_msg_id,
                "historyHead": uncertain_detail["thread"]["editHistoryHead"],
                "clientUserMessageId": "codex-edit-blocked-by-unknown",
                "prompt": "不应放行"
            }),
            &authorization,
        )
        .await
        .unwrap_err();
    assert!(
        blocked_err.to_string().contains("未确认消息"),
        "存在未确认消息时必须返回拒绝提示: {blocked_err:#}"
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_session_permissions_persist_and_override_only_the_selected_thread() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let first = controller
        .call_authorized(
            "create",
            json!({
                "projectId":"project-a","prompt":"wait first","permissionMode":"read-only"
            }),
            &authorization,
        )
        .await
        .unwrap();
    let id = first["threadId"].as_str().unwrap();
    let created = harness_engine_requests(directory.path());
    let start = created
        .iter()
        .find(|frame| frame["method"] == "thread/start")
        .unwrap();
    let turn = created
        .iter()
        .find(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(start["params"]["sandbox"], "read-only");
    assert_eq!(turn["params"]["sandboxPolicy"]["type"], "readOnly");
    assert_eq!(turn["params"]["approvalPolicy"], "on-request");
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["permissionMode"], "read-only");
    controller
        .call_authorized(
            "stop",
            json!({"threadId":id,"turnId":first["turnId"]}),
            &authorization,
        )
        .await
        .unwrap();
    let permission_auth =
        controller.authorization(authorization.device.clone(), Some("setPermissions"));
    let saved = controller
        .call_authorized(
            "setPermissions",
            json!({
                "threadId":id,"instanceId":"codex:local","permissionMode":"full-access"
            }),
            &permission_auth,
        )
        .await
        .unwrap();
    assert_eq!(saved["permissionRevision"], 2);
    let reopened = permissions::SessionPermissions::open(directory.path()).unwrap();
    assert_eq!(reopened.get(id).await.unwrap().mode, "full-access");
    controller
        .call_authorized(
            "send",
            json!({
                "threadId":id,"prompt":"wait next","clientUserMessageId":"permission-next"
            }),
            &authorization,
        )
        .await
        .unwrap();
    let frames = harness_engine_requests(directory.path());
    let turn = frames
        .iter()
        .rev()
        .find(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(turn["params"]["sandboxPolicy"]["type"], "dangerFullAccess");
    assert_eq!(turn["params"]["approvalPolicy"], "never");
    let other = controller
        .call_authorized(
            "create",
            json!({
                "projectId":"project-a","prompt":"wait other"
            }),
            &authorization,
        )
        .await
        .unwrap();
    let frames = harness_engine_requests(directory.path());
    let turn = frames
        .iter()
        .rev()
        .find(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(turn["params"]["threadId"], other["threadId"]);
    assert_eq!(turn["params"]["sandboxPolicy"]["type"], "workspaceWrite");
    assert_eq!(turn["params"]["approvalPolicy"], "on-request");
    let detail = controller
        .call_authorized(
            "thread",
            json!({"threadId":other["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(detail["thread"]["permissionMode"], "auto");
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_new_session_defaults_use_independent_config_and_ignore_app_preferences() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    std::fs::write(
        directory.path().join(".codex-global-state.json"),
        serde_json::to_vec(&json!({
            "electron-renderer-content-owner":"fixture",
            "electron-owner-atoms:fixture":{"permission-selection-by-host-id:local":
                {"kind":"agent-mode","agentMode":"full-access"}}
        }))
        .unwrap(),
    )
    .unwrap();
    let defaults = controller
        .call_authorized(
            "newSessionDefaults",
            json!({"instanceId":"codex:local","projectId":"project-a"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(defaults["model"], "gpt-6.1-sol");
    assert_eq!(defaults["reasoningEffort"], "high");
    assert_eq!(defaults["permissionMode"], "auto");
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/start")
    );
    // App 私有文件即使损坏也不能改变或阻断独立服务的新建配置。
    std::fs::write(
        directory.path().join(".codex-global-state.json"),
        "{invalid app state",
    )
    .unwrap();
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait defaults"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(created["permissionMode"], "auto");
    let frames = harness_engine_requests(directory.path());
    let start = frames
        .iter()
        .find(|frame| frame["method"] == "thread/start")
        .unwrap();
    let turn = frames
        .iter()
        .find(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(start["params"]["model"], defaults["model"]);
    assert_eq!(
        start["params"]["config"]["model_reasoning_effort"],
        defaults["reasoningEffort"]
    );
    assert_eq!(start["params"]["sandbox"], "workspace-write");
    assert_eq!(turn["params"]["effort"], defaults["reasoningEffort"]);
    assert_eq!(turn["params"]["approvalPolicy"], "on-request");
    assert_eq!(turn["params"]["sandboxPolicy"]["type"], "workspaceWrite");
    assert!(
        frames
            .iter()
            .filter(|frame| frame["method"] == "config/read"
                && frame["params"]["cwd"] == start["params"]["cwd"])
            .count()
            >= 2,
        "新建页读取及实际创建都必须核对目标项目配置；Fast 目录的全局读取独立保留"
    );
    let detail = controller
        .call_authorized(
            "thread",
            json!({"threadId":created["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(detail["thread"]["permissionMode"], "auto");
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_external_writer_rejection_never_delegates_or_reports_a_false_stop() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let id = uuid::Uuid::new_v4().to_string();
    controller
        .engines
        .codex()
        .seed_test_subagents(json!({"rows":[{
            "id":id,"name":"external-writer","cwd":directory.path(),"ephemeral":false,
            "forkedFromId":null,"threadSource":"user","source":"vscode",
            "status":{"type":"notLoaded"},"turns":[],"createdAt":1,"updatedAt":1
        }]}))
        .await
        .unwrap();
    let send = || {
        controller.execute(authorization.device.clone(), "standalone-send".into(),
        "send".into(), json!({"threadId":id,"prompt":"must not be dispatched","clientUserMessageId":"standalone-user"}))
    };
    let rejected = send().await.unwrap();
    assert_eq!(rejected["state"], "failed");
    assert_eq!(rejected["result"]["notSent"], true);
    assert_eq!(send().await.unwrap(), rejected);
    let stopped = controller
        .execute(
            authorization.device.clone(),
            "standalone-stop".into(),
            "stop".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(stopped["state"], "failed");
    assert_eq!(stopped["result"]["notSent"], true);
    let frames = harness_engine_requests(directory.path());
    assert_eq!(
        frames
            .iter()
            .filter(|frame| frame["method"] == "thread/resume")
            .count(),
        1
    );
    assert!(!frames.iter().any(|frame| matches!(
        frame["method"].as_str(),
        Some("turn/start" | "turn/interrupt" | "thread/compact/start")
    )));
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(queue["queuedMessages"], json!([]));
    let audit = controller.engines.codex().audit.snapshot();
    for record in audit["records"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|record| record["action"] == "send")
    {
        assert_eq!(record["transports"], json!(["app-server-stdio"]));
    }
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_configured_permissions_are_resolved_on_server_and_preserve_approvals() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    std::fs::write(
        directory.path().join("fast-policy.json"),
        br#"{"approvalPolicy":"on-request","sandboxMode":"danger-full-access"}"#,
    )
    .unwrap();
    controller.call_authorized("create", json!({
        "projectId":"project-a","prompt":"wait configured","permissionMode":"configured",
        "permissionConfig":{"approvalPolicy":"never","sandboxPolicy":{"type":"dangerFullAccess"}}
    }), &authorization).await.unwrap();
    let frames = harness_engine_requests(directory.path());
    let turn = frames
        .iter()
        .find(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(turn["params"]["sandboxPolicy"]["type"], "dangerFullAccess");
    assert_eq!(
        turn["params"]["approvalPolicy"], "on-request",
        "不能接受客户端伪造的免审批配置"
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_fast_running_toggle_applies_only_to_new_turns_and_queued_dispatch() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    std::fs::write(
        directory.path().join("fast-policy.json"),
        br#"{"noTiers":true,"modelFlagsDisabled":true}"#,
    )
    .unwrap();
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait approval current","model":"gpt-6.1-sol"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(created["ok"], true, "{created}");
    let id = created["threadId"].as_str().unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let starts = |frames: Vec<Value>| {
        frames
            .into_iter()
            .filter(|frame| frame["method"] == "turn/start")
            .collect::<Vec<_>>()
    };
    let first = starts(harness_engine_requests(directory.path()));
    assert_eq!(first.len(), 1);
    assert_eq!(first[0]["params"]["serviceTier"], "default");
    let queued = controller.call_authorized("send",
        json!({"threadId":id,"prompt":"wait approval queued fast","clientUserMessageId":"fast-queued-a"}),
        &authorization).await.unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    let fast_auth = controller.authorization(authorization.device.clone(), Some("setFast"));
    let enabled = controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":true}),
            &fast_auth,
        )
        .await
        .unwrap();
    assert_eq!(enabled["effectiveFrom"], "nextTurn");
    assert_eq!(
        starts(harness_engine_requests(directory.path())),
        first,
        "执行中开关只保存偏好，不启动、引导、重发或改写当前轮次"
    );
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["fastMode"], true);
    assert_eq!(detail["thread"]["serviceTier"], "default");
    let saved: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
    assert_eq!(saved["settings"][id]["fastMode"], true);
    let approve = controller.authorization(authorization.device.clone(), Some("approve"));
    let request = &detail["thread"]["requests"][0];
    controller
        .call_authorized(
            "approve",
            json!({"threadId":id,"requestId":request["id"],
        "method":request["method"],"decision":"accept"}),
            &approve,
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let result = controller
                .call_authorized(
                    "sendState",
                    json!({"threadId":id,"clientUserMessageId":"fast-queued-a"}),
                    &authorization,
                )
                .await
                .unwrap();
            if result["deliveryState"] == "accepted" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let second = starts(harness_engine_requests(directory.path()));
    assert_eq!(second.len(), 2);
    assert_eq!(
        second[1]["params"]["serviceTier"], "priority",
        "入队发生在开启之前，派发仍须读取最新 Fast 设置"
    );
    controller.call_authorized("send",
        json!({"threadId":id,"prompt":"wait queued standard","clientUserMessageId":"fast-queued-b"}),
        &authorization).await.unwrap();
    controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":false}),
            &fast_auth,
        )
        .await
        .unwrap();
    assert_eq!(starts(harness_engine_requests(directory.path())), second);
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let request = &detail["thread"]["requests"][0];
    controller
        .call_authorized(
            "approve",
            json!({"threadId":id,"requestId":request["id"],
        "method":request["method"],"decision":"accept"}),
            &approve,
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let result = controller
                .call_authorized(
                    "sendState",
                    json!({"threadId":id,"clientUserMessageId":"fast-queued-b"}),
                    &authorization,
                )
                .await
                .unwrap();
            if result["deliveryState"] == "accepted" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let final_starts = starts(harness_engine_requests(directory.path()));
    assert_eq!(final_starts.len(), 3);
    assert_eq!(final_starts[0]["params"]["serviceTier"], "default");
    assert_eq!(final_starts[1]["params"]["serviceTier"], "priority");
    assert_eq!(final_starts[2]["params"]["serviceTier"], "default");
    assert_eq!(
        final_starts[1]["params"]["clientUserMessageId"],
        "fast-queued-a"
    );
    assert_eq!(
        final_starts[2]["params"]["clientUserMessageId"],
        "fast-queued-b"
    );
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| matches!(
                frame["method"].as_str(),
                Some("turn/steer" | "turn/interrupt" | "thread/resume")
            ))
    );
    let explicit = controller.call_authorized("create",
        json!({"projectId":"project-a","prompt":"wait explicit fast","model":"gpt-6.1-sol","fastMode":true}),
        &authorization).await.unwrap();
    let normal = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait default standard","model":"gpt-6.1-sol"}),
            &authorization,
        )
        .await
        .unwrap();
    let final_starts = starts(harness_engine_requests(directory.path()));
    assert_eq!(final_starts[3]["params"]["serviceTier"], "priority");
    assert_eq!(final_starts[4]["params"]["serviceTier"], "default");
    assert_ne!(explicit["threadId"], normal["threadId"]);
}

#[tokio::test]
async fn harness_fast_respects_account_admin_model_and_readonly_boundaries() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait","model":"gpt-6.1-sol"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let fast_auth = controller.authorization(authorization.device.clone(), Some("setFast"));
    let saved_fast = || {
        let saved: Value = serde_json::from_slice(
            &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
        )
        .unwrap();
        saved["settings"][id]["fastMode"] == true
    };
    for policy in [
        json!({"accountType":"unknown"}),
        json!({"requirementsDenied":true}),
        json!({"requirementsUnknown":true}),
        json!({"requirementsMalformed":true}),
        json!({"configFast":false}),
        json!({"provider":"copilot"}),
    ] {
        std::fs::write(
            directory.path().join("fast-policy.json"),
            serde_json::to_vec(&policy).unwrap(),
        )
        .unwrap();
        let result = controller
            .call_authorized(
                "setFast",
                json!({"threadId":id,"model":"gpt-6.1-sol","enabled":true}),
                &fast_auth,
            )
            .await;
        assert!(result.is_err(), "{policy}");
        assert!(!saved_fast());
    }
    std::fs::write(directory.path().join("fast-policy.json"), b"{}").unwrap();
    controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":true}),
            &fast_auth,
        )
        .await
        .unwrap();
    std::fs::write(
        directory.path().join("fast-policy.json"),
        br#"{"requirementsDenied":true}"#,
    )
    .unwrap();
    controller
        .call_authorized("models", json!({"forceReload":true}), &authorization)
        .await
        .unwrap();
    controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":false}),
            &fast_auth,
        )
        .await
        .unwrap();
    assert!(!saved_fast());
    controller
        .auth
        .update_access_policy_for_test(|policy| policy.read_only = true);
    let result = controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":false}),
            &fast_auth,
        )
        .await;
    assert!(result.is_err());
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "turn/start")
            .count(),
        1
    );
}

#[tokio::test]
async fn harness_fast_side_toggle_keeps_current_steer_and_ephemeral_preferences_separate() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait","model":"gpt-6.1-sol"}),
            &authorization,
        )
        .await
        .unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":main["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let fast_auth = controller.authorization(authorization.device.clone(), Some("setFast"));
    let send = |client: &str| json!({"threadId":id,"prompt":"wait","clientUserMessageId":client});
    controller
        .call_authorized("send", send("side-first"), &authorization)
        .await
        .unwrap();
    controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":true}),
            &fast_auth,
        )
        .await
        .unwrap();
    let queued = controller
        .call_authorized("send", send("side-steer"), &authorization)
        .await
        .unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "turn/steer"),
        "普通发送不能自动引导侧边任务"
    );
    controller
        .call_authorized(
            "steerQueued",
            json!({"threadId":id,"messageId":queued["messageId"]}),
            &authorization,
        )
        .await
        .unwrap();
    let frames = harness_engine_requests(directory.path());
    let first: Vec<_> = frames
        .iter()
        .filter(|frame| frame["method"] == "turn/start" && frame["params"]["threadId"] == id)
        .collect();
    assert_eq!(first.len(), 1);
    assert_eq!(first[0]["params"]["serviceTier"], "default");
    let steer = frames
        .iter()
        .find(|frame| frame["method"] == "turn/steer")
        .unwrap();
    assert!(steer["params"].get("serviceTier").is_none());
    let saved: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
    assert!(saved["settings"].get(id).is_none(), "临时侧边偏好不能落盘");
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    controller
        .call_authorized("send", send("side-next-fast"), &authorization)
        .await
        .unwrap();
    controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":false}),
            &fast_auth,
        )
        .await
        .unwrap();
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    controller
        .call_authorized("send", send("side-next-standard"), &authorization)
        .await
        .unwrap();
    let frames = harness_engine_requests(directory.path());
    let starts: Vec<_> = frames
        .iter()
        .filter(|frame| frame["method"] == "turn/start" && frame["params"]["threadId"] == id)
        .collect();
    assert_eq!(starts.len(), 3);
    assert_eq!(starts[1]["params"]["serviceTier"], "priority");
    assert_eq!(starts[2]["params"]["serviceTier"], "default");
}

async fn subagent_fixture() -> (tempfile::TempDir, HarnessAuthorization, String, Value) {
    let (directory, authorization) = harness_fixture().await;
    let created = authorization.controller.call_authorized("create", json!({
        "projectId":"project-a","prompt":"wait parent","model":"gpt-6.1-sol","reasoningEffort":"high"
    }), &authorization).await.unwrap();
    let root = created["threadId"].as_str().unwrap().to_owned();
    let row = |id: &str, parent: &str, ephemeral: bool, status: &str| {
        json!({
            "id":id,"parentThreadId":parent,"cwd":directory.path(),"ephemeral":ephemeral,
            "source":"appServer","threadSource":"subagent","agentNickname":id,
            "createdAt":1,"updatedAt":1,"status":{"type":status},"turns":[]
        })
    };
    let mut done = row("agent-done", &root, false, "notLoaded");
    let items: Vec<_> = (0..95).map(|i| if i == 0 {
        json!({"id":"child-user","type":"userMessage","content":[{"type":"text","text":"子任务"}]})
    } else { json!({"id":format!("child-item-{i}"),"type":"agentMessage","text":format!("结果 {i}")}) }).collect();
    done["turns"] = json!([{"id":"child-turn","status":"completed","startedAt":1,"items":items}]);
    let mut nested = row("agent-nested", "agent-done", false, "idle");
    nested["archived"] = json!(true);
    nested["turns"] = json!([{"id":"nested-turn","status":"failed","startedAt":2,"items":[]}]);
    let mut live = row("agent-live", &root, true, "active");
    live["turns"] = json!([{"id":"live-turn","status":"inProgress","startedAt":3,
        "items":[{"id":"live-message","type":"agentMessage","text":"运行中的输出"}]}]);
    let unrelated = row("agent-other", "other-parent", false, "active");
    let other = json!({"id":"other-parent","cwd":directory.path(),"ephemeral":false,
        "source":"appServer","threadSource":"user","status":{"type":"idle"},"turns":[]});
    let seed = json!({"rows":[done,nested,live,unrelated,other],"loaded":["agent-live","agent-other"],
        "pageSize":1,"ephemeralHistoryUnavailable":true,"emitStarted":true,
        "events":[{"method":"turn/started","params":{"threadId":"agent-live",
            "turn":{"id":"live-turn","status":"inProgress","startedAt":3}}}]});
    authorization
        .controller
        .engines
        .codex()
        .seed_test_subagents(seed.clone())
        .await
        .unwrap();
    (directory, authorization, root, seed)
}

#[tokio::test]
async fn harness_related_subagents_reuse_the_cached_summary_until_a_related_event() {
    let (directory, authorization, root, _) = subagent_fixture().await;
    let controller = &authorization.controller;
    let turn_reads = || {
        harness_engine_requests(directory.path())
            .into_iter()
            .filter(|frame| frame["method"] == "thread/turns/list")
            .collect::<Vec<_>>()
    };
    let related = || async {
        controller
            .call_authorized("relatedThreads", json!({"threadId":root}), &authorization)
            .await
            .unwrap()
    };
    let summary = |value: &Value| {
        value["subagents"]
            .as_array()
            .into_iter()
            .chain(value["completedSubagents"].as_array())
            .flatten()
            .map(|row| (row["id"].clone(), row["status"].clone()))
            .collect::<Vec<_>>()
    };
    let first = related().await;
    assert_eq!(first["subagentsComplete"], true);
    let after_first = turn_reads();
    // 子智能体状态只读最近一轮的状态与开始时间，不再拉取条目正文。
    assert!(
        after_first
            .iter()
            .any(|frame| frame["params"]["itemsView"] == "notLoaded"
                && frame["params"]["threadId"] == "agent-done")
    );
    assert!(
        !after_first
            .iter()
            .any(|frame| frame["params"]["itemsView"] == "full"
                && frame["params"]["threadId"] == "agent-done")
    );
    // 等运行时读取缓存（200 毫秒）过期，确认第二次补读由关联汇总缓存直接返回。
    tokio::time::sleep(Duration::from_millis(300)).await;
    let second = related().await;
    assert_eq!(
        turn_reads().len(),
        after_first.len(),
        "没有关联事件时不重复读取引擎"
    );
    assert_eq!(summary(&second), summary(&first));
    controller
        .engines
        .codex()
        .push_test_event(
            json!({"method":"remote/relatedThreadsChanged","params":{"threadId":root}}),
        )
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let third = related().await;
    assert!(
        turn_reads().len() > after_first.len(),
        "关联事件后按最新状态重建"
    );
    assert_eq!(summary(&third), summary(&first));
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_subagents_restore_nested_archived_and_ephemeral_children_read_only() {
    let (directory, authorization, root, _) = subagent_fixture().await;
    let controller = &authorization.controller;
    let list = controller
        .call_authorized("relatedThreads", json!({"threadId":root}), &authorization)
        .await
        .unwrap();
    assert_eq!(list["subagents"].as_array().unwrap().len(), 1);
    assert_eq!(list["subagents"][0]["id"], "agent-live");
    assert_eq!(list["subagents"][0]["status"], "active");
    assert_eq!(list["completedSubagentCount"], 2);
    assert_eq!(list["subagentsComplete"], true);
    assert_eq!(list["sideThreads"], json!([]));
    assert_eq!(list["canCreateSideThread"], true);
    assert!(!list.to_string().contains("agent-other"));
    for id in ["agent-done", "agent-live"] {
        let detail = controller
            .call_authorized("thread", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert_eq!(detail["thread"]["readOnly"], true);
        assert_eq!(detail["thread"]["viewKind"], "subagent");
        assert_eq!(detail["thread"]["parentThreadId"], root);
        assert_eq!(detail["thread"]["requests"], json!([]));
        assert_eq!(detail["thread"]["queuedMessages"], json!([]));
        assert!(detail["thread"]["editableMessage"].is_null());
    }
    let main = controller
        .call_authorized("thread", json!({"threadId":root}), &authorization)
        .await
        .unwrap();
    assert_eq!(main["thread"]["viewKind"], "main");
    assert_eq!(main["thread"]["readOnly"], false);
    let log = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    assert!(
        log.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|q| q["method"] == "thread/list" && q["params"]["ancestorThreadId"] == root)
            .count()
            >= 2
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_subagent_history_pages_and_all_write_guards_remain_separate() {
    let (directory, authorization, root, _) = subagent_fixture().await;
    let controller = &authorization.controller;
    let first = controller
        .call_authorized("history", json!({"threadId":"agent-done"}), &authorization)
        .await
        .unwrap();
    assert!(
        first["data"][0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"] == "child-user")
    );
    let cursor = &first["data"][0]["itemsNextCursor"];
    assert!(cursor.is_string());
    let next = controller.call_authorized("history", json!({
        "threadId":"agent-done","turnId":"child-turn","turnStatus":"completed","itemCursor":cursor
    }), &authorization).await.unwrap();
    assert_eq!(next["scope"], "items");
    assert_eq!(next["data"].as_array().unwrap().len(), 40);
    let ephemeral = controller
        .call_authorized("history", json!({"threadId":"agent-live"}), &authorization)
        .await
        .unwrap();
    assert_eq!(ephemeral["data"][0]["items"][0]["text"], "运行中的输出");
    assert_eq!(ephemeral["turnsComplete"], true);
    assert_eq!(ephemeral["data"][0]["itemsComplete"], true);
    for action in [
        "send",
        "stop",
        "rename",
        "compact",
        "pinThread",
        "approve",
        "answer",
        "editMessage",
        "deleteThread",
        "setGoal",
        "updateGoal",
        "markRead",
        "removeQueued",
        "reorderQueued",
        "beginQueuedEdit",
        "editQueued",
        "cancelQueuedEdit",
        "dismissQueuedEdit",
        "steerQueued",
        "createSideThread",
        "closeSideThread",
    ] {
        assert!(
            controller
                .call_authorized(
                    action,
                    json!({
                        "threadId":"agent-live","prompt":"禁止发送","name":"禁止改名","pinned":true
                    }),
                    &authorization
                )
                .await
                .is_err(),
            "{action} 不能对只读子智能体执行"
        );
    }
    let requests = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    let child_writes: Vec<_> = requests
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|q| {
            q["params"]["threadId"] != root
                && matches!(
                    q["method"].as_str(),
                    Some(
                        "thread/resume"
                            | "turn/start"
                            | "turn/interrupt"
                            | "thread/name/set"
                            | "thread/compact/start"
                            | "thread/section/move"
                            | "thread/delete"
                            | "thread/goal/set"
                            | "thread/goal/update"
                            | "thread/readState/update"
                    )
                )
        })
        .collect();
    assert!(child_writes.is_empty(), "{child_writes:?}");
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_subagent_snapshot_unavailable_does_not_expire_an_active_child() {
    let (_directory, authorization, _root, mut seed) = subagent_fixture().await;
    let controller = &authorization.controller;
    for (code, message) in [
        (-32600, "ephemeral threads do not support includeTurns"),
        (-32000, "snapshot read temporarily failed"),
    ] {
        seed["snapshotError"] = json!({"code":code,"message":message});
        controller
            .engines
            .codex()
            .seed_test_subagents(seed.clone())
            .await
            .unwrap();
        let failure = controller
            .call_authorized("history", json!({"threadId":"agent-live"}), &authorization)
            .await
            .unwrap_err();
        assert_eq!(
            failure.downcast_ref::<ApiError>().unwrap().status_code(),
            503
        );
        let detail = controller
            .call_authorized("thread", json!({"threadId":"agent-live"}), &authorization)
            .await
            .unwrap();
        assert_eq!(detail["thread"]["readOnly"], true);
        assert_eq!(detail["thread"]["status"]["type"], "active");
    }
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_subagents_expiry_and_lookup_failures_do_not_restart_or_fake_empty() {
    let (_directory, authorization, root, mut seed) = subagent_fixture().await;
    let controller = &authorization.controller;
    controller
        .call_authorized("relatedThreads", json!({"threadId":root}), &authorization)
        .await
        .unwrap();
    seed["rows"]
        .as_array_mut()
        .unwrap()
        .retain(|row| row["id"] != "agent-live");
    seed["loaded"] = json!([]);
    seed["events"] = json!([{"method":"thread/closed","params":{"threadId":"agent-live"}}]);
    controller
        .engines
        .codex()
        .seed_test_subagents(seed.clone())
        .await
        .unwrap();
    let failure = controller
        .call_authorized("thread", json!({"threadId":"agent-live"}), &authorization)
        .await
        .unwrap_err();
    assert_eq!(
        failure.downcast_ref::<ApiError>().unwrap().status_code(),
        410
    );
    seed["listFailure"] = json!(true);
    controller
        .engines
        .codex()
        .seed_test_subagents(seed)
        .await
        .unwrap();
    let partial = controller
        .call_authorized("relatedThreads", json!({"threadId":root}), &authorization)
        .await
        .unwrap();
    assert_eq!(partial["subagentsComplete"], false);
    assert!(partial["subagentsError"].is_string());
    assert_eq!(partial["canCreateSideThread"], true);
    assert!(
        controller
            .call_authorized("thread", json!({"threadId":root}), &authorization)
            .await
            .is_ok()
    );
    controller.engines.codex().release().await;
}
