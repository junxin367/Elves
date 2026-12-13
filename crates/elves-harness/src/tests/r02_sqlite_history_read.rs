//! ARCH-R02 阶段 A（读路径切换）门禁验证：
//! 1. Claude 与 Antigravity 多场景夹具（回退、分叉、压缩、侧边、子智能体、排队、停止）
//!    新 SQLite 主读路径经 `/api/read/hydrateOutput` 补水后与旧内存路径逐字段 100% 一致；
//! 2. 冷会话经 `/api/read/history`（及 Read-Over-WS 同名动作）惰性导入并分页读取时不唤醒 `OnceLock`；
//! 3. 长会话首屏响应字节下降幅度实测。

use std::sync::Arc;

use serde_json::{Value, json};

use crate::storage::{Database, Domain};
use crate::tests::desktop_authorization;
use crate::{Device, HarnessAuthorization, HarnessController, desktop};
use elves_core::{now_ms, sha256_hex};

async fn make_desktop_auth(controller: &Arc<HarnessController>) -> HarnessAuthorization {
    let device = Device {
        id: "r02-desktop-device".into(),
        name: "R02 阶段 A 测试设备".into(),
        token_hash: sha256_hex("r02-desktop-device-token"),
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
async fn hydrate_all_deferred_stubs(
    controller: &Arc<HarnessController>,
    thread_id: &str,
    auth: &HarnessAuthorization,
    value: &mut Value,
) -> usize {
    let mut hydrated_count = 0usize;
    let mut stack: Vec<*mut Value> = vec![value as *mut Value];
    while let Some(ptr) = stack.pop() {
        // SAFETY: 每个可变指针均指向当前独占拥有的 `value` 树中的互不重叠节点，且在单线程循环内顺序消费。
        let node = unsafe { &mut *ptr };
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
            hydrated_count += 1;
            continue;
        }
        match node {
            Value::Array(items) => {
                for item in items.iter_mut() {
                    stack.push(item as *mut Value);
                }
            }
            Value::Object(map) => {
                for child in map.values_mut() {
                    stack.push(child as *mut Value);
                }
            }
            _ => {}
        }
    }
    hydrated_count
}

fn build_claude_scenario_turns(huge_cmd: &str, huge_diff: &str, branch_tag: &str) -> Vec<Value> {
    vec![
        // 轮 0：带历史 plan 与大输出命令/变更（验证较早轮次 plan 透传与大输出拆离补水）
        json!({
            "id": format!("cl-{branch_tag}-t0"),
            "status": "completed",
            "createdAtMs": 1_700_000_000_000i64,
            "_nativeEditable": true,
            "plan": [
                { "id": "todo-0", "subject": "核对架构基线", "status": "completed" },
                { "id": "todo-1", "subject": "切换 SQLite 读路径", "status": "in_progress" }
            ],
            "items": [
                {
                    "id": "cu-0",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": format!("[{branch_tag}] 第一轮排查") }]
                },
                {
                    "id": "cmd-0",
                    "type": "commandExecution",
                    "status": "completed",
                    "command": "cargo check",
                    "aggregatedOutput": huge_cmd
                },
                {
                    "id": "fc-0",
                    "type": "fileChange",
                    "status": "completed",
                    "changes": [
                        { "path": "crates/elves-harness/src/claude.rs", "diff": huge_diff }
                    ]
                },
                {
                    "id": "ca-0",
                    "type": "agentMessage",
                    "text": "第一轮已完成排查"
                }
            ]
        }),
        // 轮 1：压缩轮（contextCompaction）
        json!({
            "id": format!("cl-{branch_tag}-t1-compact"),
            "status": "completed",
            "createdAtMs": 1_700_000_010_000i64,
            "items": [
                {
                    "id": "cc-1",
                    "type": "contextCompaction",
                    "summary": "已自动压缩早期上下文"
                }
            ]
        }),
        // 轮 2：子智能体调用 + 显式更新后的空 plan（校验 sessionPlan 尊重最后一次显式快照）
        json!({
            "id": format!("cl-{branch_tag}-t2-subagent"),
            "status": "completed",
            "createdAtMs": 1_700_000_020_000i64,
            "plan": [
                { "id": "todo-2", "subject": "验证子智能体汇总", "status": "completed" }
            ],
            "items": [
                {
                    "id": "cu-2",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "委托子智能体检查日志" }]
                },
                {
                    "id": "sub-2",
                    "type": "collabAgentToolCall",
                    "tool": "Agent",
                    "status": "completed",
                    "output": huge_cmd
                },
                {
                    "id": "ca-2",
                    "type": "agentMessage",
                    "text": "子智能体检查完成"
                }
            ]
        }),
        // 轮 3：停止/中断轮（interrupted + error）
        json!({
            "id": format!("cl-{branch_tag}-t3-stopped"),
            "status": "interrupted",
            "createdAtMs": 1_700_000_030_000i64,
            "error": { "message": "用户主动停止" },
            "items": [
                {
                    "id": "cu-3",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "执行大范围扫描" }]
                },
                {
                    "id": "cmd-3",
                    "type": "commandExecution",
                    "status": "interrupted",
                    "output": huge_cmd
                }
            ]
        }),
        // 轮 4：带排队/引导状态的最新轮
        json!({
            "id": format!("cl-{branch_tag}-t4-queued"),
            "status": "completed",
            "createdAtMs": 1_700_000_040_000i64,
            "_nativeEditable": true,
            "items": [
                {
                    "id": "cu-4",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "继续总结结论" }]
                },
                {
                    "id": "ca-4",
                    "type": "agentMessage",
                    "text": "全部检查通过"
                }
            ]
        }),
    ]
}

