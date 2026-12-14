//! 主会话队列、压缩边界与手动压缩恢复、空闲直发、服务派发授权边界、队列输入指纹与发送模式校验测试。

use super::helpers::*;
use super::service_side_lifecycle::{
    api_error_status, count_engine_method, disable_and_release_codex, finish_codex_turn,
    has_engine_method, read_codex_store_json, read_codex_store_text, read_history_ok,
    stop_thread_ok,
};
use crate::http_api::*;
use crate::*;

fn write_fast_policy(dir: &std::path::Path, policy: &Value) {
    std::fs::write(dir.join("fast-policy.json"), policy.to_string()).unwrap();
}

fn append_task_complete_rollout(rollout: &std::path::Path, turn_id: &str) {
    use std::io::Write;
    let record = json!({
        "timestamp": chrono::DateTime::from_timestamp_millis(now_ms() as i64)
            .unwrap()
            .to_rfc3339(),
        "type": "event_msg",
        "payload": { "type": "task_complete", "turn_id": turn_id }
    });
    writeln!(
        std::fs::OpenOptions::new()
            .append(true)
            .open(rollout)
            .unwrap(),
        "{record}"
    )
    .unwrap();
}

async fn wait_send_accepted(
    auth: &HarnessAuthorization,
    thread_id: &str,
    client_id: &str,
    timeout: Duration,
    poll_interval: Duration,
) -> Result<(), tokio::time::error::Elapsed> {
    tokio::time::timeout(timeout, async {
        loop {
            let state = call_ok(
                auth,
                "sendState",
                json!({"threadId": thread_id, "clientUserMessageId": client_id}),
            )
            .await;
            if state["deliveryState"] == "accepted" {
                break;
            }
            tokio::time::sleep(poll_interval).await;
        }
    })
    .await
}

fn count_turn_starts_for_client(dir: &std::path::Path, client_id: &str) -> usize {
    harness_engine_requests(dir)
        .iter()
        .filter(|request| {
            request["method"] == "turn/start"
                && request["params"]["clientUserMessageId"] == client_id
        })
        .count()
}

