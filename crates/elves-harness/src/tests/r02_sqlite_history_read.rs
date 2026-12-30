//! ARCH-R02 SQLite 历史响应 payload 压缩边界：
//! Claude 与 Antigravity 长会话分别测量 4/10 条首屏，经真实 `hydrateOutput` 展开后
//! 压缩前后响应字节降幅均须达到 85%。

use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::storage::{Database, Domain};
use crate::tests::desktop_authorization;
use crate::{Device, HarnessAuthorization, HarnessController, desktop};
use elves_core::{now_ms, sha256_hex};

pub(super) async fn make_desktop_auth(
    controller: &Arc<HarnessController>,
    id: &str,
    name: &str,
    token: &str,
) -> HarnessAuthorization {
    let device = Device {
        id: id.into(),
        name: name.into(),
        token_hash: sha256_hex(token),
        client_id_hash: String::new(),
        key_id: desktop::DEVICE_KEY_ID.into(),
        created_at_ms: now_ms(),
        expires_at_ms: u64::MAX,
        last_seen_at_ms: now_ms(),
        public_origin: None,
    };
    desktop_authorization(controller.authorization(device, None)).await
}

/// 递归扫描历史响应中的全部 `deferOutput` 存根，并经真实 `/api/read/hydrateOutput` 端点逐条还原原文。
pub(super) fn hydrate_all_deferred_stubs<'a>(
    controller: &'a Arc<HarnessController>,
    thread_id: &'a str,
    auth: &'a HarnessAuthorization,
    node: &'a mut Value,
) -> Pin<Box<dyn Future<Output = usize> + 'a>> {
    Box::pin(async move {
        if let Some(blob_id) = elves_session_store::deferred_stub_blob_id(node).map(str::to_owned) {
            let resp = controller
                .read_hydrate_output(&json!({ "threadId": thread_id, "blobId": blob_id }), auth)
                .await
                .expect("经真实 hydrateOutput 补水失败");
            assert_eq!(resp["ok"], json!(true));
            let content = resp["content"]
                .as_str()
                .expect("hydrateOutput 应返回字符串原文")
                .to_owned();
            *node = Value::String(content);
            return 1;
        }
        let mut count = 0usize;
        match node {
            Value::Array(items) => {
                for item in items.iter_mut() {
                    count += hydrate_all_deferred_stubs(controller, thread_id, auth, item).await;
                }
            }
            Value::Object(map) => {
                for child in map.values_mut() {
                    count += hydrate_all_deferred_stubs(controller, thread_id, auth, child).await;
                }
            }
            _ => {}
        }
        count
    })
}

pub(super) fn user_msg_item(id: &str, text: &str, sent_at_ms: Option<i64>) -> Value {
    let mut item = json!({
        "id": id,
        "type": "userMessage",
        "content": [{ "type": "text", "text": text }],
    });
    if let Some(ts) = sent_at_ms {
        item["sentAtMs"] = json!(ts);
    }
    item
}

pub(super) fn cmd_exec_item(
    id: &str,
    status: &str,
    command: Option<&str>,
    output_key: &str,
    output: &str,
) -> Value {
    let mut item = json!({
        "id": id,
        "type": "commandExecution",
        "status": status,
    });
    if let Some(cmd) = command {
        item["command"] = json!(cmd);
    }
    item[output_key] = json!(output);
    item
}

fn file_change_item(id: &str, path: &str, diff: &str) -> Value {
    json!({
        "id": id,
        "type": "fileChange",
        "status": "completed",
        "changes": [{ "path": path, "diff": diff }]
    })
}

pub(super) fn agent_msg_item(id: &str, text: &str, completed_at_ms: Option<i64>) -> Value {
    let mut item = json!({
        "id": id,
        "type": "agentMessage",
        "text": text,
    });
    if let Some(ts) = completed_at_ms {
        item["completedAtMs"] = json!(ts);
    }
    item
}

struct ConvMetaSpec<'a> {
    backend: &'a str,
    id: &'a str,
    native_id: &'a str,
    workspace: &'a str,
    executable: &'a str,
    title: &'a str,
    model: &'a str,
    created_at: u64,
    updated_at: u64,
}

fn build_conv_meta(spec: ConvMetaSpec<'_>, extra: Value) -> Value {
    let mut meta = json!({
        "backend": spec.backend,
        "id": spec.id,
        "nativeId": spec.native_id,
        "projectId": null,
        "cwd": format!("E:/workspace/{}", spec.workspace),
        "linuxCwd": format!("/mnt/e/workspace/{}", spec.workspace),
        "config": {
            "distribution": "",
            "user": "",
            "executable": spec.executable,
        },
        "title": spec.title,
        "model": spec.model,
        "effort": "high",
        "createdAt": spec.created_at,
        "updatedAt": spec.updated_at,
        "pinned": false,
        "unread": false,
        "deleted": false,
    });
    if let (Some(base), Value::Object(fields)) = (meta.as_object_mut(), extra) {
        base.extend(fields);
    }
    meta
}

