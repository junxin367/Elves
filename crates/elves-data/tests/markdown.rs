mod common;

use common::{open_db, session, temp_state_and_rollout, write_text};
use elves_core::models::ExportStatus;
use elves_data::MarkdownExportService;
use std::path::Path;
use tempfile::tempdir;

fn create_codex_thread_db(path: &Path, rollout_path: &Path, thread_id: &str, title: &str) {
    let db = open_db(path);
    db.execute(
        "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, title TEXT, archived INTEGER, archived_at INTEGER)",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO threads (id, rollout_path, title, archived, archived_at) VALUES (?1, ?2, ?3, 0, NULL)",
        (thread_id, rollout_path.to_string_lossy().to_string(), title),
    )
    .unwrap();
}

fn create_automation_runs_db(path: &Path, thread_id: &str, title: &str) {
    let db = open_db(path);
    db.execute(
        "CREATE TABLE automation_runs (thread_id TEXT PRIMARY KEY, thread_title TEXT)",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO automation_runs (thread_id, thread_title) VALUES (?1, ?2)",
        (thread_id, title),
    )
    .unwrap();
}

#[test]
fn markdown_exporter_exports_messages_images_and_sanitized_filename() {
    let env = temp_state_and_rollout();
    env.write_rollout(concat!(
        "{\"type\":\"session_meta\",\"timestamp\":\"2026-05-10T13:00:00Z\"}\n",
        "{\"type\":\"response_item\",\"timestamp\":\"2026-05-10T13:12:06Z\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"Hello\"},{\"type\":\"input_image\",\"image_url\":\"data:image/png;base64,AAAA\"},{\"type\":\"input_image\",\"image_url\":\"https://example.com/image.png\"}]}}\n",
        "{\"type\":\"response_item\",\"timestamp\":\"2026-05-10T13:12:07Z\",\"payload\":{\"type\":\"message\",\"role\":\"developer\",\"content\":[{\"type\":\"input_text\",\"text\":\"ignore\"}]}}\n",
        "{\"type\":\"response_item\",\"timestamp\":\"not-a-timestamp\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"Hi there\"}]}}\n"
    ));
    create_codex_thread_db(
        &env.db_path,
        &env.rollout_path,
        "thread:1",
        "Bad<>:\"/\\|?* Title",
    );

    let result = MarkdownExportService::new(Some(&env.db_path))
        .export(&session("local:thread:1", "Ignored"));

    assert_eq!(result.status, ExportStatus::Exported);
    assert_eq!(result.session_id, "thread:1");
    assert_eq!(result.filename, Some("Bad Title-thread-1.md".to_string()));
    let markdown = result.markdown.unwrap();
    assert!(markdown.starts_with("# Bad<>:\"/\\|?* Title\n\n### User\n"));
    assert!(markdown.contains("Hello"));
    assert_eq!(markdown.matches("> Image attachment").count(), 2);
    assert!(markdown.contains("[Image link](<https://example.com/image.png>)"));
    assert!(!markdown.contains("data:image/png;base64"));
    assert!(markdown.contains("### Assistant\n\nHi there\n"));
    assert!(!markdown.contains("ignore"));
}

#[test]
fn markdown_exporter_exports_automation_run_by_discovering_rollout_file() {
    let tmp = tempdir().unwrap();
    let db_path = tmp.path().join(".codex").join("db").join("codex.sqlite");
    let rollout_path = tmp
        .path()
        .join(".codex")
        .join("sessions")
        .join("2026")
        .join("rollout-thread-123.jsonl");
    write_text(
        &rollout_path,
        concat!(
            "{\"type\":\"session_meta\",\"timestamp\":\"2026-05-10T13:00:00Z\",\"payload\":{\"id\":\"thread-123\",\"title\":\"Meta Title\"}}\n",
            "{\"type\":\"response_item\",\"timestamp\":\"2026-05-10T13:12:06Z\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"Hello from automation\"}]}}\n",
            "{\"type\":\"response_item\",\"timestamp\":\"2026-05-10T13:12:07Z\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"Automation reply\"}]}}\n",
        ),
    );
    create_automation_runs_db(&db_path, "thread-123", "Automation Title");

    let result =
        MarkdownExportService::new(Some(&db_path)).export(&session("thread-123", "Ignored"));

    assert_eq!(result.status, ExportStatus::Exported);
    assert_eq!(result.session_id, "thread-123");
    assert_eq!(
        result.filename,
        Some("Automation Title-thread-123.md".to_string())
    );
    let markdown = result.markdown.unwrap();
    assert!(markdown.starts_with("# Automation Title\n\n### User\n"));
    assert!(markdown.contains("Hello from automation"));
    assert!(markdown.contains("### Assistant\n"));
    assert!(markdown.contains("Automation reply"));
}

#[test]
fn markdown_exporter_searches_candidate_databases() {
    let tmp = tempdir().unwrap();
    let codex_home = tmp.path().join(".codex");
    let first_db_path = codex_home.join("sqlite").join("codex-dev.db");
    let second_db_path = codex_home.join("sqlite").join("state.db");
    let rollout_path = codex_home
        .join("sessions")
        .join("2026")
        .join("rollout-thread-456.jsonl");

    create_automation_runs_db(&first_db_path, "other-thread", "Other");
    create_automation_runs_db(&second_db_path, "thread-456", "Second DB");
    write_text(
        &rollout_path,
        concat!(
            "{\"type\":\"session_meta\",\"payload\":{\"id\":\"thread-456\"}}\n",
            "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"From second db\"}]}}\n",
        ),
    );

    let result = elves_data::export_markdown_from_paths(
        [first_db_path, second_db_path],
        &session("thread-456", "Ignored"),
    );

    assert_eq!(result.status, ExportStatus::Exported);
    assert_eq!(result.filename, Some("Second DB-thread-456.md".to_string()));
    assert!(result.markdown.unwrap().contains("From second db"));
}

#[test]
fn markdown_exporter_returns_failed_for_missing_or_empty_rollout() {
    let tmp = tempdir().unwrap();
    let missing_db = tmp.path().join("missing.sqlite");
    let missing_rollout = tmp.path().join("missing.jsonl");
    create_codex_thread_db(&missing_db, &missing_rollout, "t1", "Codex Thread");

    let result = MarkdownExportService::new(None::<&Path>).export(&session("t1", "Codex Thread"));
    assert_eq!(result.status, ExportStatus::Failed);

    let result =
        MarkdownExportService::new(Some(&missing_db)).export(&session("t1", "Codex Thread"));
    assert_eq!(result.status, ExportStatus::Failed);

    let empty_db = tmp.path().join("empty.sqlite");
    let empty_rollout = tmp.path().join("empty.jsonl");
    write_text(
        &empty_rollout,
        "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"developer\",\"content\":[{\"type\":\"input_text\",\"text\":\"ignore\"}]}}\n",
    );
    create_codex_thread_db(&empty_db, &empty_rollout, "t1", "Codex Thread");

    let result = MarkdownExportService::new(Some(&empty_db)).export(&session("t1", "Codex Thread"));

    assert_eq!(result.status, ExportStatus::Failed);
}
