mod anthropic_images;
pub mod app_paths;
pub mod assets;
pub mod cache_expiry;
pub mod ccs_import;
pub mod cli_wrapper;
pub mod codex_home;
pub mod codex_sqlite;
pub mod compaction_cache;
pub mod debug_baseline;
pub mod desktop_launch;
pub mod diagnostic_log;
pub mod env_conflicts;
pub mod gateway;
pub mod http_client;
pub mod lan_proxy;
pub mod layered_compaction;
pub mod legacy_migration;
pub mod local_proxy_service;
mod log_limits;
pub mod model_capabilities;
pub mod model_catalog;
pub mod models;
pub mod paths;
pub mod ports;
pub mod process;
pub mod protocol_proxy;
pub mod protocol_server;
pub mod proxy;
pub mod proxy_log;
pub mod relay_config;
pub mod relay_rotation;
pub mod remote_ssh;
pub mod request_headers;
pub mod settings;
pub mod tool_runtime;
pub mod upstream_worktree;
pub mod version;
pub mod window_state;
#[cfg(windows)]
pub mod windows_integration;

use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

/// 返回当前 Unix 毫秒时间戳（`u64`，时钟早于纪元归 0，溢出饱和）。
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// 返回当前 Unix 毫秒时间戳（`i64`，时钟早于纪元归 0，溢出饱和）。
pub fn now_ms_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// 返回当前 Unix 秒级时间戳（`u64`，系统时间早于 `UNIX_EPOCH` 归 0）。
pub fn unix_now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 计算字节切片的 64 位小写 SHA-256 十六进制摘要。
pub fn sha256_hex(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}

/// 判断 `std::io::Error` 是否表示文件被占用或锁定（Windows 共享/锁冲突错误码 `32` / `33`，或 `ErrorKind::PermissionDenied`）。
pub fn is_file_locked_error(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(32 | 33))
        || error.kind() == std::io::ErrorKind::PermissionDenied
}

/// 读取路径对应文件或目录的修改时间（`SystemTime`）；元数据不可读或平台不支持修改时间时返回 `None`。
pub fn file_modified_time(path: &std::path::Path) -> Option<SystemTime> {
    std::fs::metadata(path)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
}

#[cfg(windows)]
pub fn windows_create_no_window() -> u32 {
    windows_integration::CREATE_NO_WINDOW
}

#[cfg(windows)]
pub fn windows_create_hidden_process() -> u32 {
    windows_integration::HIDDEN_PROCESS_FLAGS
}

#[cfg(not(windows))]
pub fn windows_create_hidden_process() -> u32 {
    0
}

#[cfg(windows)]
pub fn windows_activate_process_window(process_id: u32) -> bool {
    windows_integration::activate_process_window(process_id)
}

#[cfg(test)]
mod common_util_tests {
    use super::{
        file_modified_time, is_file_locked_error, now_ms, now_ms_i64, sha256_hex, unix_now_seconds,
    };
    use std::io;

    #[test]
    fn unix_now_seconds_returns_recent_epoch_seconds_matching_now_ms() {
        let ms_before = now_ms();
        let secs = unix_now_seconds();
        let ms_after = now_ms();
        assert!(secs > 1_700_000_000);
        assert!(secs.abs_diff(ms_before / 1000) <= 2);
        assert!(secs.abs_diff(ms_after / 1000) <= 2);
    }

    #[test]
    fn now_ms_and_sha256_hex_match_expected_contracts() {
        let u = now_ms();
        let i = now_ms_i64();
        assert!(u > 1_700_000_000_000);
        assert!(i > 1_700_000_000_000);
        assert_eq!(
            sha256_hex(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"hello"),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
    }

    #[test]
    fn is_file_locked_error_matches_sharing_lock_and_permission_denied() {
        assert!(is_file_locked_error(&io::Error::from_raw_os_error(32)));
        assert!(is_file_locked_error(&io::Error::from_raw_os_error(33)));
        assert!(is_file_locked_error(&io::Error::new(
            io::ErrorKind::PermissionDenied,
            "permission denied",
        )));
        assert!(!is_file_locked_error(&io::Error::from_raw_os_error(2)));
        assert!(!is_file_locked_error(&io::Error::from(
            io::ErrorKind::NotFound,
        )));
        assert!(!is_file_locked_error(&io::Error::from(
            io::ErrorKind::WouldBlock,
        )));
    }

    #[test]
    fn file_modified_time_returns_some_for_existing_file_and_none_for_missing_path() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("sample.txt");
        std::fs::write(&existing, b"hello").unwrap();
        let expected = std::fs::metadata(&existing).unwrap().modified().unwrap();

        assert_eq!(file_modified_time(&existing), Some(expected));
        assert_eq!(file_modified_time(&dir.path().join("missing.txt")), None);
    }
}
