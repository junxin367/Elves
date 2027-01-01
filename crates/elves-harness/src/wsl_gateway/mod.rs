//! 唯一 WSL 跨边界准入、9P UNC 门控、错误解码退避与 4 阶段有界优雅监督网关（OPT-046）。
//!
//! 职责划分：
//! - `wake_policy`：`WakePolicy::{RequireRunning, AllowWake(WakeReason)}` 门控、1.5s TTL 零唤醒
//!   `--list --running` 快照、9P UNC 路径门控（`\\wsl.localhost\` / `\\wsl$\` / `\\?\UNC\wsl...`）
//!   以及按发行版维护的前台活跃空闲时钟；
//! - `probe`：统一 UTF-8 / UTF-16LE `wsl.exe` 系统报错解码与按 `distro_lower` 聚合的指数退避；
//! - `supervision`：`SupervisedWslChild` 4 阶段有界优雅关闭（Stage 1 EOF `1.5s` → Stage 2 Linux
//!   `ELVES_WSL_TOKEN` `TERM` `1.5s` → Stage 3 `KILL` `0.5s` → Stage 4 Windows `ProcessJob` 兜底）、
//!   取消安全防 panic `Drop` 守卫以及 Linux `POLLHUP` `2.0s` 父管道看门狗包装器。

pub(crate) mod probe;
pub(crate) mod supervision;
pub(crate) mod wake_policy;

use std::sync::atomic::{AtomicU64, Ordering};

pub(crate) use elves_core::process::{hidden_tokio_wsl_supervised_command, resolve_wsl_executable};
pub(crate) use probe::{
    check_wsl_backoff, classify_and_record_wsl_output, decode_wsl_output, extract_wsl_system_error,
    format_wsl_backoff_error, is_wsl_service_resource_error, record_wsl_success,
    record_wsl_system_failure, summarize_wsl_diagnostic,
};
#[cfg(test)]
pub(crate) use supervision::{ShutdownStage, wrap_linux_script_with_parent_watchdog};
pub(crate) use supervision::{
    SupervisedSpawnError, SupervisedWslChild, WSL_TOKEN_ENV, inject_wsl_token_env, next_wsl_token,
    wrap_linux_oneshot_script_with_parent_watchdog,
};
pub(crate) use wake_policy::{
    check_wsl_wake, extract_wsl_unc_distro, guard_wsl_unc_path, guard_wsl_unc_path_sync,
    idle_duration, record_foreground_activity, running_wsl_distributions,
    running_wsl_distributions_fresh,
};

/// 归一化后的 WSL 目标标识（发行版名统一按 ASCII 小写聚合，用户可选）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct WslTarget {
    pub distro_lower: String,
    pub user: Option<String>,
}

impl WslTarget {
    pub(crate) fn new(distro: &str, user: Option<&str>) -> Self {
        let trimmed_user = user.map(str::trim).filter(|u| !u.is_empty());
        Self {
            distro_lower: distro.trim().to_ascii_lowercase(),
            user: trimmed_user.map(str::to_owned),
        }
    }
}

/// 允许唤醒 `Stopped` WSL 发行版的显式白名单原因（每次真实冷唤醒必写 `wsl_gateway.wake` 审计日志）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum WakeReason {
    UserSendOrCreate,
    UserManualRefresh,
    UserExplicitWorkspaceRead,
    UserConfigSave,
    ActiveSessionRecovery,
    ExplicitCliLoginOrTerminal,
}

impl WakeReason {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::UserSendOrCreate => "user_send_or_create",
            Self::UserManualRefresh => "user_manual_refresh",
            Self::UserExplicitWorkspaceRead => "user_explicit_workspace_read",
            Self::UserConfigSave => "user_config_save",
            Self::ActiveSessionRecovery => "active_session_recovery",
            Self::ExplicitCliLoginOrTerminal => "explicit_cli_login_or_terminal",
        }
    }

    /// 是否属于由用户显式前台操作触发的唤醒原因（用于刷新发行版前台活跃时钟）。
    pub(crate) const fn refreshes_foreground_activity(self) -> bool {
        matches!(
            self,
            Self::UserSendOrCreate
                | Self::UserManualRefresh
                | Self::UserExplicitWorkspaceRead
                | Self::UserConfigSave
                | Self::ExplicitCliLoginOrTerminal
        )
    }
}

