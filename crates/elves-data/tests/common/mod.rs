#![allow(dead_code)]

use elves_core::models::SessionRef;
use rusqlite::Connection;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::{TempDir, tempdir};

pub struct TempThreadPaths {
    pub tmp: TempDir,
    pub db_path: PathBuf,
    pub rollout_path: PathBuf,
}

impl TempThreadPaths {
    pub fn write_rollout(&self, content: &str) {
        write_text(&self.rollout_path, content);
    }
}

pub fn session(id: &str, title: &str) -> SessionRef {
    SessionRef::new(id, title).unwrap()
}

pub fn temp_state_and_rollout() -> TempThreadPaths {
    let tmp = tempdir().unwrap();
    let db_path = tmp.path().join("state_5.sqlite");
    let rollout_path = tmp.path().join("rollout.jsonl");
    TempThreadPaths {
        tmp,
        db_path,
        rollout_path,
    }
}

pub fn write_text(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).unwrap();
        }
    }
    fs::write(path, content).unwrap();
}

pub fn write_jsonl(path: &Path, records: &[Value]) {
    let lines = records
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    write_text(path, &format!("{lines}\n"));
}

pub fn read_first_jsonl(path: &Path) -> Value {
    let text = fs::read_to_string(path).unwrap();
    serde_json::from_str(text.lines().next().unwrap()).unwrap()
}

pub fn open_db(path: &Path) -> Connection {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).unwrap();
        }
    }
    Connection::open(path).unwrap()
}

pub fn exec_batch(path: &Path, sql: &str) {
    let db = open_db(path);
    db.execute_batch(sql).unwrap();
}

pub fn query_i64(path: &Path, sql: &str) -> i64 {
    let db = Connection::open(path).unwrap();
    db.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap()
}

pub fn query_string(path: &Path, sql: &str) -> String {
    let db = Connection::open(path).unwrap();
    db.query_row(sql, [], |row| row.get::<_, String>(0))
        .unwrap()
}

pub fn query_strings(path: &Path, sql: &str, count: usize) -> Vec<String> {
    let db = Connection::open(path).unwrap();
    db.query_row(sql, [], |row| -> rusqlite::Result<Vec<String>> {
        (0..count).map(|idx| row.get::<_, String>(idx)).collect()
    })
    .unwrap()
}
