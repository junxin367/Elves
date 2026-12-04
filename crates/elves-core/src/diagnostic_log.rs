use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use fs2::FileExt;
use serde::Serialize;
use serde_json::{Value, json};

static TEST_LOG_PATH: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
static TEST_LOG_SCOPE_LOCK: Mutex<()> = Mutex::new(());
static LOG_SENDER: OnceLock<SyncSender<LogWrite>> = OnceLock::new();
static DROPPED_LOG_WRITES: AtomicU64 = AtomicU64::new(0);

#[derive(Debug)]
struct LogWrite {
    path: PathBuf,
    line: String,
}

#[derive(Debug, Clone, Serialize)]
struct DiagnosticRecord {
    timestamp_ms: u64,
    pid: u32,
    event: String,
    detail: Value,
}

/// 是否是 Cargo 编译出的测试可执行文件：文件名形如 `<名称>-<16 位十六进制哈希>`，并位于以下两种产物布局之一：
/// - 旧布局 `target/<配置>/deps/<名称>-<哈希>`（本机 Rust 1.95 仍是这种）；
/// - 新布局 `target/<配置>/build/<包名>/<哈希>/out/<名称>-<哈希>`，哈希目录与文件名中的哈希相同。2026-11-29 main 推送的
///   测试工作流用最新稳定版 Rust 1.100.1，测试程序就在这里；只认旧布局时守卫失效，测试会重新写用户真实日志。
/// 只看路径形态，不依赖环境变量（Cargo 运行 `cargo run` 时也会设置同样的变量，无法区分）。
fn is_cargo_test_executable(path: &std::path::Path) -> bool {
    let Some(hash) = path
        .file_stem()
        .and_then(|name| name.to_str())
        .and_then(|name| name.rsplit_once('-'))
        .map(|(_, hash)| hash)
        .filter(|hash| hash.len() == 16 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
    else {
        return false;
    };
    let mut directories = path.ancestors().skip(1).map(|directory| {
        directory
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("")
    });
    match directories.next() {
        Some("deps") => true,
        Some("out") => {
            directories.next() == Some(hash)
                && directories
                    .next()
                    .is_some_and(|package| !package.is_empty())
                && directories.next() == Some("build")
        }
        _ => false,
    }
}

/// 用户要求日志只反映真实运行：单元测试里伪造的发送失败、占用释放、宿主不可用等事件曾大量写进用户真实的
/// `codex-elves.log`，被当成线上异常（2026-11-25 实测同一份日志里有十余个测试进程的记录）。
/// 测试可执行文件没有显式指定落点（`set_diagnostic_log_path_for_tests`、`set_app_state_dir_for_tests`、
/// `ELVES_STATE_DIR`）时不写默认状态目录；需要核对日志内容的测试仍然指向自己的临时文件。
fn skip_unconfigured_test_write() -> bool {
    static TEST_EXECUTABLE: OnceLock<bool> = OnceLock::new();
    let test_executable = *TEST_EXECUTABLE
        .get_or_init(|| std::env::current_exe().is_ok_and(|path| is_cargo_test_executable(&path)));
    test_executable && !test_log_path_is_active() && !crate::paths::state_dir_redirected()
}

pub fn append_diagnostic_log(event: &str, detail: impl Serialize) -> std::io::Result<()> {
    append_diagnostic_log_with_mode(event, detail, false)
}

/// 安装 helper 写完即退出，必须同步写入结果，避免后台日志队列来不及落盘。
pub fn append_diagnostic_log_sync(event: &str, detail: impl Serialize) -> std::io::Result<()> {
    append_diagnostic_log_with_mode(event, detail, true)
}

fn append_diagnostic_log_with_mode(
    event: &str,
    detail: impl Serialize,
    synchronous: bool,
) -> std::io::Result<()> {
    if skip_unconfigured_test_write() {
        return Ok(());
    }
    let path = diagnostic_log_path();
    let detail = serde_json::to_value(detail).unwrap_or_else(|error| {
        json!({
            "serialization_error": error.to_string()
        })
    });
    let record = DiagnosticRecord {
        timestamp_ms: now_ms(),
        pid: std::process::id(),
        event: event.to_string(),
        detail,
    };
    let line = serde_json::to_string(&record).unwrap_or_else(|error| {
        json!({
            "timestamp_ms": now_ms(),
            "pid": std::process::id(),
            "event": "diagnostic_log.serialization_failed",
            "detail": {
                "message": error.to_string()
            }
        })
        .to_string()
    });
    let line = bound_diagnostic_line(event, line);

    if synchronous || test_log_path_is_active() {
        return write_log_line(&path, &line);
    }

    enqueue_log_write(LogWrite { path, line })
}

fn enqueue_log_write(write: LogWrite) -> std::io::Result<()> {
    let sender = LOG_SENDER.get_or_init(start_log_writer);
    let path = write.path.clone();
    match sender.try_send(write) {
        Ok(()) => {
            flush_dropped_log_count(sender, &path);
            Ok(())
        }
        Err(TrySendError::Full(_)) => {
            DROPPED_LOG_WRITES.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }
        Err(TrySendError::Disconnected(write)) => {
            write_log_line(&write.path, &write.line)?;
            let dropped = DROPPED_LOG_WRITES.swap(0, Ordering::Relaxed);
            if dropped > 0 {
                let dropped_write = dropped_log_write(&write.path, dropped);
                write_log_line(&dropped_write.path, &dropped_write.line)?;
            }
            Ok(())
        }
    }
}

fn flush_dropped_log_count(sender: &SyncSender<LogWrite>, path: &PathBuf) {
    let dropped = DROPPED_LOG_WRITES.swap(0, Ordering::Relaxed);
    if dropped == 0 {
        return;
    }
    let write = dropped_log_write(path, dropped);
    match sender.try_send(write) {
        Ok(()) => {}
        Err(TrySendError::Full(_)) => {
            DROPPED_LOG_WRITES.fetch_add(dropped + 1, Ordering::Relaxed);
        }
        Err(TrySendError::Disconnected(write)) => {
            let _ = write_log_line(&write.path, &write.line);
        }
    }
}

fn dropped_log_write(path: &PathBuf, dropped: u64) -> LogWrite {
    let record = DiagnosticRecord {
        timestamp_ms: now_ms(),
        pid: std::process::id(),
        event: "diagnostic_log.dropped".to_string(),
        detail: json!({ "dropped": dropped }),
    };
    let line = serde_json::to_string(&record).unwrap_or_else(|_| {
        format!(
            r#"{{"timestamp_ms":{},"pid":{},"event":"diagnostic_log.dropped","detail":{{"dropped":{}}}}}"#,
            now_ms(),
            std::process::id(),
            dropped
        )
    });
    LogWrite {
        path: path.clone(),
        line,
    }
}

fn bound_diagnostic_line(event: &str, line: String) -> String {
    if line.len() as u64 + 1 <= crate::log_limits::MAX_LOG_FILE_BYTES {
        return line;
    }

    let record = DiagnosticRecord {
        timestamp_ms: now_ms(),
        pid: std::process::id(),
        event: "diagnostic_log.entry_too_large".to_string(),
        detail: json!({
            "original_event": truncate_for_diagnostic_summary(event, 1024),
            "original_bytes": line.len()
        }),
    };
    serde_json::to_string(&record).unwrap_or_else(|_| {
        format!(
            r#"{{"timestamp_ms":{},"pid":{},"event":"diagnostic_log.entry_too_large","detail":{{"original_bytes":{}}}}}"#,
            now_ms(),
            std::process::id(),
            line.len()
        )
    })
}

fn truncate_for_diagnostic_summary(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }

    let mut end = max_bytes.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

fn start_log_writer() -> SyncSender<LogWrite> {
    let (tx, rx) = mpsc::sync_channel::<LogWrite>(2048);
    std::thread::Builder::new()
        .name("codex-elves-diagnostic-log".to_string())
        .spawn(move || {
            let mut current_path: Option<PathBuf> = None;
            let mut current_file: Option<std::io::BufWriter<std::fs::File>> = None;
            loop {
                let write = match rx.recv_timeout(Duration::from_millis(250)) {
                    Ok(write) => Some(write),
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        if let Some(file) = current_file.as_mut() {
                            let _ = file.flush();
                        }
                        None
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                };
                let Some(write) = write else {
                    continue;
                };
                let mut batch = vec![write];
                while batch.len() < 64 {
                    match rx.try_recv() {
                        Ok(write) => batch.push(write),
                        Err(mpsc::TryRecvError::Empty) => break,
                        Err(mpsc::TryRecvError::Disconnected) => break,
                    }
                }
                let mut index = 0;
                while index < batch.len() {
                    let path = batch[index].path.clone();
                    let end = batch[index..]
                        .iter()
                        .position(|write| write.path != path)
                        .map_or(batch.len(), |offset| index + offset);
                    if current_path.as_ref() != Some(&path) {
                        if let Some(file) = current_file.as_mut() {
                            let _ = file.flush();
                        }
                        current_file = open_log_file(&path).ok().map(std::io::BufWriter::new);
                        current_path = Some(path);
                    }
                    let Some(file) = current_file.as_mut() else {
                        index = end;
                        continue;
                    };
                    let result = (|| -> std::io::Result<()> {
                        file.flush()?;
                        lock_log_file(file.get_mut())?;
                        let incoming_bytes = batch[index..end]
                            .iter()
                            .map(|write| write.line.len() as u64 + 1)
                            .sum();
                        if let Some(error) = crate::log_limits::rotate_if_append_would_exceed(
                            file.get_mut(),
                            &batch[index].path,
                            incoming_bytes,
                        )? {
                            writeln!(file, "{}", rotation_failed_line(&error))?;
                        }
                        for write in &batch[index..end] {
                            writeln!(file, "{}", write.line)?;
                        }
                        file.flush()?;
                        file.get_mut().unlock()?;
                        Ok(())
                    })();
                    if result.is_err() {
                        let _ = file.get_mut().unlock();
                        current_file = None;
                        current_path = None;
                    }
                    index = end;
                }
            }
            if let Some(file) = current_file.as_mut() {
                let _ = file.flush();
            }
        })
        .ok();
    tx
}

fn write_log_line(path: &PathBuf, line: &str) -> std::io::Result<()> {
    let mut file = open_log_file(path)?;
    lock_log_file(&file)?;
    if let Some(error) =
        crate::log_limits::rotate_if_append_would_exceed(&mut file, path, line.len() as u64 + 1)?
    {
        writeln!(file, "{}", rotation_failed_line(&error))?;
    }
    writeln!(file, "{line}")?;
    file.unlock()?;
    Ok(())
}

fn rotation_failed_line(error: &std::io::Error) -> String {
    json!({
        "timestamp_ms": now_ms(),
        "pid": std::process::id(),
        "event": "diagnostic_log.history_write_failed",
        "detail": { "message": error.to_string() }
    })
    .to_string()
}

fn lock_log_file(file: &std::fs::File) -> std::io::Result<()> {
    let mut last_error = None;
    for _ in 0..500 {
        match file.try_lock_exclusive() {
            Ok(()) => return Ok(()),
            Err(error) => {
                last_error = Some(error);
                std::thread::sleep(Duration::from_millis(2));
            }
        }
    }
    Err(last_error.unwrap_or_else(|| std::io::Error::other("diagnostic log lock failed")))
}

fn open_log_file(path: &PathBuf) -> std::io::Result<std::fs::File> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(path)?;
    Ok(file)
}

