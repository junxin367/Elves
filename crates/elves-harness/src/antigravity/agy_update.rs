//! agy CLI 更新治理。
//!
//! 用户要求（2026-12-05）：
//! 1. Elves 启动的所有 agy 进程在运行期间一律禁用 agy 自带的后台自动更新（`AGY_CLI_DISABLE_AUTO_UPDATE=true`）：
//!    它的后台更新进程会无隐藏窗口地再拉起 `agy.exe --version`，在 Windows 11 上弹窗，违反“后台命令无窗口”的硬规则。
//! 2. 但不能整体禁用更新：**启动程序时自动更新一次**，之后在实例**空闲**时再更新。
//! 3. **更新对用户完全无感**：不弹任何提示，界面上不显示更新中、成功或失败（后续由用户另行设计交互），
//!    只写诊断日志 `harness.antigravity_update` 供排查；失败后台静默退避重试。
//! 4. **任何情况下启动会话都不能被更新拖住**（用户要求）：更新绝不持有锁、绝不让会话等待。
//!
//! 因此“互斥”只发生在更新一侧——更新自己让路，从不让用户让路：
//! - 更新只在该实例没有任何 Elves 启动的 agy 进程时才开始（进程用“租约”登记，只计数，不加锁、不等待）；
//! - 更新进行中用户启动会话：会话照常立即启动，不等更新。官方更新器替换文件的方式未能验证，所以保留两道兜底：
//!   启动命令在更新进行中失败（例如替换文件的瞬间路径短暂不存在）会短暂重试；更新自己若因文件被占用失败，
//!   只是静默记一次失败并退避重试。
//!
//! 触发规则：
//! - 只更新用户在「设置 → 会话实例」里显式启用的实例（由调用方过滤，默认关闭的实例不替用户更新）。
//! - 检查间隔：更新成功或已是最新后 24 小时再检查；失败后按 1、2、4、8、12 小时退避。
//!   后台调度只在“到期但被挡住”时才每 2 分钟做一次本地复查（不发网络请求），其余时间按下次到期时间休眠，最长 30 分钟。
//! - 本进程第一次尝试（即“启动时更新一次”）只要求没有会话进程在运行；之后的空闲更新还要求最近一个会话进程退出后
//!   已安静 10 分钟，降低刚收尾、马上要接着聊的用户与更新撞上的概率。
//! - “空闲”只看会话：Elves 窗口还开着、没有会话在执行就算空闲。额度监控、额度探测、模型目录探测等后台辅助进程
//!   不算会话活动——更新前会先关闭该实例的额度监控终端（页面可见时它每分钟刷新，会一直占着 agy）。
//! - WSL 发行版没在运行时不为更新而唤醒它，等它被用户启动后再更新。
//!
//! 实现要点：
//! - 更新用官方 `agy update`（没有“仅检查”选项：已最新输出 “You are already on the latest version.”，
//!   更新成功输出 “Update successful! Please restart agy.”，字符串取自 agy 1.5.24 二进制）。
//! - 运行 `agy update` 本身不设禁用变量（并显式清除继承来的该变量），避免它同时禁掉手动更新。
//! - 本模块只管 Elves 自己启动的 agy；用户在外部终端里运行的 agy 不受控：若它占着文件导致更新失败，
//!   记为失败并退避重试，绝不结束别人的进程。

use std::collections::HashMap;
use std::future::Future;
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::Context;
use serde_json::json;

use super::acp::EnvConfig;
pub(crate) use super::quota_tui::{AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE};

/// 更新成功或已是最新后，隔多久再检查一次。官方发版以天为单位，每天一次足够，且每次启动程序还会再查一次。
const RECHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
/// 失败退避的起点与上限：1、2、4、8、12 小时。断网或下载被拦截的环境不会每小时白白重试。
const RETRY_BASE: Duration = Duration::from_secs(60 * 60);
const RETRY_MAX: Duration = Duration::from_secs(12 * 60 * 60);
/// `agy update` 要下载约 250 MB，给足时间；超时则结束该进程并记为失败。更新不占锁，慢只影响更新自己。
const UPDATE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const OUTPUT_LIMIT: usize = 16 * 1024;
/// 空闲更新要求最近一个会话进程退出后已安静多久。会话进程自己在空闲 5 分钟后被回收，所以距最后一次对话约 15 分钟。
pub(super) const QUIET_BEFORE_IDLE_UPDATE: Duration = Duration::from_secs(10 * 60);
/// 到期但被挡住（有会话进程、刚用过）时的本地复查间隔；只读内存状态，不发起网络请求。
const BLOCKED_RETRY: Duration = Duration::from_secs(2 * 60);
/// 等待 WSL 发行版被用户启动时的复查间隔；每次要执行一次 `wsl.exe --list --running`，所以放慢。
const DISTRIBUTION_RETRY: Duration = Duration::from_secs(10 * 60);
/// 调度器单次休眠的上下限：上限保证新启用的实例最迟 30 分钟内被发现，下限避免空转。
const MAX_SLEEP: Duration = Duration::from_secs(30 * 60);
const MIN_SLEEP: Duration = Duration::from_secs(30);
/// 更新到期后被挡住超过这么久，写一条诊断日志（只写一次），避免“一直没更新”却毫无线索。
const BLOCKED_NOTICE_AFTER: Duration = Duration::from_secs(6 * 60 * 60);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Trigger {
    /// 本进程第一次尝试，即“启动程序时更新一次”（含运行中新启用的实例）。
    Startup,
    /// 之后到期的空闲检查。
    Idle,
    /// 用户在「设置 → 会话实例」手动触发的升级。
    Manual,
}

