//! 主会话队列、压缩边界与手动压缩恢复、空闲直发、服务派发授权边界、队列输入指纹与发送模式校验测试。

use super::helpers::*;
use crate::http_api::*;
use crate::*;

#[tokio::test]
async fn harness_restart_compaction_snapshot_recovers_display_and_new_send() {
    for read_after_completion in [false, true] {
        let (directory, authorization) = harness_fixture().await;
        let controller = &authorization.controller;
        let created = controller
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"wait initial"}),
                &authorization,
            )
            .await
            .unwrap();
        let id = created["threadId"].as_str().unwrap();
        let mut compact = json!({"id":"native-compact","status":"inProgress","itemsView":"full","items":[
            {"id":"native-compact-item","type":"contextCompaction"}]});
        // 模拟重装后已接回原生任务，但新连接没有收到此前的 item/started。
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"turns":[compact]}))
            .await
            .unwrap();
        let running = controller
            .call_authorized("thread", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert_eq!(running["thread"]["compaction"]["state"], "running");
        assert_eq!(running["thread"]["priority"]["active"], true);
        let queued = controller.call_authorized("send",
            json!({"threadId":id,"prompt":"wait queued","clientUserMessageId":"during-compaction"}),
            &authorization).await.unwrap();
        assert_eq!(queued["deliveryState"], "queued");

        compact["status"] = json!("completed");
        // 只读快照已结束，但没有 turn/completed 或 item/completed 推送；不能继续沿用旧压缩锁。
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"turns":[compact]}))
            .await
            .unwrap();
        if read_after_completion {
            let idle = controller
                .call_authorized("thread", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            assert_eq!(idle["thread"]["compaction"]["state"], "idle");
            assert_eq!(idle["thread"]["priority"]["active"], false);
        }
        let sent = controller.call_authorized("send",
            json!({"threadId":id,"prompt":"wait explicit-new","clientUserMessageId":"after-compaction"}),
            &authorization).await.unwrap();
        assert_eq!(
            sent["deliveryState"], "accepted",
            "已空闲时新消息应直接发送"
        );
        let requests = harness_engine_requests(directory.path());
        assert_eq!(
            requests
                .iter()
                .filter(|r| r["method"] == "turn/start")
                .count(),
            2,
            "只发送首条与新的显式消息；缺少正常完成回执时不自动重发旧队列"
        );
        assert!(
            !requests
                .iter()
                .any(|r| r["method"] == "thread/compact/start"),
            "恢复显示不能重新发起压缩"
        );
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_compaction_history_reopens_without_sending_another_message() {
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
    let id = created["threadId"].as_str().unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    controller
        .call_authorized("compact", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let history = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            // 每次读取都模拟重新进入会话；fixture 的持久化历史没有压缩轮，必须从真实事件恢复。
            let history = controller
                .call_authorized("history", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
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
    let thread = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(thread["thread"]["compaction"]["state"], "idle");
    assert_eq!(
        thread["thread"]["transcriptEvents"][0]["item"]["completed"],
        true
    );
    let requests = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    let methods: Vec<_> = requests
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect();
    assert_eq!(
        methods
            .iter()
            .filter(|frame| frame["method"] == "turn/start")
            .count(),
        1
    );
    assert_eq!(
        methods
            .iter()
            .filter(|frame| frame["method"] == "thread/compact/start")
            .count(),
        1
    );
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_session_queue_and_approval_share_one_runtime() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait approval"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    assert_eq!(created["ok"], true);
    tokio::time::sleep(Duration::from_millis(50)).await;
    let thread = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let request = thread["thread"]["requests"][0].clone();
    assert_eq!(request["method"], "item/commandExecution/requestApproval");
    let mut png = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(1, 1)
        .write_to(&mut png, ImageFormat::Png)
        .unwrap();
    let data_url = format!("data:image/png;base64,{}", STANDARD.encode(png.get_ref()));
    let mut queued = controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"queued text","clientUserMessageId":"client-a",
                "images":[{"name":"test.png","mime":"image/png","dataUrl":data_url,"size":png.get_ref().len()}]}),
            &authorization,
        )
        .await
        .unwrap();
    controller.attach_response_images(&mut queued);
    let message = queued["queuedMessages"][0].clone();
    let source = message["remoteImages"][0]["source"].clone();
    assert!(source.as_str().unwrap().starts_with("inline:"));
    let edit = json!({"threadId":id,"messageId":message["id"],"editId":"edit-a","originalText":"queued text",
        "clientUserMessageId":"client-a","createdAt":message["createdAt"],"expectedImageSources":[source]});
    assert_eq!(
        controller
            .call_authorized("beginQueuedEdit", edit, &authorization)
            .await
            .unwrap()["editState"],
        "editing"
    );
    assert_eq!(controller.call_authorized("editQueued",json!({"threadId":id,"editId":"edit-a","prompt":"edited text","retainedImageSources":[source],"images":[]}),&authorization).await.unwrap()["editState"],"committed");
    assert!(controller.call_authorized("editQueued",json!({"threadId":id,"editId":"edit-a","prompt":"different text","retainedImageSources":[source],"images":[]}),&authorization).await.is_err());
    let approve = controller.authorization(authorization.device.clone(), Some("approve"));
    assert_eq!(
        controller
            .call_authorized(
                "approve",
                json!({"threadId":id,"requestId":request["id"],
        "method":request["method"],"decision":"accept"}),
                &approve
            )
            .await
            .unwrap()["ok"],
        true
    );
    let delivered = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let sent = controller
                .call_authorized(
                    "sendState",
                    json!({"threadId":id,"clientUserMessageId":"client-a"}),
                    &authorization,
                )
                .await
                .unwrap();
            if sent["deliveryState"] == "accepted" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
    assert!(
        delivered.is_ok(),
        "queue did not complete; state={}, methods={}",
        crate::storage::test_read(directory.path(), crate::storage::Domain::Codex)
            .map(|bytes| String::from_utf8(bytes).unwrap())
            .unwrap(),
        std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap()
    );
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(history["data"].as_array().unwrap().len(), 2);
    let requests = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    let frames: Vec<Value> = requests
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        frames
            .iter()
            .filter(|f| f["method"] == "initialize")
            .count(),
        1
    );
    assert_eq!(
        frames
            .iter()
            .filter(|f| f["method"] == "turn/start")
            .count(),
        2
    );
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
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait desktop first"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let queued = controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"desktop followup","clientUserMessageId":"desktop-queued"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":id,"finish":true}))
        .await
        .unwrap();
    harness_wait_side_starts(directory.path(), id, 2).await;
    assert!(
        harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "turn/start"
                && frame["params"]["clientUserMessageId"] == "desktop-queued")
    );
    assert!(controller.auth.lock_state().await.devices.is_empty());
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_queue_edit_is_unsent_and_resend_preserves_remaining_order() {
    for resend in [false, true] {
        let (directory, authorization) = harness_fixture().await;
        let controller = &authorization.controller;
        let created = controller
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"wait approval active"}),
                &authorization,
            )
            .await
            .unwrap();
        let id = created["threadId"].as_str().unwrap();
        let mut first = Value::Null;
        for client in ["B", "C", "D"] {
            let queued = controller
                .call_authorized(
                    "send",
                    json!({"threadId":id,"prompt":format!("wait approval {client}"),
                        "clientUserMessageId":client}),
                    &authorization,
                )
                .await
                .unwrap();
            if client == "B" {
                first = queued["queuedMessages"][0].clone();
            }
        }
        let taken = controller
            .call_authorized(
                "beginQueuedEdit",
                json!({"threadId":id,"messageId":first["id"],"editId":"draft-B",
                    "originalText":first["text"],"clientUserMessageId":"B","createdAt":first["createdAt"]}),
                &authorization,
            )
            .await
            .unwrap();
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
                    let detail = controller
                        .call_authorized("thread", json!({"threadId":id}), &authorization)
                        .await
                        .unwrap();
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
            controller
                .call_authorized(
                    "approve",
                    json!({"threadId":id,"requestId":request["id"],
                        "method":request["method"],"decision":"accept"}),
                    &approve,
                )
                .await
                .unwrap();
        };
        let wait_authorization = &authorization;
        let delivered = |client: &'static str| async move {
            tokio::time::timeout(Duration::from_secs(15), async {
                loop {
                    let result = controller
                        .call_authorized(
                            "sendState",
                            json!({"threadId":id,"clientUserMessageId":client}),
                            wait_authorization,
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
            .expect("取回编辑的草稿不应阻塞后续队列");
        };
        approve_current().await;
        delivered("C").await;
        let saved: Value = serde_json::from_slice(
            &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
        )
        .unwrap();
        assert_eq!(saved["edits"]["draft-B"]["state"], "editing");
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "turn/start"
                    && frame["params"]["clientUserMessageId"] == "B"),
            "取回后未点击发送，不能自动恢复或派发原消息"
        );
        if resend {
            let restored = controller
                .call_authorized(
                    "editQueued",
                    json!({"threadId":id,"editId":"draft-B","prompt":"wait approval B edited"}),
                    &authorization,
                )
                .await
                .unwrap();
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
        let created = original
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"wait original"}),
                &original_auth,
            )
            .await
            .unwrap();
        let id = created["threadId"].as_str().unwrap();
        let old_turn = created["turnId"].as_str().unwrap();
        let mut old_messages = Value::Null;
        for client in ["B", "C"] {
            let queued = original
                .call_authorized(
                    "send",
                    json!({
                        "threadId":id,"prompt":format!("wait {client}"),"clientUserMessageId":client
                    }),
                    &original_auth,
                )
                .await
                .unwrap();
            old_messages = queued["queuedMessages"].clone();
        }
        let saved: Value = serde_json::from_slice(
            &crate::storage::test_read(original_dir.path(), crate::storage::Domain::Codex).unwrap(),
        )
        .unwrap();
        let device = original_auth.device.clone();
        let key = original.auth.lock_state().await.access_key.clone();
        original.engines.codex().release().await;
        let rollout = original_dir.path().join(format!("{id}.jsonl"));
        if completed {
            use std::io::Write;
            let record = json!({"timestamp":chrono::DateTime::from_timestamp_millis(now_ms() as i64)
                .unwrap().to_rfc3339(),"type":"event_msg",
                "payload":{"type":"task_complete","turn_id":old_turn}});
            writeln!(
                std::fs::OpenOptions::new()
                    .append(true)
                    .open(&rollout)
                    .unwrap(),
                "{record}"
            )
            .unwrap();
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
            controller
                .call_authorized(action, json!({"threadId":id}), &authorization)
                .await
                .unwrap();
        }
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let state: Value = serde_json::from_slice(
                    &crate::storage::test_read(recovered_dir.path(), crate::storage::Domain::Codex)
                        .unwrap(),
                )
                .unwrap();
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
            let queue = controller
                .call_authorized("queue", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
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
                use std::io::Write;
                let record = json!({"timestamp":chrono::DateTime::from_timestamp_millis(now_ms() as i64)
                    .unwrap().to_rfc3339(),"type":"event_msg",
                    "payload":{"type":"task_complete","turn_id":old_turn}});
                writeln!(
                    std::fs::OpenOptions::new()
                        .append(true)
                        .open(&rollout)
                        .unwrap(),
                    "{record}"
                )
                .unwrap();
                tokio::time::timeout(Duration::from_secs(30), async {
                    loop {
                        let state = controller
                            .call_authorized(
                                "sendState",
                                json!({"threadId":id,"clientUserMessageId":"B"}),
                                &authorization,
                            )
                            .await
                            .unwrap();
                        if state["deliveryState"] == "accepted" {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                })
                .await
                .unwrap();
            } else {
                controller
                    .call_authorized(
                        "steerQueued",
                        json!({
                            "threadId":id,"messageId":queue["queuedMessages"][0]["id"]
                        }),
                        &authorization,
                    )
                    .await
                    .unwrap();
            }
            let queue = controller
                .call_authorized("queue", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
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
        let created = controller
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"wait upstream"}),
                &authorization,
            )
            .await
            .unwrap();
        let id = created["threadId"].as_str().unwrap();
        let turn = created["turnId"].as_str().unwrap();
        controller
            .call_authorized(
                "send",
                json!({
                    "threadId":id,"prompt":"wait queued","clientUserMessageId":"retry-queue"
                }),
                &authorization,
            )
            .await
            .unwrap();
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
        let queue = controller
            .call_authorized("queue", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert!(
            queue["queuedMessages"][0]["pausedReason"].is_null(),
            "模型重试中不能暂停队列"
        );
        assert_eq!(
            harness_engine_requests(directory.path())
                .iter()
                .filter(|frame| frame["method"] == "turn/start")
                .count(),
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
                let queue = controller
                    .call_authorized("queue", json!({"threadId":id}), &authorization)
                    .await
                    .unwrap();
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
        let starts = harness_engine_requests(directory.path())
            .into_iter()
            .filter(|frame| frame["method"] == "turn/start")
            .collect::<Vec<_>>();
        assert_eq!(starts.len(), if outcome == "completed" { 2 } else { 1 });
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_compaction_boundary_rejected_head_keeps_followers_paused() {
    for side in [false, true] {
        let (directory, authorization, id) = if side {
            harness_active_side_fixture().await
        } else {
            let (directory, authorization) = harness_fixture().await;
            let created = authorization
                .controller
                .call_authorized(
                    "create",
                    json!({"projectId":"project-a","prompt":"wait reject compact"}),
                    &authorization,
                )
                .await
                .unwrap();
            (
                directory,
                authorization,
                created["threadId"].as_str().unwrap().to_owned(),
            )
        };
        let controller = &authorization.controller;
        controller
            .engines
            .codex()
            .enabled
            .store(false, Ordering::Release);
        let compact = controller
            .call_authorized("compact", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":"wait follower",
            "clientUserMessageId":"reject-follower"}),
                &authorization,
            )
            .await
            .unwrap();
        std::fs::write(
            directory.path().join("fast-policy.json"),
            br#"{"compactReject":true}"#,
        )
        .unwrap();
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"finish":true}))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            controller
                .call_authorized(
                    "steerQueued",
                    json!({"threadId":id,"messageId":compact["messageId"]}),
                    &authorization
                )
                .await
                .is_err()
        );
        controller
            .call_authorized(
                "removeQueued",
                json!({"threadId":id,"messageId":compact["messageId"]}),
                &authorization,
            )
            .await
            .unwrap();
        controller
            .engines
            .codex()
            .enabled
            .store(true, Ordering::Release);
        tokio::time::sleep(Duration::from_millis(850)).await;
        let queue = controller
            .call_authorized("queue", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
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
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait admission boundary"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    std::fs::write(
        directory.path().join("fast-policy.json"),
        br#"{"finishCompactionRead":true}"#,
    )
    .unwrap();
    controller
        .call_authorized("compact", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "thread/compact/start")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("任务在准入期间正常结束后，压缩仍必须执行");
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "thread/compact/start")
            .count(),
        1
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_compaction_boundary_native_turn_lifecycle_preserves_two_compactions_and_fifo() {
    for side in [false, true] {
        for reply_first in [false, true] {
            let (directory, authorization, id) = if side {
                harness_active_side_fixture().await
            } else {
                let (directory, authorization) = harness_fixture().await;
                let created = authorization
                    .controller
                    .call_authorized(
                        "create",
                        json!({"projectId":"project-a","prompt":"wait native compactions"}),
                        &authorization,
                    )
                    .await
                    .unwrap();
                (
                    directory,
                    authorization,
                    created["threadId"].as_str().unwrap().to_owned(),
                )
            };
            let controller = &authorization.controller;
            std::fs::write(directory.path().join("fast-policy.json"), serde_json::to_vec(&json!({
                "nativeCompactionTurns":true,"compactReplyFirst":reply_first,"compactDelayMs":200
            })).unwrap()).unwrap();
            for _ in 0..2 {
                controller
                    .call_authorized("compact", json!({"threadId":id}), &authorization)
                    .await
                    .unwrap();
            }
            controller
                .call_authorized(
                    "send",
                    json!({"threadId":id,"prompt":"wait native follower",
                "clientUserMessageId":"native-follower"}),
                    &authorization,
                )
                .await
                .unwrap();
            controller
                .engines
                .codex()
                .seed_test_history(json!({"threadId":id,"finish":true}))
                .await
                .unwrap();
            tokio::time::timeout(Duration::from_secs(20), async {
                loop {
                    let queue = controller
                        .call_authorized("queue", json!({"threadId":id}), &authorization)
                        .await
                        .unwrap();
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
            let (directory, authorization, id) = if side {
                harness_active_side_fixture().await
            } else {
                let (directory, authorization) = harness_fixture().await;
                let created = authorization
                    .controller
                    .call_authorized(
                        "create",
                        json!({"projectId":"project-a","prompt":"wait native terminal boundary"}),
                        &authorization,
                    )
                    .await
                    .unwrap();
                (
                    directory,
                    authorization,
                    created["threadId"].as_str().unwrap().to_owned(),
                )
            };
            let controller = &authorization.controller;
            std::fs::write(
                directory.path().join("fast-policy.json"),
                serde_json::to_vec(&json!({
                    "nativeCompactionTurns":true,"compactReplyFirst":true,
                    "compactDelayMs":if stop {5000} else {200},
                    "compactOutcome":if stop {"completed"} else {"failed"}
                }))
                .unwrap(),
            )
            .unwrap();
            controller
                .call_authorized("compact", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            controller
                .call_authorized(
                    "send",
                    json!({"threadId":id,"prompt":"wait terminal follower",
                "clientUserMessageId":"terminal-follower"}),
                    &authorization,
                )
                .await
                .unwrap();
            controller
                .engines
                .codex()
                .seed_test_history(json!({"threadId":id,"finish":true}))
                .await
                .unwrap();
            if stop {
                let compact = tokio::time::timeout(Duration::from_secs(5), async {
                    loop {
                        let view = controller
                            .call_authorized("thread", json!({"threadId":id}), &authorization)
                            .await
                            .unwrap();
                        if view["thread"]["compaction"]["state"] == "running" {
                            break view["thread"]["compaction"].clone();
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                })
                .await
                .unwrap();
                controller
                    .call_authorized("stop", json!({"threadId":id}), &authorization)
                    .await
                    .unwrap();
                assert!(
                    harness_engine_requests(directory.path())
                        .iter()
                        .any(|request| request["method"] == "turn/interrupt"
                            && request["params"]["turnId"] == compact["turnId"])
                );
            }
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let queue = controller
                        .call_authorized("queue", json!({"threadId":id}), &authorization)
                        .await
                        .unwrap();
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
            assert!(
                !harness_engine_requests(directory.path())
                    .iter()
                    .any(|request| request["method"] == "turn/start"
                        && request["params"]["clientUserMessageId"] == "terminal-follower")
            );
            let view = controller
                .call_authorized("thread", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            assert_eq!(view["thread"]["compaction"]["state"], "idle");
            controller.engines.codex().release().await;
        }
    }
}

#[tokio::test]
async fn harness_manual_compaction_queues_in_order_for_main_and_side_sessions() {
    for side in [false, true] {
        let (directory, authorization, id) = if side {
            harness_active_side_fixture().await
        } else {
            let (directory, authorization) = harness_fixture().await;
            let created = authorization
                .controller
                .call_authorized(
                    "create",
                    json!({"projectId":"project-a","prompt":"wait manual compact"}),
                    &authorization,
                )
                .await
                .unwrap();
            (
                directory,
                authorization,
                created["threadId"].as_str().unwrap().to_owned(),
            )
        };
        let controller = &authorization.controller;
        std::fs::write(
            directory.path().join("fast-policy.json"),
            br#"{"compactDelayMs":1500}"#,
        )
        .unwrap();
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":"wait before manual compact",
            "clientUserMessageId":"before-manual-compact"}),
                &authorization,
            )
            .await
            .unwrap();
        let queued = controller
            .call_authorized("compact", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert_eq!(queued["deliveryState"], "queued");
        assert_eq!(queued["queuedMessages"][1]["action"], "compact");
        let compact = queued["queuedMessages"][1].clone();
        assert!(
            controller
                .call_authorized(
                    "steerQueued",
                    json!({"threadId":id,"messageId":compact["id"]}),
                    &authorization
                )
                .await
                .is_err()
        );
        assert!(
            controller
                .call_authorized(
                    "beginQueuedEdit",
                    json!({"threadId":id,
            "messageId":compact["id"],"editId":"compact-edit","originalText":compact["text"],
            "clientUserMessageId":compact["clientUserMessageId"],"createdAt":compact["createdAt"]}),
                    &authorization
                )
                .await
                .is_err()
        );
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":"wait after manual compact",
            "clientUserMessageId":"after-manual-compact"}),
                &authorization,
            )
            .await
            .unwrap();
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "thread/compact/start")
        );
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"finish":true}))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if harness_engine_requests(directory.path())
                    .iter()
                    .any(|frame| {
                        frame["method"] == "turn/start"
                            && frame["params"]["clientUserMessageId"] == "before-manual-compact"
                    })
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "thread/compact/start"),
            "压缩不能越过前面的排队消息"
        );
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"finish":true}))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let queue = controller
                    .call_authorized("queue", json!({"threadId":id}), &authorization)
                    .await
                    .unwrap();
                if queue["queuedMessages"].as_array().unwrap().is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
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
        let view = controller
            .call_authorized("thread", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert_eq!(view["thread"]["compaction"]["state"], "idle");
        let history = controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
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
        let (directory, authorization, id) = if side {
            harness_active_side_fixture().await
        } else {
            let (directory, authorization) = harness_fixture().await;
            let created = authorization
                .controller
                .call_authorized(
                    "create",
                    json!({"projectId":"project-a","prompt":"wait stopped compact"}),
                    &authorization,
                )
                .await
                .unwrap();
            (
                directory,
                authorization,
                created["threadId"].as_str().unwrap().to_owned(),
            )
        };
        let controller = &authorization.controller;
        let compact = controller
            .call_authorized("compact", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        controller
            .call_authorized("stop", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(850)).await;
        let queue = controller
            .call_authorized("queue", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert!(queue["queuedMessages"][0]["pausedReason"].is_string());
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "thread/compact/start")
        );
        controller
            .call_authorized(
                "steerQueued",
                json!({"threadId":id,"messageId":compact["messageId"]}),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(
            harness_engine_requests(directory.path())
                .iter()
                .filter(|frame| frame["method"] == "thread/compact/start")
                .count(),
            1
        );
        assert!(
            controller
                .call_authorized("queue", json!({"threadId":id}), &authorization)
                .await
                .unwrap()["queuedMessages"]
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
    std::fs::write(
        directory.path().join("fast-policy.json"),
        br#"{"compactDelayMs":2000}"#,
    )
    .unwrap();
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"initial"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let detail = controller
                .call_authorized("thread", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            if detail["thread"]["priority"]["active"] == false {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    controller
        .call_authorized("compact", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let queued = controller
        .call_authorized(
            "send",
            json!({
                "threadId":id,"prompt":"wait after compact","clientUserMessageId":"after-compact"
            }),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    let state: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
    assert_eq!(state["queueGates"][id]["kind"], "compaction");
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let sent = controller
                .call_authorized(
                    "sendState",
                    json!({"threadId":id,"clientUserMessageId":"after-compact"}),
                    &authorization,
                )
                .await
                .unwrap();
            if sent["deliveryState"] == "accepted" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "turn/start")
            .count(),
        2
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_idle_send_bypasses_old_queue_and_deduplicates_success() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let old = controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"old waiting","clientUserMessageId":"old-waiting"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(old["deliveryState"], "queued", "明确执行中才入队");
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let input = json!({"threadId":id,"prompt":"direct now","clientUserMessageId":"new-direct"});
    let sent = controller
        .call_authorized("send", input.clone(), &authorization)
        .await
        .unwrap();
    assert_eq!(
        sent["deliveryState"], "accepted",
        "旧队列不能让空闲普通消息继续入队"
    );
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
    assert_eq!(
        queue["queuedMessages"][0]["clientUserMessageId"],
        "old-waiting"
    );
    assert_eq!(
        controller
            .call_authorized("send", input, &authorization)
            .await
            .unwrap(),
        sent
    );
    let frames = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    assert_eq!(
        frames
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|request| request["method"] == "turn/start"
                && request["params"]["clientUserMessageId"] == "new-direct")
            .count(),
        1
    );
}

#[tokio::test]
async fn harness_idle_direct_unknown_is_hidden_and_recovers_without_replay() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"initial"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let input =
        json!({"threadId":id,"prompt":"uncertain direct","clientUserMessageId":"direct-unknown"});
    assert!(
        controller
            .call_authorized("send", input.clone(), &authorization)
            .await
            .is_err()
    );
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert!(
        queue["queuedMessages"].as_array().unwrap().is_empty(),
        "直接发送的未知意图不能展示为等待队列"
    );
    let state = controller
        .call_authorized("sendState", input.clone(), &authorization)
        .await
        .unwrap();
    assert_eq!(
        state["deliveryState"], "accepted",
        "只能通过相同原生消息身份核对成功"
    );
    assert_eq!(
        controller
            .call_authorized("send", input, &authorization)
            .await
            .unwrap()["deliveryState"],
        "accepted"
    );
    let frames = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    assert_eq!(
        frames
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|request| request["method"] == "turn/start"
                && request["params"]["clientUserMessageId"] == "direct-unknown")
            .count(),
        1
    );
}

#[tokio::test]
async fn harness_uncertain_send_recovers_from_history_without_duplicate_turn() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    // 本用例验证排队消息派发后结果未知、再从历史恢复的路径：发送时首轮必须仍在执行才会入队。
    // 模拟引擎默认 20 毫秒结束一轮，机器繁忙时“创建返回到再次发送”可能超过 20 毫秒，消息改走直接发送并报错
    // （2026-11-29 全量测试中出现；6 份并行时改动前的版本也失败 5 次）。`linger` 让首轮保持 500 毫秒。
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"initial linger"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let payload = json!({"threadId":id,"prompt":"uncertain","clientUserMessageId":"uncertain-a"});
    controller
        .call_authorized("send", payload.clone(), &authorization)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let state = controller
                .call_authorized(
                    "sendState",
                    json!({"threadId":id,"clientUserMessageId":"uncertain-a"}),
                    &authorization,
                )
                .await
                .unwrap();
            if state["deliveryState"] == "accepted" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    let repeated = controller
        .call_authorized("send", payload, &authorization)
        .await
        .unwrap();
    assert_eq!(repeated["deliveryState"], "accepted");
    let requests = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    let count = requests
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|request| {
            request["method"] == "turn/start"
                && request["params"]["clientUserMessageId"] == "uncertain-a"
        })
        .count();
    assert_eq!(count, 1);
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
        assert_eq!(error.downcast_ref::<ApiError>().unwrap().status_code(), 401);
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
            error.downcast_ref::<ApiError>().unwrap().status_code(),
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
            &json!({"prompt":"只剩正文",
            "skills":[],"files":[],"retainedFileSources":[]}),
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
    let mut encoded = Cursor::new(Vec::new());
    image::RgbaImage::new(1, 1)
        .write_to(&mut encoded, ImageFormat::Png)
        .unwrap();
    let bytes = encoded.into_inner();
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
    // 1) 未传或 null 放行（兼容旧客户端与定时消息内部 send）
    assert!(validate_send_mode_payload("send", &json!({"threadId": "t1", "prompt": "hi"})).is_ok());
    assert!(
        validate_send_mode_payload("send", &json!({"threadId": "t1", "sendMode": null})).is_ok()
    );

    // 2) 合法枚举在普通 send 中放行
    assert!(
        validate_send_mode_payload("send", &json!({"threadId": "t1", "sendMode": "queue"})).is_ok()
    );
    assert!(
        validate_send_mode_payload("send", &json!({"threadId": "t1", "sendMode": "steer"})).is_ok()
    );
    assert!(
        validate_send_mode_payload(
            "send",
            &json!({"threadId": "t1", "sendMode": "queue", "queueOnly": true})
        )
        .is_ok()
    );
    assert!(
        validate_send_mode_payload(
            "send",
            &json!({"threadId": "t1", "sendMode": "queue", "goalMode": true})
        )
        .is_ok()
    );

    // 3) 非普通 send 动作、非法枚举及 steer 与 queueOnly / goalMode 互斥一律 400 拒绝
    assert_eq!(
        validate_send_mode_payload("create", &json!({"prompt": "hi", "sendMode": "steer"}))
            .unwrap_err()
            .status_code(),
        400
    );
    assert_eq!(
        validate_send_mode_payload(
            "editQueued",
            &json!({"threadId": "t1", "sendMode": "steer"})
        )
        .unwrap_err()
        .status_code(),
        400
    );
    for bad in [
        json!(""),
        json!("direct"),
        json!("auto"),
        json!(true),
        json!(1),
    ] {
        assert_eq!(
            validate_send_mode_payload("send", &json!({"threadId": "t1", "sendMode": bad}))
                .unwrap_err()
                .status_code(),
            400
        );
    }
    assert_eq!(
        validate_send_mode_payload(
            "send",
            &json!({"threadId": "t1", "sendMode": "steer", "queueOnly": true})
        )
        .unwrap_err()
        .status_code(),
        400
    );
    assert_eq!(
        validate_send_mode_payload(
            "send",
            &json!({"threadId": "t1", "sendMode": "steer", "goalMode": true})
        )
        .unwrap_err()
        .status_code(),
        400
    );
}
