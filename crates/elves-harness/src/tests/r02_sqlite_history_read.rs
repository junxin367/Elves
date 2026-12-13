//! ARCH-R02 阶段 A（读路径切换）门禁验证：
//! 1. Claude 与 Antigravity 多场景夹具（回退、分叉、压缩、侧边、子智能体、排队、停止）
//!    新 SQLite 主读路径经 `/api/read/hydrateOutput` 补水后与旧内存路径逐字段 100% 一致；
//! 2. 冷会话经 `/api/read/history`（及 Read-Over-WS 同名动作）惰性导入并分页读取时不唤醒 `OnceLock`；
//! 3. 长会话首屏响应字节下降幅度实测。

use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::{Map, Value, json};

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
    let mut obj = Map::new();
    obj.insert("id".into(), json!(id));
    obj.insert("type".into(), json!("userMessage"));
    if let Some(ts) = sent_at_ms {
        obj.insert("sentAtMs".into(), json!(ts));
    }
    obj.insert("content".into(), json!([{ "type": "text", "text": text }]));
    Value::Object(obj)
}

pub(super) fn cmd_exec_item(
    id: &str,
    status: &str,
    command: Option<&str>,
    output_key: &str,
    output: &str,
) -> Value {
    let mut obj = Map::new();
    obj.insert("id".into(), json!(id));
    obj.insert("type".into(), json!("commandExecution"));
    obj.insert("status".into(), json!(status));
    if let Some(cmd) = command {
        obj.insert("command".into(), json!(cmd));
    }
    obj.insert(output_key.into(), json!(output));
    Value::Object(obj)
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
    let mut obj = Map::new();
    obj.insert("id".into(), json!(id));
    obj.insert("type".into(), json!("agentMessage"));
    if let Some(ts) = completed_at_ms {
        obj.insert("completedAtMs".into(), json!(ts));
    }
    obj.insert("text".into(), json!(text));
    Value::Object(obj)
}

