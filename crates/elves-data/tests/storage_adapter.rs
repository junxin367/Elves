mod common;

use common::{
    TempThreadPaths, exec_batch, query_i64, query_string, session, temp_state_and_rollout,
    write_text,
};
use elves_core::models::{DeleteStatus, SessionRef};
use elves_data::{
    LocalSession, SQLiteStorageAdapter, codex_thread_usage_history_from_paths,
    codex_thread_usage_summary_from_paths, delete_local_from_paths,
    move_codex_thread_workspace_from_paths,
};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use tempfile::{TempDir, tempdir};

const DEFAULT_MESSAGE_ROLLOUT: &str = "{\"type\":\"message\"}\n";

type TokenCounts = (u64, u64, u64, u64);

struct CodexThreadFixture {
    env: TempThreadPaths,
    adapter: SQLiteStorageAdapter,
}

impl CodexThreadFixture {
    fn with_rollout(content: &str) -> Self {
        let env = temp_state_and_rollout();
        env.write_rollout(content);
        create_codex_thread_db(&env.db_path, &env.rollout_path);
        let adapter = SQLiteStorageAdapter::new(&env.db_path);
        Self { env, adapter }
    }

    fn with_default_message() -> Self {
        Self::with_rollout(DEFAULT_MESSAGE_ROLLOUT)
    }

    fn with_rollout_dir() -> Self {
        let tmp = tempdir().unwrap();
        let db_path = tmp.path().join("state_5.sqlite");
        let rollout_path = tmp.path().join("rollout-directory");
        fs::create_dir(&rollout_path).unwrap();
        create_codex_thread_db(&db_path, &rollout_path);
        let adapter = SQLiteStorageAdapter::new(&db_path);
        Self {
            env: TempThreadPaths {
                tmp,
                db_path,
                rollout_path,
            },
            adapter,
        }
    }

    fn db_path(&self) -> &Path {
        &self.env.db_path
    }

    fn rollout_path(&self) -> &Path {
        &self.env.rollout_path
    }

    fn usage_history(&self) -> Value {
        self.adapter.codex_thread_usage_history(&default_thread())
    }

    fn usage_summary(&self) -> Value {
        self.adapter.codex_thread_usage_summary(&default_thread())
    }

    fn append_rollout_bytes(&self, bytes: &[u8]) {
        fs::OpenOptions::new()
            .append(true)
            .open(&self.env.rollout_path)
            .unwrap()
            .write_all(bytes)
            .unwrap();
    }

    fn append_rollout_line(&self, line: &str) {
        self.append_rollout_bytes(format!("{line}\n").as_bytes());
    }
}

fn default_thread() -> SessionRef {
    session("local:t1", "Codex Thread")
}

fn create_supported_db(path: &Path) {
    exec_batch(
        path,
        "CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL);
         CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, body TEXT NOT NULL);
         INSERT INTO sessions (id, title) VALUES ('s1', 'First');
         INSERT INTO messages (session_id, body) VALUES ('s1', 'hello');",
    );
}

fn supported_db_fixture() -> (TempDir, PathBuf, SQLiteStorageAdapter) {
    let tmp = tempdir().unwrap();
    let db_path = tmp.path().join("codex.sqlite");
    create_supported_db(&db_path);
    let adapter = SQLiteStorageAdapter::new(&db_path);
    (tmp, db_path, adapter)
}

fn temp_adapter_with_sql(
    db_name: &str,
    sql_batch: &str,
) -> (TempDir, PathBuf, SQLiteStorageAdapter) {
    let tmp = tempdir().unwrap();
    let db_path = tmp.path().join(db_name);
    exec_batch(&db_path, sql_batch);
    let adapter = SQLiteStorageAdapter::new(&db_path);
    (tmp, db_path, adapter)
}

fn create_codex_thread_db(path: &Path, rollout_path: &Path) {
    exec_batch(
        path,
        "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, title TEXT, cwd TEXT, archived INTEGER, archived_at INTEGER, updated_at INTEGER, updated_at_ms INTEGER);
         CREATE TABLE thread_dynamic_tools (thread_id TEXT NOT NULL, tool_name TEXT NOT NULL);
         CREATE TABLE thread_goals (thread_id TEXT NOT NULL, goal TEXT NOT NULL);
         CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL, status TEXT NOT NULL);
         CREATE TABLE stage1_outputs (thread_id TEXT NOT NULL, output TEXT NOT NULL);
         CREATE TABLE agent_job_items (id TEXT PRIMARY KEY, assigned_thread_id TEXT);
         INSERT INTO thread_dynamic_tools (thread_id, tool_name) VALUES ('t1', 'Read');
         INSERT INTO thread_goals (thread_id, goal) VALUES ('t1', 'delete me');
         INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status) VALUES ('t1', 'child', 'running');
         INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status) VALUES ('parent', 't1', 'done');
         INSERT INTO stage1_outputs (thread_id, output) VALUES ('t1', 'cached');
         INSERT INTO agent_job_items (id, assigned_thread_id) VALUES ('job1', 't1');",
    );
    insert_codex_thread(
        path,
        "t1",
        rollout_path,
        "Codex Thread",
        "/old/project",
        100,
        100000,
    );
}

fn insert_codex_thread(
    db_path: &Path,
    id: &str,
    rollout_path: &Path,
    title: &str,
    cwd: &str,
    updated_at: i64,
    updated_at_ms: i64,
) {
    let db = Connection::open(db_path).unwrap();
    db.execute(
        "INSERT INTO threads (id, rollout_path, title, cwd, archived, archived_at, updated_at, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, 0, NULL, ?5, ?6)",
        (
            id,
            rollout_path.to_string_lossy().to_string(),
            title,
            cwd,
            updated_at,
            updated_at_ms,
        ),
    )
    .unwrap();
}

fn thread_count(path: &Path, id: &str) -> i64 {
    let db = Connection::open(path).unwrap();
    db.query_row("SELECT COUNT(*) FROM threads WHERE id = ?1", [id], |row| {
        row.get::<_, i64>(0)
    })
    .unwrap()
}