pub fn diagnostic_log_path() -> PathBuf {
    if let Some(lock) = TEST_LOG_PATH.get() {
        let guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(path) = &*guard {
            return path.clone();
        }
    }
    crate::paths::default_diagnostic_log_path()
}

fn test_log_path_is_active() -> bool {
    TEST_LOG_PATH
        .get()
        .and_then(|lock| {
            lock.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .as_ref()
                .map(|_| ())
        })
        .is_some()
}

#[doc(hidden)]
pub fn set_diagnostic_log_path_for_tests(path: Option<PathBuf>) {
    let lock = TEST_LOG_PATH.get_or_init(|| Mutex::new(None));
    *lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = path;
}

/// 测试修改进程级日志路径时必须持有同一把锁，panic 后也恢复默认路径并允许后续测试继续。
#[doc(hidden)]
pub struct TestDiagnosticLogGuard {
    _lock: MutexGuard<'static, ()>,
}

#[doc(hidden)]
pub fn test_log_guard(path: PathBuf) -> TestDiagnosticLogGuard {
    let guard = TEST_LOG_SCOPE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    set_diagnostic_log_path_for_tests(Some(path));
    TestDiagnosticLogGuard { _lock: guard }
}

impl TestDiagnosticLogGuard {
    /// 同一测试切到不可写路径等场景时继续持锁，不能释放后再改变全局日志落点。
    pub fn set_path(&mut self, path: PathBuf) {
        set_diagnostic_log_path_for_tests(Some(path));
    }
}

