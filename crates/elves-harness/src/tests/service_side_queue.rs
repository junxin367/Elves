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
    tokio::time::sleep(Duration::from_millis(850)).await;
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
    let (listener, address) = bind_loopback_tokio_listener().await;
    let port = address.port();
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
    install_codex_process(controller, &mut command).await;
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
    let main = call_ok(
        &authorization,
        "create",
        json!({"prompt":"PARENT_NATIVE_CONTEXT","model":"gpt-6-astra"}),
    )
    .await;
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
    let id = create_side_thread_ok(&authorization, parent).await;
    send_message_ok(
        &authorization,
        &id,
        "SIDE_NATIVE_INPUT",
        Some("native-side-send"),
    )
    .await;
    let history = completed(&authorization, &id).await;
    assert!(history.to_string().contains("SIDE_NATIVE_INPUT"));
    assert!(history.to_string().contains("SIDE_NATIVE_REPLY"));
    assert!(!history.to_string().contains("PARENT_NATIVE_CONTEXT"));
    let side_usage = call_ok(&authorization, "sessionMetrics", json!({"threadId": id})).await;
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
    call_ok(&authorization, "compact", json!({"threadId": id})).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    read_history_ok(&authorization, &id).await;
    delay.store(5000, Ordering::SeqCst);
    send_message_ok(
        &authorization,
        &id,
        "CLOSE_RUNNING_SIDE",
        Some("native-side-stop"),
    )
    .await;
    let closed = close_side_ok(&authorization, &id, parent).await;
    assert_eq!(closed["closed"], true);
    let gone = call_err(&authorization, "thread", json!({"threadId": id})).await;
    assert_eq!(api_error_status(&gone), 410);
    let _ = read_thread_ok(&authorization, parent).await;
    delay.store(0, Ordering::SeqCst);
    write_persistent_sides_pref(directory.path(), true);
    if controller
        .engines
        .codex()
        .require_persistent_sides()
        .await
        .is_err()
    {
        let failure = call_err(
            &authorization,
            "createSideThread",
            json!({"threadId": parent}),
        )
        .await;
        assert!(failure.to_string().contains("升级"), "{failure}");
        disable_and_release_codex(controller).await;
        server.abort();
        let _ = server.await;
        eprintln!("原生侧边验收：旧引擎临时侧边通过，持久侧边在创建前提示升级");
        return;
    }
    let persistent = call_ok(
        &authorization,
        "createSideThread",
        json!({"threadId": parent}),
    )
    .await;
    let persistent_id = persistent["threadId"].as_str().unwrap();
    assert_eq!(persistent["thread"]["ephemeral"], false);
    send_message_ok(
        &authorization,
        persistent_id,
        "PERSISTENT_NATIVE_INPUT",
        Some("persistent-native-first"),
    )
    .await;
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
    let unsent_id = create_side_thread_ok(&authorization, parent).await;
    let closed = close_side_ok(&authorization, persistent_id, parent).await;
    assert_eq!(closed["historyRetained"], true);
    disable_and_release_codex(controller).await;
    eprintln!("原生侧边验收：重启独立服务，恢复已发送和未发送的持久侧边");
    let (recovered, recovered_auth) = recover_codex_controller(
        directory.path(),
        &authorization.device,
        "persistent-restart",
    )
    .await;
    install_codex_process(&recovered, &mut command).await;
    let related = related_threads_ok(&recovered_auth, parent).await;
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
    let history = read_history_ok(&recovered_auth, persistent_id).await;
    assert!(history.to_string().contains("PERSISTENT_NATIVE_INPUT"));
    assert!(!history.to_string().contains("PARENT_NATIVE_CONTEXT"));
    assert_eq!(
        read_history_ok(&recovered_auth, &unsent_id).await["data"],
        json!([])
    );
    send_message_ok(
        &recovered_auth,
        &unsent_id,
        "UNSENT_AFTER_RESTART",
        Some("unsent-after-restart"),
    )
    .await;
    completed(&recovered_auth, &unsent_id).await;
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
    let metrics = call_ok(
        &recovered_auth,
        "sessionMetrics",
        json!({"threadId": persistent_id}),
    )
    .await;
    assert_eq!(metrics["metrics"]["source"], "codex-side");
    assert_eq!(
        metrics["metrics"]["totalTokens"], 20,
        "持久侧边统计不能累加父会话用量"
    );
    // 重启后只读不会加载线程；先明确执行一轮，确保下面验收的确是“加载后闲置退订”，而非原本就 notLoaded。
    send_message_ok(
        &recovered_auth,
        persistent_id,
        "PERSISTENT_BEFORE_IDLE",
        Some("persistent-before-idle"),
    )
    .await;
    completed(&recovered_auth, persistent_id).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    let before_idle = read_thread_ok(&recovered_auth, persistent_id).await;
    assert_eq!(before_idle["thread"]["status"]["type"], "idle");
    age_and_release_idle_sides(&recovered_auth, persistent_id, 10801).await;
    let unloaded = read_thread_ok(&recovered_auth, persistent_id).await;
    assert_eq!(unloaded["thread"]["status"]["type"], "notLoaded");
    assert_ne!(unloaded["thread"]["sideThreadExpired"], true);
    send_message_ok(
        &recovered_auth,
        persistent_id,
        "PERSISTENT_AFTER_IDLE",
        Some("persistent-after-idle"),
    )
    .await;
    let resumed = completed(&recovered_auth, persistent_id).await;
    assert!(resumed.to_string().contains("PERSISTENT_AFTER_IDLE"));
    assert!(resumed.to_string().contains("PERSISTENT_NATIVE_INPUT"));
    call_ok(&recovered_auth, "deleteThread", json!({"threadId": parent})).await;
    disable_and_release_codex(&recovered).await;
    server.abort();
    let _ = server.await;
    eprintln!("原生侧边验收：临时及持久侧边、重启恢复和删除均已通过");
}