fn turn_context_line(turn_id: &str) -> String {
    json!({"type": "turn_context", "payload": {"turn_id": turn_id}}).to_string()
}

fn task_event_line(timestamp: Option<&str>, event_type: &str, turn_id: &str) -> String {
    let mut event = json!({
        "type": "event_msg",
        "payload": {"type": event_type, "turn_id": turn_id}
    });
    if let Some(ts) = timestamp {
        event["timestamp"] = json!(ts);
    }
    event.to_string()
}

fn raw_token_usage((input, cached, output, total): TokenCounts) -> Value {
    json!({
        "input_tokens": input,
        "cached_input_tokens": cached,
        "output_tokens": output,
        "total_tokens": total,
    })
}

fn token_count_line(
    timestamp: &str,
    total: TokenCounts,
    last: TokenCounts,
    context_window: Option<u64>,
) -> String {
    let mut info = json!({
        "total_token_usage": raw_token_usage(total),
        "last_token_usage": raw_token_usage(last),
    });
    if let Some(window) = context_window {
        info["model_context_window"] = json!(window);
    }
    json!({
        "timestamp": timestamp,
        "type": "event_msg",
        "payload": {
            "type": "token_count",
            "info": info,
        }
    })
    .to_string()
}

fn agent_spawn_output_line(agent_id: &str, turn_id: &str) -> String {
    json!({
        "type": "response_item",
        "payload": {
            "type": "function_call_output",
            "output": format!("{{\"agent_id\":\"{agent_id}\"}}"),
            "internal_chat_message_metadata_passthrough": {"turn_id": turn_id}
        }
    })
    .to_string()
}

fn forked_session_meta_line(id: &str, forked_from_id: &str) -> String {
    json!({
        "type": "session_meta",
        "payload": {"id": id, "forked_from_id": forked_from_id}
    })
    .to_string()
}

fn join_lines(lines: &[String]) -> String {
    format!("{}\n", lines.join("\n"))
}

fn sample_turn1_lines(timestamp: &str) -> [String; 2] {
    [
        turn_context_line("turn-1"),
        token_count_line(
            timestamp,
            (5000, 1500, 500, 5500),
            (1200, 900, 120, 1320),
            Some(258400),
        ),
    ]
}

fn assert_two_ordered_sessions(sessions: &[LocalSession]) {
    assert_eq!(sessions.len(), 2);
    assert_eq!(sessions[0].id, "t2");
    assert_eq!(sessions[0].title, "Second");
    assert!(sessions[0].archived);
    assert_eq!(sessions[1].id, "t1");
}

fn summary_usage_json(input: u64, output: u64, total: u64, cached: u64) -> Value {
    json!({
        "inputTokens": input,
        "outputTokens": output,
        "totalTokens": total,
        "cachedTokens": cached,
        "cacheCreationTokens": 0,
        "cacheTokens": cached,
    })
}

fn history_entry_json(
    turn_id: &str,
    observed_at: &str,
    input: u64,
    output: u64,
    total: u64,
    cached: u64,
    context_used: u64,
    context_limit: u64,
) -> Value {
    json!({
        "source": "rollout-history",
        "conversation_id": "local:t1",
        "turn_id": turn_id,
        "observed_at": observed_at,
        "usage": {
            "inputTokens": input,
            "outputTokens": output,
            "totalTokens": total,
            "cachedTokens": cached,
            "cacheReadTokens": cached,
            "cacheCreationTokens": 0,
            "contextUsed": context_used,
            "contextLimit": context_limit,
            "hasBreakdown": true,
        }
    })
}

fn usage_summary_block(
    total: Value,
    last_turn: Value,
    last_turn_id: &str,
    observed_at: &str,
    turn_count: u64,
) -> Value {
    json!({
        "totalUsage": total,
        "lastTurnUsage": last_turn,
        "lastTurnId": last_turn_id,
        "observedAt": observed_at,
        "turnCount": turn_count,
    })
}

fn expected_usage_history_json(
    db_path: &Path,
    rollout_path: &Path,
    context_usage: Value,
    history: Vec<Value>,
    summary: Value,
) -> Value {
    json!({
        "status": "ok",
        "session_id": "t1",
        "requested_session_id": "t1",
        "title": "Codex Thread",
        "matched_by": "id",
        "thread_updated_at_ms": 100000,
        "db_path": db_path.to_string_lossy().to_string(),
        "rollout_path": rollout_path.to_string_lossy().to_string(),
        "history": history,
        "contextUsage": context_usage,
        "summary": summary,
    })
}

#[test]
fn delete_local_session_does_not_create_persistent_backup() {
    let (tmp, _db_path, adapter) = supported_db_fixture();
    let backup_dir = tmp.path().join("backups");

    let deleted = adapter.delete_local(&session("s1", "First"));

    assert_eq!(deleted.status, DeleteStatus::LocalDeleted);
    assert!(!backup_dir.exists(), "永久删除不应创建持久会话备份目录");
}

#[test]
fn delete_local_session_removes_session_and_messages() {
    let (_tmp, db_path, adapter) = supported_db_fixture();

    let deleted = adapter.delete_local(&session("s1", "First"));

    assert_eq!(deleted.status, DeleteStatus::LocalDeleted);
    assert_eq!(deleted.message, "已从本地存储删除");
    assert_eq!(query_i64(&db_path, "SELECT COUNT(*) FROM sessions"), 0);
    assert_eq!(query_i64(&db_path, "SELECT COUNT(*) FROM messages"), 0);
}

#[test]
fn generic_delete_rolls_back_when_later_delete_fails() {
    let (_tmp, db_path, adapter) = supported_db_fixture();
    exec_batch(
        &db_path,
        "CREATE TRIGGER fail_session_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'boom'); END;",
    );

    let result = adapter.delete_local(&session("s1", "First"));

    assert_eq!(result.status, DeleteStatus::Failed);
    assert_eq!(
        query_i64(&db_path, "SELECT COUNT(*) FROM sessions WHERE id = 's1'"),
        1
    );
    assert_eq!(
        query_i64(
            &db_path,
            "SELECT COUNT(*) FROM messages WHERE session_id = 's1'",
        ),
        1
    );
}