fn build_agy_scenario_turns(
    huge_cmd: &str,
    huge_diff: &str,
    branch_tag: &str,
    subagent_native_id: &str,
) -> Vec<Value> {
    vec![
        // 轮 0：检查点 + 压缩 + 大工具输出 + 文件 diff
        json!({
            "id": format!("agy-{branch_tag}-t0"),
            "status": "completed",
            "turnStartedAtMs": 1_700_000_000_000i64,
            "items": [
                {
                    "id": "au-0",
                    "type": "userMessage",
                    "sentAtMs": 1_700_000_000_000i64,
                    "content": [{ "type": "text", "text": format!("[{branch_tag}] 检查核心构建") }]
                },
                {
                    "id": "acmd-0",
                    "type": "commandExecution",
                    "status": "completed",
                    "aggregatedOutput": huge_cmd
                },
                {
                    "id": "afc-0",
                    "type": "fileChange",
                    "status": "completed",
                    "changes": [
                        { "path": "crates/elves-harness/src/antigravity/mod.rs", "diff": huge_diff }
                    ]
                },
                {
                    "id": "acp-0",
                    "type": "contextCompaction",
                    "nativeCheckpointStep": 4u64,
                    "summary": "检查点自动压缩"
                },
                {
                    "id": "aa-0",
                    "type": "agentMessage",
                    "completedAtMs": 1_700_000_005_000i64,
                    "text": "构建与压缩检查完成"
                }
            ]
        }),
        // 轮 1：子智能体卡片（携带内部 `_agySubagentNativeId` 供 `decorate_turn_with_native` 生成 `agentThreadId`）
        json!({
            "id": format!("agy-{branch_tag}-t1-subagent"),
            "status": "completed",
            "turnStartedAtMs": 1_700_000_010_000i64,
            "items": [
                {
                    "id": "au-1",
                    "type": "userMessage",
                    "sentAtMs": 1_700_000_010_000i64,
                    "content": [{ "type": "text", "text": "启动子智能体核对" }]
                },
                {
                    "id": "asub-1",
                    "type": "collabAgentToolCall",
                    "tool": "invoke_subagent",
                    "status": "completed",
                    "_agySubagentNativeId": subagent_native_id,
                    "output": huge_cmd
                },
                {
                    "id": "aa-1",
                    "type": "agentMessage",
                    "completedAtMs": 1_700_000_015_000i64,
                    "text": "子智能体核对完成"
                }
            ]
        }),
        // 轮 2：停止/中断 + 遗留 pendingSteering 剥离校验
        json!({
            "id": format!("agy-{branch_tag}-t2-stopped"),
            "status": "interrupted",
            "turnStartedAtMs": 1_700_000_020_000i64,
            "error": { "message": "手动中断执行" },
            "items": [
                {
                    "id": "au-2",
                    "type": "userMessage",
                    "sentAtMs": 1_700_000_020_000i64,
                    "pendingSteering": true,
                    "content": [{ "type": "text", "text": "暂停长耗时扫描" }]
                },
                {
                    "id": "acmd-2",
                    "type": "commandExecution",
                    "status": "interrupted",
                    "stdout": huge_cmd
                }
            ]
        }),
        // 轮 3：最新可编辑终态轮（验证 SQLite 读路径精准算出 editable: true）
        json!({
            "id": format!("agy-{branch_tag}-t3-editable"),
            "status": "completed",
            "turnStartedAtMs": 1_700_000_030_000i64,
            "items": [
                {
                    "id": "au-3",
                    "type": "userMessage",
                    "sentAtMs": 1_700_000_030_000i64,
                    "content": [{ "type": "text", "text": "给出最终结论" }]
                },
                {
                    "id": "aa-3",
                    "type": "agentMessage",
                    "completedAtMs": 1_700_000_035_000i64,
                    "text": "最终结论已整理完毕"
                }
            ]
        }),
    ]
}

