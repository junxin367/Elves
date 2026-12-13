//! ARCH-R02 阶段 B/C（写路径切换为主写 SQLite + 有界 LRU 缓存 + 停写旧 `{id}.json` + MEM-001 M1/M2/M6）端到端门禁测试：
//! 1. Claude 与 Antigravity 写入经单一写入者同步原子落盘 SQLite WAL（无需等后台镜像），
//!    阶段 C（用户拍板 D1 选项 B）彻底停写旧 `{id}.json` 且字节级原样保留既有文件；模拟写入中途崩溃与旧侧文件落后/缺失后重启，
//!    所有已提交轮次与大输出 100% 从 SQLite 完整恢复且可继续追加；
//! 2. 冷启动零正文加载（M1）、只读 `/api/read/history` 不唤醒内存缓存、超出字节上限自动 LRU 驱逐
//!    空闲会话且被驱逐会话可无缝只读与写时从 SQLite 补水重加载；
//! 3. 按轮次共享 `Arc<Value>`（M2）：持有快照时修改单轮，未改轮次严格 `Arc::ptr_eq` 零拷贝；
//! 4. MEM-001 M6（AGY `dynamicToolCall` 终态三份重复文本去重）五路径等价验证：
//!    迟到工具更新、子代理提取与指纹、`task_notices` 定时任务识别、重启历史重开、事件回放公开清洗。

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::storage::{Database, Domain};
use crate::tests::desktop_authorization;
use crate::{Device, HarnessAuthorization, HarnessController, desktop};
use elves_core::{now_ms, sha256_hex};

async fn make_desktop_auth(controller: &Arc<HarnessController>) -> HarnessAuthorization {
    let device = Device {
        id: "r02-phase-b-device".into(),
        name: "R02 阶段 B 门禁设备".into(),
        token_hash: sha256_hex("r02-phase-b-token"),
        client_id_hash: String::new(),
        key_id: desktop::DEVICE_KEY_ID.into(),
        created_at_ms: now_ms(),
        expires_at_ms: u64::MAX,
        last_seen_at_ms: now_ms(),
        public_origin: None,
    };
    desktop_authorization(controller.authorization(device, None)).await
}

fn hydrate_all_deferred_stubs<'a>(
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
                .expect("hydrateOutput 应返回原文字符串")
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

fn seed_claude_conversations(dir: &std::path::Path, entries: &[(&str, &str, Vec<Value>)]) {
    let mut conv_map = serde_json::Map::new();
    let turns_dir = dir.join("claude-session-turns");
    std::fs::create_dir_all(&turns_dir).unwrap();
    for (idx, (id, uuid, turns)) in entries.iter().enumerate() {
        conv_map.insert(
            (*id).to_owned(),
            json!({
                "backend": "claude",
                "id": id,
                "nativeId": uuid,
                "projectId": null,
                "cwd": "E:/workspace/r02b",
                "linuxCwd": "/mnt/e/workspace/r02b",
                "config": { "distribution": "", "user": "", "executable": "C:/bin/claude.exe" },
                "title": format!("Claude R02B 会话 {idx}"),
                "model": "claude-sonnet-4-5",
                "effort": "high",
                "createdAt": 1_700_000_000_000u64 + idx as u64 * 1000,
                "updatedAt": 1_700_000_010_000u64 + idx as u64 * 1000,
                "pinned": false,
                "unread": false,
                "deleted": false,
                "resumed": true,
                "discovered": false,
                "lastTurnStatus": "completed",
                "turns": [],
                "shared": true
            }),
        );
        std::fs::write(
            turns_dir.join(format!("{id}.json")),
            serde_json::to_vec(turns).unwrap(),
        )
        .unwrap();
    }
    let db = Database::open(dir).unwrap();
    db.write(Domain::Claude, &json!({ "conversations": conv_map }))
        .unwrap();
}

fn seed_antigravity_conversations(dir: &std::path::Path, entries: &[(&str, &str, Vec<Value>)]) {
    let mut conv_map = serde_json::Map::new();
    let turns_dir = dir.join("antigravity-session-turns");
    std::fs::create_dir_all(&turns_dir).unwrap();
    for (idx, (id, native_id, turns)) in entries.iter().enumerate() {
        conv_map.insert(
            (*id).to_owned(),
            json!({
                "backend": "antigravity",
                "id": id,
                "nativeId": native_id,
                "projectId": null,
                "cwd": "E:/workspace/r02b",
                "linuxCwd": "/mnt/e/workspace/r02b",
                "config": { "distribution": "", "user": "", "executable": "C:/bin/agy.exe" },
                "title": format!("AGY R02B 会话 {idx}"),
                "model": "gemini-4-neon",
                "effort": "high",
                "createdAt": 1_700_000_000_000u64 + idx as u64 * 1000,
                "updatedAt": 1_700_000_010_000u64 + idx as u64 * 1000,
                "pinned": false,
                "unread": false,
                "deleted": false,
                "discovered": false,
                "historyLoaded": true,
                "turns": []
            }),
        );
        std::fs::write(
            turns_dir.join(format!("{id}.json")),
            serde_json::to_vec(turns).unwrap(),
        )
        .unwrap();
    }
    let db = Database::open(dir).unwrap();
    db.write(Domain::Antigravity, &json!({ "conversations": conv_map }))
        .unwrap();
}

