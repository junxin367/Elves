//! WSL 唤醒门控、9P UNC 路径防误唤醒检查与发行版前台活跃空闲时钟。

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use serde_json::json;

use super::probe::{decode_wsl_output, is_wsl_service_resource_error};
use super::{WakePolicy, WslStoppedError, record_blocked_stopped, record_wake};

/// `--list --running --quiet` 内存快照 TTL（1.5 秒，落在 OPT-046 要求的 1~2s 区间内）。
pub(crate) const RUNNING_WSL_CACHE_TTL: Duration = Duration::from_millis(1500);
const RUNNING_WSL_QUERY_TIMEOUT: Duration = Duration::from_secs(3);

struct RunningWslCacheEntry {
    checked_at: Instant,
    distributions: Arc<Vec<String>>,
    expired: bool,
}

static RUNNING_WSL_CACHE: OnceLock<RwLock<Option<RunningWslCacheEntry>>> = OnceLock::new();
static RUNNING_WSL_CACHE_EPOCH: AtomicU64 = AtomicU64::new(1);
type RunningWslInflightSlot = (u64, tokio::sync::watch::Receiver<Option<Arc<Vec<String>>>>);
static RUNNING_WSL_INFLIGHT: OnceLock<Mutex<Option<RunningWslInflightSlot>>> = OnceLock::new();
static PROCESS_START_AT: OnceLock<Instant> = OnceLock::new();
static FOREGROUND_ACTIVITY: OnceLock<RwLock<HashMap<String, Instant>>> = OnceLock::new();

#[cfg(test)]
static TEST_DISTRO_RUNNING_OVERRIDES: OnceLock<RwLock<HashMap<String, bool>>> = OnceLock::new();

struct RunningWslInflightGuard(u64);
impl Drop for RunningWslInflightGuard {
    fn drop(&mut self) {
        if let Some(inflight) = RUNNING_WSL_INFLIGHT.get() {
            let mut guard = inflight.lock().unwrap_or_else(|e| e.into_inner());
            if guard.as_ref().is_some_and(|(ep, _)| *ep == self.0) {
                *guard = None;
            }
        }
    }
}

fn process_started_at() -> Instant {
    *PROCESS_START_AT.get_or_init(Instant::now)
}

fn foreground_activity_map() -> &'static RwLock<HashMap<String, Instant>> {
    FOREGROUND_ACTIVITY.get_or_init(|| RwLock::new(HashMap::new()))
}

fn normalize_distro_key(distro: &str) -> String {
    distro.trim().to_ascii_lowercase()
}

fn valid_running_distro_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('-')
        && !name.starts_with("docker-desktop")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn parse_running_wsl_names(bytes: &[u8]) -> Vec<String> {
    let text = decode_wsl_output(bytes);
    text.lines()
        .map(|line| line.trim().trim_start_matches('\u{feff}').to_owned())
        .filter(|name| valid_running_distro_name(name))
        .collect()
}

fn distribution_in_list(distribution: &str, running: &[String]) -> bool {
    !distribution.is_empty()
        && running
            .iter()
            .any(|name| name.eq_ignore_ascii_case(distribution))
}

fn update_running_wsl_cache_if_epoch(
    distributions: Vec<String>,
    expected_epoch: u64,
) -> Arc<Vec<String>> {
    let shared = Arc::new(distributions);
    let cache = RUNNING_WSL_CACHE.get_or_init(|| RwLock::new(None));
    let mut guard = cache.write().unwrap_or_else(|e| e.into_inner());
    if RUNNING_WSL_CACHE_EPOCH.load(Ordering::Acquire) == expected_epoch {
        *guard = Some(RunningWslCacheEntry {
            checked_at: Instant::now(),
            distributions: shared.clone(),
            expired: false,
        });
    }
    shared
}

/// 标记当前 `--list --running` 快照失效并推进单调代次（保留旧 `distributions` 供超时 `stale` 兜底，
/// 同时清理早于新代次的在途 singleflight 槽位，防止紧随唤醒后的 `RequireRunning` 挂到 pre-wake 旧查询）。
pub(crate) fn invalidate_running_wsl_cache() {
    let next_epoch = RUNNING_WSL_CACHE_EPOCH.fetch_add(1, Ordering::AcqRel) + 1;
    if let Some(cache) = RUNNING_WSL_CACHE.get()
        && let Some(entry) = cache.write().unwrap_or_else(|e| e.into_inner()).as_mut()
    {
        entry.expired = true;
    }
    if let Some(inflight) = RUNNING_WSL_INFLIGHT.get() {
        let mut guard = inflight.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|(ep, _)| *ep < next_epoch) {
            *guard = None;
        }
    }
}