/// `call_backend("history", ...)` 会在外层注入审计字段 `executionTransport`，裸引擎 `history*` 不注入。
/// 校验该字段与预期一致后移除，再与旧路径做完整逐字段相等断言。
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
async fn r02_phase_a_claude_sqlite_history_matches_legacy_field_for_field_across_scenarios() {
    let dir = tempfile::tempdir().unwrap();
    let main_uuid = "11111111-2222-4333-8444-555555555501";
    let main_id = format!("claude-{main_uuid}");
    let fork_uuid = "11111111-2222-4333-8444-555555555502";
    let fork_id = format!("claude-{fork_uuid}");

    let huge_cmd = format!("CLAUDE-CMD-OUT\n{}", "stdout-line-".repeat(600));
    let huge_diff = format!("@@ -1,3 +1,3 @@\n{}", "+added-rust-line\n".repeat(450));
    let main_turns = build_claude_scenario_turns(&huge_cmd, &huge_diff, "main");
    let fork_turns = build_claude_scenario_turns(&huge_cmd, &huge_diff, "fork")[..3].to_vec();

    {
        let db = Database::open(dir.path()).unwrap();
        db.write(
            Domain::Claude,
            &json!({
                "conversations": {
                    &main_id: {
                        "backend": "claude",
                        "id": &main_id,
                        "nativeId": main_uuid,
                        "projectId": null,
                        "cwd": "E:/workspace/r02",
                        "linuxCwd": "/mnt/e/workspace/r02",
                        "config": { "distribution": "", "user": "", "executable": "C:/bin/claude.exe" },
                        "title": "Claude 多场景主会话",
                        "model": "claude-sonnet-4-5",
                        "effort": "high",
                        "createdAt": 1_700_000_000_000u64,
                        "updatedAt": 1_700_000_040_000u64,
                        "pinned": false,
                        "unread": false,
                        "deleted": false,
                        "resumed": true,
                        "discovered": false,
                        "lastTurnStatus": "completed",
                        "turns": [],
                        "shared": true,
                        "queuedMessages": [
                            { "id": "q-1", "text": "下一条排队消息", "state": "queued" }
                        ]
                    },
                    &fork_id: {
                        "backend": "claude",
                        "id": &fork_id,
                        "nativeId": fork_uuid,
                        "projectId": null,
                        "cwd": "E:/workspace/r02",
                        "linuxCwd": "/mnt/e/workspace/r02",
                        "config": { "distribution": "", "user": "", "executable": "C:/bin/claude.exe" },
                        "title": "Claude 分叉会话",
                        "model": "claude-sonnet-4-5",
                        "effort": "high",
                        "createdAt": 1_700_000_000_000u64,
                        "updatedAt": 1_700_000_020_000u64,
                        "pinned": false,
                        "unread": false,
                        "deleted": false,
                        "resumed": true,
                        "discovered": false,
                        "lastTurnStatus": "completed",
                        "turns": [],
                        "shared": true
                    }
                }
            }),
        )
        .unwrap();
    }
    let turns_dir = dir.path().join("claude-session-turns");
    std::fs::create_dir_all(&turns_dir).unwrap();
    std::fs::write(
        turns_dir.join(format!("{main_id}.json")),
        serde_json::to_vec(&main_turns).unwrap(),
    )
    .unwrap();
    std::fs::write(
        turns_dir.join(format!("{fork_id}.json")),
        serde_json::to_vec(&fork_turns).unwrap(),
    )
    .unwrap();

    // 独立内存 SQLite 对照实例（用于读取未拆离 deferOutput 的全量内存投影，不与主控争用目录 session-store.db）。
    let reference_claude = crate::claude::Claude::new_with_session_store(
        dir.path(),
        Arc::new(crate::session_store_bridge::SessionStoreBridge::new_in_memory().unwrap()),
    )
    .unwrap();
    // 新路径：完整 HarnessController（已挂载 SessionStoreBridge，默认 SQLite 主读路径）
    let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let auth = make_desktop_auth(&controller).await;

    assert_eq!(
        controller.engines.claude().test_is_turns_loaded(&main_id),
        Some(false),
        "冷会话启动后不得预加载内存 turns"
    );

    // 对比多组分页与单轮 scope=items（同时经 call_backend("history") 覆盖 HTTP 与 Read-Over-WS 共用入口）
    for req in [
        json!({ "threadId": &main_id, "limit": 2 }),
        json!({ "threadId": &main_id, "cursor": "3", "limit": 3 }),
        json!({ "threadId": &main_id }),
        json!({ "threadId": &main_id, "turnId": "cl-main-t0" }),
        json!({ "threadId": &fork_id }),
    ] {
        let legacy_res = reference_claude
            .history_inline_for_test(&req)
            .await
            .unwrap();
        let mut sqlite_res = controller
            .call_backend("history", req.clone(), &auth)
            .await
            .unwrap();
        take_expected_transport(&mut sqlite_res, "claude-wsl-stdio");
        let tid = req["threadId"].as_str().unwrap();
        let hydrated = hydrate_all_deferred_stubs(&controller, tid, &auth, &mut sqlite_res).await;
        if req["turnId"].is_string() || req["cursor"].is_string() || req.get("limit").is_none() {
            assert!(
                hydrated > 0,
                "含 >4 KiB 大输出的 SQLite 历史读取必须返回 deferOutput 存根：{req}"
            );
        }
        assert_eq!(
            sqlite_res, legacy_res,
            "Claude SQLite 主读路径补水后必须与旧内存路径逐字段一致：{req}"
        );
        // 同时核对裸引擎 `history_authorized`（不经 call_backend 包装）补水后同样逐字段一致
        let mut direct_sqlite_res = controller
            .engines
            .claude()
            .history_authorized(&req, Some(&auth))
            .await
            .unwrap();
        hydrate_all_deferred_stubs(&controller, tid, &auth, &mut direct_sqlite_res).await;
        assert_eq!(
            direct_sqlite_res, legacy_res,
            "Claude 裸引擎 history_authorized 补水后必须与旧内存路径逐字段一致：{req}"
        );
    }

    assert_eq!(
        controller.engines.claude().test_is_turns_loaded(&main_id),
        Some(false),
        "冷会话经 SQLite 主读路径分页并补水后仍不得唤醒内存 OnceLock"
    );

    // 模拟回退（截断至前 2 轮）：保存后立刻读取，SQLite/内存新鲜路径与新分支逐字段一致。
    let rewound_turns = main_turns[..2].to_vec();
    controller
        .engines
        .claude()
        .test_replace_turns_and_save(&main_id, rewound_turns.clone())
        .await
        .unwrap();
    reference_claude
        .test_replace_turns_and_save(&main_id, rewound_turns)
        .await
        .unwrap();
    let req_after_rewind = json!({ "threadId": &main_id });
    let legacy_rewound = reference_claude
        .history_inline_for_test(&req_after_rewind)
        .await
        .unwrap();
    let mut sqlite_rewound = controller
        .call_backend("history", req_after_rewind, &auth)
        .await
        .unwrap();
    take_expected_transport(&mut sqlite_rewound, "claude-wsl-stdio");
    let hydrated_rewound =
        hydrate_all_deferred_stubs(&controller, &main_id, &auth, &mut sqlite_rewound).await;
    assert!(hydrated_rewound > 0);
    assert_eq!(
        sqlite_rewound, legacy_rewound,
        "回退截断后新旧路径补水后必须逐字段一致"
    );
}

