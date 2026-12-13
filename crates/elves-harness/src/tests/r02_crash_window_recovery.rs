//! ARCH-R21（D7-A）：两库写入失败一致性真实测试（零生产故障注入）。
//!
//! 写入顺序：非删除类正文先同步提交至 `<state_dir>/session-store.db`（SQLite WAL），
//! 元数据后写入 `<state_dir>/harness.db`（SQLite WAL）；删除类 `Delete` 延后至 `harness.db` 确认落盘后再执行。
//! 本测试通过独立 `rusqlite::Connection` 执行 `BEGIN EXCLUSIVE` 占住真实 SQLite 写锁，覆盖：
//! 1. Claude 与 Antigravity 两后端 × 4 场景（新建会话、追加轮次、编辑、删除含正文未加载冷态永久删除）及重启后状态；
//! 2. 补偿回滚严格遵循“仅删除本次新建、已有恢复修改前、绝不误删失败前既有会话与轮次”；
//! 3. 真实补偿写回 `session-store.db` 同样失败时，两后端均置 `storage_failed` 暂停新写入并输出诊断日志，直到重启恢复。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::session_deletion::{Backend as PermanentDeleteBackend, Record as DeletionRecord};
use crate::tests::desktop_authorization;
use crate::{Device, HarnessAuthorization, HarnessController, desktop};
use elves_core::{now_ms, sha256_hex};

struct SqliteExclusiveLock {
    conn: rusqlite::Connection,
}

impl SqliteExclusiveLock {
    fn acquire_file(path: &Path) -> Self {
        let conn = rusqlite::Connection::open(path).unwrap();
        conn.execute_batch("BEGIN EXCLUSIVE;").unwrap();
        Self { conn }
    }

    fn acquire_harness_db(dir: &Path) -> Self {
        Self::acquire_file(&dir.join(crate::storage::FILE))
    }
}

impl Drop for SqliteExclusiveLock {
    fn drop(&mut self) {
        let _ = self.conn.execute_batch("ROLLBACK;");
    }
}