#[tokio::test]
async fn harness_restart_compaction_snapshot_recovers_display_and_new_send() {
    for read_after_completion in [false, true] {
        let (directory, authorization) = harness_fixture().await;
        let controller = &authorization.controller;
        let id = create_thread_ok(&authorization, "project-a", "wait initial").await;
        let mut compact = json!({"id":"native-compact","status":"inProgress","itemsView":"full","items":[
            {"id":"native-compact-item","type":"contextCompaction"}]});
        // 模拟重装后已接回原生任务，但新连接没有收到此前的 item/started。
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId": id, "turns": [compact]}))
            .await
            .unwrap();
        let running = read_thread_ok(&authorization, &id).await;
        assert_eq!(running["thread"]["compaction"]["state"], "running");
        assert_eq!(running["thread"]["priority"]["active"], true);
        let queued = send_message_ok(
            &authorization,
            &id,
            "wait queued",
            Some("during-compaction"),
        )
        .await;
        assert_eq!(queued["deliveryState"], "queued");

        compact["status"] = json!("completed");
        // 只读快照已结束，但没有 turn/completed 或 item/completed 推送；不能继续沿用旧压缩锁。
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId": id, "turns": [compact]}))
            .await
            .unwrap();
        if read_after_completion {
            let idle = read_thread_ok(&authorization, &id).await;
            assert_eq!(idle["thread"]["compaction"]["state"], "idle");
            assert_eq!(idle["thread"]["priority"]["active"], false);
        }
        let sent = send_message_ok(
            &authorization,
            &id,
            "wait explicit-new",
            Some("after-compaction"),
        )
        .await;
        assert_eq!(
            sent["deliveryState"], "accepted",
            "已空闲时新消息应直接发送"
        );
        assert_eq!(
            count_engine_method(directory.path(), "turn/start", None),
            2,
            "只发送首条与新的显式消息；缺少正常完成回执时不自动重发旧队列"
        );
        assert!(
            !has_engine_method(directory.path(), "thread/compact/start", None),
            "恢复显示不能重新发起压缩"
        );
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_compaction_history_reopens_without_sending_another_message() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let id = create_thread_ok(&authorization, "project-a", "ready").await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    call_ok(&authorization, "compact", json!({"threadId": id})).await;
    let history = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            // 每次读取都模拟重新进入会话；fixture 的持久化历史没有压缩轮，必须从真实事件恢复。
            let history = read_history_ok(&authorization, &id).await;
            if history["transcriptEvents"][0]["item"]["completed"] == true {
                break history;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(
        history["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|turn| turn["id"] == "compact")
    );
    let thread = read_thread_ok(&authorization, &id).await;
    assert_eq!(thread["thread"]["compaction"]["state"], "idle");
    assert_eq!(
        thread["thread"]["transcriptEvents"][0]["item"]["completed"],
        true
    );
    assert_eq!(count_engine_method(directory.path(), "turn/start", None), 1);
    assert_eq!(
        count_engine_method(directory.path(), "thread/compact/start", None),
        1
    );
    disable_and_release_codex(controller).await;
}

#[tokio::test]
async fn harness_session_queue_and_approval_share_one_runtime() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = call_ok(
        &authorization,
        "create",
        json!({"projectId":"project-a","prompt":"wait approval"}),
    )
    .await;
    let id = created["threadId"].as_str().unwrap();
    assert_eq!(created["ok"], true);
    tokio::time::sleep(Duration::from_millis(50)).await;
    let thread = read_thread_ok(&authorization, id).await;
    let request = thread["thread"]["requests"][0].clone();
    assert_eq!(request["method"], "item/commandExecution/requestApproval");
    let png = encode_solid_rgb_png(1, 1);
    let data_url = format!("data:image/png;base64,{}", STANDARD.encode(&png));
    let mut queued = call_ok(
        &authorization,
        "send",
        json!({"threadId":id,"prompt":"queued text","clientUserMessageId":"client-a",
            "images":[{"name":"test.png","mime":"image/png","dataUrl":data_url,"size":png.len()}]}),
    )
    .await;
    controller.attach_response_images(&mut queued);
    let message = queued["queuedMessages"][0].clone();
    let source = message["remoteImages"][0]["source"].clone();
    assert!(source.as_str().unwrap().starts_with("inline:"));
    let edit = json!({"threadId":id,"messageId":message["id"],"editId":"edit-a","originalText":"queued text",
        "clientUserMessageId":"client-a","createdAt":message["createdAt"],"expectedImageSources":[source]});
    assert_eq!(
        call_ok(&authorization, "beginQueuedEdit", edit).await["editState"],
        "editing"
    );
    assert_eq!(
        call_ok(
            &authorization,
            "editQueued",
            json!({"threadId":id,"editId":"edit-a","prompt":"edited text","retainedImageSources":[source],"images":[]}),
        )
        .await["editState"],
        "committed"
    );
    let _ = call_err(
        &authorization,
        "editQueued",
        json!({"threadId":id,"editId":"edit-a","prompt":"different text","retainedImageSources":[source],"images":[]}),
    )
    .await;
    let approve = controller.authorization(authorization.device.clone(), Some("approve"));
    assert_eq!(
        call_ok(
            &approve,
            "approve",
            json!({"threadId":id,"requestId":request["id"],"method":request["method"],"decision":"accept"}),
        )
        .await["ok"],
        true
    );
    let delivered = wait_send_accepted(
        &authorization,
        id,
        "client-a",
        Duration::from_secs(30),
        Duration::from_millis(50),
    )
    .await;
    assert!(
        delivered.is_ok(),
        "queue did not complete; state={}, methods={}",
        read_codex_store_text(directory.path()),
        std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap()
    );
    let history = read_history_ok(&authorization, id).await;
    assert_eq!(history["data"].as_array().unwrap().len(), 2);
    let frames = harness_engine_requests(directory.path());
    assert_eq!(count_engine_method(directory.path(), "initialize", None), 1);
    assert_eq!(count_engine_method(directory.path(), "turn/start", None), 2);
    assert!(
        frames.iter().any(
            |f| f["method"] == "turn/start" && f["params"]["input"][0]["text"] == "edited text"
        )
    );
    assert!(
        frames
            .iter()
            .any(|f| f["method"] == "turn/start" && f["params"]["input"][1]["url"] == data_url)
    );
    assert!(
        frames
            .iter()
            .any(|f| f.get("method").is_none() && f["result"]["decision"] == "accept")
    );
}

#[tokio::test]
async fn harness_desktop_queue_dispatches_with_remote_access_disabled() {
    let (directory, authorization) = harness_fixture().await;
    let authorization = desktop_authorization(authorization).await;
    let controller = &authorization.controller;
    let id = create_thread_ok(&authorization, "project-a", "wait desktop first").await;
    let queued = send_message_ok(
        &authorization,
        &id,
        "desktop followup",
        Some("desktop-queued"),
    )
    .await;
    assert_eq!(queued["deliveryState"], "queued");
    finish_codex_turn(&authorization, &id).await;
    harness_wait_side_starts(directory.path(), &id, 2).await;
    assert!(count_turn_starts_for_client(directory.path(), "desktop-queued") > 0);
    assert!(controller.auth.lock_state().await.devices.is_empty());
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_queue_edit_is_unsent_and_resend_preserves_remaining_order() {
    for resend in [false, true] {
        let (directory, authorization) = harness_fixture().await;
        let controller = &authorization.controller;
        let id = create_thread_ok(&authorization, "project-a", "wait approval active").await;
        let mut first = Value::Null;
        for client in ["B", "C", "D"] {
            let queued = send_message_ok(
                &authorization,
                &id,
                &format!("wait approval {client}"),
                Some(client),
            )
            .await;
            if client == "B" {
                first = queued["queuedMessages"][0].clone();
            }
        }
        let taken = call_ok(
            &authorization,
            "beginQueuedEdit",
            json!({"threadId":id,"messageId":first["id"],"editId":"draft-B",
                "originalText":first["text"],"clientUserMessageId":"B","createdAt":first["createdAt"]}),
        )
        .await;
        assert_eq!(
            taken["queuedMessages"]
                .as_array()
                .unwrap()
                .iter()
                .map(|message| message["clientUserMessageId"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["C", "D"]
        );
        let approve_current = || async {
            let approve = controller.authorization(authorization.device.clone(), Some("approve"));
            let request = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let detail = read_thread_ok(&authorization, &id).await;
                    if let Some(request) = detail["thread"]["requests"]
                        .as_array()
                        .and_then(|requests| requests.first())
                    {
                        break request.clone();
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            call_ok(
                &approve,
                "approve",
                json!({"threadId":id,"requestId":request["id"],
                    "method":request["method"],"decision":"accept"}),
            )
            .await;
        };
        let delivered = |client: &'static str| async {
            wait_send_accepted(
                &authorization,
                &id,
                client,
                Duration::from_secs(15),
                Duration::from_millis(25),
            )
            .await
            .expect("取回编辑的草稿不应阻塞后续队列");
        };
        approve_current().await;
        delivered("C").await;
        let saved = read_codex_store_json(directory.path());
        assert_eq!(saved["edits"]["draft-B"]["state"], "editing");
        assert_eq!(
            count_turn_starts_for_client(directory.path(), "B"),
            0,
            "取回后未点击发送，不能自动恢复或派发原消息"
        );
        if resend {
            let restored = call_ok(
                &authorization,
                "editQueued",
                json!({"threadId":id,"editId":"draft-B","prompt":"wait approval B edited"}),
            )
            .await;
            assert_eq!(
                restored["queuedMessages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|message| message["clientUserMessageId"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                ["B", "D"],
                "已执行的 C 不回退，重新发送的 B 仍位于尚未执行的 D 之前"
            );
            approve_current().await;
            delivered("B").await;
        }
        approve_current().await;
        delivered("D").await;
        let starts = harness_engine_requests(directory.path())
            .into_iter()
            .filter(|frame| frame["method"] == "turn/start")
            .map(|frame| {
                frame["params"]["input"][0]["text"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect::<Vec<_>>();
        let expected = if resend {
            vec![
                "wait approval active",
                "wait approval C",
                "wait approval B edited",
                "wait approval D",
            ]
        } else {
            vec!["wait approval active", "wait approval C", "wait approval D"]
        };
        assert_eq!(starts, expected);
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_queue_recovery_requires_normal_completion_and_keeps_manual_retry_available() {
    for mode in ["missing", "before-restart", "after-reconnect"] {
        let completed = mode == "before-restart";
        let (original_dir, original_auth) = harness_fixture().await;
        let original = &original_auth.controller;
        let created = call_ok(
            &original_auth,
            "create",
            json!({"projectId":"project-a","prompt":"wait original"}),
        )
        .await;
        let id = created["threadId"].as_str().unwrap();
        let old_turn = created["turnId"].as_str().unwrap();
        let mut old_messages = Value::Null;
        for client in ["B", "C"] {
            let queued =
                send_message_ok(&original_auth, id, &format!("wait {client}"), Some(client)).await;
            old_messages = queued["queuedMessages"].clone();
        }
        let saved = read_codex_store_json(original_dir.path());
        let device = original_auth.device.clone();
        let key = original.auth.lock_state().await.access_key.clone();
        original.engines.codex().release().await;
        let rollout = original_dir.path().join(format!("{id}.jsonl"));
        if completed {
            append_task_complete_rollout(&rollout, old_turn);
        }
        let (recovered_dir, recovered_auth) = harness_fixture_with_store(Some(saved)).await;
        let controller = &recovered_auth.controller;
        {
            // 恢复沿用同一设备和密钥，模拟真实重启；仅复制隔离测试目录中的密钥材料。
            let _key_store = lock_access_key_store(recovered_dir.path()).unwrap();
            crate::settings::atomic_write(
                &recovered_dir.path().join("remote-access-key.json"),
                &serde_json::to_vec(key.as_ref().unwrap()).unwrap(),
            )
            .unwrap();
        }
        {
            let mut auth = controller.auth.lock_state().await;
            auth.access_key = key;
            auth.devices = vec![device.clone()];
        }
        let authorization = controller.authorization(device, Some("send"));
        controller.engines.codex().seed_test_subagents(json!({"rows":[{
            "id":id,"cwd":recovered_dir.path(),"path":rollout,"ephemeral":false,
            "threadSource":"user","source":"appServer","status":{"type":"idle"},
            "turns":[{"id":old_turn,"status":"completed","items":[{
                "id":"original-input","type":"userMessage","content":[{"type":"text","text":"wait original"}]
            }]}]
        }],"loaded":[]})).await.unwrap();
        // 恢复读取故意返回 completed；没有原生结束记录时，不能据此认定异常前任务已完成。
        for action in ["thread", "history", "queue"] {
            call_ok(&authorization, action, json!({"threadId": id})).await;
        }
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let state = read_codex_store_json(recovered_dir.path());
                if completed {
                    if state["sent"]
                        .as_object()
                        .unwrap()
                        .values()
                        .any(|result| result["clientUserMessageId"] == "B")
                    {
                        break;
                    }
                } else if state["queueGates"][id]["phase"] == "recovering"
                    && state["queueGates"][id]["reason"]
                        .as_str()
                        .is_some_and(|reason| !reason.is_empty())
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        let frames = harness_engine_requests(recovered_dir.path());
        let starts = frames
            .iter()
            .filter(|frame| frame["method"] == "turn/start")
            .collect::<Vec<_>>();
        if completed {
            assert_eq!(starts.len(), 1);
            assert_eq!(starts[0]["params"]["clientUserMessageId"], "B");
        } else {
            assert!(starts.is_empty(), "崩溃恢复读取不能启动排队消息");
            assert!(!frames.iter().any(|frame| matches!(
                frame["method"].as_str(),
                Some("thread/resume" | "turn/steer")
            )));
            let queue = read_queue_ok(&authorization, id).await;
            assert_eq!(
                queue["queuedMessages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|message| message["id"].clone())
                    .collect::<Vec<_>>(),
                old_messages
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|message| message["id"].clone())
                    .collect::<Vec<_>>()
            );
            assert!(
                queue["queuedMessages"][0]["pausedReason"]
                    .as_str()
                    .unwrap()
                    .contains("未确认正常结束")
            );
            if mode == "after-reconnect" {
                // 临时连接丢失后，迟到的真实完成记录仍应自然释放原队列。
                append_task_complete_rollout(&rollout, old_turn);
                wait_send_accepted(
                    &authorization,
                    id,
                    "B",
                    Duration::from_secs(30),
                    Duration::from_millis(25),
                )
                .await
                .unwrap();
            } else {
                call_ok(
                    &authorization,
                    "steerQueued",
                    json!({"threadId": id, "messageId": queue["queuedMessages"][0]["id"]}),
                )
                .await;
            }
            let queue = read_queue_ok(&authorization, id).await;
            assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
            assert_eq!(queue["queuedMessages"][0]["clientUserMessageId"], "C");
            assert_eq!(
                queue["queuedMessages"][0]["pausedReason"].is_string(),
                mode == "missing"
            );
        }
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_queue_waits_for_upstream_retry_then_respects_the_real_terminal_status() {
    for outcome in ["completed", "failed", "interrupted", "completed-with-error"] {
        let status = if outcome == "completed-with-error" {
            "completed"
        } else {
            outcome
        };
        let terminal_error = if outcome == "completed-with-error" {
            json!({"message":"upstream failure"})
        } else {
            Value::Null
        };
        let (directory, authorization) = harness_fixture().await;
        let controller = &authorization.controller;
        let created = call_ok(
            &authorization,
            "create",
            json!({"projectId":"project-a","prompt":"wait upstream"}),
        )
        .await;
        let id = created["threadId"].as_str().unwrap();
        let turn = created["turnId"].as_str().unwrap();
        send_message_ok(&authorization, id, "wait queued", Some("retry-queue")).await;
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"events":[{
                "method":"error","params":{"threadId":id,"turnId":turn,"willRetry":true,
                    "error":{"message":"temporary upstream failure"}}
            }]}))
            .await
            .unwrap();
        // 队列每 750 毫秒检查一次，额外留 100 毫秒观察重试期间是否误派发。
        tokio::time::sleep(Duration::from_millis(850)).await;
        let queue = read_queue_ok(&authorization, id).await;
        assert!(
            queue["queuedMessages"][0]["pausedReason"].is_null(),
            "模型重试中不能暂停队列"
        );
        assert_eq!(
            count_engine_method(directory.path(), "turn/start", None),
            1,
            "重试期间不重放外层执行请求"
        );
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"turns":[{
                "id":turn,"status":status,"items":[],"error":terminal_error
            }],"events":[{"method":"turn/completed","params":{
                "threadId":id,"turn":{"id":turn,"status":status,"error":terminal_error}
            }}]}))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let queue = read_queue_ok(&authorization, id).await;
                if outcome == "completed" && queue["queuedMessages"].as_array().unwrap().is_empty()
                    || outcome != "completed"
                        && queue["queuedMessages"][0]["pausedReason"].is_string()
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            count_engine_method(directory.path(), "turn/start", None),
            if outcome == "completed" { 2 } else { 1 }
        );
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_compaction_boundary_rejected_head_keeps_followers_paused() {
    for side in [false, true] {
        let (directory, authorization, id) =
            harness_active_thread_fixture(side, "wait reject compact").await;
        let controller = &authorization.controller;
        controller
            .engines
            .codex()
            .enabled
            .store(false, Ordering::Release);
        let compact = call_ok(&authorization, "compact", json!({"threadId": id})).await;
        send_message_ok(
            &authorization,
            &id,
            "wait follower",
            Some("reject-follower"),
        )
        .await;
        write_fast_policy(directory.path(), &json!({"compactReject": true}));
        finish_codex_turn(&authorization, &id).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        let _ = call_err(
            &authorization,
            "steerQueued",
            json!({"threadId": id, "messageId": compact["messageId"]}),
        )
        .await;
        call_ok(
            &authorization,
            "removeQueued",
            json!({"threadId": id, "messageId": compact["messageId"]}),
        )
        .await;
        controller
            .engines
            .codex()
            .enabled
            .store(true, Ordering::Release);
        tokio::time::sleep(Duration::from_millis(850)).await;
        let queue = read_queue_ok(&authorization, &id).await;
        assert_eq!(
            queue["queuedMessages"].as_array().unwrap().len(),
            1,
            "side={side}: 删除失败压缩不能自动续发后续消息"
        );
        assert!(queue["queuedMessages"][0]["pausedReason"].is_string());
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_compaction_boundary_completion_during_admission_does_not_strand_the_request() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let id = create_thread_ok(&authorization, "project-a", "wait admission boundary").await;
    write_fast_policy(directory.path(), &json!({"finishCompactionRead": true}));
    call_ok(&authorization, "compact", json!({"threadId": id})).await;
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if has_engine_method(directory.path(), "thread/compact/start", None) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("任务在准入期间正常结束后，压缩仍必须执行");
    assert_eq!(
        count_engine_method(directory.path(), "thread/compact/start", None),
        1
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_compaction_boundary_native_turn_lifecycle_preserves_two_compactions_and_fifo() {
    for side in [false, true] {
        for reply_first in [false, true] {
            let (directory, authorization, id) =
                harness_active_thread_fixture(side, "wait native compactions").await;
            let controller = &authorization.controller;
            write_fast_policy(
                directory.path(),
                &json!({"nativeCompactionTurns": true, "compactReplyFirst": reply_first, "compactDelayMs": 200}),
            );
            for _ in 0..2 {
                call_ok(&authorization, "compact", json!({"threadId": id})).await;
            }
            send_message_ok(
                &authorization,
                &id,
                "wait native follower",
                Some("native-follower"),
            )
            .await;
            finish_codex_turn(&authorization, &id).await;
            tokio::time::timeout(Duration::from_secs(20), async {
                loop {
                    let queue = read_queue_ok(&authorization, &id).await;
                    assert!(
                        queue["queuedMessages"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .all(|message| message["pausedReason"].is_null()),
                        "side={side}, first={reply_first}: {queue}"
                    );
                    if queue["queuedMessages"].as_array().unwrap().is_empty() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .unwrap();
            let requests = harness_engine_requests(directory.path());
            let compacts: Vec<_> = requests
                .iter()
                .enumerate()
                .filter(|(_, frame)| frame["method"] == "thread/compact/start")
                .collect();
            assert_eq!(compacts.len(), 2);
            assert!(
                requests
                    .iter()
                    .position(|frame| frame["method"] == "turn/start"
                        && frame["params"]["clientUserMessageId"] == "native-follower")
                    .unwrap()
                    > compacts[1].0
            );
            controller.engines.codex().release().await;
        }
    }
}

#[tokio::test]
async fn harness_compaction_boundary_native_failure_and_stop_keep_followers_paused() {
    for side in [false, true] {
        for stop in [false, true] {
            let (directory, authorization, id) =
                harness_active_thread_fixture(side, "wait native terminal boundary").await;
            let controller = &authorization.controller;
            write_fast_policy(
                directory.path(),
                &json!({
                    "nativeCompactionTurns": true,
                    "compactReplyFirst": true,
                    "compactDelayMs": if stop { 5000 } else { 200 },
                    "compactOutcome": if stop { "completed" } else { "failed" }
                }),
            );
            call_ok(&authorization, "compact", json!({"threadId": id})).await;
            send_message_ok(
                &authorization,
                &id,
                "wait terminal follower",
                Some("terminal-follower"),
            )
            .await;
            finish_codex_turn(&authorization, &id).await;
            if stop {
                let compact = tokio::time::timeout(Duration::from_secs(5), async {
                    loop {
                        let view = read_thread_ok(&authorization, &id).await;
                        if view["thread"]["compaction"]["state"] == "running" {
                            break view["thread"]["compaction"].clone();
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                })
                .await
                .unwrap();
                stop_thread_ok(&authorization, &id).await;
                assert!(
                    harness_engine_requests(directory.path())
                        .iter()
                        .any(|request| request["method"] == "turn/interrupt"
                            && request["params"]["turnId"] == compact["turnId"])
                );
            }
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let queue = read_queue_ok(&authorization, &id).await;
                    if queue["queuedMessages"].as_array().unwrap().len() == 1
                        && queue["queuedMessages"][0]["pausedReason"].is_string()
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(
                count_turn_starts_for_client(directory.path(), "terminal-follower"),
                0
            );
            let view = read_thread_ok(&authorization, &id).await;
            assert_eq!(view["thread"]["compaction"]["state"], "idle");
            controller.engines.codex().release().await;
        }
    }
}

#[tokio::test]
async fn harness_manual_compaction_queues_in_order_for_main_and_side_sessions() {
    for side in [false, true] {
        let (directory, authorization, id) =
            harness_active_thread_fixture(side, "wait manual compact").await;
        let controller = &authorization.controller;
        write_fast_policy(directory.path(), &json!({"compactDelayMs": 1500}));
        send_message_ok(
            &authorization,
            &id,
            "wait before manual compact",
            Some("before-manual-compact"),
        )
        .await;
        let queued = call_ok(&authorization, "compact", json!({"threadId": id})).await;
        assert_eq!(queued["deliveryState"], "queued");
        assert_eq!(queued["queuedMessages"][1]["action"], "compact");
        let compact = queued["queuedMessages"][1].clone();
        let _ = call_err(
            &authorization,
            "steerQueued",
            json!({"threadId": id, "messageId": compact["id"]}),
        )
        .await;
        let _ = call_err(
            &authorization,
            "beginQueuedEdit",
            json!({"threadId":id,"messageId":compact["id"],"editId":"compact-edit",
                "originalText":compact["text"],"clientUserMessageId":compact["clientUserMessageId"],
                "createdAt":compact["createdAt"]}),
        )
        .await;
        send_message_ok(
            &authorization,
            &id,
            "wait after manual compact",
            Some("after-manual-compact"),
        )
        .await;
        assert!(!has_engine_method(
            directory.path(),
            "thread/compact/start",
            None
        ));
        finish_codex_turn(&authorization, &id).await;
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if count_turn_starts_for_client(directory.path(), "before-manual-compact") > 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        assert!(
            !has_engine_method(directory.path(), "thread/compact/start", None),
            "压缩不能越过前面的排队消息"
        );
        finish_codex_turn(&authorization, &id).await;
        wait_until_queue_empty(&authorization, &id, Duration::from_secs(30)).await;
        let requests = harness_engine_requests(directory.path());
        let compact_calls: Vec<_> = requests
            .iter()
            .enumerate()
            .filter(|(_, frame)| frame["method"] == "thread/compact/start")
            .collect();
        assert_eq!(compact_calls.len(), 1);
        let after = requests
            .iter()
            .position(|frame| {
                frame["method"] == "turn/start"
                    && frame["params"]["clientUserMessageId"] == "after-manual-compact"
            })
            .unwrap();
        assert!(compact_calls[0].0 < after, "后续消息不能越过压缩");
        let view = read_thread_ok(&authorization, &id).await;
        assert_eq!(view["thread"]["compaction"]["state"], "idle");
        let history = read_history_ok(&authorization, &id).await;
        assert!(
            history["transcriptEvents"]
                .as_array()
                .unwrap()
                .iter()
                .any(|event| event["item"]["type"] == "contextCompaction"),
            "压缩执行后的真实事件在重读主会话和侧边历史时均保留"
        );
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_manual_compaction_keeps_stop_pause_and_allows_idle_retry_of_the_same_item() {
    for side in [false, true] {
        let (directory, authorization, id) =
            harness_active_thread_fixture(side, "wait stopped compact").await;
        let controller = &authorization.controller;
        let compact = call_ok(&authorization, "compact", json!({"threadId": id})).await;
        stop_thread_ok(&authorization, &id).await;
        tokio::time::sleep(Duration::from_millis(850)).await;
        let queue = read_queue_ok(&authorization, &id).await;
        assert!(queue["queuedMessages"][0]["pausedReason"].is_string());
        assert!(!has_engine_method(
            directory.path(),
            "thread/compact/start",
            None
        ));
        call_ok(
            &authorization,
            "steerQueued",
            json!({"threadId": id, "messageId": compact["messageId"]}),
        )
        .await;
        assert_eq!(
            count_engine_method(directory.path(), "thread/compact/start", None),
            1
        );
        assert!(
            read_queue_ok(&authorization, &id).await["queuedMessages"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_queue_normal_compaction_completion_still_dispatches_in_order() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    // 隔离引擎保留 2 秒压缩窗口，供真实只读及入队 RPC 完成，不依赖事件竞速。
    write_fast_policy(directory.path(), &json!({"compactDelayMs": 2000}));
    let id = create_thread_ok(&authorization, "project-a", "initial").await;
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let detail = read_thread_ok(&authorization, &id).await;
            if detail["thread"]["priority"]["active"] == false {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    call_ok(&authorization, "compact", json!({"threadId": id})).await;
    let queued = send_message_ok(
        &authorization,
        &id,
        "wait after compact",
        Some("after-compact"),
    )
    .await;
    assert_eq!(queued["deliveryState"], "queued");
    let state = read_codex_store_json(directory.path());
    assert_eq!(state["queueGates"][&id]["kind"], "compaction");
    wait_send_accepted(
        &authorization,
        &id,
        "after-compact",
        Duration::from_secs(30),
        Duration::from_millis(25),
    )
    .await
    .unwrap();
    assert_eq!(count_engine_method(directory.path(), "turn/start", None), 2);
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_idle_send_bypasses_old_queue_and_deduplicates_success() {
    let (directory, authorization) = harness_fixture().await;
    let id = create_thread_ok(&authorization, "project-a", "wait").await;
    let old = send_message_ok(&authorization, &id, "old waiting", Some("old-waiting")).await;
    assert_eq!(old["deliveryState"], "queued", "明确执行中才入队");
    stop_thread_ok(&authorization, &id).await;
    let input = json!({"threadId":id,"prompt":"direct now","clientUserMessageId":"new-direct"});
    let sent = call_ok(&authorization, "send", input.clone()).await;
    assert_eq!(
        sent["deliveryState"], "accepted",
        "旧队列不能让空闲普通消息继续入队"
    );
    let queue = read_queue_ok(&authorization, &id).await;
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
    assert_eq!(
        queue["queuedMessages"][0]["clientUserMessageId"],
        "old-waiting"
    );
    assert_eq!(call_ok(&authorization, "send", input).await, sent);
    assert_eq!(
        count_turn_starts_for_client(directory.path(), "new-direct"),
        1
    );
}

#[tokio::test]
async fn harness_idle_direct_unknown_is_hidden_and_recovers_without_replay() {
    let (directory, authorization) = harness_fixture().await;
    let id = create_thread_ok(&authorization, "project-a", "initial").await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let input =
        json!({"threadId":id,"prompt":"uncertain direct","clientUserMessageId":"direct-unknown"});
    let _ = call_err(&authorization, "send", input.clone()).await;
    let queue = read_queue_ok(&authorization, &id).await;
    assert!(
        queue["queuedMessages"].as_array().unwrap().is_empty(),
        "直接发送的未知意图不能展示为等待队列"
    );
    let state = call_ok(&authorization, "sendState", input.clone()).await;
    assert_eq!(
        state["deliveryState"], "accepted",
        "只能通过相同原生消息身份核对成功"
    );
    assert_eq!(
        call_ok(&authorization, "send", input).await["deliveryState"],
        "accepted"
    );
    assert_eq!(
        count_turn_starts_for_client(directory.path(), "direct-unknown"),
        1
    );
}

#[tokio::test]
async fn harness_uncertain_send_recovers_from_history_without_duplicate_turn() {
    let (directory, authorization) = harness_fixture().await;
    // 本用例验证排队消息派发后结果未知、再从历史恢复的路径：发送时首轮必须仍在执行才会入队。
    // 模拟引擎默认 20 毫秒结束一轮，机器繁忙时“创建返回到再次发送”可能超过 20 毫秒，消息改走直接发送并报错
    // （2026-11-29 全量测试中出现；6 份并行时改动前的版本也失败 5 次）。`linger` 让首轮保持 500 毫秒。
    let id = create_thread_ok(&authorization, "project-a", "initial linger").await;
    let payload = json!({"threadId":id,"prompt":"uncertain","clientUserMessageId":"uncertain-a"});
    call_ok(&authorization, "send", payload.clone()).await;
    wait_send_accepted(
        &authorization,
        &id,
        "uncertain-a",
        Duration::from_secs(30),
        Duration::from_millis(100),
    )
    .await
    .unwrap();
    let repeated = call_ok(&authorization, "send", payload).await;
    assert_eq!(repeated["deliveryState"], "accepted");
    assert_eq!(
        count_turn_starts_for_client(directory.path(), "uncertain-a"),
        1
    );
}

#[tokio::test]
async fn service_dispatch_rechecks_revocation_and_expiry_after_preflight() {
    for expired in [false, true] {
        let (_directory, authorization) = service_dispatch_fixture().await;
        authorization.check().await.unwrap();
        {
            let mut auth = authorization.controller.auth.lock_state().await;
            if expired {
                auth.devices[0].expires_at_ms = 0;
            } else {
                auth.devices.clear();
            }
        }
        // 原生/owner 预检期间授权变化，不能复用入口处已经通过的检查。
        let result = ServiceDispatchGuard::prepare_dispatch(&authorization).await;
        let Err(error) = result else {
            panic!("预检之后失效的授权不得取得 service 派发许可");
        };
        assert_eq!(api_error_status(&error), 401);
    }
}

#[tokio::test]
async fn service_dispatch_rechecks_policy_at_the_queue_commit_boundary() {
    for change in ["readonly", "stop", "closing", "expired"] {
        let (_directory, authorization) = service_dispatch_fixture().await;
        let mut permit = authorization.prepare_dispatch().await.unwrap();
        match change {
            "readonly" => {
                authorization
                    .controller
                    .publish_access_policy(&RemoteAccessSettings {
                        enabled: true,
                        read_only: true,
                        ..RemoteAccessSettings::default()
                    });
            }
            "stop" => authorization.controller.tunnel.set_running(false),
            "closing" => authorization.controller.tunnel.begin_closing(),
            "expired" => permit.expires_at_ms = 0,
            _ => unreachable!(),
        }
        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        let error = ServiceDispatchPermit::commit(
            Box::new(permit),
            Box::new(move || {
                sender.try_send("original-request")?;
                Ok(())
            }),
        )
        .unwrap_err();
        assert_eq!(
            api_error_status(&error),
            match change {
                "readonly" => 403,
                "stop" | "closing" => 503,
                _ => 401,
            }
        );
        assert!(receiver.try_recv().is_err(), "{change} 之后不得入队");
        assert!(
            authorization
                .controller
                .auth
                .try_lock_state_for_test()
                .is_ok()
        );
    }
}

#[tokio::test]
async fn service_dispatch_holds_authorization_only_through_synchronous_enqueue() {
    let (_directory, authorization) = service_dispatch_fixture().await;
    let permit = ServiceDispatchGuard::prepare_dispatch(&authorization)
        .await
        .unwrap();
    let controller = authorization.controller.clone();
    let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
    permit
        .commit(Box::new(move || {
            // 撤权及只读切换不能插入最终检查与请求入队之间。
            assert!(controller.auth.try_lock_state_for_test().is_err());
            assert!(controller.auth.try_write_access_policy_for_test().is_err());
            sender.try_send("original-request")?;
            Ok(())
        }))
        .unwrap();
    assert_eq!(receiver.try_recv().unwrap(), "original-request");
    assert!(receiver.try_recv().is_err());
    // 实际网络写入/回执等待发生时，授权锁已释放。
    assert!(
        authorization
            .controller
            .auth
            .try_lock_state_for_test()
            .is_ok()
    );
    assert!(
        authorization
            .controller
            .auth
            .try_write_access_policy_for_test()
            .is_ok()
    );
}

#[test]
fn queue_input_edit_roundtrips_skills_files_and_rejects_foreign_retention() {
    let first = json!({"kind":"file","name":"first.txt","size":3,"path":"/tmp/first.txt"});
    let second = json!({"kind":"folder","name":"资料","size":4,"path":"/tmp/资料"});
    let added = json!({"kind":"file","name":"new.txt","size":2,"path":"/tmp/new.txt"});
    let original = json!({"prompt":"旧正文","skills":[{"name":"old","path":"/skills/old/SKILL.md"}],
        "files":[first,second],"model":"original-model","reasoningEffort":"high"});
    let edit = json!({"prompt":"新正文","skills":[],"files":[added],
        "retainedFileSources":[queue_input::file_source(&second)],
        "composerDraft":{"text":"新正文","skills":[]}});
    for native in [false, true] {
        let updated = queue_input::edit_content(&original, &edit, native).unwrap();
        assert_eq!(updated["skills"], json!([]));
        assert_eq!(updated["files"], json!([second, added]));
        assert_eq!(queue_input::prompt(&updated), "新正文");
        assert_eq!(updated["model"], "original-model");
        assert_eq!(updated["reasoningEffort"], "high");
        if native {
            let prompt = updated["prompt"].as_str().unwrap();
            assert!(!prompt.contains("first.txt"));
            assert!(prompt.contains("/tmp/资料") && prompt.contains("/tmp/new.txt"));
        }
        let cleared = queue_input::edit_content(
            &updated,
            &json!({"prompt":"只剩正文","skills":[],"files":[],"retainedFileSources":[]}),
            native,
        )
        .unwrap();
        assert_eq!(cleared["files"], json!([]));
        assert_eq!(cleared["prompt"], "只剩正文");
    }
    let mut invalid = edit.clone();
    invalid["retainedFileSources"] = json!(["a".repeat(64)]);
    assert!(queue_input::edit_content(&original, &invalid, false).is_err());
    let legacy =
        queue_input::edit_content(&original, &json!({"prompt":"旧版仅修改文字"}), false).unwrap();
    assert_eq!(legacy["files"], original["files"]);
    assert_eq!(legacy["skills"], original["skills"]);
}

#[test]
fn queue_input_fingerprint_covers_skill_and_file_changes_and_survives_path_mapping() {
    let original = json!({"threadId":"thread","editId":"edit","prompt":" 编辑 ",
        "skills":[{"name":"review","path":"/skills/review/SKILL.md"}],"files":[],
        "retainedFileSources":[],"retainedImageSources":[],
        "composerDraft":{"text":"编辑","skills":[]}});
    let fingerprint = queue_input::fingerprint("editQueued", &original);
    for (field, value) in [
        ("skills", json!([])),
        ("retainedFileSources", json!(["b".repeat(64)])),
        (
            "files",
            json!([{"kind":"file","name":"new.txt","path":"/new.txt"}]),
        ),
        ("composerDraft", json!({"text":"另一草稿","skills":[]})),
    ] {
        let mut other = original.clone();
        other[field] = value;
        assert_ne!(queue_input::fingerprint("editQueued", &other), fingerprint);
    }
    let mut prepared = original.clone();
    prepared["_queueEditFingerprint"] = json!(&fingerprint);
    input_files::append_paths(&mut prepared, vec!["/tmp/mapped.txt".into()]);
    assert_eq!(
        queue_input::operation_fingerprint("editQueued", &prepared),
        fingerprint
    );
    let mut valid = original;
    valid["prompt"] = json!("编辑");
    assert!(validate_queued_action_payload("editQueued", &valid).is_ok());
    valid["skills"][0]["path"] = json!("");
    assert!(validate_queued_action_payload("editQueued", &valid).is_err());
}

#[test]
fn remote_input_images_keep_eight_for_both_backends_and_reject_the_ninth() {
    let bytes = encode_solid_rgb_png(1, 1);
    let image = json!({"name":"test.png","mime":"image/png","size":bytes.len(),
        "dataUrl":format!("data:image/png;base64,{}", STANDARD.encode(&bytes))});
    for backend in ["codex", "claude"] {
        let mut payload = json!({"backend":backend,"images":vec![image.clone();8]});
        assert!(validate_input_images(&payload).is_ok());
        if backend == "claude" {
            let content = claude::input_content(&payload).unwrap();
            assert_eq!(
                content
                    .iter()
                    .filter(|part| part["type"] == "image")
                    .count(),
                8
            );
        }
        payload["images"]
            .as_array_mut()
            .unwrap()
            .push(image.clone());
        let error = validate_input_images(&payload).unwrap_err();
        assert_eq!(error.status_code(), 400);
        assert!(error.message.contains("8 张图片"));
    }
    let mut edit = json!({"threadId":"thread","editId":"edit","prompt":"编辑",
        "retainedImageSources":["one","two","three","four"],"images":vec![image.clone();4]});
    assert!(validate_queued_action_payload("editQueued", &edit).is_ok());
    edit["images"].as_array_mut().unwrap().push(image);
    assert!(
        validate_queued_action_payload("editQueued", &edit)
            .unwrap_err()
            .message
            .contains("8 张图片")
    );
}

#[test]
fn validate_send_mode_payload_enforces_enum_and_action_boundaries() {
    // 1) 未传、null 及合法枚举放行（兼容旧客户端与定时消息内部 send）
    for (case, payload) in [
        (
            "missing_sendMode",
            json!({"threadId": "t1", "prompt": "hi"}),
        ),
        ("null_sendMode", json!({"threadId": "t1", "sendMode": null})),
        ("queue_mode", json!({"threadId": "t1", "sendMode": "queue"})),
        ("steer_mode", json!({"threadId": "t1", "sendMode": "steer"})),
        (
            "queue_with_queueOnly",
            json!({"threadId": "t1", "sendMode": "queue", "queueOnly": true}),
        ),
        (
            "queue_with_goalMode",
            json!({"threadId": "t1", "sendMode": "queue", "goalMode": true}),
        ),
    ] {
        assert!(
            validate_send_mode_payload("send", &payload).is_ok(),
            "场景 `{case}` 应被放行"
        );
    }

    // 2) 非普通 send 动作、非法枚举及 steer 与 queueOnly / goalMode 互斥一律 400 拒绝
    let rejected = [
        (
            "non_send_create",
            "create",
            json!({"prompt": "hi", "sendMode": "steer"}),
        ),
        (
            "non_send_editQueued",
            "editQueued",
            json!({"threadId": "t1", "sendMode": "steer"}),
        ),
        (
            "empty_str",
            "send",
            json!({"threadId": "t1", "sendMode": ""}),
        ),
        (
            "direct_str",
            "send",
            json!({"threadId": "t1", "sendMode": "direct"}),
        ),
        (
            "auto_str",
            "send",
            json!({"threadId": "t1", "sendMode": "auto"}),
        ),
        (
            "bool_val",
            "send",
            json!({"threadId": "t1", "sendMode": true}),
        ),
        ("num_val", "send", json!({"threadId": "t1", "sendMode": 1})),
        (
            "steer_with_queueOnly",
            "send",
            json!({"threadId": "t1", "sendMode": "steer", "queueOnly": true}),
        ),
        (
            "steer_with_goalMode",
            "send",
            json!({"threadId": "t1", "sendMode": "steer", "goalMode": true}),
        ),
    ];
    for (case, action, payload) in rejected {
        assert_eq!(
            validate_send_mode_payload(action, &payload)
                .unwrap_err()
                .status_code(),
            400,
            "场景 `{case}` 应返回 400"
        );
    }
}

#[tokio::test]
async fn codex_main_and_side_unified_queue_edit_lifecycle_and_r33_q31_contract() {
    let (_directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;

    let main_id = create_thread_ok(&authorization, "project-a", "wait main active").await;
    let other_main_id = create_thread_ok(&authorization, "project-a", "wait other active").await;
    let side_created = call_ok(
        &authorization,
        "createSideThread",
        json!({"threadId": main_id}),
    )
    .await;
    let side_id = side_created["threadId"].as_str().unwrap().to_owned();
    send_message_ok(
        &authorization,
        &side_id,
        "wait side active",
        Some("side-active"),
    )
    .await;

    for (label, thread_id, cross_thread_id) in [
        ("main", main_id.as_str(), Some(other_main_id.as_str())),
        ("side", side_id.as_str(), None),
    ] {
        let q1 = send_message_ok(
            &authorization,
            thread_id,
            &format!("{label} queued 1"),
            Some(&format!("{label}-q1")),
        )
        .await;
        let q2 = send_message_ok(
            &authorization,
            thread_id,
            &format!("{label} queued 2"),
            Some(&format!("{label}-q2")),
        )
        .await;
        let msg1 = q1["queuedMessages"][0].clone();
        let msg2 = q2["queuedMessages"][1].clone();
        let edit_id = format!("edit-{label}-1");

        // 1) beginQueuedEdit 正常进入 + 同会话同消息幂等不递增 queueRevision
        let begin_payload = json!({
            "threadId": thread_id,
            "messageId": msg1["id"],
            "editId": edit_id,
            "originalText": msg1["text"],
            "clientUserMessageId": msg1["clientUserMessageId"],
            "createdAt": msg1["createdAt"],
        });
        let begun = call_ok(&authorization, "beginQueuedEdit", begin_payload.clone()).await;
        assert_eq!(begun["editState"], "editing");
        assert_eq!(begun["threadId"], thread_id);
        let rev_after_begin = begun["queueRevision"].as_u64().unwrap();

        let begun_idem = call_ok(&authorization, "beginQueuedEdit", begin_payload).await;
        assert_eq!(begun_idem["editState"], "editing");
        assert_eq!(
            begun_idem["queueRevision"].as_u64().unwrap(),
            rev_after_begin,
            "{label}: 幂等 beginQueuedEdit 不应递增 queueRevision"
        );

        // 2) queueEdit 返回三端统一超集视图（含 messageId）
        let read_view = call_ok(
            &authorization,
            "queueEdit",
            json!({"threadId": thread_id, "editId": edit_id}),
        )
        .await;
        assert_eq!(read_view["messageId"], msg1["id"]);
        assert_eq!(read_view["editState"], "editing");
        assert_eq!(read_view["canResume"], true);
        assert_eq!(read_view["canDismiss"], false);
        assert_eq!(read_view["draftText"], msg1["text"]);

        // 3) R33-Q31：!confirmed 与 editing 中 dismissQueuedEdit 均返 409 "编辑尚未结束，不能清除取回草稿"
        let err_unconfirmed = call_err(
            &authorization,
            "dismissQueuedEdit",
            json!({"threadId": thread_id, "editId": edit_id, "confirmed": false}),
        )
        .await;
        assert_eq!(api_error_status(&err_unconfirmed), 409);
        assert!(
            err_unconfirmed
                .to_string()
                .contains("编辑尚未结束，不能清除取回草稿")
        );

        let err_active = call_err(
            &authorization,
            "dismissQueuedEdit",
            json!({"threadId": thread_id, "editId": edit_id, "confirmed": true}),
        )
        .await;
        assert_eq!(api_error_status(&err_active), 409);
        assert!(
            err_active
                .to_string()
                .contains("编辑尚未结束，不能清除取回草稿")
        );

        // 主会话间跨会话防串号校验（begin / queueEdit / dismiss）
        if let Some(other_id) = cross_thread_id {
            let err_cross_read = call_err(
                &authorization,
                "queueEdit",
                json!({"threadId": other_id, "editId": edit_id}),
            )
            .await;
            assert_eq!(api_error_status(&err_cross_read), 409);
            assert!(err_cross_read.to_string().contains("编辑标识不属于此会话"));

            let err_cross_dismiss = call_err(
                &authorization,
                "dismissQueuedEdit",
                json!({"threadId": other_id, "editId": edit_id, "confirmed": true}),
            )
            .await;
            assert_eq!(api_error_status(&err_cross_dismiss), 409);
            assert!(
                err_cross_dismiss
                    .to_string()
                    .contains("编辑标识不属于此会话")
            );
        }

        // 4) editQueued 提交 + 同指纹幂等 + 异指纹 409 "此次编辑已按其他内容完成"
        let commit_payload = json!({
            "threadId": thread_id,
            "editId": edit_id,
            "prompt": format!("{label} edited 1"),
            "images": [],
        });
        let committed = call_ok(&authorization, "editQueued", commit_payload.clone()).await;
        assert_eq!(committed["editState"], "committed");
        assert_eq!(committed["message"]["text"], format!("{label} edited 1"));
        let rev_after_commit = committed["queueRevision"].as_u64().unwrap();

        let commit_idem = call_ok(&authorization, "editQueued", commit_payload).await;
        assert_eq!(commit_idem["editState"], "committed");
        assert_eq!(
            commit_idem["queueRevision"].as_u64().unwrap(),
            rev_after_commit
        );

        let commit_conflict = call_err(
            &authorization,
            "editQueued",
            json!({
                "threadId": thread_id,
                "editId": edit_id,
                "prompt": "冲突内容",
                "images": [],
            }),
        )
        .await;
        assert_eq!(api_error_status(&commit_conflict), 409);
        assert!(
            commit_conflict
                .to_string()
                .contains("此次编辑已按其他内容完成")
        );

        // 5) R33-Q31：对已结束编辑 dismissQueuedEdit(confirmed=true) 统一返 editState="missing"，二次调用幂等
        let dismissed = call_ok(
            &authorization,
            "dismissQueuedEdit",
            json!({"threadId": thread_id, "editId": edit_id, "confirmed": true}),
        )
        .await;
        assert_eq!(dismissed["editState"], "missing");
        let rev_after_dismiss = dismissed["queueRevision"].as_u64().unwrap();

        let dismissed_again = call_ok(
            &authorization,
            "dismissQueuedEdit",
            json!({"threadId": thread_id, "editId": edit_id, "confirmed": true}),
        )
        .await;
        assert_eq!(dismissed_again["editState"], "missing");
        assert_eq!(
            dismissed_again["queueRevision"].as_u64().unwrap(),
            rev_after_dismiss
        );

        // 6) 旧版无 editId 的 editQueued 兼容路径
        let legacy_edited = call_ok(
            &authorization,
            "editQueued",
            json!({
                "threadId": thread_id,
                "messageId": msg2["id"],
                "originalText": msg2["text"],
                "clientUserMessageId": msg2["clientUserMessageId"],
                "createdAt": msg2["createdAt"],
                "prompt": format!("{label} legacy edited 2"),
            }),
        )
        .await;
        assert_eq!(legacy_edited["messageId"], msg2["id"]);
        assert_eq!(
            legacy_edited["queuedMessages"][1]["text"],
            format!("{label} legacy edited 2")
        );

        // 7) removeQueued(returnDraft=true) 复用 queue_edit::validate_return_draft_* 与 restage_return_draft
        let returned = call_ok(
            &authorization,
            "removeQueued",
            json!({
                "threadId": thread_id,
                "messageId": msg2["id"],
                "returnDraft": true,
                "expectedClientUserMessageId": msg2["clientUserMessageId"],
                "expectedCreatedAt": msg2["createdAt"],
            }),
        )
        .await;
        assert_eq!(
            returned["draft"]["prompt"],
            format!("{label} legacy edited 2")
        );
        assert_eq!(returned["queueInsertBeforeIds"], json!([]));
    }

    controller.engines.codex().release().await;
}