fn cached_running_wsl_distributions() -> Option<Vec<String>> {
    RUNNING_WSL_CACHE
        .get_or_init(|| RwLock::new(None))
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .filter(|entry| !entry.expired && entry.checked_at.elapsed() < RUNNING_WSL_CACHE_TTL)
        .map(|entry| entry.distributions.as_ref().clone())
}

fn stale_running_wsl_distributions() -> Vec<String> {
    RUNNING_WSL_CACHE
        .get_or_init(|| RwLock::new(None))
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(|entry| entry.distributions.as_ref().clone())
        .unwrap_or_default()
}

async fn query_running_wsl_distributions_raw() -> Option<Vec<String>> {
    if !cfg!(windows) {
        return Some(Vec::new());
    }
    let mut command = elves_core::process::hidden_tokio_wsl_supervised_command();
    command
        .args(["--list", "--running", "--quiet"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let Ok(child) = command.spawn() else {
        return None;
    };
    let Ok(Some(output)) =
        super::supervision::wait_untargeted_child_output(child, RUNNING_WSL_QUERY_TIMEOUT).await
    else {
        return None;
    };
    if !output.status.success() {
        let err_text = decode_wsl_output(&output.stderr);
        let out_text = decode_wsl_output(&output.stdout);
        let detail = if !err_text.is_empty() {
            err_text
        } else {
            out_text
        };
        if is_wsl_service_resource_error(&detail, output.status.code()) {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "harness.running_wsl_system_error",
                json!({ "error": detail }),
            );
        }
        return None;
    }
    Some(parse_running_wsl_names(&output.stdout))
}

fn query_running_wsl_distributions_sync_raw() -> Option<Vec<String>> {
    if !cfg!(windows) {
        return Some(Vec::new());
    }
    let mut command =
        elves_core::process::hidden_command(elves_core::process::resolve_wsl_executable());
    command
        .args(["--list", "--running", "--quiet"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let Ok(mut child) = command.spawn() else {
        return None;
    };
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut reader) = stdout_pipe {
            let _ = std::io::Read::read_to_end(&mut reader, &mut buf);
        }
        buf
    });
    let err_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut reader) = stderr_pipe {
            let _ = std::io::Read::read_to_end(&mut reader, &mut buf);
        }
        buf
    });
    let status = match elves_core::process::wait_child_with_timeout(
        &mut child,
        RUNNING_WSL_QUERY_TIMEOUT,
        Duration::from_millis(20),
        true,
        |_| {},
    ) {
        elves_core::process::ChildWaitOutcome::Exited(status) => status,
        _ => return None,
    };
    let stdout = out_thread.join().unwrap_or_default();
    let _stderr = err_thread.join().unwrap_or_default();
    if !status.success() {
        return None;
    }
    Some(parse_running_wsl_names(&stdout))
}

/// 直接刷新一次运行中 WSL 发行版列表并回写 1.5s 共享缓存；不唤醒任何已停止发行版。
/// 探测超时或瞬态失败时不覆写既有缓存，避免将瞬态故障误判为全部发行版停机。
pub(crate) async fn running_wsl_distributions_fresh() -> Vec<String> {
    let start_epoch = RUNNING_WSL_CACHE_EPOCH.load(Ordering::Acquire);
    match Box::pin(query_running_wsl_distributions_raw()).await {
        Some(list) => update_running_wsl_cache_if_epoch(list, start_epoch)
            .as_ref()
            .clone(),
        None => stale_running_wsl_distributions(),
    }
}

/// 当前正在运行的 WSL 发行版名称列表（1.5s TTL 内存缓存 + singleflight 去重，零唤醒）。
/// 缓存未命中慢路径经 `Box::pin` 堆化，避免整条子进程查询状态机按值内联进上层大型 async fn 撑爆 Windows 1MB 默认栈。
pub(crate) async fn running_wsl_distributions() -> Vec<String> {
    if !cfg!(windows) {
        return Vec::new();
    }
    if let Some(cached) = cached_running_wsl_distributions() {
        return cached;
    }
    Box::pin(running_wsl_distributions_slow()).await
}

