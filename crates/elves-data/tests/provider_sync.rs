mod common;

use common::{
    exec_batch, open_db, query_i64, query_string, query_strings, read_first_jsonl, write_jsonl,
    write_text,
};
use elves_data::{
    ProviderSyncResult, ProviderSyncStatus, ProviderSyncTargetSource, SessionAnomalyKind,
    SessionRepairIssue, audit_provider_sync, load_provider_sync_targets, run_provider_sync,
    run_provider_sync_with_target,
};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tempfile::{TempDir, tempdir};

const UNC_WORKSPACE: &str = "\\\\?\\C:\\workspace";

struct CodexHomeFixture {
    _tmp: TempDir,
    home: PathBuf,
}

impl CodexHomeFixture {
    fn with_config(config_toml: &str) -> Self {
        let tmp = tempdir().unwrap();
        let home = tmp.path().join(".codex");
        fs::create_dir(&home).unwrap();
        fs::write(home.join("config.toml"), config_toml).unwrap();
        Self { _tmp: tmp, home }
    }

    fn with_provider(provider: &str) -> Self {
        Self::with_config(&format!("model_provider = \"{provider}\"\n"))
    }

    fn home(&self) -> &Path {
        &self.home
    }

    fn path(&self, rel: &str) -> PathBuf {
        self.home.join(rel)
    }

    fn state_db(&self) -> PathBuf {
        self.home.join("state_5.sqlite")
    }

    fn create_state_db(&self) -> PathBuf {
        let db = self.state_db();
        create_state_db(&db);
        db
    }

    fn write_rollout(&self, rel: &str, provider: &str, thread_id: &str, cwd: &str) -> PathBuf {
        let path = self.path(rel);
        write_rollout(&path, provider, thread_id, cwd);
        path
    }

    fn write_structured_rollout(
        &self,
        rel: &str,
        provider: &str,
        thread_id: &str,
        source: Value,
    ) -> PathBuf {
        let path = self.path(rel);
        write_structured_rollout(&path, provider, thread_id, source);
        path
    }

    fn write_global_state(&self, value: &Value) -> PathBuf {
        let path = self.path(".codex-global-state.json");
        fs::write(&path, value.to_string()).unwrap();
        path
    }

    fn read_global_state(&self) -> Value {
        let text = fs::read_to_string(self.path(".codex-global-state.json")).unwrap();
        serde_json::from_str(&text).unwrap()
    }

    fn create_stale_lock(&self) -> PathBuf {
        let lock_dir = self.path("tmp/provider-sync.lock");
        write_text(
            &lock_dir.join("owner.json"),
            &json!({"pid": u32::MAX, "startedAt": 1}).to_string(),
        );
        lock_dir
    }

    fn run_sync(&self) -> ProviderSyncResult {
        run_provider_sync(Some(&self.home))
    }

    fn run_sync_with_target(&self, target: &str) -> ProviderSyncResult {
        run_provider_sync_with_target(Some(&self.home), Some(target))
    }

    fn assert_backups_empty(&self) {
        assert!(
            fs::read_dir(self.path("backups_state/provider-sync"))
                .unwrap()
                .next()
                .is_none()
        );
    }

    fn assert_synced_visibility_without_backup(&self, result: &ProviderSyncResult, db_path: &Path) {
        assert_eq!(result.status, ProviderSyncStatus::Synced);
        assert_eq!(result.sqlite_rows_updated, 3);
        assert_eq!(
            query_thread_visibility(db_path, "thread-1"),
            ("apigather".to_string(), 1, "C:/workspace".to_string())
        );
        assert!(result.backup_dir.is_none());
        self.assert_backups_empty();
    }
}

fn session_meta_with_source(id: &str, provider: &str, source: &str) -> Value {
    json!({
        "type": "session_meta",
        "payload": {
            "id": id,
            "model_provider": provider,
            "source": source
        }
    })
}

fn user_message_event(message: &str) -> Value {
    json!({
        "type": "event_msg",
        "payload": {"type": "user_message", "message": message}
    })
}

fn write_rollout(path: &Path, provider: &str, thread_id: &str, cwd: &str) {
    write_jsonl(
        path,
        &[
            json!({
                "type": "session_meta",
                "payload": {
                    "id": thread_id,
                    "model_provider": provider,
                    "cwd": cwd
                }
            }),
            json!({"type": "event_msg", "payload": {"type": "user_message"}}),
        ],
    );
}

fn write_rollout_with_providers(path: &Path, providers: &[&str], thread_id: &str, cwd: &str) {
    let mut records = Vec::new();
    for provider in providers {
        records.push(json!({
            "type": "session_meta",
            "payload": {
                "id": thread_id,
                "model_provider": provider,
                "cwd": cwd
            }
        }));
        records.push(json!({"type": "event_msg", "payload": {"type": "task_started"}}));
    }
    records.push(json!({"type": "event_msg", "payload": {"type": "user_message"}}));
    write_jsonl(path, &records);
}

