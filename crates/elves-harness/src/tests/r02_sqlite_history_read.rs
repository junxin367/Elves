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

pub(super) fn seed_sqlite_turns(
    dir: &Path,
    backend: &str,
    entries: &[(&str, &str, &str, u64, u64, &[Value])],
) {
    let store = elves_session_store::SessionStore::open(dir.join("session-store.db")).unwrap();
    for (id, native_id, title, created_at, updated_at, turns) in entries {
        let mut meta = elves_session_store::SessionMeta::new(
            (*id).to_owned(),
            backend.to_owned(),
            format!("{backend}:local"),
            (*native_id).to_owned(),
            (*title).to_owned(),
            i64::try_from(*created_at).unwrap_or(i64::MAX),
            i64::try_from(*updated_at).unwrap_or(i64::MAX),
        );
        meta.content_generation = 1;
        let dirty_turns: Vec<(i64, &Value)> = turns
            .iter()
            .enumerate()
            .map(|(idx, turn)| (idx as i64, turn))
            .collect();
        let patch = elves_session_store::IncrementalTurnPatch {
            total_active_turns: turns.len(),
            dirty_turns,
        };
        store.sync_turns_incremental(&meta, &patch).unwrap();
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
    seed_sqlite_turns(
        dir.path(),
        "claude",
        &[(
            &claude_id,
            claude_uuid,
            "Claude 40轮基准",
            1_700_000_000_000,
            1_700_000_050_000,
            &turns,
        )],
    );
    seed_sqlite_turns(
        dir.path(),
        "antigravity",
        &[(
            agy_id,
            "agy-bench-native-40",
            "AGY 40轮基准",
            1_700_000_000_000,
            1_700_000_050_000,
            &turns,
        )],
    );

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