#[test]
fn delete_codex_thread_schema_removes_related_rows_and_rollout_file() {
    let fx = CodexThreadFixture::with_default_message();

    let deleted = fx.adapter.delete_local(&default_thread());

    assert_eq!(deleted.status, DeleteStatus::LocalDeleted);
    assert!(!fx.rollout_path().exists());
    assert_eq!(thread_count(fx.db_path(), "t1"), 0);
    let db = Connection::open(fx.db_path()).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT assigned_thread_id FROM agent_job_items WHERE id = 'job1'",
            [],
            |row| row.get::<_, Option<String>>(0),
        )
        .unwrap(),
        None
    );
    assert_eq!(
        query_i64(
            fx.db_path(),
            "SELECT COUNT(*) FROM thread_spawn_edges WHERE parent_thread_id = 't1' OR child_thread_id = 't1'",
        ),
        0
    );
}

#[test]
fn delete_codex_thread_reports_partial_when_rollout_file_cannot_be_removed() {
    let fx = CodexThreadFixture::with_rollout_dir();

    let deleted = fx.adapter.delete_local(&default_thread());

    assert_eq!(deleted.status, DeleteStatus::Partial);
    assert!(deleted.message.contains("本地数据库已删除"));
    assert!(deleted.message.contains("文件删除失败"));
    assert_eq!(thread_count(fx.db_path(), "t1"), 0);
    assert!(fx.rollout_path().is_dir());
}

#[test]
fn delete_local_from_paths_removes_duplicate_threads_from_all_databases() {
    let tmp = tempdir().unwrap();
    let first_db = tmp.path().join("first.sqlite");
    let second_db = tmp.path().join("second.sqlite");
    let first_rollout = tmp.path().join("first.jsonl");
    let second_rollout = tmp.path().join("second.jsonl");
    write_text(&first_rollout, DEFAULT_MESSAGE_ROLLOUT);
    write_text(&second_rollout, DEFAULT_MESSAGE_ROLLOUT);
    create_codex_thread_db(&first_db, &first_rollout);
    create_codex_thread_db(&second_db, &second_rollout);

    let result = delete_local_from_paths(
        vec![first_db.clone(), second_db.clone()],
        &session("t1", "Codex Thread"),
    );

    assert_eq!(result.status, DeleteStatus::LocalDeleted);
    assert_eq!(result.message, "已从 2 个本地存储删除");
    assert_eq!(thread_count(&first_db, "t1"), 0);
    assert_eq!(thread_count(&second_db, "t1"), 0);
    assert!(!first_rollout.exists());
    assert!(!second_rollout.exists());
}

#[test]
fn delete_local_from_paths_ignores_missing_database_candidates() {
    let tmp = tempdir().unwrap();
    let live_db = tmp.path().join("live.sqlite");
    let missing_db = tmp.path().join("state_5.sqlite");
    let rollout = tmp.path().join("rollout.jsonl");
    write_text(&rollout, DEFAULT_MESSAGE_ROLLOUT);
    create_codex_thread_db(&live_db, &rollout);

    let result = delete_local_from_paths(
        vec![live_db.clone(), missing_db],
        &session("t1", "Codex Thread"),
    );

    assert_eq!(result.status, DeleteStatus::LocalDeleted);
    assert_eq!(result.message, "已从本地存储删除");
    assert_eq!(thread_count(&live_db, "t1"), 0);
    assert!(!rollout.exists());
}

#[test]
fn delete_local_from_paths_preserves_partial_result_across_missing_databases() {
    let tmp = tempdir().unwrap();
    let partial_db = tmp.path().join("partial.sqlite");
    let missing_db = tmp.path().join("missing.sqlite");
    let rollout_directory = tmp.path().join("rollout-directory");
    let missing_rollout = tmp.path().join("missing.jsonl");
    fs::create_dir(&rollout_directory).unwrap();
    write_text(&missing_rollout, DEFAULT_MESSAGE_ROLLOUT);
    create_codex_thread_db(&partial_db, &rollout_directory);
    create_codex_thread_db(&missing_db, &missing_rollout);
    exec_batch(&missing_db, "DELETE FROM threads WHERE id = 't1';");

    let result = delete_local_from_paths(
        vec![partial_db.clone(), missing_db],
        &session("t1", "Codex Thread"),
    );

    assert_eq!(result.status, DeleteStatus::Partial);
    assert!(result.message.contains("文件删除失败"));
    assert_eq!(thread_count(&partial_db, "t1"), 0);
    assert!(rollout_directory.is_dir());
}

#[test]
fn move_thread_workspace_from_paths_uses_database_that_contains_thread() {
    let tmp = tempdir().unwrap();
    let stale_db = tmp.path().join("stale.sqlite");
    let live_db = tmp.path().join("live.sqlite");
    let stale_rollout = tmp.path().join("stale.jsonl");
    let live_rollout = tmp.path().join("live.jsonl");
    write_text(&stale_rollout, DEFAULT_MESSAGE_ROLLOUT);
    write_text(
        &live_rollout,
        "{\"type\":\"session_meta\",\"payload\":{\"id\":\"t1\",\"cwd\":\"/old/project\",\"title\":\"Codex Thread\"}}\n",
    );
    create_codex_thread_db(&stale_db, &stale_rollout);
    create_codex_thread_db(&live_db, &live_rollout);
    exec_batch(&stale_db, "DELETE FROM threads WHERE id = 't1';");

    let result = move_codex_thread_workspace_from_paths(
        vec![stale_db.clone(), live_db.clone()],
        &default_thread(),
        "/new/project",
    );

    assert_eq!(result["status"], "moved");
    assert_eq!(result["target_cwd"], "/new/project");
    assert_eq!(result["db_path"], live_db.to_string_lossy().to_string());
    assert_eq!(
        query_string(&live_db, "SELECT cwd FROM threads WHERE id = 't1'"),
        "/new/project"
    );
    assert_eq!(thread_count(&stale_db, "t1"), 0);
}