fn write_structured_rollout(path: &Path, provider: &str, thread_id: &str, source: Value) {
    write_jsonl(
        path,
        &[
            json!({
                "timestamp": "2026-08-06T00:00:00Z",
                "type": "session_meta",
                "payload": {
                    "id": thread_id,
                    "model_provider": provider,
                    "cwd": "C:/workspace",
                    "source": source
                }
            }),
            json!({
                "timestamp": "2026-08-06T00:00:01Z",
                "type": "event_msg",
                "payload": {
                    "type": "user_message",
                    "message": "请修复历史会话"
                }
            }),
        ],
    );
}

fn write_paginated_rollout(path: &Path, id: &str) {
    let git_meta = json!({
        "commit_hash": "deadbeef",
        "branch": "main",
        "repository_url": "https://example.com/repo.git"
    });
    write_jsonl(
        path,
        &[
            json!({
                "timestamp": "2026-09-22T00:00:00Z",
                "type": "session_meta",
                "payload": {
                    "id": id,
                    "session_id": "parent-session-id",
                    "model_provider": "old-provider",
                    "cwd": "C:/workspace",
                    "source": "vscode",
                    "thread_source": "user",
                    "history_mode": "paginated",
                    "originator": "Codex Desktop",
                    "cli_version": "0.155.0-alpha.9.2",
                    "git": git_meta
                }
            }),
            json!({
                "timestamp": "2026-09-22T00:00:01Z",
                "type": "turn_context",
                "payload": {
                    "model": "gpt-5.6-sol",
                    "effort": "high",
                    "sandbox_policy": {"type": "read-only"},
                    "approval_policy": "on-request"
                }
            }),
            json!({
                "timestamp": "2026-09-22T00:00:02Z",
                "type": "event_msg",
                "payload": {
                    "type": "user_message",
                    "message": "分页历史会话"
                }
            }),
        ],
    );
}

fn create_state_db_with_row(path: &Path, provider: &str, has_user_event: i64, cwd: &str) {
    let db = open_db(path);
    db.execute(
        "CREATE TABLE threads (id TEXT PRIMARY KEY, model_provider TEXT, archived INTEGER, has_user_event INTEGER, cwd TEXT)",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO threads VALUES ('thread-1', ?1, 0, ?2, ?3)",
        (provider, has_user_event, cwd),
    )
    .unwrap();
}

fn create_state_db(path: &Path) {
    create_state_db_with_row(path, "old-provider", 0, "C:/old");
}

fn create_state_db_with_providers(path: &Path, rows: &[(&str, &str, i64)]) {
    let db = Connection::open(path).unwrap();
    db.execute(
        "CREATE TABLE threads (id TEXT PRIMARY KEY, model_provider TEXT, archived INTEGER, has_user_event INTEGER, cwd TEXT)",
        [],
    )
    .unwrap();
    for (id, provider, archived) in rows {
        db.execute(
            "INSERT INTO threads VALUES (?1, ?2, ?3, 1, 'C:/workspace')",
            (id, provider, archived),
        )
        .unwrap();
    }
}

fn create_extended_threads_db(path: &Path) {
    exec_batch(
        path,
        "CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            rollout_path TEXT,
            model_provider TEXT,
            has_user_event INTEGER,
            cwd TEXT,
            source TEXT,
            thread_source TEXT,
            title TEXT
        );",
    );
}

fn add_abort_trigger(db_path: &Path, name: &str, event: &str) {
    exec_batch(
        db_path,
        &format!(
            "CREATE TRIGGER {name} BEFORE {event} ON threads BEGIN SELECT RAISE(ABORT, 'boom'); END;"
        ),
    );
}

fn read_first_rollout_provider(path: &Path) -> String {
    read_first_jsonl(path)["payload"]["model_provider"]
        .as_str()
        .unwrap()
        .to_string()
}

