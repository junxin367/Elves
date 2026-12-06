use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

pub fn default_codex_home_dir() -> PathBuf {
    crate::codex_home::default_codex_home_dir()
}

pub fn codex_session_db_path() -> PathBuf {
    codex_session_db_path_from_home(&default_codex_home_dir())
}

pub fn codex_session_db_path_from_home(home: &Path) -> PathBuf {
    let paths = codex_session_db_paths_from_home(home);
    paths
        .iter()
        .find(|path| sqlite_has_table(path, "threads"))
        .cloned()
        .or_else(|| paths.into_iter().next())
        .unwrap_or_else(|| legacy_state_db_path(home))
}

pub fn codex_session_db_paths_from_home(home: &Path) -> Vec<PathBuf> {
    let mut paths = codex_sqlite_dir_session_dbs(home);
    for state_db in root_state_db_paths(home) {
        if !paths.iter().any(|path| path == &state_db) {
            paths.push(state_db);
        }
    }
    let legacy = legacy_state_db_path(home);
    if !paths.iter().any(|path| path == &legacy) {
        paths.push(legacy);
    }
    paths
}

pub fn codex_sqlite_sidecar_paths(db_path: &Path) -> [PathBuf; 3] {
    [
        db_path.to_path_buf(),
        PathBuf::from(format!("{}-wal", db_path.to_string_lossy())),
        PathBuf::from(format!("{}-shm", db_path.to_string_lossy())),
    ]
}

pub fn relative_to_codex_home(home: &Path, path: &Path) -> PathBuf {
    path.strip_prefix(home).unwrap_or(path).to_path_buf()
}

fn legacy_state_db_path(home: &Path) -> PathBuf {
    home.join("state_5.sqlite")
}

/// 扫描 CODEX_HOME 根目录下的 `state_<n>.sqlite`（按版本号倒序优先），
/// 避免 Codex 升级数据库文件名（如 `state_6.sqlite`）后硬编码 `state_5.sqlite` 导致统计与读取全空。
fn root_state_db_paths(home: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(home) else {
        return Vec::new();
    };
    let mut versioned: Vec<(u64, PathBuf)> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_file())
        .filter_map(|path| {
            let name = path.file_name()?.to_str()?;
            let ver_str = name.strip_prefix("state_")?.strip_suffix(".sqlite")?;
            if ver_str.is_empty() || !ver_str.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let version = ver_str.parse::<u64>().ok()?;
            Some((version, path))
        })
        .collect();
    versioned.sort_by(|(a_ver, a_path), (b_ver, b_path)| {
        b_ver.cmp(a_ver).then_with(|| a_path.cmp(b_path))
    });
    versioned.into_iter().map(|(_, path)| path).collect()
}

fn codex_sqlite_dir_session_dbs(home: &Path) -> Vec<PathBuf> {
    let sqlite_dir = home.join("sqlite");
    let Ok(entries) = fs::read_dir(sqlite_dir) else {
        return Vec::new();
    };
    let mut candidates = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_file())
        .filter(|path| is_sqlite_candidate(path))
        .filter(|path| has_session_table(path))
        .collect::<Vec<_>>();
    candidates.sort_by_key(|path| {
        (
            path.file_name()
                .map(|name| name != OsStr::new("codex-dev.db"))
                .unwrap_or(true),
            path.file_name().map(|name| name.to_os_string()),
        )
    });
    candidates
}

fn is_sqlite_candidate(path: &Path) -> bool {
    matches!(
        path.extension().and_then(OsStr::to_str),
        Some("db") | Some("sqlite") | Some("sqlite3")
    )
}

fn has_session_table(path: &Path) -> bool {
    ["threads", "automation_runs", "inbox_items"]
        .iter()
        .any(|table| sqlite_has_table(path, table))
}

fn sqlite_has_table(path: &Path, table: &str) -> bool {
    let Ok(db) = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return false;
    };
    // 防止 Codex app-server 写入 WAL/checkpoint 瞬间因默认 0ms 超时误判数据库缺表。
    let _ = db.busy_timeout(Duration::from_millis(100));
    db.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
        [table],
        |_| Ok(()),
    )
    .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_state_dbs_prefers_higher_version_over_legacy_state_5() {
        let dir = tempfile::tempdir().unwrap();
        let db5 = dir.path().join("state_5.sqlite");
        let db6 = dir.path().join("state_6.sqlite");
        for path in [&db5, &db6] {
            let db = Connection::open(path).unwrap();
            db.execute("CREATE TABLE threads (id TEXT PRIMARY KEY)", [])
                .unwrap();
        }
        let paths = codex_session_db_paths_from_home(dir.path());
        assert_eq!(paths.first(), Some(&db6));
        assert!(paths.contains(&db5));
        assert_eq!(codex_session_db_path_from_home(dir.path()), db6);
    }
}