/// 在后台线程轮询 `session-store.db`，一旦检测到主写已将预期变更落入 SQLite WAL（此时主流程正阻塞于
/// `harness.db` 的 5 秒写锁等待），立即在真实 SQLite 连接上执行 `BEGIN EXCLUSIVE` 占住 `session-store.db` 写锁，
/// 从而在不引入任何生产故障注入的前提下，真实触发主流程回滚补偿写入失败。
struct PostCommitSessionStoreLocker {
    stop: Arc<AtomicBool>,
    locked: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl PostCommitSessionStoreLocker {
    fn spawn_until_session_matches(dir: &Path, session_id: &str, expected_turn_count: i64) -> Self {
        let db_path: PathBuf = dir.join(crate::session_store_bridge::SESSION_STORE_DB_FILE);
        let session_id = session_id.to_owned();
        let stop = Arc::new(AtomicBool::new(false));
        let locked = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop);
        let locked_clone = Arc::clone(&locked);
        let handle = std::thread::spawn(move || {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            let _ = conn.busy_timeout(Duration::from_secs(10));
            let deadline = Instant::now() + Duration::from_secs(15);
            while !stop_clone.load(Ordering::Acquire) && Instant::now() < deadline {
                let count: Option<i64> = conn
                    .query_row(
                        "SELECT turn_count FROM session_meta WHERE session_id = ?1",
                        rusqlite::params![&session_id],
                        |row| row.get(0),
                    )
                    .ok();
                if count == Some(expected_turn_count) {
                    conn.execute_batch("BEGIN EXCLUSIVE;").unwrap();
                    locked_clone.store(true, Ordering::Release);
                    while !stop_clone.load(Ordering::Acquire) {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    let _ = conn.execute_batch("ROLLBACK;");
                    return;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
        });
        Self {
            stop,
            locked,
            handle: Some(handle),
        }
    }

    fn did_lock(&self) -> bool {
        self.locked.load(Ordering::Acquire)
    }
}

impl Drop for PostCommitSessionStoreLocker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

async fn make_desktop_auth(controller: &Arc<HarnessController>) -> HarnessAuthorization {
    let device = Device {
        id: "r21-two-db-device".into(),
        name: "R21 两库写入失败测试设备".into(),
        token_hash: sha256_hex("r21-two-db-token"),
        client_id_hash: String::new(),
        key_id: desktop::DEVICE_KEY_ID.into(),
        created_at_ms: now_ms(),
        expires_at_ms: u64::MAX,
        last_seen_at_ms: now_ms(),
        public_origin: None,
    };
    desktop_authorization(controller.authorization(device, None)).await
}

fn turn_json(turn_id: &str, status: &str, text: &str) -> Value {
    json!({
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
    })
}

fn turn_user_texts(turns: &[Value]) -> Vec<String> {
    turns
        .iter()
        .map(|t| {
            t["items"][0]["content"][0]["text"]
                .as_str()
                .unwrap_or("")
                .to_owned()
        })
        .collect()
}

fn make_deletion_record(thread_id: &str, instance_id: &str, native_id: &str) -> DeletionRecord {
    DeletionRecord {
        thread_id: thread_id.to_owned(),
        instance_id: instance_id.to_owned(),
        native_ids: vec![native_id.to_owned()],
        thread_ids: vec![thread_id.to_owned()],
        device_id: "r21-two-db-device".into(),
        request_id: None,
        state: "deleted".into(),
        plan: json!({}),
        environment: json!({}),
        payload_hash: "0".repeat(64),
        deferred_at_ms: None,
        deferred_blocked_logged: false,
        root_native_ids: vec![native_id.to_owned()],
        deferred_step_counts: BTreeMap::new(),
    }
}

async fn list_sidebar_ids(controller: &Arc<HarnessController>, backend: &str) -> Vec<String> {
    let mut sidebar = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
    if backend == "claude" {
        controller
            .engines
            .claude()
            .merge_sidebar_instances_lightweight(&mut sidebar, None)
            .await;
    } else {
        controller
            .engines
            .antigravity()
            .merge_sidebar_instances_lightweight(&mut sidebar, None)
            .await;
    }
    let mut ids: Vec<String> = sidebar["recent"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row["id"].as_str().map(str::to_owned))
        .collect();
    ids.sort();
    ids
}

async fn read_history_texts(
    controller: &Arc<HarnessController>,
    auth: &HarnessAuthorization,
    thread_id: &str,
) -> Result<Vec<String>, String> {
    match controller
        .call_backend(
            "history",
            json!({ "threadId": thread_id, "limit": 20 }),
            auth,
        )
        .await
    {
        Ok(val) => {
            let mut turns = val["data"].as_array().cloned().unwrap_or_default();
            turns.reverse();
            Ok(turn_user_texts(&turns))
        }
        Err(err) => Err(err.to_string()),
    }
}

fn read_diagnostic_events(log_path: &Path) -> Vec<Value> {
    let _ = crate::diagnostic_log::append_diagnostic_log_sync("r21.test.flush_barrier", json!({}));
    let content = std::fs::read_to_string(log_path).unwrap_or_default();
    content
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .collect()
}

#[tokio::test]
async fn r21_claude_two_db_write_failure_rolls_back_and_preserves_preexisting_data() {
    let pre_uuid = "11111111-1111-4111-8111-111111111101";
    let pre_id = format!("claude-{pre_uuid}");
    let new_uuid = "22222222-2222-4222-8222-222222222202";
    let new_id = format!("claude-{new_uuid}");
    let sib_uuid = "11111111-1111-4111-8111-111111111109";
    let sib_id = format!("claude-{sib_uuid}");

    // 1. 新建会话写 `harness.db` 失败：仅删除本次新建会话，既有会话与轮次丝毫不受影响，重启完全一致
    {
        let dir = tempfile::tempdir().unwrap();
        let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
        ctrl.engines
            .claude()
            .test_create_conversation_and_save(
                &pre_id,
                pre_uuid,
                "已有会话",
                turn_json("t0", "completed", "已有内容"),
            )
            .await
            .unwrap();

        let lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        assert!(
            ctrl.engines
                .claude()
                .test_create_conversation_and_save(
                    &new_id,
                    new_uuid,
                    "失败新建",
                    turn_json("tn0", "completed", "新建内容"),
                )
                .await
                .is_err()
        );
        assert!(
            ctrl.engines
                .claude()
                .test_read_memory_summary(&new_id)
                .is_none(),
            "新建失败后内存中不得残留新建会话"
        );
        assert!(
            ctrl.engines
                .claude()
                .test_read_memory_summary(&pre_id)
                .is_some(),
            "既有会话在内存中必须完好"
        );
        assert!(
            !ctrl.engines.claude().is_storage_failed(),
            "补偿回滚成功时 Claude 不应进入 storage_failed 熔断态"
        );
        drop(lock);
        drop(ctrl);

        let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
        let auth = make_desktop_auth(&restarted).await;
        assert_eq!(
            list_sidebar_ids(&restarted, "claude").await,
            vec![pre_id.clone()]
        );
        assert_eq!(
            restarted
                .engines
                .session_store()
                .load_session_turns_hydrated_blocking(&new_id)
                .unwrap(),
            None,
            "失败新建会话必须从 session-store.db 彻底回滚删除"
        );
        assert_eq!(
            read_history_texts(&restarted, &auth, &pre_id)
                .await
                .unwrap(),
            vec!["已有内容".to_owned()],
            "既有会话正文必须完好无损"
        );
    }

    // 2. 追加轮次写 `harness.db` 失败：内存与 session-store.db 均回滚至追加前轮次，重启一致
    {
        let dir = tempfile::tempdir().unwrap();
        let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
        ctrl.engines
            .claude()
            .test_create_conversation_and_save(
                &pre_id,
                pre_uuid,
                "已有会话",
                turn_json("t0", "completed", "第一轮"),
            )
            .await
            .unwrap();

        let lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        assert!(
            ctrl.engines
                .claude()
                .test_push_turn_and_save(&pre_id, turn_json("t1", "completed", "失败追加第二轮"))
                .await
                .is_err()
        );
        let mem = ctrl
            .engines
            .claude()
            .test_read_memory_summary(&pre_id)
            .unwrap();
        assert_eq!(
            mem.2.as_deref().map(turn_user_texts),
            Some(vec!["第一轮".to_owned()]),
            "追加失败后内存必须回滚至第一轮"
        );
        let sqlite_after_fail = ctrl
            .engines
            .session_store()
            .load_session_turns_hydrated_blocking(&pre_id)
            .unwrap()
            .map(|v| turn_user_texts(&v));
        assert_eq!(
            sqlite_after_fail,
            Some(vec!["第一轮".to_owned()]),
            "追加失败后 session-store.db 必须同步回滚至第一轮"
        );
        drop(lock);
        drop(ctrl);

        let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
        let auth = make_desktop_auth(&restarted).await;
        assert_eq!(
            read_history_texts(&restarted, &auth, &pre_id)
                .await
                .unwrap(),
            vec!["第一轮".to_owned()]
        );
    }

    // 3. 编辑轮次写 `harness.db` 失败：内存与 session-store.db 均回滚至编辑前原文，重启一致
    {
        let dir = tempfile::tempdir().unwrap();
        let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
        ctrl.engines
            .claude()
            .test_create_conversation_and_save(
                &pre_id,
                pre_uuid,
                "已有会话",
                turn_json("t0", "completed", "编辑前原文"),
            )
            .await
            .unwrap();

        let lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        assert!(
            ctrl.engines
                .claude()
                .test_mutate_turn_and_save(&pre_id, 0, |turn| {
                    turn["items"][0]["content"][0]["text"] = json!("失败的编辑内容");
                })
                .await
                .is_err()
        );
        let mem = ctrl
            .engines
            .claude()
            .test_read_memory_summary(&pre_id)
            .unwrap();
        assert_eq!(
            mem.2.as_deref().map(turn_user_texts),
            Some(vec!["编辑前原文".to_owned()])
        );
        let sqlite_after_fail = ctrl
            .engines
            .session_store()
            .load_session_turns_hydrated_blocking(&pre_id)
            .unwrap()
            .map(|v| turn_user_texts(&v));
        assert_eq!(sqlite_after_fail, Some(vec!["编辑前原文".to_owned()]));
        drop(lock);
        drop(ctrl);

        let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
        let auth = make_desktop_auth(&restarted).await;
        assert_eq!(
            read_history_texts(&restarted, &auth, &pre_id)
                .await
                .unwrap(),
            vec!["编辑前原文".to_owned()]
        );
    }

    // 4. 删除（正文未加载冷态永久删除 `clean_local`）写 `harness.db` 失败：
    //    不得提前删除 SQLite 正文、不得破坏缓存槽、不得污染 `is_expected_deleted`；解锁后再删须正常成功且不波及兄弟会话
    {
        let dir = tempfile::tempdir().unwrap();
        {
            let seed = HarnessController::new(dir.path().to_path_buf()).unwrap();
            seed.engines
                .claude()
                .test_create_conversation_and_save(
                    &pre_id,
                    pre_uuid,
                    "待删冷会话",
                    turn_json("t0", "completed", "冷会话原始正文"),
                )
                .await
                .unwrap();
            seed.engines
                .claude()
                .test_create_conversation_and_save(
                    &sib_id,
                    sib_uuid,
                    "兄弟保留会话",
                    turn_json("ts0", "completed", "兄弟会话正文"),
                )
                .await
                .unwrap();
        }
        let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
        assert_eq!(
            ctrl.engines.claude().test_is_turns_loaded(&pre_id),
            Some(false),
            "重启后 Claude 待删会话正文应为未加载冷态"
        );
        let record = make_deletion_record(&pre_id, "claude:local", pre_uuid);

        let lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        let clean_ok =
            PermanentDeleteBackend::clean_local(ctrl.engines.claude().as_ref(), &record).await;
        assert!(!clean_ok, "harness.db 写锁占用时 clean_local 必须返回失败");
        let mem = ctrl
            .engines
            .claude()
            .test_read_memory_summary(&pre_id)
            .unwrap();
        assert!(!mem.1, "删除失败后内存 deleted 标志必须保持 false");
        assert!(
            !ctrl.engines.session_store().is_expected_deleted(&pre_id),
            "删除失败后不得提前污染 SessionStoreBridge 的 deleted 标记"
        );
        let sqlite_after_fail = ctrl
            .engines
            .session_store()
            .load_session_turns_hydrated_blocking(&pre_id)
            .unwrap()
            .map(|v| turn_user_texts(&v));
        assert_eq!(
            sqlite_after_fail,
            Some(vec!["冷会话原始正文".to_owned()]),
            "冷会话永久删除写失败时 session-store.db 原有轮次必须 100% 完好"
        );
        drop(lock);
        drop(ctrl);

        let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
        let auth = make_desktop_auth(&restarted).await;
        assert_eq!(
            list_sidebar_ids(&restarted, "claude").await,
            vec![pre_id.clone(), sib_id.clone()]
        );
        assert_eq!(
            read_history_texts(&restarted, &auth, &pre_id)
                .await
                .unwrap(),
            vec!["冷会话原始正文".to_owned()],
            "重启后冷会话历史正文不得丢失"
        );
        assert_eq!(
            read_history_texts(&restarted, &auth, &sib_id)
                .await
                .unwrap(),
            vec!["兄弟会话正文".to_owned()]
        );

        // 解锁状态下重新执行永久删除：目标会话彻底删除，兄弟会话丝毫不受影响
        assert!(
            PermanentDeleteBackend::clean_local(restarted.engines.claude().as_ref(), &record).await
        );
        assert_eq!(
            restarted
                .engines
                .session_store()
                .load_session_turns_hydrated_blocking(&pre_id)
                .unwrap(),
            None
        );
        assert_eq!(
            restarted
                .engines
                .session_store()
                .load_session_turns_hydrated_blocking(&sib_id)
                .unwrap()
                .map(|v| turn_user_texts(&v)),
            Some(vec!["兄弟会话正文".to_owned()])
        );
    }
}

#[tokio::test]
async fn r21_antigravity_two_db_write_failure_rolls_back_and_preserves_preexisting_data() {
    let pre_uuid = "33333333-3333-4333-8333-333333333303";
    let pre_id = format!("antigravity-{pre_uuid}");
    let new_uuid = "44444444-4444-4444-8444-444444444404";
    let new_id = format!("antigravity-{new_uuid}");
    let sib_uuid = "33333333-3333-4333-8333-333333333309";
    let sib_id = format!("antigravity-{sib_uuid}");

    // 1. 新建会话写 `harness.db` 失败：回滚删除本次新建会话，重启不复活，既有会话完好
    {
        let dir = tempfile::tempdir().unwrap();
        let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
        ctrl.engines
            .antigravity()
            .test_create_conversation_and_save(
                &pre_id,
                pre_uuid,
                "已有 AGY 会话",
                turn_json("t0", "completed", "已有 AGY 内容"),
            )
            .await
            .unwrap();

        let lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        assert!(
            ctrl.engines
                .antigravity()
                .test_create_conversation_and_save(
                    &new_id,
                    new_uuid,
                    "失败新建 AGY",
                    turn_json("tn0", "completed", "新建 AGY 内容"),
                )
                .await
                .is_err()
        );
        assert!(ctrl.engines.antigravity().is_storage_failed());
        assert!(
            ctrl.engines
                .antigravity()
                .test_read_memory_summary(&new_id)
                .is_none()
        );
        assert!(
            ctrl.engines
                .antigravity()
                .test_read_memory_summary(&pre_id)
                .is_some()
        );
        assert_eq!(
            ctrl.engines
                .session_store()
                .load_session_turns_hydrated_blocking(&new_id)
                .unwrap(),
            None,
            "AGY 新建失败后 session-store.db 必须立即回滚删除新建会话"
        );
        drop(lock);
        drop(ctrl);

        let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
        let auth = make_desktop_auth(&restarted).await;
        assert_eq!(
            list_sidebar_ids(&restarted, "antigravity").await,
            vec![pre_id.clone()],
            "重启后失败新建的 AGY 会话不得复活"
        );
        assert_eq!(
            read_history_texts(&restarted, &auth, &pre_id)
                .await
                .unwrap(),
            vec!["已有 AGY 内容".to_owned()]
        );
    }

    // 2. 追加轮次写 `harness.db` 失败：内存无分裂态、SQLite 回滚至第一轮、重启一致
    {
        let dir = tempfile::tempdir().unwrap();
        let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
        ctrl.engines
            .antigravity()
            .test_create_conversation_and_save(
                &pre_id,
                pre_uuid,
                "已有 AGY 会话",
                turn_json("t0", "completed", "AGY 第一轮"),
            )
            .await
            .unwrap();

        let lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        assert!(
            ctrl.engines
                .antigravity()
                .test_push_turn_and_save(
                    &pre_id,
                    turn_json("t1", "completed", "AGY 失败追加第二轮")
                )
                .await
                .is_err()
        );
        assert!(ctrl.engines.antigravity().is_storage_failed());
        let mem = ctrl
            .engines
            .antigravity()
            .test_read_memory_summary(&pre_id)
            .unwrap();
        assert_eq!(
            mem.2.as_deref().map(turn_user_texts),
            Some(vec!["AGY 第一轮".to_owned()]),
            "AGY 追加失败后内存不得残留失败轮次（消除分裂态）"
        );
        assert_eq!(
            ctrl.engines
                .session_store()
                .load_session_turns_hydrated_blocking(&pre_id)
                .unwrap()
                .map(|v| turn_user_texts(&v)),
            Some(vec!["AGY 第一轮".to_owned()]),
            "AGY 追加失败后 session-store.db 必须回滚至第一轮"
        );
        drop(lock);
        drop(ctrl);

        let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
        let auth = make_desktop_auth(&restarted).await;
        assert_eq!(
            read_history_texts(&restarted, &auth, &pre_id)
                .await
                .unwrap(),
            vec!["AGY 第一轮".to_owned()]
        );
    }

    // 3. 编辑轮次写 `harness.db` 失败：内存无分裂态、SQLite 回滚至编辑前原文、重启一致
    {
        let dir = tempfile::tempdir().unwrap();
        let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
        ctrl.engines
            .antigravity()
            .test_create_conversation_and_save(
                &pre_id,
                pre_uuid,
                "已有 AGY 会话",
                turn_json("t0", "completed", "AGY 编辑前原文"),
            )
            .await
            .unwrap();

        let lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        assert!(
            ctrl.engines
                .antigravity()
                .test_mutate_turn_and_save(&pre_id, 0, |turn| {
                    turn["items"][0]["content"][0]["text"] = json!("AGY 失败的编辑内容");
                })
                .await
                .is_err()
        );
        assert!(ctrl.engines.antigravity().is_storage_failed());
        let mem = ctrl
            .engines
            .antigravity()
            .test_read_memory_summary(&pre_id)
            .unwrap();
        assert_eq!(
            mem.2.as_deref().map(turn_user_texts),
            Some(vec!["AGY 编辑前原文".to_owned()])
        );
        assert_eq!(
            ctrl.engines
                .session_store()
                .load_session_turns_hydrated_blocking(&pre_id)
                .unwrap()
                .map(|v| turn_user_texts(&v)),
            Some(vec!["AGY 编辑前原文".to_owned()])
        );
        drop(lock);
        drop(ctrl);

        let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
        let auth = make_desktop_auth(&restarted).await;
        assert_eq!(
            read_history_texts(&restarted, &auth, &pre_id)
                .await
                .unwrap(),
            vec!["AGY 编辑前原文".to_owned()]
        );
    }

    // 4. 删除（正文未加载冷态永久删除 `clean_local`）写 `harness.db` 失败：
    //    SQLite 原文与内存冷态均完好，不污染 `deleted`；重启后历史完好，解锁再删只删目标会话
    {
        let dir = tempfile::tempdir().unwrap();
        {
            let seed = HarnessController::new(dir.path().to_path_buf()).unwrap();
            seed.engines
                .antigravity()
                .test_create_conversation_and_save(
                    &pre_id,
                    pre_uuid,
                    "待删 AGY 冷会话",
                    turn_json("t0", "completed", "AGY 冷会话原始正文"),
                )
                .await
                .unwrap();
            seed.engines
                .antigravity()
                .test_create_conversation_and_save(
                    &sib_id,
                    sib_uuid,
                    "兄弟保留 AGY 会话",
                    turn_json("ts0", "completed", "兄弟 AGY 正文"),
                )
                .await
                .unwrap();
        }
        let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
        assert_eq!(
            ctrl.engines.antigravity().test_is_turns_loaded(&pre_id),
            Some(false),
            "重启后 AGY 待删会话正文应为未加载冷态"
        );
        let record = make_deletion_record(&pre_id, "antigravity:local", pre_uuid);

        let lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        let clean_ok =
            PermanentDeleteBackend::clean_local(ctrl.engines.antigravity().as_ref(), &record).await;
        assert!(
            !clean_ok,
            "harness.db 写锁占用时 AGY clean_local 必须返回失败"
        );
        let mem = ctrl
            .engines
            .antigravity()
            .test_read_memory_summary(&pre_id)
            .unwrap();
        assert!(!mem.1, "删除失败后内存 deleted 标志必须保持 false");
        assert!(
            mem.2.is_none(),
            "冷会话删除失败后内存 turns 必须保持未加载冷态，不得被污染为 Some([])"
        );
        assert!(
            !ctrl.engines.session_store().is_expected_deleted(&pre_id),
            "删除失败后不得提前污染 SessionStoreBridge 的 deleted 标记"
        );
        assert_eq!(
            ctrl.engines
                .session_store()
                .load_session_turns_hydrated_blocking(&pre_id)
                .unwrap()
                .map(|v| turn_user_texts(&v)),
            Some(vec!["AGY 冷会话原始正文".to_owned()])
        );
        drop(lock);
        drop(ctrl);

        let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
        let auth = make_desktop_auth(&restarted).await;
        assert_eq!(
            list_sidebar_ids(&restarted, "antigravity").await,
            vec![pre_id.clone(), sib_id.clone()]
        );
        assert_eq!(
            read_history_texts(&restarted, &auth, &pre_id)
                .await
                .unwrap(),
            vec!["AGY 冷会话原始正文".to_owned()]
        );
        assert_eq!(
            read_history_texts(&restarted, &auth, &sib_id)
                .await
                .unwrap(),
            vec!["兄弟 AGY 正文".to_owned()]
        );

        assert!(
            PermanentDeleteBackend::clean_local(restarted.engines.antigravity().as_ref(), &record)
                .await
        );
        assert_eq!(
            restarted
                .engines
                .session_store()
                .load_session_turns_hydrated_blocking(&pre_id)
                .unwrap(),
            None
        );
        assert_eq!(
            restarted
                .engines
                .session_store()
                .load_session_turns_hydrated_blocking(&sib_id)
                .unwrap()
                .map(|v| turn_user_texts(&v)),
            Some(vec!["兄弟 AGY 正文".to_owned()])
        );
    }
}

#[tokio::test]
async fn r21_compensation_failure_pauses_writes_and_logs_diagnostic_until_restart() {
    let log_dir = tempfile::tempdir().unwrap();
    let log_path = log_dir.path().join("r21-diag.jsonl");

    // 1. Claude 真实补偿失败：主写提交 session-store.db 后 harness.db 超时，且回滚写入 session-store.db 也遇真实写锁超时
    {
        let dir = tempfile::tempdir().unwrap();
        let pre_uuid = "55555555-5555-4555-8555-555555555505";
        let pre_id = format!("claude-{pre_uuid}");
        let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
        ctrl.diagnostic_logger().set_path(Some(log_path.clone()));
        ctrl.engines
            .claude()
            .test_create_conversation_and_save(
                &pre_id,
                pre_uuid,
                "补偿失败测试 Claude",
                turn_json("t0", "completed", "第一轮"),
            )
            .await
            .unwrap();

        let harness_lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        let post_commit_locker =
            PostCommitSessionStoreLocker::spawn_until_session_matches(dir.path(), &pre_id, 2);

        let err = ctrl
            .engines
            .claude()
            .test_push_turn_and_save(
                &pre_id,
                turn_json("t1", "completed", "触发补偿失败的第二轮"),
            )
            .await
            .unwrap_err();
        assert!(!err.to_string().is_empty());
        assert!(
            post_commit_locker.did_lock(),
            "后台真实 SQLite 连接必须在主写提交后、回滚前拿到 session-store.db 排他锁"
        );
        assert!(
            ctrl.engines.claude().is_storage_failed(),
            "Claude 补偿回滚失败后必须进入 storage_failed 暂停新写入"
        );

        drop(post_commit_locker);
        drop(harness_lock);

        // 即使磁盘锁已释放，在重启前后续新写入仍必须被 storage_failed 拦截
        let paused_err = ctrl
            .engines
            .claude()
            .test_push_turn_and_save(&pre_id, turn_json("t2", "completed", "熔断期间不应写入"))
            .await
            .unwrap_err();
        assert!(
            paused_err.to_string().contains("已暂停新操作"),
            "熔断期间后续写入应返回明确暂停提示，实际：{paused_err:#}"
        );

        let events = read_diagnostic_events(&log_path);
        assert!(
            events.iter().any(|ev| {
                ev["event"] == "claude.storage_failed"
                    && ev["detail"]["stage"] == "rollback_failed"
                    && ev["detail"]["dispatchPaused"] == true
            }),
            "诊断日志必须记录 claude.storage_failed (stage=rollback_failed)，实际日志：{events:?}"
        );

        drop(ctrl);
        // 重启后新实例恢复可写且对账正常
        let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
        assert!(!restarted.engines.claude().is_storage_failed());
        restarted
            .engines
            .claude()
            .test_change_conversation_title(&pre_id, "重启后可正常写入")
            .await
            .unwrap();
    }

    // 2. Antigravity 真实补偿失败：记录 rollbackAttempted=true, rollbackOk=false, dispatchPaused=true 并暂停写入直到重启
    {
        let dir = tempfile::tempdir().unwrap();
        let pre_uuid = "66666666-6666-4666-8666-666666666606";
        let pre_id = format!("antigravity-{pre_uuid}");
        let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
        ctrl.diagnostic_logger().set_path(Some(log_path.clone()));
        ctrl.engines
            .antigravity()
            .test_create_conversation_and_save(
                &pre_id,
                pre_uuid,
                "补偿失败测试 AGY",
                turn_json("t0", "completed", "AGY 第一轮"),
            )
            .await
            .unwrap();

        let harness_lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        let post_commit_locker =
            PostCommitSessionStoreLocker::spawn_until_session_matches(dir.path(), &pre_id, 2);

        let err = ctrl
            .engines
            .antigravity()
            .test_push_turn_and_save(
                &pre_id,
                turn_json("t1", "completed", "AGY 触发补偿失败的第二轮"),
            )
            .await
            .unwrap_err();
        assert!(!err.to_string().is_empty());
        assert!(
            post_commit_locker.did_lock(),
            "后台真实 SQLite 连接必须在 AGY 主写提交后、回滚前拿到 session-store.db 排他锁"
        );
        assert!(
            ctrl.engines.antigravity().is_storage_failed(),
            "AGY 补偿回滚失败后必须处于 storage_failed 状态"
        );

        drop(post_commit_locker);
        drop(harness_lock);

        let paused_err = ctrl
            .engines
            .antigravity()
            .test_push_turn_and_save(&pre_id, turn_json("t2", "completed", "熔断期间不应写入"))
            .await
            .unwrap_err();
        assert!(
            paused_err.to_string().contains("已暂停新的派发"),
            "AGY 熔断期间后续写入应返回明确暂停提示，实际：{paused_err:#}"
        );

        let events = read_diagnostic_events(&log_path);
        assert!(
            events.iter().any(|ev| {
                ev["event"] == "antigravity.storage_failed"
                    && ev["detail"]["rollbackAttempted"] == true
                    && ev["detail"]["rollbackOk"] == false
                    && ev["detail"]["rollbackError"].is_string()
                    && ev["detail"]["dispatchPaused"] == true
            }),
            "诊断日志必须记录 antigravity.storage_failed 且明确回滚失败，实际日志：{events:?}"
        );

        drop(ctrl);
        let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
        assert!(!restarted.engines.antigravity().is_storage_failed());
        restarted
            .engines
            .antigravity()
            .test_push_turn_and_save(&pre_id, turn_json("t3", "completed", "重启后可正常写入"))
            .await
            .unwrap();
    }
}