fn read_session_meta_providers(path: &Path) -> Vec<String> {
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|record| record["type"] == "session_meta")
        .map(|record| {
            record["payload"]["model_provider"]
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect()
}

fn query_thread_provider(db_path: &Path, thread_id: &str) -> String {
    query_string(
        db_path,
        &format!("SELECT model_provider FROM threads WHERE id = '{thread_id}'"),
    )
}

fn query_thread_cwd(db_path: &Path, thread_id: &str) -> String {
    query_string(
        db_path,
        &format!("SELECT cwd FROM threads WHERE id = '{thread_id}'"),
    )
}

fn query_thread_visibility(db_path: &Path, thread_id: &str) -> (String, i64, String) {
    let db = Connection::open(db_path).unwrap();
    db.query_row(
        "SELECT model_provider, has_user_event, cwd FROM threads WHERE id = ?1",
        [thread_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .unwrap()
}

fn has_issue(issues: &[SessionRepairIssue], kind: SessionAnomalyKind) -> bool {
    issues.iter().any(|issue| issue.kind == kind)
}

fn set_mtime_one_day_ago(path: &Path) {
    let past = SystemTime::now() - Duration::from_secs(86_400);
    let file = fs::File::options().write(true).open(path).unwrap();
    file.set_times(fs::FileTimes::new().set_modified(past))
        .unwrap();
}

fn unc_workspace_global_state(active_roots: Value, open_in_prefs: Option<Value>) -> Value {
    let mut state = json!({
        "electron-saved-workspace-roots": [UNC_WORKSPACE],
        "project-order": [UNC_WORKSPACE],
        "active-workspace-roots": active_roots,
        "electron-workspace-root-labels": {UNC_WORKSPACE: "Workspace"}
    });
    if let Some(prefs) = open_in_prefs {
        state["open-in-target-preferences"] = prefs;
    }
    state
}

#[test]
fn provider_sync_targets_merge_config_and_sqlite_without_scanning_rollouts() {
    let fx = CodexHomeFixture::with_config(
        r#"model_provider = "custom"

[model_providers.custom]
name = "custom"

[model_providers.apigather]
name = "apigather"
"#,
    );
    fx.write_rollout(
        "sessions/2026/rollout-openai.jsonl",
        "openai",
        "thread-openai",
        "C:/workspace/openai",
    );
    fx.write_rollout(
        "archived_sessions/rollout-legacy.jsonl",
        "legacy-provider",
        "thread-legacy",
        "C:/workspace/legacy",
    );
    create_state_db_with_providers(
        &fx.state_db(),
        &[
            ("thread-sqlite", "sqlite-provider", 0),
            ("thread-openai", "openai", 1),
        ],
    );

    let targets = load_provider_sync_targets(Some(fx.home()));

    assert_eq!(targets.current_provider, "custom");
    let ids = targets
        .targets
        .iter()
        .map(|target| target.id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        ids,
        vec!["custom", "apigather", "openai", "sqlite-provider"]
    );
    let custom = targets
        .targets
        .iter()
        .find(|target| target.id == "custom")
        .unwrap();
    assert!(custom.is_current_provider);
    assert!(custom.sources.contains(&ProviderSyncTargetSource::Config));
    let openai = targets
        .targets
        .iter()
        .find(|target| target.id == "openai")
        .unwrap();
    assert!(openai.sources.contains(&ProviderSyncTargetSource::Config));
    assert!(openai.sources.contains(&ProviderSyncTargetSource::Sqlite));
    assert!(
        targets
            .targets
            .iter()
            .all(|target| !target.sources.contains(&ProviderSyncTargetSource::Rollout))
    );
    assert!(
        targets
            .targets
            .iter()
            .all(|target| target.id != "legacy-provider")
    );
}

#[test]
fn provider_sync_maps_official_mixed_to_custom_provider_id() {
    let fx = CodexHomeFixture::with_config(
        r#"model_provider = "custom"

[model_providers.custom]
name = "custom"
wire_api = "responses"
requires_openai_auth = true
base_url = "https://example.com/v1"
experimental_bearer_token = "sk-test"
"#,
    );
    let rollout = fx.write_rollout(
        "sessions/2026/rollout-official-mix.jsonl",
        "openai",
        "thread-1",
        "C:/workspace",
    );
    let db_path = fx.create_state_db();

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert_eq!(result.target_provider, "custom");
    assert_eq!(result.changed_session_files, 1);
    assert_eq!(result.sqlite_provider_rows_updated, 1);
    assert_eq!(read_first_rollout_provider(&rollout), "custom");
    assert_eq!(query_thread_provider(&db_path, "thread-1"), "custom");
}

#[test]
fn provider_sync_rewrites_all_session_meta_model_providers() {
    let fx = CodexHomeFixture::with_provider("apigather");
    let rollout = fx.path("sessions/2026/rollout-multi-meta.jsonl");
    write_rollout_with_providers(
        &rollout,
        &["openai", "ccx", "Elves"],
        "thread-1",
        "C:/workspace",
    );
    fx.create_state_db();

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert_eq!(result.target_provider, "apigather");
    assert_eq!(result.changed_session_files, 1);
    assert_eq!(
        read_session_meta_providers(&rollout),
        vec!["apigather", "apigather", "apigather"]
    );
}

#[test]
fn provider_sync_accepts_nested_session_meta_ids_when_filename_identifies_primary_thread() {
    let fx = CodexHomeFixture::with_provider("custom");
    let primary_id = "019fd49e-ea36-7382-9272-20599822ff82";
    let nested_id = "019fd157-b1ec-71c3-b9ff-8f18daf0fc44";
    let rollout = fx.path(&format!(
        "sessions/2026/rollout-2026-08-06T09-10-12-{nested_id}_{primary_id}.jsonl"
    ));
    write_jsonl(
        &rollout,
        &[
            session_meta_with_source(primary_id, "old-provider", "vscode"),
            session_meta_with_source(nested_id, "nested-provider", "vscode"),
            user_message_event("hello"),
        ],
    );

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert!(!has_issue(
        &result.issues,
        SessionAnomalyKind::ConflictingThreadIds
    ));
    assert_eq!(
        read_session_meta_providers(&rollout),
        vec!["custom", "custom"]
    );
}

#[test]
fn provider_sync_target_discovery_does_not_scan_session_rollouts() {
    let fx = CodexHomeFixture::with_provider("custom");
    write_rollout_with_providers(
        &fx.path("sessions/2026/rollout-multi-meta.jsonl"),
        &["openai", "ccx", "Elves"],
        "thread-1",
        "C:/workspace",
    );

    let targets = load_provider_sync_targets(Some(fx.home()));
    let ids = targets
        .targets
        .iter()
        .map(|target| target.id.as_str())
        .collect::<Vec<_>>();

    assert!(ids.contains(&"custom"));
    assert!(!ids.contains(&"ccx"));
    assert!(!ids.contains(&"Elves"));
}

#[test]
fn provider_sync_updates_rollout_sqlite_visibility_without_persistent_backup() {
    let fx = CodexHomeFixture::with_provider("apigather");
    let rollout = fx.write_rollout(
        "sessions/2026/rollout-abc.jsonl",
        "openai",
        "thread-1",
        "C:/workspace",
    );
    let db_path = fx.create_state_db();

    let result = fx.run_sync();

    fx.assert_synced_visibility_without_backup(&result, &db_path);
    assert_eq!(result.target_provider, "apigather");
    assert_eq!(result.changed_session_files, 1);
    assert_eq!(result.sqlite_provider_rows_updated, 1);
    assert_eq!(result.sqlite_user_event_rows_updated, 1);
    assert_eq!(result.sqlite_cwd_rows_updated, 1);
    assert_eq!(read_first_rollout_provider(&rollout), "apigather");
}

#[test]
fn provider_sync_updates_new_codex_sqlite_directory_db() {
    let fx = CodexHomeFixture::with_provider("apigather");
    let db_path = fx.path("sqlite/codex-dev.db");
    fx.write_rollout(
        "sessions/2026/rollout-abc.jsonl",
        "openai",
        "thread-1",
        "C:/workspace",
    );
    create_state_db(&db_path);

    let result = fx.run_sync();

    fx.assert_synced_visibility_without_backup(&result, &db_path);
}

#[test]
fn provider_sync_removes_successful_and_legacy_provider_sync_backups() {
    let fx = CodexHomeFixture::with_provider("apigather");
    fx.write_rollout(
        "sessions/rollout-backup.jsonl",
        "openai",
        "thread-1",
        "C:/workspace",
    );
    fx.create_state_db();
    let legacy_backup = fx.path("backups_state/provider-sync/20260612102245");
    write_text(
        &legacy_backup.join("metadata.json"),
        &serde_json::to_string_pretty(&json!({
            "version": 1,
            "namespace": "provider-sync",
            "codexHome": fx.home().to_string_lossy(),
            "targetProvider": "openai",
            "changedSessionFiles": 0,
            "managedBy": "Codex++ provider sync"
        }))
        .unwrap(),
    );

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert!(result.backup_dir.is_none());
    fx.assert_backups_empty();
}

#[test]
fn provider_sync_explicit_target_overrides_config_without_switching_config() {
    let fx = CodexHomeFixture::with_provider("apigather");
    let rollout = fx.write_rollout(
        "sessions/2026/rollout-target.jsonl",
        "openai",
        "thread-1",
        "C:/workspace",
    );
    let db_path = fx.create_state_db();

    let result = fx.run_sync_with_target("custom");

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert_eq!(result.target_provider, "custom");
    assert_eq!(
        fs::read_to_string(fx.path("config.toml")).unwrap(),
        "model_provider = \"apigather\"\n"
    );
    assert_eq!(read_first_rollout_provider(&rollout), "custom");
    assert_eq!(query_thread_provider(&db_path, "thread-1"), "custom");
}

#[test]
fn provider_sync_rejects_invalid_explicit_target_before_writes() {
    let fx = CodexHomeFixture::with_provider("apigather");
    let rollout = fx.write_rollout(
        "sessions/rollout-invalid-target.jsonl",
        "openai",
        "thread-1",
        "C:/workspace",
    );
    let original = fs::read_to_string(&rollout).unwrap();

    let result = fx.run_sync_with_target("bad\nprovider");

    assert_eq!(result.status, ProviderSyncStatus::Blocked);
    assert!(result.message.contains("Invalid provider sync target"));
    assert_eq!(fs::read_to_string(&rollout).unwrap(), original);
    assert!(result.backup_dir.is_none());
}

#[test]
fn provider_sync_repairs_sqlite_when_rollout_provider_matches_and_normalizes_paths() {
    let fx = CodexHomeFixture::with_provider("apigather");
    fx.write_rollout(
        "archived_sessions/rollout-current.jsonl",
        "apigather",
        "thread-1",
        UNC_WORKSPACE,
    );
    let db_path = fx.create_state_db();
    fx.write_global_state(&unc_workspace_global_state(json!(UNC_WORKSPACE), None));

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert_eq!(result.changed_session_files, 0);
    assert_eq!(result.sqlite_rows_updated, 3);
    assert_eq!(result.sqlite_provider_rows_updated, 1);
    assert_eq!(result.sqlite_user_event_rows_updated, 1);
    assert_eq!(result.sqlite_cwd_rows_updated, 1);
    assert_eq!(query_thread_cwd(&db_path, "thread-1"), "C:/workspace");
    let state = fx.read_global_state();
    assert_eq!(
        state["electron-saved-workspace-roots"],
        json!(["C:/workspace"])
    );
    assert_eq!(state["project-order"], json!(["C:/workspace"]));
    assert_eq!(state["active-workspace-roots"], json!("C:/workspace"));
    assert_eq!(
        state["electron-workspace-root-labels"],
        json!({"C:/workspace": "Workspace"})
    );
}

#[test]
fn provider_sync_does_not_restore_cwd_for_projectless_threads() {
    let fx = CodexHomeFixture::with_provider("apigather");
    fx.write_rollout(
        "sessions/rollout-projectless.jsonl",
        "apigather",
        "thread-1",
        "C:/old/project",
    );
    let db_path = fx.create_state_db();
    fx.write_global_state(&json!({
        "projectless-thread-ids": ["thread-1"]
    }));

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert_eq!(result.sqlite_cwd_rows_updated, 0);
    assert_eq!(query_thread_cwd(&db_path, "thread-1"), "C:/old");
}

#[test]
fn provider_sync_normalizes_open_in_target_preferences_per_path() {
    let fx = CodexHomeFixture::with_provider("apigather");
    fx.write_rollout(
        "sessions/rollout-current.jsonl",
        "apigather",
        "thread-1",
        UNC_WORKSPACE,
    );
    fx.create_state_db();
    fx.write_global_state(&unc_workspace_global_state(
        json!([UNC_WORKSPACE]),
        Some(json!({
            "perPath": {
                UNC_WORKSPACE: "terminal"
            }
        })),
    ));

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    let state = fx.read_global_state();
    assert_eq!(
        state["open-in-target-preferences"]["perPath"],
        json!({"C:/workspace": "terminal"})
    );
    assert!(fx.path(".codex-global-state.json.bak").exists());
}

#[test]
fn provider_sync_restores_rollout_first_line_when_later_step_fails() {
    let fx = CodexHomeFixture::with_provider("apigather");
    let rollout = fx.write_rollout(
        "sessions/rollout-needs-rewrite.jsonl",
        "openai",
        "thread-1",
        "C:/workspace",
    );
    let original_first_line = fs::read_to_string(&rollout)
        .unwrap()
        .lines()
        .next()
        .unwrap()
        .to_string();
    let db_path = fx.create_state_db();
    add_abort_trigger(&db_path, "fail_provider_sync_update", "UPDATE");

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Failed);
    assert!(result.message.contains("Provider sync failed"));
    let restored_first_line = fs::read_to_string(&rollout)
        .unwrap()
        .lines()
        .next()
        .unwrap()
        .to_string();
    assert_eq!(restored_first_line, original_first_line);
    fx.assert_backups_empty();
}

#[test]
fn provider_sync_rolls_back_sqlite_provider_update_when_later_update_fails() {
    let fx = CodexHomeFixture::with_provider("apigather");
    fx.write_rollout(
        "sessions/rollout-current.jsonl",
        "apigather",
        "thread-1",
        "C:/workspace",
    );
    let db_path = fx.state_db();
    create_state_db_with_row(&db_path, "old-provider", 1, "C:/old");
    add_abort_trigger(&db_path, "fail_cwd_update", "UPDATE OF cwd");

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Failed);
    assert_eq!(
        query_thread_visibility(&db_path, "thread-1"),
        ("old-provider".to_string(), 1, "C:/old".to_string())
    );
}

#[test]
fn provider_sync_restores_global_state_when_later_step_fails() {
    let fx = CodexHomeFixture::with_provider("apigather");
    fx.write_rollout(
        "sessions/rollout-current.jsonl",
        "apigather",
        "thread-1",
        UNC_WORKSPACE,
    );
    let db_path = fx.create_state_db();
    let original_state = json!({
        "electron-saved-workspace-roots": [UNC_WORKSPACE],
        "project-order": [UNC_WORKSPACE]
    });
    let state_path = fx.write_global_state(&original_state);
    add_abort_trigger(&db_path, "fail_provider_sync_update", "UPDATE");

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Failed);
    assert_eq!(
        fs::read_to_string(&state_path).unwrap(),
        original_state.to_string()
    );
    fx.assert_backups_empty();
}