#[tokio::test]
async fn r02_phase_a_antigravity_sqlite_history_matches_legacy_field_for_field_across_scenarios() {
    let dir = tempfile::tempdir().unwrap();
    let main_id = "antigravity-r02-main-001";
    let main_native = "agy-native-r02-001";
    let side_id = "antigravity-side-r02-001";
    let side_native = "agy-native-side-r02-001";
    let fork_id = "antigravity-r02-fork-001";
    let fork_native = "agy-native-fork-r02-001";
    let subagent_native = "agy-native-subagent-r02-001";

    let huge_cmd = format!("AGY-CMD-OUT\n{}", "agy-output-line-".repeat(600));
    let huge_diff = format!("@@ -10,4 +10,4 @@\n{}", "-old\n+new-agy-line\n".repeat(350));
    let main_turns = build_agy_scenario_turns(&huge_cmd, &huge_diff, "main", subagent_native);
    let side_turns =
        build_agy_scenario_turns(&huge_cmd, &huge_diff, "side", subagent_native)[..2].to_vec();
    let fork_turns =
        build_agy_scenario_turns(&huge_cmd, &huge_diff, "fork", subagent_native)[..3].to_vec();

    {
        let db = Database::open(dir.path()).unwrap();
        db.write(
            Domain::Antigravity,
            &json!({
                "conversations": {
                    main_id: {
                        "backend": "antigravity",
                        "id": main_id,
                        "nativeId": main_native,
                        "projectId": null,
                        "cwd": "E:/workspace/r02",
                        "linuxCwd": "/mnt/e/workspace/r02",
                        "config": { "distribution": "", "user": "", "executable": "C:/bin/agy.exe" },
                        "title": "AGY 多场景主会话",
                        "model": "gemini-3-pro",
                        "effort": "high",
                        "createdAt": 1_700_000_000_000u64,
                        "updatedAt": 1_700_000_035_000u64,
                        "pinned": false,
                        "unread": false,
                        "deleted": false,
                        "discovered": false,
                        "historyLoaded": true,
                        "localProjectionVersion": 2u32,
                        "lastTurnStatus": "completed",
                        "turns": []
                    },
                    side_id: {
                        "backend": "antigravity",
                        "id": side_id,
                        "nativeId": side_native,
                        "projectId": null,
                        "cwd": "E:/workspace/r02",
                        "linuxCwd": "/mnt/e/workspace/r02",
                        "config": { "distribution": "", "user": "", "executable": "C:/bin/agy.exe" },
                        "title": "AGY 侧边会话",
                        "model": "gemini-3-pro",
                        "effort": "high",
                        "createdAt": 1_700_000_000_000u64,
                        "updatedAt": 1_700_000_015_000u64,
                        "pinned": false,
                        "unread": false,
                        "deleted": false,
                        "discovered": false,
                        "historyLoaded": true,
                        "localProjectionVersion": 1u32,
                        "lastTurnStatus": "completed",
                        "side": {
                            "parentId": main_id,
                            "ephemeral": false
                        },
                        "turns": []
                    },
                    fork_id: {
                        "backend": "antigravity",
                        "id": fork_id,
                        "nativeId": fork_native,
                        "projectId": null,
                        "cwd": "E:/workspace/r02",
                        "linuxCwd": "/mnt/e/workspace/r02",
                        "config": { "distribution": "", "user": "", "executable": "C:/bin/agy.exe" },
                        "title": "AGY 分叉会话",
                        "model": "gemini-3-pro",
                        "effort": "high",
                        "createdAt": 1_700_000_000_000u64,
                        "updatedAt": 1_700_000_020_000u64,
                        "pinned": false,
                        "unread": false,
                        "deleted": false,
                        "discovered": false,
                        "historyLoaded": true,
                        "localProjectionVersion": 2u32,
                        "lastTurnStatus": "completed",
                        "turns": []
                    }
                }
            }),
        )
        .unwrap();
    }
    let turns_dir = dir.path().join("antigravity-session-turns");
    std::fs::create_dir_all(&turns_dir).unwrap();
    std::fs::write(
        turns_dir.join(format!("{main_id}.json")),
        serde_json::to_vec(&main_turns).unwrap(),
    )
    .unwrap();
    std::fs::write(
        turns_dir.join(format!("{side_id}.json")),
        serde_json::to_vec(&side_turns).unwrap(),
    )
    .unwrap();
    std::fs::write(
        turns_dir.join(format!("{fork_id}.json")),
        serde_json::to_vec(&fork_turns).unwrap(),
    )
    .unwrap();

    let reference_agy = crate::antigravity::Antigravity::new_with_session_store(
        dir.path(),
        Arc::new(crate::session_store_bridge::SessionStoreBridge::new_in_memory().unwrap()),
    )
    .unwrap();
    let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let auth = make_desktop_auth(&controller).await;

    assert_eq!(
        controller
            .engines
            .antigravity()
            .test_is_turns_loaded(main_id),
        Some(false),
        "AGY 冷会话启动后不得预加载内存 turns"
    );

    for req in [
        json!({ "threadId": main_id, "limit": 2 }),
        json!({ "threadId": main_id, "cursor": "2", "limit": 2 }),
        json!({ "threadId": main_id }),
        json!({ "threadId": main_id, "turnId": "agy-main-t0" }),
        json!({ "threadId": main_id, "turnId": "agy-main-t3-editable" }),
        json!({ "threadId": side_id }),
        json!({ "threadId": fork_id }),
    ] {
        let legacy_res = reference_agy.history_inline_for_test(&req).await.unwrap();
        let mut sqlite_res = controller
            .call_backend("history", req.clone(), &auth)
            .await
            .unwrap();
        take_expected_transport(&mut sqlite_res, "antigravity-acp-stdio");
        let tid = req["threadId"].as_str().unwrap();
        let hydrated = hydrate_all_deferred_stubs(&controller, tid, &auth, &mut sqlite_res).await;
        if req["turnId"] != json!("agy-main-t3-editable") {
            assert!(
                hydrated > 0,
                "含 >4 KiB 大输出的 AGY SQLite 历史读取必须返回 deferOutput 存根：{req}"
            );
        }
        assert_eq!(
            sqlite_res, legacy_res,
            "AGY SQLite 主读路径补水后必须与旧内存路径逐字段一致：{req}"
        );
        let mut direct_sqlite_res = controller
            .engines
            .antigravity()
            .history_authorized(&req, Some(&auth))
            .await
            .unwrap();
        hydrate_all_deferred_stubs(&controller, tid, &auth, &mut direct_sqlite_res).await;
        assert_eq!(
            direct_sqlite_res, legacy_res,
            "AGY 裸引擎 history_authorized 补水后必须与旧内存路径逐字段一致：{req}"
        );
    }

    assert_eq!(
        controller
            .engines
            .antigravity()
            .test_is_turns_loaded(main_id),
        Some(false),
        "AGY 冷会话经 SQLite 主读路径分页与补水后仍不得唤醒内存 OnceLock"
    );
}