pub(super) fn claude_conv_meta(
    id: &str,
    native_id: &str,
    workspace: &str,
    title: &str,
    created_at: u64,
    updated_at: u64,
    last_turn_status: &str,
    queued_messages: Option<Value>,
) -> Value {
    let mut meta = build_conv_meta(
        ConvMetaSpec {
            backend: "claude",
            id,
            native_id,
            workspace,
            executable: "C:/bin/claude.exe",
            title,
            model: "claude-sonnet-4-5",
            created_at,
            updated_at,
        },
        json!({
            "resumed": true,
            "discovered": false,
            "lastTurnStatus": last_turn_status,
            "turns": [],
            "shared": true,
        }),
    );
    if let Some(queued) = queued_messages {
        meta["queuedMessages"] = queued;
    }
    meta
}

pub(super) fn agy_conv_meta(
    id: &str,
    native_id: &str,
    workspace: &str,
    title: &str,
    model: &str,
    created_at: u64,
    updated_at: u64,
    local_projection_version: Option<u32>,
    last_turn_status: Option<&str>,
    side_parent_id: Option<&str>,
) -> Value {
    let mut meta = build_conv_meta(
        ConvMetaSpec {
            backend: "antigravity",
            id,
            native_id,
            workspace,
            executable: "C:/bin/agy.exe",
            title,
            model,
            created_at,
            updated_at,
        },
        json!({
            "discovered": false,
            "historyLoaded": true,
        }),
    );
    if let Some(version) = local_projection_version {
        meta["localProjectionVersion"] = json!(version);
    }
    if let Some(status) = last_turn_status {
        meta["lastTurnStatus"] = json!(status);
    }
    if let Some(parent_id) = side_parent_id {
        meta["side"] = json!({ "parentId": parent_id, "ephemeral": false });
    }
    meta["turns"] = json!([]);
    meta
}

pub(super) fn write_turns_files(dir: &Path, subdir: &str, files: &[(&str, &[Value])]) {
    let turns_dir = dir.join(subdir);
    std::fs::create_dir_all(&turns_dir).unwrap();
    for (id, turns) in files {
        std::fs::write(
            turns_dir.join(format!("{id}.json")),
            serde_json::to_vec(turns).unwrap(),
        )
        .unwrap();
    }
}

/// 校验历史响应的传输标记，并在 payload 压缩度量中排除不属于历史正文的审计字段。
fn take_expected_transport(value: &mut Value, expected: &str) {
    let obj = value.as_object_mut().expect("history 响应应为 JSON 对象");
    assert_eq!(
        obj.remove("executionTransport")
            .as_ref()
            .and_then(Value::as_str),
        Some(expected),
        "call_backend(\"history\") 应标注正确的 executionTransport"
    );
}