#[test]
fn provider_sync_skips_when_home_missing_or_lock_exists_and_cleans_legacy_backups() {
    let tmp = tempdir().unwrap();
    let missing = tmp.path().join(".missing");
    let result = run_provider_sync(Some(&missing));
    assert_eq!(result.status, ProviderSyncStatus::Blocked);

    let fx = CodexHomeFixture::with_provider("apigather");
    let lock_dir = fx.path("tmp/provider-sync.lock");
    fs::create_dir_all(&lock_dir).unwrap();
    let result = fx.run_sync();
    assert_eq!(result.status, ProviderSyncStatus::Blocked);
    assert!(result.message.to_lowercase().contains("lock"));

    fs::remove_dir_all(&lock_dir).unwrap();
    let backup_root = fx.path("backups_state/provider-sync");
    for index in 0..6 {
        let backup = backup_root.join(format!("2000010100000{index}"));
        write_text(
            &backup.join("metadata.json"),
            &json!({
                "namespace": "provider-sync",
                "codexHome": fx.home().to_string_lossy(),
                "managedBy": "Codex++ provider sync"
            })
            .to_string(),
        );
    }
    fx.write_rollout(
        "sessions/rollout-new.jsonl",
        "openai",
        "thread-1",
        "C:/workspace",
    );
    let result = fx.run_sync();
    assert_eq!(result.status, ProviderSyncStatus::Synced);
    let backups = fs::read_dir(&backup_root)
        .unwrap()
        .filter(|entry| entry.as_ref().unwrap().path().is_dir())
        .count();
    assert_eq!(backups, 0);
}

