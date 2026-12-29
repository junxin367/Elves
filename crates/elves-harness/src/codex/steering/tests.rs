use super::*;
use crate::HarnessAuthorization;
use elves_core::now_ms;

async fn setup_active_thread(authorization: &HarnessAuthorization, side: bool) -> (String, String) {
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId": "project-a", "prompt": "wait initial prompt"}),
            authorization,
        )
        .await
        .unwrap();
    let main_id = main["threadId"].as_str().unwrap().to_owned();
    if !side {
        let turn_id = main["turnId"].as_str().unwrap().to_owned();
        return (main_id, turn_id);
    }
    let created_side = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId": main_id}),
            authorization,
        )
        .await
        .unwrap();
    let side_id = created_side["threadId"].as_str().unwrap().to_owned();
    let sent = controller
        .call_authorized(
            "send",
            json!({
                "threadId": side_id,
                "prompt": "wait side initial prompt",
                "clientUserMessageId": "side-init-prompt"
            }),
            authorization,
        )
        .await
        .unwrap();
    let turn_id = sent["turnId"].as_str().unwrap().to_owned();
    (side_id, turn_id)
}

async fn wait_for_condition_interval<F, Fut>(
    timeout: Duration,
    poll_interval: Duration,
    mut check: F,
) -> bool
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if check().await {
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(poll_interval).await;
    }
}

async fn wait_for_condition<F, Fut>(timeout: Duration, check: F) -> bool
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    wait_for_condition_interval(timeout, Duration::from_millis(15), check).await
}

fn read_requests_for_method(dir: &Path, method: &str, thread_id: &str) -> Vec<Value> {
    std::fs::read_to_string(dir.join("requests.jsonl"))
        .unwrap_or_default()
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|f| f["method"] == method && f["params"]["threadId"] == thread_id)
        .collect()
}

fn thread_turns_list_count(dir: &Path, thread_id: &str) -> usize {
    read_requests_for_method(dir, "thread/turns/list", thread_id).len()
}

fn turn_start_requests(dir: &Path, thread_id: &str) -> Vec<Value> {
    read_requests_for_method(dir, "turn/start", thread_id)
}

async fn setup_recheck_active_thread(
    side: bool,
    recheck_delay_ms: u64,
) -> (tempfile::TempDir, HarnessAuthorization, String, String) {
    let (dir, authorization) = crate::tests::harness_fixture().await;
    authorization
        .controller
        .engines
        .codex()
        .set_steering_recheck_delay(Duration::from_millis(recheck_delay_ms));
    let (thread_id, turn_id) = setup_active_thread(&authorization, side).await;
    (dir, authorization, thread_id, turn_id)
}

async fn simulate_engine_disconnected(codex: &Arc<CodexHarness>, thread_id: &str) {
    codex.runtime.shutdown().await;
    // 按新规则（T2）：真实断线会经 harness/disconnected 清空投影 active；stdio 断开即确认 CLI 退出。
    {
        let mut proj = codex.projection.write().await;
        let generation = proj.generation.clone();
        proj.ingest(json!({
            "method": "harness/disconnected",
            "_generation": generation
        }));
    }
    codex
        .schedule_steering_reconcile(thread_id, ReconcileTrigger::EngineDisconnected)
        .await;
}

async fn wait_pass1_probe_cleared(
    codex: &CodexHarness,
    thread_id: &str,
    probe_client_id: &str,
    target_client_id: &str,
) -> bool {
    wait_for_condition_interval(Duration::from_secs(3), Duration::from_millis(5), || async {
        let proj = codex.projection.read().await;
        let list = proj.pending_steerings.get(thread_id);
        let probe_cleared =
            list.is_none_or(|items| !items.iter().any(|p| p.client_id == probe_client_id));
        let target_still_pending =
            list.is_some_and(|items| items.iter().any(|p| p.client_id == target_client_id));
        probe_cleared && target_still_pending
    })
    .await
}

fn build_node_line_script(prelude: &str, on_line_body: &str) -> String {
    format!(
        "{prelude}\nconst rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});\nrl.on(\"line\", line => {{\n  if (!line.trim()) return;\n  const q = JSON.parse(line);\n{on_line_body}\n}});\n"
    )
}

async fn read_events_since(authorization: &HarnessAuthorization, cursor: &Value) -> Vec<Value> {
    let events = authorization
        .controller
        .call_authorized(
            "events",
            json!({"epoch": cursor["epoch"], "cursor": cursor["cursor"]}),
            authorization,
        )
        .await
        .unwrap();
    events["events"].as_array().cloned().unwrap_or_default()
}

async fn enqueue_prompt(
    authorization: &HarnessAuthorization,
    thread_id: &str,
    prompt: &str,
    client_id: &str,
) -> Value {
    authorization
        .controller
        .call_authorized(
            "send",
            json!({"threadId": thread_id, "prompt": prompt, "clientUserMessageId": client_id}),
            authorization,
        )
        .await
        .unwrap()
}

async fn steer_queued_message(
    authorization: &HarnessAuthorization,
    thread_id: &str,
    message_id: &str,
) -> Value {
    authorization
        .controller
        .call_authorized(
            "steerQueued",
            json!({"threadId": thread_id, "messageId": message_id}),
            authorization,
        )
        .await
        .unwrap()
}