fn base_conv_meta(
    backend: &str,
    id: &str,
    native_id: &str,
    workspace: &str,
    executable: &str,
    title: &str,
    model: &str,
    created_at: u64,
    updated_at: u64,
) -> Map<String, Value> {
    let mut obj = Map::new();
    obj.insert("backend".into(), json!(backend));
    obj.insert("id".into(), json!(id));
    obj.insert("nativeId".into(), json!(native_id));
    obj.insert("projectId".into(), Value::Null);
    obj.insert("cwd".into(), json!(format!("E:/workspace/{workspace}")));
    obj.insert(
        "linuxCwd".into(),
        json!(format!("/mnt/e/workspace/{workspace}")),
    );
    obj.insert(
        "config".into(),
        json!({ "distribution": "", "user": "", "executable": executable }),
    );
    obj.insert("title".into(), json!(title));
    obj.insert("model".into(), json!(model));
    obj.insert("effort".into(), json!("high"));
    obj.insert("createdAt".into(), json!(created_at));
    obj.insert("updatedAt".into(), json!(updated_at));
    obj.insert("pinned".into(), json!(false));
    obj.insert("unread".into(), json!(false));
    obj.insert("deleted".into(), json!(false));
    obj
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
    let mut obj = base_conv_meta(
        "claude",
        id,
        native_id,
        workspace,
        "C:/bin/claude.exe",
        title,
        "claude-sonnet-4-5",
        created_at,
        updated_at,
    );
    obj.insert("resumed".into(), json!(true));
    obj.insert("discovered".into(), json!(false));
    obj.insert("lastTurnStatus".into(), json!(last_turn_status));
    obj.insert("turns".into(), json!([]));
    obj.insert("shared".into(), json!(true));
    if let Some(queued) = queued_messages {
        obj.insert("queuedMessages".into(), queued);
    }
    Value::Object(obj)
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
    let mut obj = base_conv_meta(
        "antigravity",
        id,
        native_id,
        workspace,
        "C:/bin/agy.exe",
        title,
        model,
        created_at,
        updated_at,
    );
    obj.insert("discovered".into(), json!(false));
    obj.insert("historyLoaded".into(), json!(true));
    if let Some(version) = local_projection_version {
        obj.insert("localProjectionVersion".into(), json!(version));
    }
    if let Some(status) = last_turn_status {
        obj.insert("lastTurnStatus".into(), json!(status));
    }
    if let Some(parent_id) = side_parent_id {
        obj.insert(
            "side".into(),
            json!({ "parentId": parent_id, "ephemeral": false }),
        );
    }
    obj.insert("turns".into(), json!([]));
    Value::Object(obj)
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

fn new_reference_claude(dir: &Path) -> Arc<crate::claude::Claude> {
    crate::claude::Claude::new_with_session_store(
        dir,
        Arc::new(crate::session_store_bridge::SessionStoreBridge::new_in_memory().unwrap()),
    )
    .unwrap()
}

fn new_reference_agy(dir: &Path) -> Arc<crate::antigravity::Antigravity> {
    crate::antigravity::Antigravity::new_with_session_store(
        dir,
        Arc::new(crate::session_store_bridge::SessionStoreBridge::new_in_memory().unwrap()),
    )
    .unwrap()
}

async fn new_r02_phase_a_desktop_controller(
    dir: &Path,
) -> (Arc<HarnessController>, HarnessAuthorization) {
    let controller = HarnessController::new(dir.to_path_buf()).unwrap();
    let auth = make_desktop_auth(
        &controller,
        "r02-desktop-device",
        "R02 阶段 A 测试设备",
        "r02-desktop-device-token",
    )
    .await;
    (controller, auth)
}

fn build_claude_scenario_turns(huge_cmd: &str, huge_diff: &str, branch_tag: &str) -> Vec<Value> {
    let t0_items = vec![
        user_msg_item("cu-0", &format!("[{branch_tag}] 第一轮排查"), None),
        cmd_exec_item(
            "cmd-0",
            "completed",
            Some("cargo check"),
            "aggregatedOutput",
            huge_cmd,
        ),
        file_change_item("fc-0", "crates/elves-harness/src/claude.rs", huge_diff),
        agent_msg_item("ca-0", "第一轮已完成排查", None),
    ];
    let t2_items = vec![
        user_msg_item("cu-2", "委托子智能体检查日志", None),
        json!({
            "id": "sub-2",
            "type": "collabAgentToolCall",
            "tool": "Agent",
            "status": "completed",
            "output": huge_cmd
        }),
        agent_msg_item("ca-2", "子智能体检查完成", None),
    ];
    let t3_items = vec![
        user_msg_item("cu-3", "执行大范围扫描", None),
        cmd_exec_item("cmd-3", "interrupted", None, "output", huge_cmd),
    ];
    let t4_items = vec![
        user_msg_item("cu-4", "继续总结结论", None),
        agent_msg_item("ca-4", "全部检查通过", None),
    ];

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
            "items": t0_items
        }),
        // 轮 1：压缩轮（contextCompaction）
        json!({
            "id": format!("cl-{branch_tag}-t1-compact"),
            "status": "completed",
            "createdAtMs": 1_700_000_010_000i64,
            "items": [{
                "id": "cc-1",
                "type": "contextCompaction",
                "summary": "已自动压缩早期上下文"
            }]
        }),
        // 轮 2：子智能体调用 + 显式更新后的空 plan（校验 sessionPlan 尊重最后一次显式快照）
        json!({
            "id": format!("cl-{branch_tag}-t2-subagent"),
            "status": "completed",
            "createdAtMs": 1_700_000_020_000i64,
            "plan": [{ "id": "todo-2", "subject": "验证子智能体汇总", "status": "completed" }],
            "items": t2_items
        }),
        // 轮 3：停止/中断轮（interrupted + error）
        json!({
            "id": format!("cl-{branch_tag}-t3-stopped"),
            "status": "interrupted",
            "createdAtMs": 1_700_000_030_000i64,
            "error": { "message": "用户主动停止" },
            "items": t3_items
        }),
        // 轮 4：带排队/引导状态的最新轮
        json!({
            "id": format!("cl-{branch_tag}-t4-queued"),
            "status": "completed",
            "createdAtMs": 1_700_000_040_000i64,
            "_nativeEditable": true,
            "items": t4_items
        }),
    ]
}