#[test]
fn list_local_sessions_reads_codex_threads_ordered_by_update_time() {
    let (_tmp, _db_path, adapter) = temp_adapter_with_sql(
        "state_5.sqlite",
        "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, title TEXT, cwd TEXT, model_provider TEXT, archived INTEGER, updated_at_ms INTEGER);
         INSERT INTO threads VALUES ('t1', 'r1.jsonl', 'First', 'C:/a', 'openai', 0, 100);
         INSERT INTO threads VALUES ('t2', 'r2.jsonl', 'Second', 'C:/b', 'custom', 1, 300);",
    );

    let sessions = adapter.list_local_sessions().unwrap();

    assert_two_ordered_sessions(&sessions);
    assert_eq!(sessions[0].model_provider, "custom");
}

#[test]
fn list_local_sessions_prefers_codex_thread_name_over_first_message_title() {
    let (_tmp, _db_path, adapter) = temp_adapter_with_sql(
        "state_5.sqlite",
        "CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            rollout_path TEXT,
            title TEXT,
            name TEXT,
            cwd TEXT,
            archived INTEGER,
            updated_at_ms INTEGER
         );
         INSERT INTO threads VALUES (
            'named', 'named.jsonl', 'first message content', 'Visible conversation title', 'C:/named', 0, 200
         );
         INSERT INTO threads VALUES (
            'legacy', 'legacy.jsonl', 'Legacy conversation title', '   ', 'C:/legacy', 0, 100
         );",
    );

    let sessions = adapter.list_local_sessions().unwrap();

    assert_eq!(sessions[0].id, "named");
    assert_eq!(sessions[0].title, "Visible conversation title");
    assert_eq!(sessions[1].id, "legacy");
    assert_eq!(sessions[1].title, "Legacy conversation title");
}

#[test]
fn list_local_sessions_reads_codex_automation_runs_schema() {
    let (_tmp, db_path, adapter) = temp_adapter_with_sql(
        "codex-dev.db",
        "CREATE TABLE automation_runs (
            thread_id TEXT PRIMARY KEY,
            status TEXT,
            thread_title TEXT,
            source_cwd TEXT,
            created_at INTEGER,
            updated_at INTEGER
         );
         INSERT INTO automation_runs VALUES ('t1', 'running', 'First', 'C:/a', 100, 200);
         INSERT INTO automation_runs VALUES ('t2', 'archived', 'Second', 'C:/b', 300, 400);",
    );

    let sessions = adapter.list_local_sessions().unwrap();

    assert_two_ordered_sessions(&sessions);
    assert_eq!(sessions[0].cwd, "C:/b");
    assert_eq!(sessions[0].db_path, db_path.to_string_lossy());
}

#[test]
fn delete_local_session_removes_codex_automation_run_and_inbox_items() {
    let (_tmp, db_path, adapter) = temp_adapter_with_sql(
        "codex-dev.db",
        "CREATE TABLE automation_runs (thread_id TEXT PRIMARY KEY, thread_title TEXT);
         CREATE TABLE inbox_items (id TEXT PRIMARY KEY, thread_id TEXT, title TEXT);
         INSERT INTO automation_runs VALUES ('t1', 'First');
         INSERT INTO inbox_items VALUES ('i1', 't1', 'Inbox');",
    );

    let result = adapter.delete_local(&session("t1", "First"));

    assert_eq!(result.status, DeleteStatus::LocalDeleted);
    assert_eq!(
        query_i64(
            &db_path,
            "SELECT COUNT(*) FROM automation_runs WHERE thread_id = 't1'",
        ),
        0
    );
    assert_eq!(
        query_i64(
            &db_path,
            "SELECT COUNT(*) FROM inbox_items WHERE thread_id = 't1'",
        ),
        0
    );
}

#[test]
fn codex_delete_rolls_back_when_related_delete_fails() {
    let fx = CodexThreadFixture::with_default_message();
    exec_batch(
        fx.db_path(),
        "CREATE TRIGGER fail_goals_delete BEFORE DELETE ON thread_goals BEGIN SELECT RAISE(ABORT, 'boom'); END;",
    );

    let result = fx.adapter.delete_local(&session("t1", "Codex Thread"));

    assert_eq!(result.status, DeleteStatus::Failed);
    assert!(fx.rollout_path().exists());
    assert_eq!(thread_count(fx.db_path(), "t1"), 1);
    assert_eq!(
        query_i64(
            fx.db_path(),
            "SELECT COUNT(*) FROM thread_dynamic_tools WHERE thread_id = 't1'",
        ),
        1
    );
    assert_eq!(
        query_i64(
            fx.db_path(),
            "SELECT COUNT(*) FROM thread_goals WHERE thread_id = 't1'",
        ),
        1
    );
}

#[test]
fn missing_db_and_unsupported_schema_return_failed_results() {
    let tmp = tempdir().unwrap();
    let missing = tmp.path().join("missing.sqlite");
    let adapter = SQLiteStorageAdapter::new(&missing);

    let result = adapter.delete_local(&session("s1", "First"));

    assert_eq!(result.status, DeleteStatus::Failed);
    assert!(result.message.contains("Database not found"));

    let (_unknown_tmp, _db_path, adapter) = temp_adapter_with_sql(
        "unknown.sqlite",
        "CREATE TABLE unrelated (id TEXT PRIMARY KEY);",
    );

    let result = adapter.delete_local(&session("s1", "First"));

    assert_eq!(result.status, DeleteStatus::Failed);
    assert!(result.message.contains("Unsupported"));
}

