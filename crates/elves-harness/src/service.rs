use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::path::Path;
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::Context;
use axum::extract::{DefaultBodyLimit, Path as RoutePath, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::routing::{get, post};
use axum::{Json, Router};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

mod supervisor;
pub use supervisor::supervise_desktop_service;

static START_SERVICE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const ENDPOINT_FILE: &str = "harness-service.json";
const LOCK_FILE: &str = "harness-service.lock";
// 协议 13 新增本机 /admin/diagnostics 只读巡检与受控单会话在线维护模式；新客户端必须更换旧后台。
const PROTOCOL_VERSION: u32 = 13;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(60);
const STAGED_ORPHAN_INITIAL_DELAY: Duration = Duration::from_secs(90);
const STAGED_ORPHAN_SWEEP_INTERVAL: Duration = Duration::from_secs(6 * 3600);
const STAGED_ORPHAN_SHUTDOWN_WAIT: Duration = Duration::from_secs(5);
#[cfg(windows)]
struct ProcessJob(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
#[derive(Default)]
struct OwnedServiceJobState {
    job: Option<ProcessJob>,
    /// 标记安装器或重启交接已提交解绑：即使 `--harness-service` 仍处于启动窗口期，
    /// 新创建的 Job 写入全局状态时也会立刻清除 `KILL_ON_JOB_CLOSE`，避免客户端退出时误杀服务端。
    detached: bool,
    /// 标记切换 AI 远程调试重开界面期间已临时清除 `KILL_ON_JOB_CLOSE`，但仍保留 Job 句柄；
    /// 若拉起新客户端进程失败，可无损恢复 `KILL_ON_JOB_CLOSE`，避免丢失后台归属权。
    relaunch_detached: bool,
}

#[cfg(windows)]
impl OwnedServiceJobState {
    fn owns(&self) -> bool {
        self.job.is_some()
    }

    fn can_adopt(&self) -> bool {
        !self.detached && !self.relaunch_detached && self.job.is_none()
    }

    fn register(&mut self, job: ProcessJob) {
        if self.detached || self.relaunch_detached {
            if let Err(error) = clear_job_kill_on_close(&job) {
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "harness.detach_service_job_failed",
                    json!({ "phase": "register_after_detach", "error": format!("{error:#}") }),
                );
                // 极罕见清除失败时保留 Job 句柄，避免立刻 drop 触发误杀。
                self.job = Some(job);
            } else {
                drop(job);
            }
            return;
        }
        self.job = Some(job);
    }

    fn adopt_if_unowned(&mut self, job: ProcessJob) {
        if !self.can_adopt() {
            if let Err(error) = clear_job_kill_on_close(&job) {
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "harness.adopt_service_job_cleanup_failed",
                    json!({ "error": format!("{error:#}") }),
                );
                // 若清除失败且尚未持有 Job，则保留句柄防止误杀；若已持有则遗忘句柄避免立即回收。
                if self.job.is_none() {
                    self.job = Some(job);
                } else {
                    std::mem::forget(job);
                }
            } else {
                drop(job);
            }
            return;
        }
        self.job = Some(job);
    }

    fn take_on_startup_failure(&mut self) -> Option<ProcessJob> {
        if self.detached || self.relaunch_detached {
            None
        } else {
            self.job.take()
        }
    }

    fn detach(&mut self) -> bool {
        let Some(job) = self.job.take() else {
            self.detached = true;
            self.relaunch_detached = false;
            return true;
        };
        if self.relaunch_detached {
            self.detached = true;
            self.relaunch_detached = false;
            drop(job);
            return true;
        }
        match clear_job_kill_on_close(&job) {
            Ok(()) => {
                self.detached = true;
                self.relaunch_detached = false;
                drop(job);
                true
            }
            Err(error) => {
                self.job = Some(job);
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "harness.detach_service_job_failed",
                    json!({ "error": format!("{error:#}") }),
                );
                false
            }
        }
    }

    fn prepare_relaunch_detach(&mut self) -> bool {
        if self.detached || self.relaunch_detached {
            return true;
        }
        let Some(job) = self.job.as_ref() else {
            self.relaunch_detached = true;
            return true;
        };
        match clear_job_kill_on_close(job) {
            Ok(()) => {
                self.relaunch_detached = true;
                true
            }
            Err(error) => {
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "harness.detach_service_job_failed",
                    json!({ "phase": "relaunch_prepare", "error": format!("{error:#}") }),
                );
                false
            }
        }
    }

    fn rollback_relaunch_detach(&mut self) {
        if !self.relaunch_detached || self.detached {
            return;
        }
        if let Some(job) = self.job.as_ref()
            && let Err(error) = set_job_kill_on_close(job, true)
        {
            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                "harness.restore_service_job_failed",
                json!({ "phase": "relaunch_rollback", "error": format!("{error:#}") }),
            );
        }
        self.relaunch_detached = false;
    }

    fn commit_relaunch_detach(&mut self) {
        self.detached = true;
        self.relaunch_detached = false;
        drop(self.job.take());
    }
}

#[cfg(windows)]
static OWNED_SERVICE_JOB: OnceLock<Mutex<OwnedServiceJobState>> = OnceLock::new();
/// 非 Windows（macOS / Linux）下记录当前客户端拉起或接管的 `--harness-service` 归属状态，
/// 结合进程身份指纹（启动时间 + 可执行路径）与解绑标记防止 PID 复用误判、锁竞争误接管及退出竞态。
#[cfg(any(not(windows), test))]
#[derive(Debug, Default)]
struct OwnedUnixServiceState {
    pid: Option<u32>,
    identity: Option<(u64, std::path::PathBuf)>,
    detached: bool,
    relaunch_detached: bool,
}

#[cfg(any(not(windows), test))]
impl OwnedUnixServiceState {
    fn can_claim(&self) -> bool {
        !self.detached && !self.relaunch_detached
    }

    fn register_spawned(
        &mut self,
        pid: u32,
        identity: Option<(u64, std::path::PathBuf)>,
        self_pid: u32,
    ) -> bool {
        if !self.can_claim() || pid == 0 || pid == self_pid {
            return false;
        }
        self.pid = Some(pid);
        self.identity = identity;
        true
    }

    fn adopt_running(
        &mut self,
        pid: u32,
        identity: Option<(u64, std::path::PathBuf)>,
        self_pid: u32,
        current_owned_alive: bool,
    ) -> bool {
        if !self.can_claim() || pid == 0 || pid == self_pid {
            return false;
        }
        if self.pid.is_some() && current_owned_alive {
            return false;
        }
        self.pid = Some(pid);
        self.identity = identity;
        true
    }

    fn clear_if_matches(&mut self, expected_pid: Option<u32>) {
        match expected_pid {
            Some(pid) if pid != 0 => {
                if self.pid == Some(pid) {
                    self.pid = None;
                    self.identity = None;
                }
            }
            _ => {
                self.pid = None;
                self.identity = None;
            }
        }
    }

    fn clear_stale_if_unchanged(
        &mut self,
        pid: u32,
        expected_identity: &Option<(u64, std::path::PathBuf)>,
    ) {
        if self.pid == Some(pid) && &self.identity == expected_identity {
            self.pid = None;
            self.identity = None;
        }
    }

    fn detach(&mut self) -> bool {
        self.pid = None;
        self.identity = None;
        self.detached = true;
        self.relaunch_detached = false;
        true
    }

    fn prepare_relaunch_detach(&mut self) -> bool {
        if !self.detached {
            self.relaunch_detached = true;
        }
        true
    }

    fn rollback_relaunch_detach(&mut self) {
        if !self.detached {
            self.relaunch_detached = false;
        }
    }

    fn commit_relaunch_detach(&mut self) {
        self.pid = None;
        self.identity = None;
        self.detached = true;
        self.relaunch_detached = false;
    }

    fn snapshot_for_verification(
        &self,
        self_pid: u32,
    ) -> Option<(u32, Option<(u64, std::path::PathBuf)>)> {
        if self.detached || self.relaunch_detached {
            return None;
        }
        let pid = self.pid?;
        if pid == 0 || pid == self_pid {
            return None;
        }
        Some((pid, self.identity.clone()))
    }

    fn verify_identity_match(
        recorded_identity: &Option<(u64, std::path::PathBuf)>,
        live_identity: Option<&(u64, std::path::PathBuf)>,
    ) -> bool {
        match (recorded_identity.as_ref(), live_identity) {
            (Some(expected), Some(actual)) => expected == actual,
            (Some(_), None) => false,
            (None, Some(_)) => true,
            (None, None) => false,
        }
    }
}

/// 非 Windows 下守护尚未就绪的 `--harness-service` 子进程：
/// 若启动轮询中途报错、超时或异步 Future 被取消，Drop 时自动终止并 `wait()` 回收，杜绝孤儿和僵尸进程。
#[cfg(any(not(windows), test))]
struct StartupOwnedPidGuard {
    child: Option<std::process::Child>,
}

#[cfg(any(not(windows), test))]
impl StartupOwnedPidGuard {
    fn new(child: Option<std::process::Child>) -> Self {
        Self { child }
    }

    #[cfg(not(windows))]
    fn child_mut(&mut self) -> Option<&mut std::process::Child> {
        self.child.as_mut()
    }

    fn take_child(&mut self) -> Option<std::process::Child> {
        self.child.take()
    }
}

#[cfg(any(not(windows), test))]
impl Drop for StartupOwnedPidGuard {
    fn drop(&mut self) {
        if let Some(mut spawned) = self.child.take()
            && matches!(spawned.try_wait(), Ok(None) | Err(_))
        {
            #[cfg(not(windows))]
            {
                let pid = spawned.id();
                let _ = elves_core::process::send_unix_signal(pid, "TERM");
                let deadline = Instant::now() + Duration::from_millis(300);
                while Instant::now() < deadline {
                    if matches!(spawned.try_wait(), Ok(Some(_))) {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
            }
            let _ = spawned.kill();
            let _ = spawned.wait();
        }
    }
}

#[cfg(not(windows))]
static OWNED_UNIX_SERVICE: OnceLock<Mutex<OwnedUnixServiceState>> = OnceLock::new();
static SERVICE_EXECUTABLE: OnceLock<std::path::PathBuf> = OnceLock::new();

#[cfg(not(windows))]
fn owned_unix_service_slot() -> &'static Mutex<OwnedUnixServiceState> {
    OWNED_UNIX_SERVICE.get_or_init(|| Mutex::new(OwnedUnixServiceState::default()))
}

#[cfg(not(windows))]
fn unix_pid_matches_recorded(
    pid: u32,
    recorded_identity: &Option<(u64, std::path::PathBuf)>,
) -> bool {
    if pid == 0 || pid == std::process::id() || !elves_core::process::process_id_is_running(pid) {
        return false;
    }
    let live_identity = elves_core::process::process_identity(pid);
    OwnedUnixServiceState::verify_identity_match(recorded_identity, live_identity.as_ref())
}

#[cfg(not(windows))]
fn register_owned_unix_service_pid(pid: u32) {
    let self_pid = std::process::id();
    if pid == 0 || pid == self_pid {
        return;
    }
    // 锁外采集启动时间与可执行路径指纹，避免持全局互斥锁执行外部 `ps` 查询。
    let identity = elves_core::process::process_identity(pid);
    owned_unix_service_slot()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .register_spawned(pid, identity, self_pid);
}

#[cfg(not(windows))]
fn adopt_running_service_pid(pid: u32) {
    let self_pid = std::process::id();
    if pid == 0 || pid == self_pid {
        return;
    }
    let existing = {
        let guard = owned_unix_service_slot()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if !guard.can_claim() {
            return;
        }
        guard
            .pid
            .map(|current_pid| (current_pid, guard.identity.clone()))
    };
    let current_alive = existing
        .as_ref()
        .is_some_and(|(current_pid, current_identity)| {
            unix_pid_matches_recorded(*current_pid, current_identity)
        });
    if current_alive {
        return;
    }
    let identity = elves_core::process::process_identity(pid);
    let mut guard = owned_unix_service_slot()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let changed_concurrently = guard.pid != existing.as_ref().map(|(current_pid, _)| *current_pid);
    guard.adopt_running(pid, identity, self_pid, changed_concurrently);
}

#[cfg(not(windows))]
fn clear_owned_service_pid(expected_pid: Option<u32>) {
    owned_unix_service_slot()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clear_if_matches(expected_pid);
}

/// 将已就绪的 Unix 子进程移交轻量后台 reaper 线程阻塞 `wait()`，
/// 及时回收退出后的 `<defunct>` 僵尸进程，防止 `kill -0` 误判存活导致退出卡满 15 秒超时。
#[cfg(not(windows))]
fn spawn_child_reaper(mut child: std::process::Child) {
    let pid = child.id();
    if let Err(error) = std::thread::Builder::new()
        .name(format!("elves-harness-reaper-{pid}"))
        .spawn(move || {
            let _ = child.wait();
            clear_owned_service_pid(Some(pid));
        })
    {
        let _ = elves_core::diagnostic_log::append_diagnostic_log(
            "harness.reaper_thread_spawn_failed",
            json!({ "servicePid": pid, "error": error.to_string() }),
        );
    }
}

#[cfg(windows)]
fn owned_service_job_slot() -> &'static Mutex<OwnedServiceJobState> {
    OWNED_SERVICE_JOB.get_or_init(|| Mutex::new(OwnedServiceJobState::default()))
}