async fn running_wsl_distributions_slow() -> Vec<String> {
    for _ in 0..2 {
        let mut rx = {
            let inflight = RUNNING_WSL_INFLIGHT.get_or_init(|| Mutex::new(None));
            let mut guard = inflight.lock().unwrap_or_else(|e| e.into_inner());
            let current_epoch = RUNNING_WSL_CACHE_EPOCH.load(Ordering::Acquire);
            if let Some((_, existing_rx)) = guard.as_ref().filter(|(ep, _)| *ep == current_epoch) {
                existing_rx.clone()
            } else {
                let (tx, rx) = tokio::sync::watch::channel(None);
                *guard = Some((current_epoch, rx.clone()));
                drop(guard);
                tokio::spawn(async move {
                    let _guard = RunningWslInflightGuard(current_epoch);
                    let shared = match query_running_wsl_distributions_raw().await {
                        Some(list) => update_running_wsl_cache_if_epoch(list, current_epoch),
                        None => Arc::new(stale_running_wsl_distributions()),
                    };
                    let _ = tx.send(Some(shared));
                });
                rx
            }
        };
        loop {
            if let Some(shared) = rx.borrow().clone() {
                return shared.as_ref().clone();
            }
            if rx.changed().await.is_err() {
                break;
            }
        }
    }
    running_wsl_distributions_fresh().await
}

fn running_wsl_distributions_cached_or_sync() -> Vec<String> {
    if !cfg!(windows) {
        return Vec::new();
    }
    if let Some(cached) = cached_running_wsl_distributions() {
        return cached;
    }
    let start_epoch = RUNNING_WSL_CACHE_EPOCH.load(Ordering::Acquire);
    match query_running_wsl_distributions_sync_raw() {
        Some(list) => update_running_wsl_cache_if_epoch(list, start_epoch)
            .as_ref()
            .clone(),
        None => stale_running_wsl_distributions(),
    }
}

#[cfg(test)]
fn test_distro_running_override(distro: &str) -> Option<bool> {
    let key = normalize_distro_key(distro);
    if key.is_empty() {
        return None;
    }
    TEST_DISTRO_RUNNING_OVERRIDES
        .get_or_init(|| RwLock::new(HashMap::new()))
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .copied()
}

/// 异步检查目标 WSL 发行版当前是否处于 `Running` 态（零唤醒）。
pub(crate) async fn is_wsl_running(distro: &str) -> bool {
    let trimmed = distro.trim();
    if trimmed.is_empty() {
        return false;
    }
    #[cfg(test)]
    if let Some(overridden) = test_distro_running_override(trimmed) {
        return overridden;
    }
    let running = running_wsl_distributions().await;
    distribution_in_list(trimmed, &running)
}

/// 同步检查目标 WSL 发行版当前是否处于 `Running` 态（零唤醒，命中 1.5s 缓存或执行有界同步探测）。
pub(crate) fn is_wsl_running_sync(distro: &str) -> bool {
    let trimmed = distro.trim();
    if trimmed.is_empty() {
        return false;
    }
    #[cfg(test)]
    if let Some(overridden) = test_distro_running_override(trimmed) {
        return overridden;
    }
    let running = running_wsl_distributions_cached_or_sync();
    distribution_in_list(trimmed, &running)
}

/// 按 [`WakePolicy`] 执行跨 WSL 边界准入检查（异步）：
/// - `RequireRunning`：目标未运行时递增 `blocked_stopped_count` 并返回 [`WslStoppedError`]，零唤醒；
/// - `AllowWake(reason)`：用户前台动作刷新活跃时钟；若当前未运行则记录 `wsl_gateway.wake` 诊断并递增 `wake_count`。
pub(crate) async fn check_wsl_wake(
    distro: &str,
    policy: WakePolicy,
) -> Result<(), WslStoppedError> {
    let trimmed = distro.trim();
    let distro_lower = normalize_distro_key(trimmed);
    let running = is_wsl_running(trimmed).await;
    apply_wake_policy_decision(trimmed, &distro_lower, running, policy)
}

/// 按 [`WakePolicy`] 执行跨 WSL 边界准入检查（同步版本，供同步文件访问路径使用）。
pub(crate) fn check_wsl_wake_sync(distro: &str, policy: WakePolicy) -> Result<(), WslStoppedError> {
    let trimmed = distro.trim();
    let distro_lower = normalize_distro_key(trimmed);
    let running = is_wsl_running_sync(trimmed);
    apply_wake_policy_decision(trimmed, &distro_lower, running, policy)
}