#[tokio::test]
async fn r02_phase_a_long_session_first_page_payload_shrink_benchmark() {
    let dir = tempfile::tempdir().unwrap();
    let claude_uuid = "99999999-2222-4333-8444-555555555599";
    let claude_id = format!("claude-{claude_uuid}");
    let agy_id = "antigravity-r02-bench-40";

    let turns: Vec<Value> = (0..40usize)
        .map(|i| {
            let big_cmd = format!("turn-{i:02}-cmd-").repeat(1200); // ~16.8 KiB
            let big_diff = format!("@@ -1,2 +1,2 @@\n+turn-{i:02}-line-\n").repeat(450); // ~14.4 KiB
            json!({
                "id": format!("bench-turn-{i:02}"),
                "status": "completed",
                "createdAtMs": 1_700_000_000_000i64 + (i as i64) * 1000,
                "turnStartedAtMs": 1_700_000_000_000i64 + (i as i64) * 1000,
                "items": [
                    {
                        "id": format!("u-{i:02}"),
                        "type": "userMessage",
                        "content": [{ "type": "text", "text": format!("第 {i} 轮分析请求") }]
                    },
                    {
                        "id": format!("cmd-{i:02}"),
                        "type": "commandExecution",
                        "status": "completed",
                        "aggregatedOutput": big_cmd
                    },
                    {
                        "id": format!("fc-{i:02}"),
                        "type": "fileChange",
                        "status": "completed",
                        "changes": [{ "path": format!("src/mod_{i}.rs"), "diff": big_diff }]
                    },
                    {
                        "id": format!("a-{i:02}"),
                        "type": "agentMessage",
                        "text": format!("第 {i} 轮处理完成")
                    }
                ]
            })
        })
        .collect();

    {
        let db = Database::open(dir.path()).unwrap();
        db.write(
            Domain::Claude,
            &json!({
                "conversations": {
                    &claude_id: {
                        "backend": "claude",
                        "id": &claude_id,
                        "nativeId": claude_uuid,
                        "projectId": null,
                        "cwd": "E:/workspace/bench",
                        "linuxCwd": "/mnt/e/workspace/bench",
                        "config": { "distribution": "", "user": "", "executable": "C:/bin/claude.exe" },
                        "title": "Claude 40轮基准",
                        "model": "claude-sonnet-4-5",
                        "effort": "high",
                        "createdAt": 1_700_000_000_000u64,
                        "updatedAt": 1_700_000_050_000u64,
                        "pinned": false,
                        "unread": false,
                        "deleted": false,
                        "resumed": true,
                        "discovered": false,
                        "lastTurnStatus": "completed",
                        "turns": [],
                        "shared": true
                    }
                }
            }),
        )
        .unwrap();
        db.write(
            Domain::Antigravity,
            &json!({
                "conversations": {
                    agy_id: {
                        "backend": "antigravity",
                        "id": agy_id,
                        "nativeId": "agy-bench-native-40",
                        "projectId": null,
                        "cwd": "E:/workspace/bench",
                        "linuxCwd": "/mnt/e/workspace/bench",
                        "config": { "distribution": "", "user": "", "executable": "C:/bin/agy.exe" },
                        "title": "AGY 40轮基准",
                        "model": "gemini-3-pro",
                        "effort": "high",
                        "createdAt": 1_700_000_000_000u64,
                        "updatedAt": 1_700_000_050_000u64,
                        "pinned": false,
                        "unread": false,
                        "deleted": false,
                        "discovered": false,
                        "historyLoaded": true,
                        "localProjectionVersion": 1u32,
                        "lastTurnStatus": "completed",
                        "turns": []
                    }
                }
            }),
        )
        .unwrap();
    }
    let claude_dir = dir.path().join("claude-session-turns");
    let agy_dir = dir.path().join("antigravity-session-turns");
    std::fs::create_dir_all(&claude_dir).unwrap();
    std::fs::create_dir_all(&agy_dir).unwrap();
    let turns_bytes = serde_json::to_vec(&turns).unwrap();
    std::fs::write(claude_dir.join(format!("{claude_id}.json")), &turns_bytes).unwrap();
    std::fs::write(agy_dir.join(format!("{agy_id}.json")), &turns_bytes).unwrap();

    let reference_claude = crate::claude::Claude::new_with_session_store(
        dir.path(),
        Arc::new(crate::session_store_bridge::SessionStoreBridge::new_in_memory().unwrap()),
    )
    .unwrap();
    let reference_agy = crate::antigravity::Antigravity::new_with_session_store(
        dir.path(),
        Arc::new(crate::session_store_bridge::SessionStoreBridge::new_in_memory().unwrap()),
    )
    .unwrap();
    let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let auth = make_desktop_auth(&controller).await;

    for (label, tid, is_claude) in [
        ("claude", claude_id.as_str(), true),
        ("antigravity", agy_id, false),
    ] {
        for limit in [4usize, 10usize] {
            let req = json!({ "threadId": tid, "limit": limit });
            let legacy_val = if is_claude {
                reference_claude
                    .history_inline_for_test(&req)
                    .await
                    .unwrap()
            } else {
                reference_agy.history_inline_for_test(&req).await.unwrap()
            };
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
            let before_bytes = serde_json::to_vec(&legacy_val).unwrap().len();
            let after_bytes = serde_json::to_vec(&sqlite_val).unwrap().len();
            let reduction_pct = (1.0 - (after_bytes as f64 / before_bytes as f64)) * 100.0;
            println!(
                "R02_PHASE_A_BENCH backend={label} limit={limit} before_bytes={before_bytes} after_bytes={after_bytes} reduction={reduction_pct:.2}%"
            );
            assert!(
                reduction_pct >= 85.0,
                "{label} limit={limit} 首屏响应字节降幅应 ≥ 85%，实际 {reduction_pct:.2}% ({before_bytes} -> {after_bytes})"
            );
        }
    }
}