fn build_agy_scenario_turns(
    huge_cmd: &str,
    huge_diff: &str,
    branch_tag: &str,
    subagent_native_id: &str,
) -> Vec<Value> {
    let t0_items = vec![
        user_msg_item(
            "au-0",
            &format!("[{branch_tag}] 检查核心构建"),
            Some(1_700_000_000_000),
        ),
        cmd_exec_item("acmd-0", "completed", None, "aggregatedOutput", huge_cmd),
        file_change_item(
            "afc-0",
            "crates/elves-harness/src/antigravity/mod.rs",
            huge_diff,
        ),
        json!({
            "id": "acp-0",
            "type": "contextCompaction",
            "nativeCheckpointStep": 4u64,
            "summary": "检查点自动压缩"
        }),
        agent_msg_item("aa-0", "构建与压缩检查完成", Some(1_700_000_005_000)),
    ];
    let t1_items = vec![
        user_msg_item("au-1", "启动子智能体核对", Some(1_700_000_010_000)),
        json!({
            "id": "asub-1",
            "type": "collabAgentToolCall",
            "tool": "invoke_subagent",
            "status": "completed",
            "_agySubagentNativeId": subagent_native_id,
            "output": huge_cmd
        }),
        agent_msg_item("aa-1", "子智能体核对完成", Some(1_700_000_015_000)),
    ];
    let mut t2_user = user_msg_item("au-2", "暂停长耗时扫描", Some(1_700_000_020_000));
    t2_user["pendingSteering"] = json!(true);
    let t2_items = vec![
        t2_user,
        cmd_exec_item("acmd-2", "interrupted", None, "stdout", huge_cmd),
    ];
    let t3_items = vec![
        user_msg_item("au-3", "给出最终结论", Some(1_700_000_030_000)),
        agent_msg_item("aa-3", "最终结论已整理完毕", Some(1_700_000_035_000)),
    ];

    vec![
        // 轮 0：检查点 + 压缩 + 大工具输出 + 文件 diff
        json!({
            "id": format!("agy-{branch_tag}-t0"),
            "status": "completed",
            "turnStartedAtMs": 1_700_000_000_000i64,
            "items": t0_items
        }),
        // 轮 1：子智能体卡片（携带内部 `_agySubagentNativeId` 供 `decorate_turn_with_native` 生成 `agentThreadId`）
        json!({
            "id": format!("agy-{branch_tag}-t1-subagent"),
            "status": "completed",
            "turnStartedAtMs": 1_700_000_010_000i64,
            "items": t1_items
        }),
        // 轮 2：停止/中断 + 遗留 pendingSteering 剥离校验
        json!({
            "id": format!("agy-{branch_tag}-t2-stopped"),
            "status": "interrupted",
            "turnStartedAtMs": 1_700_000_020_000i64,
            "error": { "message": "手动中断执行" },
            "items": t2_items
        }),
        // 轮 3：最新可编辑终态轮（验证 SQLite 读路径精准算出 editable: true）
        json!({
            "id": format!("agy-{branch_tag}-t3-editable"),
            "status": "completed",
            "turnStartedAtMs": 1_700_000_030_000i64,
            "items": t3_items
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
        let mut conversations = Map::new();
        conversations.insert(
            main_id.clone(),
            claude_conv_meta(
                &main_id,
                main_uuid,
                "r02",
                "Claude 多场景主会话",
                1_700_000_000_000,
                1_700_000_040_000,
                "completed",
                Some(json!([{ "id": "q-1", "text": "下一条排队消息", "state": "queued" }])),
            ),
        );
        conversations.insert(
            fork_id.clone(),
            claude_conv_meta(
                &fork_id,
                fork_uuid,
                "r02",
                "Claude 分叉会话",
                1_700_000_000_000,
                1_700_000_020_000,
                "completed",
                None,
            ),
        );
        db.write(Domain::Claude, &json!({ "conversations": conversations }))
            .unwrap();
    }
    write_turns_files(
        dir.path(),
        "claude-session-turns",
        &[(&main_id, &main_turns), (&fork_id, &fork_turns)],
    );

    // 独立内存 SQLite 对照实例（用于读取未拆离 deferOutput 的全量内存投影，不与主控争用目录 session-store.db）。
    let reference_claude = new_reference_claude(dir.path());
    // 新路径：完整 HarnessController（已挂载 SessionStoreBridge，默认 SQLite 主读路径）
    let (controller, auth) = new_r02_phase_a_desktop_controller(dir.path()).await;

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
        let mut conversations = Map::new();
        conversations.insert(
            main_id.into(),
            agy_conv_meta(
                main_id,
                main_native,
                "r02",
                "AGY 多场景主会话",
                "gemini-3-pro",
                1_700_000_000_000,
                1_700_000_035_000,
                Some(2),
                Some("completed"),
                None,
            ),
        );
        conversations.insert(
            side_id.into(),
            agy_conv_meta(
                side_id,
                side_native,
                "r02",
                "AGY 侧边会话",
                "gemini-3-pro",
                1_700_000_000_000,
                1_700_000_015_000,
                Some(1),
                Some("completed"),
                Some(main_id),
            ),
        );
        conversations.insert(
            fork_id.into(),
            agy_conv_meta(
                fork_id,
                fork_native,
                "r02",
                "AGY 分叉会话",
                "gemini-3-pro",
                1_700_000_000_000,
                1_700_000_020_000,
                Some(2),
                Some("completed"),
                None,
            ),
        );
        db.write(
            Domain::Antigravity,
            &json!({ "conversations": conversations }),
        )
        .unwrap();
    }
    write_turns_files(
        dir.path(),
        "antigravity-session-turns",
        &[
            (main_id, &main_turns),
            (side_id, &side_turns),
            (fork_id, &fork_turns),
        ],
    );

    let reference_agy = new_reference_agy(dir.path());
    let (controller, auth) = new_r02_phase_a_desktop_controller(dir.path()).await;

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

    let reference_claude = new_reference_claude(dir.path());
    let reference_agy = new_reference_agy(dir.path());
    let (controller, auth) = new_r02_phase_a_desktop_controller(dir.path()).await;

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