#[cfg(test)]
fn test_distro_counters() -> &'static Mutex<HashMap<String, (u64, u64)>> {
    static COUNTERS: OnceLock<Mutex<HashMap<String, (u64, u64)>>> = OnceLock::new();
    COUNTERS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(test)]
pub(crate) fn wake_count_for_distro_for_test(distro: &str) -> u64 {
    let key = normalize_distro_key(distro);
    test_distro_counters()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .map_or(0, |(w, _)| *w)
}

#[cfg(test)]
pub(crate) fn blocked_stopped_count_for_distro_for_test(distro: &str) -> u64 {
    let key = normalize_distro_key(distro);
    test_distro_counters()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .map_or(0, |(_, b)| *b)
}

#[cfg(test)]
pub(crate) fn assert_stopped_zero_wake_for_test(
    distro: &str,
    before_wakes: u64,
    before_blocked: u64,
    min_blocks: u64,
) {
    let after_wakes = wake_count_for_distro_for_test(distro);
    let after_blocked = blocked_stopped_count_for_distro_for_test(distro);
    assert_eq!(after_wakes, before_wakes, "停机全链路唤醒计数必须为 0");
    assert!(
        after_blocked >= before_blocked + min_blocks,
        "停机门控必须递增 blocked_stopped_count (before={before_blocked}, after={after_blocked}, min={min_blocks})"
    );
}

fn apply_wake_policy_decision(
    distro: &str,
    distro_lower: &str,
    running: bool,
    policy: WakePolicy,
) -> Result<(), WslStoppedError> {
    match policy {
        WakePolicy::RequireRunning => {
            if running {
                Ok(())
            } else {
                record_blocked_stopped();
                #[cfg(test)]
                if !distro_lower.is_empty() {
                    test_distro_counters()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .entry(distro_lower.to_owned())
                        .or_insert((0, 0))
                        .1 += 1;
                }
                Err(WslStoppedError::new(distro))
            }
        }
        WakePolicy::AllowWake(reason) => {
            if !distro_lower.is_empty() && reason.refreshes_foreground_activity() {
                record_foreground_activity(distro_lower);
            }
            if !distro_lower.is_empty() && !running {
                record_wake();
                #[cfg(test)]
                {
                    test_distro_counters()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .entry(distro_lower.to_owned())
                        .or_insert((0, 0))
                        .0 += 1;
                }
                invalidate_running_wsl_cache();
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "wsl_gateway.wake",
                    json!({
                        "distro": distro,
                        "distroLower": distro_lower,
                        "reason": reason.as_str(),
                    }),
                );
            }
            Ok(())
        }
    }
}

/// 从任意路径中识别 WSL UNC 发行版名（支持 `\\wsl.localhost\<distro>\...`、`\\wsl$\<distro>\...`
/// 以及 `\\?\UNC\wsl.localhost\<distro>\...`、`\\?\UNC\wsl$\<distro>\...` 与正斜杠变体）。
/// 非 WSL UNC 路径返回 `None`。
pub(crate) fn extract_wsl_unc_distro(path: &Path) -> Option<String> {
    let raw = path.to_string_lossy();
    elves_core::strip_extended_and_parse_wsl_unc(&raw)
        .1
        .map(|(distro, _)| distro)
}

/// 9P UNC 路径异步门控：任何 `std::fs` / `tokio::fs` / `notify` 访问前必须经此门控，
/// 防止 Windows 9P 文件系统调用隐式唤醒已停止的 WSL 发行版。
pub(crate) async fn guard_wsl_unc_path(
    path: &Path,
    policy: WakePolicy,
) -> Result<(), WslStoppedError> {
    let Some(distro) = extract_wsl_unc_distro(path) else {
        return Ok(());
    };
    check_wsl_wake(&distro, policy).await
}

/// 9P UNC 路径同步门控（供同步 `std::fs` / `notify` 路径使用）。
pub(crate) fn guard_wsl_unc_path_sync(
    path: &Path,
    policy: WakePolicy,
) -> Result<(), WslStoppedError> {
    let Some(distro) = extract_wsl_unc_distro(path) else {
        return Ok(());
    };
    check_wsl_wake_sync(&distro, policy)
}

