//! `elves-core` 通用文件 I/O 锁容错与原子替换原语。
//!
//! 职责边界（用户要求 2026-12-23 明确与 `harness-exec` 加速执行器物理拆离）：
//! - 本模块属于存储与配置文件读写的**稳定性加固层**，不属于命令执行加速（`harness-exec`）；
//! - 专门抵御 Windows Defender 实时扫描或外部 CLI 并发刷新配置引发的瞬态共享锁冲突
//!   （Win32 错误码 `32` `ERROR_SHARING_VIOLATION` / `33` `ERROR_LOCK_VIOLATION` 及 `PermissionDenied`）；
//! - 采用 `[10, 25, 50, 100]ms` 短有界退避（总等待上限 `185ms`），非锁类错误（如 `NotFound`）零等待立即返回。

use std::path::Path;
use std::time::Duration;

/// 针对瞬态文件占用/共享锁（如 Windows Defender 扫描或外部 CLI 并发刷新配置）的有界退避间隔（总上限 185ms）。
const FILE_LOCK_RETRY_BACKOFF_MS: &[u64] = &[10, 25, 50, 100];

/// 判断 `std::io::Error` 是否表示文件被占用或锁定（Windows 共享/锁冲突错误码 `32` / `33`，或 `ErrorKind::PermissionDenied`）。
pub fn is_file_locked_error(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(32 | 33))
        || error.kind() == std::io::ErrorKind::PermissionDenied
}

/// 在命中 [`is_file_locked_error`] 时按短有界退避自动重试文件 I/O 操作；非锁类错误（如 `NotFound`）立即原样返回。
pub fn retry_on_file_locked<T>(mut op: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    let mut attempt = 0usize;
    loop {
        match op() {
            Ok(value) => return Ok(value),
            Err(error)
                if attempt < FILE_LOCK_RETRY_BACKOFF_MS.len() && is_file_locked_error(&error) =>
            {
                std::thread::sleep(Duration::from_millis(FILE_LOCK_RETRY_BACKOFF_MS[attempt]));
                attempt += 1;
            }
            Err(error) => return Err(error),
        }
    }
}

/// 读取文件完整字节并在遇到瞬态共享锁/占用错误时有界退避重试。
pub fn read_bytes_with_lock_retry(path: &Path) -> std::io::Result<Vec<u8>> {
    retry_on_file_locked(|| std::fs::read(path))
}

fn replace_file_once(temp_path: &Path, path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::Storage::FileSystem::{
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
        };
        use windows::core::PCWSTR;

        let source = temp_path
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>();
        let target = path
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>();
        unsafe {
            MoveFileExW(
                PCWSTR(source.as_ptr()),
                PCWSTR(target.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
            .map_err(|err| {
                let raw = err.code().0 as u32;
                if (raw & 0xFFFF_0000) == 0x8007_0000 {
                    std::io::Error::from_raw_os_error((raw & 0xFFFF) as i32)
                } else {
                    std::io::Error::other(err)
                }
            })
        }
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(temp_path, path)
    }
}

/// 原子替换目标文件（Windows 使用 `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)` 并保留原始 Win32 错误码），
/// 遇到瞬态共享锁或杀软占用时按有界退避自动重试。
pub fn replace_file_with_lock_retry(temp_path: &Path, path: &Path) -> std::io::Result<()> {
    retry_on_file_locked(|| replace_file_once(temp_path, path))
}

#[cfg(test)]
mod tests {
    use super::{read_bytes_with_lock_retry, replace_file_with_lock_retry, retry_on_file_locked};
    use std::io;

    #[test]
    fn retry_on_file_locked_recovers_transient_locks_and_stops_on_non_lock_errors() {
        let mut lock_attempts = 0usize;
        let value = retry_on_file_locked(|| {
            lock_attempts += 1;
            if lock_attempts < 3 {
                Err(io::Error::from_raw_os_error(32))
            } else {
                Ok(42usize)
            }
        })
        .unwrap();
        assert_eq!(value, 42);
        assert_eq!(lock_attempts, 3);

        let mut not_found_attempts = 0usize;
        let err = retry_on_file_locked::<()>(|| {
            not_found_attempts += 1;
            Err(io::Error::new(io::ErrorKind::NotFound, "missing"))
        })
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
        assert_eq!(not_found_attempts, 1);

        let mut exhausted_attempts = 0usize;
        let exhausted = retry_on_file_locked::<()>(|| {
            exhausted_attempts += 1;
            Err(io::Error::from_raw_os_error(33))
        })
        .unwrap_err();
        assert_eq!(exhausted.raw_os_error(), Some(33));
        assert_eq!(exhausted_attempts, 5);

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let dir = tempfile::tempdir().unwrap();
            let target = dir.path().join("config.json");
            std::fs::write(&target, br#"{"mode":"auto"}"#).unwrap();

            // 模拟外部进程或杀软短暂以独占 share_mode(0) 锁住文件并在 30ms 后释放
            let exclusive = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&target)
                .unwrap();
            let releaser = std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(30));
                drop(exclusive);
            });
            let bytes = read_bytes_with_lock_retry(&target).unwrap();
            releaser.join().unwrap();
            assert_eq!(bytes, br#"{"mode":"auto"}"#);

            let tmp = dir.path().join("config.json.tmp");
            std::fs::write(&tmp, br#"{"mode":"strict"}"#).unwrap();
            let exclusive_replace = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&target)
                .unwrap();
            let releaser_replace = std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(30));
                drop(exclusive_replace);
            });
            replace_file_with_lock_retry(&tmp, &target).unwrap();
            releaser_replace.join().unwrap();
            assert_eq!(std::fs::read(&target).unwrap(), br#"{"mode":"strict"}"#);
        }
    }
}