impl Trigger {
    fn label(self) -> &'static str {
        match self {
            Self::Startup => "startup",
            Self::Idle => "idle",
            Self::Manual => "manual",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum UpdateOutcome {
    UpToDate,
    Updated,
    Failed(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ManualUpdateOutcome {
    pub outcome: UpdateOutcome,
    pub output: String,
}

#[derive(Clone, Debug)]
pub(crate) enum ManualUpdateBlocked {
    Updating,
    SessionRunning(usize),
    Unauthorized(crate::ApiError),
}

#[derive(Clone, Debug, Default)]
struct State {
    /// 正在执行 `agy update`。
    updating: bool,
    /// `None` 表示本进程还没尝试过。
    next_attempt: Option<Instant>,
    /// 连续失败次数，用于退避；成功后清零。
    failures: u32,
    /// 当前登记的会话类进程数。
    session_leases: usize,
    /// 当前登记的后台辅助进程数。
    helper_leases: usize,
    /// 最近一次会话类进程登记或退出的时间。
    last_session_activity: Option<Instant>,
    blocked_since: Option<Instant>,
    blocked_logged: bool,
}

#[derive(Default)]
struct Registry {
    states: Mutex<HashMap<String, State>>,
}

fn registry() -> &'static Registry {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    REGISTRY.get_or_init(Registry::default)
}

fn with_state<R>(instance_id: &str, f: impl FnOnce(&mut State) -> R) -> R {
    let mut states = registry().states.lock().unwrap_or_else(|e| e.into_inner());
    f(states.entry(instance_id.to_owned()).or_default())
}

/// 进程类别。两类都会让更新让路，区别在于是否算“用户在用”：
/// - `Session`：用户驱动的会话进程（对话、打开历史、`/rewind`、回退终端），算会话活动，更新会等它们退出并安静一段时间；
/// - `Helper`：后台辅助进程（额度监控与探测、模型目录探测），不算会话活动，更新前会先关掉长期存活的额度监控。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum LeaseKind {
    Session,
    Helper,
}

/// Elves 启动的 agy 进程在其整个生命周期内持有的登记：只计数，不加锁，取得它永远不会等待、不会失败。
/// 更新据此判断“有没有 agy 在运行”，有就让路。
pub(crate) struct AgyProcessLease {
    instance_id: String,
    kind: LeaseKind,
}

impl AgyProcessLease {
    fn new(config: &EnvConfig, kind: LeaseKind) -> Self {
        let instance_id = config.instance_id();
        with_state(&instance_id, |state| match kind {
            LeaseKind::Session => {
                state.session_leases += 1;
                state.last_session_activity = Some(Instant::now());
            }
            LeaseKind::Helper => state.helper_leases += 1,
        });
        Self { instance_id, kind }
    }

    /// 该实例此刻是否正在执行 `agy update`（启动命令失败时据此决定是否短暂重试）。
    pub(super) fn update_in_flight(&self) -> bool {
        is_updating(&self.instance_id)
    }
}

impl Drop for AgyProcessLease {
    fn drop(&mut self) {
        with_state(&self.instance_id, |state| match self.kind {
            LeaseKind::Session => {
                state.session_leases = state.session_leases.saturating_sub(1);
                state.last_session_activity = Some(Instant::now());
            }
            LeaseKind::Helper => state.helper_leases = state.helper_leases.saturating_sub(1),
        });
    }
}

/// 登记一个会话类 agy 进程（`agy acp` 会话、历史同步、`/rewind`、回退终端）。
pub(super) fn lease(config: &EnvConfig) -> AgyProcessLease {
    AgyProcessLease::new(config, LeaseKind::Session)
}

/// 登记一个后台辅助 agy 进程（额度监控与探测、模型目录探测、版本探测）：不算会话活动。
pub(crate) fn lease_helper(config: &EnvConfig) -> AgyProcessLease {
    AgyProcessLease::new(config, LeaseKind::Helper)
}

pub(crate) fn session_leases_count(instance_id: &str) -> usize {
    with_state(instance_id, |state| state.session_leases)
}

fn is_updating(instance_id: &str) -> bool {
    with_state(instance_id, |state| state.updating)
}

/// 更新被取消（任务被中止）时把状态从“更新中”还原，避免该实例之后再也不更新。
struct UpdatingGuard<'a> {
    instance_id: &'a str,
    finished: bool,
}

impl Drop for UpdatingGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            with_state(self.instance_id, |state| state.updating = false);
        }
    }
}

/// 失败后的等待时间：1、2、4、8 小时，之后固定 12 小时。
fn retry_delay(failures: u32) -> Duration {
    let doublings = failures.saturating_sub(1).min(8);
    (RETRY_BASE * 2u32.pow(doublings)).min(RETRY_MAX)
}

/// 执行更新。开始前再核对一次：只要还有 agy 进程在运行（或更新已在进行）就让路，返回 `None`。
// 唯一调用方是后台调度循环，该循环在测试构建中不启动。
#[cfg_attr(test, allow(dead_code))]
pub(super) async fn try_update(config: &EnvConfig, trigger: Trigger) -> Option<UpdateOutcome> {
    update_with(&config.instance_id(), trigger, run_update(config)).await
}

