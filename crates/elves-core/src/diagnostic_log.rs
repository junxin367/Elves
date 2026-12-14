use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use fs2::FileExt;
use serde::Serialize;
use serde_json::{Value, json};

static LOG_SENDER: OnceLock<SyncSender<LogWrite>> = OnceLock::new();
static DROPPED_LOG_WRITES: AtomicU64 = AtomicU64::new(0);

/// 实例级诊断日志句柄：默认写入进程默认 `elves.log`，也可按实例独立指定落点，
/// 避免多个并发上下文或测试争抢进程级全局日志路径。
#[derive(Debug, Clone, Default)]
pub struct DiagnosticLogger {
    path: Arc<RwLock<Option<PathBuf>>>,
}

impl DiagnosticLogger {
    pub fn with_path(path: PathBuf) -> Self {
        Self {
            path: Arc::new(RwLock::new(Some(path))),
        }
    }

    pub fn set_path(&self, path: Option<PathBuf>) {
        *self
            .path
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = path;
    }

    pub fn configured_path(&self) -> Option<PathBuf> {
        self.path
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub fn path(&self) -> PathBuf {
        self.configured_path()
            .unwrap_or_else(crate::paths::default_diagnostic_log_path)
    }

    pub fn append(&self, event: &str, detail: impl Serialize) -> std::io::Result<()> {
        append_diagnostic_log_with_mode(self.configured_path(), event, detail, false)
    }

    pub fn append_sync(&self, event: &str, detail: impl Serialize) -> std::io::Result<()> {
        append_diagnostic_log_with_mode(self.configured_path(), event, detail, true)
    }
}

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

pub fn append_diagnostic_log(event: &str, detail: impl Serialize) -> std::io::Result<()> {
    append_diagnostic_log_with_mode(None, event, detail, false)
}

/// 安装 helper 写完即退出，必须同步写入结果，避免后台日志队列来不及落盘。
pub fn append_diagnostic_log_sync(event: &str, detail: impl Serialize) -> std::io::Result<()> {
    append_diagnostic_log_with_mode(None, event, detail, true)
}

fn append_diagnostic_log_with_mode(
    configured_path: Option<PathBuf>,
    event: &str,
    detail: impl Serialize,
    synchronous: bool,
) -> std::io::Result<()> {
    let explicit_path = configured_path.is_some();
    // 用户要求日志只反映真实运行：单元测试里伪造的发送失败、占用释放、宿主不可用等事件曾大量写进用户真实的
    // `elves.log`，被当成线上异常（2026-11-25 实测同一份日志里有十余个测试进程的记录）。
    // 测试可执行文件没有显式指定落点（实例注入 `DiagnosticLogger::with_path`、`set_app_state_dir_for_tests`、
    // `ELVES_STATE_DIR`）时不写默认状态目录；需要核对日志内容的测试仍指向自己的临时文件。
    if !explicit_path && crate::paths::skip_default_state_dir_for_unconfigured_test() {
        return Ok(());
    }
    let path = configured_path.unwrap_or_else(diagnostic_log_path);
    let detail = serde_json::to_value(detail).unwrap_or_else(|error| {
        json!({
            "serialization_error": error.to_string()
        })
    });
    let record = DiagnosticRecord {
        timestamp_ms: crate::now_ms(),
        pid: std::process::id(),
        event: event.to_string(),
        detail,
    };
    let line = serde_json::to_string(&record).unwrap_or_else(|error| {
        diagnostic_error_line("diagnostic_log.serialization_failed", &error)
    });
    let line = bound_diagnostic_line(event, line);

    if synchronous || explicit_path {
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
        timestamp_ms: crate::now_ms(),
        pid: std::process::id(),
        event: "diagnostic_log.dropped".to_string(),
        detail: json!({ "dropped": dropped }),
    };
    let line = serde_json::to_string(&record).unwrap_or_else(|_| {
        format!(
            r#"{{"timestamp_ms":{},"pid":{},"event":"diagnostic_log.dropped","detail":{{"dropped":{}}}}}"#,
            crate::now_ms(),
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
        timestamp_ms: crate::now_ms(),
        pid: std::process::id(),
        event: "diagnostic_log.entry_too_large".to_string(),
        detail: json!({
            "original_event": crate::truncate_to_utf8_byte_limit(event, 1024),
            "original_bytes": line.len()
        }),
    };
    serde_json::to_string(&record).unwrap_or_else(|_| {
        format!(
            r#"{{"timestamp_ms":{},"pid":{},"event":"diagnostic_log.entry_too_large","detail":{{"original_bytes":{}}}}}"#,
            crate::now_ms(),
            std::process::id(),
            line.len()
        )
    })
}

fn start_log_writer() -> SyncSender<LogWrite> {
    let (tx, rx) = mpsc::sync_channel::<LogWrite>(2048);
    std::thread::Builder::new()
        .name("elves-diagnostic-log".to_string())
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
                            writeln!(
                                file,
                                "{}",
                                diagnostic_error_line(
                                    "diagnostic_log.history_write_failed",
                                    &error
                                )
                            )?;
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
        writeln!(
            file,
            "{}",
            diagnostic_error_line("diagnostic_log.history_write_failed", &error)
        )?;
    }
    writeln!(file, "{line}")?;
    file.unlock()?;
    Ok(())
}

fn diagnostic_error_line(event: &str, error: &impl std::fmt::Display) -> String {
    json!({
        "timestamp_ms": crate::now_ms(),
        "pid": std::process::id(),
        "event": event,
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
    crate::paths::default_diagnostic_log_path()
}

#[cfg(test)]
mod tests {
    #[test]
    fn diagnostic_logger_routes_per_instance_and_updates_path_without_global_state() {
        let directory = tempfile::tempdir().unwrap();
        let first = directory.path().join("first.log");
        let second = directory.path().join("second.log");

        let logger = super::DiagnosticLogger::with_path(first.clone());
        let cloned = logger.clone();
        assert_eq!(logger.path(), first);
        logger.append("test.first", serde_json::json!({})).unwrap();
        assert!(
            std::fs::read_to_string(&first)
                .unwrap()
                .contains("test.first")
        );

        logger.set_path(Some(second.clone()));
        assert_eq!(cloned.path(), second);
        cloned.append("test.second", serde_json::json!({})).unwrap();
        assert!(
            std::fs::read_to_string(&second)
                .unwrap()
                .contains("test.second")
        );
        assert!(
            !std::fs::read_to_string(&first)
                .unwrap()
                .contains("test.second")
        );
    }

    #[test]
    fn diagnostic_loggers_isolate_concurrent_threads_without_serialization() {
        let directory = tempfile::tempdir().unwrap();
        let first = directory.path().join("thread-a.log");
        let second = directory.path().join("thread-b.log");
        let logger_a = super::DiagnosticLogger::with_path(first.clone());
        let logger_b = super::DiagnosticLogger::with_path(second.clone());

        let handle_a = std::thread::spawn(move || {
            logger_a
                .append("test.concurrent_a", serde_json::json!({ "from": "a" }))
                .unwrap();
        });
        let handle_b = std::thread::spawn(move || {
            logger_b
                .append("test.concurrent_b", serde_json::json!({ "from": "b" }))
                .unwrap();
        });
        handle_a.join().unwrap();
        handle_b.join().unwrap();

        let text_a = std::fs::read_to_string(&first).unwrap();
        let text_b = std::fs::read_to_string(&second).unwrap();
        assert!(text_a.contains("test.concurrent_a"));
        assert!(!text_a.contains("test.concurrent_b"));
        assert!(text_b.contains("test.concurrent_b"));
        assert!(!text_b.contains("test.concurrent_a"));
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
                crate::paths::is_cargo_test_executable(&path),
                expected,
                "{}",
                path.display()
            );
        }
        // 本测试进程自己必须被识别出来，否则 Cargo 改了产物布局后守卫会悄悄失效，测试又开始写用户真实日志。
        let current = std::env::current_exe().expect("current test executable");
        assert!(
            crate::paths::is_cargo_test_executable(&current),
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

    #[test]
    fn diagnostic_error_line_formats_serialization_and_history_write_failures() {
        let before = crate::now_ms();
        let serde_error = serde_json::from_str::<serde_json::Value>("{invalid").unwrap_err();
        let serialization_line =
            super::diagnostic_error_line("diagnostic_log.serialization_failed", &serde_error);
        let io_error = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "disk locked");
        let history_line =
            super::diagnostic_error_line("diagnostic_log.history_write_failed", &io_error);
        let after = crate::now_ms();

        for (line, expected_event, expected_message) in [
            (
                serialization_line,
                "diagnostic_log.serialization_failed",
                serde_error.to_string(),
            ),
            (
                history_line,
                "diagnostic_log.history_write_failed",
                io_error.to_string(),
            ),
        ] {
            assert!(!line.contains('\n'));
            let parsed: serde_json::Value =
                serde_json::from_str(&line).expect("diagnostic error line must be valid JSON");
            let timestamp_ms = parsed["timestamp_ms"].as_u64().expect("timestamp_ms u64");
            assert!(timestamp_ms >= before && timestamp_ms <= after);
            assert_eq!(parsed["pid"].as_u64(), Some(std::process::id() as u64));
            assert_eq!(parsed["event"].as_str(), Some(expected_event));
            assert_eq!(
                parsed["detail"]["message"].as_str(),
                Some(expected_message.as_str())
            );
        }
    }

    #[test]
    fn diagnostic_error_line_escapes_quotes_backslashes_and_newlines_as_single_json_line() {
        let raw_message = "failed at \"C:\\logs\\elves.log\"\nline 2\r\tdetail";
        let error = std::io::Error::other(raw_message);
        let line = super::diagnostic_error_line("diagnostic_log.history_write_failed", &error);

        assert!(!line.contains('\n'));
        assert!(!line.contains('\r'));
        let parsed: serde_json::Value =
            serde_json::from_str(&line).expect("escaped diagnostic error line must be valid JSON");
        assert_eq!(
            parsed["event"].as_str(),
            Some("diagnostic_log.history_write_failed")
        );
        assert_eq!(parsed["detail"]["message"].as_str(), Some(raw_message));
    }
}