#[test]
fn delete_codex_thread_returns_not_found_when_thread_absent() {
    let fx = CodexThreadFixture::with_default_message();

    // 会话在本地 DB 中不存在（仅残留在 UI），应返回 NotFound 而非 Failed
    let result = fx
        .adapter
        .delete_local(&session("local:does-not-exist", "Ghost"));

    assert_eq!(result.status, DeleteStatus::NotFound);
}

#[test]
fn delete_local_from_paths_returns_not_found_when_thread_absent_everywhere() {
    let fx = CodexThreadFixture::with_default_message();

    let result = delete_local_from_paths(
        vec![fx.db_path().to_path_buf()],
        &session("local:ghost", "Ghost"),
    );

    assert_eq!(result.status, DeleteStatus::NotFound);
}

#[test]
fn archived_lookup_workspace_move_and_sort_keys_match_expected_shape() {
    let fx = CodexThreadFixture::with_rollout(
        "{\"type\":\"session_meta\",\"payload\":{\"id\":\"t1\",\"cwd\":\"/old/project\",\"title\":\"Codex Thread\"}}\n{\"type\":\"session_meta\",\"payload\":{\"id\":\"other\",\"cwd\":\"/old/project\"}}\n",
    );
    exec_batch(
        fx.db_path(),
        "UPDATE threads SET archived = 1, archived_at = 123 WHERE id = 't1';",
    );
    insert_codex_thread(
        fx.db_path(),
        "t2",
        fx.rollout_path(),
        "Second",
        "/other/project",
        200,
        200000,
    );

    assert_eq!(
        fx.adapter
            .find_archived_thread_by_title("Codex Thread 2026年5月9日，1:19 · RustGUI"),
        Some(session("t1", "Codex Thread"))
    );

    let moved = fx
        .adapter
        .move_codex_thread_workspace(&default_thread(), "/new/project");
    assert_eq!(moved["status"], "moved");
    assert_eq!(moved["previous_cwd"], "/old/project");
    assert_eq!(moved["target_cwd"], "/new/project");
    assert_eq!(moved["rollout_updated"], true);
    assert_eq!(moved["updated_at"], 100);
    assert_eq!(moved["updated_at_ms"], 100000);
    let text = fs::read_to_string(fx.rollout_path()).unwrap();
    assert!(text.contains("\"id\":\"t1\",\"cwd\":\"/new/project\""));
    assert!(text.contains("\"id\":\"other\",\"cwd\":\"/old/project\""));

    assert_eq!(
        fx.adapter.codex_thread_sort_key(&default_thread()),
        json!({"status": "ok", "session_id": "t1", "updated_at": 100, "updated_at_ms": 100000, "created_at_ms": null})
    );
    assert_eq!(
        fx.adapter
            .codex_thread_sort_keys(&[session("local:t2", "Second"), default_thread()]),
        json!({
            "status": "ok",
            "sort_keys": [
                {"session_id": "t2", "updated_at": 200, "updated_at_ms": 200000, "created_at_ms": null},
                {"session_id": "t1", "updated_at": 100, "updated_at_ms": 100000, "created_at_ms": null}
            ]
        })
    );

    let empty_usage = summary_usage_json(0, 0, 0, 0);
    assert_eq!(
        fx.usage_history(),
        expected_usage_history_json(
            fx.db_path(),
            fx.rollout_path(),
            Value::Null,
            Vec::new(),
            usage_summary_block(empty_usage.clone(), empty_usage, "", "", 0),
        )
    );
}

#[test]
fn thread_sort_keys_preserves_request_order_for_two_hundred_ids() {
    let fx = CodexThreadFixture::with_default_message();
    let db = Connection::open(fx.db_path()).unwrap();
    for index in 2..=200 {
        db.execute(
            "INSERT INTO threads (id, rollout_path, title, cwd, archived, archived_at, updated_at, updated_at_ms)
             VALUES (?1, ?2, ?3, '/project', 0, NULL, ?4, ?5)",
            (
                format!("t{index}"),
                fx.rollout_path().to_string_lossy().to_string(),
                format!("Thread {index}"),
                index as i64,
                (index * 1000) as i64,
            ),
        )
        .unwrap();
    }
    drop(db);
    let sessions = (1..=200)
        .rev()
        .map(|index| session(&format!("local:t{index}"), &format!("Thread {index}")))
        .collect::<Vec<_>>();

    let result = fx.adapter.codex_thread_sort_keys(&sessions);

    assert_eq!(result["status"], "ok");
    let sort_keys = result["sort_keys"].as_array().unwrap();
    assert_eq!(sort_keys.len(), 200);
    assert_eq!(sort_keys[0]["session_id"], "t200");
    assert_eq!(sort_keys[0]["updated_at_ms"], 200000);
    assert_eq!(sort_keys[199]["session_id"], "t1");
    assert_eq!(sort_keys[199]["updated_at_ms"], 100000);
}

#[test]
fn thread_usage_history_reads_rollout_token_count_events() {
    let mut lines = sample_turn1_lines("2026-06-02T05:00:00Z").to_vec();
    lines.extend([
        json!({
            "timestamp": "2026-06-02T05:00:01Z",
            "type": "event_msg",
            "payload": {"type": "agent_message", "message": "ignore"}
        })
        .to_string(),
        turn_context_line("turn-2"),
        token_count_line(
            "2026-06-02T05:01:00Z",
            (7000, 2500, 750, 7750),
            (2000, 1200, 250, 2250),
            Some(258400),
        ),
    ]);
    let fx = CodexThreadFixture::with_rollout(&join_lines(&lines));

    let expected = expected_usage_history_json(
        fx.db_path(),
        fx.rollout_path(),
        json!({
            "usedTokens": 2250,
            "contextWindow": 258400,
            "observedAt": "2026-06-02T05:01:00Z"
        }),
        vec![
            history_entry_json(
                "turn-1",
                "2026-06-02T05:00:00Z",
                1200,
                120,
                1320,
                900,
                5500,
                258400,
            ),
            history_entry_json(
                "turn-2",
                "2026-06-02T05:01:00Z",
                2000,
                250,
                2250,
                1200,
                7750,
                258400,
            ),
        ],
        usage_summary_block(
            summary_usage_json(7000, 750, 7750, 2500),
            summary_usage_json(2000, 250, 2250, 1200),
            "turn-2",
            "2026-06-02T05:01:00Z",
            2,
        ),
    );
    assert_eq!(fx.usage_history(), expected);
}