impl Drop for TestDiagnosticLogGuard {
    fn drop(&mut self) {
        set_diagnostic_log_path_for_tests(None);
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    #[test]
    fn diagnostic_path_guard_restores_default_after_panic_and_recovers_poison() {
        let directory = tempfile::tempdir().unwrap();
        let first = directory.path().join("first.log");
        let failure = std::panic::catch_unwind(|| {
            let _guard = super::test_log_guard(first.clone());
            assert_eq!(super::diagnostic_log_path(), first);
            panic!("intentional diagnostic guard unwind");
        });
        assert!(failure.is_err());
        {
            let _lock = super::TEST_LOG_SCOPE_LOCK
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert!(!super::test_log_path_is_active());
        }
        let second = directory.path().join("second.log");
        let mut guard = super::test_log_guard(second.clone());
        super::append_diagnostic_log("test.after_panic", serde_json::json!({})).unwrap();
        assert!(
            std::fs::read_to_string(&second)
                .unwrap()
                .contains("test.after_panic")
        );
        guard.set_path(first.clone());
        assert_eq!(super::diagnostic_log_path(), first);
    }

    #[test]
    fn diagnostic_path_guard_serializes_concurrent_path_changes() {
        let directory = tempfile::tempdir().unwrap();
        let first = directory.path().join("first.log");
        let second = directory.path().join("second.log");
        let guard = super::test_log_guard(first.clone());
        let (entered, received) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            let _guard = super::test_log_guard(second.clone());
            entered.send(super::diagnostic_log_path()).unwrap();
            assert_eq!(super::diagnostic_log_path(), second);
        });
        assert!(
            received
                .recv_timeout(std::time::Duration::from_millis(30))
                .is_err()
        );
        assert_eq!(super::diagnostic_log_path(), first);
        drop(guard);
        assert!(
            received
                .recv_timeout(std::time::Duration::from_secs(2))
                .is_ok()
        );
        thread.join().unwrap();
    }

    #[test]
    fn only_cargo_test_executables_skip_the_default_diagnostic_log() {
        use std::path::{Path, PathBuf};
        let build = |directory: &[&str], file: &str| -> PathBuf {
            directory
                .iter()
                .fold(PathBuf::from("target"), |path, part| path.join(part))
                .join(file)
        };
        for (path, expected) in [
            (
                build(&["debug", "deps"], "elves_harness-5de0ffce51a6dcf8.exe"),
                true,
            ),
            (
                build(&["release", "deps"], "protocol_proxy-0123456789abcdef"),
                true,
            ),
            // 新版 Cargo 产物布局：build/<包名>/<哈希>/out/，哈希目录须与文件名哈希一致。
            (
                build(
                    &["debug", "build", "elves-core", "245b699619d6b9ff", "out"],
                    "elves_core-245b699619d6b9ff.exe",
                ),
                true,
            ),
            (
                build(
                    &["debug", "build", "elves-core", "0123456789abcdef", "out"],
                    "elves_core-245b699619d6b9ff.exe",
                ),
                false,
            ),
            (
                build(
                    &["debug", "elves-core", "245b699619d6b9ff", "out"],
                    "elves_core-245b699619d6b9ff.exe",
                ),
                false,
            ),
            (
                build(
                    &["debug", "build", "elves-core", "245b699619d6b9ff", "out"],
                    "helper-tool.exe",
                ),
                false,
            ),
            // 正式程序、没有哈希、哈希位数或字符不对、不在 deps 目录下的同名文件都必须照常写日志。
            (build(&["release"], "elves.exe"), false),
            (build(&["debug", "deps"], "elves-harness.exe"), false),
            (
                build(&["debug", "deps"], "elves_harness-5de0ffce51a6dcf.exe"),
                false,
            ),
            (
                build(&["debug", "deps"], "elves_harness-5de0ffce51a6dcfg.exe"),
                false,
            ),
            (
                build(&["debug"], "elves_harness-5de0ffce51a6dcf8.exe"),
                false,
            ),
            (Path::new("Elves").join("elves-0123456789abcdef.exe"), false),
        ] {
            assert_eq!(
                super::is_cargo_test_executable(&path),
                expected,
                "{}",
                path.display()
            );
        }
        // 本测试进程自己必须被识别出来，否则 Cargo 改了产物布局后守卫会悄悄失效，测试又开始写用户真实日志。
        let current = std::env::current_exe().expect("current test executable");
        assert!(
            super::is_cargo_test_executable(&current),
            "{}",
            current.display()
        );
    }

    #[test]
    fn write_log_line_keeps_history_when_append_would_exceed_limit() {
        let directory = tempfile::tempdir().expect("log directory");
        let path = directory.path().join("diagnostic.log");
        let seed = |fill: u8| {
            std::fs::write(
                &path,
                vec![fill; crate::log_limits::MAX_LOG_FILE_BYTES as usize - 2],
            )
            .expect("seed full diagnostic log");
        };
        // 另一进程长期持有的句柄：轮转后它必须仍写进当前日志，而不是历史文件。
        seed(b'a');
        let held = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .expect("long-lived writer");
        super::write_log_line(&path, "first").expect("rotate once");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "first\n");
        std::io::Write::write_all(&mut &held, b"held\n").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "first\nheld\n");

        let first_byte = |index| {
            std::fs::read(crate::log_limits::history_path(&path, index)).expect("history file")[0]
        };
        assert_eq!(first_byte(1), b'a');
        for fill in [b'b', b'c'] {
            seed(fill);
            super::write_log_line(&path, "next").expect("rotate again");
        }
        // 只保留最近两份历史，不留下临时副本。
        assert_eq!((first_byte(1), first_byte(2)), (b'c', b'b'));
        assert!(!crate::log_limits::history_path(&path, 0).exists());
        assert!(!crate::log_limits::history_path(&path, 3).exists());
    }

    #[test]
    fn oversized_diagnostic_entry_is_replaced_with_small_summary() {
        let line = "x".repeat(crate::log_limits::MAX_LOG_FILE_BYTES as usize + 1);
        let bounded = super::bound_diagnostic_line("renderer.large_payload", line);

        assert!(bounded.len() as u64 + 1 <= crate::log_limits::MAX_LOG_FILE_BYTES);
        assert!(bounded.contains("diagnostic_log.entry_too_large"));
        assert!(bounded.contains("renderer.large_payload"));
    }
}