#[test]
fn provider_sync_preserves_rollout_mtime() {
    let fx = CodexHomeFixture::with_provider("apigather");
    let rollout = fx.write_rollout(
        "sessions/2026/rollout-mtime.jsonl",
        "openai",
        "thread-1",
        "C:/workspace",
    );
    set_mtime_one_day_ago(&rollout);
    let mtime_before = fs::metadata(&rollout).unwrap().modified().unwrap();

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert_eq!(result.changed_session_files, 1);

    let mtime_after = fs::metadata(&rollout).unwrap().modified().unwrap();
    let drift = mtime_after
        .duration_since(mtime_before)
        .or_else(|e| Ok::<_, std::convert::Infallible>(e.duration()))
        .unwrap();
    assert!(
        drift < Duration::from_secs(2),
        "mtime drifted by {drift:?}, expected < 2s"
    );
}

#[test]
fn provider_sync_rebuilds_missing_user_index() {
    let fx = CodexHomeFixture::with_provider("custom");
    fx.write_structured_rollout(
        "sessions/2026/rollout-missing-index.jsonl",
        "old-provider",
        "thread-missing",
        json!("vscode"),
    );
    let db_path = fx.state_db();
    create_extended_threads_db(&db_path);

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert_eq!(result.sqlite_rows_inserted, 1);
    assert_eq!(
        query_i64(
            &db_path,
            "SELECT has_user_event FROM threads WHERE id = 'thread-missing'",
        ),
        1
    );
    assert_eq!(
        query_strings(
            &db_path,
            "SELECT model_provider, source, thread_source, title FROM threads WHERE id = 'thread-missing'",
            4,
        ),
        vec!["custom", "vscode", "user", "请修复历史会话"]
    );
}

