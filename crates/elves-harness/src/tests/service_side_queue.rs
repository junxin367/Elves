//! 服务侧边会话队列、压缩联动、异步回答/审批、过期与真实 app-server 生命周期验收测试。

use super::helpers::*;
use crate::*;

#[tokio::test]
async fn harness_service_side_queue_waits_for_completion_and_dispatches_fifo_without_model_options()
{
    let (directory, authorization, id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    let cursor = controller
        .call_authorized("events", json!({}), &authorization)
        .await
        .unwrap();
    for index in 0..2 {
        let payload = json!({"threadId":id,"prompt":format!("wait queued {index}"),
            "clientUserMessageId":format!("queued-{index}"),"model":"gpt-6.1-sol","reasoningEffort":"high"});
        let queued = controller
            .call_authorized("send", payload.clone(), &authorization)
            .await
            .unwrap();
        assert_eq!(queued["deliveryState"], "queued");
        assert_eq!(
            queued["queuedMessages"].as_array().unwrap().len(),
            index + 1
        );
        assert!(queued["queuedMessages"][index]["submissionOptions"]["model"].is_null());
        assert!(queued["queuedMessages"][index]["submissionOptions"]["reasoningEffort"].is_null());
        assert_eq!(
            controller
                .call_authorized("send", payload, &authorization)
                .await
                .unwrap(),
            queued
        );
    }
    let events = controller
        .call_authorized(
            "events",
            json!({"epoch":cursor["epoch"],"cursor":cursor["cursor"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert!(events["events"].as_array().unwrap().iter().any(|frame| {
        frame["method"] == "thread/queue/changed"
            && frame["params"]["threadId"] == id
            && frame["params"]["queuedMessages"]
                .as_array()
                .is_some_and(|queue| queue.len() == 2)
    }));
    let starts = || {
        harness_engine_requests(directory.path())
            .into_iter()
            .filter(|frame| frame["method"] == "turn/start" && frame["params"]["threadId"] == id)
            .collect::<Vec<_>>()
    };
    assert_eq!(starts().len(), 1);
    for expected in 2..=3 {
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"finish":true}))
            .await
            .unwrap();
        harness_wait_side_starts(directory.path(), &id, expected).await;
        let frames = starts();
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
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "turn/steer" && frame["params"]["threadId"] == id)
    );
    assert!(
        !crate::storage::test_read(directory.path(), crate::storage::Domain::Codex)
            .map(|bytes| String::from_utf8(bytes).unwrap())
            .unwrap()
            .contains(&id)
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_queue_supports_edit_reorder_remove_and_manual_retry() {
    let (directory, authorization, id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    let mut messages = Vec::new();
    for index in 0..3 {
        let queued = controller.call_authorized("send", json!({"threadId":id,
            "prompt":format!("wait queued {index}"),"clientUserMessageId":format!("queued-{index}")}),
            &authorization).await.unwrap();
        messages.push(queued["queuedMessages"][index].clone());
    }
    let ids: Vec<_> = messages
        .iter()
        .map(|message| message["id"].clone())
        .collect();
    controller
        .call_authorized(
            "reorderQueued",
            json!({"threadId":id,
        "messageIds":[ids[2],ids[1],ids[0]],"expectedMessageIds":ids}),
            &authorization,
        )
        .await
        .unwrap();
    let message = &messages[2];
    let editing = controller
        .call_authorized(
            "beginQueuedEdit",
            json!({"threadId":id,
        "editId":"side-edit","messageId":message["id"],"originalText":message["text"],
        "clientUserMessageId":message["clientUserMessageId"],"createdAt":message["createdAt"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(editing["editState"], "editing");
    let draft = controller
        .call_authorized(
            "queueEdit",
            json!({"threadId":id,"editId":"side-edit"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(draft["draftText"], "wait queued 2");
    let edited = controller
        .call_authorized(
            "editQueued",
            json!({"threadId":id,"editId":"side-edit","prompt":"wait edited","images":[]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(edited["editState"], "committed");
    assert_eq!(edited["queuedMessages"][0]["text"], "wait edited");
    controller
        .call_authorized(
            "removeQueued",
            json!({"threadId":id,"messageId":messages[1]["id"]}),
            &authorization,
        )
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
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 2);
    assert_eq!(queue["queuedMessages"][0]["pausedReason"], "消息已暂停");
    assert_eq!(queue["queuedMessages"][1]["pausedReason"], "消息已暂停");
    let starts = harness_engine_requests(directory.path())
        .into_iter()
        .filter(|frame| frame["method"] == "turn/start" && frame["params"]["threadId"] == id)
        .count();
    assert_eq!(starts, 1, "停止之后不能自动发送剩余队列");
    let retried = controller
        .call_authorized(
            "steerQueued",
            json!({"threadId":id,"messageId":messages[2]["id"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert!(
        retried["turnId"].is_string(),
        "手动重试回执保留实际接收轮次"
    );
    harness_wait_side_starts(directory.path(), &id, 2).await;
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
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
        let history = controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        let turn = history["data"][0]["id"].as_str().unwrap();
        if !active {
            controller
                .engines
                .codex()
                .seed_test_history(json!({"threadId":id,"finish":true}))
                .await
                .unwrap();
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
                let view = controller
                    .call_authorized("thread", json!({"threadId":id}), &authorization)
                    .await
                    .unwrap();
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
            let queued = controller
                .call_authorized("send", payload.clone(), &authorization)
                .await
                .unwrap();
            assert_eq!(queued["deliveryState"], "queued");
            assert_eq!(
                queued["queuedMessages"].as_array().unwrap().len(),
                index + 1
            );
            assert_eq!(
                controller
                    .call_authorized("send", payload, &authorization)
                    .await
                    .unwrap(),
                queued,
                "压缩期间重复提交不能生成第二份队列消息"
            );
            messages.push(queued["queuedMessages"][index].clone());
        }
        let ids: Vec<_> = messages
            .iter()
            .map(|message| message["id"].clone())
            .collect();
        controller
            .call_authorized(
                "reorderQueued",
                json!({"threadId":id,
            "messageIds":[ids[2],ids[1],ids[0]],"expectedMessageIds":ids}),
                &authorization,
            )
            .await
            .unwrap();
        let message = &messages[2];
        let editing = controller
            .call_authorized(
                "beginQueuedEdit",
                json!({"threadId":id,
            "editId":"compact-edit","messageId":message["id"],"originalText":message["text"],
            "clientUserMessageId":message["clientUserMessageId"],"createdAt":message["createdAt"]}),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(editing["editState"], "editing");
        let edited = controller
            .call_authorized(
                "editQueued",
                json!({"threadId":id,
            "editId":"compact-edit","prompt":"wait edited during compaction"}),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(
            edited["queuedMessages"][0]["text"],
            "wait edited during compaction"
        );
        let removed = controller
            .call_authorized(
                "removeQueued",
                json!({"threadId":id,
            "messageId":messages[1]["id"]}),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(removed["queuedMessages"].as_array().unwrap().len(), 2);
        let failure = controller
            .call_authorized(
                "steerQueued",
                json!({"threadId":id,
            "messageId":messages[0]["id"]}),
                &authorization,
            )
            .await
            .unwrap_err();
        assert!(failure.to_string().contains("压缩期间不能引导"));
        tokio::time::sleep(Duration::from_millis(350)).await;
        let starts = || {
            harness_engine_requests(directory.path())
                .into_iter()
                .filter(|frame| {
                    frame["method"] == "turn/start" && frame["params"]["threadId"] == id
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(starts().len(), 1, "压缩期间不能派发排队消息");
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"events":[{
            "method":"item/completed","params":{"threadId":id,"turnId":turn,
                "item":{"id":"compact-side","type":"contextCompaction","status":"completed"}}}]}))
            .await
            .unwrap();
        if active {
            controller
                .engines
                .codex()
                .seed_test_history(json!({"threadId":id,"finish":true}))
                .await
                .unwrap();
        }
        harness_wait_side_starts(directory.path(), &id, 2).await;
        assert_eq!(
            starts()[1]["params"]["clientUserMessageId"],
            "compact-queued-2"
        );
        assert_eq!(
            starts()[1]["params"]["input"][0]["text"],
            "wait edited during compaction"
        );
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"finish":true}))
            .await
            .unwrap();
        harness_wait_side_starts(directory.path(), &id, 3).await;
        assert_eq!(
            starts()[2]["params"]["clientUserMessageId"],
            "compact-queued-0"
        );
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "turn/steer" && frame["params"]["threadId"] == id)
        );
        assert!(
            !crate::storage::test_read(directory.path(), crate::storage::Domain::Codex)
                .map(|bytes| String::from_utf8(bytes).unwrap())
                .unwrap()
                .contains(&id),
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
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,
            "prompt":prompt,"clientUserMessageId":client}),
                &authorization,
            )
            .await
            .unwrap();
    }
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":id,"finish":true}))
        .await
        .unwrap();
    harness_wait_side_starts(directory.path(), &id, 2).await;
    tokio::time::sleep(Duration::from_millis(850)).await;
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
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
    let state = controller
        .call_authorized(
            "sendState",
            json!({"threadId":id,
        "clientUserMessageId":"uncertain-side-queued"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(
        state["deliveryState"], "accepted",
        "只读原生证据可以确认已接收的同一消息"
    );
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
    assert!(!queue["queuedMessages"][0]["pausedReason"].is_null());
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_concurrent_queue_and_fast_operations_keep_sessions_independent() {
    let (_directory, authorization, first_id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    let detail = controller
        .call_authorized("thread", json!({"threadId":first_id}), &authorization)
        .await
        .unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":detail["thread"]["parentThreadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    let second_id = created["threadId"].as_str().unwrap();
    controller
        .call_authorized(
            "send",
            json!({"threadId":second_id,"prompt":"wait second",
        "clientUserMessageId":"second-first"}),
            &authorization,
        )
        .await
        .unwrap();
    let fast_authorization =
        controller.authorization(authorization.device.clone(), Some("setFast"));
    let (first, fast, second) = tokio::time::timeout(Duration::from_secs(15), async {
        tokio::join!(
            controller.call_authorized(
                "send",
                json!({"threadId":first_id,
                "prompt":"wait queued one","clientUserMessageId":"concurrent-one"}),
                &authorization
            ),
            controller.call_authorized(
                "setFast",
                json!({"threadId":second_id,
                "model":"gpt-6.1-sol","enabled":true}),
                &fast_authorization
            ),
            controller.call_authorized(
                "send",
                json!({"threadId":second_id,
                "prompt":"wait queued two","clientUserMessageId":"concurrent-two"}),
                &authorization
            ),
        )
    })
    .await
    .expect("不同侧边的入队与 Fast 操作不能交叉持锁等待");
    assert_eq!(first.unwrap()["deliveryState"], "queued");
    assert_eq!(fast.unwrap()["enabled"], true);
    assert_eq!(second.unwrap()["deliveryState"], "queued");
    for (id, client) in [
        (first_id.as_str(), "concurrent-one"),
        (second_id, "concurrent-two"),
    ] {
        let queue = controller
            .call_authorized("queue", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
        assert_eq!(queue["queuedMessages"][0]["clientUserMessageId"], client);
    }
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_async_answer_steers_waiting_turn_without_consuming_queue() {
    let (directory, authorization, id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait queued",
        "clientUserMessageId":"queued"}),
            &authorization,
        )
        .await
        .unwrap();
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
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
    let request = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let detail = controller
                .call_authorized("thread", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            if let Some(request) = detail["thread"]["requests"]
                .as_array()
                .unwrap()
                .iter()
                .find(|request| request["method"] == "remote/requestUserInputAsync")
            {
                break request.clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let mut response = json!({"answers":{}});
    response["answers"][request["params"]["questions"][0]["id"].as_str().unwrap()] =
        json!({"answers":["第一种"]});
    controller
        .call_authorized(
            "answer",
            json!({"threadId":id,"method":request["method"],
        "requestId":request["id"],"response":response}),
            &authorization,
        )
        .await
        .unwrap();
    let calls = harness_engine_requests(directory.path());
    assert_eq!(
        calls
            .iter()
            .filter(|frame| frame["method"] == "turn/steer" && frame["params"]["threadId"] == id)
            .count(),
        1,
        "询问答案需要立即补充到等待中的任务"
    );
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
    assert_eq!(queue["queuedMessages"][0]["clientUserMessageId"], "queued");
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_service_side_queue_failed_turn_and_revoked_device_do_not_dispatch() {
    for revoke in [false, true] {
        let (directory, authorization, id) = harness_active_side_fixture().await;
        let controller = &authorization.controller;
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":"wait queued",
            "clientUserMessageId":"queued"}),
                &authorization,
            )
            .await
            .unwrap();
        if revoke {
            controller.auth.lock_state().await.devices.clear();
        }
        controller
            .engines
            .codex()
            .seed_test_history(json!({"threadId":id,"finish":true,
            "status":if revoke {"completed"} else {"failed"}}))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(1600)).await;
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "turn/start"
                    && frame["params"]["clientUserMessageId"] == "queued")
        );
        if !revoke {
            let queue = controller
                .call_authorized("queue", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            assert!(!queue["queuedMessages"][0]["pausedReason"].is_null());
        }
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_service_side_expiry_keeps_final_history_and_allows_read_ack_and_close() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"parent","model":"gpt-6.1-sol"}),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait side",
            "clientUserMessageId":"expiry-input"}),
            &authorization,
        )
        .await
        .unwrap();
    let pending = controller
        .call_authorized(
            "send",
            json!({"threadId":id,
        "prompt":"wait expired queued","clientUserMessageId":"expiry-queued"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(pending["deliveryState"], "queued");
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let turn = history["data"][0]["id"].as_str().unwrap();
    controller.engines.codex().seed_test_history(json!({"threadId":id,"events":[
        {"method":"item/completed","params":{"threadId":id,"turnId":turn,
            "item":{"id":"final-answer","type":"agentMessage","text":"过期前的最终回复"}}},
        {"method":"turn/completed","params":{"threadId":id,"turn":{"id":turn,"status":"completed","items":[]}}},
        {"method":"thread/unloaded","params":{"threadId":id}}
    ]})).await.unwrap();
    let mut detail = Value::Null;
    for _ in 0..100 {
        detail = controller
            .call_authorized("thread", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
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
    let retained = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert!(retained.to_string().contains("过期前的最终回复"));
    assert!(retained.to_string().contains("wait side"));
    assert_eq!(detail["thread"]["hasUnreadTurn"], true);
    let list = controller
        .call_authorized("relatedThreads", json!({"threadId":parent}), &authorization)
        .await
        .unwrap();
    assert_eq!(list["sideThreads"][0]["id"], id);
    assert_eq!(list["sideThreads"][0]["hasUnreadTurn"], true);
    assert!(
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":"不能重启",
        "clientUserMessageId":"expired-send"}),
                &authorization
            )
            .await
            .is_err()
    );
    controller
        .call_authorized("markRead", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let list = controller
        .call_authorized("relatedThreads", json!({"threadId":parent}), &authorization)
        .await
        .unwrap();
    assert_eq!(list["sideThreads"][0]["hasUnreadTurn"], false);
    let sidebar = controller
        .call_authorized("sidebar", json!({}), &authorization)
        .await
        .unwrap();
    assert_eq!(sidebar["unreadSideThreads"], json!([]));
    // 引擎已退出时仍须读回同一份最终正文，已读与主动关闭都不能等待或重启引擎。
    controller.engines.codex().release().await;
    let offline_history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(offline_history, retained);
    let offline_detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(offline_detail["thread"]["sideThreadExpired"], true);
    controller
        .call_authorized("markRead", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let closed = controller
        .call_authorized(
            "closeSideThread",
            json!({"threadId":id,"parentThreadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(closed["closed"], true);
    assert!(
        controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .is_err()
    );
    let calls = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    let calls: Vec<Value> = calls
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/start" && call["params"]["threadId"] == id)
            .count(),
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
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait parent"}),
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
    let payload =
        json!({"threadId":id,"prompt":"uncertain side","clientUserMessageId":"unknown-side"});
    assert!(
        controller
            .call_authorized("send", payload.clone(), &authorization)
            .await
            .is_err()
    );
    let retry = controller
        .call_authorized("send", payload, &authorization)
        .await
        .unwrap();
    assert_eq!(retry["outcomeUnknown"], true);
    tokio::time::sleep(Duration::from_millis(100)).await;
    // 未知送达结果尚未核对前，新发送必须被 409 拒绝；经 sendState 确认后再继续发送。
    let blocked = controller
        .call_authorized(
            "send",
            json!({
                "threadId":id,"prompt":"approval side","clientUserMessageId":"approval-side"
            }),
            &authorization,
        )
        .await
        .unwrap_err();
    let blocked_api = blocked.downcast_ref::<ApiError>().unwrap();
    assert_eq!(blocked_api.status_code(), 409);
    assert_eq!(blocked_api.message, "请先核对尚未确认的消息");
    let state = controller
        .call_authorized(
            "sendState",
            json!({"threadId":id,"clientUserMessageId":"unknown-side"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(state["deliveryState"], "accepted");
    assert_eq!(state["confirmed"], true);
    controller
        .call_authorized(
            "send",
            json!({
                "threadId":id,"prompt":"approval side","clientUserMessageId":"approval-side"
            }),
            &authorization,
        )
        .await
        .unwrap();
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let request = &detail["thread"]["requests"][0];
    assert!(request["id"].is_number());
    controller.call_authorized("approve",json!({
        "threadId":id,"method":request["method"],"requestId":request["id"],"decision":"accept"
    }),&authorization).await.unwrap();
    let log = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    assert_eq!(
        log.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|call| call["method"] == "turn/start"
                && call["params"]["clientUserMessageId"] == "unknown-side")
            .count(),
        1
    );
    controller.engines.codex().release().await;
}

#[test]
#[ignore = "显式提供隔离原生引擎后验收服务侧边会话"]
fn harness_service_side_real_app_server_lifecycle() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        runtime.block_on(check_service_side_real_app_server_lifecycle())
    }));
    // 断言、原生进程及模拟上游关闭均在验收主体完成；管道的阻塞读取不能让测试运行时无限等待。
    runtime.shutdown_timeout(Duration::from_secs(3));
    if let Err(failure) = result {
        std::panic::resume_unwind(failure);
    }
}

async fn check_service_side_real_app_server_lifecycle() {
    let executable = std::env::var_os("ELVES_SERVICE_CHECK_EXE").unwrap();
    // 原生验收直接安装指定引擎，不先创建随后被覆盖且未消费输出的模拟子进程。
    let (directory, authorization) = harness_authorization_fixture(None).await;
    let controller = &authorization.controller;
    controller.engines.codex().release().await;
    eprintln!("原生侧边验收：准备隔离配置");
    let home = directory.path().join("side-codex-home");
    std::fs::create_dir_all(&home).unwrap();
    struct SettingsGuard(Option<PathBuf>);
    impl Drop for SettingsGuard {
        fn drop(&mut self) {
            crate::paths::set_settings_path_for_tests(self.0.take());
        }
    }
    let settings_path = directory.path().join("settings.json");
    let settings = crate::settings::BackendSettings {
        codex_home_path: home.to_string_lossy().into_owned(),
        ..Default::default()
    };
    std::fs::write(&settings_path, serde_json::to_vec(&settings).unwrap()).unwrap();
    let _settings = SettingsGuard(crate::paths::set_settings_path_for_tests(Some(
        settings_path,
    )));
    let requests = Arc::new(tokio::sync::Mutex::new(Vec::<Value>::new()));
    let delay = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let router = Router::new().route("/v1/responses", post(
        |State((requests, delay)):State<(Arc<tokio::sync::Mutex<Vec<Value>>>,Arc<std::sync::atomic::AtomicU64>)>,
         Json(request):Json<Value>| async move {
            let mut rows=requests.lock().await; rows.push(request);
            let id=format!("side-native-{}",rows.len()); drop(rows);
            tokio::time::sleep(Duration::from_millis(delay.load(Ordering::SeqCst))).await;
            let item=json!({"id":id,"type":"message","role":"assistant","phase":"final_answer",
                "content":[{"type":"output_text","text":"SIDE_NATIVE_REPLY","annotations":[]}]});
            let frames=[
                json!({"type":"response.created","response":{"id":id,"status":"in_progress","output":[]}}),
                json!({"type":"response.output_item.added","output_index":0,"item":item}),
                json!({"type":"response.output_text.delta","output_index":0,"item_id":id,"content_index":0,"delta":"SIDE_NATIVE_REPLY"}),
                json!({"type":"response.output_item.done","output_index":0,"item":item}),
                json!({"type":"response.completed","response":{"id":id,"status":"completed","output":[item],
                    "usage":{"input_tokens":10,"output_tokens":10,"total_tokens":20}}}),
            ];
            ([("content-type","text/event-stream")],frames.iter().map(|frame|
                format!("event: {}\ndata: {frame}\n\n",frame["type"].as_str().unwrap())).collect::<String>())
        }
    )).with_state((requests.clone(),delay.clone()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    std::fs::write(home.join("config.toml"),format!(
        "model=\"gpt-6-astra\"\nmodel_provider=\"side-test\"\napproval_policy=\"never\"\nsandbox_mode=\"read-only\"\n[model_providers.side-test]\nname=\"Isolated side test\"\nbase_url=\"http://127.0.0.1:{port}/v1\"\nwire_api=\"responses\"\nrequires_openai_auth=false\nsupports_websockets=false\n"
    )).unwrap();
    eprintln!("原生侧边验收：启动独立 app-server");
    let mut command = crate::process::hidden_tokio_command(executable);
    command
        .args(["app-server"])
        .env("CODEX_HOME", &home)
        .current_dir(directory.path())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    controller
        .engines
        .codex()
        .install_test_process(
            crate::codex_service::RunningService::for_test(command.spawn().unwrap()).unwrap(),
        )
        .await;
    controller.engines.codex().prepare().await.unwrap();
    eprintln!("原生侧边验收：开始主会话和侧边轮次");
    async fn completed(auth: &HarnessAuthorization, id: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                if let Ok(history) = auth
                    .controller
                    .call_authorized("history", json!({"threadId":id}), auth)
                    .await
                {
                    if history["data"][0]["status"] == "completed" {
                        return history;
                    }
                    assert_ne!(history["data"][0]["status"], "failed", "{history}");
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("隔离会话未完成")
    }
    let main = controller
        .call_authorized(
            "create",
            json!({"prompt":"PARENT_NATIVE_CONTEXT","model":"gpt-6-astra"}),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    completed(&authorization, parent).await;
    controller
        .engines
        .codex()
        .start_test_turn(
            json!({"threadId":parent,"input":[{"type":"text","text":"PARENT_PLAN_MODE"}],
                "collaborationMode":{"mode":"plan","settings":{"model":"gpt-6-astra",
                    "reasoning_effort":"low","developer_instructions":null}}}),
            &authorization,
        )
        .await
        .unwrap();
    completed(&authorization, parent).await;
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    controller.call_authorized("send",json!({"threadId":id,"prompt":"SIDE_NATIVE_INPUT","clientUserMessageId":"native-side-send"}),&authorization).await.unwrap();
    let history = completed(&authorization, id).await;
    assert!(history.to_string().contains("SIDE_NATIVE_INPUT"));
    assert!(history.to_string().contains("SIDE_NATIVE_REPLY"));
    assert!(!history.to_string().contains("PARENT_NATIVE_CONTEXT"));
    let side_usage = controller
        .call_authorized("sessionMetrics", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(side_usage["metrics"]["source"], "codex-side");
    assert_eq!(side_usage["metrics"]["steps"], 1);
    assert_eq!(side_usage["metrics"]["turnTokens"], 20);
    assert_eq!(side_usage["metrics"]["totalTokens"], 20);
    assert!(requests.lock().await.iter().any(|request| {
        let input = request["input"].to_string();
        input.contains("SIDE_NATIVE_INPUT") && input.contains("PARENT_NATIVE_CONTEXT")
    }));
    fn effective_tools(request: &Value) -> String {
        if request["tools"].is_array() {
            return request["tools"].to_string();
        }
        request["input"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .find(|item| {
                item["type"] == "additional_tools"
                    && item["tools"]
                        .as_array()
                        .is_some_and(|tools| tools.iter().any(|tool| tool["name"] == "functions"))
            })
            .unwrap()["tools"]
            .to_string()
    }
    fn latest_mode(request: &Value) -> String {
        request["input"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .filter(|item| item["role"] == "developer")
            .find_map(|item| {
                item["content"].as_array()?.iter().find_map(|content| {
                    content["text"]
                        .as_str()
                        .filter(|text| text.starts_with("<collaboration_mode>"))
                        .map(str::to_owned)
                })
            })
            .unwrap()
    }
    {
        let captured = requests.lock().await;
        let side_request = captured
            .iter()
            .find(|request| request["input"].to_string().contains("SIDE_NATIVE_INPUT"))
            .unwrap();
        assert!(latest_mode(side_request).contains("# Plan Mode"));
        let tools = effective_tools(side_request);
        for name in ["get_goal", "create_goal", "update_goal"] {
            assert!(!tools.contains(name), "临时侧边仍注册了 {name}");
            assert!(
                effective_tools(&captured[0]).contains(name),
                "父会话原生目标工具被侧边配置影响"
            );
        }
    }
    eprintln!("原生侧边验收：Plan 继承及目标工具隔离通过");
    controller
        .call_authorized("compact", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    delay.store(5000, Ordering::SeqCst);
    controller.call_authorized("send",json!({"threadId":id,"prompt":"CLOSE_RUNNING_SIDE","clientUserMessageId":"native-side-stop"}),&authorization).await.unwrap();
    let closed = controller
        .call_authorized(
            "closeSideThread",
            json!({"threadId":id,"parentThreadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(closed["closed"], true);
    assert_eq!(
        controller
            .call_authorized("thread", json!({"threadId":id}), &authorization)
            .await
            .unwrap_err()
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        410
    );
    assert!(
        controller
            .call_authorized("thread", json!({"threadId":parent}), &authorization)
            .await
            .is_ok()
    );
    delay.store(0, Ordering::SeqCst);
    crate::storage::test_write(
        directory.path(),
        crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#,
    )
    .unwrap();
    if controller
        .engines
        .codex()
        .require_persistent_sides()
        .await
        .is_err()
    {
        let failure = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId":parent}),
                &authorization,
            )
            .await
            .unwrap_err();
        assert!(failure.to_string().contains("升级"), "{failure}");
        controller
            .engines
            .codex()
            .enabled
            .store(false, Ordering::Release);
        controller.engines.codex().release().await;
        server.abort();
        let _ = server.await;
        eprintln!("原生侧边验收：旧引擎临时侧边通过，持久侧边在创建前提示升级");
        return;
    }
    let persistent = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let persistent_id = persistent["threadId"].as_str().unwrap();
    assert_eq!(persistent["thread"]["ephemeral"], false);
    controller
        .call_authorized(
            "send",
            json!({"threadId":persistent_id,"prompt":"PERSISTENT_NATIVE_INPUT",
        "clientUserMessageId":"persistent-native-first"}),
            &authorization,
        )
        .await
        .unwrap();
    let persistent_history = completed(&authorization, persistent_id).await;
    assert!(
        persistent_history
            .to_string()
            .contains("PERSISTENT_NATIVE_INPUT")
    );
    assert!(
        !persistent_history
            .to_string()
            .contains("PARENT_NATIVE_CONTEXT")
    );
    let unsent = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let unsent_id = unsent["threadId"].as_str().unwrap();
    let closed = controller
        .call_authorized(
            "closeSideThread",
            json!({"threadId":persistent_id,"parentThreadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(closed["historyRetained"], true);
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
    eprintln!("原生侧边验收：重启独立服务，恢复已发送和未发送的持久侧边");
    let recovered = HarnessController::new(directory.path().to_owned()).unwrap();
    recovered.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..Default::default()
    });
    recovered.tunnel.set_running(true);
    recovered
        .auth
        .lock_state()
        .await
        .devices
        .push(authorization.device.clone());
    let recovered_auth =
        recovered.authorization(authorization.device.clone(), Some("persistent-restart"));
    recovered
        .engines
        .codex()
        .install_test_process(
            crate::codex_service::RunningService::for_test(command.spawn().unwrap()).unwrap(),
        )
        .await;
    let related = recovered
        .call_authorized(
            "relatedThreads",
            json!({"threadId":parent}),
            &recovered_auth,
        )
        .await
        .unwrap();
    assert!(
        related["sideThreads"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == persistent_id)
    );
    assert!(
        related["sideThreads"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == unsent_id)
    );
    let history = recovered
        .call_authorized(
            "history",
            json!({"threadId":persistent_id}),
            &recovered_auth,
        )
        .await
        .unwrap();
    assert!(history.to_string().contains("PERSISTENT_NATIVE_INPUT"));
    assert!(!history.to_string().contains("PARENT_NATIVE_CONTEXT"));
    assert_eq!(
        recovered
            .call_authorized("history", json!({"threadId":unsent_id}), &recovered_auth)
            .await
            .unwrap()["data"],
        json!([])
    );
    recovered
        .call_authorized(
            "send",
            json!({"threadId":unsent_id,"prompt":"UNSENT_AFTER_RESTART",
        "clientUserMessageId":"unsent-after-restart"}),
            &recovered_auth,
        )
        .await
        .unwrap();
    completed(&recovered_auth, unsent_id).await;
    {
        let captured = requests.lock().await;
        for marker in ["PERSISTENT_NATIVE_INPUT", "UNSENT_AFTER_RESTART"] {
            let request = captured
                .iter()
                .find(|request| request["input"].to_string().contains(marker))
                .unwrap();
            let input = request["input"].to_string();
            assert!(
                input.contains("PARENT_NATIVE_CONTEXT"),
                "持久侧边丢失父参考上下文"
            );
            assert!(
                input.contains("Side conversation boundary."),
                "重启后丢失侧边任务边界"
            );
            assert!(latest_mode(request).contains("# Plan Mode"));
            for name in ["get_goal", "create_goal", "update_goal"] {
                assert!(
                    effective_tools(request).contains(name),
                    "持久侧边未注册 {name}"
                );
            }
        }
    }
    let metrics = recovered
        .call_authorized(
            "sessionMetrics",
            json!({"threadId":persistent_id}),
            &recovered_auth,
        )
        .await
        .unwrap();
    assert_eq!(metrics["metrics"]["source"], "codex-side");
    assert_eq!(
        metrics["metrics"]["totalTokens"], 20,
        "持久侧边统计不能累加父会话用量"
    );
    // 重启后只读不会加载线程；先明确执行一轮，确保下面验收的确是“加载后闲置退订”，而非原本就 notLoaded。
    recovered
        .call_authorized(
            "send",
            json!({"threadId":persistent_id,"prompt":"PERSISTENT_BEFORE_IDLE",
        "clientUserMessageId":"persistent-before-idle"}),
            &recovered_auth,
        )
        .await
        .unwrap();
    completed(&recovered_auth, persistent_id).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    let before_idle = recovered
        .call_authorized("thread", json!({"threadId":persistent_id}), &recovered_auth)
        .await
        .unwrap();
    assert_eq!(before_idle["thread"]["status"]["type"], "idle");
    recovered
        .engines
        .codex()
        .age_side_for_test(persistent_id, 10801)
        .await;
    recovered
        .engines
        .codex()
        .release_idle_sides_for_test()
        .await;
    let unloaded = recovered
        .call_authorized("thread", json!({"threadId":persistent_id}), &recovered_auth)
        .await
        .unwrap();
    assert_eq!(unloaded["thread"]["status"]["type"], "notLoaded");
    assert_ne!(unloaded["thread"]["sideThreadExpired"], true);
    recovered
        .call_authorized(
            "send",
            json!({"threadId":persistent_id,"prompt":"PERSISTENT_AFTER_IDLE",
        "clientUserMessageId":"persistent-after-idle"}),
            &recovered_auth,
        )
        .await
        .unwrap();
    let resumed = completed(&recovered_auth, persistent_id).await;
    assert!(resumed.to_string().contains("PERSISTENT_AFTER_IDLE"));
    assert!(resumed.to_string().contains("PERSISTENT_NATIVE_INPUT"));
    recovered
        .call_authorized("deleteThread", json!({"threadId":parent}), &recovered_auth)
        .await
        .unwrap();
    recovered
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    recovered.engines.codex().release().await;
    server.abort();
    let _ = server.await;
    eprintln!("原生侧边验收：临时及持久侧边、重启恢复和删除均已通过");
}