fn finish_update_state(instance_id: &str, outcome: &UpdateOutcome) {
    with_state(instance_id, |state| {
        let retry_after = if matches!(outcome, UpdateOutcome::Failed(_)) {
            state.failures += 1;
            retry_delay(state.failures)
        } else {
            state.failures = 0;
            RECHECK_INTERVAL
        };
        state.updating = false;
        state.next_attempt = Some(Instant::now() + retry_after);
        state.blocked_since = None;
        state.blocked_logged = false;
    });
}

async fn update_with(
    instance_id: &str,
    trigger: Trigger,
    run: impl Future<Output = UpdateOutcome>,
) -> Option<UpdateOutcome> {
    let started = with_state(instance_id, |state| {
        if state.updating || state.session_leases > 0 || state.helper_leases > 0 {
            return false;
        }
        state.updating = true;
        true
    });
    if !started {
        return None;
    }
    let mut guard = UpdatingGuard {
        instance_id,
        finished: false,
    };
    let outcome = run.await;
    finish_update_state(instance_id, &outcome);
    guard.finished = true;
    let (result, message) = match &outcome {
        UpdateOutcome::UpToDate => ("upToDate", String::new()),
        UpdateOutcome::Updated => ("updated", String::new()),
        UpdateOutcome::Failed(message) => ("failed", message.clone()),
    };
    // 更新结果只写诊断日志，不向用户显示任何提示（用户要求，见模块文档）。
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "harness.antigravity_update",
        json!({
            "instanceId": instance_id,
            "trigger": trigger.label(),
            "result": result,
            "message": message,
        }),
    );
    Some(outcome)
}

/// 测试辅助：该实例此刻是否还有 agy 进程登记在运行（即更新会让路）。
#[cfg(test)]
pub(super) fn in_use(config: &EnvConfig) -> bool {
    with_state(&config.instance_id(), |state| {
        state.session_leases > 0 || state.helper_leases > 0
    })
}

/// 测试辅助：把实例标成“正在更新/未在更新”，用于验证启动命令在更新进行中的重试行为。
#[cfg(test)]
pub(super) fn set_updating_for_test(config: &EnvConfig, updating: bool) {
    with_state(&config.instance_id(), |state| state.updating = updating);
}

/// 被挡住的原因。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Blocked {
    /// 另一次更新正在进行。
    Updating,
    /// 该实例有会话进程在运行（含执行中、等待审批、尚未被回收的空闲进程、受后台命令保护的进程）。
    SessionRunning,
    /// 最近一个会话进程刚退出，还没安静够。
    RecentlyUsed,
    /// WSL 发行版没在运行，不为更新唤醒它。
    DistributionNotRunning,
}

impl Blocked {
    fn label(self) -> &'static str {
        match self {
            Self::Updating => "updating",
            Self::SessionRunning => "sessionRunning",
            Self::RecentlyUsed => "recentlyUsed",
            Self::DistributionNotRunning => "distributionNotRunning",
        }
    }

    fn retry_after(self) -> Duration {
        match self {
            Self::DistributionNotRunning => DISTRIBUTION_RETRY,
            _ => BLOCKED_RETRY,
        }
    }
}

/// 一次检查的结论。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Gate {
    /// 还没到检查时间，剩余多久。
    NotDue(Duration),
    /// 到期了但现在不能更新。
    Blocked(Blocked),
    /// 可以更新（调用方先关闭该实例的额度监控，再 `try_update`）。
    Ready(Trigger),
}

impl Gate {
    /// 调度器希望多久之后再看这个实例。
    pub(super) fn wake_after(self) -> Duration {
        match self {
            Self::NotDue(remaining) => remaining,
            Self::Blocked(reason) => reason.retry_after(),
            // 调用方已经在更新；万一让路了，稍后再试。
            Self::Ready(_) => BLOCKED_RETRY,
        }
    }
}

/// 调度器的休眠时间：取各实例中最早需要再看的时间，限制在 30 秒～30 分钟之间。
pub(super) fn clamp_wait(earliest: Option<Duration>) -> Duration {
    earliest.unwrap_or(MAX_SLEEP).clamp(MIN_SLEEP, MAX_SLEEP)
}

pub(super) fn check(config: &EnvConfig, running_distributions: &[String]) -> Gate {
    check_with(
        config,
        running_distributions,
        QUIET_BEFORE_IDLE_UPDATE,
        BLOCKED_NOTICE_AFTER,
    )
}