#[tokio::test]
async fn r02_sqlite_history_first_page_payload_shrink_remains_at_least_85_percent() {
    let dir = tempfile::tempdir().unwrap();
    let claude_uuid = "99999999-2222-4333-8444-555555555599";
    let claude_id = format!("claude-{claude_uuid}");
    let agy_id = "antigravity-r02-bench-40";

    let turns: Vec<Value> = (0..40usize)
        .map(|i| {
            let big_cmd = format!("turn-{i:02}-cmd-").repeat(1200); // ~16.8 KiB
            let big_diff = format!("@@ -1,2 +1,2 @@\n+turn-{i:02}-line-\n").repeat(450); // ~14.4 KiB
            let ts = 1_700_000_000_000i64 + (i as i64) * 1000;
            let items = vec![
                user_msg_item(&format!("u-{i:02}"), &format!("第 {i} 轮分析请求"), None),
                cmd_exec_item(
                    &format!("cmd-{i:02}"),
                    "completed",
                    None,
                    "aggregatedOutput",
                    &big_cmd,
                ),
                file_change_item(&format!("fc-{i:02}"), &format!("src/mod_{i}.rs"), &big_diff),
                agent_msg_item(&format!("a-{i:02}"), &format!("第 {i} 轮处理完成"), None),
            ];
            json!({
                "id": format!("bench-turn-{i:02}"),
                "status": "completed",
                "createdAtMs": ts,
                "turnStartedAtMs": ts,
                "items": items
            })
        })
        .collect();

    {
        let db = Database::open(dir.path()).unwrap();
        let cl_meta = claude_conv_meta(
            &claude_id,
            claude_uuid,
            "bench",
            "Claude 40轮基准",
            1_700_000_000_000,
            1_700_000_050_000,
            "completed",
            None,
        );
        let agy_meta = agy_conv_meta(
            agy_id,
            "agy-bench-native-40",
            "bench",
            "AGY 40轮基准",
            "gemini-3-pro",
            1_700_000_000_000,
            1_700_000_050_000,
            Some(1),
            Some("completed"),
            None,
        );
        db.write(
            Domain::Claude,
            &json!({ "conversations": { &claude_id: cl_meta } }),
        )
        .unwrap();
        db.write(
            Domain::Antigravity,
            &json!({ "conversations": { agy_id: agy_meta } }),
        )
        .unwrap();
    }
    write_turns_files(dir.path(), "claude-session-turns", &[(&claude_id, &turns)]);
    write_turns_files(dir.path(), "antigravity-session-turns", &[(agy_id, &turns)]);

    let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let auth = make_desktop_auth(
        &controller,
        "r02-desktop-device",
        "R02 历史压缩测试设备",
        "r02-desktop-device-token",
    )
    .await;

    for (label, tid, is_claude) in [
        ("claude", claude_id.as_str(), true),
        ("antigravity", agy_id, false),
    ] {
        for limit in [4usize, 10usize] {
            let req = json!({ "threadId": tid, "limit": limit });
            let mut sqlite_val = controller
                .call_backend("history", req, &auth)
                .await
                .unwrap();
            let expected_transport = if is_claude {
                "claude-wsl-stdio"
            } else {
                "antigravity-acp-stdio"
            };
            take_expected_transport(&mut sqlite_val, expected_transport);
            let mut expanded_val = sqlite_val.clone();
            let hydrated =
                hydrate_all_deferred_stubs(&controller, tid, &auth, &mut expanded_val).await;
            assert!(hydrated > 0, "{label} limit={limit} 应含 deferOutput 存根");
            let before_bytes = serde_json::to_vec(&expanded_val).unwrap().len();
            let after_bytes = serde_json::to_vec(&sqlite_val).unwrap().len();
            let reduction_pct = (1.0 - (after_bytes as f64 / before_bytes as f64)) * 100.0;
            println!(
                "R02_SQLITE_HISTORY_PAYLOAD backend={label} limit={limit} expanded_bytes={before_bytes} compact_bytes={after_bytes} reduction={reduction_pct:.2}%"
            );
            assert!(
                reduction_pct >= 85.0,
                "{label} limit={limit} 首屏响应字节降幅应 ≥ 85%，实际 {reduction_pct:.2}% ({before_bytes} -> {after_bytes})"
            );
        }
    }
}