#[test]
fn provider_sync_preserves_paginated_user_event_semantics_and_current_index_metadata() {
    let fx = CodexHomeFixture::with_provider("custom");
    for (rel, id) in [
        (
            "sessions/2026/rollout-paginated-existing.jsonl",
            "thread-existing",
        ),
        (
            "sessions/2026/rollout-paginated-missing.jsonl",
            "thread-missing",
        ),
    ] {
        write_paginated_rollout(&fx.path(rel), id);
    }
    let db_path = fx.state_db();
    exec_batch(
        &db_path,
        "CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            rollout_path TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            source TEXT NOT NULL,
            model_provider TEXT NOT NULL,
            cwd TEXT NOT NULL,
            title TEXT NOT NULL,
            sandbox_policy TEXT NOT NULL,
            approval_mode TEXT NOT NULL,
            tokens_used INTEGER NOT NULL DEFAULT 0,
            has_user_event INTEGER NOT NULL DEFAULT 0,
            archived INTEGER NOT NULL DEFAULT 0,
            git_sha TEXT,
            git_branch TEXT,
            git_origin_url TEXT,
            cli_version TEXT NOT NULL DEFAULT '',
            first_user_message TEXT NOT NULL DEFAULT '',
            model TEXT,
            reasoning_effort TEXT,
            thread_source TEXT,
            preview TEXT NOT NULL DEFAULT '',
            recency_at INTEGER NOT NULL DEFAULT 0,
            recency_at_ms INTEGER NOT NULL DEFAULT 0,
            history_mode TEXT NOT NULL DEFAULT 'legacy',
            is_pinned INTEGER NOT NULL DEFAULT 0,
            originator TEXT
        );
        INSERT INTO threads (
            id, rollout_path, created_at, updated_at, source, model_provider, cwd, title,
            sandbox_policy, approval_mode, has_user_event, archived, history_mode
        ) VALUES (
            'thread-existing', '', 0, 0, 'vscode', 'old-provider', 'C:/old', 'Existing',
            '{}', 'on-request', 0, 0, 'PAGINATED'
        );",
    );

    let result = fx.run_sync();

    assert_eq!(
        result.status,
        ProviderSyncStatus::Synced,
        "{}",
        result.message
    );
    assert_eq!(result.sqlite_rows_inserted, 1);
    assert_eq!(result.sqlite_user_event_rows_updated, 0);
    assert_eq!(
        query_i64(
            &db_path,
            "SELECT has_user_event FROM threads WHERE id = 'thread-existing'",
        ),
        0
    );
    assert_eq!(
        query_i64(
            &db_path,
            "SELECT has_user_event FROM threads WHERE id = 'thread-missing'",
        ),
        0
    );
    assert_eq!(
        query_strings(
            &db_path,
            "SELECT id, history_mode, originator, model, reasoning_effort, git_sha, git_branch, git_origin_url
             FROM threads WHERE id = 'thread-missing'",
            8,
        ),
        vec![
            "thread-missing",
            "paginated",
            "Codex Desktop",
            "gpt-5.6-sol",
            "high",
            "deadbeef",
            "main",
            "https://example.com/repo.git",
        ]
    );
    assert_eq!(
        query_i64(
            &db_path,
            "SELECT COUNT(*) FROM threads WHERE id = 'parent-session-id'",
        ),
        0
    );
}