fn check_with(
    config: &EnvConfig,
    running_distributions: &[String],
    quiet_for: Duration,
    notice_after: Duration,
) -> Gate {
    let id = config.instance_id();
    let distribution_ok = distribution_running(config, running_distributions);
    let (gate, notice) = with_state(&id, |state| {
        if state.updating {
            return (Gate::Blocked(Blocked::Updating), None);
        }
        let first = state.next_attempt.is_none();
        if let Some(next) = state.next_attempt {
            let now = Instant::now();
            if now < next {
                return (Gate::NotDue(next - now), None);
            }
        }
        let reason = if !distribution_ok {
            Some(Blocked::DistributionNotRunning)
        } else if state.session_leases > 0 {
            Some(Blocked::SessionRunning)
        } else if !first
            && state
                .last_session_activity
                .is_some_and(|at| at.elapsed() < quiet_for)
        {
            // 第一次尝试（启动时更新）不要求安静；之后的空闲更新要。
            Some(Blocked::RecentlyUsed)
        } else {
            None
        };
        match reason {
            None => {
                state.blocked_since = None;
                state.blocked_logged = false;
                let trigger = if first {
                    Trigger::Startup
                } else {
                    Trigger::Idle
                };
                (Gate::Ready(trigger), None)
            }
            Some(reason) => {
                let since = *state.blocked_since.get_or_insert_with(Instant::now);
                let notice =
                    (!state.blocked_logged && since.elapsed() >= notice_after).then(|| {
                        state.blocked_logged = true;
                        (reason, since.elapsed())
                    });
                (Gate::Blocked(reason), notice)
            }
        }
    });
    if let Some((reason, blocked_for)) = notice {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "harness.antigravity_update",
            json!({
                "instanceId": id,
                "result": "deferred",
                "reason": reason.label(),
                "blockedMinutes": blocked_for.as_secs() / 60,
            }),
        );
    }
    gate
}

/// 该实例是否已到检查时间（不看是否被挡住）；调度器据此决定要不要查询运行中的 WSL 发行版。
pub(super) fn is_due(config: &EnvConfig) -> bool {
    with_state(&config.instance_id(), |state| {
        !state.updating && state.next_attempt.is_none_or(|next| Instant::now() >= next)
    })
}

fn distribution_running(config: &EnvConfig, running_distributions: &[String]) -> bool {
    config.is_local()
        || running_distributions
            .iter()
            .any(|name| name.eq_ignore_ascii_case(&config.distribution))
}

fn updating_instances() -> Vec<String> {
    registry()
        .states
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|(_, state)| state.updating)
        .map(|(id, _)| id.clone())
        .collect()
}

/// 关停服务前等待正在执行的 `agy update` 收尾，最多 `wait`。更新子进程随服务退出会被结束，
/// 若恰好在替换文件的瞬间被中断可能留下损坏的安装，所以给它一个有限的收尾时间；超时就不再等，不拖住关停。
// 生产代码在 `release()` 里调用；测试构建里为避免并行用例互相拖慢而不调用（见 `release()` 的说明）。
#[cfg_attr(test, allow(dead_code))]
pub(super) async fn wait_for_running_updates(wait: Duration) -> bool {
    wait_for_updates_matching(wait, |_| true).await
}