pub fn set_service_executable(path: std::path::PathBuf) {
    let _ = SERVICE_EXECUTABLE.set(path);
}

pub(crate) fn service_executable() -> Option<std::path::PathBuf> {
    SERVICE_EXECUTABLE.get().cloned()
}

pub fn owns_service() -> bool {
    #[cfg(windows)]
    {
        OWNED_SERVICE_JOB.get().is_some_and(|slot| {
            slot.lock()
                .unwrap_or_else(|error| error.into_inner())
                .owns()
        })
    }
    #[cfg(not(windows))]
    {
        let Some(slot) = OWNED_UNIX_SERVICE.get() else {
            return false;
        };
        let self_pid = std::process::id();
        let snapshot = slot
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .snapshot_for_verification(self_pid);
        let Some((pid, recorded_identity)) = snapshot else {
            return false;
        };
        if unix_pid_matches_recorded(pid, &recorded_identity) {
            true
        } else {
            slot.lock()
                .unwrap_or_else(|error| error.into_inner())
                .clear_stale_if_unchanged(pid, &recorded_identity);
            false
        }
    }
}

/// 解除本客户端对 `--harness-service` 的 `KILL_ON_JOB_CLOSE` 强回收绑定。
/// 用户要求（2026-12-01）：安装和卸载必须先关闭 Harness 客户端，再优雅关闭服务端，避免客户端界面先变成连接失败；
/// 正常运行时客户端仍持有 `OWNED_SERVICE_JOB` 防止崩溃留孤儿，仅在收到安装器先关客户端指令时解除绑定后再退出客户端进程。
#[cfg(not(windows))]
pub fn stop_owned_unix_service_fallback() -> bool {
    let Some(slot) = OWNED_UNIX_SERVICE.get() else {
        return true;
    };
    let self_pid = std::process::id();
    let snapshot = slot
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .snapshot_for_verification(self_pid);
    let Some((pid, recorded_identity)) = snapshot else {
        return true;
    };
    let expected_fp = recorded_identity.as_ref().map(|(fp, _)| *fp);
    let outcome = elves_core::process::terminate_unix_process_gracefully(
        pid,
        expected_fp,
        Duration::from_secs(3),
    );
    let stopped = matches!(
        outcome,
        elves_core::process::UnixTerminateOutcome::AlreadyExited
            | elves_core::process::UnixTerminateOutcome::TerminatedGracefully
            | elves_core::process::UnixTerminateOutcome::KilledAfterTimeout
            | elves_core::process::UnixTerminateOutcome::IdentityMismatch
    );
    if stopped {
        slot.lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear_stale_if_unchanged(pid, &recorded_identity);
    }
    stopped
}

pub fn detach_owned_service_job() -> bool {
    #[cfg(windows)]
    {
        owned_service_job_slot()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .detach()
    }
    #[cfg(not(windows))]
    {
        owned_unix_service_slot()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .detach()
    }
}

/// 切换 AI 远程调试重开界面前，可逆地清除 `KILL_ON_JOB_CLOSE` 但保留原 Job 句柄；
/// 若后续新进程拉起失败，可经 `rollback_relaunch_service_detach` 恢复绑定，成功后再提交释放。
pub fn prepare_relaunch_service_detach() -> bool {
    #[cfg(windows)]
    {
        owned_service_job_slot()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .prepare_relaunch_detach()
    }
    #[cfg(not(windows))]
    {
        owned_unix_service_slot()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .prepare_relaunch_detach()
    }
}

pub fn rollback_relaunch_service_detach() {
    #[cfg(windows)]
    {
        owned_service_job_slot()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .rollback_relaunch_detach();
    }
    #[cfg(not(windows))]
    {
        owned_unix_service_slot()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .rollback_relaunch_detach();
    }
}