fn make_claude_turn(turn_id: &str, text: &str, huge_output: &str) -> Value {
    json!({
        "id": turn_id,
        "status": "completed",
        "createdAtMs": 1_700_000_000_000i64,
        "items": [
            {
                "id": format!("{turn_id}-u"),
                "type": "userMessage",
                "content": [{ "type": "text", "text": text }]
            },
            {
                "id": format!("{turn_id}-cmd"),
                "type": "commandExecution",
                "status": "completed",
                "command": "cargo check",
                "aggregatedOutput": huge_output
            },
            {
                "id": format!("{turn_id}-a"),
                "type": "agentMessage",
                "text": format!("回复：{text}")
            }
        ]
    })
}

fn make_agy_turn(turn_id: &str, text: &str, huge_output: &str) -> Value {
    json!({
        "id": turn_id,
        "status": "completed",
        "turnStartedAtMs": 1_700_000_000_000i64,
        "items": [
            {
                "id": format!("{turn_id}-u"),
                "type": "userMessage",
                "sentAtMs": 1_700_000_000_000i64,
                "content": [{ "type": "text", "text": text }]
            },
            {
                "id": format!("{turn_id}-cmd"),
                "type": "commandExecution",
                "status": "completed",
                "command": "cargo check",
                "aggregatedOutput": huge_output
            },
            {
                "id": format!("{turn_id}-tool"),
                "type": "dynamicToolCall",
                "tool": "read_file",
                "status": "completed",
                "success": true,
                "contentItems": [{ "type": "text", "text": huge_output }],
                "result": { "text": huge_output },
                "_acpRawOutput": huge_output
            },
            {
                "id": format!("{turn_id}-a"),
                "type": "agentMessage",
                "completedAtMs": 1_700_000_005_000i64,
                "text": format!("AGY 回复：{text}")
            }
        ]
    })
}