async fn wait_for_updates_matching(wait: Duration, matches: impl Fn(&str) -> bool) -> bool {
    let deadline = Instant::now() + wait;
    loop {
        if !updating_instances().iter().any(|id| matches(id)) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn update_command(config: &EnvConfig) -> anyhow::Result<tokio::process::Command> {
    crate::instances::validate_instance_env_config(config)?;
    if config.is_local() {
        // `agy update` 本身必须能更新：显式清除可能继承来的禁用变量。
        Ok(
            crate::instance_settings::runtime::build_local_cli_update_command(
                &config.executable,
                AGY_DISABLE_AUTO_UPDATE_ENV,
            ),
        )
    } else {
        anyhow::ensure!(cfg!(windows), "WSL Antigravity 实例需要 Windows WSL2");
        let mut cmd = crate::wsl_gateway::hidden_tokio_wsl_supervised_command();
        cmd.args([
            "--distribution",
            &config.distribution,
            "--user",
            &config.user,
            "--cd",
            "~",
            "--exec",
            "/bin/bash",
            "-lc",
            // 与其他 agy 启动一致走目标用户的登录环境，并清除可能继承来的禁用变量。
            "unset AGY_CLI_DISABLE_AUTO_UPDATE; exec \"$@\"",
            "--",
            &config.executable,
            "update",
        ]);
        Ok(cmd)
    }
}

/// 把 `agy update` 的输出归类。只认官方文案；其他情况一律按失败处理并带上最后一行输出。
pub(super) fn classify_update_output(output: &str, exited_ok: bool) -> UpdateOutcome {
    let lower = output.to_lowercase();
    if exited_ok && lower.contains("already on the latest version") {
        return UpdateOutcome::UpToDate;
    }
    if exited_ok && lower.contains("update successful") {
        return UpdateOutcome::Updated;
    }
    let last = output
        .lines()
        .map(str::trim)
        .rfind(|line| !line.is_empty())
        .map(|line| line.chars().take(160).collect::<String>());
    UpdateOutcome::Failed(match (exited_ok, last) {
        (_, Some(line)) => line,
        (true, None) => "agy update 没有返回可识别的结果".into(),
        (false, None) => "agy update 执行失败".into(),
    })
}

/// 用户在设置页手动触发的 `agy update`：保留完整命令行输出供失败详情查看，
/// 仍严格遵守“绝不强杀运行中会话”的租约保护（空闲会话与辅助终端由调用方先行回收），
/// 并在进程派发点复核动态访问策略与设备授权，避免只读/撤销会话执行本机升级。
pub(crate) async fn run_manual_update(
    config: &EnvConfig,
    authorization: &crate::HarnessAuthorization,
) -> Result<ManualUpdateOutcome, ManualUpdateBlocked> {
    authorization
        .check()
        .await
        .map_err(|err| ManualUpdateBlocked::Unauthorized(crate::authorization_error(err)))?;
    let instance_id = config.instance_id();
    let check_start = with_state(&instance_id, |state| {
        if state.updating {
            return Err(ManualUpdateBlocked::Updating);
        }
        if state.session_leases > 0 {
            return Err(ManualUpdateBlocked::SessionRunning(state.session_leases));
        }
        state.updating = true;
        Ok(())
    });
    check_start?;
    let mut guard = UpdatingGuard {
        instance_id: &instance_id,
        finished: false,
    };
    let (outcome, raw_output) = match run_update_inner(
        config,
        Some(authorization),
        crate::wsl_gateway::WakePolicy::AllowWake(
            crate::wsl_gateway::WakeReason::UserManualRefresh,
        ),
    )
    .await
    {
        Ok(pair) => pair,
        Err(UpdateInnerError::Unauthorized(api_err)) => {
            // 鉴权/只读拒绝不属于升级命令失败，不累加退避失败次数，交由 UpdatingGuard 复位 updating。
            return Err(ManualUpdateBlocked::Unauthorized(api_err));
        }
        Err(UpdateInnerError::Failed(error)) => {
            let msg = format!("{error:#}");
            (UpdateOutcome::Failed(msg.clone()), msg)
        }
    };
    finish_update_state(&instance_id, &outcome);
    guard.finished = true;
    let (result, message) = match &outcome {
        UpdateOutcome::UpToDate => ("upToDate", String::new()),
        UpdateOutcome::Updated => ("updated", String::new()),
        UpdateOutcome::Failed(message) => ("failed", message.clone()),
    };
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "harness.antigravity_update",
        json!({
            "instanceId": instance_id,
            "trigger": Trigger::Manual.label(),
            "result": result,
            "message": message,
        }),
    );
    Ok(ManualUpdateOutcome {
        outcome,
        output: raw_output,
    })
}

enum UpdateInnerError {
    Unauthorized(crate::ApiError),
    Failed(anyhow::Error),
}

async fn run_update(config: &EnvConfig) -> UpdateOutcome {
    match run_update_inner(config, None, crate::wsl_gateway::WakePolicy::RequireRunning).await {
        Ok((outcome, _)) => outcome,
        Err(UpdateInnerError::Failed(error)) => UpdateOutcome::Failed(format!("{error:#}")),
        Err(UpdateInnerError::Unauthorized(err)) => UpdateOutcome::Failed(err.message),
    }
}

async fn run_update_inner(
    config: &EnvConfig,
    authorization: Option<&crate::HarnessAuthorization>,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Result<(UpdateOutcome, String), UpdateInnerError> {
    if !config.is_local() {
        crate::wsl_gateway::check_wsl_wake(&config.distribution, wake_policy)
            .await
            .map_err(|stopped| UpdateInnerError::Failed(anyhow::anyhow!("{stopped}")))?;
    }
    let mut command = update_command(config).map_err(UpdateInnerError::Failed)?;
    let wsl_supervision = (!config.is_local()).then(|| {
        let token = crate::wsl_gateway::next_wsl_token();
        crate::wsl_gateway::inject_wsl_token_env(&mut command, &token);
        (
            crate::wsl_gateway::WslTarget::new(&config.distribution, Some(&config.user)),
            token,
        )
    });
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(config.is_local());
    let mut child = if let Some(auth) = authorization {
        let permit = auth
            .prepare_dispatch()
            .await
            .map_err(|err| UpdateInnerError::Unauthorized(crate::authorization_error(err)))?;
        let mut spawn_result: Option<anyhow::Result<tokio::process::Child>> = None;
        permit
            .commit(|| {
                spawn_result = Some(command.spawn().context("无法启动 agy update"));
                Ok(())
            })
            .map_err(|err| UpdateInnerError::Unauthorized(crate::authorization_error(err)))?;
        spawn_result
            .expect("permit.commit ran closure")
            .map_err(UpdateInnerError::Failed)?
    } else {
        command
            .spawn()
            .context("无法启动 agy update")
            .map_err(UpdateInnerError::Failed)?
    };
    use crate::instance_settings::runtime::{
        ChildOutputError, ChildOutputOutcome, collect_child_output_with_timeout,
        collect_supervised_child_output_with_timeout,
    };

    let collected = if let Some((target, token)) = wsl_supervision {
        let supervised =
            crate::wsl_gateway::SupervisedWslChild::from_spawned(child, Some(target), token);
        collect_supervised_child_output_with_timeout(
            supervised,
            "agy update",
            UPDATE_TIMEOUT,
            OUTPUT_LIMIT,
        )
        .await
    } else {
        collect_child_output_with_timeout(&mut child, "agy update", UPDATE_TIMEOUT, OUTPUT_LIMIT)
            .await
    };

    match collected {
        Ok(ChildOutputOutcome::Completed { success, output }) => {
            let outcome = classify_update_output(&output, success);
            Ok((outcome, output))
        }
        Ok(ChildOutputOutcome::TimedOut { message }) => {
            Ok((UpdateOutcome::Failed(message.clone()), message))
        }
        Err(ChildOutputError::MissingPipe(pipe)) => Err(UpdateInnerError::Failed(anyhow::anyhow!(
            "agy update {pipe} 不可用"
        ))),
        Err(ChildOutputError::WaitFailed(err)) => Err(UpdateInnerError::Failed(err.into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wsl_config(name: &str) -> EnvConfig {
        EnvConfig {
            distribution: name.into(),
            user: "tester".into(),
            executable: "/home/tester/.local/bin/agy".into(),
        }
    }

    fn running(name: &str) -> Vec<String> {
        vec![name.to_owned()]
    }

    /// 把“下次检查时间”改成已经到了，模拟时间流逝而不真的等待。
    fn make_due(instance_id: &str) {
        with_state(instance_id, |state| {
            state.next_attempt = Some(Instant::now());
        });
    }

    /// 把最近一次会话活动时间往前推 `by`，模拟“已经安静了这么久”。
    fn age_session_activity(instance_id: &str, by: Duration) {
        with_state(instance_id, |state| {
            state.last_session_activity =
                Some(Instant::now().checked_sub(by).expect("系统运行时间足够长"));
        });
    }

    /// 启动一个会一直“更新中”直到被放行的假更新。
    fn start_fake_update(
        id: &str,
    ) -> (
        tokio::task::JoinHandle<Option<UpdateOutcome>>,
        std::sync::Arc<tokio::sync::Notify>,
        std::sync::Arc<tokio::sync::Notify>,
    ) {
        let release = std::sync::Arc::new(tokio::sync::Notify::new());
        let started = std::sync::Arc::new(tokio::sync::Notify::new());
        let update = tokio::spawn({
            let (release, started, id) = (release.clone(), started.clone(), id.to_owned());
            async move {
                update_with(&id, Trigger::Idle, async move {
                    started.notify_one();
                    release.notified().await;
                    UpdateOutcome::Updated
                })
                .await
            }
        });
        (update, release, started)
    }

    #[test]
    fn output_is_classified_only_by_official_wording() {
        assert_eq!(
            classify_update_output("You are already on the latest version.\n", true),
            UpdateOutcome::UpToDate
        );
        assert_eq!(
            classify_update_output(
                "Downloading...\nUpdate successful! Please restart agy.\n",
                true
            ),
            UpdateOutcome::Updated
        );
        // 退出码非 0 时，即便文案里带成功字样也不能算成功。
        assert!(matches!(
            classify_update_output("Update successful! Please restart agy.", false),
            UpdateOutcome::Failed(_)
        ));
        // 未知输出按失败处理，并带上最后一行供用户判断。
        assert_eq!(
            classify_update_output(
                "checking\nfailed to download release package, status: 503\n",
                true
            ),
            UpdateOutcome::Failed("failed to download release package, status: 503".into())
        );
        assert_eq!(
            classify_update_output("", true),
            UpdateOutcome::Failed("agy update 没有返回可识别的结果".into())
        );
        assert_eq!(
            classify_update_output("", false),
            UpdateOutcome::Failed("agy update 执行失败".into())
        );
    }

    #[tokio::test]
    async fn starting_a_session_never_waits_for_a_running_update() {
        // 用户要求：任何情况下启动会话都不能被更新拖住。登记 agy 进程只是计数，更新进行中也立即返回。
        let config = wsl_config("never-wait-test");
        let id = config.instance_id();
        let (update, release, started) = start_fake_update(&id);
        started.notified().await;
        assert!(is_updating(&id));

        let began = Instant::now();
        let session = lease(&config);
        let helper = lease_helper(&config);
        assert!(began.elapsed() < Duration::from_secs(1));
        assert!(in_use(&config));

        release.notify_one();
        assert_eq!(update.await.unwrap(), Some(UpdateOutcome::Updated));
        drop((session, helper));
        assert!(!in_use(&config));
    }

    #[tokio::test]
    async fn update_gives_way_when_any_agy_process_is_running() {
        let config = wsl_config("lease-skip-test");
        let id = config.instance_id();
        let ran = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        for held in [lease(&config), lease_helper(&config)] {
            let flag = ran.clone();
            let outcome = update_with(&id, Trigger::Idle, async move {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
                UpdateOutcome::Updated
            })
            .await;
            assert_eq!(outcome, None, "有 agy 进程在运行时更新必须让路");
            assert!(!ran.load(std::sync::atomic::Ordering::SeqCst));
            drop(held);
        }
        let outcome = update_with(&id, Trigger::Idle, async { UpdateOutcome::UpToDate }).await;
        assert_eq!(outcome, Some(UpdateOutcome::UpToDate));
    }

    #[tokio::test]
    async fn only_one_update_runs_per_instance_at_a_time() {
        let config = wsl_config("single-update-test");
        let id = config.instance_id();
        let (update, release, started) = start_fake_update(&id);
        started.notified().await;
        assert_eq!(
            update_with(&id, Trigger::Idle, async { UpdateOutcome::UpToDate }).await,
            None
        );
        assert_eq!(
            check(&config, &running("single-update-test")),
            Gate::Blocked(Blocked::Updating)
        );
        release.notify_one();
        update.await.unwrap();
    }

    #[test]
    fn failure_backoff_doubles_up_to_twelve_hours() {
        let hours = |n: u32| retry_delay(n).as_secs() / 3600;
        assert_eq!(
            (1..=7).map(hours).collect::<Vec<_>>(),
            vec![1, 2, 4, 8, 12, 12, 12]
        );
        assert_eq!(hours(u32::MAX), 12, "极端失败次数也不能溢出");
        assert!(RETRY_BASE < RECHECK_INTERVAL);
        assert_eq!(RECHECK_INTERVAL, Duration::from_secs(24 * 3600));
    }

    #[tokio::test]
    async fn consecutive_failures_back_off_and_a_success_resets_them() {
        let id = wsl_config("failure-backoff-test").instance_id();
        let remaining =
            |id: &str| with_state(id, |state| state.next_attempt.unwrap() - Instant::now());

        let outcome = update_with(&id, Trigger::Idle, async {
            UpdateOutcome::Failed("文件被占用".into())
        })
        .await;
        assert_eq!(outcome, Some(UpdateOutcome::Failed("文件被占用".into())));
        assert!(
            remaining(&id) > Duration::from_secs(59 * 60)
                && remaining(&id) <= Duration::from_secs(3600)
        );

        make_due(&id);
        update_with(&id, Trigger::Idle, async {
            UpdateOutcome::Failed("网络不可用".into())
        })
        .await;
        assert_eq!(with_state(&id, |state| state.failures), 2);
        assert!(
            remaining(&id) > Duration::from_secs(119 * 60),
            "第二次失败应退避约 2 小时"
        );

        make_due(&id);
        update_with(&id, Trigger::Idle, async { UpdateOutcome::UpToDate }).await;
        assert_eq!(with_state(&id, |state| state.failures), 0, "成功后退避清零");
        assert!(
            remaining(&id) > Duration::from_secs(23 * 3600),
            "成功后 24 小时内不再检查"
        );
    }

    #[tokio::test]
    async fn cancelled_update_does_not_leave_the_instance_marked_updating() {
        let config = wsl_config("cancel-test");
        let id = config.instance_id();
        let task = tokio::spawn({
            let id = id.clone();
            async move { update_with(&id, Trigger::Idle, std::future::pending::<UpdateOutcome>()).await }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(is_updating(&id));
        task.abort();
        let _ = task.await;
        assert!(!is_updating(&id));
        assert!(
            is_due(&config),
            "被取消的更新没有结果，应允许下次空闲时重试"
        );
    }

    #[test]
    fn check_waits_for_session_processes_but_not_for_helpers() {
        let config = wsl_config("check-session-helper");
        let running = running("check-session-helper");
        let session = lease(&config);
        assert_eq!(
            check(&config, &running),
            Gate::Blocked(Blocked::SessionRunning)
        );
        drop(session);
        // 第一次尝试（启动时更新）不要求安静；后台辅助进程不算会话活动，调度器会先关掉额度监控。
        let _helper = lease_helper(&config);
        assert_eq!(check(&config, &running), Gate::Ready(Trigger::Startup));
    }

    #[test]
    fn idle_update_waits_for_a_quiet_period_after_the_last_session_process_exits() {
        let config = wsl_config("check-quiet");
        let id = config.instance_id();
        let running = running("check-quiet");
        let quiet = Duration::from_secs(2);
        let check = || check_with(&config, &running, quiet, BLOCKED_NOTICE_AFTER);
        // 已经尝试过一次、还没到下次检查时间；到期后的更新是 Idle，要求安静。
        with_state(&id, |state| {
            state.next_attempt = Some(Instant::now() + Duration::from_secs(3600));
        });
        assert!(matches!(check(), Gate::NotDue(_)));
        make_due(&id);

        drop(lease(&config));
        assert_eq!(
            check(),
            Gate::Blocked(Blocked::RecentlyUsed),
            "刚退出的会话进程之后要先安静一段时间"
        );

        // 额度监控、探测这类后台辅助进程反复启停，不能把“安静”重新计时（否则开着额度弹窗就永远更新不了）。
        let before = with_state(&id, |state| state.last_session_activity);
        drop(lease_helper(&config));
        assert_eq!(with_state(&id, |state| state.last_session_activity), before);

        age_session_activity(&id, quiet + Duration::from_secs(1));
        assert_eq!(check(), Gate::Ready(Trigger::Idle));
    }

    #[test]
    fn the_first_attempt_ignores_the_quiet_period() {
        let config = wsl_config("check-first-attempt");
        drop(lease(&config));
        assert_eq!(
            check_with(
                &config,
                &running("check-first-attempt"),
                Duration::from_secs(3600),
                BLOCKED_NOTICE_AFTER
            ),
            Gate::Ready(Trigger::Startup),
            "启动时更新一次不应被刚用过的会话挡住（只要没有进程在运行）"
        );
    }

    #[test]
    fn stopped_wsl_distribution_is_never_woken_for_an_update() {
        let config = wsl_config("check-sleeping-distro");
        let id = config.instance_id();
        assert_eq!(
            check(&config, &["other-distro".into()]),
            Gate::Blocked(Blocked::DistributionNotRunning)
        );
        // 之后的空闲检查同样不唤醒它。
        with_state(&id, |state| state.next_attempt = Some(Instant::now()));
        assert_eq!(
            check(&config, &[]),
            Gate::Blocked(Blocked::DistributionNotRunning)
        );
        // 发行版名大小写不敏感；运行后即可更新。
        assert!(matches!(
            check(&config, &["CHECK-SLEEPING-DISTRO".into()]),
            Gate::Ready(_)
        ));
        assert_eq!(
            Blocked::DistributionNotRunning.retry_after(),
            DISTRIBUTION_RETRY
        );
    }

    #[test]
    fn update_that_stays_blocked_for_hours_is_logged_once() {
        let config = wsl_config("check-blocked-notice");
        let id = config.instance_id();
        let running = running("check-blocked-notice");
        let session = lease(&config);
        let blocked =
            |notice_after| check_with(&config, &running, QUIET_BEFORE_IDLE_UPDATE, notice_after);
        assert_eq!(
            blocked(BLOCKED_NOTICE_AFTER),
            Gate::Blocked(Blocked::SessionRunning)
        );
        assert!(
            !with_state(&id, |state| state.blocked_logged),
            "刚被挡住不记日志"
        );
        assert_eq!(
            blocked(Duration::ZERO),
            Gate::Blocked(Blocked::SessionRunning)
        );
        assert!(
            with_state(&id, |state| state.blocked_logged),
            "挡住足够久后记一次"
        );
        drop(session);
        assert!(matches!(blocked(Duration::ZERO), Gate::Ready(_)));
        assert!(
            !with_state(&id, |state| state.blocked_logged),
            "放行后清除，下一轮被挡住时重新计"
        );
    }

    #[test]
    fn scheduler_sleeps_until_the_earliest_instance_needs_attention() {
        let minutes = |m: u64| Duration::from_secs(m * 60);
        assert_eq!(clamp_wait(None), MAX_SLEEP, "没有实例时按最长间隔休眠");
        assert_eq!(
            clamp_wait(Some(Duration::from_secs(1))),
            MIN_SLEEP,
            "不能空转"
        );
        assert_eq!(clamp_wait(Some(minutes(5))), minutes(5));
        assert_eq!(
            clamp_wait(Some(Duration::from_secs(24 * 3600))),
            MAX_SLEEP,
            "新启用的实例最迟 30 分钟内被发现"
        );
        assert_eq!(Gate::NotDue(minutes(7)).wake_after(), minutes(7));
        assert_eq!(
            Gate::Blocked(Blocked::SessionRunning).wake_after(),
            BLOCKED_RETRY
        );
        assert!(
            BLOCKED_RETRY < DISTRIBUTION_RETRY,
            "查询发行版要启动 wsl.exe，复查应更慢"
        );
    }

    #[tokio::test]
    async fn shutdown_waits_for_a_running_update_but_gives_up_after_the_limit() {
        let id = wsl_config("shutdown-wait").instance_id();
        let matches = {
            let id = id.clone();
            move |candidate: &str| candidate == id
        };
        assert!(
            wait_for_updates_matching(Duration::from_millis(50), &matches).await,
            "没有更新时立即返回"
        );
        let (update, release, started) = start_fake_update(&id);
        started.notified().await;
        assert!(
            !wait_for_updates_matching(Duration::from_millis(250), &matches).await,
            "更新一直不结束时到时间就放弃，不能拖住关停"
        );
        let waiter = tokio::spawn({
            let matches = matches.clone();
            async move { wait_for_updates_matching(Duration::from_secs(10), &matches).await }
        });
        tokio::time::sleep(Duration::from_millis(150)).await;
        release.notify_one();
        update.await.unwrap();
        assert!(waiter.await.unwrap(), "更新收尾后应立即放行");
    }

    #[test]
    fn update_command_clears_the_disable_variable_and_runs_the_official_subcommand() {
        let local = EnvConfig {
            executable: std::env::temp_dir()
                .join("agy.exe")
                .to_string_lossy()
                .into_owned(),
            ..Default::default()
        };
        let command = update_command(&local).unwrap();
        let std_command = command.as_std();
        assert_eq!(
            std_command
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect::<Vec<_>>(),
            vec!["update"]
        );
        // `env_remove` 在 `get_envs` 里表现为值为 None 的条目。
        assert!(
            std_command
                .get_envs()
                .any(|(key, value)| key == AGY_DISABLE_AUTO_UPDATE_ENV && value.is_none())
        );
        if cfg!(windows) {
            let wsl = update_command(&wsl_config("cmd-shape-test")).unwrap();
            assert_eq!(
                wsl.as_std().get_program(),
                crate::wsl_gateway::resolve_wsl_executable().as_os_str()
            );
            let args: Vec<_> = wsl
                .as_std()
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            assert!(args.contains(&"unset AGY_CLI_DISABLE_AUTO_UPDATE; exec \"$@\"".to_owned()));
            assert_eq!(args.last().map(String::as_str), Some("update"));
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn run_update_executes_the_fake_cli_and_reports_the_outcome() {
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("fake-agy.cmd");
        std::fs::write(
            &cli,
            "@echo off\r\nif /I \"%~1\"==\"update\" (\r\n  echo Update successful! Please restart agy.\r\n  exit /b 0\r\n)\r\nexit /b 9\r\n",
        )
        .unwrap();
        let config = EnvConfig {
            executable: cli.to_string_lossy().into_owned(),
            ..Default::default()
        };
        assert_eq!(run_update(&config).await, UpdateOutcome::Updated);
        std::fs::write(
            &cli,
            "@echo off\r\necho You are already on the latest version.\r\nexit /b 0\r\n",
        )
        .unwrap();
        assert_eq!(run_update(&config).await, UpdateOutcome::UpToDate);
        std::fs::write(&cli, "@echo off\r\necho 无法写入目标文件\r\nexit /b 1\r\n").unwrap();
        assert_eq!(
            run_update(&config).await,
            UpdateOutcome::Failed("无法写入目标文件".into())
        );
    }
}