pub fn commit_relaunch_service_detach() {
    #[cfg(windows)]
    {
        owned_service_job_slot()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .commit_relaunch_detach();
    }
    #[cfg(not(windows))]
    {
        owned_unix_service_slot()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .commit_relaunch_detach();
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientShutdownReport {
    pub closed_managers: Vec<u32>,
    pub closed_clients: Vec<u32>,
    pub hidden_legacy_clients: Vec<u32>,
    pub still_running_clients: Vec<u32>,
    pub elevation_required: bool,
    pub access_denied_pids: Vec<u32>,
}

impl ClientShutdownReport {
    /// 当检测到高权限运行中的 `elves.exe` / `elves-manager.exe` 导致普通权限安装器无法关闭时，
    /// `--stop-clients` 返回此退出码（对应 Win32 `ERROR_ELEVATION_REQUIRED = 740`），
    /// 指示 NSIS 在停止服务端前触发按需 UAC 提权。
    pub const ELEVATION_REQUIRED_EXIT_CODE: i32 = 740;

    pub fn summary_lines(&self) -> Vec<String> {
        let mut lines = Vec::new();
        if self.elevation_required || !self.access_denied_pids.is_empty() {
            if self.access_denied_pids.is_empty() {
                lines.push(
                    "检测到高权限运行中的 Elves 进程，需要管理员权限后才能继续安全关闭".to_owned(),
                );
            } else {
                lines.push(format!(
                    "检测到高权限运行中的 Elves 进程（PID {}），需要管理员权限后才能继续安全关闭",
                    join_pids(&self.access_denied_pids)
                ));
            }
        }
        if !self.closed_clients.is_empty() {
            lines.push(format!(
                "已先关闭 {} 个 Elves 客户端进程（PID {}）",
                self.closed_clients.len(),
                join_pids(&self.closed_clients)
            ));
        }
        if !self.closed_managers.is_empty() {
            lines.push(format!(
                "已先关闭 {} 个代理管理器进程（PID {}）",
                self.closed_managers.len(),
                join_pids(&self.closed_managers)
            ));
        }
        if !self.hidden_legacy_clients.is_empty() {
            lines.push(format!(
                "已先关闭旧版 Elves 客户端窗口（PID {}），待服务端停止后一并结束进程",
                join_pids(&self.hidden_legacy_clients)
            ));
        }
        if !self.still_running_clients.is_empty() {
            lines.push(format!(
                "以下客户端进程未在等待时间内退出（PID {}），将在停服后由安装程序兜底清理",
                join_pids(&self.still_running_clients)
            ));
        }
        if lines.is_empty() {
            lines.push("未发现正在运行的 Elves 客户端窗口".to_owned());
        }
        lines
    }
}

fn join_pids(pids: &[u32]) -> String {
    pids.iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join("、")
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ClientProcessCandidate {
    process_id: u32,
    parent_process_id: u32,
    exe_file: String,
    command_line: Option<String>,
    thread_count: u32,
    access_denied: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ClientShutdownTarget {
    process_id: u32,
    owns_live_harness_service: bool,
    confirmed_non_service: bool,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct ClientShutdownPlan {
    managers: Vec<u32>,
    clients: Vec<ClientShutdownTarget>,
    access_denied_pids: Vec<u32>,
}

const NON_CLIENT_ELVES_FLAGS: &[&str] = &[
    "--harness-service",
    elves_core::local_proxy_service::PROXY_SERVICE_ARG,
    crate::CLAUDE_HOST_ARG,
    crate::AGY_STATUSLINE_SINK_ARG,
    crate::CODEX_TIMING_HOOK_ARG,
    crate::MANAGED_HOOK_EXEC_ARG,
    "--prepare-shutdown",
    "--install-harness-upgrade",
    "--stop-clients",
    "--stop-remaining-elves",
    "--launch-unelevated",
];

fn command_line_has_flag(command_line: &str, flag: &str) -> bool {
    elves_core::command_line_tokens(command_line)
        .iter()
        .skip(1)
        .any(|token| {
            token == flag
                || token
                    .strip_prefix(flag)
                    .is_some_and(|rest| rest.starts_with('='))
        })
}

/// 区分运行中的 Elves 客户端进程与后台服务进程（`--harness-service`、`--proxy-service`、安装 helper）。
/// 绝不匹配其他无关程序；
/// 同时排除由 `elves-manager.exe --proxy-service` 承载的独立代理服务进程，留待停服后统一清理；
/// 追踪当前权限下因 `ERROR_ACCESS_DENIED` 无法访问或关闭的高权限进程，供安装器触发按需提权。
fn classify_installer_client_targets(
    current_process_id: u32,
    known_harness_service_pids: &HashSet<u32>,
    known_proxy_service_pids: &HashSet<u32>,
    processes: impl IntoIterator<Item = ClientProcessCandidate>,
) -> ClientShutdownPlan {
    let candidates: Vec<_> = processes
        .into_iter()
        .filter(|process| {
            process.process_id != current_process_id
                && process.thread_count > 0
                && ELVES_PROCESS_NAMES.contains(&process.exe_file.to_ascii_lowercase().as_str())
        })
        .collect();

    let mut live_harness_service_parent_pids = HashSet::new();
    let mut non_client_pids = HashSet::new();
    let mut access_denied_pids = Vec::new();

    for process in &candidates {
        if process.access_denied {
            access_denied_pids.push(process.process_id);
        }
        let is_manager = process.exe_file.eq_ignore_ascii_case("elves-manager.exe");
        let is_elves = process.exe_file.eq_ignore_ascii_case("elves.exe");
        if is_elves {
            let is_harness_service = known_harness_service_pids.contains(&process.process_id)
                || process
                    .command_line
                    .as_deref()
                    .is_some_and(|cmd| command_line_has_flag(cmd, "--harness-service"));
            if is_harness_service {
                non_client_pids.insert(process.process_id);
                if process.parent_process_id > 0 {
                    live_harness_service_parent_pids.insert(process.parent_process_id);
                }
                continue;
            }
        }
        if is_elves || is_manager {
            let is_background_service = known_proxy_service_pids.contains(&process.process_id)
                || process.command_line.as_deref().is_some_and(|cmd| {
                    NON_CLIENT_ELVES_FLAGS
                        .iter()
                        .any(|flag| command_line_has_flag(cmd, flag))
                });
            if is_background_service {
                non_client_pids.insert(process.process_id);
            }
        }
    }

    let mut plan = ClientShutdownPlan {
        access_denied_pids,
        ..ClientShutdownPlan::default()
    };
    for process in candidates {
        if non_client_pids.contains(&process.process_id) {
            continue;
        }
        if process.exe_file.eq_ignore_ascii_case("elves-manager.exe") {
            plan.managers.push(process.process_id);
        } else if process.exe_file.eq_ignore_ascii_case("elves.exe") {
            plan.clients.push(ClientShutdownTarget {
                process_id: process.process_id,
                owns_live_harness_service: live_harness_service_parent_pids
                    .contains(&process.process_id),
                confirmed_non_service: process.command_line.is_some(),
            });
        }
    }
    plan
}

#[cfg(any(windows, test))]
fn should_skip_other_session(current_session: Option<u32>, process_session: Option<u32>) -> bool {
    matches!(
        (current_session, process_session),
        (Some(current), Some(other)) if current != other
    )
}

#[cfg(windows)]
const INSTALLER_CLOSE_TOKEN_MIN_REMAINING: Duration = Duration::from_secs(5);

#[cfg(windows)]
fn ensure_fresh_installer_close_token(
    directory: &Path,
    slot: &mut Option<elves_core::windows_integration::InstallerCloseTokenGuard>,
    min_remaining: Duration,
) -> u32 {
    use elves_core::windows_integration::InstallerCloseTokenGuard;

    match slot.as_mut() {
        Some(guard) if !guard.needs_refresh(min_remaining) => guard.nonce(),
        Some(guard) => match guard.refresh() {
            Ok(nonce) => nonce,
            Err(error) => {
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "harness.installer_close_token_failed",
                    json!({ "phase": "refresh", "error": format!("{error:#}") }),
                );
                guard.nonce()
            }
        },
        None => match InstallerCloseTokenGuard::create_in(directory) {
            Ok(guard) => {
                let nonce = guard.nonce();
                *slot = Some(guard);
                nonce
            }
            Err(error) => {
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "harness.installer_close_token_failed",
                    json!({ "phase": "create", "error": format!("{error:#}") }),
                );
                0
            }
        },
    }
}

#[cfg(windows)]
fn record_access_denied(report: &mut ClientShutdownReport, pid: u32) {
    report.elevation_required = true;
    if !report.access_denied_pids.contains(&pid) {
        report.access_denied_pids.push(pid);
    }
}

/// 安装器关闭单个客户端或代理管理器进程：按需先等待优雅退出并隐藏可见窗口，
/// 超时或直接强杀时调用 `terminate_process_status` 并等待 2 秒确认退出；
/// 遇到权限不足记入 `report.access_denied_pids`，强杀后仍存活记入 `report.still_running_clients`，
/// 成功关闭返回 `true` 供调用方写入对应的已关闭列表。
#[cfg(windows)]
fn terminate_installer_target(
    report: &mut ClientShutdownReport,
    pid: u32,
    graceful_wait: Option<Duration>,
    hide_before_kill: bool,
) -> bool {
    if let Some(wait) = graceful_wait
        && elves_core::windows_integration::wait_for_process_exit(pid, wait)
    {
        return true;
    }
    if hide_before_kill {
        let _ = elves_core::windows_integration::hide_visible_process_windows(pid);
    }
    if elves_core::windows_integration::terminate_process_status(pid)
        == elves_core::windows_integration::ProcessAccessStatus::AccessDenied
    {
        record_access_denied(report, pid);
        return false;
    }
    if elves_core::windows_integration::wait_for_process_exit(pid, Duration::from_secs(2)) {
        true
    } else {
        report.still_running_clients.push(pid);
        false
    }
}

/// 安装或卸载阶段先关闭运行中的 Elves 桌面客户端与代理管理器，保留 `--harness-service` 给后续
/// `--prepare-shutdown` 执行优雅停服，防止服务端先断开导致客户端页面显示连接失败。
pub fn stop_clients_for_installer() -> ClientShutdownReport {
    #[cfg(not(windows))]
    {
        ClientShutdownReport::default()
    }
    #[cfg(windows)]
    {
        use elves_core::windows_integration::{
            InstallerCloseRequestStatus, ProcessAccessStatus, ProcessCommandLineStatus,
        };

        let directory = crate::paths::default_app_state_dir();
        let mut known_harness_service_pids = HashSet::new();
        if let Ok(Some(endpoint)) = load_endpoint_any(&directory) {
            known_harness_service_pids.insert(endpoint.process_id);
        }
        let mut known_proxy_service_pids = HashSet::new();
        if let Some(proxy_state) = elves_core::local_proxy_service::read_runtime_state() {
            known_proxy_service_pids.insert(proxy_state.process_id);
        }

        let current_pid = std::process::id();
        let snapshot = elves_core::windows_integration::enumerate_processes();
        let session_map = elves_core::windows_integration::enumerate_process_sessions();
        let current_session =
            elves_core::windows_integration::resolve_process_session_id(current_pid, &session_map);
        let candidates = snapshot.into_iter().filter_map(|process| {
            if process.process_id == current_pid
                || process.thread_count == 0
                || !ELVES_PROCESS_NAMES.contains(&process.exe_file.to_ascii_lowercase().as_str())
            {
                return None;
            }
            // 使用 NtQuerySystemInformation 提供的全系统会话映射精确跳过其他 Windows 登录会话进程，
            // 避免 ProcessIdToSessionId 因跨用户 ERROR_ACCESS_DENIED 返回 None 而误触发 740 提权；
            // 当前会话内的异账户高权限进程会话号与 current_session 一致，仍保留以触发 740。
            let process_session = elves_core::windows_integration::resolve_process_session_id(
                process.process_id,
                &session_map,
            );
            if should_skip_other_session(current_session, process_session) {
                return None;
            }
            let mut access_denied = matches!(
                elves_core::windows_integration::can_terminate_process(process.process_id),
                ProcessAccessStatus::AccessDenied
            );
            let command_line =
                match elves_core::windows_integration::query_process_command_line_status(
                    process.process_id,
                ) {
                    ProcessCommandLineStatus::Ok(cmd) => Some(cmd),
                    ProcessCommandLineStatus::AccessDenied => {
                        access_denied = true;
                        None
                    }
                    ProcessCommandLineStatus::Unavailable => None,
                };
            Some(ClientProcessCandidate {
                process_id: process.process_id,
                parent_process_id: process.parent_process_id,
                exe_file: process.exe_file,
                command_line,
                thread_count: process.thread_count,
                access_denied,
            })
        });

        let plan = classify_installer_client_targets(
            current_pid,
            &known_harness_service_pids,
            &known_proxy_service_pids,
            candidates,
        );
        let mut report = ClientShutdownReport::default();

        // 预扫描即发现当前会话存在权限不足的高权限 Elves 进程时，直接上报需提权，
        // 绝不在无法关闭高权限客户端的情况下提前停止服务端或关闭部分界面。
        if !plan.access_denied_pids.is_empty() {
            for pid in plan.access_denied_pids {
                record_access_denied(&mut report, pid);
            }
            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                "harness.installer_stop_clients",
                json!({
                    "elevationRequired": report.elevation_required,
                    "accessDeniedPids": report.access_denied_pids,
                }),
            );
            return report;
        }

        // 先关闭独立代理管理器窗口（已排除 `--proxy-service` 后台服务），避免后续停止代理或服务端时管理器界面出现异常断连。
        for pid in plan.managers {
            let (_, post_denied) =
                elves_core::windows_integration::post_close_to_visible_process_windows_status(pid);
            if post_denied {
                record_access_denied(&mut report, pid);
                continue;
            }
            if terminate_installer_target(&mut report, pid, Some(Duration::from_secs(2)), true) {
                report.closed_managers.push(pid);
            }
        }

        // 延迟到代理管理器退出后再按需创建 10 秒短期随机关闭令牌，并在处理多个客户端临近过期时自动刷新，
        // 避免慢管理器退出或前序客户端等待导致令牌在发送给目标客户端前过期。
        let mut close_token = None;

        // 再关闭 Elves 桌面客户端：新版客户端核验魔数与短期随机令牌后会先解绑服务 Job、销毁窗口再自行退出；
        // 旧版客户端如正持有存活 `--harness-service` 的 Job，仅先关闭/隐藏其可见窗口，避免强杀连带硬杀服务端。
        for target in plan.clients {
            let pid = target.process_id;
            let token_nonce = ensure_fresh_installer_close_token(
                &directory,
                &mut close_token,
                INSTALLER_CLOSE_TOKEN_MIN_REMAINING,
            );
            match elves_core::windows_integration::request_installer_client_close_with_token(
                pid,
                token_nonce,
                3_000,
            ) {
                InstallerCloseRequestStatus::Acknowledged => {
                    if terminate_installer_target(
                        &mut report,
                        pid,
                        Some(Duration::from_secs(5)),
                        true,
                    ) {
                        report.closed_clients.push(pid);
                    }
                    continue;
                }
                InstallerCloseRequestStatus::AccessDenied => {
                    record_access_denied(&mut report, pid);
                    continue;
                }
                InstallerCloseRequestStatus::NotHandled => {}
            }

            let (posted, post_denied) =
                elves_core::windows_integration::post_close_to_visible_process_windows_status(pid);
            if post_denied {
                record_access_denied(&mut report, pid);
                continue;
            }
            if posted > 0 {
                std::thread::sleep(Duration::from_millis(350));
            }
            let _ = elves_core::windows_integration::hide_visible_process_windows(pid);

            if target.owns_live_harness_service || !target.confirmed_non_service {
                report.hidden_legacy_clients.push(pid);
            } else if terminate_installer_target(&mut report, pid, None, false) {
                report.closed_clients.push(pid);
            }
        }
        drop(close_token);

        let _ = elves_core::diagnostic_log::append_diagnostic_log(
            "harness.installer_stop_clients",
            json!({
                "closedClients": report.closed_clients,
                "closedManagers": report.closed_managers,
                "hiddenLegacyClients": report.hidden_legacy_clients,
                "stillRunningClients": report.still_running_clients,
                "elevationRequired": report.elevation_required,
                "accessDeniedPids": report.access_denied_pids,
            }),
        );
        report
    }
}

fn shutdown_response_is_safe(value: &Value) -> bool {
    matches!(value["status"].as_str(), Some("stopped" | "not_running"))
}

/// 安装器 `StopElves` 会结束的 Elves 进程名，用于关停说明。
/// 仅管理 Elves 自身进程，绝不终止或删除其他无关程序。
const ELVES_PROCESS_NAMES: &[&str] = &["elves.exe", "elves-manager.exe"];

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProcessSample {
    process_id: u32,
    exe_file: String,
    executable_path: Option<std::path::PathBuf>,
    thread_count: u32,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct LeftoverProcesses {
    running: Vec<ProcessSample>,
    /// 没有线程的同名进程，只记录 PID。
    snapshots: Vec<u32>,
}

/// 后台端点缺失或失效时，列出仍在的 Elves 进程，只写进安装日志和诊断日志，不再据此中止。
///
/// 用户要求（2026-11-21）：安装和卸载由安装程序自己关闭 Elves，任何情况下都不要求用户先退出；
/// 剩余进程交给 NSIS `StopElves` 结束。此前这里只要找到同名进程就中止安装，而 Elves 无响应被
/// 系统结束时，Windows 错误报告会留下一个没有线程、读不到映像路径的进程快照（父进程是原客户端），
/// 它不会再执行任何代码，却被当成“仍有客户端进程运行”拦住了安装。没有线程的进程单独列出，不算在运行。
fn classify_leftovers(
    current_process_id: u32,
    processes: impl IntoIterator<Item = ProcessSample>,
) -> LeftoverProcesses {
    let mut leftovers = LeftoverProcesses::default();
    for process in processes {
        if process.process_id == current_process_id
            || !ELVES_PROCESS_NAMES.contains(&process.exe_file.to_ascii_lowercase().as_str())
        {
            continue;
        }
        if process.thread_count == 0 {
            leftovers.snapshots.push(process.process_id);
        } else {
            leftovers.running.push(process);
        }
    }
    leftovers
}

fn leftover_processes() -> LeftoverProcesses {
    #[cfg(windows)]
    {
        classify_leftovers(
            std::process::id(),
            elves_core::windows_integration::enumerate_processes()
                .into_iter()
                .map(|process| ProcessSample {
                    process_id: process.process_id,
                    exe_file: process.exe_file,
                    executable_path: process.executable_path,
                    thread_count: process.thread_count,
                }),
        )
    }
    #[cfg(not(windows))]
    {
        LeftoverProcesses::default()
    }
}

/// 端点缺失或失效时的关停结论：一律 `not_running`，有剩余进程时附上逐行说明。
/// NSIS 详情列表会截断长行，所以每个进程单独一行。
fn not_running_response(endpoint_state: &str, leftovers: &LeftoverProcesses) -> Value {
    let mut lines = Vec::new();
    if !leftovers.running.is_empty() {
        lines.push(format!(
            "Elves 后台{endpoint_state}，仍有 {} 个 Elves 进程在运行：",
            leftovers.running.len()
        ));
        for process in &leftovers.running {
            let path = process
                .executable_path
                .as_ref()
                .map(|path| format!(" {}", path.display()))
                .unwrap_or_default();
            lines.push(format!(
                "{}（PID {}）{path}",
                process.exe_file, process.process_id
            ));
        }
    }
    if !leftovers.snapshots.is_empty() {
        let ids = leftovers
            .snapshots
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join("、");
        lines.push(format!(
            "忽略没有线程的进程快照（PID {ids}），系统错误报告留下的，不会再运行"
        ));
    }
    let mut value = json!({"status":"not_running","cleanup":"pending_startup_check"});
    if !lines.is_empty() {
        value["message"] = json!(lines.join("\n"));
    }
    value
}

fn not_running_status(endpoint_state: &str) -> Value {
    let leftovers = leftover_processes();
    if !leftovers.running.is_empty() || !leftovers.snapshots.is_empty() {
        let _ = elves_core::diagnostic_log::append_diagnostic_log(
            "harness.shutdown_not_running",
            json!({
                "endpoint": endpoint_state,
                "running": leftovers.running.iter().map(|process| json!({
                    "processId": process.process_id,
                    "exeFile": process.exe_file,
                    "path": process.executable_path.as_ref().map(|path| path.display().to_string()),
                })).collect::<Vec<_>>(),
                "threadlessSnapshots": leftovers.snapshots,
            }),
        );
    }
    not_running_response(endpoint_state, &leftovers)
}

fn claude_execution_active(directory: &Path) -> bool {
    let saved = match crate::storage::read_only(directory, crate::storage::Domain::Claude) {
        Ok(Some(saved)) => saved,
        Ok(None) => return false,
        Err(_) => return true,
    };
    saved["conversations"]
        .as_object()
        .into_iter()
        .flat_map(|conversations| conversations.values())
        .filter(|conversation| conversation["shared"] == true && conversation["deleted"] != true)
        .any(|conversation| {
            let native = &conversation["nativeStatus"];
            let tempo = native["tempo"].as_str().unwrap_or_default();
            // 当前存储只使用侧文件元数据；旧内联正文由安装阶段处理。
            let last_status = conversation["lastTurnStatus"].as_str();
            // 与 Claude 会话的 active() 规则一致：只把当前原生活动或明确等待交互视为执行中，
            // 不能用历史 turn 的 unknown/pending 反推仍在执行，否则旧会话会永久阻塞安装。
            if tempo == "active" || native["sessionStatus"] == "waiting" {
                return true;
            }
            tempo == "blocked" && last_status == Some("inProgress")
        })
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Endpoint {
    protocol_version: u32,
    process_id: u32,
    port: u16,
    token: String,
}

#[derive(Clone)]
struct ServiceState {
    endpoint: Endpoint,
    handle: axum_server::Handle<std::net::SocketAddr>,
}

fn acquire_service_lock(directory: &Path) -> anyhow::Result<Option<File>> {
    std::fs::create_dir_all(directory)?;
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(directory.join(LOCK_FILE))?;
    match file.try_lock_exclusive() {
        Ok(()) => Ok(Some(file)),
        Err(error)
            if error.kind() == std::io::ErrorKind::WouldBlock
                || matches!(error.raw_os_error(), Some(32 | 33)) =>
        {
            Ok(None)
        }
        Err(error) => Err(error).context("无法锁定Harness 后台"),
    }
}

fn load_endpoint_any(directory: &Path) -> anyhow::Result<Option<Endpoint>> {
    // 仅读取 Elves Harness 自身端点，不读取旧版端点文件。
    let bytes = match std::fs::read(directory.join(ENDPOINT_FILE)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).context("无法读取 Harness 后台状态"),
    };
    Ok(serde_json::from_slice::<Endpoint>(&bytes)
        .ok()
        .filter(|endpoint| {
            endpoint.protocol_version > 0
                && endpoint.process_id > 0
                && endpoint.port > 0
                && endpoint.token.len() == 64
                && endpoint.token.bytes().all(|byte| byte.is_ascii_hexdigit())
        }))
}

/// 复用本机管理接口 HTTP 客户端，消除启动引导期反复新建 4-5 个 reqwest::Client 的连接池初始化开销。
fn admin_http_client() -> anyhow::Result<&'static reqwest::Client> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    let created = reqwest::Client::builder().no_proxy().build()?;
    let _ = CLIENT.set(created);
    Ok(CLIENT.get().expect("admin http client initialized"))
}

/// 核对进程号是否属于 `elves.exe` 自身（绝不匹配其他无关程序）。
/// 用于首次从旧目录升级到 `~/.elves` 时，只优雅关停旧版 Elves 自身后台；使用单 PID 路径查询避免全系统进程枚举。
fn is_elves_executable_pid(process_id: u32) -> bool {
    #[cfg(windows)]
    {
        elves_core::windows_integration::query_process_image_path(process_id)
            .and_then(|path| {
                path.file_name()
                    .map(|name| name.eq_ignore_ascii_case("elves.exe"))
            })
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        let _ = process_id;
        false
    }
}

fn load_endpoint(directory: &Path) -> anyhow::Result<Option<Endpoint>> {
    Ok(load_endpoint_any(directory)?
        .filter(|endpoint| endpoint.protocol_version == PROTOCOL_VERSION))
}

async fn endpoint_is_active(endpoint: &Endpoint) -> anyhow::Result<bool> {
    // 残留旧 harness-service.json 时先 O(1) 检查 PID 存活，避免对死端口触发 1 秒 HTTP 超时；
    // 单测中常使用 mock 服务与 u32::MAX 伪 PID 验证 /health 退服链路，因此测试构建直连 /health。
    #[cfg(not(test))]
    if endpoint.process_id != 0 && !endpoint_process_running(endpoint.process_id) {
        return Ok(false);
    }
    Ok(endpoint_health(endpoint).await?.is_some_and(|value| {
        value["protocolVersion"] == endpoint.protocol_version
            && value["processId"] == endpoint.process_id
    }))
}

async fn endpoint_health(endpoint: &Endpoint) -> anyhow::Result<Option<Value>> {
    let client = admin_http_client()?;
    let Ok(response) = client
        .get(format!("http://127.0.0.1:{}/health", endpoint.port))
        .bearer_auth(&endpoint.token)
        .timeout(Duration::from_secs(1))
        .send()
        .await
    else {
        return Ok(None);
    };
    if !response.status().is_success() {
        return Ok(None);
    }
    Ok(response.json::<Value>().await.ok())
}

fn endpoint_process_running(process_id: u32) -> bool {
    #[cfg(windows)]
    {
        elves_core::windows_integration::is_process_running(process_id)
    }
    #[cfg(not(windows))]
    {
        elves_core::process::process_id_is_running(process_id)
    }
}

async fn wait_for_endpoint_stop(endpoint: &Endpoint) -> anyhow::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        // 仅在健康端点消失且服务 PID 已退出时确认关闭，避免把短暂的健康检查失败当成可安装。
        if !endpoint_is_active(endpoint).await? && !endpoint_process_running(endpoint.process_id) {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    anyhow::bail!("Harness 正在安全退出但尚未完成，请稍后重试")
}

async fn request_and_wait_for_shutdown(endpoint: &Endpoint, reason: &str) -> anyhow::Result<Value> {
    let value = request(endpoint, "prepareShutdown", &json!({"reason":reason})).await?;
    if shutdown_response_is_safe(&value) {
        wait_for_endpoint_stop(endpoint).await?;
        #[cfg(not(windows))]
        clear_owned_service_pid(Some(endpoint.process_id));
    }
    Ok(value)
}

async fn active_endpoint(directory: &Path) -> anyhow::Result<Option<Endpoint>> {
    let Some(endpoint) = load_endpoint(directory)? else {
        return Ok(None);
    };
    Ok(endpoint_is_active(&endpoint).await?.then_some(endpoint))
}

async fn retire_obsolete_service(directory: &Path) -> anyhow::Result<()> {
    let Some(endpoint) = load_endpoint_any(directory)? else {
        return Ok(());
    };
    if endpoint.protocol_version == PROTOCOL_VERSION || !endpoint_is_active(&endpoint).await? {
        return Ok(());
    }
    if endpoint.protocol_version >= 9 {
        // 菜单能力升级也先走旧服务已有的安全退出接口，不能为更换私有协议强制中断原生任务。
        let value = request(
            &endpoint,
            "prepareShutdown",
            &json!({"reason":"client_upgrade"}),
        )
        .await?;
        anyhow::ensure!(
            shutdown_response_is_safe(&value),
            "旧版 Harness 未确认安全退出，请先等待当前任务完成后重试"
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if !endpoint_is_active(&endpoint).await? {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        anyhow::bail!("旧版 Harness 正在安全退出，请稍后重试");
    }
    #[cfg(windows)]
    {
        anyhow::ensure!(
            crate::windows_integration::terminate_process(endpoint.process_id),
            "旧版Harness 后台仍在运行，请退出 Elves 后重试"
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if !endpoint_is_active(&endpoint).await.unwrap_or(false) {
                let _ = std::fs::remove_file(directory.join(ENDPOINT_FILE));
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        anyhow::bail!("旧版Harness 后台未能停止，请退出 Elves 后重试");
    }
    #[cfg(not(windows))]
    {
        // 非 Windows 旧版后台服务优雅停服：校验非非法 PID 后发送 SIGTERM + 等待 + SIGKILL 兜底，
        // 再确认端点已释放并清理陈旧端点文件。
        let outcome = elves_core::process::terminate_unix_process_gracefully(
            endpoint.process_id,
            None,
            Duration::from_secs(3),
        );
        anyhow::ensure!(
            matches!(
                outcome,
                elves_core::process::UnixTerminateOutcome::AlreadyExited
                    | elves_core::process::UnixTerminateOutcome::TerminatedGracefully
                    | elves_core::process::UnixTerminateOutcome::KilledAfterTimeout
            ),
            "旧版Harness 后台仍在运行，请退出 Elves 后重试"
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if !endpoint_is_active(&endpoint).await.unwrap_or(false) {
                let _ = std::fs::remove_file(directory.join(ENDPOINT_FILE));
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        anyhow::bail!("旧版Harness 后台未能停止，请退出 Elves 后重试")
    }
}

pub async fn ensure_running() -> anyhow::Result<()> {
    let _ = ensure_running_endpoint().await?;
    Ok(())
}

async fn ensure_running_endpoint() -> anyhow::Result<Endpoint> {
    let _starting = START_SERVICE.lock().await;
    let directory = crate::paths::default_app_state_dir();
    retire_obsolete_service(&directory).await?;
    if let Some(endpoint) = active_endpoint(&directory).await? {
        #[cfg(windows)]
        adopt_running_service(&endpoint);
        #[cfg(not(windows))]
        adopt_running_service_pid(endpoint.process_id);
        return Ok(endpoint);
    }
    let command = acquire_service_lock(&directory)?
        .map(|_| service_command())
        .transpose()?;
    start_or_wait(&directory, command).await
}

fn service_command() -> anyhow::Result<std::process::Command> {
    // 用户要求单客户端安装，独立后台由客户端自身承载，不再依赖管理器程序。
    let program = SERVICE_EXECUTABLE.get().cloned().unwrap_or_else(|| {
        std::env::current_exe().unwrap_or_else(|_| std::path::PathBuf::from("elves.exe"))
    });
    anyhow::ensure!(program.is_file(), "未找到 Elves 程序，无法启动Harness 后台");
    let mut command = crate::process::hidden_command(program);
    command.arg("--harness-service");
    Ok(command)
}

async fn start_or_wait(
    directory: &Path,
    command: Option<std::process::Command>,
) -> anyhow::Result<Endpoint> {
    #[allow(unused_mut)]
    let mut child = if let Some(mut command) = command {
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        Some(command.spawn().context("无法启动独立Harness 后台")?)
    } else {
        None
    };
    #[cfg(not(windows))]
    let mut startup_pid_guard = StartupOwnedPidGuard::new(child);
    #[cfg(windows)]
    struct StartupOwnedJobGuard {
        armed: bool,
    }

    #[cfg(windows)]
    impl Drop for StartupOwnedJobGuard {
        fn drop(&mut self) {
            if self.armed {
                let taken = owned_service_job_slot()
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .take_on_startup_failure();
                drop(taken);
            }
        }
    }

    #[cfg(windows)]
    let mut startup_job_guard = if let Some(child) = child.as_mut() {
        match remote_service_job(child) {
            Ok(job) => {
                // Job 创建后立即写入全局状态：若安装器已在启动窗口期触发解绑（detached == true），
                // register 会立刻清除 KILL_ON_JOB_CLOSE，彻底消除启动期强杀服务端的竞态。
                owned_service_job_slot()
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .register(job);
                Some(StartupOwnedJobGuard { armed: true })
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        }
    } else {
        None
    };
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    // 启动初期使用前快后慢退避轮询（15 -> 25 -> 50 -> 100ms），减少服务刚就绪后的平均量化等待。
    let mut poll_ms = 15u64;
    while Instant::now() < deadline {
        if let Some(endpoint) = active_endpoint(directory).await? {
            #[cfg(windows)]
            if let Some(guard) = startup_job_guard.as_mut() {
                guard.armed = false;
            }
            #[cfg(not(windows))]
            if let Some(mut spawned) = startup_pid_guard.take_child() {
                let child_pid = spawned.id();
                match spawned.try_wait() {
                    Ok(None) => {
                        // 仅在本次亲手拉起的子进程尚未退出且活跃端点 PID 与其一致时写入所有权，
                        // 消除并发锁竞争下误接管外部进程；同时移交轻量 reaper 线程回收退出后的僵尸进程。
                        if endpoint.process_id == child_pid {
                            register_owned_unix_service_pid(child_pid);
                        }
                        spawn_child_reaper(spawned);
                    }
                    Ok(Some(_)) => {
                        // 子进程已退出并被 try_wait 回收，不得写入所有权。
                    }
                    Err(_) => {
                        spawn_child_reaper(spawned);
                    }
                }
            }
            return Ok(endpoint);
        }
        #[cfg(windows)]
        if let Some(child) = child.as_mut()
            && let Some(status) = child.try_wait()?
            && !status.success()
        {
            anyhow::bail!("Harness 后台启动失败（{status}），请查看诊断日志");
        }
        #[cfg(not(windows))]
        if let Some(child) = startup_pid_guard.child_mut()
            && let Some(status) = child.try_wait()?
        {
            // 子进程已退出并被 try_wait 回收；解除 guard 持有，避免锁竞争正常退出后误判归属。
            let _ = startup_pid_guard.take_child();
            if !status.success() {
                anyhow::bail!("Harness 后台启动失败（{status}），请查看诊断日志");
            }
        }
        tokio::time::sleep(Duration::from_millis(poll_ms)).await;
        poll_ms = match poll_ms {
            15 => 25,
            25 => 50,
            _ => 100,
        };
    }
    // 非 Windows 超时退出时由 `startup_pid_guard` Drop 统一终止并 `wait()` 回收未就绪子进程。
    anyhow::bail!("Harness 后台尚未就绪，请稍后重试；现有隧道未被重启")
}

fn supported_action(action: &str) -> bool {
    matches!(
        action,
        "status"
            | "localBootstrap"
            | "desktopBootstrap"
            | "addProjectFolder"
            | "prepareShutdown"
            | "apply"
            | "revoke"
            | "diagnostics"
            | "downloadZrok"
            | "registerZrok"
            | "startZrok"
            | "testZrok"
            | "saveNgrok"
            | "saveFrp"
            | "testPrimaryRoute"
            | "applyPrimaryRoute"
    )
}

async fn request(endpoint: &Endpoint, action: &str, payload: &Value) -> anyhow::Result<Value> {
    anyhow::ensure!(supported_action(action), "不支持的远程管理操作");
    let timeout = if action == "prepareShutdown" {
        // 与服务端 60 秒清理预算同步，另留 5 秒返回已保存的结果。
        Duration::from_secs(65)
    } else if matches!(action, "testPrimaryRoute" | "applyPrimaryRoute")
        && payload["provider"] == "frp"
    {
        Duration::from_secs(420)
    } else {
        Duration::from_secs(150)
    };
    let response = admin_http_client()?
        .post(format!("http://127.0.0.1:{}/admin/{action}", endpoint.port))
        .bearer_auth(&endpoint.token)
        .timeout(timeout)
        .json(payload)
        .send()
        .await
        .context("Harness 后台未返回结果，请先刷新状态，不要重复执行操作")?
        .error_for_status()
        .context("Harness 后台拒绝了管理请求")?;
    response.json().await.context("Harness 后台返回了无效状态")
}

pub async fn prepare_shutdown_status(reason: &str) -> anyhow::Result<Value> {
    let directory = crate::paths::default_app_state_dir();
    // 用户要求（2026-11-21）：安装程序自己关闭 Elves，不要求用户先退出。端点缺失或失效时没有可询问的
    // Harness，剩余进程（仅限 Elves 自身）只列进日志，由安装器 StopElves 结束；
    // 新版执行中的 Codex 在私有服务里，不随这些进程结束。
    let (endpoint_dir, endpoint) = match load_endpoint_any(&directory)? {
        Some(endpoint) => (directory.clone(), Some(endpoint)),
        None => (directory.clone(), None),
    };
    let Some(endpoint) = endpoint else {
        return Ok(not_running_status("找不到端点"));
    };
    if !endpoint_is_active(&endpoint).await? {
        return Ok(not_running_status("端点已失效"));
    }
    let build_matches = endpoint_health(&endpoint)
        .await?
        .is_some_and(|value| value["buildId"] == crate::assets::DIAGNOSTIC_BUILD_ID);
    if reason == "installer" && !build_matches && endpoint.protocol_version >= 9 {
        // 首次从旧版直连 stdio Harness 升级时，先调用旧版自己的安全退出检查。
        // 不能把常驻的 codex.exe 进程当成“执行中”：空闲时旧版会返回 stopped，执行中或未知才返回 busy。
        if claude_execution_active(&endpoint_dir) {
            return Ok(json!({
                "status":"busy",
                "reason":"claude_active",
                "message":"Claude 仍在执行或状态尚未确认，等待任务完成后再安装",
                "cleanup":{"complete":false,"pendingStartupCheck":false}
            }));
        }
        if crate::antigravity::saved_execution_active(&endpoint_dir) {
            return Ok(json!({
                "status":"busy",
                "reason":"antigravity_active",
                "message":"Antigravity 仍在执行任务，等待任务完成后再安装",
                "cleanup":{"complete":false,"pendingStartupCheck":false}
            }));
        }
        return request_and_wait_for_shutdown(&endpoint, "installer").await;
    }
    if endpoint.protocol_version < 9 {
        // 安装包用新 helper 请求旧服务时不恢复旧桥接；旧版无法响应的清理保留到新服务启动。
        return Ok(json!({"status":"legacy_service","cleanup":"pending_startup_check"}));
    }
    request_and_wait_for_shutdown(&endpoint, reason).await
}

pub async fn prepare_shutdown(reason: &str) -> anyhow::Result<Value> {
    let value = prepare_shutdown_status(reason).await?;
    let message = value["message"]
        .as_str()
        .unwrap_or("远程后台未确认安全退出，请等待当前任务完成后重试")
        .to_owned();
    anyhow::ensure!(shutdown_response_is_safe(&value), "{message}");
    Ok(value)
}

pub(super) async fn try_request(action: &str, payload: &Value) -> anyhow::Result<Option<Value>> {
    let Some(endpoint) = active_endpoint(&crate::paths::default_app_state_dir()).await? else {
        return Ok(None);
    };
    request(&endpoint, action, payload).await.map(Some)
}

pub(super) async fn request_or_start(action: &str, payload: Value) -> anyhow::Result<Value> {
    anyhow::ensure!(supported_action(action), "不支持的远程管理操作");
    // 直接复用 ensure_running_endpoint 返回的已验活端点发请求，消灭冗余的二次 /health 与文件读取。
    let endpoint = ensure_running_endpoint().await?;
    let response = request(&endpoint, action, &payload).await?;
    if action == "desktopBootstrap" && response["url"].is_string() {
        supervisor::observe(&crate::paths::default_app_state_dir(), endpoint);
    }
    Ok(response)
}

fn authorized(headers: &HeaderMap, endpoint: &Endpoint) -> bool {
    !headers.contains_key(header::ORIGIN)
        && headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .is_some_and(|token| super::constant_time_eq(token, &endpoint.token))
}

async fn health(
    State(state): State<ServiceState>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    let endpoint = &state.endpoint;
    if !authorized(&headers, endpoint) {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(Json(json!({
        "status":"ok",
        "protocolVersion":endpoint.protocol_version,
        "processId":endpoint.process_id,
        "version":crate::version::VERSION,
        "buildId":crate::assets::DIAGNOSTIC_BUILD_ID,
    })))
}

async fn admin(
    State(state): State<ServiceState>,
    RoutePath(action): RoutePath<String>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    let endpoint = &state.endpoint;
    if !authorized(&headers, endpoint) {
        return Err(StatusCode::FORBIDDEN);
    }
    if !supported_action(&action) {
        return Err(StatusCode::NOT_FOUND);
    }
    if action == "prepareShutdown" {
        let reason = payload["reason"].as_str().unwrap_or("client_exit");
        let mut response = match tokio::time::timeout(
            SHUTDOWN_TIMEOUT,
            super::prepare_controller_shutdown(reason),
        )
        .await
        {
            Ok(value) => value,
            Err(_) => json!({"status":"closing","cleanup":{
                "complete":false,"reason":"outcome_unknown","pendingStartupCheck":true
            }}),
        };
        response["serviceProcessId"] = json!(endpoint.process_id);
        // 只有明确确认已停止时才关闭管理监听；忙碌、超时或未知结果必须保留后台，等待用户稍后重试。
        if shutdown_response_is_safe(&response) {
            state.handle.graceful_shutdown(Some(Duration::from_secs(2)));
        }
        return Ok(Json(response));
    }
    let mut response = super::admin_request(&action, payload).await;
    response["serviceProcessId"] = json!(endpoint.process_id);
    Ok(Json(response))
}

async fn save_frp(
    state: State<ServiceState>,
    headers: HeaderMap,
    payload: Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    admin(state, RoutePath("saveFrp".into()), headers, payload).await
}

struct StagedOrphanSweeper {
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<()>,
}

impl StagedOrphanSweeper {
    async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        let mut task = self.task;
        if tokio::time::timeout(STAGED_ORPHAN_SHUTDOWN_WAIT, &mut task)
            .await
            .is_err()
        {
            task.abort();
            let _ = task.await;
        }
    }
}

/// 后台低优孤儿暂存批次与过期 `.upload-*` 清扫循环（OPT-058 F-2）：
/// 启动延迟 90 秒后首次清扫，之后每 6 小时执行一次；日志仅记汇总计数，严禁写入文件路径或用户隐私。
fn spawn_staged_orphan_sweeper(
    controller: std::sync::Arc<super::HarnessController>,
) -> StagedOrphanSweeper {
    let (shutdown, mut receiver) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        tokio::select! {
            _ = &mut receiver => return,
            _ = tokio::time::sleep(STAGED_ORPHAN_INITIAL_DELAY) => {}
        }
        loop {
            if controller.tunnel.is_closing() {
                break;
            }
            let report = crate::input_files::sweep_expired_orphan_staged_batches(
                &controller,
                crate::input_files::ORPHAN_STAGED_MIN_AGE,
                std::time::SystemTime::now(),
            )
            .await;
            if !report.removed_batches.is_empty()
                || report.removed_upload_dirs > 0
                || report.skipped_unsafe_links > 0
                || report.aborted_reason.is_some()
            {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "harness.staged_orphan_sweep",
                    json!({
                        "removedBatches": report.removed_batches.len(),
                        "removedUploadDirs": report.removed_upload_dirs,
                        "freedBytes": report.freed_bytes,
                        "skippedUnsafeLinks": report.skipped_unsafe_links,
                        "aborted": report.aborted_reason.is_some(),
                        "abortedCode": report.aborted_reason,
                    }),
                );
            }
            tokio::select! {
                _ = &mut receiver => break,
                _ = tokio::time::sleep(STAGED_ORPHAN_SWEEP_INTERVAL) => {}
            }
        }
    });
    StagedOrphanSweeper {
        shutdown: Some(shutdown),
        task,
    }
}

pub async fn run() -> anyhow::Result<()> {
    let directory = crate::paths::default_app_state_dir();
    let Some(_lock) = acquire_service_lock(&directory)? else {
        return Ok(());
    };
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    listener.set_nonblocking(true)?;
    let endpoint = Endpoint {
        protocol_version: PROTOCOL_VERSION,
        process_id: std::process::id(),
        port: listener.local_addr()?.port(),
        token: super::random_token(),
    };
    let state = ServiceState {
        endpoint: endpoint.clone(),
        handle: axum_server::Handle::new(),
    };
    let handle = state.handle.clone();
    let router = Router::new()
        .route("/health", get(health))
        .route("/admin/{action}", post(admin))
        .route(
            "/admin/saveFrp",
            post(save_frp).layer(DefaultBodyLimit::max(160 * 1024)),
        )
        .layer(DefaultBodyLimit::max(16 * 1024))
        .with_state(state);
    let mut server_builder = axum_server::from_tcp(listener)?.handle(handle);
    super::configure_http_server(&mut server_builder);
    let server = server_builder.serve(router.into_make_service());
    // Harness 只建立本机工作区；本地代理由 Elves/管理器单独拉起并通过锁文件复用，
    // 不能把代理监视器嵌入 Harness 生命周期，否则 Harness 退出会误停独立代理。
    let controller = super::shared_controller()?;
    let settings = crate::settings::SettingsStore::default().load()?;
    controller
        .start_desktop(settings.harness.desktop_port)
        .await?;
    crate::settings::atomic_write(
        &directory.join(ENDPOINT_FILE),
        &serde_json::to_vec(&endpoint)?,
    )?;
    let monitor = super::start_monitor()?;
    let orphan_sweeper = spawn_staged_orphan_sweeper(controller.clone());
    let result = server.await;
    orphan_sweeper.shutdown().await;
    let shutdown = tokio::time::timeout(SHUTDOWN_TIMEOUT, monitor.shutdown()).await;
    std::fs::remove_file(directory.join(ENDPOINT_FILE))
        .context("无法清理已停止的Harness 后台状态")?;
    shutdown.context("Harness 后台清理超时，进程将退出并回收隧道")?;
    result.context("Harness 后台管理接口已停止")
}

#[cfg(windows)]
fn remote_service_job(child: &std::process::Child) -> anyhow::Result<ProcessJob> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectExtendedLimitInformation, SetInformationJobObject,
    };
    use windows::core::PCWSTR;

    let handle = unsafe { CreateJobObjectW(None, PCWSTR::null()) }
        .context("无法创建Harness 后台生命周期保护")?;
    let job = unsafe { OwnedHandle::from_raw_handle(handle.0) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    // Harness 退出时只回收自身与 proxy；持久 app-server daemon 允许静默脱离 Job。
    limits.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
    unsafe {
        SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        )?;
        AssignProcessToJobObject(handle, HANDLE(child.as_raw_handle()))?;
    }
    Ok(ProcessJob(job))
}

#[cfg(windows)]
fn set_job_kill_on_close(job: &ProcessJob, kill_on_close: bool) -> anyhow::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };

    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = if kill_on_close {
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK
    } else {
        JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK
    };
    unsafe {
        SetInformationJobObject(
            HANDLE(job.0.as_raw_handle()),
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        )
        .context(if kill_on_close {
            "无法恢复 Harness 后台生命周期绑定"
        } else {
            "无法解除 Harness 后台生命周期绑定"
        })?;
    }
    Ok(())
}

#[cfg(windows)]
fn clear_job_kill_on_close(job: &ProcessJob) -> anyhow::Result<()> {
    // 清除 KILL_ON_JOB_CLOSE，允许客户端先退出，同时保留已运行的 `--harness-service` 给安装器或交接客户端接管。
    set_job_kill_on_close(job, false)
}

/// 将已运行的进程纳入新的 `ProcessJob`（Windows 8+ 支持嵌套 Job）。
/// 用于切换 AI 远程调试重开客户端界面后，新前端进程重新接管原本解绑存活的 `--harness-service`，
/// 确保用户后续从托盘退出 Elves 时能完整优雅停服，不残留孤儿后台进程。
#[cfg(windows)]
fn adopt_process_into_job(process_id: u32) -> anyhow::Result<ProcessJob> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW};
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};
    use windows::core::PCWSTR;

    let process = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, process_id) }
        .context("无法打开目标进程以接管 Harness 后台归属权")?;
    let process = unsafe { OwnedHandle::from_raw_handle(process.0) };

    let handle = unsafe { CreateJobObjectW(None, PCWSTR::null()) }
        .context("无法创建 Harness 后台接管作业对象")?;
    let job = ProcessJob(unsafe { OwnedHandle::from_raw_handle(handle.0) });
    set_job_kill_on_close(&job, true)?;
    unsafe {
        AssignProcessToJobObject(
            HANDLE(job.0.as_raw_handle()),
            HANDLE(process.as_raw_handle()),
        )
        .context("无法将运行中的 Harness 后台纳入客户端作业对象")?;
    }
    Ok(job)
}