/// 记录指定 WSL 发行版的一次真实前台活动（仅真实用户交互与活跃轮次调用，被动后台轮询禁止调用）。
pub(crate) fn record_foreground_activity(distro_lower: &str) {
    let key = normalize_distro_key(distro_lower);
    if key.is_empty() {
        return;
    }
    let _ = process_started_at();
    foreground_activity_map()
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, Instant::now());
}

/// 返回指定 WSL 发行版距上次前台活跃已经过的空闲时长（未记录前台活动时以进程启动时刻为基准）。
pub(crate) fn idle_duration(distro_lower: &str) -> Duration {
    let key = normalize_distro_key(distro_lower);
    let baseline = process_started_at();
    if key.is_empty() {
        return baseline.elapsed();
    }
    let last = foreground_activity_map()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .copied()
        .unwrap_or(baseline);
    last.elapsed()
}

/// 测试专用 RAII 守卫：按发行版独立覆盖 `is_wsl_running` 结果，退出作用域自动恢复，
/// 避免 `--test-threads=8` 并行测试互相干扰。
#[cfg(test)]
pub(crate) struct TestWslRunningOverride {
    distro_lower: String,
    previous: Option<bool>,
}

#[cfg(test)]
impl Drop for TestWslRunningOverride {
    fn drop(&mut self) {
        if let Some(map) = TEST_DISTRO_RUNNING_OVERRIDES.get() {
            let mut guard = map.write().unwrap_or_else(|e| e.into_inner());
            match self.previous {
                Some(prev) => {
                    guard.insert(self.distro_lower.clone(), prev);
                }
                None => {
                    guard.remove(&self.distro_lower);
                }
            }
        }
    }
}

#[cfg(test)]
pub(crate) fn override_wsl_running_for_test(distro: &str, running: bool) -> TestWslRunningOverride {
    let distro_lower = normalize_distro_key(distro);
    let map = TEST_DISTRO_RUNNING_OVERRIDES.get_or_init(|| RwLock::new(HashMap::new()));
    let previous = map
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .insert(distro_lower.clone(), running);
    TestWslRunningOverride {
        distro_lower,
        previous,
    }
}

#[cfg(test)]
pub(crate) fn set_foreground_idle_for_test(distro: &str, elapsed: Duration) {
    let key = normalize_distro_key(distro);
    if key.is_empty() {
        return;
    }
    let target_instant = Instant::now()
        .checked_sub(elapsed)
        .unwrap_or_else(process_started_at);
    foreground_activity_map()
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, target_instant);
}

