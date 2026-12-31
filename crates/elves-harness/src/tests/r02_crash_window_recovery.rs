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

use super::r02_sqlite_history_read::make_desktop_auth;
use crate::session_deletion::{Backend as PermanentDeleteBackend, Record as DeletionRecord};
use crate::{HarnessAuthorization, HarnessController};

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

#[derive(Clone, Copy, PartialEq, Eq)]
enum R21Backend {
    Claude,
    Antigravity,
}

impl R21Backend {
    fn label(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Antigravity => "antigravity",
        }
    }

    fn instance_id(self) -> &'static str {
        match self {
            Self::Claude => "claude:local",
            Self::Antigravity => "antigravity:local",
        }
    }

    async fn create_and_save(
        self,
        ctrl: &Arc<HarnessController>,
        id: &str,
        native_id: &str,
        title: &str,
        initial_turn: Value,
    ) -> anyhow::Result<()> {
        match self {
            Self::Claude => {
                ctrl.engines
                    .claude()
                    .test_create_conversation_and_save(id, native_id, title, initial_turn)
                    .await
            }
            Self::Antigravity => {
                ctrl.engines
                    .antigravity()
                    .test_create_conversation_and_save(id, native_id, title, initial_turn)
                    .await
            }
        }
    }

    async fn push_turn_and_save(
        self,
        ctrl: &Arc<HarnessController>,
        id: &str,
        turn: Value,
    ) -> anyhow::Result<()> {
        match self {
            Self::Claude => {
                ctrl.engines
                    .claude()
                    .test_push_turn_and_save(id, turn)
                    .await
            }
            Self::Antigravity => {
                ctrl.engines
                    .antigravity()
                    .test_push_turn_and_save(id, turn)
                    .await
            }
        }
    }

    async fn mutate_turn_and_save(
        self,
        ctrl: &Arc<HarnessController>,
        id: &str,
        turn_index: usize,
        mutate: impl FnOnce(&mut Value),
    ) -> anyhow::Result<()> {
        match self {
            Self::Claude => {
                ctrl.engines
                    .claude()
                    .test_mutate_turn_and_save(id, turn_index, mutate)
                    .await
            }
            Self::Antigravity => {
                ctrl.engines
                    .antigravity()
                    .test_mutate_turn_and_save(id, turn_index, mutate)
                    .await
            }
        }
    }

    fn read_memory_summary(
        self,
        ctrl: &Arc<HarnessController>,
        id: &str,
    ) -> Option<(String, bool, Option<Vec<Value>>)> {
        match self {
            Self::Claude => ctrl.engines.claude().test_read_memory_summary(id),
            Self::Antigravity => ctrl.engines.antigravity().test_read_memory_summary(id),
        }
    }

    fn is_turns_loaded(self, ctrl: &Arc<HarnessController>, id: &str) -> Option<bool> {
        match self {
            Self::Claude => ctrl.engines.claude().test_is_turns_loaded(id),
            Self::Antigravity => ctrl.engines.antigravity().test_is_turns_loaded(id),
        }
    }

    fn is_storage_failed(self, ctrl: &Arc<HarnessController>) -> bool {
        match self {
            Self::Claude => ctrl.engines.claude().is_storage_failed(),
            Self::Antigravity => ctrl.engines.antigravity().is_storage_failed(),
        }
    }

    async fn clean_local(self, ctrl: &Arc<HarnessController>, record: &DeletionRecord) -> bool {
        match self {
            Self::Claude => {
                PermanentDeleteBackend::clean_local(ctrl.engines.claude().as_ref(), record).await
            }
            Self::Antigravity => {
                PermanentDeleteBackend::clean_local(ctrl.engines.antigravity().as_ref(), record)
                    .await
            }
        }
    }
}

