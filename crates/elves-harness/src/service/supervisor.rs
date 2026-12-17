use std::sync::Arc;

use super::*;

// 同一桌面客户端所有窗口共用，只有通过本机引导或完成受控恢复的进程可被监督。
static BOUND: Mutex<Option<Arc<BoundService>>> = Mutex::new(None);

pub(super) struct BoundService {
    endpoint: Endpoint,
    #[cfg(windows)]
    process: std::os::windows::io::OwnedHandle,
    since: Instant,
}

impl BoundService {
    pub(super) fn new(endpoint: Endpoint) -> Option<Self> {
        #[cfg(windows)]
        let process = {
            use std::os::windows::io::{FromRawHandle, OwnedHandle};
            use windows::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE};
            // 保留原进程句柄，不用 HTTP 失败或可复用的 PID 推断退出；无查询权限时不接管。
            let handle =
                unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, endpoint.process_id) }.ok()?;
            unsafe { OwnedHandle::from_raw_handle(handle.0) }
        };
        Some(Self {
            endpoint,
            #[cfg(windows)]
            process,
            since: Instant::now(),
        })
    }

    pub(super) fn exited(&self) -> bool {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
            use windows::Win32::System::Threading::WaitForSingleObject;
            unsafe { WaitForSingleObject(HANDLE(self.process.as_raw_handle()), 0) == WAIT_OBJECT_0 }
        }
        #[cfg(unix)]
        {
            let Ok(pid) = i32::try_from(self.endpoint.process_id) else {
                return false;
            };
            // kill(pid, 0) 不发送信号；EPERM 或其他未知错误不能视为退出。
            unsafe {
                libc::kill(pid, 0) == -1
                    && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
            }
        }
    }

    pub(super) fn can_restart(&self, directory: &Path, running: bool) -> bool {
        if !running || !self.exited() || !directory.is_dir() {
            return false;
        }
        let Ok(Some(_lock)) = acquire_service_lock(directory) else {
            return false;
        };
        // 正常关停会删除端点。文件消失、换代、协议不同或无法读取均不能当作崩溃。
        matches!(load_endpoint(directory), Ok(Some(current)) if current == self.endpoint)
    }
}

pub(super) fn observe(directory: &Path, endpoint: Endpoint) -> bool {
    let mut slot = BOUND.lock().unwrap_or_else(|e| e.into_inner());
    // 引导响应可能晚于下一轮启动。只接受当前状态目录里的同一端点，不能用迟到的 PID 或令牌覆盖新绑定。
    if !matches!(load_endpoint(directory), Ok(Some(current)) if current == endpoint) {
        return false;
    }
    if slot
        .as_ref()
        .is_some_and(|bound| bound.endpoint == endpoint)
    {
        return true;
    }
    let Some(bound) = BoundService::new(endpoint) else {
        return false;
    };
    *slot = Some(Arc::new(bound));
    true
}

fn attached() -> bool {
    #[cfg(windows)]
    let state = owned_service_job_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    #[cfg(not(windows))]
    let state = owned_unix_service_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    !state.detached && !state.relaunch_detached
}

// 连崩只自动拉起三次，间隔逐次拉长；新进程连续运行一分钟才恢复预算。
const RESTART_DELAYS: [u64; 3] = [1, 3, 10];
const STABLE: Duration = Duration::from_secs(60);

#[derive(Default)]
struct Budget {
    attempts: usize,
    lost_at: Option<Instant>,
    last_attempt: Option<Instant>,
}

impl Budget {
    fn attempted(&mut self, finished: Instant) {
        // 退避从本次尝试结束算起；30 秒启动超时不能吃掉下一次等待，也不为退出交接中取消的尝试计数。
        self.last_attempt = Some(finished);
        self.attempts += 1;
    }