#[test]
fn provider_sync_does_not_mark_subagent_as_user_event() {
    let fx = CodexHomeFixture::with_provider("custom");
    let rollout = fx.write_structured_rollout(
        "sessions/2026/rollout-subagent.jsonl",
        "custom",
        "thread-subagent",
        json!({
            "subagent": {
                "thread_spawn": {
                    "parent_thread_id": "thread-parent",
                    "depth": 1
                }
            }
        }),
    );
    let db_path = fx.state_db();
    let db = Connection::open(&db_path).unwrap();
    db.execute(
        "CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            rollout_path TEXT,
            model_provider TEXT,
            has_user_event INTEGER,
            cwd TEXT
        )",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO threads VALUES (?1, ?2, 'custom', 0, 'C:/workspace')",
        ("thread-subagent", rollout.to_string_lossy().to_string()),
    )
    .unwrap();
    drop(db);

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert_eq!(
        query_i64(
            &db_path,
            "SELECT has_user_event FROM threads WHERE id = 'thread-subagent'",
        ),
        0
    );
}

#[test]
fn provider_sync_recovers_dead_owner_lock() {
    let fx = CodexHomeFixture::with_provider("custom");
    let lock_dir = fx.create_stale_lock();

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert!(!lock_dir.exists());
}

#[test]
fn provider_sync_cleans_stale_atomic_replacement_artifacts() {
    let fx = CodexHomeFixture::with_provider("custom");
    let rollout = fx.write_rollout(
        "sessions/2026/rollout-stale-artifact.jsonl",
        "custom",
        "thread-1",
        "C:/workspace",
    );
    let file_name = rollout.file_name().unwrap().to_string_lossy();
    let parent = rollout.parent().unwrap();
    let old_path = parent.join(format!(".{file_name}.provider-sync-deadbeef.old"));
    let temp_path = parent.join(format!(".{file_name}.provider-sync-deadbeef.tmp"));
    fs::copy(&rollout, &old_path).unwrap();
    fs::copy(&rollout, &temp_path).unwrap();

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert!(!old_path.exists());
    assert!(!temp_path.exists());
    assert!(rollout.exists());
}

#[test]
fn provider_sync_preserves_malformed_lines_and_repairs_valid_metadata() {
    let fx = CodexHomeFixture::with_provider("custom");
    let rollout = fx.path("sessions/2026/rollout-malformed.jsonl");
    write_text(
        &rollout,
        &format!(
            "{}\nnot-json\n{}\n",
            session_meta_with_source("thread-malformed", "old-provider", "vscode"),
            user_message_event("hello")
        ),
    );

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Partial);
    let text = fs::read_to_string(&rollout).unwrap();
    assert!(text.contains("\nnot-json\n"));
    assert_eq!(read_first_rollout_provider(&rollout), "custom");
    assert!(has_issue(&result.issues, SessionAnomalyKind::MalformedJson));
}

#[test]
fn provider_sync_updates_only_the_active_threads_database() {
    let fx = CodexHomeFixture::with_provider("custom");
    let stale_db = fx.path("sqlite/state_5.sqlite");
    create_state_db(&stale_db);
    set_mtime_one_day_ago(&stale_db);
    let active_db = fx.create_state_db();
    fx.write_structured_rollout(
        "sessions/2026/rollout-active-db.jsonl",
        "old-provider",
        "thread-1",
        json!("vscode"),
    );

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Synced);
    assert_eq!(result.active_db_path, Some(active_db.clone()));
    assert_eq!(query_thread_provider(&active_db, "thread-1"), "custom");
    assert_eq!(query_thread_provider(&stale_db, "thread-1"), "old-provider");
}

#[test]
fn provider_sync_isolates_duplicate_thread_ids() {
    let fx = CodexHomeFixture::with_provider("custom");
    let first = fx.write_structured_rollout(
        "sessions/2026/rollout-duplicate-a.jsonl",
        "old-provider",
        "thread-duplicate",
        json!("vscode"),
    );
    let second = fx.write_structured_rollout(
        "sessions/2026/rollout-duplicate-b.jsonl",
        "old-provider",
        "thread-duplicate",
        json!("vscode"),
    );

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Partial);
    for path in [first, second] {
        assert_eq!(read_first_rollout_provider(&path), "old-provider");
    }
    assert_eq!(
        result
            .issues
            .iter()
            .filter(|issue| issue.kind == SessionAnomalyKind::DuplicateThreadId)
            .count(),
        2
    );
}

