//! ARCH-R02 复核补充（两库写入崩溃窗口一致性测试）：
//! 写入顺序为“正文先原子提交到 `session-store.db` WAL，元数据后写入 `harness.db`”。
//! 本模块验证当进程在“`session-store.db` 已提交、`harness.db` 元数据未写”的崩溃窗口内退出并重启时：
//! - 权威裁决：已确认删除（`deleted == true` 或删除屏障）绝不复活，且绝不删除两库中任意一边的数据；
//!   其余会话以已提交 `session-store.db` WAL 为准，恢复新建会话、推进滞后元数据字段（`updatedAt`、
//!   `lastTurnStatus`、`lastTurnOutcome`、`activeTurnId`），并对未完结 `inProgress` 轮次完成中断收尾与两库对齐。

use std::sync::Arc;

use serde_json::{Value, json};

use crate::session_store_bridge::{SessionMetaInput, SessionStoreBridge};
use crate::storage::{Database, Domain};
use crate::tests::desktop_authorization;
use crate::{Device, HarnessAuthorization, HarnessController, desktop, hash, now_ms};

async fn make_desktop_auth(controller: &Arc<HarnessController>) -> HarnessAuthorization {
    let device = Device {
        id: "r02-crash-window-device".into(),
        name: "R02 崩溃窗口测试设备".into(),
        token_hash: hash("r02-crash-window-token"),
        client_id_hash: String::new(),
        key_id: desktop::DEVICE_KEY_ID.into(),
        created_at_ms: now_ms(),
        expires_at_ms: u64::MAX,
        last_seen_at_ms: now_ms(),
        public_origin: None,
    };
    desktop_authorization(controller.authorization(device, None)).await
}

fn turn_json(turn_id: &str, status: &str, text: &str, error_msg: Option<&str>) -> Value {
    let mut turn = json!({
        "id": turn_id,
        "status": status,
        "items": [
            {
                "id": format!("{turn_id}-u"),
                "type": "userMessage",
                "content": [{ "type": "text", "text": text }]
            },
            {
                "id": format!("{turn_id}-a"),
                "type": "agentMessage",
                "text": format!("回复：{text}")
            }
        ]
    });
    if let Some(msg) = error_msg {
        turn["error"] = json!({ "message": msg });
    }
    turn
}

fn find_thread<'a>(sidebar: &'a Value, id: &str) -> Option<&'a Value> {
    sidebar["recent"]
        .as_array()
        .and_then(|items| items.iter().find(|item| item["id"] == id))
}