#[tokio::test]
async fn r02_phase_b_sqlite_primary_write_and_crash_recovery_claude_and_antigravity() {
    let dir = tempfile::tempdir().unwrap();
    let claude_uuid = "aaaaaaaa-1111-4222-8333-444444444401";
    let claude_id = format!("claude-{claude_uuid}");
    let agy_id = "antigravity-r02b-crash-01";
    let agy_native = "native-r02b-crash-01";

    let huge_0 = format!("INITIAL-BIG-OUT\n{}", "line-init-".repeat(700));
    let huge_1 = format!("SYNC-SQLITE-PRIMARY-OUT\n{}", "line-sync-".repeat(750));
    let huge_2 = format!("AFTER-CRASH-APPEND-OUT\n{}", "line-recover-".repeat(720));

    seed_claude_conversations(
        dir.path(),
        &[(
            &claude_id,
            claude_uuid,
            vec![make_claude_turn("cl-t0", "初始轮", &huge_0)],
        )],
    );
    seed_antigravity_conversations(
        dir.path(),
        &[(
            agy_id,
            agy_native,
            vec![make_agy_turn("agy-t0", "初始 AGY 轮", &huge_0)],
        )],
    );

    let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let auth = make_desktop_auth(&controller).await;

    // 1. 直接写入新轮次（SQLite 单一写入者同步直写为主，无需等待后台异步镜像队列）。
    controller
        .engines
        .claude()
        .test_push_turn_and_save(
            &claude_id,
            make_claude_turn("cl-t1", "SQLite 主写轮", &huge_1),
        )
        .await
        .unwrap();
    controller
        .engines
        .antigravity()
        .test_push_turn_and_save(
            agy_id,
            make_agy_turn("agy-t1", "AGY SQLite 主写轮", &huge_1),
        )
        .await
        .unwrap();

    // 写入返回当下，SQLite WAL 已立即可读全部最新轮次与大输出原文。
    let cl_hydrated = controller
        .engines
        .session_store()
        .load_session_turns_hydrated_blocking(&claude_id)
        .unwrap()
        .expect("Claude 主写后应立即存在于 session-store.db");
    assert_eq!(cl_hydrated.len(), 2);
    assert_eq!(cl_hydrated[1]["id"], json!("cl-t1"));
    assert_eq!(
        cl_hydrated[1]["items"][1]["aggregatedOutput"],
        json!(huge_1)
    );

    let agy_hydrated = controller
        .engines
        .session_store()
        .load_session_turns_hydrated_blocking(agy_id)
        .unwrap()
        .expect("AGY 主写后应立即存在于 session-store.db");
    assert_eq!(agy_hydrated.len(), 2);
    assert_eq!(agy_hydrated[1]["id"], json!("agy-t1"));
    assert_eq!(
        agy_hydrated[1]["items"][1]["aggregatedOutput"],
        json!(huge_1)
    );
    assert_eq!(
        agy_hydrated[1]["items"][2]["contentItems"][0]["text"],
        json!(huge_1)
    );
    // 顺带验证 AGY 落盘时 M6 终态三份重复文本已自动去重。
    assert!(agy_hydrated[1]["items"][2].get("_acpRawOutput").is_none());
    assert!(agy_hydrated[1]["items"][2].get("result").is_none());

    // ARCH-R02 阶段 C（用户拍板 D1 选项 B）：已停止写入旧 `{id}.json`，
    // 既有旧侧文件必须原封不动保留原 1 轮内容（绝不覆写、绝不删除、绝不截断），最新第 2 轮仅存于 SQLite。
    let cl_legacy: Vec<Value> = serde_json::from_slice(
        &std::fs::read(
            dir.path()
                .join("claude-session-turns")
                .join(format!("{claude_id}.json")),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        cl_legacy.len(),
        1,
        "阶段 C 停写后既有 Claude 旧侧文件不得被改写或截断"
    );
    let agy_legacy: Vec<Value> = serde_json::from_slice(
        &std::fs::read(
            dir.path()
                .join("antigravity-session-turns")
                .join(format!("{agy_id}.json")),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        agy_legacy.len(),
        1,
        "阶段 C 停写后既有 AGY 旧侧文件不得被改写或截断"
    );

    // 2. 模拟写入中途崩溃：
    // (a) SQLite WAL 写入半截未提交事务后直接丢弃回滚；
    // (b) 模拟旧 `{id}.json` 在崩溃时刻尚未落盘/已滞后或残留 `.tmp`，验证重启后真源完全由 SQLite WAL 守护。
    drop(auth);
    drop(controller);
    {
        let db_path = dir.path().join("session-store.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch("BEGIN IMMEDIATE;").unwrap();
        conn.execute(
            "INSERT INTO session_turns (session_id, turn_seq, turn_id, payload_json, updated_at_ms)
             VALUES (?1, 99, 'aborted-crash-turn', '{\"id\":\"aborted-crash-turn\"}', 1700099999000)",
            rusqlite::params![&claude_id],
        )
        .unwrap();
        // 不 COMMIT 直接 drop，模拟进程写入中途崩溃回滚。
    }
    std::fs::remove_file(
        dir.path()
            .join("claude-session-turns")
            .join(format!("{claude_id}.json")),
    )
    .unwrap();
    std::fs::write(
        dir.path()
            .join("antigravity-session-turns")
            .join(format!("{agy_id}.json")),
        b"[]",
    )
    .unwrap();

    // 3. 重启全新 HarnessController：验证冷启动零加载、全部已提交轮次无损恢复且无半截脏轮次。
    let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let restarted_auth = make_desktop_auth(&restarted).await;
    assert_eq!(
        restarted.engines.claude().test_is_turns_loaded(&claude_id),
        Some(false),
        "重启后已完结 Claude 会话应冷启动零加载"
    );
    assert_eq!(
        restarted.engines.antigravity().test_is_turns_loaded(agy_id),
        Some(false),
        "重启后已完结 AGY 会话应冷启动零加载"
    );

    let mut cl_hist = restarted
        .call_backend(
            "history",
            json!({ "threadId": &claude_id, "limit": 10 }),
            &restarted_auth,
        )
        .await
        .unwrap();
    assert_eq!(cl_hist["turnIds"], json!(["cl-t0", "cl-t1"]));
    let cl_stubs =
        hydrate_all_deferred_stubs(&restarted, &claude_id, &restarted_auth, &mut cl_hist).await;
    assert!(cl_stubs >= 2, "重启后应仍从 SQLite 拆离并补水全部大输出");
    assert_eq!(
        cl_hist["data"][0]["items"][1]["aggregatedOutput"],
        json!(huge_1)
    );
    assert_eq!(
        cl_hist["data"][1]["items"][1]["aggregatedOutput"],
        json!(huge_0)
    );
    assert_eq!(
        restarted.engines.claude().test_is_turns_loaded(&claude_id),
        Some(false),
        "只读恢复历史不得唤醒内存缓存"
    );

    let mut agy_hist = restarted
        .call_backend(
            "history",
            json!({ "threadId": agy_id, "limit": 10 }),
            &restarted_auth,
        )
        .await
        .unwrap();
    assert_eq!(agy_hist["turnIds"], json!(["agy-t0", "agy-t1"]));
    let agy_stubs =
        hydrate_all_deferred_stubs(&restarted, agy_id, &restarted_auth, &mut agy_hist).await;
    assert!(agy_stubs >= 2);
    assert_eq!(
        agy_hist["data"][0]["items"][1]["aggregatedOutput"],
        json!(huge_1)
    );
    assert_eq!(
        agy_hist["data"][0]["items"][2]["contentItems"][0]["text"],
        json!(huge_1)
    );
    assert_eq!(
        agy_hist["data"][1]["items"][1]["aggregatedOutput"],
        json!(huge_0)
    );
    assert_eq!(
        agy_hist["data"][1]["items"][2]["contentItems"][0]["text"],
        json!(huge_0)
    );
    assert_eq!(
        restarted.engines.antigravity().test_is_turns_loaded(agy_id),
        Some(false)
    );

    // 4. 在旧 `{id}.json` 缺失/滞后前提下继续追加第 3 轮：TurnSlot 必须从 SQLite 自动补水全部历史再追加，绝不丢失前两轮！
    restarted
        .engines
        .claude()
        .test_push_turn_and_save(&claude_id, make_claude_turn("cl-t2", "崩溃后续写", &huge_2))
        .await
        .unwrap();
    restarted
        .engines
        .antigravity()
        .test_push_turn_and_save(agy_id, make_agy_turn("agy-t2", "AGY 崩溃后续写", &huge_2))
        .await
        .unwrap();

    let cl_after = restarted
        .engines
        .session_store()
        .load_session_turns_hydrated_blocking(&claude_id)
        .unwrap()
        .unwrap();
    assert_eq!(cl_after.len(), 3);
    assert_eq!(cl_after[0]["items"][1]["aggregatedOutput"], json!(huge_0));
    assert_eq!(cl_after[1]["items"][1]["aggregatedOutput"], json!(huge_1));
    assert_eq!(cl_after[2]["items"][1]["aggregatedOutput"], json!(huge_2));

    let agy_after = restarted
        .engines
        .session_store()
        .load_session_turns_hydrated_blocking(agy_id)
        .unwrap()
        .unwrap();
    assert_eq!(agy_after.len(), 3);
    assert_eq!(
        agy_after[0]["items"][2]["contentItems"][0]["text"],
        json!(huge_0)
    );
    assert_eq!(
        agy_after[1]["items"][2]["contentItems"][0]["text"],
        json!(huge_1)
    );
    assert_eq!(
        agy_after[2]["items"][2]["contentItems"][0]["text"],
        json!(huge_2)
    );
}

#[tokio::test]
async fn r02_phase_b_bounded_lru_eviction_reload_and_zero_cold_startup() {
    let dir = tempfile::tempdir().unwrap();
    let big = "LRU-PAYLOAD-".repeat(2_000); // ~24 KiB per session

    let cl_ids = [
        (
            "claude-bbbbbbbb-1111-4222-8333-444444444401",
            "bbbbbbbb-1111-4222-8333-444444444401",
        ),
        (
            "claude-bbbbbbbb-1111-4222-8333-444444444402",
            "bbbbbbbb-1111-4222-8333-444444444402",
        ),
        (
            "claude-bbbbbbbb-1111-4222-8333-444444444403",
            "bbbbbbbb-1111-4222-8333-444444444403",
        ),
    ];
    let agy_ids = [
        ("antigravity-r02b-lru-1", "native-lru-1"),
        ("antigravity-r02b-lru-2", "native-lru-2"),
        ("antigravity-r02b-lru-3", "native-lru-3"),
    ];

    let cl_seed: Vec<_> = cl_ids
        .iter()
        .enumerate()
        .map(|(i, (id, uuid))| {
            (
                *id,
                *uuid,
                vec![make_claude_turn(&format!("cl-lru-{i}-t0"), "初始", &big)],
            )
        })
        .collect();
    let agy_seed: Vec<_> = agy_ids
        .iter()
        .enumerate()
        .map(|(i, (id, native))| {
            (
                *id,
                *native,
                vec![make_agy_turn(&format!("agy-lru-{i}-t0"), "初始", &big)],
            )
        })
        .collect();

    seed_claude_conversations(dir.path(), &cl_seed);
    seed_antigravity_conversations(dir.path(), &agy_seed);

    let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let auth = make_desktop_auth(&controller).await;

    // 1. 冷启动时全部 6 个历史会话 0 加载、0 字节占用。
    assert_eq!(
        controller.engines.claude().turn_cache().stats().total_bytes,
        0
    );
    assert_eq!(
        controller
            .engines
            .antigravity()
            .turn_cache()
            .stats()
            .total_bytes,
        0
    );
    for (id, _) in &cl_ids {
        assert_eq!(
            controller.engines.claude().test_is_turns_loaded(id),
            Some(false)
        );
    }
    for (id, _) in &agy_ids {
        assert_eq!(
            controller.engines.antigravity().test_is_turns_loaded(id),
            Some(false)
        );
    }

    // 2. 经 `/api/read/history` 依次读取 6 个会话：全部命中 SQLite 且保持 0 字节内存唤醒。
    for (id, _) in &cl_ids {
        let resp = controller
            .call_backend("history", json!({ "threadId": id, "limit": 4 }), &auth)
            .await
            .unwrap();
        assert_eq!(resp["ok"], json!(true));
        assert_eq!(
            controller.engines.claude().test_is_turns_loaded(id),
            Some(false)
        );
    }
    for (id, _) in &agy_ids {
        let resp = controller
            .call_backend("history", json!({ "threadId": id, "limit": 4 }), &auth)
            .await
            .unwrap();
        assert_eq!(resp["ok"], json!(true));
        assert_eq!(
            controller.engines.antigravity().test_is_turns_loaded(id),
            Some(false)
        );
    }
    assert_eq!(
        controller.engines.claude().turn_cache().stats().total_bytes,
        0
    );
    assert_eq!(
        controller
            .engines
            .antigravity()
            .turn_cache()
            .stats()
            .total_bytes,
        0
    );

    // 3. 将缓存预算设为仅容纳 ~1 个会话（40 KiB），依次写入 3 个会话验证自动 LRU 驱逐最老空闲会话。
    controller
        .engines
        .claude()
        .turn_cache()
        .set_max_bytes(40 * 1024);
    controller
        .engines
        .antigravity()
        .turn_cache()
        .set_max_bytes(40 * 1024);

    for (i, (id, _)) in cl_ids.iter().enumerate() {
        controller
            .engines
            .claude()
            .test_mutate_turn_and_save(id, 0, |t| {
                t["items"][2]["text"] = json!(format!("cl-updated-{i}"));
            })
            .await
            .unwrap();
    }
    for (i, (id, _)) in agy_ids.iter().enumerate() {
        controller
            .engines
            .antigravity()
            .test_mutate_turn_and_save(id, 0, |t| {
                t["items"][3]["text"] = json!(format!("agy-updated-{i}"));
            })
            .await
            .unwrap();
    }

    let cl_stats = controller.engines.claude().turn_cache().stats();
    let agy_stats = controller.engines.antigravity().turn_cache().stats();
    assert!(
        cl_stats.evictions >= 2,
        "Claude 应触发 LRU 驱逐旧空闲会话，实测：{cl_stats:?}"
    );
    assert!(
        agy_stats.evictions >= 2,
        "AGY 应触发 LRU 驱逐旧空闲会话，实测：{agy_stats:?}"
    );
    assert_eq!(
        controller
            .engines
            .claude()
            .test_is_turns_loaded(cl_ids[0].0),
        Some(false),
        "最老空闲 Claude 会话应已被驱逐且 published 不滞留强引用"
    );
    assert_eq!(
        controller
            .engines
            .antigravity()
            .test_is_turns_loaded(agy_ids[0].0),
        Some(false),
        "最老空闲 AGY 会话应已被驱逐且 published 不滞留强引用"
    );

    // 4. 被驱逐会话只读走 SQLite（不重新加载进内存），写操作则自动从 SQLite 补水完整原文并成功保存。
    let cl0_hist = controller
        .call_backend(
            "history",
            json!({ "threadId": cl_ids[0].0, "limit": 4 }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(
        cl0_hist["data"][0]["items"][2]["text"],
        json!("cl-updated-0")
    );
    assert_eq!(
        controller
            .engines
            .claude()
            .test_is_turns_loaded(cl_ids[0].0),
        Some(false),
        "被驱逐 Claude 会话经 history 只读后不应重新唤醒内存"
    );

    let agy0_hist = controller
        .call_backend(
            "history",
            json!({ "threadId": agy_ids[0].0, "limit": 4 }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(
        agy0_hist["data"][0]["items"][3]["text"],
        json!("agy-updated-0")
    );
    assert_eq!(
        controller
            .engines
            .antigravity()
            .test_is_turns_loaded(agy_ids[0].0),
        Some(false)
    );

    // 对被驱逐的 0 号会话再次发起写入，验证自动重加载与原子落盘。
    controller
        .engines
        .claude()
        .test_push_turn_and_save(
            cl_ids[0].0,
            make_claude_turn("cl-lru-0-t1", "重加载后追加", &big),
        )
        .await
        .unwrap();
    controller
        .engines
        .antigravity()
        .test_push_turn_and_save(
            agy_ids[0].0,
            make_agy_turn("agy-lru-0-t1", "AGY 重加载后追加", &big),
        )
        .await
        .unwrap();
    assert_eq!(
        controller
            .engines
            .session_store()
            .load_session_turns_hydrated_blocking(cl_ids[0].0)
            .unwrap()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        controller
            .engines
            .session_store()
            .load_session_turns_hydrated_blocking(agy_ids[0].0)
            .unwrap()
            .unwrap()
            .len(),
        2
    );

    // 5. 任务结束静置释放（预算清零）验证常驻正文缓存可彻底归零。
    controller
        .engines
        .claude()
        .turn_cache()
        .evict_idle_to_budget(0);
    controller
        .engines
        .antigravity()
        .turn_cache()
        .evict_idle_to_budget(0);
    assert_eq!(
        controller.engines.claude().turn_cache().stats().total_bytes,
        0
    );
    assert_eq!(
        controller
            .engines
            .antigravity()
            .turn_cache()
            .stats()
            .total_bytes,
        0
    );
}

#[tokio::test]
async fn r02_phase_b_m6_dynamic_tool_dedup_five_paths_equivalence() {
    let parent_thread_id = "antigravity-r02b-m6-parent";
    let parent_native_id = "native-m6-parent";
    let huge_tool_text = format!(
        "M6-DYNAMIC-OUTPUT\n{}",
        "repeated-payload-row\n".repeat(450)
    );
    let schedule_text = format!(
        "Tool is running as a background task with task id: {parent_native_id}/task-42\nStatus: scheduled"
    );
    let subagent_text = "Created the following subagent:\n{\"conversationId\":\"sub-m6-001\",\"status\":\"running\"}";

    let raw_turn = json!({
        "id": "agy-m6-t0",
        "status": "completed",
        "turnStartedAtMs": 1_700_000_010_000i64,
        "items": [
            {
                "id": "m6-u0",
                "type": "userMessage",
                "sentAtMs": 1_700_000_010_000i64,
                "content": [{ "type": "text", "text": "执行动态工具、定时任务与子代理" }]
            },
            {
                "id": "m6-dyn-big",
                "type": "dynamicToolCall",
                "tool": "read_file",
                "status": "completed",
                "success": true,
                "_acpKind": "read",
                "_acpTitle": "读取文件",
                "contentItems": [{ "type": "text", "text": huge_tool_text }],
                "result": { "text": huge_tool_text },
                "_acpRawOutput": huge_tool_text
            },
            {
                "id": "m6-schedule",
                "type": "dynamicToolCall",
                "tool": "schedule",
                "status": "completed",
                "success": true,
                "_agyTimerAccepted": true,
                "contentItems": [{ "type": "text", "text": schedule_text }],
                "result": { "text": schedule_text },
                "_acpRawOutput": schedule_text
            },
            {
                "id": "m6-subagent",
                "type": "dynamicToolCall",
                "tool": "invoke_subagent",
                "status": "completed",
                "success": true,
                "startedAtMs": 1_700_000_011_000i64,
                "arguments": {
                    "Role": "Code Reviewer",
                    "TypeName": "research",
                    "Model": "gemini-4-neon"
                },
                "contentItems": [{ "type": "text", "text": subagent_text }],
                "result": { "text": subagent_text },
                "_acpRawOutput": subagent_text
            },
            {
                "id": "m6-a0",
                "type": "agentMessage",
                "completedAtMs": 1_700_000_020_000i64,
                "text": "全部完成"
            }
        ]
    });

    let bytes_before = crate::turn_cache::estimate_value_heap_bytes(&raw_turn);
    let mut deduped_turn = raw_turn.clone();
    let dedup_count = crate::antigravity::test_m6_dedup_turn(&mut deduped_turn);
    let bytes_after = crate::turn_cache::estimate_value_heap_bytes(&deduped_turn);
    assert_eq!(
        dedup_count, 6,
        "3 条终态重复动态工具均应移除 _acpRawOutput 与 result 共 6 个冗余字段"
    );
    assert!(
        bytes_after * 100 < bytes_before * 50,
        "去重后单轮估算堆字节应下降超 50%（before={bytes_before}, after={bytes_after}）"
    );
    for idx in [1usize, 2, 3] {
        assert!(deduped_turn["items"][idx].get("_acpRawOutput").is_none());
        assert!(deduped_turn["items"][idx].get("result").is_none());
        assert!(
            deduped_turn["items"][idx]["contentItems"][0]["text"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
        );
    }

    // 路径 1、2、3：迟到工具更新（无新 rawOutput/content）、task_notices 定时任务识别、子代理提取与指纹。
    let late_update = json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": "m6-dyn-big",
        "status": "completed"
    });
    let (mut before_late, before_sched, before_sig, before_refs) =
        crate::antigravity::test_m6_probe_paths(&raw_turn, &late_update, parent_native_id);
    let (mut after_late, after_sched, after_sig, after_refs) =
        crate::antigravity::test_m6_probe_paths(&deduped_turn, &late_update, parent_native_id);

    assert!(
        before_sched && after_sched,
        "路径 3：去重后 schedule 定时任务仍须准确识别"
    );
    assert_eq!(before_sig, after_sig, "路径 2：子代理指纹必须严格一致");
    assert_eq!(
        before_refs, after_refs,
        "路径 2：子代理提取结果必须严格一致"
    );
    assert_eq!(before_refs.len(), 1);
    assert_eq!(before_refs[0]["nativeId"], json!("sub-m6-001"));

    // 路径 1 & 路径 5：迟到更新后与原始轮次经公开展示投影与 Strict 清洗，产出 100% 逐字段等价
    // （前端 `tool-info.js:218` 对 dynamicToolCall 仅读 `contentItems`，去重后唯一主动缩减的是冗余 `result.text`）。
    crate::antigravity::test_project_displayed_turn(
        parent_thread_id,
        parent_native_id,
        &mut before_late,
    );
    crate::antigravity::test_project_displayed_turn(
        parent_thread_id,
        parent_native_id,
        &mut after_late,
    );
    let strip_redundant_result = |turn: &mut Value| {
        if let Some(items) = turn["items"].as_array_mut() {
            for item in items {
                if item["type"] == "dynamicToolCall"
                    && let Some(obj) = item.as_object_mut()
                {
                    obj.remove("result");
                }
            }
        }
    };
    strip_redundant_result(&mut before_late);
    strip_redundant_result(&mut after_late);
    assert_eq!(
        before_late, after_late,
        "路径 1：迟到工具更新后对外投影结果必须逐字段一致"
    );
    assert_eq!(
        after_late["items"][1]["contentItems"][0]["text"],
        json!(huge_tool_text)
    );

    let mut before_public = raw_turn.clone();
    let mut after_public = deduped_turn.clone();
    crate::antigravity::test_project_displayed_turn(
        parent_thread_id,
        parent_native_id,
        &mut before_public,
    );
    crate::antigravity::test_project_displayed_turn(
        parent_thread_id,
        parent_native_id,
        &mut after_public,
    );
    assert!(after_public["items"][1].get("result").is_none());
    strip_redundant_result(&mut before_public);
    assert_eq!(
        before_public, after_public,
        "路径 5：事件回放与公开清洗结果必须逐字段一致"
    );

    // 路径 4：写入 SQLite 重启后经 `/api/read/history` + `/api/read/hydrateOutput` 历史重开，与基线完全等价。
    let dir = tempfile::tempdir().unwrap();
    seed_antigravity_conversations(dir.path(), &[(parent_thread_id, parent_native_id, vec![])]);
    {
        let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
        controller
            .engines
            .antigravity()
            .test_push_turn_and_save(parent_thread_id, raw_turn)
            .await
            .unwrap();
    }
    let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let auth = make_desktop_auth(&restarted).await;
    let mut reopened = restarted
        .call_backend(
            "history",
            json!({ "threadId": parent_thread_id, "limit": 10 }),
            &auth,
        )
        .await
        .unwrap();
    let _ = hydrate_all_deferred_stubs(&restarted, parent_thread_id, &auth, &mut reopened).await;
    let mut reopened_turn = reopened["data"][0].clone();
    assert_eq!(
        reopened_turn["items"][1]["contentItems"][0]["text"],
        json!(huge_tool_text),
        "路径 4：SQLite 重启重开后动态工具完整原文必须无损"
    );
    // 剥离历史只读响应与无上下文投影在末轮 `messageMetadata.editable`（true vs false）上的差异。
    for target in [&mut reopened_turn, &mut before_public] {
        if let Some(items) = target["items"].as_array_mut() {
            for item in items {
                if let Some(meta) = item["messageMetadata"].as_object_mut() {
                    meta.remove("editable");
                }
            }
        }
    }
    assert_eq!(
        reopened_turn, before_public,
        "路径 4：SQLite 落盘去重重启后历史重开与未去重基线必须逐字段等价"
    );
}

#[tokio::test]
async fn r02_phase_c_stops_writing_legacy_json_and_recovers_eager_from_sqlite() {
    let dir = tempfile::tempdir().unwrap();
    let new_cl_uuid = "cccccccc-1111-4222-8333-444444444401";
    let new_cl_id = format!("claude-{new_cl_uuid}");
    let new_agy_id = "antigravity-r02c-new-01";
    let eager_agy_id = "antigravity-r02c-eager-01";

    // 1. 仅写入元数据，不预建 new_cl_id / new_agy_id 的旧侧文件；为 eager_agy_id 预置 1 轮旧侧文件。
    {
        let db = Database::open(dir.path()).unwrap();
        db.write(
            Domain::Claude,
            &json!({
                "conversations": {
                    &new_cl_id: {
                        "backend": "claude",
                        "id": &new_cl_id,
                        "nativeId": new_cl_uuid,
                        "projectId": null,
                        "cwd": "E:/workspace/r02c",
                        "linuxCwd": "/mnt/e/workspace/r02c",
                        "config": { "distribution": "", "user": "", "executable": "C:/bin/claude.exe" },
                        "title": "Claude 阶段 C 新会话",
                        "model": "claude-sonnet-4-5",
                        "effort": "high",
                        "createdAt": 1_700_000_000_000u64,
                        "updatedAt": 1_700_000_000_000u64,
                        "pinned": false,
                        "unread": false,
                        "deleted": false,
                        "resumed": true,
                        "discovered": false,
                        "lastTurnStatus": "",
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
                    new_agy_id: {
                        "backend": "antigravity",
                        "id": new_agy_id,
                        "nativeId": "native-r02c-new-01",
                        "projectId": null,
                        "cwd": "E:/workspace/r02c",
                        "linuxCwd": "/mnt/e/workspace/r02c",
                        "config": { "distribution": "", "user": "", "executable": "C:/bin/agy.exe" },
                        "title": "AGY 阶段 C 新会话",
                        "model": "gemini-4-neon",
                        "effort": "high",
                        "createdAt": 1_700_000_000_000u64,
                        "updatedAt": 1_700_000_000_000u64,
                        "pinned": false,
                        "unread": false,
                        "deleted": false,
                        "discovered": false,
                        "historyLoaded": true,
                        "turns": []
                    },
                    eager_agy_id: {
                        "backend": "antigravity",
                        "id": eager_agy_id,
                        "nativeId": "native-r02c-eager-01",
                        "projectId": null,
                        "cwd": "E:/workspace/r02c",
                        "linuxCwd": "/mnt/e/workspace/r02c",
                        "config": { "distribution": "", "user": "", "executable": "C:/bin/agy.exe" },
                        "title": "AGY 阶段 C 重启活跃收尾会话",
                        "model": "gemini-4-neon",
                        "effort": "high",
                        "createdAt": 1_700_000_000_000u64,
                        "updatedAt": 1_700_000_000_000u64,
                        "pinned": false,
                        "unread": false,
                        "deleted": false,
                        "discovered": false,
                        "historyLoaded": true,
                        "turns": []
                    }
                }
            }),
        )
        .unwrap();
    }
    let agy_turns_dir = dir.path().join("antigravity-session-turns");
    std::fs::create_dir_all(&agy_turns_dir).unwrap();
    let legacy_eager_path = agy_turns_dir.join(format!("{eager_agy_id}.json"));
    let legacy_eager_bytes = serde_json::to_vec(&vec![make_agy_turn(
        "eager-t0",
        "旧版第 0 轮",
        "legacy-out",
    )])
    .unwrap();
    std::fs::write(&legacy_eager_path, &legacy_eager_bytes).unwrap();

    // 2. 写入新轮次：验证不新建旧 `{id}.json`，且不修改既有 `legacy_eager_path`。
    {
        let controller = HarnessController::new(dir.path().to_path_buf()).unwrap();
        controller
            .engines
            .claude()
            .test_push_turn_and_save(
                &new_cl_id,
                make_claude_turn("cl-c-t0", "阶段 C 纯 SQLite 轮", "claude-sqlite-only"),
            )
            .await
            .unwrap();
        controller
            .engines
            .antigravity()
            .test_push_turn_and_save(
                new_agy_id,
                make_agy_turn("agy-c-t0", "阶段 C AGY 纯 SQLite 轮", "agy-sqlite-only"),
            )
            .await
            .unwrap();
        controller
            .engines
            .antigravity()
            .test_push_turn_and_save(
                eager_agy_id,
                json!({
                    "id": "eager-t1-running",
                    "status": "inProgress",
                    "turnStartedAtMs": 1_700_000_020_000i64,
                    "items": [
                        {
                            "id": "eu-1",
                            "type": "userMessage",
                            "sentAtMs": 1_700_000_020_000i64,
                            "content": [{ "type": "text", "text": "崩溃前进行中的第 1 轮" }]
                        }
                    ]
                }),
            )
            .await
            .unwrap();
    }

    assert!(
        !dir.path()
            .join("claude-session-turns")
            .join(format!("{new_cl_id}.json"))
            .exists(),
        "阶段 C 停写后绝不得新建 Claude 旧侧文件"
    );
    assert!(
        !agy_turns_dir.join(format!("{new_agy_id}.json")).exists(),
        "阶段 C 停写后绝不得新建 AGY 旧侧文件"
    );
    assert_eq!(
        std::fs::read(&legacy_eager_path).unwrap(),
        legacy_eager_bytes,
        "阶段 C 停写后既有旧 `{{id}}.json` 必须字节级原样保留"
    );

    // 3. 模拟崩溃前 `eager_agy_id` 处于活跃态（`activeTurnId` 非空），重启验证 `new_with_session_store`
    //    优先从 SQLite 还原全部 2 轮并把第 2 轮收尾为 `interrupted`，绝不回退成 1 轮旧侧文件！
    {
        let db = Database::open(dir.path()).unwrap();
        let mut agy_state: Value = db.load(Domain::Antigravity).unwrap();
        agy_state["conversations"][eager_agy_id]["activeTurnId"] = json!("eager-t1-running");
        db.write(Domain::Antigravity, &agy_state).unwrap();
    }
    let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
    let auth = make_desktop_auth(&restarted).await;

    let cl_hist = restarted
        .call_backend(
            "history",
            json!({ "threadId": &new_cl_id, "limit": 10 }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(cl_hist["turnIds"], json!(["cl-c-t0"]));

    let agy_new_hist = restarted
        .call_backend(
            "history",
            json!({ "threadId": new_agy_id, "limit": 10 }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(agy_new_hist["turnIds"], json!(["agy-c-t0"]));

    let eager_hist = restarted
        .call_backend(
            "history",
            json!({ "threadId": eager_agy_id, "limit": 10 }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(
        eager_hist["turnIds"],
        json!(["eager-t0", "eager-t1-running"]),
        "重启期 eager 活跃会话必须优先从 SQLite 恢复完整 2 轮，绝不读回滞后的 1 轮旧侧文件"
    );
    assert_eq!(
        eager_hist["data"][0]["status"],
        json!("interrupted"),
        "重启收尾必须将崩溃前进行中的第 2 轮标记为 interrupted"
    );
}