    fn ready(&mut self, now: Instant, exited: bool, uptime: Duration) -> bool {
        if !exited {
            self.lost_at = None;
            self.last_attempt = None;
            if uptime >= STABLE {
                self.attempts = 0;
            }
            return false;
        }
        let lost = *self.lost_at.get_or_insert(now);
        RESTART_DELAYS.get(self.attempts).is_some_and(|seconds| {
            now.duration_since(self.last_attempt.unwrap_or(lost)) >= Duration::from_secs(*seconds)
        })
    }
}

/// 由原生客户端在单实例门禁后启动一次，不能由 WebView 探活、业务实例或代理触发。
pub async fn supervise_desktop_service(running: impl Fn() -> bool) {
    let directory = crate::paths::default_app_state_dir();
    let mut budget = Budget::default();
    while running() {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let Some(bound) = BOUND.lock().unwrap_or_else(|e| e.into_inner()).clone() else {
            continue;
        };
        if !budget.ready(Instant::now(), bound.exited(), bound.since.elapsed()) {
            continue;
        }
        let _starting = START_SERVICE.lock().await;
        if !bound.can_restart(&directory, running() && attached()) {
            continue;
        }
        // 与首次启动共用隐藏启动及 Job 归属，但绝不进入升级停服或终止旧进程路径。
        let started = Instant::now();
        let result = match service_command() {
            Ok(command) if running() && attached() => {
                start_or_wait(&directory, Some(command)).await
            }
            Ok(_) => continue,
            Err(error) => Err(error),
        };
        budget.attempted(Instant::now());
        let recovered = result.is_ok_and(|endpoint| observe(&directory, endpoint));
        let _ = elves_core::diagnostic_log::append_diagnostic_log(
            "harness.process_recovery",
            json!({
                "reason": "process_exit", "attempt": budget.attempts, "recovered": recovered,
                "elapsedMs": started.elapsed().as_millis(),
                "exhausted": !recovered && budget.attempts == RESTART_DELAYS.len()
            }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_bootstrap_must_not_replace_a_new_binding() {
        let directory = tempfile::tempdir().unwrap();
        let endpoint = Endpoint {
            protocol_version: PROTOCOL_VERSION,
            process_id: std::process::id(),
            port: 1,
            token: "a".repeat(64),
        };
        let mut old = endpoint.clone();
        old.token = "b".repeat(64);
        std::fs::write(
            directory.path().join(ENDPOINT_FILE),
            serde_json::to_vec(&endpoint).unwrap(),
        )
        .unwrap();
        assert!(observe(directory.path(), endpoint.clone()));
        assert!(!observe(directory.path(), old));
        let slot = BOUND.lock().unwrap().take();
        assert!(slot.is_some_and(|bound| bound.endpoint == endpoint));
    }

    #[test]
    fn slow_startup_failure_still_observes_the_next_backoff() {
        let mut budget = Budget::default();
        let now = Instant::now();
        assert!(!budget.ready(now, true, Duration::ZERO));
        let start = now + Duration::from_secs(1);
        assert!(budget.ready(start, true, Duration::ZERO));
        let failed = start + STARTUP_TIMEOUT;
        budget.attempted(failed);
        assert!(!budget.ready(failed, true, Duration::ZERO));
        assert!(budget.ready(failed + Duration::from_secs(3), true, Duration::ZERO));
    }

    #[test]
    fn crash_loop_stops_until_a_stable_service_is_observed() {
        let mut budget = Budget::default();
        let mut now = Instant::now();
        for seconds in RESTART_DELAYS {
            assert!(!budget.ready(now, true, STABLE));
            now += Duration::from_secs(seconds);
            assert!(budget.ready(now, true, STABLE));
            budget.attempted(now);
            assert!(!budget.ready(now, false, Duration::from_secs(2)));
        }
        assert!(!budget.ready(now, true, STABLE));
        now += STABLE;
        assert!(!budget.ready(now, true, STABLE));
        assert!(!budget.ready(now, false, STABLE));
        assert!(!budget.ready(now, true, STABLE));
        assert!(budget.ready(now + Duration::from_secs(1), true, STABLE));
    }
}