#[tokio::test]
async fn r02_claude_crash_between_sqlite_and_metadata_recovers_session_and_fields() {
    let dir = tempfile::tempdir().unwrap();
    let existing_uuid = "11111111-1111-4111-8111-111111111101";
    let existing_id = format!("claude-{existing_uuid}");
    let legacy_uuid = "44444444-4444-4444-8444-444444444404";
    let legacy_id = format!("claude-{legacy_uuid}");
    let deleted_uuid = "22222222-2222-4222-8222-222222222202";
    let deleted_id = format!("claude-{deleted_uuid}");
    let new_uuid = "33333333-3333-4333-8333-333333333303";
    let new_id = format!("claude-{new_uuid}");

    // 1. 先在 `harness.db` 写入崩溃前的旧元数据快照：
    //    - `existing_id`: 旧 updatedAt=10000，滞留在 inProgress + active native_status；
    //    - `legacy_id`: 非共享旧会话，滞留在旧 completed 轮次；
    //    - `deleted_id`: 已确认删除（deleted == true）；
    //    - `new_id`: 尚未写入 `harness.db`（模拟新建会话在 SQLite 提交后、写 harness.db 前崩溃）。
    let old_ts: u64 = 1_700_000_010_000;
    let new_ts_existing: u64 = 1_700_000_090_000;
    let new_ts_legacy: u64 = 1_700_000_095_000;
    let new_ts_brand_new: u64 = 1_700_000_099_000;

    let db = Database::open(dir.path()).unwrap();
    db.write(
        Domain::Claude,
        &json!({
            "conversations": {
                &existing_id: {
                    "backend": "claude",
                    "id": &existing_id,
                    "nativeId": existing_uuid,
                    "projectId": null,
                    "cwd": "E:/workspace/r02",
                    "linuxCwd": "/mnt/e/workspace/r02",
                    "config": { "distribution": "", "user": "", "executable": "C:/bin/claude.exe" },
                    "title": "已有共享会话",
                    "model": "claude-sonnet-4-5",
                    "effort": "high",
                    "createdAt": 1_700_000_000_000u64,
                    "updatedAt": old_ts,
                    "pinned": false,
                    "unread": false,
                    "deleted": false,
                    "resumed": true,
                    "discovered": false,
                    "lastTurnStatus": "inProgress",
                    "nativeStatus": { "tempo": "active", "sessionAlive": true },
                    "turns": [],
                    "shared": true
                },
                &legacy_id: {
                    "backend": "claude",
                    "id": &legacy_id,
                    "nativeId": legacy_uuid,
                    "projectId": null,
                    "cwd": "E:/workspace/r02",
                    "linuxCwd": "/mnt/e/workspace/r02",
                    "config": { "distribution": "", "user": "", "executable": "C:/bin/claude.exe" },
                    "title": "非共享活跃崩溃会话",
                    "model": "claude-sonnet-4-5",
                    "effort": "high",
                    "createdAt": 1_700_000_000_000u64,
                    "updatedAt": old_ts,
                    "pinned": false,
                    "unread": false,
                    "deleted": false,
                    "resumed": true,
                    "discovered": false,
                    "lastTurnStatus": "completed",
                    "turns": [turn_json("leg-t0", "completed", "旧轮", None)],
                    "shared": false
                },
                &deleted_id: {
                    "backend": "claude",
                    "id": &deleted_id,
                    "nativeId": deleted_uuid,
                    "projectId": null,
                    "cwd": "E:/workspace/r02",
                    "linuxCwd": "/mnt/e/workspace/r02",
                    "config": { "distribution": "", "user": "", "executable": "C:/bin/claude.exe" },
                    "title": "已删除会话",
                    "model": "claude-sonnet-4-5",
                    "effort": "high",
                    "createdAt": 1_700_000_000_000u64,
                    "updatedAt": old_ts,
                    "pinned": false,
                    "unread": false,
                    "deleted": true,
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
    drop(db);

    // 2. 在崩溃窗口内直接向 `session-store.db` 原子提交更新（不写 `harness.db`，模拟写完 SQLite 即崩溃）。
    {
        let bridge = SessionStoreBridge::open_in_dir(dir.path()).unwrap();
        // (a) 新建会话仅提交至 SQLite（2 轮已完成）
        let new_meta = SessionMetaInput::new(
            new_id.clone(),
            "claude",
            "claude:local",
            new_uuid,
            "崩溃前新建会话",
            1_700_000_080_000,
            new_ts_brand_new as i64,
        );
        let new_turns = json!({
            "turns": [
                turn_json("cl-new-0", "completed", "第一问", None),
                turn_json("cl-new-1", "completed", "第二问", None)
            ]
        });
        let g1 = bridge.next_mirror_generation(&new_id);
        bridge
            .mirror_conversation_snapshot(g1, new_meta, new_turns)
            .await
            .unwrap();

        // (b) 已有共享会话：SQLite 已落盘失败终态与新 updatedAt，但 harness.db 仍停在旧 inProgress/active
        let ex_meta = SessionMetaInput::new(
            existing_id.clone(),
            "claude",
            "claude:local",
            existing_uuid,
            "已有共享会话",
            1_700_000_000_000,
            new_ts_existing as i64,
        );
        let ex_turns = json!({
            "turns": [
                turn_json("cl-ex-0", "completed", "首轮", None),
                turn_json("cl-ex-1", "failed", "触发失败的轮次", Some("upstream rate limit"))
            ]
        });
        let g2 = bridge.next_mirror_generation(&existing_id);
        bridge
            .mirror_conversation_snapshot(g2, ex_meta, ex_turns)
            .await
            .unwrap();

        // (c) 非共享会话：SQLite 已落盘新 inProgress 轮次，尚未写 harness.db 即崩溃
        let leg_meta = SessionMetaInput::new(
            legacy_id.clone(),
            "claude",
            "claude:local",
            legacy_uuid,
            "非共享活跃崩溃会话",
            1_700_000_000_000,
            new_ts_legacy as i64,
        );
        let leg_turns = json!({
            "turns": [
                turn_json("leg-t0", "completed", "旧轮", None),
                turn_json("leg-t1", "inProgress", "崩溃时尚在执行", None)
            ]
        });
        let g3 = bridge.next_mirror_generation(&legacy_id);
        bridge
            .mirror_conversation_snapshot(g3, leg_meta, leg_turns)
            .await
            .unwrap();

        // (d) 已删除会话在 SQLite 里仍有滞留记录：重启绝不复活，且绝不删 SQLite 侧记录
        let del_meta = SessionMetaInput::new(
            deleted_id.clone(),
            "claude",
            "claude:local",
            deleted_uuid,
            "已删除会话",
            1_700_000_000_000,
            (new_ts_brand_new + 5_000) as i64,
        );
        let del_turns = json!({
            "turns": [turn_json("del-t0", "completed", "不应复活", None)]
        });
        let g4 = bridge.next_mirror_generation(&deleted_id);
        bridge
            .mirror_conversation_snapshot(g4, del_meta, del_turns)
            .await
            .unwrap();
    }

    // 3. 模拟进程重启：重新构造完整 HarnessController 并验证列表、正文与状态字段一致性。
    let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let auth = make_desktop_auth(&restarted).await;
    let mut sidebar = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
    restarted
        .engines
        .claude()
        .merge_sidebar_instances_lightweight(&mut sidebar, None)
        .await;

    // (a) 新建会话已恢复进列表且正文可读、updatedAt 一致
    let new_row =
        find_thread(&sidebar, &new_id).expect("仅落盘 SQLite 的新建 Claude 会话必须恢复进列表");
    assert_eq!(new_row["title"], json!("崩溃前新建会话"));
    assert_eq!(new_row["updatedAt"], json!(new_ts_brand_new));
    assert_eq!(new_row["status"]["type"], json!("idle"));
    let new_hist = restarted
        .call_backend(
            "history",
            json!({ "threadId": &new_id, "limit": 10 }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(new_hist["turnIds"], json!(["cl-new-0", "cl-new-1"]));

    // (b) 已有共享会话的 updatedAt、lastTurnStatus、lastTurnOutcome 与正文一致，且陈旧 active 态已清除
    let ex_row = find_thread(&sidebar, &existing_id).expect("已有 Claude 会话应在列表中");
    assert_eq!(ex_row["updatedAt"], json!(new_ts_existing));
    assert_eq!(ex_row["status"]["type"], json!("idle"));
    assert_eq!(ex_row["lastTurnOutcome"]["status"], json!("failed"));
    let ex_hist = restarted
        .call_backend(
            "history",
            json!({ "threadId": &existing_id, "limit": 10 }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(ex_hist["turnIds"], json!(["cl-ex-0", "cl-ex-1"]));
    assert_eq!(ex_hist["data"][0]["status"], json!("failed"));

    // (c) 非共享崩溃中会话的 inProgress 轮次已归一化为 interrupted，且 SQLite 与元数据同步收敛
    let leg_row = find_thread(&sidebar, &legacy_id).expect("非共享会话应在列表中");
    assert_eq!(leg_row["updatedAt"], json!(new_ts_legacy));
    assert_eq!(leg_row["status"]["type"], json!("idle"));
    let leg_sqlite = restarted
        .engines
        .session_store()
        .load_session_turns_hydrated_blocking(&legacy_id)
        .unwrap()
        .expect("SQLite 应保留非共享会话轮次");
    assert_eq!(leg_sqlite.len(), 2);
    assert_eq!(leg_sqlite[1]["status"], json!("interrupted"));

    // (d) 已删除会话绝不复活，且绝不删除两库任意一边数据
    assert!(
        find_thread(&sidebar, &deleted_id).is_none(),
        "deleted == true 的会话绝不能经由启动对账复活"
    );
    assert!(
        restarted
            .engines
            .session_store()
            .load_session_turns_hydrated_blocking(&deleted_id)
            .unwrap()
            .is_some(),
        "启动对账不得删除 session-store.db 侧数据"
    );

    // 4. 核对 `harness.db` 已一次性持久化对齐结果（lastTurnStatus / updatedAt / 新建条目），且二次重启幂等。
    let persisted_claude: Value = Database::open(dir.path())
        .unwrap()
        .load(Domain::Claude)
        .unwrap();
    assert_eq!(
        persisted_claude["conversations"][&existing_id]["lastTurnStatus"],
        json!("failed")
    );
    assert_eq!(
        persisted_claude["conversations"][&existing_id]["updatedAt"],
        json!(new_ts_existing)
    );
    assert_eq!(
        persisted_claude["conversations"][&legacy_id]["lastTurnStatus"],
        json!("interrupted")
    );
    assert_eq!(
        persisted_claude["conversations"][&new_id]["lastTurnStatus"],
        json!("completed")
    );
    assert_eq!(
        persisted_claude["conversations"][&deleted_id]["deleted"],
        json!(true),
        "harness.db 已删标记必须保留"
    );

    drop(auth);
    drop(restarted);
    let second_restart = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let mut sidebar2 = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
    second_restart
        .engines
        .claude()
        .merge_sidebar_instances_lightweight(&mut sidebar2, None)
        .await;
    assert!(find_thread(&sidebar2, &new_id).is_some());
    assert_eq!(
        find_thread(&sidebar2, &existing_id).unwrap()["updatedAt"],
        json!(new_ts_existing)
    );
    assert!(find_thread(&sidebar2, &deleted_id).is_none());
}

#[tokio::test]
async fn r02_antigravity_crash_between_sqlite_and_metadata_recovers_session_and_fields() {
    let dir = tempfile::tempdir().unwrap();
    let done_id = "antigravity-r02-crash-done";
    let inflight_id = "antigravity-r02-crash-inflight";
    let deleted_id = "antigravity-r02-crash-deleted";
    let new_id = "antigravity-r02-crash-new";

    let old_ts: u64 = 1_700_000_010_000;
    let new_ts_done: u64 = 1_700_000_088_000;
    let new_ts_inflight: u64 = 1_700_000_092_000;
    let new_ts_new: u64 = 1_700_000_099_000;

    // 1. 在 `harness.db` 写入崩溃前的旧 AGY 元数据快照：
    //    - `done_id`: 旧 updatedAt + 陈旧 `activeTurnId = "stale-turn"` + 旧结果；
    //    - `inflight_id`: 旧 updatedAt + `activeTurnId = null`（崩溃时刚往 SQLite 写入 inProgress 轮次）；
    //    - `deleted_id`: `deleted == true`；
    //    - `new_id`: 尚未写入 `harness.db`。
    let db = Database::open(dir.path()).unwrap();
    db.write(
        Domain::Antigravity,
        &json!({
            "conversations": {
                done_id: {
                    "backend": "antigravity",
                    "id": done_id,
                    "nativeId": "native-agy-done",
                    "projectId": null,
                    "cwd": "E:/workspace/r02",
                    "linuxCwd": "/mnt/e/workspace/r02",
                    "config": { "distribution": "", "user": "", "executable": "C:/bin/agy.exe" },
                    "title": "AGY 已有完成会话",
                    "model": "gemini-4-neon",
                    "effort": "high",
                    "createdAt": 1_700_000_000_000u64,
                    "updatedAt": old_ts,
                    "pinned": false,
                    "unread": false,
                    "deleted": false,
                    "discovered": false,
                    "historyLoaded": true,
                    "activeTurnId": "stale-active-turn",
                    "turns": []
                },
                inflight_id: {
                    "backend": "antigravity",
                    "id": inflight_id,
                    "nativeId": "native-agy-inflight",
                    "projectId": null,
                    "cwd": "E:/workspace/r02",
                    "linuxCwd": "/mnt/e/workspace/r02",
                    "config": { "distribution": "", "user": "", "executable": "C:/bin/agy.exe" },
                    "title": "AGY 崩溃执行中会话",
                    "model": "gemini-4-neon",
                    "effort": "high",
                    "createdAt": 1_700_000_000_000u64,
                    "updatedAt": old_ts,
                    "pinned": false,
                    "unread": false,
                    "deleted": false,
                    "discovered": false,
                    "historyLoaded": true,
                    "activeTurnId": null,
                    "turns": []
                },
                deleted_id: {
                    "backend": "antigravity",
                    "id": deleted_id,
                    "nativeId": "native-agy-deleted",
                    "projectId": null,
                    "cwd": "E:/workspace/r02",
                    "linuxCwd": "/mnt/e/workspace/r02",
                    "config": { "distribution": "", "user": "", "executable": "C:/bin/agy.exe" },
                    "title": "AGY 已删会话",
                    "model": "gemini-4-neon",
                    "effort": "high",
                    "createdAt": 1_700_000_000_000u64,
                    "updatedAt": old_ts,
                    "pinned": false,
                    "unread": false,
                    "deleted": true,
                    "discovered": false,
                    "historyLoaded": true,
                    "turns": []
                }
            }
        }),
    )
    .unwrap();
    drop(db);

    // 2. 在崩溃窗口内仅向 `session-store.db` 原子提交数据（不更新 `harness.db`）。
    {
        let bridge = SessionStoreBridge::open_in_dir(dir.path()).unwrap();
        // (a) 新建 AGY 会话仅落盘 SQLite
        let new_meta = SessionMetaInput::new(
            new_id,
            "antigravity",
            "antigravity:local",
            "native-agy-new",
            "AGY 崩溃前新建会话",
            1_700_000_080_000,
            new_ts_new as i64,
        );
        let new_turns = json!({
            "turns": [
                turn_json("agy-new-0", "completed", "AGY 第一轮", None),
                turn_json("agy-new-1", "completed", "AGY 第二轮", None)
            ]
        });
        let g1 = bridge.next_mirror_generation(new_id);
        bridge
            .mirror_conversation_snapshot(g1, new_meta, new_turns)
            .await
            .unwrap();

        // (b) 已有完成会话：SQLite 已提交 failed 末轮和新 updatedAt，harness.db 还残留旧 activeTurnId
        let done_meta = SessionMetaInput::new(
            done_id,
            "antigravity",
            "antigravity:local",
            "native-agy-done",
            "AGY 已有完成会话",
            1_700_000_000_000,
            new_ts_done as i64,
        );
        let done_turns = json!({
            "turns": [
                turn_json("agy-done-0", "completed", "初始轮", None),
                turn_json("agy-done-1", "failed", "已失败轮次", Some("quota exceeded"))
            ]
        });
        let g2 = bridge.next_mirror_generation(done_id);
        bridge
            .mirror_conversation_snapshot(g2, done_meta, done_turns)
            .await
            .unwrap();

        // (c) 已有执行中会话：SQLite 已提交 inProgress 轮次，harness.db 尚未更新 activeTurnId / updatedAt
        let inf_meta = SessionMetaInput::new(
            inflight_id,
            "antigravity",
            "antigravity:local",
            "native-agy-inflight",
            "AGY 崩溃执行中会话",
            1_700_000_000_000,
            new_ts_inflight as i64,
        );
        let inf_turns = json!({
            "turns": [
                turn_json("agy-inf-0", "completed", "旧轮", None),
                turn_json("agy-inf-1", "inProgress", "崩溃时正在执行的轮次", None)
            ]
        });
        let g3 = bridge.next_mirror_generation(inflight_id);
        bridge
            .mirror_conversation_snapshot(g3, inf_meta, inf_turns)
            .await
            .unwrap();

        // (d) 已删除会话滞留于 SQLite：绝不复活，且绝不删除两库数据
        let del_meta = SessionMetaInput::new(
            deleted_id,
            "antigravity",
            "antigravity:local",
            "native-agy-deleted",
            "AGY 已删会话",
            1_700_000_000_000,
            (new_ts_new + 5_000) as i64,
        );
        let del_turns = json!({
            "turns": [turn_json("agy-del-0", "completed", "绝不复活", None)]
        });
        let g4 = bridge.next_mirror_generation(deleted_id);
        bridge
            .mirror_conversation_snapshot(g4, del_meta, del_turns)
            .await
            .unwrap();
    }

    // 3. 模拟重启：构造全新 HarnessController 并核对列表、只读历史接口与持久化字段。
    let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let auth = make_desktop_auth(&restarted).await;
    let mut sidebar = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
    restarted
        .engines
        .antigravity()
        .merge_sidebar_instances_lightweight(&mut sidebar, None)
        .await;

    // (a) 新建会话恢复进列表且正文经 /api/read/history 完整可读
    let new_row =
        find_thread(&sidebar, new_id).expect("仅落盘 SQLite 的新建 AGY 会话必须恢复进列表");
    assert_eq!(new_row["title"], json!("AGY 崩溃前新建会话"));
    assert_eq!(new_row["updatedAt"], json!(new_ts_new));
    assert_eq!(new_row["status"]["type"], json!("idle"));
    let new_hist = restarted
        .call_backend("history", json!({ "threadId": new_id, "limit": 10 }), &auth)
        .await
        .unwrap();
    assert_eq!(new_hist["turnIds"], json!(["agy-new-0", "agy-new-1"]));

    // (b) 已有完成会话 updatedAt、lastTurnOutcome 与正文一致，陈旧 activeTurnId 已清空
    let done_row = find_thread(&sidebar, done_id).expect("已有 AGY 会话应在列表中");
    assert_eq!(done_row["updatedAt"], json!(new_ts_done));
    assert_eq!(done_row["status"]["type"], json!("idle"));
    assert_eq!(done_row["lastTurnOutcome"]["status"], json!("failed"));
    let done_hist = restarted
        .call_backend(
            "history",
            json!({ "threadId": done_id, "limit": 10 }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(done_hist["turnIds"], json!(["agy-done-0", "agy-done-1"]));
    assert_eq!(done_hist["data"][0]["status"], json!("failed"));

    // (c) 崩溃中 inProgress 会话在内存、只读历史接口与 SQLite 中均归一化为 interrupted，activeTurnId 为空
    let inf_row = find_thread(&sidebar, inflight_id).expect("崩溃中 AGY 会话应在列表中");
    assert_eq!(inf_row["updatedAt"], json!(new_ts_inflight));
    assert_eq!(inf_row["status"]["type"], json!("idle"));
    let inf_hist = restarted
        .call_backend(
            "history",
            json!({ "threadId": inflight_id, "limit": 10 }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(inf_hist["turnIds"], json!(["agy-inf-0", "agy-inf-1"]));
    assert_eq!(
        inf_hist["data"][0]["status"],
        json!("interrupted"),
        "/api/read/history 必须立即读到归一化后的 interrupted 状态而非陈旧 inProgress"
    );
    let inf_sqlite = restarted
        .engines
        .session_store()
        .load_session_turns_hydrated_blocking(inflight_id)
        .unwrap()
        .expect("SQLite 应保留崩溃会话轮次");
    assert_eq!(inf_sqlite[1]["status"], json!("interrupted"));

    // (d) 已删会话不复活，且两库数据均未被删除
    assert!(
        find_thread(&sidebar, deleted_id).is_none(),
        "deleted == true 的 AGY 会话绝不能经由启动对账复活"
    );
    assert!(
        restarted
            .engines
            .session_store()
            .load_session_turns_hydrated_blocking(deleted_id)
            .unwrap()
            .is_some(),
        "启动对账不得删除 session-store.db 侧数据"
    );

    // 4. 核对 `harness.db` 已一次性持久化对齐结果（activeTurnId 为 null、updatedAt 与新建会话落盘）。
    let persisted_agy: Value = Database::open(dir.path())
        .unwrap()
        .load(Domain::Antigravity)
        .unwrap();
    assert_eq!(
        persisted_agy["conversations"][done_id]["updatedAt"],
        json!(new_ts_done)
    );
    assert!(
        persisted_agy["conversations"][done_id]["activeTurnId"].is_null(),
        "重启后陈旧 activeTurnId 必须清空"
    );
    assert_eq!(
        persisted_agy["conversations"][inflight_id]["updatedAt"],
        json!(new_ts_inflight)
    );
    assert!(persisted_agy["conversations"][inflight_id]["activeTurnId"].is_null());
    assert_eq!(
        persisted_agy["conversations"][new_id]["updatedAt"],
        json!(new_ts_new)
    );
    assert_eq!(
        persisted_agy["conversations"][deleted_id]["deleted"],
        json!(true),
        "harness.db 已删标记必须保留"
    );
}
