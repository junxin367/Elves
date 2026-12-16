//! 定期内存观测。
//!
//! 用户要求（2026-11-29）先补内存观测：实测 Harness 后台连续运行约 17.5 小时后工作集 968 MB、私有内存 1.3 GB，
//! 但无法区分各模块占用。监控循环在启动约 1 分钟后写第一条 `harness.memory_usage` 诊断，之后每 10 分钟一条，
//! 用来判断 Claude 会话正文是否值得改成按需载入、回执精简后的实际效果等。
//! 只记录进程内存计数、各模块条目数和状态文件大小；不得写入会话内容、回执结果、密钥或设备名称。

use std::path::Path;
use std::time::Duration;

use serde_json::{Map, Value, json};

/// 首条记录的延迟：避开启动加载与首次重连，对照加载完成后的基线。
pub(crate) const FIRST_REPORT_DELAY: Duration = Duration::from_secs(60);
/// 之后两次记录的间隔；每条约 1 KB，一天约 144 条，不会明显增加诊断日志轮换频率。
pub(crate) const REPORT_INTERVAL: Duration = Duration::from_secs(10 * 60);

/// 观测的状态文件（相对状态目录），只取大小。目录按其中文件大小合计。
const STATE_FILES: &[&str] = &[
    "harness.db",
    "harness.db-journal",
    "session-store.db",
    "session-store.db-wal",
    "claude-public-model-prices.json",
];
const STATE_DIRECTORIES: &[&str] = &["claude-session-turns", "antigravity-session-turns"];

/// 当前进程的内存计数（字节）；取不到时为 null，诊断照常写出其余字段。
pub(crate) fn process_memory() -> Value {
    platform::process_memory().unwrap_or(Value::Null)
}

/// 状态文件与正文目录的磁盘大小（字节）；不存在的项不写出。
pub(crate) fn state_file_sizes(state_dir: &Path) -> Value {
    let mut sizes = Map::new();
    for name in STATE_FILES {
        if let Ok(metadata) = std::fs::metadata(state_dir.join(name)) {
            sizes.insert((*name).to_owned(), json!(metadata.len()));
        }
    }
    for name in STATE_DIRECTORIES {
        let Ok(entries) = std::fs::read_dir(state_dir.join(name)) else {
            continue;
        };
        let (files, bytes) = entries
            .filter_map(Result::ok)
            .filter_map(|entry| entry.metadata().ok())
            .filter(std::fs::Metadata::is_file)
            .fold((0u64, 0u64), |(files, bytes), metadata| {
                (files + 1, bytes + metadata.len())
            });
        sizes.insert((*name).to_owned(), json!({"files":files,"bytes":bytes}));
    }
    Value::Object(sizes)
}

#[cfg(windows)]
mod platform {
    use serde_json::{Value, json};
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows::Win32::System::Threading::GetCurrentProcess;

    pub(super) fn process_memory() -> Option<Value> {
        let mut counters = PROCESS_MEMORY_COUNTERS_EX {
            cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
            ..Default::default()
        };
        // GetCurrentProcess 返回伪句柄，不需要关闭；EX 结构以首字段 cb 声明长度，API 据此填写 PrivateUsage。
        unsafe {
            GetProcessMemoryInfo(
                GetCurrentProcess(),
                (&mut counters as *mut PROCESS_MEMORY_COUNTERS_EX)
                    .cast::<PROCESS_MEMORY_COUNTERS>(),
                counters.cb,
            )
        }
        .ok()?;
        Some(json!({
            "workingSetBytes":counters.WorkingSetSize,
            "peakWorkingSetBytes":counters.PeakWorkingSetSize,
            "privateBytes":counters.PrivateUsage,
            "peakPagefileBytes":counters.PeakPagefileUsage,
        }))
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use serde_json::{Map, Value};

    pub(super) fn process_memory() -> Option<Value> {
        let status = std::fs::read_to_string("/proc/self/status").ok()?;
        let mut memory = Map::new();
        for (field, key) in [
            ("VmRSS:", "workingSetBytes"),
            ("VmHWM:", "peakWorkingSetBytes"),
            ("RssAnon:", "privateBytes"),
        ] {
            let kib = status
                .lines()
                .find_map(|line| line.strip_prefix(field))
                .and_then(|rest| rest.trim().strip_suffix("kB"))
                .and_then(|value| value.trim().parse::<u64>().ok());
            if let Some(kib) = kib {
                memory.insert(key.to_owned(), Value::from(kib * 1024));
            }
        }
        (!memory.is_empty()).then_some(Value::Object(memory))
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
mod platform {
    pub(super) fn process_memory() -> Option<serde_json::Value> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn process_memory_reports_nonzero_working_set_and_private_bytes() {
        let memory = process_memory();
        assert!(
            memory["workingSetBytes"]
                .as_u64()
                .is_some_and(|bytes| bytes > 0)
        );
        assert!(
            memory["privateBytes"]
                .as_u64()
                .is_some_and(|bytes| bytes > 0)
        );
    }

    #[cfg(not(any(windows, target_os = "linux")))]
    #[test]
    fn process_memory_returns_null_when_platform_unsupported() {
        assert!(process_memory().is_null());
    }

    #[test]
    fn state_file_sizes_only_list_existing_files_and_sum_directories() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(directory.path().join("harness.db"), b"{}").unwrap();
        let turns = directory.path().join("claude-session-turns");
        std::fs::create_dir(&turns).unwrap();
        std::fs::write(turns.join("a.json"), b"[1]").unwrap();
        std::fs::write(turns.join("b.json"), b"[1,2]").unwrap();
        let sizes = state_file_sizes(directory.path());
        assert_eq!(sizes["harness.db"], json!(2));
        assert_eq!(sizes["claude-session-turns"], json!({"files":2,"bytes":8}));
        assert!(sizes.get("harness.db-journal").is_none());
        assert!(sizes.get("antigravity-session-turns").is_none());
    }
}