#[tokio::test]
async fn opt055_pb2_cold_10_sessions_four_readonly_endpoints_zero_hydration() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-pb2");
    let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
    ctrl.engines
        .antigravity()
        .test_set_gemini_root(Some(gemini_root.clone()));
    let auth = make_desktop_auth(
        &ctrl,
        "opt055-pb2-device",
        "OPT-055 PB-2 只读零冷读设备",
        "opt055-pb2-token",
    )
    .await;

    let mut cl_ids = Vec::with_capacity(10);
    let mut agy_ids = Vec::with_capacity(10);
    for idx in 0..10usize {
        let cl_uuid = format!("eeeeeeee-1111-4222-8333-4444444444{idx:02}");
        let cl_id = format!("claude-{cl_uuid}");
        let cl_client_id = format!("cl-pb2-msg-{idx}");
        let mut cl_turn = json!({
            "id": cl_client_id,
            "status": "completed",
            "createdAtMs": 1_700_000_000_000i64 + idx as i64 * 1000,
            "turnStartedAtMs": 1_700_000_000_000i64 + idx as i64 * 1000,
            "items": [
                user_msg_item(&format!("cl-u-{idx}"), &format!("Claude 冷读问题 {idx}"), None),
                agent_msg_item(&format!("cl-a-{idx}"), &format!("Claude 冷读回复 {idx}"), None),
            ]
        });
        {
            let mut turn_mut = elves_protocol_types::TurnMut::new(&mut cl_turn);
            turn_mut.set_metrics_version(4);
            turn_mut.set_metrics_requests(json!({
                format!("req-{idx}"): {
                    "inputTokens": 100,
                    "outputTokens": 20,
                    "billingParts": [],
                    "requestDurationMs": 120
                }
            }));
        }
        ctrl.engines
            .claude()
            .test_create_conversation_and_save(
                &cl_id,
                &cl_uuid,
                &format!("Claude 冷会话 {idx}"),
                cl_turn,
            )
            .await
            .unwrap();
        cl_ids.push((cl_id, cl_client_id));

        let agy_native = format!("11111111-2222-4333-8444-5555555555{idx:02}");
        let agy_id = format!("antigravity-{agy_native}");
        let agy_client_id = format!("agy-pb2-msg-{idx}");
        let logs_dir = gemini_root
            .join("antigravity")
            .join("brain")
            .join(&agy_native)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let transcript_path = logs_dir.join("transcript_full.jsonl");
        let rows = format!(
            "{}\n{}\n",
            json!({"type":"USER_INPUT","step_index":0,"status":"DONE","created_at":"1970-01-01T00:00:01Z","content":format!("AGY 冷读问题 {idx}")}),
            json!({"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"1970-01-01T00:00:02Z","content":format!("AGY 冷读回复 {idx}"),"input_tokens":100,"cache_read_tokens":0,"output_tokens":20}),
        );
        std::fs::write(&transcript_path, rows.as_bytes()).unwrap();
        let meta = std::fs::metadata(&transcript_path).unwrap();
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let file_len = meta.len();

        let agy_turn = json!({
            "id": format!("agy-pb2-turn-{idx}"),
            "status": "completed",
            "turnStartedAtMs": 1_700_000_000_000i64 + idx as i64 * 1000,
            "items": [
                {
                    "id": format!("agy-u-{idx}"),
                    "type": "userMessage",
                    "clientId": agy_client_id,
                    "status": "completed",
                    "sentAtMs": 1_700_000_000_000i64 + idx as i64 * 1000,
                    "content": [{ "type": "text", "text": format!("AGY 冷读问题 {idx}") }]
                },
                agent_msg_item(&format!("agy-a-{idx}"), &format!("AGY 冷读回复 {idx}"), None),
            ]
        });
        ctrl.engines
            .antigravity()
            .test_create_conversation_and_save(
                &agy_id,
                &agy_native,
                &format!("AGY 冷会话 {idx}"),
                agy_turn,
            )
            .await
            .unwrap();
        ctrl.engines
            .antigravity()
            .test_seed_transcript_watermark(&agy_id, mtime_ms, file_len)
            .await
            .unwrap();
        agy_ids.push((agy_id, agy_client_id));
    }

    // 全部 20 个已落盘会话驱逐至 0 字节冷态，并记录驱逐前计数。
    assert_eq!(
        ctrl.engines.claude().turn_cache().evict_idle_to_budget(0),
        10
    );
    assert_eq!(
        ctrl.engines
            .antigravity()
            .turn_cache()
            .evict_idle_to_budget(0),
        10
    );
    let cl_before = ctrl.engines.claude().turn_cache().stats();
    let agy_before = ctrl.engines.antigravity().turn_cache().stats();
    assert_eq!(cl_before.loaded_sessions, 0);
    assert_eq!(cl_before.total_bytes, 0);
    assert_eq!(agy_before.loaded_sessions, 0);
    assert_eq!(agy_before.total_bytes, 0);

    // 依次经真实 HarnessController 路由调用四类只读接口：history / thread(conversation) / sessionMetrics / sendState(queueSendState)。
    for (id, client_id) in cl_ids.iter().chain(agy_ids.iter()) {
        let hist = ctrl
            .call_backend("history", json!({ "threadId": id, "limit": 10 }), &auth)
            .await
            .unwrap();
        assert_eq!(hist["ok"], json!(true), "{id} history 应成功");

        let detail = ctrl
            .call_backend("thread", json!({ "threadId": id }), &auth)
            .await
            .unwrap();
        assert_eq!(detail["ok"], json!(true), "{id} detail 应成功");
        assert_eq!(
            detail["thread"]["historyFingerprint"]["turnCount"],
            json!(1),
            "{id} 冷会话 detail 应精确返回 historyFingerprint.turnCount"
        );

        let metrics = ctrl
            .call_backend("sessionMetrics", json!({ "threadId": id }), &auth)
            .await
            .unwrap();
        assert_eq!(metrics["ok"], json!(true), "{id} sessionMetrics 应成功");
        assert!(
            metrics["metrics"].is_object(),
            "{id} 冷会话 sessionMetrics.metrics 不得退化为 null，实测：{metrics}"
        );
        if let Some(agy_idx) = agy_ids.iter().position(|(aid, _)| aid == id) {
            assert_eq!(
                metrics["metrics"]["turnId"],
                json!(format!("agy-pb2-turn-{agy_idx}")),
                "{id} AGY 冷会话 sessionMetrics.turnId 必须保留托管轮次 ID"
            );
        }

        let send_state = ctrl
            .call_backend(
                "sendState",
                json!({ "threadId": id, "clientUserMessageId": client_id }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(send_state["ok"], json!(true), "{id} queueSendState 应成功");
        assert_eq!(
            send_state["confirmed"],
            json!(true),
            "{id} 冷会话 queueSendState 应仍准确确认已落盘回执"
        );
    }

    let cl_after = ctrl.engines.claude().turn_cache().stats();
    let agy_after = ctrl.engines.antigravity().turn_cache().stats();
    assert_eq!(
        cl_after.loaded_sessions, 0,
        "Claude 10 个冷会话调用四类只读接口后 loaded_sessions 必须为 0，实测：{cl_after:?}"
    );
    assert_eq!(cl_after.total_bytes, 0);
    assert_eq!(cl_after.evictions, cl_before.evictions);
    assert_eq!(
        agy_after.loaded_sessions, 0,
        "AGY 10 个冷会话调用四类只读接口后 loaded_sessions 必须为 0，实测：{agy_after:?}"
    );
    assert_eq!(agy_after.total_bytes, 0);
    assert_eq!(agy_after.evictions, agy_before.evictions);
    assert_eq!(
        ctrl.engines.claude().memory_stats().await["pinnedViewBytes"],
        json!(0)
    );
    assert_eq!(
        ctrl.engines.antigravity().memory_stats()["pinnedViewBytes"],
        json!(0)
    );
}

#[tokio::test]
async fn opt055_rw1_cold_session_metrics_skips_deferred_blobs_and_hits_bounded_cache() {
    let dir = tempfile::tempdir().unwrap();
    let gemini_root = dir.path().join("gemini-rw1");
    let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
    ctrl.engines
        .antigravity()
        .test_set_gemini_root(Some(gemini_root.clone()));
    let auth = make_desktop_auth(
        &ctrl,
        "opt055-rw1-device",
        "OPT-055 RW-1 冷统计零解压设备",
        "opt055-rw1-token",
    )
    .await;

    let cl_uuid = "ffffffff-1111-4222-8333-444444444401";
    let cl_id = format!("claude-{cl_uuid}");
    let agy_native = "22222222-3333-4444-8555-666666666601";
    let agy_id = format!("antigravity-{agy_native}");
    let big_pad = "Z".repeat(elves_session_store::DEFAULT_DEFER_OUTPUT_BYTES + 2048);

    let make_cl_turn = |idx: usize| -> Value {
        let mut turn = json!({
            "id": format!("cl-rw1-turn-{idx}"),
            "status": "completed",
            "createdAtMs": 1_700_000_000_000i64 + idx as i64 * 1000,
            "turnStartedAtMs": 1_700_000_000_000i64 + idx as i64 * 1000,
            "items": [
                user_msg_item(&format!("cl-rw1-u-{idx}"), &format!("Claude RW-1 问题 {idx}"), None),
                cmd_exec_item(
                    &format!("cl-rw1-cmd-{idx}"),
                    "completed",
                    Some("echo big"),
                    "aggregatedOutput",
                    &format!("cl-blob-{idx}-{big_pad}"),
                ),
                agent_msg_item(&format!("cl-rw1-a-{idx}"), &format!("Claude RW-1 回复 {idx}"), None),
            ]
        });
        let mut turn_mut = elves_protocol_types::TurnMut::new(&mut turn);
        turn_mut.set_metrics_version(4);
        turn_mut.set_metrics_requests(json!({
            format!("cl-rw1-req-{idx}"): {
                "inputTokens": 100,
                "outputTokens": 20,
                "steps": 1,
                "billingParts": [],
                "requestDurationMs": 120
            }
        }));
        turn
    };

    let make_agy_turn = |idx: usize| -> Value {
        json!({
            "id": format!("agy-rw1-turn-{idx}"),
            "status": "completed",
            "turnStartedAtMs": 1_700_000_000_000i64 + idx as i64 * 1000,
            "items": [
                {
                    "id": format!("agy-rw1-u-{idx}"),
                    "type": "userMessage",
                    "clientId": format!("agy-rw1-client-{idx}"),
                    "status": "completed",
                    "sentAtMs": 1_700_000_000_000i64 + idx as i64 * 1000,
                    "content": [{ "type": "text", "text": format!("AGY RW-1 问题 {idx}") }]
                },
                cmd_exec_item(
                    &format!("agy-rw1-cmd-{idx}"),
                    "completed",
                    Some("echo big"),
                    "aggregatedOutput",
                    &format!("agy-blob-{idx}-{big_pad}"),
                ),
                agent_msg_item(&format!("agy-rw1-a-{idx}"), &format!("AGY RW-1 回复 {idx}"), None),
            ]
        })
    };

    // 写入 10 轮已封顶 Claude 会话与 10 轮 AGY 会话，每轮含独立超阈值 commandExecution 大输出。
    ctrl.engines
        .claude()
        .test_create_conversation_and_save(
            &cl_id,
            cl_uuid,
            "Claude RW-1 冷统计会话",
            make_cl_turn(0),
        )
        .await
        .unwrap();
    for idx in 1..10usize {
        ctrl.engines
            .claude()
            .test_push_turn_and_save(&cl_id, make_cl_turn(idx))
            .await
            .unwrap();
    }

    let logs_dir = gemini_root
        .join("antigravity")
        .join("brain")
        .join(agy_native)
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_path = logs_dir.join("transcript_full.jsonl");
    let mut agy_rows = String::new();
    for idx in 0..10usize {
        let step_u = idx * 2;
        let step_a = idx * 2 + 1;
        agy_rows.push_str(&format!(
            "{}\n{}\n",
            json!({"type":"USER_INPUT","step_index":step_u,"status":"DONE","created_at":format!("1970-01-01T00:00:{:02}Z", step_u + 1),"content":format!("AGY RW-1 问题 {idx}")}),
            json!({"type":"PLANNER_RESPONSE","step_index":step_a,"status":"DONE","created_at":format!("1970-01-01T00:00:{:02}Z", step_a + 1),"content":format!("AGY RW-1 回复 {idx}"),"input_tokens":100,"cache_read_tokens":0,"output_tokens":20}),
        ));
    }
    std::fs::write(&transcript_path, agy_rows.as_bytes()).unwrap();
    let meta = std::fs::metadata(&transcript_path).unwrap();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let file_len = meta.len();

    ctrl.engines
        .antigravity()
        .test_create_conversation_and_save(
            &agy_id,
            agy_native,
            "AGY RW-1 冷统计会话",
            make_agy_turn(0),
        )
        .await
        .unwrap();
    for idx in 1..10usize {
        ctrl.engines
            .antigravity()
            .test_push_turn_and_save(&agy_id, make_agy_turn(idx))
            .await
            .unwrap();
    }
    ctrl.engines
        .antigravity()
        .test_seed_transcript_watermark(&agy_id, mtime_ms, file_len)
        .await
        .unwrap();

    // 驱逐至 0 字节冷态，并确认 session_item_outputs 至少拆入 20 条 Blob，再将全部 Blob 损坏为 X'FF'。
    assert_eq!(
        ctrl.engines.claude().turn_cache().evict_idle_to_budget(0),
        1
    );
    assert_eq!(
        ctrl.engines
            .antigravity()
            .turn_cache()
            .evict_idle_to_budget(0),
        1
    );
    let db_path = dir.path().join("session-store.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let blob_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM session_item_outputs", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(
            blob_count >= 20,
            "应拆入 >= 20 条大输出 Blob，实际 {blob_count}"
        );
        conn.execute(
            "UPDATE session_item_outputs SET compressed_blob = X'FF'",
            [],
        )
        .unwrap();
    }

    // 连续调用 3 次 sessionMetrics：任何分支若触碰/解压 session_item_outputs 都会直接失败或退化为 null，
    // 且 6 次请求合计仅首次读取 session_turns（Claude +1、AGY +1），第 2、3 次 100% 命中冷基线缓存（+0 次读库）。
    let loads_before = ctrl
        .engines
        .session_store()
        .unhydrated_session_turns_loads();
    for round in 0..3usize {
        let cl_resp = ctrl
            .call_backend("sessionMetrics", json!({ "threadId": cl_id }), &auth)
            .await
            .unwrap();
        assert_eq!(cl_resp["ok"], json!(true), "Claude 第 {round} 次应成功");
        assert_eq!(
            cl_resp["metrics"]["totalTokens"],
            json!(1200),
            "Claude 第 {round} 次冷统计 totalTokens 应为 1200，实测：{cl_resp}"
        );
        assert_eq!(
            cl_resp["metrics"]["turnTokens"],
            json!(120),
            "Claude 第 {round} 次冷统计 turnTokens 应为 120，实测：{cl_resp}"
        );

        let agy_resp = ctrl
            .call_backend("sessionMetrics", json!({ "threadId": agy_id }), &auth)
            .await
            .unwrap();
        assert_eq!(agy_resp["ok"], json!(true), "AGY 第 {round} 次应成功");
        assert!(
            agy_resp["metrics"].is_object(),
            "AGY 第 {round} 次冷统计不得退化为 null，实测：{agy_resp}"
        );
        assert_eq!(
            agy_resp["metrics"]["totalTokens"],
            json!(1200),
            "AGY 第 {round} 次冷统计 totalTokens 应为 1200，实测：{agy_resp}"
        );
        assert_eq!(
            agy_resp["metrics"]["turnId"],
            json!("agy-rw1-turn-9"),
            "AGY 第 {round} 次冷统计应保留托管末轮 turnId，实测：{agy_resp}"
        );
    }
    let loads_after_three_rounds = ctrl
        .engines
        .session_store()
        .unhydrated_session_turns_loads();
    assert_eq!(
        loads_after_three_rounds - loads_before,
        2,
        "Claude + AGY 连续 3 轮共 6 次冷 sessionMetrics 必须仅读取 2 次 session_turns（首次各 1 次，第 2/3 次命中冷缓存 +0）"
    );

    // 缓存失效验证 ①：Claude 切换模型后立即失效重算（+1），再查命中新缓存（+0）。
    ctrl.engines
        .claude()
        .test_set_model(&cl_id, "claude-opus-4-6")
        .await
        .unwrap();
    let cl_recomputed = ctrl
        .call_backend("sessionMetrics", json!({ "threadId": cl_id }), &auth)
        .await
        .unwrap();
    assert_eq!(cl_recomputed["metrics"]["totalTokens"], json!(1200));
    let loads_after_cl_model = ctrl
        .engines
        .session_store()
        .unhydrated_session_turns_loads();
    assert_eq!(
        loads_after_cl_model - loads_after_three_rounds,
        1,
        "Claude 切换模型后冷统计缓存必须失效重算 1 次"
    );
    let _ = ctrl
        .call_backend("sessionMetrics", json!({ "threadId": cl_id }), &auth)
        .await
        .unwrap();
    assert_eq!(
        ctrl.engines
            .session_store()
            .unhydrated_session_turns_loads(),
        loads_after_cl_model,
        "Claude 新模型冷缓存再次查询必须 +0 次 SQLite 读取"
    );

    // 缓存失效验证 ②：AGY 本地转录文件增长后立即失效重算并反映新 totalTokens=1320（+1），再查命中新缓存（+0）。
    let extra_rows = format!(
        "{}\n{}\n",
        json!({"type":"USER_INPUT","step_index":20,"status":"DONE","created_at":"1970-01-01T00:00:25Z","content":"AGY RW-1 追加问题"}),
        json!({"type":"PLANNER_RESPONSE","step_index":21,"status":"DONE","created_at":"1970-01-01T00:00:26Z","content":"AGY RW-1 追加回复","input_tokens":100,"cache_read_tokens":0,"output_tokens":20}),
    );
    std::fs::write(
        &transcript_path,
        format!("{agy_rows}{extra_rows}").as_bytes(),
    )
    .unwrap();
    let agy_recomputed = ctrl
        .call_backend("sessionMetrics", json!({ "threadId": agy_id }), &auth)
        .await
        .unwrap();
    assert_eq!(
        agy_recomputed["metrics"]["totalTokens"],
        json!(1320),
        "AGY 转录文件增长后冷统计缓存必须失效并重算出 1320，实测：{agy_recomputed}"
    );
    let loads_after_agy_grow = ctrl
        .engines
        .session_store()
        .unhydrated_session_turns_loads();
    assert_eq!(
        loads_after_agy_grow - loads_after_cl_model,
        1,
        "AGY 转录增长后冷统计缓存必须失效重算 1 次"
    );
    let _ = ctrl
        .call_backend("sessionMetrics", json!({ "threadId": agy_id }), &auth)
        .await
        .unwrap();
    assert_eq!(
        ctrl.engines
            .session_store()
            .unhydrated_session_turns_loads(),
        loads_after_agy_grow,
        "AGY 新转录水位冷缓存再次查询必须 +0 次 SQLite 读取"
    );

    assert_eq!(
        ctrl.engines.claude().turn_cache().stats().loaded_sessions,
        0
    );
    assert_eq!(
        ctrl.engines
            .antigravity()
            .turn_cache()
            .stats()
            .loaded_sessions,
        0
    );
}

#[tokio::test]
async fn opt055_rw2_agy_and_claude_cold_deep_25_turns_queue_send_state_preserves_receipt_and_clears_unknown()
 {
    let dir = tempfile::tempdir().unwrap();
    let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let auth = make_desktop_auth(
        &ctrl,
        "opt055-rw2-device",
        "OPT-055 RW-2 深历史冷回执设备",
        "opt055-rw2-token",
    )
    .await;

    let cl_uuid = "ffffffff-2222-4333-8444-555555555502";
    let cl_id = format!("claude-{cl_uuid}");
    let agy_native = "33333333-4444-4555-8666-777777777702";
    let agy_id = format!("antigravity-{agy_native}");
    let base_ts: u64 = 1_700_000_000_000;

    let make_cl_turn = |idx: usize| -> Value {
        let ts = base_ts + idx as u64 * 1000;
        json!({
            "id": format!("cl-rw2-msg-{idx}"),
            "status": "completed",
            "createdAtMs": ts,
            "turnStartedAtMs": ts,
            "items": [
                user_msg_item(&format!("cl-rw2-u-{idx}"), &format!("Claude 深历史 {idx}"), Some(ts as i64)),
                agent_msg_item(&format!("cl-rw2-a-{idx}"), &format!("Claude 深回复 {idx}"), Some((ts + 100) as i64)),
            ]
        })
    };
    let make_agy_turn = |idx: usize| -> Value {
        let ts = base_ts + idx as u64 * 1000;
        json!({
            "id": format!("agy-rw2-turn-{idx}"),
            "status": "completed",
            "turnStartedAtMs": ts,
            "items": [
                {
                    "id": format!("agy-rw2-u-{idx}"),
                    "type": "userMessage",
                    "clientId": format!("agy-rw2-msg-{idx}"),
                    "status": "completed",
                    "sentAtMs": ts,
                    "content": [{ "type": "text", "text": format!("AGY 深历史 {idx}") }]
                },
                agent_msg_item(&format!("agy-rw2-a-{idx}"), &format!("AGY 深回复 {idx}"), Some((ts + 100) as i64)),
            ]
        })
    };

    ctrl.engines
        .claude()
        .test_create_conversation_and_save(&cl_id, cl_uuid, "Claude 25 轮冷会话", make_cl_turn(0))
        .await
        .unwrap();
    ctrl.engines
        .antigravity()
        .test_create_conversation_and_save(&agy_id, agy_native, "AGY 25 轮冷会话", make_agy_turn(0))
        .await
        .unwrap();
    for idx in 1..25usize {
        ctrl.engines
            .claude()
            .test_push_turn_and_save(&cl_id, make_cl_turn(idx))
            .await
            .unwrap();
        ctrl.engines
            .antigravity()
            .test_push_turn_and_save(&agy_id, make_agy_turn(idx))
            .await
            .unwrap();
    }

    // 在 AGY remoteQueue.messages 挂载第 0 轮残留 unknown 待核销项，再双引擎驱逐至 0 字节冷态。
    ctrl.engines
        .antigravity()
        .test_insert_unknown_queue_message(&agy_id, "agy-rw2-msg-0")
        .await
        .unwrap();
    assert!(
        ctrl.engines
            .antigravity()
            .test_queue_has_message(&agy_id, "agy-rw2-msg-0")
    );
    assert_eq!(
        ctrl.engines.claude().turn_cache().evict_idle_to_budget(0),
        1
    );
    assert_eq!(
        ctrl.engines
            .antigravity()
            .turn_cache()
            .evict_idle_to_budget(0),
        1
    );

    // 分别查询第 1 轮与第 0 轮（远超最近 20 轮窗口）。
    for idx in [1usize, 0usize] {
        let expected_ts = base_ts + idx as u64 * 1000;
        let agy_state = ctrl
            .call_backend(
                "sendState",
                json!({
                    "threadId": agy_id,
                    "clientUserMessageId": format!("agy-rw2-msg-{idx}")
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(agy_state["ok"], json!(true));
        assert_eq!(
            agy_state["confirmed"],
            json!(true),
            "AGY 25 轮冷会话第 {idx} 轮应返回 confirmed=true，实测：{agy_state}"
        );
        assert_eq!(
            agy_state["deliveryState"],
            json!("accepted"),
            "AGY 25 轮冷会话第 {idx} 轮应返回 accepted，实测：{agy_state}"
        );
        assert_eq!(
            agy_state["sentAtMs"],
            json!(expected_ts),
            "AGY 25 轮冷会话第 {idx} 轮应保留真实 sentAtMs，实测：{agy_state}"
        );

        let cl_state = ctrl
            .call_backend(
                "sendState",
                json!({
                    "threadId": cl_id,
                    "clientUserMessageId": format!("cl-rw2-msg-{idx}")
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(cl_state["ok"], json!(true));
        assert_eq!(
            cl_state["confirmed"],
            json!(true),
            "Claude 25 轮冷会话第 {idx} 轮应返回 confirmed=true，实测：{cl_state}"
        );
        assert_eq!(
            cl_state["deliveryState"],
            json!("accepted"),
            "Claude 25 轮冷会话第 {idx} 轮应返回 accepted，实测：{cl_state}"
        );
        assert_eq!(
            cl_state["sentAtMs"],
            json!(expected_ts),
            "Claude 25 轮冷会话第 {idx} 轮应保留真实 sentAtMs，实测：{cl_state}"
        );
    }

    assert!(
        !ctrl
            .engines
            .antigravity()
            .test_queue_has_message(&agy_id, "agy-rw2-msg-0"),
        "AGY 第 0 轮残留 unknown 队列项必须在查获深历史回执后被自动核销清空"
    );
    assert_eq!(
        ctrl.engines.claude().turn_cache().stats().loaded_sessions,
        0
    );
    assert_eq!(
        ctrl.engines
            .antigravity()
            .turn_cache()
            .stats()
            .loaded_sessions,
        0
    );
}