#[cfg(windows)]
fn adopt_running_service(endpoint: &Endpoint) {
    let can_adopt = owned_service_job_slot()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .can_adopt();
    if !can_adopt {
        return;
    }
    let pid = endpoint.process_id;
    if pid == 0 || pid == std::process::id() || !is_elves_executable_pid(pid) {
        return;
    }
    let is_harness_service = elves_core::windows_integration::query_process_command_line(pid)
        .is_some_and(|cmd| command_line_has_flag(&cmd, "--harness-service"));
    if !is_harness_service {
        return;
    }
    match adopt_process_into_job(pid) {
        Ok(job) => {
            owned_service_job_slot()
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .adopt_if_unowned(job);
            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                "harness.adopt_service_job_ok",
                json!({ "servicePid": pid }),
            );
        }
        Err(error) => {
            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                "harness.adopt_service_job_failed",
                json!({ "servicePid": pid, "error": format!("{error:#}") }),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use super::*;

    struct FakeLegacyShutdownServer {
        endpoint: Endpoint,
        stopped: Arc<AtomicBool>,
        shutdown_calls: Arc<AtomicUsize>,
        handle: tokio::task::JoinHandle<()>,
    }

    impl FakeLegacyShutdownServer {
        async fn shutdown(self) {
            self.handle.abort();
            let _ = self.handle.await;
        }
    }

    async fn spawn_legacy_shutdown_server() -> FakeLegacyShutdownServer {
        let (listener, address) = crate::tests::bind_loopback_tokio_listener().await;
        let stopped = Arc::new(AtomicBool::new(false));
        let shutdown_calls = Arc::new(AtomicUsize::new(0));
        let endpoint = Endpoint {
            protocol_version: PROTOCOL_VERSION - 1,
            process_id: u32::MAX,
            port: address.port(),
            token: "a".repeat(64),
        };
        let health_stopped = stopped.clone();
        let health_endpoint = endpoint.clone();
        let admin_stopped = stopped.clone();
        let admin_calls = shutdown_calls.clone();
        let router = Router::new()
            .route(
                "/health",
                get(move || {
                    let stopped = health_stopped.clone();
                    let endpoint = health_endpoint.clone();
                    async move {
                        if stopped.load(Ordering::Acquire) {
                            (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})))
                        } else {
                            (
                                StatusCode::OK,
                                Json(json!({
                                    "protocolVersion": endpoint.protocol_version,
                                    "processId": endpoint.process_id
                                })),
                            )
                        }
                    }
                }),
            )
            .route(
                "/admin/prepareShutdown",
                post(move || {
                    let stopped = admin_stopped.clone();
                    let calls = admin_calls.clone();
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        stopped.store(true, Ordering::Release);
                        Json(json!({"status": "stopped"}))
                    }
                }),
            );
        let handle = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        FakeLegacyShutdownServer {
            endpoint,
            stopped,
            shutdown_calls,
            handle,
        }
    }

    fn write_claude_conversations(directory: &Path, conversations: Value) {
        crate::storage::test_write(
            directory,
            crate::storage::Domain::Claude,
            json!({ "conversations": conversations }).to_string(),
        )
        .unwrap();
    }

    fn write_isolated_service_settings(
        directory: &Path,
    ) -> (
        std::path::PathBuf,
        u16,
        (std::net::TcpListener, std::net::TcpListener),
    ) {
        // 隔离测试必须同时避开本机入口和远程入口，不能占用用户正在运行的 Elves 45223。
        let (remote_listener, remote_port) = crate::tests::bind_loopback_std_listener();
        let (desktop_listener, desktop_port) = crate::tests::bind_loopback_std_listener();
        let mut settings = crate::settings::BackendSettings::default();
        settings.remote_access.enabled = true;
        settings.remote_access.port = remote_port;
        settings.harness.desktop_port = desktop_port;
        let settings_path = directory.join("settings.json");
        crate::settings::SettingsStore::new(settings_path.clone())
            .save(&settings)
            .unwrap();
        (
            settings_path,
            remote_port,
            (remote_listener, desktop_listener),
        )
    }

    fn spawn_runtime_worker(
        directory: &Path,
        reserved_listeners: (std::net::TcpListener, std::net::TcpListener),
    ) -> (std::process::Child, std::path::PathBuf) {
        let stderr_path = directory.join("worker-stderr.log");
        drop(reserved_listeners);
        let child = test_command("runtime_worker", directory)
            .stdout(Stdio::null())
            .stderr(std::fs::File::create(&stderr_path).unwrap())
            .spawn()
            .unwrap();
        (child, stderr_path)
    }

    async fn wait_for_worker_endpoint(
        directory: &Path,
        child: &mut std::process::Child,
        stderr_path: &Path,
    ) -> Endpoint {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(endpoint) = active_endpoint(directory).await.unwrap() {
                    return endpoint;
                }
                assert!(
                    child.try_wait().unwrap().is_none(),
                    "隔离服务启动失败：{}",
                    std::fs::read_to_string(stderr_path).unwrap_or_default()
                );
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap()
    }

    async fn wait_for_child_exit(
        child: &mut std::process::Child,
        timeout: Duration,
    ) -> std::process::ExitStatus {
        tokio::time::timeout(timeout, async {
            loop {
                if let Some(status) = child.try_wait().unwrap() {
                    return status;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap()
    }

    async fn assert_service_ports_released(directory: &Path, remote_port: u16, endpoint_port: u16) {
        assert!(active_endpoint(directory).await.unwrap().is_none());
        assert!(acquire_service_lock(directory).unwrap().is_some());
        assert!(std::net::TcpListener::bind(("127.0.0.1", remote_port)).is_ok());
        assert!(std::net::TcpListener::bind(("127.0.0.1", endpoint_port)).is_ok());
    }

    #[cfg(windows)]
    fn spawn_sleeping_powershell_child() -> std::process::Child {
        elves_core::process::hidden_command("powershell")
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 30",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    }

    #[test]
    fn shutdown_response_only_allows_confirmed_stopped_or_not_running() {
        for status in ["stopped", "not_running"] {
            assert!(shutdown_response_is_safe(&json!({"status":status})));
        }
        for status in ["busy", "closing", "legacy_service", "failed"] {
            assert!(!shutdown_response_is_safe(&json!({"status":status})));
        }
    }

    #[test]
    fn stale_endpoint_reports_leftovers_without_blocking_and_ignores_threadless_snapshots() {
        let sample = |process_id, exe_file: &str, thread_count, path: Option<&str>| ProcessSample {
            process_id,
            exe_file: exe_file.to_owned(),
            executable_path: path.map(std::path::PathBuf::from),
            thread_count,
        };
        let leftovers = classify_leftovers(
            7,
            [
                // 当前 helper 自身与其他无关进程均不列出、不终止。
                sample(7, "elves.exe", 3, None),
                sample(8, "explorer.exe", 90, None),
                sample(9, "other-app.exe", 8, Some(r"C:\OtherApp\other-app.exe")),
                sample(10, "other-manager.exe", 6, None),
                sample(11, "other-remote.exe", 10, None),
                // 2026-11-21 现场：Windows 错误报告留下的无响应快照，没有线程、读不到映像路径。
                sample(44300, "elves.exe", 0, None),
                sample(46780, "ELVES.EXE", 12, Some(r"C:\Elves\elves.exe")),
                sample(51000, "elves-manager.exe", 20, None),
            ],
        );
        assert_eq!(leftovers.snapshots, vec![44300]);
        assert_eq!(
            leftovers
                .running
                .iter()
                .map(|process| process.process_id)
                .collect::<Vec<_>>(),
            vec![46780, 51000]
        );

        let response = not_running_response("端点已失效", &leftovers);
        assert_eq!(response["status"], "not_running");
        assert!(shutdown_response_is_safe(&response));
        let message = response["message"].as_str().unwrap();
        assert_eq!(
            message.lines().collect::<Vec<_>>(),
            vec![
                "Elves 后台端点已失效，仍有 2 个 Elves 进程在运行：",
                r"ELVES.EXE（PID 46780） C:\Elves\elves.exe",
                "elves-manager.exe（PID 51000）",
                "忽略没有线程的进程快照（PID 44300），系统错误报告留下的，不会再运行",
            ]
        );

        let quiet = not_running_response("找不到端点", &LeftoverProcesses::default());
        assert_eq!(
            quiet,
            json!({"status":"not_running","cleanup":"pending_startup_check"})
        );
    }

    #[tokio::test]
    async fn shutdown_waits_for_legacy_service_to_exit_after_stopped_response() {
        let server = spawn_legacy_shutdown_server().await;

        let value = request_and_wait_for_shutdown(&server.endpoint, "installer")
            .await
            .unwrap();
        assert_eq!(value["status"], "stopped");
        assert!(server.stopped.load(Ordering::Acquire));

        server.shutdown().await;
    }

    #[test]
    fn claude_execution_active_uses_current_native_state_not_stale_history() {
        let directory = tempfile::tempdir().unwrap();
        write_claude_conversations(
            directory.path(),
            json!({
                "idle": {
                    "shared": true,
                    "deleted": false,
                    "nativeStatus": {"tempo": "idle"},
                    "turns": [{"status": "unknown"}]
                },
                "blocked": {
                    "shared": true,
                    "deleted": false,
                    "nativeStatus": {"tempo": "blocked", "sessionAlive": false},
                    "turns": [{"status": "failed"}]
                }
            }),
        );
        assert!(!claude_execution_active(directory.path()));

        write_claude_conversations(
            directory.path(),
            json!({
                "running": {
                    "shared": true,
                    "deleted": false,
                    "nativeStatus": {"tempo": "active", "sessionAlive": true},
                    "turns": [{"status": "inProgress"}]
                }
            }),
        );
        assert!(claude_execution_active(directory.path()));

        // 共享会话的正文在侧文件里，主存档只有 `lastTurnStatus`：读它判断阻塞中的会话是否仍在执行。
        for (last_turn_status, expected) in
            [("inProgress", true), ("completed", false), ("", false)]
        {
            write_claude_conversations(
                directory.path(),
                json!({
                    "blocked": {
                        "shared": true,
                        "deleted": false,
                        "nativeStatus": {"tempo": "blocked"},
                        "lastTurnStatus": last_turn_status,
                        "turns": []
                    }
                }),
            );
            assert_eq!(
                claude_execution_active(directory.path()),
                expected,
                "lastTurnStatus={last_turn_status:?}"
            );
        }

        write_claude_conversations(
            directory.path(),
            json!({
                "waiting": {
                    "shared": true,
                    "deleted": false,
                    "nativeStatus": {"tempo": "blocked", "sessionStatus": "waiting"},
                    "turns": [{"status": "completed"}]
                }
            }),
        );
        assert!(claude_execution_active(directory.path()));
    }

    #[tokio::test]
    async fn protocol_upgrade_requests_controlled_shutdown_before_replacing_service() {
        let directory = tempfile::tempdir().unwrap();
        let server = spawn_legacy_shutdown_server().await;
        std::fs::write(
            directory.path().join(ENDPOINT_FILE),
            serde_json::to_vec(&server.endpoint).unwrap(),
        )
        .unwrap();
        retire_obsolete_service(directory.path()).await.unwrap();
        assert_eq!(server.shutdown_calls.load(Ordering::SeqCst), 1);
        assert!(server.stopped.load(Ordering::Acquire));
        server.shutdown().await;
    }

    const TEST_DIRECTORY_ENV: &str = "ELVES_REMOTE_SERVICE_TEST_DIRECTORY";

    fn test_directory() -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix("remote-service-")
            .tempdir_in(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp"))
            .unwrap()
    }

    fn configure_test_paths() -> Option<std::path::PathBuf> {
        let directory = std::env::var_os(TEST_DIRECTORY_ENV).map(std::path::PathBuf::from)?;
        crate::paths::set_settings_path_for_tests(Some(directory.join("settings.json")));
        crate::paths::set_app_state_dir_for_tests(Some(directory.clone()));
        Some(directory)
    }

    #[test]
    fn only_one_service_can_own_a_state_directory() {
        let directory = test_directory();
        let first = acquire_service_lock(directory.path()).unwrap().unwrap();
        assert!(acquire_service_lock(directory.path()).unwrap().is_none());
        drop(first);
        assert!(acquire_service_lock(directory.path()).unwrap().is_some());
    }

    #[test]
    fn rejects_invalid_service_endpoints() {
        let directory = test_directory();
        for value in [
            json!({"protocolVersion":PROTOCOL_VERSION,"processId":1,"port":0,"token":"a".repeat(64)}),
            json!({"protocolVersion":PROTOCOL_VERSION + 1,"processId":1,"port":12345,"token":"a".repeat(64)}),
            json!({"protocolVersion":PROTOCOL_VERSION,"processId":1,"port":12345,"token":"bad\r\nheader"}),
        ] {
            std::fs::write(
                directory.path().join(ENDPOINT_FILE),
                serde_json::to_vec(&value).unwrap(),
            )
            .unwrap();
            assert!(load_endpoint(directory.path()).unwrap().is_none());
        }
    }

    #[test]
    fn legacy_dual_mode_service_is_not_reused() {
        let directory = test_directory();
        std::fs::write(
            directory.path().join(ENDPOINT_FILE),
            serde_json::to_vec(&json!({
                "protocolVersion":5,"processId":12345,"port":12345,"token":"a".repeat(64)
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(
            load_endpoint_any(directory.path()).unwrap().is_some(),
            "旧后台仍可识别，以便只退役已验证的旧进程"
        );
        assert!(
            load_endpoint(directory.path()).unwrap().is_none(),
            "保留双模式路由的旧后台不能被新版服务模式复用"
        );
    }

    #[test]
    fn management_requires_token_and_rejects_browser_origins() {
        let endpoint = Endpoint {
            protocol_version: PROTOCOL_VERSION,
            process_id: 1,
            port: 12345,
            token: "a".repeat(64),
        };
        let mut headers = HeaderMap::new();
        assert!(!authorized(&headers, &endpoint));
        headers.insert(header::AUTHORIZATION, "Bearer wrong".parse().unwrap());
        assert!(!authorized(&headers, &endpoint));
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {}", endpoint.token).parse().unwrap(),
        );
        assert!(authorized(&headers, &endpoint));
        headers.insert(header::ORIGIN, "http://127.0.0.1:12345".parse().unwrap());
        assert!(!authorized(&headers, &endpoint));
    }

    #[tokio::test]
    async fn supervisor_only_recovers_an_unexpected_exit_of_the_bound_service() {
        let directory = test_directory();
        let path = directory.path();
        let (_, _, reserved) = write_isolated_service_settings(path);
        let (mut child, stderr) = spawn_runtime_worker(path, reserved);
        let endpoint = wait_for_worker_endpoint(path, &mut child, &stderr).await;
        let bound = supervisor::BoundService::new(endpoint.clone()).unwrap();
        assert!(!bound.exited());
        assert!(!bound.can_restart(path, true));
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(bound.exited());
        assert!(!bound.can_restart(path, false));
        let lock = acquire_service_lock(path).unwrap().unwrap();
        assert!(!bound.can_restart(path, true));
        drop(lock);
        assert!(bound.can_restart(path, true));
        let next = start_or_wait(path, Some(test_command("runtime_worker", path)))
            .await
            .unwrap();
        assert!(!bound.can_restart(path, true));
        let replacement = supervisor::BoundService::new(next.clone()).unwrap();
        request_and_wait_for_shutdown(&next, "test_exit")
            .await
            .unwrap();
        assert!(replacement.exited());
        assert!(!replacement.can_restart(path, true));
    }

    #[tokio::test]
    async fn controlled_shutdown_exits_service_without_changing_saved_settings() {
        let directory = test_directory();
        let (settings_path, remote_port, reserved) =
            write_isolated_service_settings(directory.path());
        let before = std::fs::read(&settings_path).unwrap();
        let (mut child, stderr_path) = spawn_runtime_worker(directory.path(), reserved);
        #[cfg(windows)]
        let _job = remote_service_job(&child).unwrap();
        let endpoint = wait_for_worker_endpoint(directory.path(), &mut child, &stderr_path).await;
        let report = request(&endpoint, "prepareShutdown", &json!({"reason":"test_exit"}))
            .await
            .unwrap();
        assert_eq!(report["status"], "stopped");
        assert_eq!(report["cleanup"]["complete"], true);
        let status = wait_for_child_exit(&mut child, Duration::from_secs(8)).await;
        assert!(status.success());
        assert_eq!(std::fs::read(settings_path).unwrap(), before);
        assert_service_ports_released(directory.path(), remote_port, endpoint.port).await;
    }

    #[tokio::test]
    #[ignore = "仅由隔离后台进程测试调用"]
    async fn runtime_worker() {
        if configure_test_paths().is_some() {
            run().await.unwrap();
        }
    }

    fn test_command(name: &str, directory: &Path) -> std::process::Command {
        let mut command = crate::process::hidden_command(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                &format!("service::tests::{name}"),
                "--ignored",
                "--nocapture",
            ])
            .env(TEST_DIRECTORY_ENV, directory)
            .env("PATH", "")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn owned_service_job_stops_service_and_releases_ports() {
        let directory = test_directory();
        let (_settings_path, remote_port, reserved) =
            write_isolated_service_settings(directory.path());

        let manager_guard =
            crate::ports::LoopbackPortGuard::listener(crate::tests::bind_loopback_std_listener().0);
        let manager_wake = manager_guard.shared_listener().unwrap();
        let launcher_guard =
            crate::ports::LoopbackPortGuard::listener(crate::tests::bind_loopback_std_listener().0);
        let launcher_control = launcher_guard.shared_listener().unwrap();
        let (helper, helper_port) = crate::tests::bind_loopback_std_listener();
        let starter_ports = [
            manager_wake.local_addr().unwrap().port(),
            launcher_control.local_addr().unwrap().port(),
            helper_port,
        ];

        let (mut child, stderr_path) = spawn_runtime_worker(directory.path(), reserved);
        let job = remote_service_job(&child).unwrap();
        let endpoint = wait_for_worker_endpoint(directory.path(), &mut child, &stderr_path).await;

        drop(manager_wake);
        drop(manager_guard);
        drop(launcher_control);
        drop(launcher_guard);
        drop(helper);
        for port in starter_ports {
            assert!(
                std::net::TcpListener::bind(("127.0.0.1", port)).is_ok(),
                "remote service retained starter port {port}"
            );
        }

        let status = request(&endpoint, "status", &json!({})).await.unwrap();
        assert_eq!(status["status"], "ok");
        assert_eq!(status["running"], true);
        assert_eq!(status["serviceProcessId"], endpoint.process_id);
        assert_eq!(status["zrok"]["installed"], false);
        let client = crate::tests::local_no_proxy_client();
        let health_url = format!("http://127.0.0.1:{}/health", endpoint.port);
        assert_eq!(
            client.get(&health_url).send().await.unwrap().status(),
            reqwest::StatusCode::FORBIDDEN
        );
        assert_eq!(
            client
                .get(&health_url)
                .bearer_auth(&endpoint.token)
                .header(reqwest::header::ORIGIN, "http://localhost")
                .send()
                .await
                .unwrap()
                .status(),
            reqwest::StatusCode::FORBIDDEN
        );

        drop(job);
        let _ = wait_for_child_exit(&mut child, Duration::from_secs(5)).await;
        assert_service_ports_released(directory.path(), remote_port, endpoint.port).await;
    }

    #[test]
    fn command_line_flag_detection_respects_quotes_and_token_boundaries() {
        assert!(command_line_has_flag(
            r#""C:\Program Files\Elves\elves.exe" --harness-service"#,
            "--harness-service"
        ));
        assert!(command_line_has_flag(
            r#""C:\Elves\elves.exe" --proxy-service --extra"#,
            "--proxy-service"
        ));
        assert!(command_line_has_flag(
            r#"elves.exe --shutdown-mode=uninstall --prepare-shutdown"#,
            "--shutdown-mode"
        ));
        assert!(!command_line_has_flag(
            r#""C:\Users\demo --harness-service\elves.exe""#,
            "--harness-service"
        ));
        assert!(!command_line_has_flag(
            r#""C:\Program Files\Elves\elves.exe" --harness-service-extra"#,
            "--harness-service"
        ));
        assert!(!command_line_has_flag(
            r#""C:\Program Files\Elves\elves.exe""#,
            "--harness-service"
        ));
    }

    #[test]
    fn installer_client_classification_separates_clients_from_services_and_unrelated_apps() {
        let candidate = |pid, ppid, exe: &str, cmd: Option<&str>, threads, access_denied| {
            ClientProcessCandidate {
                process_id: pid,
                parent_process_id: ppid,
                exe_file: exe.to_owned(),
                command_line: cmd.map(ToOwned::to_owned),
                thread_count: threads,
                access_denied,
            }
        };
        let known_harness = HashSet::from([300]);
        let known_proxy = HashSet::from([400, 502]);

        let plan = classify_installer_client_targets(
            100,
            &known_harness,
            &known_proxy,
            [
                // 当前安装 helper、无关进程和无线程错误快照均不纳入关闭目标。
                candidate(
                    100,
                    1,
                    "elves.exe",
                    Some("elves.exe --stop-clients"),
                    4,
                    false,
                ),
                candidate(101, 1, "elves-shutdown-helper.exe", None, 4, false),
                candidate(102, 1, "other-app.exe", Some("other-app.exe"), 8, false),
                candidate(103, 1, "other-manager.exe", None, 6, false),
                candidate(104, 1, "elves.exe", Some("elves.exe"), 0, false),
                // 正常运行的客户端（其拉起了 300 号 --harness-service）。
                candidate(
                    200,
                    1,
                    "ELVES.EXE",
                    Some(r#""C:\Elves\elves.exe""#),
                    20,
                    false,
                ),
                // 另一个未拉起服务端的客户端进程。
                candidate(
                    201,
                    1,
                    "elves.exe",
                    Some(r#""C:\Elves\elves.exe""#),
                    10,
                    false,
                ),
                // 读不到命令行的未知 elves.exe，需保守标记 confirmed_non_service = false。
                candidate(202, 1, "elves.exe", None, 5, false),
                // 服务端、代理服务与其他安装 helper 绝不能当成客户端提前关闭。
                candidate(
                    300,
                    200,
                    "elves.exe",
                    Some(r#""C:\Elves\elves.exe" --harness-service"#),
                    12,
                    false,
                ),
                candidate(
                    301,
                    200,
                    "elves.exe",
                    Some(r#""C:\Elves\elves.exe" --harness-service"#),
                    8,
                    false,
                ),
                candidate(400, 200, "elves.exe", None, 6, false),
                candidate(
                    401,
                    200,
                    "elves.exe",
                    Some(r#""C:\Elves\elves.exe" --proxy-service"#),
                    6,
                    false,
                ),
                candidate(
                    402,
                    1,
                    "elves.exe",
                    Some(r#""C:\Elves\elves.exe" --prepare-shutdown"#),
                    2,
                    false,
                ),
                // 独立代理管理器窗口应关闭；但由 elves-manager.exe 承载的 --proxy-service 或已知代理服务须排除。
                candidate(
                    500,
                    200,
                    "elves-manager.exe",
                    Some(r#""C:\Elves\elves-manager.exe""#),
                    15,
                    false,
                ),
                candidate(
                    501,
                    200,
                    "elves-manager.exe",
                    Some(r#""C:\Elves\elves-manager.exe" --proxy-service"#),
                    6,
                    false,
                ),
                candidate(502, 200, "elves-manager.exe", None, 6, false),
                // 高权限运行中的客户端触发 access_denied，需记录供安装器按需提权。
                candidate(600, 1, "elves.exe", None, 10, true),
            ],
        );

        assert_eq!(plan.managers, vec![500]);
        assert_eq!(plan.access_denied_pids, vec![600]);
        assert_eq!(
            plan.clients,
            vec![
                ClientShutdownTarget {
                    process_id: 200,
                    owns_live_harness_service: true,
                    confirmed_non_service: true,
                },
                ClientShutdownTarget {
                    process_id: 201,
                    owns_live_harness_service: false,
                    confirmed_non_service: true,
                },
                ClientShutdownTarget {
                    process_id: 202,
                    owns_live_harness_service: false,
                    confirmed_non_service: false,
                },
                ClientShutdownTarget {
                    process_id: 600,
                    owns_live_harness_service: false,
                    confirmed_non_service: false,
                },
            ]
        );
    }

    #[cfg(windows)]
    #[test]
    fn detaching_service_job_keeps_child_alive_after_job_handle_closes() {
        let mut child = spawn_sleeping_powershell_child();
        let job = remote_service_job(&child).unwrap();
        clear_job_kill_on_close(&job).unwrap();
        drop(job);
        std::thread::sleep(Duration::from_millis(200));
        assert!(
            child.try_wait().unwrap().is_none(),
            "解除 KILL_ON_JOB_CLOSE 后关闭 Job 句柄不能误杀后台服务进程"
        );
        let _ = child.kill();
        let _ = child.wait();
    }

    #[cfg(windows)]
    #[test]
    fn owned_service_job_state_detaches_immediately_when_registered_after_detach() {
        let mut child = spawn_sleeping_powershell_child();
        let mut state = OwnedServiceJobState::default();
        // 模拟安装器在服务启动窗口期内先调用 detach，随后 ensure_running 才将刚创建的 Job 写入状态。
        assert!(state.detach());
        assert!(!state.owns());
        let job = remote_service_job(&child).unwrap();
        state.register(job);
        assert!(!state.owns());
        assert!(state.take_on_startup_failure().is_none());

        std::thread::sleep(Duration::from_millis(200));
        assert!(
            child.try_wait().unwrap().is_none(),
            "启动窗口期先 detach 后 register 时必须立即清除 KILL_ON_JOB_CLOSE，不得强杀后台服务"
        );
        let _ = child.kill();
        let _ = child.wait();
    }

    #[cfg(windows)]
    #[test]
    fn relaunch_detach_supports_rollback_commit_and_nested_job_adoption() {
        let mut child = spawn_sleeping_powershell_child();
        let pid = child.id();

        let mut old_state = OwnedServiceJobState::default();
        old_state.register(remote_service_job(&child).unwrap());
        assert!(old_state.owns());

        // 1) 模拟新进程 spawn 失败后回滚：原 Job 句柄保留且恢复 KILL_ON_JOB_CLOSE。
        assert!(old_state.prepare_relaunch_detach());
        assert!(old_state.owns());
        old_state.rollback_relaunch_detach();
        assert!(old_state.owns());

        // 2) 模拟重启成功提交解绑：旧客户端关闭原 Job 句柄后，后台进程继续存活。
        assert!(old_state.prepare_relaunch_detach());
        old_state.commit_relaunch_detach();
        assert!(!old_state.owns());
        std::thread::sleep(Duration::from_millis(200));
        assert!(
            child.try_wait().unwrap().is_none(),
            "提交重启解绑后后台进程必须保持存活"
        );

        // 3) 模拟新客户端进程通过嵌套 Job 重新接管已存活的后台进程；新 Job 关闭时可回收子进程。
        let mut new_state = OwnedServiceJobState::default();
        let adopted = adopt_process_into_job(pid).unwrap();
        new_state.adopt_if_unowned(adopted);
        assert!(new_state.owns());
        drop(new_state);

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if child.try_wait().unwrap().is_some() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = child.kill();
        let _ = child.wait();
        panic!("新客户端接管后台 Job 后释放句柄应终止测试子进程");
    }

    #[test]
    fn client_shutdown_report_highlights_elevation_required() {
        let report = ClientShutdownReport {
            elevation_required: true,
            access_denied_pids: vec![1234, 5678],
            ..ClientShutdownReport::default()
        };
        let lines = report.summary_lines();
        assert!(
            lines
                .iter()
                .any(|line| line.contains("管理员权限") && line.contains("1234、5678"))
        );
        assert_eq!(ClientShutdownReport::ELEVATION_REQUIRED_EXIT_CODE, 740);
    }

    #[test]
    fn other_windows_session_filter_skips_cross_session_and_keeps_same_session() {
        assert!(should_skip_other_session(Some(1), Some(2)));
        assert!(should_skip_other_session(Some(2), Some(0)));
        assert!(!should_skip_other_session(Some(1), Some(1)));
        assert!(!should_skip_other_session(Some(1), None));
        assert!(!should_skip_other_session(None, Some(2)));
    }

    #[cfg(windows)]
    #[test]
    fn ensure_fresh_installer_close_token_creates_reuses_and_refreshes_near_expiry() {
        let directory = tempfile::tempdir().unwrap();
        let mut slot = None;

        let first = ensure_fresh_installer_close_token(
            directory.path(),
            &mut slot,
            INSTALLER_CLOSE_TOKEN_MIN_REMAINING,
        );
        assert!(first > 0);
        assert!(slot.is_some());
        assert!(
            elves_core::windows_integration::verify_installer_close_token_in(
                directory.path(),
                first as isize
            )
        );

        // 未临近过期时直接复用原令牌。
        let reused = ensure_fresh_installer_close_token(
            directory.path(),
            &mut slot,
            INSTALLER_CLOSE_TOKEN_MIN_REMAINING,
        );
        assert_eq!(reused, first);

        // 模拟临近过期（要求剩余时间 >= 全部 TTL）时触发自动刷新，替换旧 nonce。
        let refreshed = ensure_fresh_installer_close_token(
            directory.path(),
            &mut slot,
            Duration::from_millis(elves_core::windows_integration::INSTALLER_CLOSE_TOKEN_TTL_MS),
        );
        assert!(refreshed > 0);
        assert_ne!(refreshed, first);
        assert!(
            elves_core::windows_integration::verify_installer_close_token_in(
                directory.path(),
                refreshed as isize
            )
        );
        assert!(
            !elves_core::windows_integration::verify_installer_close_token_in(
                directory.path(),
                first as isize
            )
        );
    }

    #[cfg(windows)]
    #[test]
    fn terminate_installer_target_handles_graceful_wait_and_kill_modes() {
        let cases = [
            (
                "already_exited_graceful_2s_hide",
                true,
                Some(Duration::from_secs(2)),
                true,
            ),
            (
                "running_graceful_timeout_then_hide_and_kill",
                false,
                Some(Duration::from_millis(50)),
                true,
            ),
            ("running_direct_kill_without_hide", false, None, false),
        ];
        for (name, pre_exit, graceful_wait, hide_before_kill) in cases {
            let mut child = spawn_sleeping_powershell_child();
            let pid = child.id();
            if pre_exit {
                let _ = child.kill();
                let _ = child.wait();
            }
            let mut report = ClientShutdownReport::default();
            let closed =
                terminate_installer_target(&mut report, pid, graceful_wait, hide_before_kill);
            assert!(closed, "{name}: 应确认目标进程已关闭");
            assert!(
                report.still_running_clients.is_empty(),
                "{name}: 不应残留 still_running_clients"
            );
            assert!(
                !report.elevation_required && report.access_denied_pids.is_empty(),
                "{name}: 正常子进程不应触发提权标记"
            );
            let _ = child.wait();
        }
    }

    #[test]
    fn owned_unix_service_state_enforces_detach_self_pid_and_identity_guards() {
        let self_pid = 1000;
        let id_a = Some((
            111u64,
            std::path::PathBuf::from("/Applications/Elves.app/Contents/MacOS/elves"),
        ));
        let id_b = Some((222u64, std::path::PathBuf::from("/usr/bin/other")));

        let mut state = OwnedUnixServiceState::default();
        // 拒绝 PID 0 与自身 PID。
        assert!(!state.register_spawned(0, id_a.clone(), self_pid));
        assert!(!state.register_spawned(self_pid, id_a.clone(), self_pid));
        assert!(!state.adopt_running(self_pid, id_a.clone(), self_pid, false));
        assert!(state.snapshot_for_verification(self_pid).is_none());

        // 正常登记子进程并校验身份防 PID 复用。
        assert!(state.register_spawned(2001, id_a.clone(), self_pid));
        assert_eq!(
            state.snapshot_for_verification(self_pid),
            Some((2001, id_a.clone()))
        );
        assert!(OwnedUnixServiceState::verify_identity_match(
            &id_a,
            id_a.as_ref()
        ));
        assert!(!OwnedUnixServiceState::verify_identity_match(
            &id_a,
            id_b.as_ref()
        ));
        assert!(!OwnedUnixServiceState::verify_identity_match(&id_a, None));
        assert!(OwnedUnixServiceState::verify_identity_match(
            &None,
            id_a.as_ref()
        ));
        assert!(!OwnedUnixServiceState::verify_identity_match(&None, None));

        // 已有存活归属时，adopt 不得覆盖；失活时允许接管新 PID。
        assert!(!state.adopt_running(2002, id_b.clone(), self_pid, true));
        assert_eq!(state.pid, Some(2001));
        assert!(state.adopt_running(2002, id_b.clone(), self_pid, false));
        assert_eq!(state.pid, Some(2002));

        // 仅当 PID 与身份均未变化时才清理 stale 记录；不匹配 PID 不得误清。
        state.clear_if_matches(Some(2001));
        assert_eq!(state.pid, Some(2002));
        state.clear_stale_if_unchanged(2002, &id_a);
        assert_eq!(state.pid, Some(2002));
        state.clear_stale_if_unchanged(2002, &id_b);
        assert!(state.pid.is_none());

        // relaunch_detach 支持暂停接管与回滚恢复，提交后永久解绑。
        assert!(state.register_spawned(2003, id_a.clone(), self_pid));
        assert!(state.prepare_relaunch_detach());
        assert!(state.snapshot_for_verification(self_pid).is_none());
        assert!(!state.adopt_running(2004, id_b.clone(), self_pid, false));
        state.rollback_relaunch_detach();
        assert_eq!(
            state.snapshot_for_verification(self_pid),
            Some((2003, id_a.clone()))
        );
        state.commit_relaunch_detach();
        assert!(state.detached);
        assert!(state.pid.is_none());
        assert!(!state.register_spawned(2005, id_a.clone(), self_pid));
        assert!(!state.adopt_running(2005, id_a.clone(), self_pid, false));

        // detach 后永久禁止后续并发任务重新接管。
        let mut detached_state = OwnedUnixServiceState::default();
        assert!(detached_state.register_spawned(3001, id_a.clone(), self_pid));
        assert!(detached_state.detach());
        assert!(detached_state.detached);
        assert!(detached_state.pid.is_none());
        assert!(!detached_state.register_spawned(3002, id_a.clone(), self_pid));
        assert!(!detached_state.adopt_running(3002, id_a, self_pid, false));
        detached_state.clear_if_matches(None);
        assert!(detached_state.detached);
    }

    #[cfg(windows)]
    #[test]
    fn startup_owned_pid_guard_reaps_unready_child_on_drop_and_releases_when_taken() {
        let child = spawn_sleeping_powershell_child();
        let pid = child.id();
        {
            let _guard = StartupOwnedPidGuard::new(Some(child));
        }
        assert!(
            !elves_core::windows_integration::is_process_running(pid),
            "StartupOwnedPidGuard Drop 必须自动终止并回收未就绪子进程"
        );

        let mut guard = StartupOwnedPidGuard::new(Some(spawn_sleeping_powershell_child()));
        let mut taken = guard.take_child().expect("应能取出子进程移交 reaper");
        drop(guard);
        assert!(
            taken.try_wait().unwrap().is_none(),
            "take_child 后 Drop 不得误杀已就绪子进程"
        );
        let _ = taken.kill();
        let _ = taken.wait();
    }

    #[cfg(not(windows))]
    #[test]
    fn startup_owned_pid_guard_reaps_unready_unix_child_on_drop_and_releases_when_taken() {
        let spawn_sleeping_unix_child = || {
            elves_core::process::hidden_command("/bin/sleep")
                .arg("60")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("应能通过 elves_core::process 启动 /bin/sleep 测试子进程")
        };

        let child = spawn_sleeping_unix_child();
        let pid = child.id();
        {
            let _guard = StartupOwnedPidGuard::new(Some(child));
        }
        assert!(
            !elves_core::process::process_id_is_running(pid),
            "Unix 下 StartupOwnedPidGuard Drop 必须通过 SIGTERM/SIGKILL 终止并 wait 回收未就绪子进程"
        );

        let mut guard = StartupOwnedPidGuard::new(Some(spawn_sleeping_unix_child()));
        let mut taken = guard.take_child().expect("应能取出子进程移交 reaper");
        drop(guard);
        assert!(
            taken.try_wait().unwrap().is_none(),
            "Unix 下 take_child 后 Drop 不得误杀已就绪子进程"
        );
        let _ = taken.kill();
        let _ = taken.wait();
    }
}