#[test]
fn provider_sync_repairs_healthy_sessions_when_an_empty_rollout_exists() {
    let fx = CodexHomeFixture::with_provider("custom");
    write_text(&fx.path("sessions/2026/rollout-empty.jsonl"), "");
    let healthy = fx.write_structured_rollout(
        "sessions/2026/rollout-healthy.jsonl",
        "old-provider",
        "thread-healthy",
        json!("vscode"),
    );

    let result = fx.run_sync();

    assert_eq!(result.status, ProviderSyncStatus::Partial);
    assert_eq!(read_first_rollout_provider(&healthy), "custom");
    assert!(has_issue(&result.issues, SessionAnomalyKind::EmptyFile));
}

#[test]
fn provider_sync_recovers_an_unfinished_operation_before_new_writes() {
    let fx = CodexHomeFixture::with_provider("custom");
    let rollout = fx.write_structured_rollout(
        "sessions/2026/rollout-recovery.jsonl",
        "old-provider",
        "thread-1",
        json!("vscode"),
    );
    let db_path = fx.create_state_db();

    let first = fx.run_sync();
    assert_eq!(first.status, ProviderSyncStatus::Synced);
    assert!(first.backup_dir.is_none());

    let first_backup = fx.path("backups_state/provider-sync/20260922000000");
    let backup_rollout = first_backup
        .join("rollouts")
        .join(rollout.strip_prefix(fx.home()).unwrap());
    fs::create_dir_all(backup_rollout.parent().unwrap()).unwrap();
    fs::create_dir_all(first_backup.join("db")).unwrap();
    fs::copy(&rollout, &backup_rollout).unwrap();
    fs::copy(&db_path, first_backup.join("db/state_5.sqlite")).unwrap();
    write_text(
        &first_backup.join("session-meta-backup.json"),
        &serde_json::to_string_pretty(&json!([{
            "path": rollout.to_string_lossy(),
            "backupPath": backup_rollout.to_string_lossy()
        }]))
        .unwrap(),
    );
    write_text(
        &first_backup.join("metadata.json"),
        &serde_json::to_string_pretty(&json!({
            "version": 1,
            "namespace": "provider-sync",
            "codexHome": fx.home().to_string_lossy(),
            "targetProvider": "custom",
            "operationId": "interrupted-operation",
            "changedSessionFiles": 1,
            "managedBy": "Elves provider sync"
        }))
        .unwrap(),
    );
    write_text(
        &first_backup.join("operation.json"),
        &serde_json::to_string_pretty(&json!({
            "version": 1,
            "operationId": "interrupted-operation",
            "status": "files_applied",
            "updatedAt": "2026-09-22T00:00:00Z",
            "error": null
        }))
        .unwrap(),
    );

    let mut rollout_value = read_first_jsonl(&rollout);
    rollout_value["payload"]["model_provider"] = json!("corrupted");
    let original_tail = fs::read_to_string(&rollout)
        .unwrap()
        .lines()
        .skip(1)
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(&rollout, format!("{rollout_value}\n{original_tail}\n")).unwrap();
    exec_batch(
        &db_path,
        "UPDATE threads SET model_provider = 'corrupted' WHERE id = 'thread-1';",
    );

    let second = fx.run_sync();

    assert_eq!(
        second.status,
        ProviderSyncStatus::Synced,
        "{}",
        second.message
    );
    assert!(!first_backup.exists());
    assert_eq!(read_first_rollout_provider(&rollout), "custom");
    assert_eq!(query_thread_provider(&db_path, "thread-1"), "custom");
}

#[test]
fn provider_sync_audit_is_read_only_and_reports_repair_plan() {
    let fx = CodexHomeFixture::with_provider("custom");
    let user_rollout = fx.write_structured_rollout(
        "sessions/2026/rollout-audit-user.jsonl",
        "old-provider",
        "thread-user",
        json!("vscode"),
    );
    fx.write_structured_rollout(
        "sessions/2026/rollout-audit-subagent.jsonl",
        "old-provider",
        "thread-subagent",
        json!({"subagent": {"thread_spawn": {"parent_thread_id": "thread-user"}}}),
    );
    write_text(&fx.path("sessions/2026/rollout-audit-empty.jsonl"), "");
    create_extended_threads_db(&fx.state_db());
    let lock_dir = fx.create_stale_lock();
    let original = fs::read_to_string(&user_rollout).unwrap();
    let original_mtime = fs::metadata(&user_rollout).unwrap().modified().unwrap();

    let audit = audit_provider_sync(Some(fx.home()), None).unwrap();

    assert_eq!(audit.scanned_session_files, 3);
    assert_eq!(audit.user_sessions, 1);
    assert_eq!(audit.subagent_sessions, 1);
    assert_eq!(audit.sqlite_rows_to_insert, 1);
    assert!(audit.stale_lock_detected);
    assert!(has_issue(&audit.issues, SessionAnomalyKind::EmptyFile));
    assert_eq!(fs::read_to_string(&user_rollout).unwrap(), original);
    assert_eq!(
        fs::metadata(&user_rollout).unwrap().modified().unwrap(),
        original_mtime
    );
    assert!(lock_dir.exists());
}