async fn read_queued_messages(authorization: &HarnessAuthorization, thread_id: &str) -> Vec<Value> {
    authorization
        .controller
        .call_authorized("queue", json!({"threadId": thread_id}), authorization)
        .await
        .unwrap()["queuedMessages"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

async fn wait_for_queue_len(
    authorization: &HarnessAuthorization,
    thread_id: &str,
    expected_len: usize,
) -> bool {
    wait_for_condition(Duration::from_secs(3), || async {
        read_queued_messages(authorization, thread_id).await.len() == expected_len
    })
    .await
}

async fn read_turn_items(
    authorization: &HarnessAuthorization,
    thread_id: &str,
    turn_id: &str,
) -> Vec<Value> {
    let history = authorization
        .controller
        .call_authorized("history", json!({"threadId": thread_id}), authorization)
        .await
        .unwrap();
    history["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == turn_id)
        .expect("应包含目标轮次")["items"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

fn live_item_events(thread_id: &str, turn_id: &str, native_item: &Value) -> Value {
    json!([
        {
            "method": "item/started",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
                "item": native_item
            }
        },
        {
            "method": "item/completed",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
                "item": native_item
            }
        }
    ])
}

async fn deliver_native_user_message(
    authorization: &HarnessAuthorization,
    side: bool,
    thread_id: &str,
    turn_id: &str,
    native_item: Value,
    push_live_events: bool,
) {
    let codex = authorization.controller.engines.codex();
    if side {
        if push_live_events {
            codex
                .seed_test_history(json!({
                    "threadId": thread_id,
                    "events": live_item_events(thread_id, turn_id, &native_item)
                }))
                .await
                .unwrap();
        } else {
            let mut proj = codex.projection.write().await;
            if let Some(side_thread) = proj.sides.threads.get_mut(thread_id) {
                if let Some(turn) = side_thread.turns.iter_mut().find(|t| t["id"] == turn_id) {
                    if let Some(items) = turn["items"].as_array_mut() {
                        items.push(native_item);
                    }
                } else {
                    side_thread.turns.push(json!({
                        "id": turn_id,
                        "status": "interrupted",
                        "items": [native_item]
                    }));
                }
            }
        }
        return;
    }
    let existing_history = authorization
        .controller
        .call_authorized("history", json!({"threadId": thread_id}), authorization)
        .await
        .unwrap();
    let mut turns = existing_history["data"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    turns.reverse();
    for turn in &mut turns {
        if let Some(items) = turn["items"].as_array_mut() {
            items.retain(|it| it["pendingSteering"] != true);
        }
    }
    if let Some(target) = turns.iter_mut().find(|t| t["id"] == turn_id) {
        if let Some(items) = target["items"].as_array_mut() {
            items.push(native_item.clone());
        }
    } else {
        turns.push(json!({
            "id": turn_id,
            "status": "inProgress",
            "items": [native_item.clone()]
        }));
    }
    let mut payload = json!({
        "threadId": thread_id,
        "turns": turns,
    });
    if push_live_events {
        payload["events"] = live_item_events(thread_id, turn_id, &native_item);
    }
    codex.seed_test_history(payload).await.unwrap();
}

#[tokio::test]
async fn codex_steering_accepted_pushes_pending_item_in_history_and_promotes_on_native_arrival() {
    for side in [false, true] {
        let (_dir, authorization) = crate::tests::harness_fixture().await;
        let controller = &authorization.controller;
        let (thread_id, turn_id) = setup_active_thread(&authorization, side).await;

        // 先入队一条带图片的消息，间隔 30ms 后再点引导，验证 0.6-6 sentAtMs 为交给 CLI 时刻而非排队时刻。
        let client_id = format!("steer-pending-{side}");
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(1, 1)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let data_url = format!(
            "data:image/png;base64,{}",
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, png.into_inner())
        );
        let queued = controller
            .call_authorized(
                "send",
                json!({
                    "threadId": thread_id,
                    "prompt": "【甲】接收后生效前须推送且历史可见",
                    "images": [{"dataUrl": data_url, "name": "shot.png"}],
                    "clientUserMessageId": client_id,
                }),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(queued["deliveryState"], "queued", "side={side}");
        let message_id = queued["messageId"].as_str().unwrap().to_owned();
        let queued_at = queued["queuedMessages"][0]["createdAt"].as_u64().unwrap();

        tokio::time::sleep(Duration::from_millis(30)).await;
        let cursor = controller
            .call_authorized("events", json!({}), &authorization)
            .await
            .unwrap();
        let before_steer_ms = now_ms();

        let receipt = steer_queued_message(&authorization, &thread_id, &message_id).await;

        assert_eq!(receipt["ok"], true, "side={side}");
        assert_eq!(receipt["deliveryState"], "accepted", "side={side}");
        assert_eq!(receipt["pendingSteering"], true, "side={side}");
        assert_eq!(receipt["turnId"], turn_id, "side={side}");
        assert_eq!(receipt["clientId"], client_id, "side={side}");
        assert_eq!(receipt["clientUserMessageId"], client_id, "side={side}");
        let sent_at_ms = receipt["sentAtMs"]
            .as_u64()
            .expect("0.6-3/0.6-6: 引导回执必须带 sentAtMs");
        assert!(
            sent_at_ms >= before_steer_ms && sent_at_ms > queued_at,
            "side={side}: sentAtMs({sent_at_ms}) 应为交给 CLI 时刻(>= {before_steer_ms})而非排队时刻({queued_at})"
        );

        // 验证事件流先推 item/updated，再推 thread/queue/changed
        let events = read_events_since(&authorization, &cursor).await;
        let item_idx = events
            .iter()
            .position(|ev| {
                ev["method"] == "item/updated"
                    && ev["params"]["threadId"] == thread_id
                    && ev["params"]["item"]["clientId"] == client_id
            })
            .expect("0.6-3: 引导接收后必须先推 item/updated");
        let queue_idx = events
            .iter()
            .position(|ev| {
                ev["method"] == "thread/queue/changed"
                    && ev["params"]["threadId"] == thread_id
                    && ev["params"]["queuedMessages"]
                        .as_array()
                        .is_some_and(Vec::is_empty)
            })
            .expect("0.6-3: 引导接收后必须推队列变更移出排队项");
        assert!(
            item_idx < queue_idx,
            "side={side}: item/updated({item_idx}) 必须先于 thread/queue/changed({queue_idx})"
        );
        let pushed_item = &events[item_idx]["params"]["item"];
        assert_eq!(pushed_item["type"], "userMessage", "side={side}");
        assert_eq!(pushed_item["pendingSteering"], true, "side={side}");
        assert_eq!(pushed_item["clientId"], client_id, "side={side}");
        assert_eq!(pushed_item["turnId"], turn_id, "side={side}");
        assert_eq!(pushed_item["sentAtMs"], sent_at_ms, "side={side}");
        assert!(
            pushed_item["content"]
                .as_array()
                .is_some_and(|parts| parts.iter().any(|p| p["type"] == "image")),
            "side={side}: 带图片引导待生效条目必须保留图片块"
        );

        // 验证读历史（整轮与单轮）均带上待生效引导
        let items_before = read_turn_items(&authorization, &thread_id, &turn_id).await;
        let pending_in_history = items_before
            .iter()
            .find(|it| it["clientId"] == client_id)
            .expect("0.6-3: 生效前读历史必须带上待生效引导条目");
        assert_eq!(pending_in_history["pendingSteering"], true, "side={side}");
        assert_eq!(pending_in_history["turnId"], turn_id, "side={side}");
        assert_eq!(pending_in_history["sentAtMs"], sent_at_ms, "side={side}");

        let single_turn = controller
            .call_authorized(
                "history",
                json!({"threadId": thread_id, "turnId": turn_id, "turnStatus": "inProgress"}),
                &authorization,
            )
            .await
            .unwrap();
        assert!(
            single_turn["data"].as_array().is_some_and(|items| items
                .iter()
                .any(|it| { it["clientId"] == client_id && it["pendingSteering"] == true })),
            "side={side}: 单轮读历史也必须带上待生效引导条目"
        );

        // 验证直发引导（sendMode: "steer"）同样推待生效 item/updated、回执带 pendingSteering/sentAtMs/turnId
        let direct_client = format!("steer-direct-pending-{side}");
        let direct_cursor = controller
            .call_authorized("events", json!({}), &authorization)
            .await
            .unwrap();
        let direct_res = controller
            .call_authorized(
                "send",
                json!({
                    "threadId": thread_id,
                    "prompt": "【乙】直发引导也须待生效",
                    "clientUserMessageId": direct_client,
                    "sendMode": "steer"
                }),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(direct_res["pendingSteering"], true, "side={side}");
        assert_eq!(direct_res["turnId"], turn_id, "side={side}");
        assert_eq!(direct_res["clientId"], direct_client, "side={side}");
        assert!(direct_res["sentAtMs"].as_u64().is_some(), "side={side}");
        let direct_events = read_events_since(&authorization, &direct_cursor).await;
        assert!(
            direct_events.iter().any(|ev| {
                ev["method"] == "item/updated"
                    && ev["params"]["item"]["clientId"] == direct_client
                    && ev["params"]["item"]["pendingSteering"] == true
            }),
            "side={side}: 直发引导也必须推送待生效 item/updated"
        );

        // 模拟真实 Codex 原生 userMessage（带同一 clientId，原生不带 sentAtMs）到达
        let before_native = controller
            .call_authorized("events", json!({}), &authorization)
            .await
            .unwrap();
        let native_id = format!("native-user-{side}");
        let native_item = json!({
            "id": native_id,
            "type": "userMessage",
            "clientId": client_id,
            "startedAtMs": sent_at_ms + 2500,
            "content": [{"type": "text", "text": "【甲】接收后生效前须推送且历史可见"}]
        });
        deliver_native_user_message(
            &authorization,
            side,
            &thread_id,
            &turn_id,
            native_item,
            true,
        )
        .await;

        assert!(
            wait_for_condition(Duration::from_secs(2), || async {
                let evs = read_events_since(&authorization, &before_native).await;
                evs.iter().any(|ev| {
                    matches!(
                        ev["method"].as_str(),
                        Some("item/started" | "item/completed")
                    ) && ev["params"]["threadId"] == thread_id
                        && ev["params"]["item"]["id"] == native_id
                })
            })
            .await,
            "side={side}: 应收到原生 userMessage 事件"
        );

        let live_native_events = read_events_since(&authorization, &before_native).await;
        let live_native = live_native_events
            .iter()
            .find(|ev| {
                ev["method"] == "item/started"
                    && ev["params"]["threadId"] == thread_id
                    && ev["params"]["item"]["id"] == native_id
            })
            .expect("应找到原生 item/started");
        assert!(
            live_native["params"]["item"]
                .get("pendingSteering")
                .is_none(),
            "side={side}: 原生到达后必须去掉 pendingSteering"
        );
        assert_eq!(
            live_native["params"]["item"]["sentAtMs"], sent_at_ms,
            "side={side}: 原生到达后须保留交给 CLI 的 sentAtMs"
        );

        // 再次读历史：待生效占位已清除，只剩原生条目且无 pendingSteering；另一条直发引导仍待生效
        let items_after = read_turn_items(&authorization, &thread_id, &turn_id).await;
        let matched: Vec<&Value> = items_after
            .iter()
            .filter(|it| it["clientId"] == client_id || it["clientUserMessageId"] == client_id)
            .collect();
        assert_eq!(
            matched.len(),
            1,
            "side={side}: 原生到达后待生效占位应清除，不能出现两条重复消息"
        );
        assert_eq!(matched[0]["id"], native_id, "side={side}");
        assert!(
            matched[0].get("pendingSteering").is_none(),
            "side={side}: 原生归位后不能保留 pendingSteering"
        );
        assert_eq!(
            matched[0]["sentAtMs"], sent_at_ms,
            "side={side}: 刷新读历史后时间必须与生效前一致"
        );

        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn f5_stop_before_cli_reads_steer_returns_to_original_queue_slot_paused_and_next_send_does_not_duplicate()
 {
    for side in [false, true] {
        let (dir, authorization) = crate::tests::harness_fixture().await;
        let controller = &authorization.controller;
        controller
            .engines
            .codex()
            .set_steering_recheck_delay(Duration::from_millis(50));
        let (thread_id, _turn_id) = setup_active_thread(&authorization, side).await;

        // 入队三条：[q0, target(丁), q2]，引导中间那条 target，验证退回原位（索引 1）
        let q0 = enqueue_prompt(&authorization, &thread_id, "前置排队项", "q0").await;
        let target = enqueue_prompt(
            &authorization,
            &thread_id,
            "【丁】停止时未生效引导",
            "f5-unread-ding",
        )
        .await;
        let q2 = enqueue_prompt(&authorization, &thread_id, "后置排队项", "q2").await;
        assert_eq!(q0["deliveryState"], "queued");
        assert_eq!(q2["deliveryState"], "queued");
        let target_msg_id = target["messageId"].as_str().unwrap().to_owned();

        let steer_res = steer_queued_message(&authorization, &thread_id, &target_msg_id).await;
        assert_eq!(steer_res["pendingSteering"], true, "side={side}");

        // 点停止，CLI 未读取 target
        controller
            .call_authorized("stop", json!({"threadId": thread_id}), &authorization)
            .await
            .unwrap();

        assert!(
            wait_for_queue_len(&authorization, &thread_id, 3).await,
            "side={side}: 停止后未生效引导必须在两遍复核后退回排队区"
        );

        let items = read_queued_messages(&authorization, &thread_id).await;
        assert_eq!(items[0]["clientUserMessageId"], "q0", "side={side}");
        assert_eq!(
            items[1]["clientUserMessageId"], "f5-unread-ding",
            "side={side}: 必须退回原位（q0 与 q2 之间）"
        );
        assert_eq!(items[2]["clientUserMessageId"], "q2", "side={side}");
        assert_eq!(items[1]["paused"], true, "side={side}: 退回项必须标已暂停");
        assert_eq!(items[1]["manualPaused"], false, "side={side}");
        assert!(
            items[1]["pausedReason"]
                .as_str()
                .unwrap_or("")
                .contains("暂停"),
            "side={side}: pausedReason 须说明已暂停，实际={:?}",
            items[1]["pausedReason"]
        );

        // 读历史中不再出现未生效的 target
        let history = controller
            .call_authorized("history", json!({"threadId": thread_id}), &authorization)
            .await
            .unwrap();
        assert!(
            !history.to_string().contains("f5-unread-ding"),
            "side={side}: 已退回排队区的未生效引导不得残留于历史正文"
        );

        // 退回后再发一条新消息：验证原生 turn/start 不把退回的那条一并带上造成重复
        let starts_before = turn_start_requests(dir.path(), &thread_id).len();
        let next_sent = enqueue_prompt(
            &authorization,
            &thread_id,
            "wait 【戊】退回后的新消息",
            "f5-next-new-msg",
        )
        .await;
        assert_eq!(next_sent["deliveryState"], "accepted", "side={side}");
        let starts_after = turn_start_requests(dir.path(), &thread_id);
        assert_eq!(
            starts_after.len(),
            starts_before + 1,
            "side={side}: 只能发出新消息一次，不得自动带出已暂停的退回项"
        );
        let last_start = starts_after.last().unwrap();
        assert_eq!(
            last_start["params"]["clientUserMessageId"], "f5-next-new-msg",
            "side={side}"
        );
        assert!(
            !last_start["params"]["input"]
                .to_string()
                .contains("停止时未生效引导"),
            "side={side}: 新消息 input 不得夹带已退回引导"
        );

        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn f5_stop_while_cli_already_read_steer_late_write_promotes_without_returning_to_queue() {
    for side in [false, true] {
        // 第一遍完成后留足 500ms 重查间隔供测试校验未提前退回并写入晚落盘记录（毫秒级完成），
        // 严禁跨过 projection / RPC 持 steering_reconcile_triggers 锁以免与事件循环构成 ABBA 死锁。
        let (dir, authorization, thread_id, turn_id) = setup_recheck_active_thread(side, 500).await;
        let controller = &authorization.controller;
        let codex = controller.engines.codex();

        // side=true 仅读内存 side.turns（不发 RPC），预置一条仅写入内存的哨兵引导以确认第一遍已读完；
        // side=false 通过 requests.jsonl 的 thread/turns/list 计数确认第一遍已发出且排在晚写 RPC 之前。
        let probe_client_id = format!("f5-pass1-probe-{side}");
        if side {
            let probe_queued = enqueue_prompt(
                &authorization,
                &thread_id,
                "【哨兵】第一遍复核握手引导",
                &probe_client_id,
            )
            .await;
            steer_queued_message(
                &authorization,
                &thread_id,
                probe_queued["messageId"].as_str().unwrap(),
            )
            .await;
            deliver_native_user_message(
                &authorization,
                true,
                &thread_id,
                &turn_id,
                json!({
                    "id": format!("native-probe-{side}"),
                    "type": "userMessage",
                    "clientId": probe_client_id,
                    "content": [{"type": "text", "text": "【哨兵】第一遍复核握手引导"}]
                }),
                false,
            )
            .await;
        }

        let client_id = format!("f5-late-write-{side}");
        let queued = enqueue_prompt(
            &authorization,
            &thread_id,
            "【丁】停止同时被读取但晚写入记录",
            &client_id,
        )
        .await;
        let message_id = queued["messageId"].as_str().unwrap().to_owned();
        let steer_res = steer_queued_message(&authorization, &thread_id, &message_id).await;
        assert_eq!(steer_res["pendingSteering"], true, "side={side}");
        let sent_at_ms = steer_res["sentAtMs"].as_u64().unwrap();

        let cursor = controller
            .call_authorized("events", json!({}), &authorization)
            .await
            .unwrap();
        let list_calls_before = thread_turns_list_count(dir.path(), &thread_id);
        // 点停止：此时原生记录尚未写入目标引导，第一遍复核必然查不到。
        controller
            .call_authorized("stop", json!({"threadId": thread_id}), &authorization)
            .await
            .unwrap();

        // 等待第一遍复核确定性完成（side=true 哨兵已归位清除，side=false 已发出 thread/turns/list）。
        let pass1_done = if side {
            wait_pass1_probe_cleared(codex, &thread_id, &probe_client_id, &client_id).await
        } else {
            wait_for_condition_interval(
                Duration::from_secs(3),
                Duration::from_millis(5),
                || async {
                    let active = codex
                        .projection
                        .read()
                        .await
                        .active
                        .contains_key(&thread_id);
                    !active && thread_turns_list_count(dir.path(), &thread_id) > list_calls_before
                },
            )
            .await
        };
        assert!(
            pass1_done,
            "side={side}: 必须观察到第一遍复核确定性执行后再写入晚落盘记录"
        );
        assert!(
            codex
                .projection
                .read()
                .await
                .pending_steerings
                .get(&thread_id)
                .is_some_and(|items| items.iter().any(|p| p.client_id == client_id)),
            "side={side}: 第一遍完成后间隔未到，目标引导必须仍处于待复核"
        );
        assert!(
            read_queued_messages(&authorization, &thread_id)
                .await
                .is_empty(),
            "side={side}: 第一遍未找到后间隔未到，绝不能提前退回排队区"
        );

        let native_item = json!({
            "id": format!("native-late-{side}"),
            "type": "userMessage",
            "clientId": client_id,
            "content": [{"type": "text", "text": "【丁】停止同时被读取但晚写入记录"}]
        });
        deliver_native_user_message(
            &authorization,
            side,
            &thread_id,
            &turn_id,
            native_item,
            false,
        )
        .await;

        // 等待第二遍复核完成并推送归位 item/updated（无 pendingSteering）
        let promoted = wait_for_condition(Duration::from_secs(5), || async {
            let evs = read_events_since(&authorization, &cursor).await;
            evs.iter().any(|ev| {
                ev["method"] == "item/updated"
                    && ev["params"]["threadId"] == thread_id
                    && ev["params"]["item"]["clientId"] == client_id
                    && ev["params"]["item"].get("pendingSteering").is_none()
            })
        })
        .await;
        assert!(
            promoted,
            "side={side}: 第二遍复核读到晚写入原生记录后必须推送去掉 pendingSteering 的归位事件"
        );

        assert!(
            read_queued_messages(&authorization, &thread_id)
                .await
                .is_empty(),
            "side={side}: 第二遍复核已读到原生记录，绝不能误退回排队区"
        );

        let turn_items = read_turn_items(&authorization, &thread_id, &turn_id).await;
        let found: Vec<&Value> = turn_items
            .iter()
            .filter(|it| it["clientId"] == client_id)
            .collect();
        assert_eq!(found.len(), 1, "side={side}: 应精确归位为 1 条原生消息");
        assert!(
            found[0].get("pendingSteering").is_none(),
            "side={side}: 归位后须去掉 pendingSteering"
        );
        assert_eq!(found[0]["sentAtMs"], sent_at_ms, "side={side}");

        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn f6_consecutive_identical_steers_stop_after_first_read_promotes_first_and_returns_second() {
    for side in [false, true] {
        let (_dir, authorization) = crate::tests::harness_fixture().await;
        let controller = &authorization.controller;
        controller
            .engines
            .codex()
            .set_steering_recheck_delay(Duration::from_millis(50));
        let (thread_id, turn_id) = setup_active_thread(&authorization, side).await;

        let dup_text = "连续两条一模一样的补充指令内容用来验证唯一匹配";
        let q1 = enqueue_prompt(&authorization, &thread_id, dup_text, "f6-dup-1").await;
        let q2 = enqueue_prompt(&authorization, &thread_id, dup_text, "f6-dup-2").await;

        steer_queued_message(
            &authorization,
            &thread_id,
            q1["messageId"].as_str().unwrap(),
        )
        .await;
        steer_queued_message(
            &authorization,
            &thread_id,
            q2["messageId"].as_str().unwrap(),
        )
        .await;

        // CLI 只读到第一条（带 clientId = f6-dup-1），随即用户点停止
        deliver_native_user_message(
            &authorization,
            side,
            &thread_id,
            &turn_id,
            json!({
                "id": format!("native-f6-1-{side}"),
                "type": "userMessage",
                "clientId": "f6-dup-1",
                "content": [{"type": "text", "text": dup_text}]
            }),
            true,
        )
        .await;

        controller
            .call_authorized("stop", json!({"threadId": thread_id}), &authorization)
            .await
            .unwrap();

        assert!(
            wait_for_queue_len(&authorization, &thread_id, 1).await,
            "side={side}: 第二条未读到的同文引导必须退回排队区"
        );

        let queued_items = read_queued_messages(&authorization, &thread_id).await;
        assert_eq!(queued_items.len(), 1, "side={side}");
        assert_eq!(
            queued_items[0]["clientUserMessageId"], "f6-dup-2",
            "side={side}"
        );
        assert_eq!(queued_items[0]["paused"], true, "side={side}");
        assert_eq!(
            queued_items[0]["remoteDeliveryState"], "queued",
            "side={side}: 第二条不应被第一条误判为疑似输入(outcome-unknown)"
        );

        let turn_items = read_turn_items(&authorization, &thread_id, &turn_id).await;
        let dup1_count = turn_items
            .iter()
            .filter(|it| it["clientId"] == "f6-dup-1" && it.get("pendingSteering").is_none())
            .count();
        let dup2_count = turn_items
            .iter()
            .filter(|it| it["clientId"] == "f6-dup-2")
            .count();
        assert_eq!(dup1_count, 1, "side={side}: 第一条必须已生效留在历史");
        assert_eq!(dup2_count, 0, "side={side}: 第二条已退回，不得留在历史");

        controller.engines.codex().release().await;
    }
}

async fn finish_active_turn_completed(codex: &CodexHarness, thread_id: &str) {
    codex
        .seed_test_history(json!({
            "threadId": thread_id,
            "finish": true,
            "status": "completed"
        }))
        .await
        .unwrap();
}

async fn setup_disconnected_steer_case(
    recheck_delay_ms: u64,
    prompt: &str,
    client_id: &str,
) -> (tempfile::TempDir, HarnessAuthorization, String, String) {
    let (dir, authorization) = crate::tests::harness_fixture().await;
    let codex = authorization.controller.engines.codex();
    codex.set_steering_recheck_delay(Duration::from_millis(recheck_delay_ms));
    let (thread_id, turn_id) = setup_active_thread(&authorization, false).await;

    let q = enqueue_prompt(&authorization, &thread_id, prompt, client_id).await;
    steer_queued_message(&authorization, &thread_id, q["messageId"].as_str().unwrap()).await;

    simulate_engine_disconnected(codex, &thread_id).await;
    (dir, authorization, thread_id, turn_id)
}

#[tokio::test]
async fn codex_normal_turn_completion_returns_unread_steer_to_queue_head_and_auto_dispatches() {
    for side in [false, true] {
        let (dir, authorization, thread_id, _turn_id) = setup_recheck_active_thread(side, 50).await;
        let controller = &authorization.controller;
        let codex = controller.engines.codex();

        // 先排队 [steer_msg, follower]，引导 steer_msg；随后本轮正常结束但原生未读到 steer_msg
        let steer_q = enqueue_prompt(
            &authorization,
            &thread_id,
            "wait 未读引导应退回队头",
            "normal-end-steer",
        )
        .await;
        let follower_q = enqueue_prompt(
            &authorization,
            &thread_id,
            "wait 后续排队项",
            "normal-end-follower",
        )
        .await;
        assert_eq!(follower_q["deliveryState"], "queued");

        steer_queued_message(
            &authorization,
            &thread_id,
            steer_q["messageId"].as_str().unwrap(),
        )
        .await;

        let starts_before = turn_start_requests(dir.path(), &thread_id).len();
        finish_active_turn_completed(codex, &thread_id).await;

        let auto_dispatched = wait_for_condition(Duration::from_secs(4), || async {
            turn_start_requests(dir.path(), &thread_id).len() > starts_before
        })
        .await;
        assert!(
            auto_dispatched,
            "side={side}: 正常结束未生效引导应退回队头并自动续发"
        );

        let starts = turn_start_requests(dir.path(), &thread_id);
        assert_eq!(
            starts[starts_before]["params"]["clientUserMessageId"], "normal-end-steer",
            "side={side}: 必须先自动续发退回队头的未生效引导，不能让后续排队抢发"
        );

        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn codex_suspicious_native_input_marks_steer_unknown_without_auto_resend() {
    for side in [false, true] {
        let (dir, authorization, thread_id, turn_id) = setup_recheck_active_thread(side, 50).await;
        let controller = &authorization.controller;
        let codex = controller.engines.codex();

        let prompt = "这是一段超过二十个字的引导补充说明用来测试疑似输入识别逻辑";
        let q = enqueue_prompt(&authorization, &thread_id, prompt, "suspicious-client").await;
        steer_queued_message(&authorization, &thread_id, q["messageId"].as_str().unwrap()).await;

        // 写入一条无 clientId、包含前 20 个字但全文不同的原生 userMessage（疑似输入）
        deliver_native_user_message(
            &authorization,
            side,
            &thread_id,
            &turn_id,
            json!({
                "id": format!("native-suspicious-{side}"),
                "type": "userMessage",
                "content": [{"type": "text", "text": "这是一段超过二十个字的引导补充说明用来测试——被改写了尾部"}]
            }),
            false,
        )
        .await;

        let starts_before = turn_start_requests(dir.path(), &thread_id).len();
        finish_active_turn_completed(codex, &thread_id).await;

        let marked_unknown = wait_for_condition(Duration::from_secs(3), || async {
            read_queued_messages(&authorization, &thread_id)
                .await
                .iter()
                .any(|m| {
                    m["clientUserMessageId"] == "suspicious-client"
                        && m["remoteDeliveryState"] == "outcome-unknown"
                })
        })
        .await;
        assert!(
            marked_unknown,
            "side={side}: 疑似输入必须退回排队区原位标待核对(outcome-unknown)"
        );

        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            turn_start_requests(dir.path(), &thread_id).len(),
            starts_before,
            "side={side}: 待核对项绝不能自动重发"
        );

        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn codex_app_server_exit_reconciles_pending_steer_via_rollout_both_outcomes() {
    // 1) app-server 退出且 rollout 未写入该引导 -> 两遍复核后退回排队区原位标“已暂停”
    {
        let (_dir, authorization, thread_id, _turn_id) =
            setup_disconnected_steer_case(50, "断连前未写入 rollout 的引导", "exit-unread").await;
        let codex = authorization.controller.engines.codex();

        let returned = wait_for_condition(Duration::from_secs(3), || async {
            let q = codex.queue(&thread_id).await;
            q["queuedMessages"].as_array().is_some_and(|list| {
                list.iter()
                    .any(|m| m["clientUserMessageId"] == "exit-unread" && m["paused"] == true)
            })
        })
        .await;
        assert!(
            returned,
            "app-server 退出且 rollout 无记录时，未生效引导必须退回排队区标已暂停"
        );
        codex.release().await;
    }

    // 2) app-server 退出前 rollout 晚写入该 clientId -> 第二遍复核在 rollout 命中，归位不退回
    {
        let (dir, authorization) = crate::tests::harness_fixture().await;
        let codex = authorization.controller.engines.codex();
        codex.set_steering_recheck_delay(Duration::from_millis(500));
        let (thread_id, turn_id) = setup_active_thread(&authorization, false).await;

        // 预先写入并引导一条已落盘 rollout 的哨兵引导，作为第一遍 rollout 读取完成的确定性握手信号。
        let probe_client_id = "exit-pass1-probe";
        let q_probe = enqueue_prompt(
            &authorization,
            &thread_id,
            "断连前已落盘哨兵引导",
            probe_client_id,
        )
        .await;
        steer_queued_message(
            &authorization,
            &thread_id,
            q_probe["messageId"].as_str().unwrap(),
        )
        .await;
        let q = enqueue_prompt(
            &authorization,
            &thread_id,
            "断连瞬间已落盘 rollout 的引导",
            "exit-late-rollout",
        )
        .await;
        steer_queued_message(&authorization, &thread_id, q["messageId"].as_str().unwrap()).await;

        let rollout_file = dir.path().join(format!("{thread_id}.jsonl"));
        {
            use std::io::Write;
            let probe_line = json!({
                "type": "event_msg",
                "payload": {
                    "type": "user_message",
                    "turn_id": turn_id,
                    "client_id": probe_client_id,
                    "message": "断连前已落盘哨兵引导"
                }
            });
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&rollout_file)
                .unwrap();
            writeln!(f, "{probe_line}").unwrap();
        }

        simulate_engine_disconnected(codex, &thread_id).await;

        // 等待第一遍 rollout 核对确定性完成（哨兵已归位清除且目标引导仍在待复核），
        // 随即持住 steering_reconcile_triggers 锁硬阻断第二遍在晚落盘完成前抢跑。
        let pass1_done =
            wait_pass1_probe_cleared(codex, &thread_id, &probe_client_id, "exit-late-rollout")
                .await;
        assert!(
            pass1_done,
            "第一遍 rollout 核对应清除已落盘哨兵并保留未落盘目标待第二遍核对"
        );
        let pass2_gate = codex.steering_reconcile_triggers.lock().await;
        assert!(
            codex
                .projection
                .read()
                .await
                .pending_steerings
                .get(&thread_id)
                .is_some_and(|items| items.iter().any(|p| p.client_id == "exit-late-rollout")),
            "锁住第二遍入口时目标引导必须仍处于待复核"
        );
        assert!(
            codex.queue(&thread_id).await["queuedMessages"]
                .as_array()
                .unwrap()
                .is_empty(),
            "第一遍未找到后间隔未到，绝不能提前退回排队区"
        );

        let line = json!({
            "type": "event_msg",
            "payload": {
                "type": "user_message",
                "turn_id": turn_id,
                "client_id": "exit-late-rollout",
                "message": "断连瞬间已落盘 rollout 的引导"
            }
        });
        {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&rollout_file)
                .unwrap();
            writeln!(f, "{line}").unwrap();
        }
        drop(pass2_gate);

        let cleared = wait_for_condition(Duration::from_secs(5), || async {
            !codex
                .projection
                .read()
                .await
                .has_pending_steerings(&thread_id)
        })
        .await;
        assert!(cleared, "第二遍核对 rollout 命中后必须清除待生效记录");
        let q_after = codex.queue(&thread_id).await;
        assert!(
            q_after["queuedMessages"].as_array().unwrap().is_empty(),
            "rollout 已记录该引导，绝不能误退回排队区"
        );
        codex.release().await;
    }
}

#[tokio::test]
async fn c5_m7_missing_rollout_path_never_returns_empty_and_still_running_waits_past_three_polls() {
    // 1) M7：app-server 断开且无 rollout_path 时，try_read_native_turns_once 必须返回 Err，绝不能假装空记录误退回排队区。
    {
        let (_dir, authorization) = crate::tests::harness_fixture().await;
        let codex = authorization.controller.engines.codex();
        codex.set_steering_recheck_delay(Duration::from_millis(30));
        let (thread_id, _turn_id) = setup_active_thread(&authorization, false).await;
        let q = enqueue_prompt(&authorization, &thread_id, "断连无路径引导", "m7-no-path").await;
        steer_queued_message(&authorization, &thread_id, q["messageId"].as_str().unwrap()).await;
        // 清空 projection 与 pending 里的 rollout_path，且切换 codex_home 为空目录使 resolve_rollout_path 返回 None
        {
            let mut proj = codex.projection.write().await;
            if let Some(t) = proj.threads.get_mut(&thread_id) {
                t["path"] = Value::Null;
                t["rolloutPath"] = Value::Null;
            }
            if let Some(list) = proj.pending_steerings.get_mut(&thread_id) {
                for p in list {
                    p.rollout_path = None;
                }
            }
        }
        codex.runtime.shutdown().await;
        let candidates = codex
            .projection
            .read()
            .await
            .pending_steerings
            .get(&thread_id)
            .cloned()
            .unwrap_or_default();
        let attempt = codex
            .try_read_native_turns_once(&thread_id, false, &candidates)
            .await;
        assert!(
            attempt.is_err(),
            "M7：缺少 rollout 路径时严禁返回 Ready(Vec::new())，否则会导致误退回重发"
        );
        codex.release().await;
    }

    // 2) C5：目标轮次超过 3 次轮询仍为 inProgress 时核对循环不得退出，待轮次结束后必须继续完成两遍核对并退回排队区。
    {
        let (_dir, authorization) = crate::tests::harness_fixture().await;
        let codex = authorization.controller.engines.codex();
        codex.set_steering_recheck_delay(Duration::from_millis(25));
        let (thread_id, _turn_id) = setup_active_thread(&authorization, false).await;
        let q = enqueue_prompt(
            &authorization,
            &thread_id,
            "迟到终态的引导",
            "c5-still-running",
        )
        .await;
        steer_queued_message(&authorization, &thread_id, q["messageId"].as_str().unwrap()).await;

        // 轮次仍处于 inProgress 时即触发核对（模拟重连/错误早于终态到达），等待超过 3 次轮询（>150ms）后再结束轮次
        codex
            .schedule_steering_reconcile(&thread_id, ReconcileTrigger::TurnStoppedOrFailed)
            .await;
        tokio::time::sleep(Duration::from_millis(160)).await;
        assert!(
            codex
                .projection
                .read()
                .await
                .has_pending_steerings(&thread_id),
            "C5：目标轮次仍运行中时绝不能提前退回或清除待生效记录"
        );
        authorization
            .controller
            .call_authorized("stop", json!({"threadId": thread_id}), &authorization)
            .await
            .unwrap();
        assert!(
            wait_for_queue_len(&authorization, &thread_id, 1).await,
            "C5：轮询超过 3 次后仍应保持负责，停止结束后必须完成两遍核对并退回排队区"
        );
        codex.release().await;
    }
}

/// 防回归（阶段 0.6 返工 T2）：连接仍存活或重连后目标轮次仍在执行时，
/// 收到 EngineDisconnected 触发器绝不能跳过执行态检查而把待生效引导误退回排队区。
#[tokio::test]
async fn codex_disconnected_trigger_while_turn_still_running_must_not_return_steer() {
    let (_dir, authorization) = crate::tests::harness_fixture().await;
    let codex = authorization.controller.engines.codex();
    codex.set_steering_recheck_delay(Duration::from_millis(80));
    let (thread_id, _turn_id) = setup_active_thread(&authorization, false).await;
    let q = enqueue_prompt(
        &authorization,
        &thread_id,
        "长命令执行中点的引导",
        "t2-running",
    )
    .await;
    steer_queued_message(&authorization, &thread_id, q["messageId"].as_str().unwrap()).await;

    // 1) 投影 active 仍在且连接存活时收到 EngineDisconnected -> 不得退回
    codex
        .schedule_steering_reconcile(&thread_id, ReconcileTrigger::EngineDisconnected)
        .await;
    // 2) 即使投影 active 已被清掉（模拟断线刚重连），RPC thread/turns/list 仍显示 inProgress -> 同样不得退回
    let candidates = codex
        .projection
        .read()
        .await
        .pending_steerings
        .get(&thread_id)
        .cloned()
        .unwrap_or_default();
    let attempt = codex
        .try_read_native_turns_once(&thread_id, false, &candidates)
        .await
        .expect("连接存活且轮次运行中时应返回 StillRunning");
    assert!(
        matches!(attempt, NativeReadAttempt::StillRunning),
        "T2：RPC 明确显示该轮仍在执行时必须返回 StillRunning，不能跳过检查"
    );

    let returned = wait_for_condition(Duration::from_millis(400), || async {
        let q = codex.queue(&thread_id).await;
        q["queuedMessages"]
            .as_array()
            .is_some_and(|l| l.iter().any(|m| m["clientUserMessageId"] == "t2-running"))
    })
    .await;
    codex.release().await;
    assert!(!returned, "这一轮还在执行，引导却被判没生效退回排队区");
}

/// 防回归（阶段 0.6 返工 T2）：私有 app-server 断连但服务进程仍在后台存活时，
/// 绝不能回退读 rollout 把未落盘引导误判未生效退回；只有确认私有服务进程已退出，或刚重启无存活私有服务时才允许读 rollout。
#[tokio::test]
async fn codex_private_server_liveness_guards_rollout_fallback_after_disconnect() {
    let dir = tempfile::tempdir().unwrap();
    let codex_home = dir.path().join("codex-home");
    std::fs::create_dir_all(&codex_home).unwrap();
    let rollout_file = dir.path().join("th-private.jsonl");
    std::fs::write(&rollout_file, "").unwrap();

    async fn setup_disconnecting_private_server(
        dir: &std::path::Path,
        codex_home: &std::path::Path,
        tag: &str,
        process_created: u64,
        cli_path: std::path::PathBuf,
    ) -> Arc<CodexHarness> {
        let codex = CodexHarness::new(dir).unwrap();
        let script_path = dir.join(format!("mock-private-{tag}.mjs"));
        let on_line = format!(
            r#"  if (q.method === "initialize") {{
    process.stdout.write(JSON.stringify({{ id: q.id, result: {{ userAgent: "mock-private-{tag}" }} }}) + "\n");
  }} else if (q.method === "initialized") {{
    setTimeout(() => process.exit(0), 20);
  }}"#
        );
        std::fs::write(
            &script_path,
            build_node_line_script(r#"import readline from "node:readline";"#, &on_line),
        )
        .unwrap();
        let mut process = crate::codex_service::RunningService::for_test_with_transport(
            spawn_mock_node_script(&script_path),
            crate::codex_service::ServiceTransport::PrivateServer,
        )
        .unwrap();
        process.codex_home = Some(codex_home.to_path_buf());
        process.server = Some(crate::codex_server::PrivateServer {
            generation: format!("srv-{tag}-1"),
            process_id: std::process::id(),
            process_created,
            socket: dir.join(format!("app-server-{tag}.sock")),
            cli_path,
            cli_version: "0.174.0".into(),
            codex_home: codex_home.to_path_buf(),
            started_at_ms: 1,
        });
        codex.install_test_process(process).await;
        codex.prepare().await.unwrap();
        assert!(
            wait_for_condition(Duration::from_secs(3), || async {
                !codex.runtime.has_live_connection().await
            })
            .await,
            "mock proxy 应按预期断开"
        );
        codex
    }

    // 1) 私有服务 proxy 连接断开（真实 EOF），但私有服务进程仍存活（用当前测试进程 PID + 真实创建时间模拟）
    {
        let (self_created, self_image) =
            elves_core::process::process_identity(std::process::id()).unwrap();
        let codex = setup_disconnecting_private_server(
            dir.path(),
            &codex_home,
            "alive",
            self_created,
            self_image,
        )
        .await;
        assert_eq!(
            codex.runtime.cli_liveness(&codex_home).await,
            super::super::runtime::CliLiveness::PrivateServerAlive,
            "T2：私有服务进程仍存活时，断线必须判定为 PrivateServerAlive"
        );
        let pending = make_private_pending("priv", "私有服务存活引导", &rollout_file).await;
        let attempt = codex
            .try_read_native_turns_once("th-private", false, &[pending])
            .await;
        assert!(
            attempt.is_err(),
            "T2：私有服务仍存活且暂未连上时，必须返回 Err 等待重连，绝不能读空 rollout 返回 Ready"
        );
        assert_eq!(
            codex.runtime.cli_liveness(&codex_home).await,
            super::super::runtime::CliLiveness::PrivateServerAlive,
            "T2：重连退避期旧连接被取走后，仍应保持 PrivateServerAlive"
        );
    }

    // 2) 私有服务进程已退出（process_created 不匹配）-> cli_liveness 为 Exited，允许读 rollout 核对
    {
        let codex = setup_disconnecting_private_server(
            dir.path(),
            &codex_home,
            "dead",
            1,
            std::env::current_exe().unwrap(),
        )
        .await;
        assert_eq!(
            codex.runtime.cli_liveness(&codex_home).await,
            super::super::runtime::CliLiveness::Exited,
            "T2：私有服务进程已退出时必须判定为 Exited"
        );
        let pending = make_private_pending("dead", "私有服务已退出引导", &rollout_file).await;
        let attempt = codex
            .try_read_native_turns_once("th-private", false, &[pending])
            .await
            .expect("私有服务已退出时应允许读 rollout");
        assert!(
            matches!(
                attempt,
                NativeReadAttempt::Ready {
                    from_rollout: true,
                    ..
                }
            ),
            "T2：确认私有服务已退出后才允许回退读取 rollout"
        );
    }

    // 3) Elves 刚重启还没连过（无连接记录）：无运行中私有服务 -> Exited
    {
        let codex = CodexHarness::new(dir.path()).unwrap();
        assert_eq!(
            codex.runtime.cli_liveness(&codex_home).await,
            super::super::runtime::CliLiveness::Exited,
            "T2：未连接且对应 Codex Home 无存活私有服务时应判定为 Exited"
        );
    }
}

fn spawn_turn_ends_during_steer_mock(dir: &Path) -> crate::codex_service::RunningService {
    let script_path = dir.join("mock-turn-ends-during-steer.mjs");
    let cwd = dir.to_string_lossy().replace('\\', "/");
    let prelude = format!(
        r#"import fs from "node:fs";
import readline from "node:readline";
const cwd = {cwd:?};
const threads = new Map();
let seq = 0;
const out = obj => process.stdout.write(JSON.stringify(obj) + "\n");
const ev = (method, params) => out({{ method, params }});"#
    );
    let on_line = r#"  const p = q.params || {};
  if (q.id == null) return;
  const ok = result => out({ id: q.id, result });
  switch (q.method) {
    case "initialize": ok({ userAgent: "mock-t11" }); break;
    case "config/read": ok({ config: { model: "gpt-5.4", model_reasoning_effort: "medium" } }); break;
    case "account/read": ok({ account: null }); break;
    case "configRequirements/read": ok({ requirements: null }); break;
    case "model/list": ok({ data: [{ id: "gpt-5.4", model: "gpt-5.4", displayName: "GPT-5.4", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }], nextCursor: null }); break;
    case "thread/loaded/list": ok({ data: [...threads.keys()], nextCursor: null }); break;
    case "thread/goal/get": ok({ goal: null }); break;
    case "thread/start": {
      const id = `th-${++seq}`;
      const path = `${cwd}/${id}.jsonl`;
      if (!p.ephemeral) fs.writeFileSync(path, "");
      const thread = {
        id, cwd, path, preview: "", name: id,
        ephemeral: Boolean(p.ephemeral), status: { type: "idle" }, turns: []
      };
      threads.set(id, thread);
      ev("thread/started", { thread });
      ok({ thread });
      break;
    }
    case "thread/resume":
    case "thread/read": {
      const t = threads.get(p.threadId);
      ok({ thread: t || { id: p.threadId, cwd, status: { type: "notLoaded" }, turns: [] } });
      break;
    }
    case "thread/turns/list": {
      const t = threads.get(p.threadId);
      const turns = t ? [...t.turns].reverse() : [];
      ok({ data: turns, nextCursor: null });
      break;
    }
    case "thread/items/list": {
      const t = threads.get(p.threadId);
      const turn = t?.turns.find(x => x.id === p.turnId);
      ok({ data: turn ? [...turn.items].reverse() : [], nextCursor: null });
      break;
    }
    case "thread/fork": {
      const src = threads.get(p.threadId);
      const id = `side-${++seq}`;
      const thread = {
        id, cwd, path: null, preview: "", name: id,
        ephemeral: Boolean(p.ephemeral), forkedFromId: p.threadId,
        status: { type: "idle" }, turns: []
      };
      threads.set(id, thread);
      ev("thread/started", { thread });
      ok({
        thread,
        model: "gpt-5.4",
        reasoningEffort: "medium",
        cwd,
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandbox: { type: "readOnly" }
      });
      break;
    }
    case "turn/start": {
      const t = threads.get(p.threadId);
      const turn = {
        id: `turn-${++seq}`,
        status: "inProgress",
        items: [{ id: `u-${seq}`, type: "userMessage", clientId: p.clientUserMessageId || "", content: p.input || [] }]
      };
      if (t.path) {
        fs.appendFileSync(t.path, JSON.stringify({
          type: "turn_context",
          payload: { turn_id: turn.id, collaboration_mode: { mode: "default", settings: { developer_instructions: null } } }
        }) + "\n");
      }
      t.turns.push(turn);
      t.status = { type: "active" };
      ev("turn/started", { threadId: t.id, turn });
      ok({ turn });
      break;
    }
    case "turn/steer": {
      const t = threads.get(p.threadId);
      const turn = t.turns.at(-1);
      // 模拟确定性竞态：turn/steer 飞行中途本轮先以 interrupted 结束，随后 turn/steer 才返回成功回执。
      turn.status = "interrupted";
      t.status = { type: "idle" };
      ev("turn/completed", { threadId: t.id, turn: { id: turn.id, status: "interrupted", items: [] } });
      ev("thread/status/changed", { threadId: t.id, status: { type: "idle" } });
      setTimeout(() => ok({ turnId: turn.id }), 50);
      break;
    }
    default: ok({}); break;
  }"#;
    std::fs::write(&script_path, build_node_line_script(&prelude, on_line)).unwrap();
    crate::codex_service::RunningService::for_test(spawn_mock_node_script(&script_path)).unwrap()
}

fn spawn_mock_node_script(script_path: &std::path::Path) -> tokio::process::Child {
    let mut command = crate::process::hidden_tokio_command("node");
    command.arg(script_path).kill_on_drop(true);
    command.stdin(std::process::Stdio::piped());
    command.stdout(std::process::Stdio::piped());
    command.stderr(std::process::Stdio::null());
    command.spawn().unwrap()
}

/// 防回归（阶段 0.6 返工 T11）：`turn/steer` 往返期间若目标轮次正好结束而错过终态事件，
/// 排队引导、直接引导、侧边引导、异步问答引导 4 处登记待生效后都必须立刻复核并安排核对。
#[tokio::test]
async fn codex_turn_ended_during_steer_registration_reconciles_all_four_paths() {
    let (dir, authorization) = crate::tests::harness_fixture().await;
    let controller = &authorization.controller;
    let codex = controller.engines.codex();
    codex.runtime.shutdown().await;
    codex.set_steering_recheck_delay(Duration::from_millis(40));
    codex
        .install_test_process(spawn_turn_ends_during_steer_mock(dir.path()))
        .await;
    codex.prepare().await.unwrap();

    // 建一个活跃主会话（测试直接引导、排队引导、异步问答 steer）和一个活跃临时侧边会话（测试侧边引导）。
    let start_main = async |client: &str| -> String {
        let th = codex
            .runtime
            .request(
                "thread/start",
                json!({"cwd": dir.path().to_string_lossy()}),
                None,
            )
            .await
            .unwrap()["thread"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let sent = controller
            .call_authorized(
                "send",
                json!({"threadId": th, "prompt": "初始任务", "clientUserMessageId": client}),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(sent["deliveryState"], "accepted");
        th
    };

    // 1) 排队引导（commands.rs:1702）
    let th_queued = start_main("init-q").await;
    let q = enqueue_prompt(
        &authorization,
        &th_queued,
        "排队引导遇到轮次刚结束",
        "t11-queued",
    )
    .await;
    steer_queued_message(&authorization, &th_queued, q["messageId"].as_str().unwrap()).await;

    // 2) 直接引导（commands.rs:2152）
    let th_direct = start_main("init-d").await;
    let direct = controller
        .call_authorized(
            "send",
            json!({
                "threadId": th_direct,
                "prompt": "直接引导遇到轮次刚结束",
                "clientUserMessageId": "t11-direct",
                "sendMode": "steer"
            }),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(direct["pendingSteering"], true);

    // 3) 侧边引导（sides.rs:2862）
    let th_parent = start_main("init-p").await;
    let side = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId": th_parent}),
            &authorization,
        )
        .await
        .unwrap();
    let th_side = side["threadId"].as_str().unwrap().to_owned();
    controller
        .call_authorized(
            "send",
            json!({"threadId": th_side, "prompt": "侧边初始任务", "clientUserMessageId": "init-side"}),
            &authorization,
        )
        .await
        .unwrap();
    let side_q = enqueue_prompt(
        &authorization,
        &th_side,
        "侧边引导遇到轮次刚结束",
        "t11-side",
    )
    .await;
    steer_queued_message(
        &authorization,
        &th_side,
        side_q["messageId"].as_str().unwrap(),
    )
    .await;

    // 4) `commands.rs::steer`（异步问答入口，commands.rs:2599）
    let th_async = start_main("init-a").await;
    {
        let mut proj = codex.projection.write().await;
        proj.requests.insert(
            "t11-async-req".into(),
            json!({
                "id": "req-t11",
                "method": "remote/requestUserInputAsync",
                "params": {
                    "threadId": th_async,
                    "questions": [{"id": "q1", "question": "确认继续？"}]
                }
            }),
        );
    }
    controller
        .call_authorized(
            "answer",
            json!({
                "threadId": th_async,
                "requestId": "req-t11",
                "method": "remote/requestUserInputAsync",
                "response": {
                    "answers": {
                        "q1": {"answers": ["异步回答引导遇到轮次刚结束"]}
                    }
                }
            }),
            &authorization,
        )
        .await
        .unwrap();

    for (label, tid, expected_substr) in [
        ("queued", &th_queued, "排队引导遇到轮次刚结束"),
        ("direct", &th_direct, "直接引导遇到轮次刚结束"),
        ("side", &th_side, "侧边引导遇到轮次刚结束"),
        ("steer", &th_async, "异步回答引导遇到轮次刚结束"),
    ] {
        let reconciled = wait_for_condition(Duration::from_secs(2), || async {
            read_queued_messages(&authorization, tid)
                .await
                .iter()
                .any(|m| {
                    m["paused"] == true
                        && m["prompt"]
                            .as_str()
                            .is_some_and(|p| p.contains(expected_substr))
                })
        })
        .await;
        assert!(
            reconciled,
            "T11({label})：turn/steer 往返期间轮次已结束，登记待生效后必须立刻安排核对并退回排队区"
        );
    }
    codex.release().await;
}

/// R3（只读 #3，防 T9 重排在分页轮次与单轮翻页时误传 has_turn_start）：
/// 1) 轮次列表 `itemsComplete == false` 且不含 `remoteHistoryContext` 首条提问的尾页，首条引导不能被当成本轮首条提问排除；
/// 2) 轮次列表 `itemsComplete == false` 但补回了 `remoteHistoryContext: true` 首条提问时，首条提问留在首位且后续引导照常重排；
/// 3) `scope: "items"` 翻到最老页（`latest == false`, `itemsComplete == true`）时，真正首条提问 `u0` 不得被误当引导重排到过程后面。
#[test]
fn r3_reorder_respects_items_complete_for_paginated_turns_and_items_scope() {
    let proj = crate::codex::projection::Projection::default();
    let tid = "th-r3";
    let steer_and_long_cmd = |prefix: Option<Value>| -> Vec<String> {
        let mut items = Vec::new();
        if let Some(first) = prefix {
            items.push(first);
        }
        items.push(json!({"id": "u-steer", "type": "userMessage", "sentAtMs": 20_000, "content": [{"type": "text", "text": "中途引导"}]}));
        items.push(json!({"id": "cmd-long", "type": "commandExecution", "status": "completed", "startedAtMs": 15_000}));
        let out = proj.history(
            tid,
            json!({
                "ok": true,
                "data": [{
                    "id": "turn-1",
                    "status": "completed",
                    "itemsComplete": false,
                    "items": items
                }]
            }),
            true,
        );
        out["data"][0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|it| it["id"].as_str().map(ToOwned::to_owned))
            .collect()
    };

    // 1) 轮次列表纯尾页（itemsComplete: false，首条提问在更老一页）：本页首个 userMessage 是引导，长命令须排到它上方。
    assert_eq!(
        steer_and_long_cmd(None),
        vec!["cmd-long", "u-steer"],
        "R3：itemsComplete=false 的纯尾页首条引导必须参与 T9 重排"
    );

    // 2) 轮次列表带 remoteHistoryContext 首条提问的尾页：u0 保持首位，长命令排到 u-steer 上方。
    assert_eq!(
        steer_and_long_cmd(Some(json!({
            "id": "u0",
            "type": "userMessage",
            "remoteHistoryContext": true,
            "sentAtMs": 10_000,
            "content": [{"type": "text", "text": "首条提问"}]
        }))),
        vec!["u0", "cmd-long", "u-steer"],
        "R3：带 remoteHistoryContext 首条提问的尾页应保护 u0 并重排 cmd-long 到 u-steer 上方"
    );

    // 3) scope="items" 翻到最老一页（latest=false, itemsComplete=true）：真正首条提问 u0 绝不能被当引导重排到过程后面。
    let oldest_page = proj.history(
        tid,
        json!({
            "ok": true,
            "scope": "items",
            "turnId": "turn-1",
            "itemsComplete": true,
            "data": [
                {"id": "u0", "type": "userMessage", "sentAtMs": 10_000, "content": [{"type": "text", "text": "首条提问"}]},
                {"id": "cmd-early", "type": "commandExecution", "status": "completed", "startedAtMs": 9_500}
            ]
        }),
        false,
    );
    let ids3: Vec<&str> = oldest_page["data"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|it| it["id"].as_str())
        .collect();
    assert_eq!(
        ids3,
        vec!["u0", "cmd-early"],
        "R3：itemsComplete=true 的最老页 u0 是首条提问，不得被误判为引导"
    );
}

async fn make_private_pending(
    id_suffix: &str,
    prompt: &str,
    rollout_file: &std::path::Path,
) -> PendingSteering {
    let client_id = format!("c-{id_suffix}");
    let turn_id = format!("t-{id_suffix}");
    PendingSteering {
        message_id: format!("m-{id_suffix}"),
        client_id: client_id.clone(),
        turn_id: turn_id.clone(),
        sent_at_ms: 1000,
        item: json!({"id": format!("{turn_id}-steer-{client_id}"), "type":"userMessage", "pendingSteering":true}),
        queued: Queued::new(
            json!({"prompt": prompt, "clientUserMessageId": client_id}),
            &crate::tests::service_dispatch_fixture().await.1,
        ),
        after_ids: Vec::new(),
        rollout_path: Some(rollout_file.to_string_lossy().into_owned()),
    }
}

/// R4（只读 #4，防重启仅收到 harness/connected 时正常完成轮次被误标“已暂停”）：
/// 无前置 harness/disconnected，直接收到 harness/connected 且目标轮次已在私有服务正常 completed 无错，
/// 未消费引导必须按 TurnCompleted 退回队头自动续发（paused == false），不得误标已暂停。
#[tokio::test]
async fn r4_harness_connected_reconciles_completed_turn_to_queue_head() {
    let (dir, authorization) = crate::tests::harness_fixture().await;
    let codex = authorization.controller.engines.codex();
    codex.set_steering_recheck_delay(Duration::from_millis(25));
    let (thread_id, turn_id) = setup_active_thread(&authorization, false).await;
    let client_id = "r4-connected-completed";
    let queued = enqueue_prompt(
        &authorization,
        &thread_id,
        "重启后正常完成退回队头",
        client_id,
    )
    .await;
    let pending = PendingSteering {
        message_id: queued["messageId"].as_str().unwrap().into(),
        client_id: client_id.into(),
        turn_id: turn_id.clone(),
        sent_at_ms: 1_798_500_000_000,
        item: json!({"id": format!("{turn_id}-steer-{client_id}"), "type": "userMessage", "pendingSteering": true}),
        queued: Queued::new(
            json!({"threadId": thread_id, "prompt": "重启后正常完成退回队头", "clientUserMessageId": client_id}),
            &authorization,
        ),
        after_ids: Vec::new(),
        rollout_path: None,
    };
    {
        let mut store = codex.store.lock().await;
        store
            .commit(|data| {
                if let Some(q) = data.queues.get_mut(&thread_id) {
                    q.retain(|m| m.payload["clientUserMessageId"] != client_id);
                }
                data.pending_steerings
                    .entry(thread_id.clone())
                    .or_default()
                    .push(pending.clone());
                Ok(())
            })
            .unwrap();
    }
    codex
        .projection
        .write()
        .await
        .record_pending_steering(&thread_id, pending);
    // 让 mock app-server 的该轮次直接变成正常 completed（不经 harness/disconnected）。
    finish_active_turn_completed(codex, &thread_id).await;
    // 仅通过 harness/connected 触发核对（模拟重启首次接上私有服务）。
    codex
        .observe_steering_after_ingest(
            SteeringEventSignal {
                method: "harness/connected".into(),
                thread_id: None,
                turn_id: String::new(),
                is_recovery_check: false,
                is_terminal_error: false,
                status_became_idle: false,
                turn_completed_clean: false,
            },
            Vec::new(),
        )
        .await;
    // 轮次正常完成 -> 应退回队头并自动重新发出（既不在 paused 队列，也能在 turn/start 请求里看到它被自动续发）。
    let auto_dispatched = wait_for_condition(Duration::from_secs(3), || async {
        let starts = turn_start_requests(dir.path(), &thread_id);
        let q = read_queued_messages(&authorization, &thread_id).await;
        let not_paused = !q
            .iter()
            .any(|m| m["clientUserMessageId"] == client_id && m["paused"] == true);
        not_paused
            && starts
                .iter()
                .any(|req| req["params"]["clientUserMessageId"] == client_id)
    })
    .await;
    assert!(
        auto_dispatched,
        "R4：仅收到 harness/connected 且目标轮次正常完成时，未消费引导应退回队头自动续发而非误标已暂停"
    );
    codex.release().await;
}

/// R4（只读 #4，防重启后私有服务已退出但启动不调度核对导致引导滞留）：
/// 磁盘存在遗留 pending_steerings 且对应私有服务已退出，CodexHarness 启动后无需额外操作即自动读 rollout 退回排队区标已暂停。
#[tokio::test]
async fn r4_startup_reconciles_persisted_pending_steering_when_private_server_exited() {
    let dir = tempfile::tempdir().unwrap();
    let isolated_codex_home = dir.path().join("isolated-codex-home");
    std::fs::create_dir_all(&isolated_codex_home).unwrap();
    let mut settings = crate::settings::BackendSettings::default();
    settings.codex_home_path = isolated_codex_home.to_string_lossy().into_owned();
    crate::settings::SettingsStore::new(dir.path().join("settings.json"))
        .save(&settings)
        .unwrap();
    let thread_id = "th-r4-startup";
    let rollout_path = dir.path().join("r4-startup-rollout.jsonl");
    std::fs::write(
        &rollout_path,
        format!(
            "{}\n",
            json!({
                "timestamp": "2026-12-26T00:00:00.000Z",
                "type": "event_msg",
                "payload": {"type": "task_started", "turn_id": "t-r4-startup"}
            })
        ),
    )
    .unwrap();
    let pending =
        make_private_pending("r4-startup", "重启后服务已退出应自动退回", &rollout_path).await;
    {
        let mut store = crate::codex::store::Store::open(dir.path()).unwrap();
        store
            .commit(|data| {
                data.pending_steerings
                    .insert(thread_id.into(), vec![pending.clone()]);
                Ok(())
            })
            .unwrap();
    }
    let codex = CodexHarness::new(dir.path()).unwrap();
    codex.set_steering_recheck_delay(Duration::from_millis(25));
    let returned = wait_for_condition(Duration::from_secs(4), || async {
        let snap = codex.store_read();
        snap.0.queues.get(thread_id).is_some_and(|q| {
            q.iter()
                .any(|m| m.payload["clientUserMessageId"] == "c-r4-startup" && m.state == "paused")
        })
    })
    .await;
    assert!(
        returned,
        "R4：重启加载遗留 pending_steerings 且私有服务已退出时，启动后必须主动读 rollout 退回排队区标已暂停"
    );
}