/// 跨 WSL 边界调用（子进程启动或 9P UNC 文件访问）的唤醒策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum WakePolicy {
    /// 仅当目标发行版已处于 `Running` 态才放行；`Stopped` 态零唤醒并返回 [`WslStoppedError`]。
    RequireRunning,
    /// 允许在目标发行版未运行时唤醒，并按 [`WakeReason`] 记审计日志与计数器。
    AllowWake(WakeReason),
}

/// 目标 WSL 发行版未运行时由 `WakePolicy::RequireRunning` 返回的结构化错误。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("WSL 发行版 {distro} 未运行，已按 RequireRunning 策略拦截唤醒")]
pub(crate) struct WslStoppedError {
    pub distro: String,
}

impl WslStoppedError {
    pub(crate) fn new(distro: impl Into<String>) -> Self {
        Self {
            distro: distro.into(),
        }
    }
}

/// 网关进程级原子计数器集合。
pub(crate) struct WslGatewayCounters {
    pub wake_count: AtomicU64,
    pub blocked_stopped_count: AtomicU64,
    pub stage1_eof_exits: AtomicU64,
    pub stage2_term_exits: AtomicU64,
    pub stage3_kill_exits: AtomicU64,
    pub stage4_forced_kills: AtomicU64,
}

impl WslGatewayCounters {
    const fn new() -> Self {
        Self {
            wake_count: AtomicU64::new(0),
            blocked_stopped_count: AtomicU64::new(0),
            stage1_eof_exits: AtomicU64::new(0),
            stage2_term_exits: AtomicU64::new(0),
            stage3_kill_exits: AtomicU64::new(0),
            stage4_forced_kills: AtomicU64::new(0),
        }
    }
}

/// 网关原子计数器只读快照。
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct WslGatewayMetricsSnapshot {
    pub wake_count: u64,
    pub blocked_stopped_count: u64,
    pub stage1_eof_exits: u64,
    pub stage2_term_exits: u64,
    pub stage3_kill_exits: u64,
    pub stage4_forced_kills: u64,
}

static COUNTERS: WslGatewayCounters = WslGatewayCounters::new();

#[cfg(test)]
pub(crate) fn metrics_snapshot() -> WslGatewayMetricsSnapshot {
    WslGatewayMetricsSnapshot {
        wake_count: COUNTERS.wake_count.load(Ordering::Acquire),
        blocked_stopped_count: COUNTERS.blocked_stopped_count.load(Ordering::Acquire),
        stage1_eof_exits: COUNTERS.stage1_eof_exits.load(Ordering::Acquire),
        stage2_term_exits: COUNTERS.stage2_term_exits.load(Ordering::Acquire),
        stage3_kill_exits: COUNTERS.stage3_kill_exits.load(Ordering::Acquire),
        stage4_forced_kills: COUNTERS.stage4_forced_kills.load(Ordering::Acquire),
    }
}

/// 测试专用串行锁：隔离依赖全局 `stage4_forced_kills` 增量的单测与故意触发超时强杀的单测，防止 `--test-threads>1` 计数串台。
#[cfg(test)]
pub(crate) fn stage_metrics_test_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

pub(crate) fn record_wake() {
    COUNTERS.wake_count.fetch_add(1, Ordering::AcqRel);
}

pub(crate) fn record_blocked_stopped() {
    COUNTERS
        .blocked_stopped_count
        .fetch_add(1, Ordering::AcqRel);
}

pub(crate) fn record_stage1_eof_exit() {
    COUNTERS.stage1_eof_exits.fetch_add(1, Ordering::AcqRel);
}

