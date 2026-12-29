//! 服务侧边会话队列、压缩联动、异步回答/审批、过期与真实 app-server 生命周期验收测试。

use super::helpers::*;
use super::service_side_lifecycle::{
    age_and_release_idle_sides, api_error_status, close_side_ok, count_engine_method,
    disable_and_release_codex, finish_codex_turn, has_engine_method, install_codex_process,
    read_codex_store_text, read_history_ok, recover_codex_controller, related_threads_ok,
    stop_thread_ok, wait_async_user_input_request, write_persistent_sides_pref,
};
use crate::*;

fn thread_turn_starts(dir: &std::path::Path, id: &str) -> Vec<Value> {
    harness_engine_requests(dir)
        .into_iter()
        .filter(|frame| frame["method"] == "turn/start" && frame["params"]["threadId"] == id)
        .collect()
}

async fn wait_side_turn_inactive(auth: &HarnessAuthorization, thread_id: &str) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let detail = read_thread_ok(auth, thread_id).await;
            if detail["thread"]["priority"]["active"] == false {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("等待侧边会话轮次进入非活跃态超时");
}

/// 通过同父会话下的独立金丝雀侧边会话推进两轮排队续发，确保后台 `queue-worker` 在目标会话进入终态后
/// 已至少完整扫完一整轮 `drain_queues()`，替代对 750ms 周期的硬编码 `sleep`。
async fn wait_for_complete_queue_drain_cycle(
    auth: &HarnessAuthorization,
    directory: &std::path::Path,
    target_side_id: &str,
) {
    let detail = read_thread_ok(auth, target_side_id).await;
    let parent_id = detail["thread"]["parentThreadId"].as_str().unwrap();
    let canary_id = create_side_thread_ok(auth, parent_id).await;
    send_message_ok(
        auth,
        &canary_id,
        "wait drain canary init",
        Some("drain-canary-init"),
    )
    .await;
    send_message_ok(auth, &canary_id, "drain canary 1", Some("drain-canary-1")).await;
    send_message_ok(auth, &canary_id, "drain canary 2", Some("drain-canary-2")).await;
    finish_codex_turn(auth, &canary_id).await;
    // drain canary 1 无 wait 前缀会在 20ms 自动结束，随后下一拍派发 drain canary 2；
    // 当第 3 次 turn/start 发出时，派发 drain canary 1 的那一整轮 drain_queues() 必然已完整扫过全部会话。
    harness_wait_side_starts(directory, &canary_id, 3).await;
}

async fn reorder_edit_and_remove_three_queued(
    auth: &HarnessAuthorization,
    id: &str,
    messages: &[Value],
    edit_id: &str,
    edited_prompt: &str,
    expected_draft: Option<&str>,
    with_images: bool,
) -> Value {
    let ids: Vec<_> = messages.iter().map(|msg| msg["id"].clone()).collect();
    call_ok(
        auth,
        "reorderQueued",
        json!({"threadId": id, "messageIds": [ids[2], ids[1], ids[0]], "expectedMessageIds": ids}),
    )
    .await;
    let message = &messages[2];
    let editing = call_ok(
        auth,
        "beginQueuedEdit",
        json!({
            "threadId": id,
            "editId": edit_id,
            "messageId": message["id"],
            "originalText": message["text"],
            "clientUserMessageId": message["clientUserMessageId"],
            "createdAt": message["createdAt"],
        }),
    )
    .await;
    assert_eq!(editing["editState"], "editing");
    if let Some(expected_draft_text) = expected_draft {
        let draft = call_ok(
            auth,
            "queueEdit",
            json!({"threadId": id, "editId": edit_id}),
        )
        .await;
        assert_eq!(draft["draftText"], expected_draft_text);
    }
    let mut edit_payload = json!({"threadId": id, "editId": edit_id, "prompt": edited_prompt});
    if with_images {
        edit_payload["images"] = json!([]);
    }
    let edited = call_ok(auth, "editQueued", edit_payload).await;
    if expected_draft.is_some() {
        assert_eq!(edited["editState"], "committed");
    }
    assert_eq!(edited["queuedMessages"][0]["text"], edited_prompt);
    call_ok(
        auth,
        "removeQueued",
        json!({"threadId": id, "messageId": messages[1]["id"]}),
    )
    .await
}