async fn r21_desktop_auth(controller: &Arc<HarnessController>) -> HarnessAuthorization {
    make_desktop_auth(
        controller,
        "r21-two-db-device",
        "R21 两库写入失败测试设备",
        "r21-two-db-token",
    )
    .await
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

fn load_sqlite_turn_texts(ctrl: &Arc<HarnessController>, id: &str) -> Option<Vec<String>> {
    ctrl.engines
        .session_store()
        .load_session_turns_hydrated_blocking(id)
        .unwrap()
        .map(|v| turn_user_texts(&v))
}

async fn restart_controller_with_auth(
    dir: &Path,
) -> (Arc<HarnessController>, HarnessAuthorization) {
    let restarted = HarnessController::new(dir.to_path_buf()).unwrap();
    let auth = r21_desktop_auth(&restarted).await;
    (restarted, auth)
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

struct RollbackIds {
    pre_uuid: &'static str,
    new_uuid: &'static str,
    sib_uuid: &'static str,
    pre_text: &'static str,
    new_text: &'static str,
    append_first: &'static str,
    append_fail: &'static str,
    edit_before: &'static str,
    edit_fail: &'static str,
    cold_text: &'static str,
    sib_text: &'static str,
}

async fn seed_pre_conversation(
    backend: R21Backend,
    pre_id: &str,
    pre_uuid: &str,
    text: &str,
) -> (tempfile::TempDir, Arc<HarnessController>) {
    let dir = tempfile::tempdir().unwrap();
    let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
    backend
        .create_and_save(
            &ctrl,
            pre_id,
            pre_uuid,
            "已有会话",
            turn_json("t0", "completed", text),
        )
        .await
        .unwrap();
    (dir, ctrl)
}

async fn assert_in_place_rollback(
    backend: R21Backend,
    dir: &std::path::Path,
    ctrl: Arc<HarnessController>,
    lock: SqliteExclusiveLock,
    pre_id: &str,
    expected: &str,
    mem_msg: &str,
    sqlite_msg: &str,
) {
    if backend == R21Backend::Antigravity {
        assert!(backend.is_storage_failed(&ctrl));
    }
    let mem = backend.read_memory_summary(&ctrl, pre_id).unwrap();
    assert_eq!(
        mem.2.as_deref().map(turn_user_texts),
        Some(vec![expected.to_owned()]),
        "{mem_msg}"
    );
    assert_eq!(
        load_sqlite_turn_texts(&ctrl, pre_id),
        Some(vec![expected.to_owned()]),
        "{sqlite_msg}"
    );
    drop(lock);
    drop(ctrl);

    let (restarted, auth) = restart_controller_with_auth(dir).await;
    assert_eq!(
        read_history_texts(&restarted, &auth, pre_id).await.unwrap(),
        vec![expected.to_owned()]
    );
}

async fn verify_two_db_write_failure_suite(backend: R21Backend, ids: &RollbackIds) {
    let label = backend.label();
    let pre_id = format!("{label}-{}", ids.pre_uuid);
    let new_id = format!("{label}-{}", ids.new_uuid);
    let sib_id = format!("{label}-{}", ids.sib_uuid);

    // 1. 新建会话写 `harness.db` 失败：仅删除本次新建会话，既有会话与轮次丝毫不受影响，重启完全一致
    {
        let (dir, ctrl) = seed_pre_conversation(backend, &pre_id, ids.pre_uuid, ids.pre_text).await;
        let lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        assert!(
            backend
                .create_and_save(
                    &ctrl,
                    &new_id,
                    ids.new_uuid,
                    "失败新建",
                    turn_json("tn0", "completed", ids.new_text),
                )
                .await
                .is_err()
        );
        match backend {
            R21Backend::Claude => assert!(
                !backend.is_storage_failed(&ctrl),
                "补偿回滚成功时 Claude 不应进入 storage_failed 熔断态"
            ),
            R21Backend::Antigravity => {
                assert!(backend.is_storage_failed(&ctrl));
                assert_eq!(
                    load_sqlite_turn_texts(&ctrl, &new_id),
                    None,
                    "AGY 新建失败后 session-store.db 必须立即回滚删除新建会话"
                );
            }
        }
        assert!(
            backend.read_memory_summary(&ctrl, &new_id).is_none(),
            "{label} 新建失败后内存中不得残留新建会话"
        );
        assert!(
            backend.read_memory_summary(&ctrl, &pre_id).is_some(),
            "{label} 既有会话在内存中必须完好"
        );
        drop(lock);
        drop(ctrl);

        let (restarted, auth) = restart_controller_with_auth(dir.path()).await;
        assert_eq!(
            list_sidebar_ids(&restarted, label).await,
            vec![pre_id.clone()],
            "重启后失败新建的 {label} 会话不得复活"
        );
        assert_eq!(
            load_sqlite_turn_texts(&restarted, &new_id),
            None,
            "失败新建会话必须从 session-store.db 彻底回滚删除"
        );
        assert_eq!(
            read_history_texts(&restarted, &auth, &pre_id)
                .await
                .unwrap(),
            vec![ids.pre_text.to_owned()],
            "既有会话正文必须完好无损"
        );
    }

    // 2. 追加轮次写 `harness.db` 失败：内存与 session-store.db 均回滚至追加前轮次，重启一致
    {
        let (dir, ctrl) =
            seed_pre_conversation(backend, &pre_id, ids.pre_uuid, ids.append_first).await;
        let lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        assert!(
            backend
                .push_turn_and_save(
                    &ctrl,
                    &pre_id,
                    turn_json("t1", "completed", ids.append_fail)
                )
                .await
                .is_err()
        );
        assert_in_place_rollback(
            backend,
            dir.path(),
            ctrl,
            lock,
            &pre_id,
            ids.append_first,
            &format!("{label} 追加失败后内存必须回滚至第一轮"),
            &format!("{label} 追加失败后 session-store.db 必须同步回滚至第一轮"),
        )
        .await;
    }

    // 3. 编辑轮次写 `harness.db` 失败：内存与 session-store.db 均回滚至编辑前原文，重启一致
    {
        let (dir, ctrl) =
            seed_pre_conversation(backend, &pre_id, ids.pre_uuid, ids.edit_before).await;
        let lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        let edit_fail = ids.edit_fail;
        assert!(
            backend
                .mutate_turn_and_save(&ctrl, &pre_id, 0, |turn| {
                    turn["items"][0]["content"][0]["text"] = json!(edit_fail);
                })
                .await
                .is_err()
        );
        assert_in_place_rollback(
            backend,
            dir.path(),
            ctrl,
            lock,
            &pre_id,
            ids.edit_before,
            &format!("{label} 编辑失败后内存必须回滚至编辑前原文"),
            &format!("{label} 编辑失败后 session-store.db 必须同步回滚至编辑前原文"),
        )
        .await;
    }

    // 4. 删除（正文未加载冷态永久删除 `clean_local`）写 `harness.db` 失败：
    //    不得提前删除 SQLite 正文、不得破坏缓存槽、不得污染 `is_expected_deleted`；解锁后再删须正常成功且不波及兄弟会话
    {
        let dir = tempfile::tempdir().unwrap();
        {
            let seed = HarnessController::new(dir.path().to_path_buf()).unwrap();
            backend
                .create_and_save(
                    &seed,
                    &pre_id,
                    ids.pre_uuid,
                    "待删冷会话",
                    turn_json("t0", "completed", ids.cold_text),
                )
                .await
                .unwrap();
            backend
                .create_and_save(
                    &seed,
                    &sib_id,
                    ids.sib_uuid,
                    "兄弟保留会话",
                    turn_json("ts0", "completed", ids.sib_text),
                )
                .await
                .unwrap();
        }
        let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
        assert_eq!(
            backend.is_turns_loaded(&ctrl, &pre_id),
            Some(false),
            "重启后 {label} 待删会话正文应为未加载冷态"
        );
        let record = make_deletion_record(&pre_id, backend.instance_id(), ids.pre_uuid);

        let lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
        let clean_ok = backend.clean_local(&ctrl, &record).await;
        assert!(
            !clean_ok,
            "harness.db 写锁占用时 {label} clean_local 必须返回失败"
        );
        let mem = backend.read_memory_summary(&ctrl, &pre_id).unwrap();
        assert!(!mem.1, "删除失败后内存 deleted 标志必须保持 false");
        if backend == R21Backend::Antigravity {
            assert!(
                mem.2.is_none(),
                "冷会话删除失败后内存 turns 必须保持未加载冷态，不得被污染为 Some([])"
            );
        }
        assert!(
            !ctrl.engines.session_store().is_expected_deleted(&pre_id),
            "删除失败后不得提前污染 SessionStoreBridge 的 deleted 标记"
        );
        assert_eq!(
            load_sqlite_turn_texts(&ctrl, &pre_id),
            Some(vec![ids.cold_text.to_owned()]),
            "冷会话永久删除写失败时 session-store.db 原有轮次必须 100% 完好"
        );
        drop(lock);
        drop(ctrl);

        let (restarted, auth) = restart_controller_with_auth(dir.path()).await;
        assert_eq!(
            list_sidebar_ids(&restarted, label).await,
            vec![pre_id.clone(), sib_id.clone()]
        );
        assert_eq!(
            read_history_texts(&restarted, &auth, &pre_id)
                .await
                .unwrap(),
            vec![ids.cold_text.to_owned()],
            "重启后冷会话历史正文不得丢失"
        );
        assert_eq!(
            read_history_texts(&restarted, &auth, &sib_id)
                .await
                .unwrap(),
            vec![ids.sib_text.to_owned()]
        );

        // 解锁状态下重新执行永久删除：目标会话彻底删除，兄弟会话丝毫不受影响
        assert!(backend.clean_local(&restarted, &record).await);
        assert_eq!(load_sqlite_turn_texts(&restarted, &pre_id), None);
        assert_eq!(
            load_sqlite_turn_texts(&restarted, &sib_id),
            Some(vec![ids.sib_text.to_owned()])
        );
    }
}

#[tokio::test]
async fn r21_claude_two_db_write_failure_rolls_back_and_preserves_preexisting_data() {
    verify_two_db_write_failure_suite(
        R21Backend::Claude,
        &RollbackIds {
            pre_uuid: "11111111-1111-4111-8111-111111111101",
            new_uuid: "22222222-2222-4222-8222-222222222202",
            sib_uuid: "11111111-1111-4111-8111-111111111109",
            pre_text: "已有内容",
            new_text: "新建内容",
            append_first: "第一轮",
            append_fail: "失败追加第二轮",
            edit_before: "编辑前原文",
            edit_fail: "失败的编辑内容",
            cold_text: "冷会话原始正文",
            sib_text: "兄弟会话正文",
        },
    )
    .await;
}

#[tokio::test]
async fn r21_antigravity_two_db_write_failure_rolls_back_and_preserves_preexisting_data() {
    verify_two_db_write_failure_suite(
        R21Backend::Antigravity,
        &RollbackIds {
            pre_uuid: "33333333-3333-4333-8333-333333333303",
            new_uuid: "44444444-4444-4444-8444-444444444404",
            sib_uuid: "33333333-3333-4333-8333-333333333309",
            pre_text: "已有 AGY 内容",
            new_text: "新建 AGY 内容",
            append_first: "AGY 第一轮",
            append_fail: "AGY 失败追加第二轮",
            edit_before: "AGY 编辑前原文",
            edit_fail: "AGY 失败的编辑内容",
            cold_text: "AGY 冷会话原始正文",
            sib_text: "兄弟 AGY 正文",
        },
    )
    .await;
}

async fn verify_compensation_failure(backend: R21Backend, pre_uuid: &str, log_path: &Path) {
    let label = backend.label();
    let dir = tempfile::tempdir().unwrap();
    let pre_id = format!("{label}-{pre_uuid}");
    let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
    ctrl.diagnostic_logger()
        .set_path(Some(log_path.to_path_buf()));
    backend
        .create_and_save(
            &ctrl,
            &pre_id,
            pre_uuid,
            &format!("补偿失败测试 {label}"),
            turn_json("t0", "completed", "第一轮"),
        )
        .await
        .unwrap();

    let harness_lock = SqliteExclusiveLock::acquire_harness_db(dir.path());
    let post_commit_locker =
        PostCommitSessionStoreLocker::spawn_until_session_matches(dir.path(), &pre_id, 2);

    let err = backend
        .push_turn_and_save(
            &ctrl,
            &pre_id,
            turn_json("t1", "completed", "触发补偿失败的第二轮"),
        )
        .await
        .unwrap_err();
    assert!(!err.to_string().is_empty());
    assert!(
        post_commit_locker.did_lock(),
        "后台真实 SQLite 连接必须在 {label} 主写提交后、回滚前拿到 session-store.db 排他锁"
    );
    assert!(
        backend.is_storage_failed(&ctrl),
        "{label} 补偿回滚失败后必须进入 storage_failed 暂停新写入"
    );

    drop(post_commit_locker);
    drop(harness_lock);

    // 即使磁盘锁已释放，在重启前后续新写入仍必须被 storage_failed 拦截
    let paused_err = backend
        .push_turn_and_save(
            &ctrl,
            &pre_id,
            turn_json("t2", "completed", "熔断期间不应写入"),
        )
        .await
        .unwrap_err();
    let expected_pause_msg = match backend {
        R21Backend::Claude => "已暂停新操作",
        R21Backend::Antigravity => "已暂停新的派发",
    };
    assert!(
        paused_err.to_string().contains(expected_pause_msg),
        "{label} 熔断期间后续写入应返回明确暂停提示，实际：{paused_err:#}"
    );

    let events = read_diagnostic_events(log_path);
    match backend {
        R21Backend::Claude => assert!(
            events.iter().any(|ev| {
                ev["event"] == "claude.storage_failed"
                    && ev["detail"]["stage"] == "rollback_failed"
                    && ev["detail"]["dispatchPaused"] == true
            }),
            "诊断日志必须记录 claude.storage_failed (stage=rollback_failed)，实际日志：{events:?}"
        ),
        R21Backend::Antigravity => assert!(
            events.iter().any(|ev| {
                ev["event"] == "antigravity.storage_failed"
                    && ev["detail"]["rollbackAttempted"] == true
                    && ev["detail"]["rollbackOk"] == false
                    && ev["detail"]["rollbackError"].is_string()
                    && ev["detail"]["dispatchPaused"] == true
            }),
            "诊断日志必须记录 antigravity.storage_failed 且明确回滚失败，实际日志：{events:?}"
        ),
    }

    drop(ctrl);
    // 重启后新实例恢复可写且对账正常
    let restarted = HarnessController::new(dir.path().to_path_buf()).unwrap();
    assert!(!backend.is_storage_failed(&restarted));
    match backend {
        R21Backend::Claude => restarted
            .engines
            .claude()
            .test_change_conversation_title(&pre_id, "重启后可正常写入")
            .await
            .unwrap(),
        R21Backend::Antigravity => restarted
            .engines
            .antigravity()
            .test_push_turn_and_save(&pre_id, turn_json("t3", "completed", "重启后可正常写入"))
            .await
            .unwrap(),
    }
}

#[tokio::test]
async fn r21_compensation_failure_pauses_writes_and_logs_diagnostic_until_restart() {
    let log_dir = tempfile::tempdir().unwrap();
    let log_path = log_dir.path().join("r21-diag.jsonl");

    // 1. Claude 真实补偿失败：主写提交 session-store.db 后 harness.db 超时，且回滚写入 session-store.db 也遇真实写锁超时
    verify_compensation_failure(
        R21Backend::Claude,
        "55555555-5555-4555-8555-555555555505",
        &log_path,
    )
    .await;

    // 2. Antigravity 真实补偿失败：记录 rollbackAttempted=true, rollbackOk=false, dispatchPaused=true 并暂停写入直到重启
    verify_compensation_failure(
        R21Backend::Antigravity,
        "66666666-6666-4666-8666-666666666606",
        &log_path,
    )
    .await;
}

#[tokio::test]
async fn opt055_pb3_startup_light_index_zero_turn_reads_and_crash_window_fidelity() {
    // 1. 50 个已同步 completed 会话（25 Claude + 25 AGY，含大载荷）重启对账读取 `session_turns` 次数严格为 0，
    //    且在物理删除 `session_turns` 表的副本库上启动对账仍 100% 正常（防 list_backend_session_recovery_index 偷偷 JOIN 大表假绿）。
    let synced_dir = tempfile::tempdir().unwrap();
    let big_body = "SYNCED-BIG-PAYLOAD-".repeat(256);
    {
        let ctrl = HarnessController::new(synced_dir.path().to_path_buf()).unwrap();
        for idx in 0..25usize {
            let cl_uuid = format!("77777777-1111-4222-8333-4444444444{idx:02}");
            let cl_id = format!("claude-{cl_uuid}");
            ctrl.engines
                .claude()
                .test_create_conversation_and_save(
                    &cl_id,
                    &cl_uuid,
                    &format!("已同步 Claude {idx}"),
                    turn_json(&format!("cl-s-{idx}"), "completed", &big_body),
                )
                .await
                .unwrap();

            let agy_uuid = format!("88888888-1111-4222-8333-4444444444{idx:02}");
            let agy_id = format!("antigravity-{agy_uuid}");
            ctrl.engines
                .antigravity()
                .test_create_conversation_and_save(
                    &agy_id,
                    &agy_uuid,
                    &format!("已同步 AGY {idx}"),
                    turn_json(&format!("agy-s-{idx}"), "completed", &big_body),
                )
                .await
                .unwrap();
        }
    }

    let restarted_synced = HarnessController::new(synced_dir.path().to_path_buf()).unwrap();
    assert_eq!(
        restarted_synced
            .engines
            .session_store()
            .recovery_last_turn_loads(),
        0,
        "50 个常规已同步 completed 会话重启对账读取 session_turns 次数必须严格为 0"
    );
    assert_eq!(
        list_sidebar_ids(&restarted_synced, "claude").await.len(),
        25
    );
    assert_eq!(
        list_sidebar_ids(&restarted_synced, "antigravity")
            .await
            .len(),
        25
    );
    drop(restarted_synced);

    // 物理铁证：拷贝目录后移除 `session_turns` 的 `turn_seq`/`payload_json` 列（仅保留 `init_schema` 所需最小列），
    // 并清空 1 个已同步会话在 `harness.db` 中的 title，验证 `HarnessController::new` 启动轻索引对账既零错误
    // 又真实执行了 `session_meta` 轻元数据提升（一旦 `list_backend_session_recovery_index` 重新 JOIN `session_turns` 立即报错拦截）。
    let dropped_dir = tempfile::tempdir().unwrap();
    for entry in std::fs::read_dir(synced_dir.path()).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() {
            std::fs::copy(entry.path(), dropped_dir.path().join(entry.file_name())).unwrap();
        }
    }
    let probe_cl_id = "claude-77777777-1111-4222-8333-444444444400";
    {
        let db = crate::storage::Database::open(dropped_dir.path()).unwrap();
        let mut cl_state: Value = db.load(crate::storage::Domain::Claude).unwrap();
        cl_state["conversations"][probe_cl_id]["title"] = json!("");
        db.write(crate::storage::Domain::Claude, &cl_state).unwrap();
    }
    {
        let conn = rusqlite::Connection::open(
            dropped_dir
                .path()
                .join(crate::session_store_bridge::SESSION_STORE_DB_FILE),
        )
        .unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = OFF;
             DROP TABLE session_turns;
             CREATE TABLE session_turns (
                 session_id TEXT NOT NULL,
                 turn_id TEXT NOT NULL,
                 internal_meta_json TEXT NOT NULL DEFAULT '{}'
             );",
        )
        .unwrap();
    }
    let restarted_dropped = HarnessController::new(dropped_dir.path().to_path_buf()).unwrap();
    assert_eq!(
        restarted_dropped
            .engines
            .session_store()
            .recovery_last_turn_loads(),
        0
    );
    assert_eq!(
        restarted_dropped
            .engines
            .session_store()
            .list_backend_recovery_index_blocking("claude")
            .expect("轻索引对账绝不得访问 session_turns.turn_seq/payload_json")
            .len(),
        25
    );
    assert_eq!(
        restarted_dropped
            .engines
            .session_store()
            .list_backend_recovery_index_blocking("antigravity")
            .expect("轻索引对账绝不得访问 session_turns.turn_seq/payload_json")
            .len(),
        25
    );
    let probe_summary = restarted_dropped
        .engines
        .claude()
        .test_read_memory_summary(probe_cl_id)
        .expect("探针会话应存在");
    assert_eq!(
        probe_summary.0, "已同步 Claude 0",
        "轻索引对账必须真实执行并用 session_meta 补齐缺失 title（防止错误被静默吞掉假绿）"
    );
    assert_eq!(
        list_sidebar_ids(&restarted_dropped, "claude").await.len(),
        25
    );
    assert_eq!(
        list_sidebar_ids(&restarted_dropped, "antigravity")
            .await
            .len(),
        25
    );
    drop(restarted_dropped);

    // 2. 两库崩溃窗口 4 场景全保真恢复：新建未入 harness.db、inProgress 末轮、含残留被动项末轮、删除屏障拦截。
    let crash_dir = tempfile::tempdir().unwrap();
    let cl_inprog_uuid = "99999999-1111-4222-8333-444444444401";
    let cl_inprog_id = format!("claude-{cl_inprog_uuid}");
    let agy_passive_uuid = "99999999-1111-4222-8333-444444444402";
    let agy_passive_id = format!("antigravity-{agy_passive_uuid}");
    let cl_orphan_uuid = "99999999-1111-4222-8333-444444444403";
    let cl_orphan_id = format!("claude-{cl_orphan_uuid}");
    let agy_orphan_uuid = "99999999-1111-4222-8333-444444444404";
    let agy_orphan_id = format!("antigravity-{agy_orphan_uuid}");
    let agy_barrier_uuid = "99999999-1111-4222-8333-444444444405";
    let agy_barrier_id = format!("antigravity-{agy_barrier_uuid}");

    {
        let ctrl = HarnessController::new(crash_dir.path().to_path_buf()).unwrap();
        ctrl.engines
            .claude()
            .test_create_conversation_and_save(
                &cl_inprog_id,
                cl_inprog_uuid,
                "Claude 崩溃前已完成",
                turn_json("cl-p0", "completed", "已落盘轮"),
            )
            .await
            .unwrap();
        ctrl.engines
            .antigravity()
            .test_create_conversation_and_save(
                &agy_passive_id,
                agy_passive_uuid,
                "AGY 残留被动项会话",
                turn_json("agy-p0", "completed", "已落盘轮"),
            )
            .await
            .unwrap();
        // 注册删除屏障后，向 session-store.db 塞入僵尸行验证绝不复活且不读 session_turns。
        let barrier_store =
            crate::session_deletion::Store::new(crash_dir.path(), "antigravity").unwrap();
        barrier_store
            .save(make_deletion_record(
                &agy_barrier_id,
                "antigravity:local",
                agy_barrier_uuid,
            ))
            .unwrap();
    }

    // 模拟崩溃窗口：仅向 `session-store.db` 写入已提交轮次而 `harness.db` 停留在旧态。
    {
        let store = elves_session_store::SessionStore::open(
            crash_dir
                .path()
                .join(crate::session_store_bridge::SESSION_STORE_DB_FILE),
        )
        .unwrap();
        // (a) Claude 新建未入 harness.db
        let mut meta_cl_orphan = elves_session_store::SessionMeta::new(
            &cl_orphan_id,
            "claude",
            "claude:local",
            cl_orphan_uuid,
            "孤儿 Claude 新会话",
            1_700_000_100_000,
            1_700_000_200_000,
        );
        meta_cl_orphan.turn_count = 1;
        store.upsert_session_meta(&meta_cl_orphan).unwrap();
        store
            .upsert_turn(
                &cl_orphan_id,
                0,
                &turn_json("cl-orphan-t0", "completed", "孤儿 Claude 正文"),
                1_700_000_200_000,
            )
            .unwrap();

        // (b) AGY 新建未入 harness.db
        let mut meta_agy_orphan = elves_session_store::SessionMeta::new(
            &agy_orphan_id,
            "antigravity",
            "antigravity:local",
            agy_orphan_uuid,
            "孤儿 AGY 新会话",
            1_700_000_100_000,
            1_700_000_200_000,
        );
        meta_agy_orphan.turn_count = 1;
        store.upsert_session_meta(&meta_agy_orphan).unwrap();
        store
            .upsert_turn(
                &agy_orphan_id,
                0,
                &turn_json("agy-orphan-t0", "completed", "孤儿 AGY 正文"),
                1_700_000_200_000,
            )
            .unwrap();

        // (c) Claude 末轮 inProgress 崩溃
        let mut meta_cl_inprog = store.get_session_meta(&cl_inprog_id).unwrap().unwrap();
        meta_cl_inprog.updated_at_ms += 50_000;
        store.upsert_session_meta(&meta_cl_inprog).unwrap();
        store
            .upsert_turn(
                &cl_inprog_id,
                1,
                &turn_json("cl-p1-running", "inProgress", "崩溃前进行中轮次"),
                meta_cl_inprog.updated_at_ms,
            )
            .unwrap();

        // (d) AGY 末轮 status=completed 但含残留被动 inProgress 非子代理条目（updated_at 较新）
        let mut meta_agy_passive = store.get_session_meta(&agy_passive_id).unwrap().unwrap();
        meta_agy_passive.updated_at_ms += 50_000;
        store.upsert_session_meta(&meta_agy_passive).unwrap();
        let lingering_turn = json!({
            "id": "agy-p1-lingering",
            "status": "completed",
            "turnStartedAtMs": meta_agy_passive.updated_at_ms,
            "items": [
                {
                    "id": "agy-lu-1",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "残留被动项输入" }]
                },
                {
                    "id": "agy-lcmd-1",
                    "type": "commandExecution",
                    "status": "inProgress",
                    "command": "cargo check"
                }
            ]
        });
        store
            .upsert_turn(
                &agy_passive_id,
                1,
                &lingering_turn,
                meta_agy_passive.updated_at_ms,
            )
            .unwrap();

        // (e) 删除屏障拦截会话（虽在 session-store.db 存在，绝不复活）
        let mut meta_barrier = elves_session_store::SessionMeta::new(
            &agy_barrier_id,
            "antigravity",
            "antigravity:local",
            agy_barrier_uuid,
            "已删屏障会话",
            1_700_000_100_000,
            1_700_000_300_000,
        );
        meta_barrier.turn_count = 1;
        store.upsert_session_meta(&meta_barrier).unwrap();
        store
            .upsert_turn(
                &agy_barrier_id,
                0,
                &turn_json("agy-bar-t0", "completed", "不应复活"),
                1_700_000_300_000,
            )
            .unwrap();
    }

    let (restarted_crash, auth) = restart_controller_with_auth(crash_dir.path()).await;
    // 仅对 4 个需恢复会话单点读取，删除屏障会话跳过零读取。
    assert_eq!(
        restarted_crash
            .engines
            .session_store()
            .recovery_last_turn_loads(),
        4,
        "4 个崩溃窗口会话应单点读取恢复，被删除屏障拦截的会话不得读取 session_turns"
    );

    let cl_sidebar = list_sidebar_ids(&restarted_crash, "claude").await;
    assert!(
        cl_sidebar.contains(&cl_orphan_id),
        "孤儿 Claude 会话必须恢复"
    );
    assert!(cl_sidebar.contains(&cl_inprog_id));

    let agy_sidebar = list_sidebar_ids(&restarted_crash, "antigravity").await;
    assert!(
        agy_sidebar.contains(&agy_orphan_id),
        "孤儿 AGY 会话必须恢复"
    );
    assert!(agy_sidebar.contains(&agy_passive_id));
    assert!(
        !agy_sidebar.contains(&agy_barrier_id),
        "删除屏障拦截的会话绝不得复活"
    );

    // 验证 Claude inProgress 崩溃轮次已被标记并恢复可读
    let cl_inprog_hist = restarted_crash
        .call_backend(
            "history",
            json!({ "threadId": &cl_inprog_id, "limit": 10 }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(cl_inprog_hist["turnIds"], json!(["cl-p0", "cl-p1-running"]));

    // 验证 AGY 含残留被动项末轮经 analyze_snap 触发恢复并已收尾（不再残留 inProgress 条目）
    let agy_passive_hist = restarted_crash
        .call_backend(
            "history",
            json!({ "threadId": &agy_passive_id, "limit": 10 }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(
        agy_passive_hist["turnIds"],
        json!(["agy-p0", "agy-p1-lingering"])
    );
    let recovered_cmd_status = agy_passive_hist["data"][0]["items"][1]["status"].as_str();
    assert_ne!(
        recovered_cmd_status,
        Some("inProgress"),
        "含残留被动 inProgress 项的 AGY 末轮必须在启动恢复中被归一化收尾"
    );

    // 3. OPT-055 F-2（Reviewer A/C 反例闭环）：
    //    (f) AGY 被动唤醒期间含残留 `inProgress` 工具项经正常双库 `persist_locked` 同步落盘（updated_at 完全一致），
    //        重启后必须由持久化 `has_lingering_passive_items` 触发单点恢复并归一化收尾；
    //    (g) AGY 同 1ms 单库崩溃窗口（`session-store.db` updated_at_ms 不变、仅 content_generation +1 写入残留被动项），
    //        重启后必须由 `session_store_content_generation` 代次差触发单点恢复并归一化收尾。
    let passive_dual_dir = tempfile::tempdir().unwrap();
    let dual_id = "antigravity-99999999-1111-4222-8333-444444444406";
    let dual_uuid = "99999999-1111-4222-8333-444444444406";
    let same_ms_id = "antigravity-99999999-1111-4222-8333-444444444407";
    let same_ms_uuid = "99999999-1111-4222-8333-444444444407";
    let lingering_passive_turn = |tid: &str| {
        json!({
            "id": tid,
            "status": "completed",
            "turnStartedAtMs": 1_700_000_010_000i64,
            "items": [
                {
                    "id": format!("{tid}-u"),
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "被动唤醒残留工具" }]
                },
                {
                    "id": format!("{tid}-cmd"),
                    "type": "commandExecution",
                    "status": "inProgress",
                    "command": "cargo check"
                }
            ]
        })
    };
    {
        let ctrl = HarnessController::new(passive_dual_dir.path().to_path_buf()).unwrap();
        // (f) 正常双库同步落盘含残留被动项的 completed 末轮（两库 updated_at 完全相等）。
        ctrl.engines
            .antigravity()
            .test_create_conversation_and_save(
                dual_id,
                dual_uuid,
                "双库同步残留被动项",
                lingering_passive_turn("dual-lingering-t0"),
            )
            .await
            .unwrap();
        // (g) 先双库落盘干净 completed 末轮，再在同 1ms（updated_at_ms 相同、仅 content_generation +1）
        //     仅提交 session-store.db 模拟两库间同毫秒崩溃。
        ctrl.engines
            .antigravity()
            .test_create_conversation_and_save(
                same_ms_id,
                same_ms_uuid,
                "同毫秒崩溃残留被动项",
                turn_json("same-ms-t0", "completed", "干净轮"),
            )
            .await
            .unwrap();
        let meta = ctrl
            .engines
            .session_store()
            .get_session_meta(same_ms_id.to_owned())
            .await
            .unwrap()
            .unwrap();
        let next_gen = ctrl.engines.session_store().next_mirror_generation_for(
            same_ms_id,
            crate::session_store_bridge::MirrorGenerationKind::Content,
        );
        let mut dirty = crate::session_store_bridge::TurnDirtyLog::default();
        dirty.mark_full();
        let committed = ctrl
            .engines
            .session_store()
            .commit_incremental_sync(crate::session_store_bridge::IncrementalMirrorInput {
                content_generation: next_gen,
                meta: meta.with_content_generation(next_gen),
                turns: crate::turn_cache::wrap_turns(vec![lingering_passive_turn("same-ms-t0")]),
                dirty,
                prev_active_len: None,
                prev_updated_at_ms: None,
            })
            .await
            .unwrap();
        assert!(
            committed,
            "同 1ms 单库崩溃测试写入 session-store.db 必须实际提交"
        );
    }
    let (restarted_dual, auth_dual) = restart_controller_with_auth(passive_dual_dir.path()).await;
    assert_eq!(
        restarted_dual
            .engines
            .session_store()
            .recovery_last_turn_loads(),
        2,
        "OPT-055 F-2：双库同步残留被动项与同 1ms 代次超前会话均必须触发单点读取恢复"
    );
    for tid in [dual_id, same_ms_id] {
        let hist = restarted_dual
            .call_backend(
                "history",
                json!({ "threadId": tid, "limit": 10 }),
                &auth_dual,
            )
            .await
            .unwrap();
        assert_ne!(
            hist["data"][0]["items"][1]["status"].as_str(),
            Some("inProgress"),
            "OPT-055 F-2：{tid} 重启后残留被动 inProgress 工具项必须已被归一化收尾"
        );
    }

    // 4. OPT-055 R2-1（Reviewer C 二次反例闭环）：
    //    正文落盘 -> 纯元数据改标题（UpdateMeta）-> 重启 -> 同 1ms 单库崩溃写残留被动项到 session-store.db -> 再重启，
    //    验证 UpdateMeta 不污染 `recovery_watermarks.content_generation`，同 1ms 崩溃仍 100% 检出恢复，
    //    且第 3 次重启收敛后 `recovery_last_turn_loads() == 0` 不再反复单点读。
    let r21_dir = tempfile::tempdir().unwrap();
    let r21_id = "antigravity-99999999-1111-4222-8333-444444444408";
    let r21_uuid = "99999999-1111-4222-8333-444444444408";
    {
        let ctrl = HarnessController::new(r21_dir.path().to_path_buf()).unwrap();
        ctrl.engines
            .antigravity()
            .test_create_conversation_and_save(
                r21_id,
                r21_uuid,
                "初始标题",
                turn_json("r21-t0", "completed", "初始轮"),
            )
            .await
            .unwrap();
        ctrl.engines
            .antigravity()
            .test_persist_metadata_only(r21_id, Some("改标题后"), None, None)
            .await
            .unwrap();
    }
    {
        // 第 1 次重启后，在同 1ms 仅写 session-store.db（content_generation +1）模拟崩溃窗口。
        let ctrl2 = HarnessController::new(r21_dir.path().to_path_buf()).unwrap();
        assert_eq!(ctrl2.engines.session_store().recovery_last_turn_loads(), 0);
        let meta = ctrl2
            .engines
            .session_store()
            .get_session_meta(r21_id.to_owned())
            .await
            .unwrap()
            .unwrap();
        let next_gen = ctrl2.engines.session_store().next_mirror_generation_for(
            r21_id,
            crate::session_store_bridge::MirrorGenerationKind::Content,
        );
        let mut dirty = crate::session_store_bridge::TurnDirtyLog::default();
        dirty.mark_full();
        let ok = ctrl2
            .engines
            .session_store()
            .commit_incremental_sync(crate::session_store_bridge::IncrementalMirrorInput {
                content_generation: next_gen,
                meta: meta.with_content_generation(next_gen),
                turns: crate::turn_cache::wrap_turns(vec![lingering_passive_turn("r21-t0")]),
                dirty,
                prev_active_len: None,
                prev_updated_at_ms: None,
            })
            .await
            .unwrap();
        assert!(ok);
    }
    {
        // 第 2 次重启必须检出代次超前并归一化收尾残留被动项。
        let (ctrl3, auth3) = restart_controller_with_auth(r21_dir.path()).await;
        assert_eq!(
            ctrl3.engines.session_store().recovery_last_turn_loads(),
            1,
            "OPT-055 R2-1：改标题（UpdateMeta）绝不得超前污染 content_generation 导致同 1ms 崩溃漏检"
        );
        let hist3 = ctrl3
            .call_backend(
                "history",
                json!({ "threadId": r21_id, "limit": 10 }),
                &auth3,
            )
            .await
            .unwrap();
        assert_ne!(
            hist3["data"][0]["items"][1]["status"].as_str(),
            Some("inProgress")
        );
    }
    {
        // 第 3 次重启：水位已对齐，不再重复单点读。
        let ctrl4 = HarnessController::new(r21_dir.path().to_path_buf()).unwrap();
        assert_eq!(
            ctrl4.engines.session_store().recovery_last_turn_loads(),
            0,
            "OPT-055 R2-1：修复并落盘对齐水位后再次重启必须回到 0 次读取 session_turns"
        );
    }
}

#[tokio::test]
async fn opt060_h1_claude_startup_reconcile_skips_null_outcome_and_catches_real_drift() {
    // 1. 常规已同步 completed 共享 Claude 会话在 harness.db 中 last_turn_outcome 为 Value::Null
    //    （模拟实机 96.2% 存量正常成功会话），重启对账读取 session_turns 次数必须严格为 0。
    let dir = tempfile::tempdir().unwrap();
    let uuids = [
        "12121212-1111-4222-8333-444444444401",
        "12121212-1111-4222-8333-444444444402",
        "12121212-1111-4222-8333-444444444403",
        "12121212-1111-4222-8333-444444444404",
    ];
    let ids: Vec<String> = uuids.iter().map(|u| format!("claude-{u}")).collect();
    {
        let ctrl = HarnessController::new(dir.path().to_path_buf()).unwrap();
        for (idx, (id, uuid)) in ids.iter().zip(uuids.iter()).enumerate() {
            ctrl.engines
                .claude()
                .test_create_conversation_and_save(
                    id,
                    uuid,
                    &format!("Claude Null Outcome {idx}"),
                    turn_json(&format!("cl-null-t{idx}"), "completed", "正常完成正文"),
                )
                .await
                .unwrap();
        }
    }
    // 将 harness.db 中 4 个会话的 lastTurnOutcome 全部显式置为 Value::Null。
    {
        let db = crate::storage::Database::open(dir.path()).unwrap();
        let mut cl_state: Value = db.load(crate::storage::Domain::Claude).unwrap();
        for id in &ids {
            assert!(
                cl_state["conversations"][id].is_object(),
                "会话 {id} 必须存在于 harness.db 中"
            );
            cl_state["conversations"][id]["lastTurnOutcome"] = Value::Null;
        }
        db.write(crate::storage::Domain::Claude, &cl_state).unwrap();
    }

    let restarted_clean = HarnessController::new(dir.path().to_path_buf()).unwrap();
    assert_eq!(
        restarted_clean
            .engines
            .session_store()
            .recovery_last_turn_loads(),
        0,
        "OPT-060 H-1：常规已同步 completed 且 last_turn_outcome=Null 的共享 Claude 会话重启对账必须 0 次读 session_turns"
    );
    for id in &ids {
        assert_eq!(
            restarted_clean.engines.claude().test_is_turns_loaded(id),
            Some(false)
        );
    }
    drop(restarted_clean);

    // 2. 反向守护：当存在真实偏差时，仍必须准确触发单点读取：
    //    (a) ids[0]：last_turn_outcome 为非空对象但 turnId 与轻索引末轮不匹配；
    //    (b) ids[1]：last_turn_outcome 为 Null，但 session-store.db 的 updated_at_ms 领先于 harness.db；
    //    (c) ids[2]：last_turn_outcome 为 Null 且 updated_at 相同，但 SQLite 末轮状态为 failed；
    //    (d) ids[3]：last_turn_outcome 为 Null 且 updated_at 相同，但 SQLite 末轮状态为 inProgress。
    {
        let db = crate::storage::Database::open(dir.path()).unwrap();
        let mut cl_state: Value = db.load(crate::storage::Domain::Claude).unwrap();
        cl_state["conversations"][&ids[0]]["lastTurnOutcome"] = json!({
            "turnId": "stale-old-turn",
            "status": "failed",
            "kind": "failed",
            "error": { "message": "旧失败摘要" }
        });
        db.write(crate::storage::Domain::Claude, &cl_state).unwrap();
    }
    {
        let store = elves_session_store::SessionStore::open(
            dir.path()
                .join(crate::session_store_bridge::SESSION_STORE_DB_FILE),
        )
        .unwrap();

        // (b) updated_at_ms 领先 + 写入新 completed 轮次
        let mut meta_newer = store.get_session_meta(&ids[1]).unwrap().unwrap();
        meta_newer.updated_at_ms += 10_000;
        store.upsert_session_meta(&meta_newer).unwrap();
        store
            .upsert_turn(
                &ids[1],
                1,
                &turn_json("cl-null-t1-newer", "completed", "SQLite 较新轮次"),
                meta_newer.updated_at_ms,
            )
            .unwrap();

        // (c) 同 updated_at_ms，但末轮状态为 failed
        let meta_failed = store.get_session_meta(&ids[2]).unwrap().unwrap();
        let failed_turn = json!({
            "id": "cl-null-t2",
            "status": "failed",
            "error": { "message": "单库崩溃窗口失败" },
            "items": [
                {
                    "id": "cl-null-t2-u",
                    "type": "userMessage",
                    "content": [{ "type": "text", "text": "失败轮" }]
                }
            ]
        });
        store
            .upsert_turn(&ids[2], 0, &failed_turn, meta_failed.updated_at_ms)
            .unwrap();

        // (d) 同 updated_at_ms，但末轮状态为 inProgress
        let meta_inprog = store.get_session_meta(&ids[3]).unwrap().unwrap();
        store
            .upsert_turn(
                &ids[3],
                0,
                &turn_json("cl-null-t3", "inProgress", "进行中轮次"),
                meta_inprog.updated_at_ms,
            )
            .unwrap();
    }

    let (restarted_drift, auth) = restart_controller_with_auth(dir.path()).await;
    assert_eq!(
        restarted_drift
            .engines
            .session_store()
            .recovery_last_turn_loads(),
        4,
        "OPT-060 H-1：turnId 不匹配 / updated_at 落后 / SQLite 末轮 failed 或 inProgress 均必须准确触发单点读取"
    );

    // 验证 ids[1] 较新轮次可读、ids[2] 失败状态已同步、ids[0] 陈旧失败摘要已被覆盖清理。
    assert_eq!(
        read_history_texts(&restarted_drift, &auth, &ids[1])
            .await
            .unwrap(),
        vec!["正常完成正文".to_owned(), "SQLite 较新轮次".to_owned()]
    );
    let db_after = crate::storage::Database::open(dir.path()).unwrap();
    let cl_after: Value = db_after.load(crate::storage::Domain::Claude).unwrap();
    assert_eq!(
        cl_after["conversations"][&ids[0]]["lastTurnOutcome"]["turnId"],
        json!("cl-null-t0"),
        "turnId 不匹配时必须覆盖修复陈旧的 lastTurnOutcome"
    );
    assert_eq!(
        cl_after["conversations"][&ids[2]]["lastTurnStatus"],
        json!("failed"),
        "SQLite 末轮 failed 必须同步至 harness.db"
    );

    // 3. 复核 S-3：非 null 非 object 的损坏 lastTurnOutcome 值（如数字 123）必须触发单点读取修复，修复后再次重启回落为 0。
    let corrupt_dir = tempfile::tempdir().unwrap();
    let corrupt_uuid = "12121212-1111-4222-8333-444444444499";
    let corrupt_id = format!("claude-{corrupt_uuid}");
    {
        let ctrl = HarnessController::new(corrupt_dir.path().to_path_buf()).unwrap();
        ctrl.engines
            .claude()
            .test_create_conversation_and_save(
                &corrupt_id,
                corrupt_uuid,
                "Claude Corrupt Outcome",
                turn_json("cl-corrupt-t0", "completed", "正常完成正文"),
            )
            .await
            .unwrap();
    }
    {
        let db = crate::storage::Database::open(corrupt_dir.path()).unwrap();
        let mut cl_state: Value = db.load(crate::storage::Domain::Claude).unwrap();
        cl_state["conversations"][&corrupt_id]["lastTurnOutcome"] = json!(123);
        db.write(crate::storage::Domain::Claude, &cl_state).unwrap();
    }
    let restarted_corrupt = HarnessController::new(corrupt_dir.path().to_path_buf()).unwrap();
    assert_eq!(
        restarted_corrupt
            .engines
            .session_store()
            .recovery_last_turn_loads(),
        1,
        "损坏的非 null 非 object lastTurnOutcome 必须触发单点对账修复"
    );
    drop(restarted_corrupt);
    let db_repaired = crate::storage::Database::open(corrupt_dir.path()).unwrap();
    let cl_repaired: Value = db_repaired.load(crate::storage::Domain::Claude).unwrap();
    assert_eq!(
        cl_repaired["conversations"][&corrupt_id]["lastTurnOutcome"]["turnId"],
        json!("cl-corrupt-t0"),
        "损坏 lastTurnOutcome 应已被修复为有效对象"
    );
    let restarted_repaired = HarnessController::new(corrupt_dir.path().to_path_buf()).unwrap();
    assert_eq!(
        restarted_repaired
            .engines
            .session_store()
            .recovery_last_turn_loads(),
        0,
        "修复后再次重启必须回到 0 次读取"
    );
}