pub(crate) fn record_stage2_term_exit() {
    COUNTERS.stage2_term_exits.fetch_add(1, Ordering::AcqRel);
}

pub(crate) fn record_stage3_kill_exit() {
    COUNTERS.stage3_kill_exits.fetch_add(1, Ordering::AcqRel);
}

pub(crate) fn record_stage4_forced_kill() {
    COUNTERS.stage4_forced_kills.fetch_add(1, Ordering::AcqRel);
}

#[cfg(test)]
mod live_tests {
    use super::*;
    use std::path::Path;
    use std::time::{Duration, Instant};

    async fn spawn_live_probe_child(
        distro: &str,
        user: &str,
        bootstrap: &str,
        header: &[u8],
    ) -> SupervisedWslChild {
        use tokio::io::AsyncWriteExt;
        let mut supervised = SupervisedWslChild::spawn_wsl(
            WslTarget::new(distro, Some(user)),
            WakePolicy::AllowWake(WakeReason::UserExplicitWorkspaceRead),
            |cmd| {
                cmd.args(["--exec", "python3", "-I", "-u", "-c", bootstrap]);
            },
        )
        .await
        .expect("live probe spawn 失败");
        let stdin = supervised.stdin_mut().expect("stdin");
        stdin.write_all(header).await.expect("write header");
        stdin.flush().await.expect("flush header");
        supervised
    }

    /// 实机压测探针（A1-2）：对 `wsl-elves-us`（`elves-test`）连续执行 20 轮 `SupervisedWslChild`
    /// 4 阶段优雅关闭 + 1 轮 `select!` 取消 Drop，断言 100% 走 Stage 1 EOF 且 `stage4_forced_kills == 0`。
    /// 显式通过 `-- --ignored --exact` 运行，默认 `--lib` 不唤醒真实 WSL。
    #[ignore = "实机 wsl-elves-us 压测探针，由阶段验收显式调用"]
    #[tokio::test]
    async fn opt046_live_20_round_supervised_wsl_shutdown_probe() {
        const DISTRO: &str = "wsl-elves-us";
        const USER: &str = "elves-test";
        let before = metrics_snapshot();
        let script = wrap_linux_script_with_parent_watchdog(
            "import sys\nprint('READY', flush=True)\nsys.stdin.read()\n",
        );
        let bootstrap = crate::wsl_python::build_stdin_bootstrap("opt046_live_probe.py");
        let header = crate::wsl_python::encode_script_header(&script);

        for round in 0..20usize {
            let mut supervised = spawn_live_probe_child(DISTRO, USER, &bootstrap, &header).await;
            let stdout = supervised.take_stdout().expect("stdout");
            let mut reader = tokio::io::BufReader::new(stdout);
            let mut line = String::new();
            tokio::time::timeout(
                Duration::from_secs(15),
                tokio::io::AsyncBufReadExt::read_line(&mut reader, &mut line),
            )
            .await
            .expect("等待 READY 超时")
            .expect("读取 READY 失败");
            assert!(
                line.contains("READY"),
                "round {round} 未收到 READY: {line:?}"
            );
            let started = Instant::now();
            let stage = supervised.graceful_shutdown().await;
            let elapsed = started.elapsed();
            assert_eq!(
                stage,
                ShutdownStage::Stage1Eof,
                "round {round} 必须经 Stage 1 EOF 退出，实得 {stage:?}"
            );
            assert!(
                elapsed < Duration::from_millis(1000),
                "round {round} EOF 退出耗时过长: {elapsed:?}"
            );
        }

        // 附加验证 1 轮 tokio::select! 取消 Drop：不 panic、走 Stage 1 EOF 且零 Stage 4 强杀。
        let cancel_child = spawn_live_probe_child(DISTRO, USER, &bootstrap, &header).await;
        let cancel_fut = async move {
            let _held = cancel_child;
            tokio::time::sleep(Duration::from_secs(30)).await;
        };
        tokio::select! {
            _ = cancel_fut => panic!("不应先完成"),
            _ = tokio::time::sleep(Duration::from_millis(100)) => {}
        }
        tokio::time::sleep(Duration::from_millis(600)).await;

        let after = metrics_snapshot();
        assert!(
            after.stage1_eof_exits >= before.stage1_eof_exits + 20,
            "stage1_eof_exits 应增加至少 20: before={} after={}",
            before.stage1_eof_exits,
            after.stage1_eof_exits
        );
        assert_eq!(
            after.stage4_forced_kills, before.stage4_forced_kills,
            "20 轮压测 + 取消 Drop 期间 stage4_forced_kills 必须恒为 0"
        );
    }