#[test]
fn thread_usage_summary_omits_history_and_preserves_totals() {
    let fx =
        CodexThreadFixture::with_rollout(&join_lines(&sample_turn1_lines("2026-06-02T05:00:00Z")));

    let value = fx.usage_summary();

    assert_eq!(value["status"], "ok");
    assert!(value.get("history").is_none());
    assert_eq!(value["summary"]["totalUsage"]["totalTokens"], 5500);
    assert_eq!(value["summary"]["lastTurnUsage"]["totalTokens"], 1320);
    assert_eq!(value["contextUsage"]["usedTokens"], 1320);
    assert_eq!(value["contextUsage"]["contextWindow"], 258400);
    assert_eq!(value["contextUsage"]["observedAt"], "2026-06-02T05:00:00Z");
    // 上下文快照先于累计用量去重更新：零占用有效，限流通知不能覆盖最近一次有效占用。
    fx.append_rollout_line(
        r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":5000,"cached_input_tokens":1500,"output_tokens":500,"total_tokens":5500},"last_token_usage":{"total_tokens":0},"model_context_window":258400}}}"#,
    );
    fx.append_rollout_line(r#"{"type":"event_msg","payload":{"type":"token_count","info":null}}"#);
    let cleared = fx.usage_summary();
    assert_eq!(cleared["contextUsage"]["usedTokens"], 0);
    assert_eq!(cleared["contextUsage"]["contextWindow"], 258400);
    fx.append_rollout_line(
        r#"{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":10},"model_context_window":0}}}"#,
    );
    let unknown = fx.usage_summary();
    assert!(unknown["contextUsage"].is_null());
}

// Codex 升级后换了 SQLite schema（threads 表不存在）时，token 统计应回退到
// 按 session_id 直接扫 sessions 目录定位 rollout 文件，不依赖 db schema。
#[test]
fn thread_usage_history_falls_back_to_rollout_file_when_db_schema_unsupported() {
    let tmp = tempdir().unwrap();
    let codex_home = tmp.path().join(".codex");
    let db_path = codex_home.join("sqlite").join("codex-dev.db");
    let sessions_dir = codex_home
        .join("sessions")
        .join("2026")
        .join("07")
        .join("24");

    // 新版 db：只有 local_thread_catalog，没有 threads / sessions 表 -> schema_kind 不匹配。
    exec_batch(
        &db_path,
        "CREATE TABLE local_thread_catalog (thread_id TEXT PRIMARY KEY, cwd TEXT);",
    );

    let uuid = "019f9213-a261-7810-ab6e-201f0ab6b2ff";
    let rollout_path = sessions_dir.join(format!("rollout-2026-07-24T11-00-00-{uuid}.jsonl"));
    write_text(
        &rollout_path,
        &join_lines(&sample_turn1_lines("2026-07-24T05:00:00Z")),
    );

    let value = codex_thread_usage_history_from_paths(vec![db_path.clone()], &session(uuid, ""));

    assert_eq!(value.get("status").and_then(|v| v.as_str()), Some("ok"));
    assert_eq!(
        value.get("matched_by").and_then(|v| v.as_str()),
        Some("rollout_file")
    );
    let summary = value.get("summary").expect("summary present");
    assert_eq!(
        summary
            .get("totalUsage")
            .and_then(|u| u.get("totalTokens"))
            .and_then(|v| v.as_u64()),
        Some(5500)
    );
    assert_eq!(
        summary
            .get("lastTurnUsage")
            .and_then(|u| u.get("totalTokens"))
            .and_then(|v| v.as_u64()),
        Some(1320)
    );

    let summary_only = codex_thread_usage_summary_from_paths(vec![db_path], &session(uuid, ""));
    assert_eq!(summary_only["status"], "ok");
    assert!(summary_only.get("history").is_none());
    assert_eq!(summary_only["summary"]["totalUsage"]["totalTokens"], 5500);
}

#[test]
fn thread_usage_history_handles_appended_partial_lines_and_replaced_rollouts() {
    let fx = CodexThreadFixture::with_rollout(&join_lines(&[
        turn_context_line("turn-1"),
        token_count_line(
            "2026-06-02T05:00:00Z",
            (1000, 400, 100, 1100),
            (1000, 400, 100, 1100),
            None,
        ),
    ]));

    assert_eq!(
        fx.usage_history()["summary"]["totalUsage"]["totalTokens"],
        1100
    );

    let partial_turn = format!(
        "{}\n{}",
        turn_context_line("turn-2"),
        token_count_line(
            "2026-06-02T05:01:00Z",
            (3000, 1400, 300, 3300),
            (2000, 1000, 200, 2200),
            None,
        )
    );
    fx.append_rollout_bytes(partial_turn.as_bytes());
    assert_eq!(
        fx.usage_history()["summary"]["totalUsage"]["totalTokens"],
        1100
    );

    fx.append_rollout_bytes(b"\n");
    let appended = fx.usage_history();
    assert_eq!(appended["summary"]["totalUsage"]["totalTokens"], 3300);
    assert_eq!(appended["summary"]["lastTurnId"], "turn-2");

    write_text(
        fx.rollout_path(),
        &join_lines(&[
            turn_context_line("replacement"),
            token_count_line(
                "2026-06-02T05:02:00Z",
                (700, 200, 70, 770),
                (700, 200, 70, 770),
                None,
            ),
        ]),
    );
    let replaced = fx.usage_history();
    assert_eq!(replaced["summary"]["totalUsage"]["totalTokens"], 770);
    assert_eq!(replaced["summary"]["lastTurnId"], "replacement");
}

#[test]
fn thread_usage_history_groups_all_calls_in_latest_turn() {
    let fx = CodexThreadFixture::with_rollout(&join_lines(&[
        turn_context_line("turn-1"),
        token_count_line(
            "2026-06-02T05:00:00Z",
            (1000, 400, 100, 1100),
            (1000, 400, 100, 1100),
            None,
        ),
        turn_context_line("turn-2"),
        token_count_line(
            "2026-06-02T05:01:00Z",
            (3000, 1400, 300, 3300),
            (2000, 1000, 200, 2200),
            None,
        ),
        token_count_line(
            "2026-06-02T05:01:01Z",
            (3000, 1400, 300, 3300),
            (2000, 1000, 200, 2200),
            None,
        ),
        token_count_line(
            "2026-06-02T05:02:00Z",
            (6000, 2900, 650, 6650),
            (3000, 1500, 350, 3350),
            None,
        ),
    ]));

    let result = fx.usage_history();

    assert_eq!(result["summary"]["lastTurnId"], "turn-2");
    assert_eq!(result["summary"]["turnCount"], 2);
    assert_eq!(result["summary"]["totalUsage"]["totalTokens"], 6650);
    assert_eq!(result["summary"]["totalUsage"]["cachedTokens"], 2900);
    assert_eq!(result["summary"]["lastTurnUsage"]["inputTokens"], 5000);
    assert_eq!(result["summary"]["lastTurnUsage"]["outputTokens"], 550);
    assert_eq!(result["summary"]["lastTurnUsage"]["totalTokens"], 5550);
    assert_eq!(result["summary"]["lastTurnUsage"]["cachedTokens"], 2500);
}

#[test]
fn thread_usage_history_includes_latest_turn_execution_window() {
    let fx = CodexThreadFixture::with_rollout(&join_lines(&[
        task_event_line(Some("2026-06-02T05:00:00Z"), "task_started", "turn-1"),
        turn_context_line("turn-1"),
        token_count_line(
            "2026-06-02T05:00:05Z",
            (1000, 400, 100, 1100),
            (1000, 400, 100, 1100),
            None,
        ),
        task_event_line(Some("2026-06-02T05:00:22Z"), "task_complete", "turn-1"),
    ]));

    let result = fx.usage_history();

    assert_eq!(
        result["summary"]["lastTurnStartedAt"],
        "2026-06-02T05:00:00Z"
    );
    assert_eq!(
        result["summary"]["lastTurnCompletedAt"],
        "2026-06-02T05:00:22Z"
    );
}

#[test]
fn thread_usage_history_ignores_superseded_inherited_running_turns() {
    let tmp = tempdir().unwrap();
    let db_path = tmp.path().join("state_5.sqlite");
    let root_rollout = tmp.path().join("root-rollout.jsonl");
    let child_rollout = tmp.path().join("child-rollout.jsonl");
    let base_usage = (1000, 400, 100, 1100);
    write_text(
        &root_rollout,
        &join_lines(&[
            task_event_line(None, "task_started", "parent-turn"),
            turn_context_line("parent-turn"),
            token_count_line("2026-06-02T05:00:00Z", base_usage, base_usage, None),
            task_event_line(None, "task_complete", "parent-turn"),
        ]),
    );
    write_text(
        &child_rollout,
        &join_lines(&[
            forked_session_meta_line("child", "t1"),
            task_event_line(None, "task_started", "inherited-parent-turn"),
            turn_context_line("inherited-parent-turn"),
            token_count_line("2026-06-02T05:00:00Z", base_usage, base_usage, None),
            task_event_line(None, "task_started", "child-turn"),
            turn_context_line("child-turn"),
            token_count_line(
                "2026-06-02T05:01:00Z",
                (1500, 600, 150, 1650),
                (500, 200, 50, 550),
                None,
            ),
            task_event_line(Some("2026-06-02T05:01:01Z"), "task_complete", "child-turn"),
        ]),
    );
    create_codex_thread_db(&db_path, &root_rollout);
    insert_codex_thread(
        &db_path,
        "child",
        &child_rollout,
        "Child",
        "/old/project",
        101,
        101000,
    );
    let adapter = SQLiteStorageAdapter::new(&db_path);

    let child = adapter.codex_thread_usage_summary(&session("local:child", "Child"));
    assert_eq!(child["summary"]["lastTurnId"], "child-turn");
    assert_eq!(
        child["summary"]["lastTurnCompletedAt"],
        "2026-06-02T05:01:01Z"
    );
    assert!(child["summary"].get("isRunning").is_none());

    let root = adapter.codex_thread_usage_summary(&default_thread());
    assert!(root["summary"].get("isRunning").is_none());
    assert!(root["summary"].get("activeThreadCount").is_none());
}

#[test]
fn thread_usage_history_searches_all_databases_and_resolves_temporary_id_by_title() {
    let tmp = tempdir().unwrap();
    let unsupported_path = tmp.path().join("automation.sqlite");
    let supported_path = tmp.path().join("state_5.sqlite");
    let rollout_path = tmp.path().join("rollout.jsonl");
    exec_batch(
        &unsupported_path,
        "CREATE TABLE automation_runs (thread_id TEXT PRIMARY KEY);",
    );
    write_text(
        &rollout_path,
        &join_lines(&[
            turn_context_line("turn-1"),
            token_count_line(
                "2026-06-02T05:00:00Z",
                (1000, 400, 100, 1100),
                (1000, 400, 100, 1100),
                None,
            ),
        ]),
    );
    create_codex_thread_db(&supported_path, &rollout_path);

    let result = codex_thread_usage_history_from_paths(
        vec![unsupported_path, supported_path.clone()],
        &session("local:client-new-thread:temporary-123", "Codex Thread"),
    );

    assert_eq!(result["status"], "ok");
    assert_eq!(result["session_id"], "t1");
    assert_eq!(
        result["requested_session_id"],
        "client-new-thread:temporary-123"
    );
    assert_eq!(result["matched_by"], "title");
    assert_eq!(
        result["db_path"],
        supported_path.to_string_lossy().to_string()
    );
    assert_eq!(result["summary"]["totalUsage"]["totalTokens"], 1100);
}

#[test]
fn thread_usage_history_includes_recursive_subagents_in_parent_totals_and_latest_turn() {
    let tmp = tempdir().unwrap();
    let db_path = tmp.path().join("state_5.sqlite");
    let root_rollout = tmp.path().join("root-rollout.jsonl");
    let old_child_rollout = tmp.path().join("old-child-rollout.jsonl");
    let child_rollout = tmp.path().join("child-rollout.jsonl");
    let grandchild_rollout = tmp.path().join("grandchild-rollout.jsonl");

    let turn1_tok = token_count_line(
        "2026-06-02T05:00:00Z",
        (1000, 400, 100, 1100),
        (1000, 400, 100, 1100),
        None,
    );
    let turn2_tok = token_count_line(
        "2026-06-02T05:01:00Z",
        (3000, 1400, 300, 3300),
        (2000, 1000, 200, 2200),
        None,
    );
    let child_t1_tok = token_count_line(
        "2026-06-02T05:01:30Z",
        (3550, 1700, 350, 3900),
        (550, 300, 50, 600),
        None,
    );
    let child_t2_tok = token_count_line(
        "2026-06-02T05:02:00Z",
        (4000, 1900, 400, 4400),
        (450, 200, 50, 500),
        None,
    );

    write_text(
        &root_rollout,
        &join_lines(&[
            task_event_line(None, "task_started", "turn-1"),
            turn_context_line("turn-1"),
            turn1_tok.clone(),
            agent_spawn_output_line("old-child", "turn-1"),
            task_event_line(None, "task_complete", "turn-1"),
            task_event_line(None, "task_started", "turn-2"),
            turn_context_line("turn-2"),
            turn2_tok.clone(),
            agent_spawn_output_line("child", "turn-2"),
        ]),
    );
    write_text(
        &old_child_rollout,
        &join_lines(&[
            task_event_line(None, "task_started", "old-turn"),
            turn_context_line("old-turn"),
            token_count_line(
                "2026-06-02T05:00:30Z",
                (200, 50, 20, 220),
                (200, 50, 20, 220),
                None,
            ),
            task_event_line(None, "task_complete", "old-turn"),
        ]),
    );
    write_text(
        &child_rollout,
        &join_lines(&[
            forked_session_meta_line("child", "t1"),
            turn_context_line("turn-1"),
            turn1_tok.clone(),
            turn_context_line("turn-2"),
            turn2_tok.clone(),
            task_event_line(None, "task_started", "child-turn-1"),
            turn_context_line("child-turn-1"),
            child_t1_tok.clone(),
            task_event_line(None, "task_complete", "child-turn-1"),
            task_event_line(None, "task_started", "child-turn-2"),
            turn_context_line("child-turn-2"),
            child_t2_tok.clone(),
            agent_spawn_output_line("grandchild", "child-turn-2"),
        ]),
    );
    write_text(
        &grandchild_rollout,
        &join_lines(&[
            forked_session_meta_line("grandchild", "child"),
            turn_context_line("turn-1"),
            turn1_tok,
            turn_context_line("turn-2"),
            turn2_tok,
            turn_context_line("child-turn-1"),
            child_t1_tok,
            turn_context_line("child-turn-2"),
            child_t2_tok,
            task_event_line(None, "task_started", "grandchild-turn"),
            turn_context_line("grandchild-turn"),
            token_count_line(
                "2026-06-02T05:03:00Z",
                (4500, 2100, 450, 4950),
                (500, 200, 50, 550),
                None,
            ),
            task_event_line(None, "task_complete", "grandchild-turn"),
        ]),
    );

    create_codex_thread_db(&db_path, &root_rollout);
    for (id, path, title, updated_at) in [
        ("old-child", &old_child_rollout, "Old child", 101),
        ("child", &child_rollout, "Child", 102),
        ("grandchild", &grandchild_rollout, "Grandchild", 103),
    ] {
        insert_codex_thread(
            &db_path,
            id,
            path,
            title,
            "/old/project",
            updated_at,
            updated_at * 1000,
        );
    }
    exec_batch(
        &db_path,
        "INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status) VALUES ('t1', 'old-child', 'cancelled');
         INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status) VALUES ('child', 'grandchild', 'unknown');",
    );
    let adapter = SQLiteStorageAdapter::new(&db_path);

    let result = adapter.codex_thread_usage_history(&default_thread());

    assert_eq!(result["status"], "ok");
    assert_eq!(result["summary"]["totalUsage"]["totalTokens"], 5170);
    assert_eq!(result["summary"]["ownTotalUsage"]["totalTokens"], 3300);
    assert_eq!(
        result["summary"]["descendantTotalUsage"]["totalTokens"],
        1870
    );
    assert_eq!(result["summary"]["lastTurnId"], "turn-2");
    assert_eq!(result["summary"]["lastTurnUsage"]["totalTokens"], 3850);
    assert_eq!(result["summary"]["descendantCount"], 3);
    assert_eq!(result["summary"]["lastTurnDescendantCount"], 2);
    assert_eq!(result["summary"]["isRunning"], true);
    assert_eq!(result["summary"]["activeThreadCount"], 2);
    assert_eq!(result["summary"]["lastTurnRunning"], true);
    assert_eq!(result["summary"]["observedAt"], "2026-06-02T05:03:00Z");
    assert_eq!(
        result["summary"]["includedThreadIds"],
        json!(["t1", "child", "old-child", "grandchild"])
    );
    assert!(
        result["summary"]
            .get("unassociatedDescendantCount")
            .is_none()
    );

    let summary_only = adapter.codex_thread_usage_summary(&default_thread());
    assert!(summary_only.get("history").is_none());
    assert_eq!(summary_only["summary"], result["summary"]);
}