#[cfg(test)]
pub(crate) fn clear_foreground_activity_for_test(distro: &str) {
    let key = normalize_distro_key(distro);
    if let Some(map) = FOREGROUND_ACTIVITY.get() {
        map.write().unwrap_or_else(|e| e.into_inner()).remove(&key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wsl_gateway::{WakeReason, metrics_snapshot};

    #[tokio::test]
    async fn wake_policy_blocks_stopped_and_counts_explicit_wake() {
        let distro = "opt046-unit-stopped-distro";
        let _guard = override_wsl_running_for_test(distro, false);

        let before = metrics_snapshot();
        let err = check_wsl_wake(distro, WakePolicy::RequireRunning)
            .await
            .expect_err("Stopped 发行版在 RequireRunning 下必须拦截");
        assert_eq!(err.distro, distro);
        let after_block = metrics_snapshot();
        assert!(after_block.blocked_stopped_count >= before.blocked_stopped_count + 1);
        assert_eq!(after_block.wake_count, before.wake_count);

        check_wsl_wake(distro, WakePolicy::AllowWake(WakeReason::UserSendOrCreate))
            .await
            .expect("AllowWake 应放行");
        let after_wake = metrics_snapshot();
        assert!(after_wake.wake_count >= after_block.wake_count + 1);
    }

    #[tokio::test]
    async fn guard_wsl_unc_path_intercepts_all_unc_forms_and_ignores_local_paths() {
        let distro = "opt046-unc-stopped";
        let _guard = override_wsl_running_for_test(distro, false);

        for raw in [
            format!(r"\\wsl.localhost\{distro}\home\elves-test\CLAUDE.md"),
            format!(r"\\wsl$\{distro}\home\elves-test\GEMINI.md"),
            format!(r"\\?\UNC\wsl.localhost\{distro}\home\elves-test\README.md"),
            format!(r"\\?\UNC\wsl$\{distro}\home\elves-test\SKILL.md"),
        ] {
            let p = Path::new(&raw);
            assert_eq!(extract_wsl_unc_distro(p).as_deref(), Some(distro));
            assert!(
                guard_wsl_unc_path(p, WakePolicy::RequireRunning)
                    .await
                    .is_err(),
                "异步 9P 门控必须拦截 {raw}"
            );
            assert!(
                guard_wsl_unc_path_sync(p, WakePolicy::RequireRunning).is_err(),
                "同步 9P 门控必须拦截 {raw}"
            );
        }

        let local = Path::new(r"C:\fixture\project\README.md");
        assert_eq!(extract_wsl_unc_distro(local), None);
        assert!(
            guard_wsl_unc_path(local, WakePolicy::RequireRunning)
                .await
                .is_ok()
        );
        assert!(guard_wsl_unc_path_sync(local, WakePolicy::RequireRunning).is_ok());

        let running_distro = "opt046-unc-running";
        let _run_guard = override_wsl_running_for_test(running_distro, true);
        let running_path = format!(r"\\wsl.localhost\{running_distro}\home\elves-test\a.md");
        assert!(
            guard_wsl_unc_path(Path::new(&running_path), WakePolicy::RequireRunning)
                .await
                .is_ok()
        );
    }

    #[test]
    fn foreground_activity_clock_tracks_idle_and_resets_on_activity() {
        let distro = "opt046-idle-clock-distro";
        set_foreground_idle_for_test(distro, Duration::from_secs(360));
        assert!(idle_duration(distro) >= Duration::from_secs(359));

        record_foreground_activity(distro);
        assert!(idle_duration(distro) < Duration::from_secs(5));
        clear_foreground_activity_for_test(distro);
    }

    #[test]
    fn opt046_r3_must1_invalidate_evicts_old_inflight_and_preserves_stale_fallback() {
        let ep_before = loop {
            let ep = RUNNING_WSL_CACHE_EPOCH.load(Ordering::Acquire);
            let _ = update_running_wsl_cache_if_epoch(vec!["opt046-stale-keep".into()], ep);
            if stale_running_wsl_distributions() == vec!["opt046-stale-keep".to_owned()] {
                break ep;
            }
        };
        let inflight = RUNNING_WSL_INFLIGHT.get_or_init(|| Mutex::new(None));
        let (_tx_old, rx_old) = tokio::sync::watch::channel(None);
        *inflight.lock().unwrap_or_else(|e| e.into_inner()) = Some((ep_before, rx_old));
        invalidate_running_wsl_cache();
        assert!(
            cached_running_wsl_distributions().is_none(),
            "失效后不得再直接命中旧 TTL 缓存"
        );
        assert_eq!(
            stale_running_wsl_distributions(),
            vec!["opt046-stale-keep".to_owned()],
            "失效后必须保留上次已知快照供超时 stale 回退"
        );
        assert!(
            inflight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .is_none_or(|(ep, _)| *ep > ep_before),
            "invalidate 必须清掉早于新代次的旧单飞槽位"
        );
        // 用远大于当前并发推进范围的未来代次隔离并行测试中的 invalidate，聚焦验证 Guard 代次匹配。
        let ep_future = RUNNING_WSL_CACHE_EPOCH
            .load(Ordering::Acquire)
            .saturating_add(100_000);
        let (_tx_new, rx_new) = tokio::sync::watch::channel(None);
        *inflight.lock().unwrap_or_else(|e| e.into_inner()) = Some((ep_future, rx_new));
        drop(RunningWslInflightGuard(ep_before));
        assert!(
            inflight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .is_some_and(|(ep, _)| *ep == ep_future),
            "旧代次 Guard drop 不得误清新一代单飞槽位"
        );
        drop(RunningWslInflightGuard(ep_future));
        assert!(
            inflight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .is_none_or(|(ep, _)| *ep != ep_future),
            "同代次 Guard drop 必须清理自身单飞槽位"
        );
        if let Some(cache) = RUNNING_WSL_CACHE.get() {
            let mut guard = cache.write().unwrap_or_else(|e| e.into_inner());
            if guard
                .as_ref()
                .is_some_and(|e| e.distributions.as_slice() == ["opt046-stale-keep"])
            {
                *guard = None;
            }
        }
    }
}