    /// 实机停机零唤醒手工探针（A1-8）：前置要求目标发行版已处于 `Stopped` 状态，
    /// 逐项触发网关、9P UNC、常驻池、`wsl_python`、`SKILL.md`/MCP、`CLAUDE.md`/`GEMINI.md` 时区缓存、
    /// `Claude::reconnect` 与 `Antigravity` 延迟删盘/15s 统计，验证全程 `wake_count` 增量 == 0 且发行版保持停机。
    /// 安全红线：严禁执行 `wsl.exe --terminate wsl-elves-us` / `--unregister` / `--shutdown`
    /// （保护实机常驻会话）；自动化回归一律使用 `override_wsl_running_for_test(..., false)` 或假发行版名验证。
    #[ignore = "手工停机零唤醒探针；严禁执行 wsl.exe --terminate wsl-elves-us / --shutdown，自动化请使用 override_wsl_running_for_test"]
    #[tokio::test]
    async fn opt046_live_stopped_wsl_elves_us_zero_wake_probe() {
        const DISTRO: &str = "wsl-elves-us";
        const USER: &str = "elves-test";
        let running_before = running_wsl_distributions_fresh().await;
        assert!(
            !running_before
                .iter()
                .any(|d| d.eq_ignore_ascii_case(DISTRO)),
            "UNMEASURED: 运行本探针前必须先停止 {DISTRO}，当前运行中={running_before:?}"
        );
        let before = metrics_snapshot();

        // 1. 网关 + 9P UNC 异步/同步门控
        assert!(
            check_wsl_wake(DISTRO, WakePolicy::RequireRunning)
                .await
                .is_err()
        );
        assert!(
            guard_wsl_unc_path(
                Path::new(r"\\wsl.localhost\wsl-elves-us\home\elves-test\CLAUDE.md"),
                WakePolicy::RequireRunning,
            )
            .await
            .is_err()
        );
        assert!(
            guard_wsl_unc_path_sync(
                Path::new(r"\\wsl$\wsl-elves-us\home\elves-test\GEMINI.md"),
                WakePolicy::RequireRunning,
            )
            .is_err()
        );

        // 2. wsl_worker + wsl_python 被动门控
        static PROBE_SCRIPT: crate::wsl_python::CachedScript =
            crate::wsl_python::CachedScript::new("opt046_noop.py", "print('noop')\n");
        let pool_err = crate::wsl_worker::run_pooled_script_with_policy(
            &crate::wsl_worker::PooledScriptRequest {
                distribution: DISTRO,
                user: USER,
                cd: None,
                login_shell: false,
                script: &PROBE_SCRIPT,
                script_args: &[],
                stdin_bytes: b"",
                timeout: Duration::from_secs(5),
                max_stdout_bytes: 1024,
                max_stderr_bytes: 1024,
                logger: None,
            },
            WakePolicy::RequireRunning,
        )
        .await
        .expect_err("Stopped WSL 必须拦截 wsl_worker");
        assert!(pool_err.is_wsl_stopped());

        let py_err = crate::wsl_python::run_wsl_python_with_policy(
            &crate::wsl_python::WslPythonCommandOptions {
                distribution: DISTRO,
                user: USER,
                cd: None,
                login_shell: false,
                python_args: &["-I", "-u"],
                script_label: "opt046_noop.py",
                capture_stderr: true,
            },
            &[],
            PROBE_SCRIPT.encode_payload(b""),
            Duration::from_secs(5),
            1024,
            1024,
            WakePolicy::RequireRunning,
        )
        .await
        .expect_err("Stopped WSL 必须拦截 wsl_python");
        assert!(py_err.is_wsl_stopped());

        // 3. SKILL.md / MCP 批量被动读取门控
        let batch_err = crate::extension_store::transport::run_wsl_batch_read(
            &crate::extension_store::transport::WslBatchReadSpec {
                distribution: DISTRO,
                user: USER,
                script: &PROBE_SCRIPT,
                req: &serde_json::json!({}),
                timeout: Duration::from_secs(5),
                max_stdout_bytes: 1024,
                read_subject: "Skills 目录",
                access_target: "Skills 目录",
                stdout_limit_subject: "Skills 扫描结果",
                response_subject: "Skills 扫描",
                default_fail_message: "读取 WSL Skills 失败",
                wake_policy: WakePolicy::RequireRunning,
            },
        )
        .await;
        assert!(batch_err.is_err(), "Stopped WSL 被动扩展读取应返回离线错误");

        // 4. WSL 时区探测缓存（RequireRunning 零唤醒）+ AGY 只读发现/占用门控 + 引擎文件根被动查询
        let _ = crate::preferences::wsl_time_zone_cached(DISTRO, USER).await;
        let _ = crate::antigravity::local_store::discover_wsl_sessions(DISTRO, USER).await;
        let ctx = serde_json::json!({"backend": "claude", "wslDistribution": DISTRO, "instanceId": format!("claude:wsl:{DISTRO}")});
        let roots =
            crate::preferences::harness_file_roots_with_policy(&ctx, WakePolicy::RequireRunning)
                .await
                .expect("RequireRunning 引擎根查询应静默降级");
        assert!(roots.is_empty());

        // 5. 真实 HarnessController 触发 Claude::reconnect、60s 额度被动查询与 Antigravity 延迟删盘/侧边清理
        let temp_dir = tempfile::tempdir().expect("tempdir");
        let controller =
            crate::HarnessController::new(temp_dir.path().to_path_buf()).expect("controller");
        controller.engines.claude().reconnect();
        tokio::time::sleep(Duration::from_millis(150)).await;
        let claude_cfg = crate::claude::WslConfig {
            distribution: DISTRO.into(),
            user: USER.into(),
            executable: "/home/elves-test/.local/bin/claude".into(),
        };
        let _ = controller
            .engines
            .claude()
            .subscription_usage_with_mode(claude_cfg, true, false, false)
            .await;
        let agy_cfg = crate::antigravity::acp::EnvConfig {
            distribution: DISTRO.into(),
            user: USER.into(),
            executable: "/home/elves-test/.local/bin/agy".into(),
        };
        let _ = controller
            .engines
            .antigravity()
            .subscription_usage(agy_cfg, true, false, false)
            .await;
        let _ = controller
            .engines
            .antigravity()
            .sweep_deferred_native_cleanups()
            .await;
        let _ = controller.engines.claude().release().await;

        let after = metrics_snapshot();
        let running_after = running_wsl_distributions_fresh().await;
        assert_eq!(
            after.wake_count, before.wake_count,
            "全链路被动检查期间 wake_count 增量必须为 0: before={} after={}",
            before.wake_count, after.wake_count
        );
        assert!(
            after.blocked_stopped_count > before.blocked_stopped_count,
            "前置拦截必须真实触发 blocked_stopped_count 递增"
        );
        assert!(
            !running_after.iter().any(|d| d.eq_ignore_ascii_case(DISTRO)),
            "{DISTRO} 在停机零唤醒探针后意外被唤醒: running={running_after:?}"
        );
    }
}