#[tokio::test]
async fn harness_service_side_queue_waits_for_completion_and_dispatches_fifo_without_model_options()
{
    let (directory, authorization, id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    let cursor = call_ok(&authorization, "events", json!({})).await;
    for index in 0..2 {
        let payload = json!({"threadId":id,"prompt":format!("wait queued {index}"),
            "clientUserMessageId":format!("queued-{index}"),"model":"gpt-6.1-sol","reasoningEffort":"high"});
        let queued = call_ok(&authorization, "send", payload.clone()).await;
        assert_eq!(queued["deliveryState"], "queued");
        assert_eq!(
            queued["queuedMessages"].as_array().unwrap().len(),
            index + 1
        );
        assert!(queued["queuedMessages"][index]["submissionOptions"]["model"].is_null());
        assert!(queued["queuedMessages"][index]["submissionOptions"]["reasoningEffort"].is_null());
        assert_eq!(call_ok(&authorization, "send", payload).await, queued);
    }
    let events = call_ok(
        &authorization,
        "events",
        json!({"epoch": cursor["epoch"], "cursor": cursor["cursor"]}),
    )
    .await;
    assert!(events["events"].as_array().unwrap().iter().any(|frame| {
        frame["method"] == "thread/queue/changed"
            && frame["params"]["threadId"] == id
            && frame["params"]["queuedMessages"]
                .as_array()
                .is_some_and(|queue| queue.len() == 2)
    }));
    assert_eq!(thread_turn_starts(directory.path(), &id).len(), 1);
    for expected in 2..=3 {
        finish_codex_turn(&authorization, &id).await;
        harness_wait_side_starts(directory.path(), &id, expected).await;
        let frames = thread_turn_starts(directory.path(), &id);
        assert_eq!(frames.len(), expected);
        assert_eq!(
            frames[expected - 1]["params"]["clientUserMessageId"],
            format!("queued-{}", expected - 2)
        );
        assert!(frames[expected - 1]["params"].get("model").is_none());
        assert!(frames[expected - 1]["params"].get("effort").is_none());
        assert_eq!(
            frames[expected - 1]["params"]["collaborationMode"],
            json!({"mode":"default","settings":{"model":"gpt-6.1-sol",
                "reasoning_effort":"high","developer_instructions":null}}),
            "排队续发也必须显式保留侧边模式和自身模型、深度"
        );
    }
    assert!(!has_engine_method(
        directory.path(),
        "turn/steer",
        Some(&id)
    ));
    assert!(!read_codex_store_text(directory.path()).contains(&id));
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_queue_supports_edit_reorder_remove_and_manual_retry() {
    let (directory, authorization, id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    let mut messages = Vec::new();
    for index in 0..3 {
        let queued = send_message_ok(
            &authorization,
            &id,
            &format!("wait queued {index}"),
            Some(&format!("queued-{index}")),
        )
        .await;
        messages.push(queued["queuedMessages"][index].clone());
    }
    reorder_edit_and_remove_three_queued(
        &authorization,
        &id,
        &messages,
        "side-edit",
        "wait edited",
        Some("wait queued 2"),
        true,
    )
    .await;
    stop_thread_ok(&authorization, &id).await;
    wait_side_turn_inactive(&authorization, &id).await;
    wait_for_complete_queue_drain_cycle(&authorization, directory.path(), &id).await;
    let queue = read_queue_ok(&authorization, &id).await;
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 2);
    assert_eq!(queue["queuedMessages"][0]["pausedReason"], "消息已暂停");
    assert_eq!(queue["queuedMessages"][1]["pausedReason"], "消息已暂停");
    assert_eq!(
        count_engine_method(directory.path(), "turn/start", Some(&id)),
        1,
        "停止之后不能自动发送剩余队列"
    );
    let retried = call_ok(
        &authorization,
        "steerQueued",
        json!({"threadId": id, "messageId": messages[2]["id"]}),
    )
    .await;
    assert!(
        retried["turnId"].is_string(),
        "手动重试回执保留实际接收轮次"
    );
    harness_wait_side_starts(directory.path(), &id, 2).await;
    let queue = read_queue_ok(&authorization, &id).await;
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
    assert!(
        !queue["queuedMessages"][0]["pausedReason"].is_null(),
        "手动重试一条不能恢复其它暂停消息"
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_compaction_allows_queue_changes_and_resumes_fifo() {
    for active in [false, true] {
        let (directory, authorization, id) = harness_active_side_fixture().await;
        let controller = &authorization.controller;
        let history = read_history_ok(&authorization, &id).await;
        let turn = history["data"][0]["id"].as_str().unwrap();
        if !active {
            finish_codex_turn(&authorization, &id).await;
        }
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"events":[{
                "method":"item/started","params":{"threadId":id,"turnId":turn,
                    "item":{"id":"compact-side","type":"contextCompaction"}}}]}))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let view = read_thread_ok(&authorization, &id).await;
                if view["thread"]["compaction"]["state"] == "running" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let mut messages = Vec::new();
        for index in 0..3 {
            let payload = json!({"threadId":id,"prompt":format!("wait compact queued {index}"),
                "clientUserMessageId":format!("compact-queued-{index}"),"queueOnly":true});
            let queued = call_ok(&authorization, "send", payload.clone()).await;
            assert_eq!(queued["deliveryState"], "queued");
            assert_eq!(
                queued["queuedMessages"].as_array().unwrap().len(),
                index + 1
            );
            assert_eq!(
                call_ok(&authorization, "send", payload).await,
                queued,
                "压缩期间重复提交不能生成第二份队列消息"
            );
            messages.push(queued["queuedMessages"][index].clone());
        }
        let removed = reorder_edit_and_remove_three_queued(
            &authorization,
            &id,
            &messages,
            "compact-edit",
            "wait edited during compaction",
            None,
            false,
        )
        .await;
        assert_eq!(removed["queuedMessages"].as_array().unwrap().len(), 2);
        let failure = call_err(
            &authorization,
            "steerQueued",
            json!({"threadId": id, "messageId": messages[0]["id"]}),
        )
        .await;
        assert!(failure.to_string().contains("压缩期间不能引导"));
        tokio::time::sleep(Duration::from_millis(350)).await;
        assert_eq!(
            thread_turn_starts(directory.path(), &id).len(),
            1,
            "压缩期间不能派发排队消息"
        );
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"events":[{
                "method":"item/completed","params":{"threadId":id,"turnId":turn,
                    "item":{"id":"compact-side","type":"contextCompaction","status":"completed"}}}]}))
            .await
            .unwrap();
        if active {
            finish_codex_turn(&authorization, &id).await;
        }
        harness_wait_side_starts(directory.path(), &id, 2).await;
        let starts = thread_turn_starts(directory.path(), &id);
        assert_eq!(
            starts[1]["params"]["clientUserMessageId"],
            "compact-queued-2"
        );
        assert_eq!(
            starts[1]["params"]["input"][0]["text"],
            "wait edited during compaction"
        );
        finish_codex_turn(&authorization, &id).await;
        harness_wait_side_starts(directory.path(), &id, 3).await;
        assert_eq!(
            thread_turn_starts(directory.path(), &id)[2]["params"]["clientUserMessageId"],
            "compact-queued-0"
        );
        assert!(!has_engine_method(
            directory.path(),
            "turn/steer",
            Some(&id)
        ));
        assert!(
            !read_codex_store_text(directory.path()).contains(&id),
            "侧边压缩队列仍只保留在内存"
        );
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_service_side_queue_unknown_delivery_pauses_followers_without_replay() {
    let (directory, authorization, id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    for (client, prompt) in [
        ("uncertain-side-queued", "uncertain queued"),
        ("follower", "wait follower"),
    ] {
        send_message_ok(&authorization, &id, prompt, Some(client)).await;
    }
    finish_codex_turn(&authorization, &id).await;
    harness_wait_side_starts(directory.path(), &id, 2).await;
    tokio::time::sleep(Duration::from_millis(850)).await;
    let queue = read_queue_ok(&authorization, &id).await;
    assert_eq!(
        queue["queuedMessages"][0]["submission"]["status"],
        "outcome-unknown"
    );
    assert!(!queue["queuedMessages"][1]["pausedReason"].is_null());
    let calls = harness_engine_requests(directory.path());
    assert_eq!(
        calls
            .iter()
            .filter(|frame| frame["method"] == "turn/start"
                && frame["params"]["clientUserMessageId"] == "uncertain-side-queued")
            .count(),
        1
    );
    assert!(!calls.iter().any(|frame| frame["method"] == "turn/start"
        && frame["params"]["clientUserMessageId"] == "follower"));
    let state = call_ok(
        &authorization,
        "sendState",
        json!({"threadId": id, "clientUserMessageId": "uncertain-side-queued"}),
    )
    .await;
    assert_eq!(
        state["deliveryState"], "accepted",
        "只读原生证据可以确认已接收的同一消息"
    );
    let queue = read_queue_ok(&authorization, &id).await;
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
    assert!(!queue["queuedMessages"][0]["pausedReason"].is_null());
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_concurrent_queue_and_fast_operations_keep_sessions_independent() {
    let (_directory, authorization, first_id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    let detail = read_thread_ok(&authorization, &first_id).await;
    let parent_id = detail["thread"]["parentThreadId"].as_str().unwrap();
    let second_id = create_side_thread_ok(&authorization, parent_id).await;
    send_message_ok(
        &authorization,
        &second_id,
        "wait second",
        Some("second-first"),
    )
    .await;
    let fast_authorization =
        controller.authorization(authorization.device.clone(), Some("setFast"));
    let (first, fast, second) = tokio::time::timeout(Duration::from_secs(15), async {
        tokio::join!(
            send_message_ok(
                &authorization,
                &first_id,
                "wait queued one",
                Some("concurrent-one")
            ),
            call_ok(
                &fast_authorization,
                "setFast",
                json!({"threadId": second_id, "model": "gpt-6.1-sol", "enabled": true}),
            ),
            send_message_ok(
                &authorization,
                &second_id,
                "wait queued two",
                Some("concurrent-two")
            ),
        )
    })
    .await
    .expect("不同侧边的入队与 Fast 操作不能交叉持锁等待");
    assert_eq!(first["deliveryState"], "queued");
    assert_eq!(fast["enabled"], true);
    assert_eq!(second["deliveryState"], "queued");
    for (id, client) in [
        (first_id.as_str(), "concurrent-one"),
        (second_id.as_str(), "concurrent-two"),
    ] {
        let queue = read_queue_ok(&authorization, id).await;
        assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
        assert_eq!(queue["queuedMessages"][0]["clientUserMessageId"], client);
    }
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_async_answer_steers_waiting_turn_without_consuming_queue() {
    let (directory, authorization, id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    send_message_ok(&authorization, &id, "wait queued", Some("queued")).await;
    let history = read_history_ok(&authorization, &id).await;
    let turn = &history["data"][0]["id"];
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":id,"events":[
            {"method":"item/completed","params":{"threadId":id,"turnId":turn,
                "item":{"id":"async-question","type":"agentMessage","text":"请选择",
                    "questions":[{"title":"采用哪一种？","options":["第一种","第二种"]}]}}}
        ]}))
        .await
        .unwrap();
    let request = wait_async_user_input_request(&authorization, &id).await;
    let mut response = json!({"answers":{}});
    response["answers"][request["params"]["questions"][0]["id"].as_str().unwrap()] =
        json!({"answers":["第一种"]});
    call_ok(
        &authorization,
        "answer",
        json!({"threadId":id,"method":request["method"],
            "requestId":request["id"],"response":response}),
    )
    .await;
    assert_eq!(
        count_engine_method(directory.path(), "turn/steer", Some(&id)),
        1,
        "询问答案需要立即补充到等待中的任务"
    );
    let queue = read_queue_ok(&authorization, &id).await;
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
    assert_eq!(queue["queuedMessages"][0]["clientUserMessageId"], "queued");
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_queue_failed_turn_and_revoked_device_do_not_dispatch() {
    for revoke in [false, true] {
        let (directory, authorization, id) = harness_active_side_fixture().await;
        let controller = &authorization.controller;
        send_message_ok(&authorization, &id, "wait queued", Some("queued")).await;
        let observer_auth = if revoke {
            controller.auth.lock_state().await.devices.clear();
            let observer = super::auth_and_transport::register_test_device(
                controller,
                "revoked-check-observer",
                "只读核对设备",
                "revoked-check-observer-token",
                120_000,
            )
            .await;
            assert_ne!(
                observer.id, authorization.device.id,
                "观察设备必须独立于已撤销的入队设备"
            );
            controller.authorization(observer, None)
        } else {
            authorization.clone()
        };
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"finish":true,
                "status":if revoke {"completed"} else {"failed"}}))
            .await
            .unwrap();
        wait_side_turn_inactive(&observer_auth, &id).await;
        if revoke {
            // 等待后台 queue-worker 实际尝试派发该已撤销设备入队的消息、触发鉴权拒绝并暂停队列；
            // 若期间错误发出了 turn/start 则立即报错，杜绝超窗假绿。
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    assert!(
                        !harness_engine_requests(directory.path())
                            .iter()
                            .any(|frame| {
                                frame["method"] == "turn/start"
                                    && frame["params"]["clientUserMessageId"] == "queued"
                            }),
                        "已撤销设备入队的消息绝不得发出 turn/start"
                    );
                    let queue = read_queue_ok(&observer_auth, &id).await;
                    if !queue["queuedMessages"][0]["pausedReason"].is_null() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .expect("后台 queue-worker 应在超时内拦截已撤销设备并暂停该侧边队列");
        } else {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let queue = read_queue_ok(&authorization, &id).await;
                    if !queue["queuedMessages"][0]["pausedReason"].is_null() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
            })
            .await
            .expect("失败轮次结束后侧边队列应立即进入暂停态");
            wait_for_complete_queue_drain_cycle(&authorization, directory.path(), &id).await;
        }
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "turn/start"
                    && frame["params"]["clientUserMessageId"] == "queued")
        );
        if !revoke {
            let queue = read_queue_ok(&authorization, &id).await;
            assert!(!queue["queuedMessages"][0]["pausedReason"].is_null());
        }
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_service_side_expiry_keeps_final_history_and_allows_read_ack_and_close() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = call_ok(
        &authorization,
        "create",
        json!({"projectId":"project-a","prompt":"parent","model":"gpt-6.1-sol"}),
    )
    .await;
    let parent = main["threadId"].as_str().unwrap();
    let id = create_side_thread_ok(&authorization, parent).await;
    send_message_ok(&authorization, &id, "wait side", Some("expiry-input")).await;
    let pending = send_message_ok(
        &authorization,
        &id,
        "wait expired queued",
        Some("expiry-queued"),
    )
    .await;
    assert_eq!(pending["deliveryState"], "queued");
    let history = read_history_ok(&authorization, &id).await;
    let turn = history["data"][0]["id"].as_str().unwrap();
    controller.engines.codex().seed_test_history(json!({"threadId":id,"events":[
        {"method":"item/completed","params":{"threadId":id,"turnId":turn,
            "item":{"id":"final-answer","type":"agentMessage","text":"过期前的最终回复"}}},
        {"method":"turn/completed","params":{"threadId":id,"turn":{"id":turn,"status":"completed","items":[]}}},
        {"method":"thread/unloaded","params":{"threadId":id}}
    ]})).await.unwrap();
    let mut detail = Value::Null;
    for _ in 0..100 {
        detail = read_thread_ok(&authorization, &id).await;
        if detail["thread"]["sideThreadExpired"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(detail["thread"]["sideThreadExpired"], true);
    assert_eq!(detail["thread"]["readOnly"], true);
    assert_eq!(detail["thread"]["priority"]["active"], false);
    assert_eq!(
        detail["thread"]["queuedMessages"],
        json!([]),
        "侧边过期时释放待发队列"
    );
    let retained = read_history_ok(&authorization, &id).await;
    assert!(retained.to_string().contains("过期前的最终回复"));
    assert!(retained.to_string().contains("wait side"));
    assert_eq!(detail["thread"]["hasUnreadTurn"], true);
    let list = related_threads_ok(&authorization, parent).await;
    assert_eq!(list["sideThreads"][0]["id"], id);
    assert_eq!(list["sideThreads"][0]["hasUnreadTurn"], true);
    let _ = call_err(
        &authorization,
        "send",
        json!({"threadId":id,"prompt":"不能重启","clientUserMessageId":"expired-send"}),
    )
    .await;
    call_ok(&authorization, "markRead", json!({"threadId": id})).await;
    let list = related_threads_ok(&authorization, parent).await;
    assert_eq!(list["sideThreads"][0]["hasUnreadTurn"], false);
    let sidebar = call_ok(&authorization, "sidebar", json!({})).await;
    assert_eq!(sidebar["unreadSideThreads"], json!([]));
    // 引擎已退出时仍须读回同一份最终正文，已读与主动关闭都不能等待或重启引擎。
    controller.engines.codex().release().await;
    assert_eq!(read_history_ok(&authorization, &id).await, retained);
    let offline_detail = read_thread_ok(&authorization, &id).await;
    assert_eq!(offline_detail["thread"]["sideThreadExpired"], true);
    call_ok(&authorization, "markRead", json!({"threadId": id})).await;
    let closed = close_side_ok(&authorization, &id, parent).await;
    assert_eq!(closed["closed"], true);
    let _ = call_err(&authorization, "history", json!({"threadId": id})).await;
    let calls = harness_engine_requests(directory.path());
    assert_eq!(
        count_engine_method(directory.path(), "turn/start", Some(&id)),
        1
    );
    assert!(!calls.iter().any(|call| call["params"]["threadId"] == id
        && matches!(
            call["method"].as_str(),
            Some("thread/resume" | "thread/unsubscribe")
        )));
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_unknown_send_is_not_replayed_and_approval_is_bound() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let (_parent, id) = create_main_and_side_threads(&authorization, "wait parent").await;
    let payload =
        json!({"threadId":id,"prompt":"uncertain side","clientUserMessageId":"unknown-side"});
    let _ = call_err(&authorization, "send", payload.clone()).await;
    let retry = call_ok(&authorization, "send", payload).await;
    assert_eq!(retry["outcomeUnknown"], true);
    tokio::time::sleep(Duration::from_millis(100)).await;
    // 未知送达结果尚未核对前，新发送必须被 409 拒绝；经 sendState 确认后再继续发送。
    let blocked = call_err(
        &authorization,
        "send",
        json!({"threadId":id,"prompt":"approval side","clientUserMessageId":"approval-side"}),
    )
    .await;
    let blocked_api = blocked.downcast_ref::<ApiError>().unwrap();
    assert_eq!(blocked_api.status_code(), 409);
    assert_eq!(blocked_api.message, "请先核对尚未确认的消息");
    let state = call_ok(
        &authorization,
        "sendState",
        json!({"threadId": id, "clientUserMessageId": "unknown-side"}),
    )
    .await;
    assert_eq!(state["deliveryState"], "accepted");
    assert_eq!(state["confirmed"], true);
    send_message_ok(&authorization, &id, "approval side", Some("approval-side")).await;
    let detail = read_thread_ok(&authorization, &id).await;
    let request = &detail["thread"]["requests"][0];
    assert!(request["id"].is_number());
    call_ok(
        &authorization,
        "approve",
        json!({"threadId":id,"method":request["method"],"requestId":request["id"],"decision":"accept"}),
    )
    .await;
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|call| call["method"] == "turn/start"
                && call["params"]["clientUserMessageId"] == "unknown-side")
            .count(),
        1
    );
    controller.engines.codex().release().await;
}

include!("acceptance/service_side_queue.rs");
