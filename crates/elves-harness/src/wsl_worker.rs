//! `[harness-exec · 组件 2：WSL 隔离脚本执行入口]` 经单 `(distro_lower, user)` 多路复用 `WslSidecar`
//! 代理执行嵌入式 Python 3 脚本（OPT-046 阶段 2 收编，已物理删除旧双桶独立常驻 Worker 池）。
//!
//! 架构边界（用户要求 2026-12-23，仅适用于跨 WSL 边界调用，与 `fastsh` 彻底脱钩）：
//! - **适用端边界**：跨 `\\wsl.localhost\`（9P）读写会丢失 Linux 权限/属主且无法持有 Linux SQLite WAL 锁，
//!   必须在目标发行版内运行 Python 3；而 Windows 本机 Harness 自身即是常驻原生 Rust 进程，
//!   同类逻辑内存直跑更快且不应依赖用户机器安装 Python，因此本入口仅面向 WSL；
//! - **单 Sidecar 多路复用（OPT-046 阶段 2）**：同 `(distro_lower, user)` 下 `login_shell = true/false`
//!   均统一复用唯一 `WslSidecar` 的单线程预 fork `Zygote` 隔离沙箱（经 `use_login_env` 切换登录环境），
//!   空闲 60 秒后经双时钟 Scale-to-Zero 排空至 0 进程；
//! - **受控容错回退**：仅当 Sidecar 自身传输/启动 I/O 失败且非 `WslStopped`、非 `ColdPassiveSkipped` 时，
//!   记录 `wsl_worker.fallback` 诊断日志并回退一次受管 `wsl_python`（`SupervisedWslChild`）调用；
//!   `WslStopped`、`ColdPassiveSkipped`、`Timeout`、`StdoutLimitExceeded` 与远端确定错误绝不绕过策略回退。

use std::io;
use std::time::{Duration, Instant};

use elves_core::diagnostic_log::DiagnosticLogger;
use serde_json::json;

use crate::wsl_gateway::{WakePolicy, WakeReason, wrap_linux_oneshot_script_with_parent_watchdog};
use crate::wsl_python::{
    CachedScript, GuardedRunError, RunError, RunOutput, WslPythonCommandOptions,
    encode_script_and_stdin_payload, run_wsl_python_with_policy,
};
use crate::wsl_sidecar::{
    ExecIsolatedRequest, LeaseKind, SidecarError, SidecarKey, WslSidecarManager,
};

/// 一次性回退路径共用的 Python 参数。`-I` 是隔离模式：脚本会切到用户主目录执行，
/// 不隔离时主目录里的 `hashlib.py` 等同名文件会顶替标准库，让额度统计等脚本直接报错。
const ISOLATED_PYTHON_ARGS: [&str; 2] = ["-I", "-u"];

#[derive(Clone, Copy)]
pub(crate) struct PooledScriptRequest<'a> {
    pub distribution: &'a str,
    pub user: &'a str,
    pub cd: Option<&'a str>,
    pub login_shell: bool,
    pub script: &'a CachedScript,
    pub script_args: &'a [&'a str],
    pub stdin_bytes: &'a [u8],
    pub timeout: Duration,
    pub max_stdout_bytes: usize,
    pub max_stderr_bytes: usize,
    pub logger: Option<&'a DiagnosticLogger>,
}

fn emit_worker_log(logger: Option<&DiagnosticLogger>, event: &str, detail: serde_json::Value) {
    if let Some(log) = logger {
        let _ = log.append_sync(event, detail);
    } else {
        let _ = elves_core::diagnostic_log::append_diagnostic_log(event, detail);
    }
}

/// 将 `SidecarError` 结构化分类为“确定错误直接返回”或“传输级故障可按容错契约回退一次 `wsl_python`”。
enum SidecarExecFailure {
    /// 策略拦截（`WslStopped`/`ColdPassiveSkipped`）、超时、输出超限或远端确定业务错误：禁止回退。
    Definite(RunError),
    /// Sidecar 传输/启动级 I/O 异常：记录诊断后允许回退一次受管一次性 `wsl_python`。
    FallbackToOneshot(String),
}

fn classify_sidecar_exec_error(err: SidecarError) -> SidecarExecFailure {
    if let Some(stopped) = err.wsl_stopped_error().cloned() {
        return SidecarExecFailure::Definite(RunError::from(stopped));
    }
    match err {
        SidecarError::WslStopped(stopped) => SidecarExecFailure::Definite(RunError::from(stopped)),
        SidecarError::ColdPassiveSkipped { distro } => {
            SidecarExecFailure::Definite(RunError::Io(io::Error::new(
                io::ErrorKind::WouldBlock,
                SidecarError::ColdPassiveSkipped { distro },
            )))
        }
        SidecarError::Timeout(timeout) => SidecarExecFailure::Definite(RunError::Timeout(timeout)),
        SidecarError::StdoutLimitExceeded { limit } => {
            SidecarExecFailure::Definite(RunError::StdoutLimitExceeded { limit })
        }
        // OPT-046（MUST-2）：仅明确在未关停且请求未入线（PreDispatchDisconnected）时允许回退一次受管 oneshot；
        // 全局关停（ShuttingDown）、在途事务冷态拒绝（SlotColdForInFlight）、派发后断连（AfterDispatchDisconnected，
        // 结果未知禁止双执行写脚本）及兜底 Io 错误均按确定错误直接返回。
        SidecarError::PreDispatchDisconnected { reason } => {
            SidecarExecFailure::FallbackToOneshot(reason)
        }
        SidecarError::ShuttingDown { .. }
        | SidecarError::SlotColdForInFlight { .. }
        | SidecarError::AfterDispatchDisconnected { .. }
        | SidecarError::Forbidden { .. }
        | SidecarError::Conflict { .. }
        | SidecarError::PayloadTooLarge { .. }
        | SidecarError::InvalidEncoding { .. }
        | SidecarError::Remote { .. }
        | SidecarError::Io(_) => SidecarExecFailure::Definite(RunError::Io(io::Error::other(err))),
    }
}

async fn run_oneshot_fallback(
    req: &PooledScriptRequest<'_>,
    policy: WakePolicy,
) -> Result<RunOutput, RunError> {
    let opts = WslPythonCommandOptions {
        distribution: req.distribution,
        user: req.user,
        cd: req.cd,
        login_shell: req.login_shell,
        python_args: &ISOLATED_PYTHON_ARGS,
        script_label: req.script.label(),
        capture_stderr: true,
    };
    let wrapped_source = wrap_linux_oneshot_script_with_parent_watchdog(req.script.source());
    let payload = encode_script_and_stdin_payload(&wrapped_source, req.stdin_bytes);
    run_wsl_python_with_policy(
        &opts,
        req.script_args,
        payload,
        req.timeout,
        req.max_stdout_bytes,
        req.max_stderr_bytes,
        policy,
    )
    .await
}

/// 经单 `(distro, user)` 多路复用 `WslSidecar` 执行嵌入式脚本（默认 `AllowWake(UserConfigSave)`，
/// 保持既有主动写入调用方签名与行为兼容；被动读取请调用 [`run_pooled_script_with_policy`] 或 [`run_pooled_script_with_lease`]）。
pub(crate) async fn run_pooled_script(
    req: &PooledScriptRequest<'_>,
) -> Result<RunOutput, RunError> {
    run_pooled_script_with_policy(req, WakePolicy::AllowWake(WakeReason::UserConfigSave)).await
}

/// 带显式 [`WakePolicy`] 门控的 Sidecar 脚本执行入口：
/// `RequireRunning` 下目标发行版未运行时零唤醒直接返回带 [`crate::wsl_gateway::WslStoppedError`] 的 `RunError`。
pub(crate) async fn run_pooled_script_with_policy(
    req: &PooledScriptRequest<'_>,
    policy: WakePolicy,
) -> Result<RunOutput, RunError> {
    run_pooled_script_with_lease(req, LeaseKind::ActiveForeground, policy).await
}

/// 为周期后台只读探测选择租约（OPT-046 阶段 2 `D-01` 根治）：
/// 当发行版前台空闲已达 Sidecar 归零阈值（60s）时降级为 `LeaseKind::PassivePiggyback`
///（`Cold` 态绝不冷启 Sidecar、`Ready` 态搭便车不续命）；在 60s 活跃窗口内允许按需复用且因配合
/// `WakePolicy::RequireRunning` 绝不刷新前台空闲时钟，从而同时保障 60s Sidecar 归零与 5 分钟额度保眠。
pub(crate) fn background_readonly_lease(distribution: &str) -> LeaseKind {
    if crate::wsl_gateway::idle_duration(distribution)
        >= crate::wsl_sidecar::SIDECAR_IDLE_SHUTDOWN_TTL
    {
        LeaseKind::PassivePiggyback
    } else {
        LeaseKind::ActiveForeground
    }
}

/// 判定 `RunError` 是否来自 `WslSidecar` 空闲冷态被动搭便车静默跳过（`ColdPassiveSkipped`）。
pub(crate) fn is_cold_passive_skipped_run_error(err: &RunError) -> bool {
    matches!(
        err,
        RunError::Io(io_err)
            if io_err
                .get_ref()
                .and_then(|inner| inner.downcast_ref::<SidecarError>())
                .is_some_and(|e| matches!(e, SidecarError::ColdPassiveSkipped { .. }))
    )
}

/// 判定 `anyhow::Error` 错误链是否包含 `SidecarError::ColdPassiveSkipped`。
pub(crate) fn is_cold_passive_skipped_anyhow(err: &anyhow::Error) -> bool {
    err.chain().any(|cause| {
        cause
            .downcast_ref::<SidecarError>()
            .is_some_and(|e| matches!(e, SidecarError::ColdPassiveSkipped { .. }))
    })
}

/// 周期后台只读脚本执行入口：始终使用 `WakePolicy::RequireRunning` 且在发行版空闲满 60s 后自动降级为
/// `LeaseKind::PassivePiggyback`，严禁在 Sidecar 归零后反复冷启或重置前台空闲时钟。
pub(crate) async fn run_background_readonly_script(
    req: &PooledScriptRequest<'_>,
) -> Result<RunOutput, RunError> {
    run_pooled_script_with_lease(
        req,
        background_readonly_lease(req.distribution),
        WakePolicy::RequireRunning,
    )
    .await
}

/// 带显式 [`LeaseKind`] 与 [`WakePolicy`] 的 Sidecar 脚本执行入口：
/// 周期被动任务可传 `LeaseKind::PassivePiggyback` 以避免在 `Cold` 态冷启 Sidecar 或刷新前台空闲时钟。
pub(crate) async fn run_pooled_script_with_lease(
    req: &PooledScriptRequest<'_>,
    lease: LeaseKind,
    policy: WakePolicy,
) -> Result<RunOutput, RunError> {
    run_pooled_script_on_manager(WslSidecarManager::global(), req, lease, policy, |r, p| {
        Box::pin(run_oneshot_fallback(r, p))
    })
    .await
}

pub(crate) async fn run_pooled_script_on_manager<'a, F>(
    manager: &WslSidecarManager,
    req: &'a PooledScriptRequest<'a>,
    lease: LeaseKind,
    policy: WakePolicy,
    oneshot_runner: F,
) -> Result<RunOutput, RunError>
where
    F: FnOnce(
        &'a PooledScriptRequest<'a>,
        WakePolicy,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<RunOutput, RunError>> + Send + 'a>,
    >,
{
    let started = Instant::now();
    let key = SidecarKey::new(req.distribution, req.user);
    let sidecar_req = ExecIsolatedRequest {
        label: req.script.label(),
        sha: req.script.code_sha256(),
        script_source: req.script.source(),
        args: req.script_args,
        stdin_bytes: req.stdin_bytes,
        cwd: req.cd,
        use_login_env: req.login_shell,
        timeout: req.timeout,
        max_stdout_bytes: req.max_stdout_bytes,
        max_stderr_bytes: req.max_stderr_bytes,
    };
    match manager
        .exec_isolated(&key, sidecar_req, lease, policy)
        .await
    {
        Ok(result) => {
            if result.stdout.len() > req.max_stdout_bytes {
                return Err(RunError::StdoutLimitExceeded {
                    limit: req.max_stdout_bytes,
                });
            }
            Ok(RunOutput {
                status: elves_core::process::exit_status_from_code(result.exit_code),
                stdout: result.stdout,
                stderr: result.stderr,
            })
        }
        Err(sidecar_err) => match classify_sidecar_exec_error(sidecar_err) {
            SidecarExecFailure::Definite(err) => {
                if !err.is_wsl_stopped() && !matches!(lease, LeaseKind::PassivePiggyback) {
                    emit_worker_log(
                        req.logger,
                        "wsl_worker.error",
                        json!({
                            "distribution": req.distribution,
                            "script": req.script.label(),
                            "phase": "sidecar_exec",
                            "error": err.to_string(),
                            "durationMs": started.elapsed().as_millis() as u64,
                        }),
                    );
                }
                Err(err)
            }
            SidecarExecFailure::FallbackToOneshot(reason) => {
                if manager.is_shutting_down() {
                    return Err(RunError::Io(io::Error::other(SidecarError::ShuttingDown {
                        reason,
                    })));
                }
                emit_worker_log(
                    req.logger,
                    "wsl_worker.fallback",
                    json!({
                        "distribution": req.distribution,
                        "script": req.script.label(),
                        "reason": reason,
                        "durationMs": started.elapsed().as_millis() as u64,
                    }),
                );
                oneshot_runner(req, policy).await
            }
        },
    }
}

/// 带 `ServiceDispatchGuard` 授权门控的脚本执行：
/// 授权拒绝时严格返回 `GuardedRunError::BeforeDispatch`（未向任何 WSL 进程派发请求）；
/// 授权提交通过后再经 `WslSidecar` 执行。
pub(crate) async fn run_pooled_script_guarded(
    req: &PooledScriptRequest<'_>,
    guard: &dyn crate::codex_service::ServiceDispatchGuard,
) -> Result<RunOutput, GuardedRunError> {
    run_pooled_script_guarded_with_policy(
        req,
        guard,
        WakePolicy::AllowWake(WakeReason::UserConfigSave),
    )
    .await
}

/// 带 `ServiceDispatchGuard` 与显式 [`WakePolicy`] 的脚本执行入口。
pub(crate) async fn run_pooled_script_guarded_with_policy(
    req: &PooledScriptRequest<'_>,
    guard: &dyn crate::codex_service::ServiceDispatchGuard,
    policy: WakePolicy,
) -> Result<RunOutput, GuardedRunError> {
    let permit = guard
        .prepare_dispatch()
        .await
        .map_err(GuardedRunError::BeforeDispatch)?;
    let dispatched = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = std::sync::Arc::clone(&dispatched);
    if let Err(err) = permit.commit(Box::new(move || {
        flag.store(true, std::sync::atomic::Ordering::Release);
        Ok(())
    })) {
        if dispatched.load(std::sync::atomic::Ordering::Acquire) {
            return Err(GuardedRunError::AfterDispatch(RunError::Io(
                io::Error::other(err.to_string()),
            )));
        }
        return Err(GuardedRunError::BeforeDispatch(err));
    }
    run_pooled_script_with_policy(req, policy)
        .await
        .map_err(GuardedRunError::AfterDispatch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wsl_gateway::WslStoppedError;

    static NOOP_SCRIPT: CachedScript = CachedScript::new("noop.py", "print('ok')\n");

    #[test]
    fn sidecar_error_mapping_preserves_wsl_stopped_cold_passive_timeout_and_overflow_without_fallback()
     {
        // 1) WslStopped 必须确定透传，绝不回退一次性 wsl_python 绕过 RequireRunning。
        match classify_sidecar_exec_error(SidecarError::WslStopped(WslStoppedError::new(
            "opt046-stopped",
        ))) {
            SidecarExecFailure::Definite(err) => {
                assert!(err.is_wsl_stopped());
                assert_eq!(err.wsl_stopped_error().unwrap().distro, "opt046-stopped");
            }
            SidecarExecFailure::FallbackToOneshot(_) => panic!("WslStopped 严禁触发 fallback"),
        }

        // 2) ColdPassiveSkipped 必须确定返回 WouldBlock，绝不回退冷启 WSL。
        match classify_sidecar_exec_error(SidecarError::ColdPassiveSkipped {
            distro: "opt046-cold".into(),
        }) {
            SidecarExecFailure::Definite(RunError::Io(io_err)) => {
                assert_eq!(io_err.kind(), io::ErrorKind::WouldBlock);
            }
            _ => panic!("ColdPassiveSkipped 必须映射为 WouldBlock 确定错误"),
        }

        // 3) Timeout 与 StdoutLimitExceeded 必须确定返回对应 RunError。
        match classify_sidecar_exec_error(SidecarError::Timeout(Duration::from_secs(7))) {
            SidecarExecFailure::Definite(RunError::Timeout(d)) => {
                assert_eq!(d, Duration::from_secs(7));
            }
            _ => panic!("Timeout 必须映射为 RunError::Timeout"),
        }
        match classify_sidecar_exec_error(SidecarError::StdoutLimitExceeded { limit: 4096 }) {
            SidecarExecFailure::Definite(RunError::StdoutLimitExceeded { limit }) => {
                assert_eq!(limit, 4096);
            }
            _ => panic!("StdoutLimitExceeded 必须映射为 RunError::StdoutLimitExceeded"),
        }

        // 4) 远端确定错误不盲目重跑（防止写脚本副作用）。
        for remote in [
            SidecarError::Forbidden {
                code: "ESYMLINK".into(),
                message: "forbidden".into(),
            },
            SidecarError::Conflict {
                code: "ECONFLICT".into(),
                message: "conflict".into(),
            },
            SidecarError::Remote {
                code: "EFAIL".into(),
                message: "failed".into(),
                not_sent: false,
                http_status: Some(500),
            },
        ] {
            assert!(
                matches!(
                    classify_sidecar_exec_error(remote),
                    SidecarExecFailure::Definite(_)
                ),
                "远端确定错误严禁盲目回退重跑"
            );
        }

        // 5) MUST-2：仅明确派发前未入线的 PreDispatchDisconnected 允许回退一次受管 oneshot；
        //    ShuttingDown / AfterDispatchDisconnected / SlotColdForInFlight / 兜底 Io 严禁盲目回退重跑！
        assert!(matches!(
            classify_sidecar_exec_error(SidecarError::PreDispatchDisconnected {
                reason: "spawn failed before send".into()
            }),
            SidecarExecFailure::FallbackToOneshot(_)
        ));
        for no_fallback in [
            SidecarError::ShuttingDown {
                reason: "shutting down".into(),
            },
            SidecarError::AfterDispatchDisconnected {
                reason: "pipe broken after write".into(),
            },
            SidecarError::SlotColdForInFlight {
                distro: "opt046-cold".into(),
            },
            SidecarError::Io(io::Error::new(io::ErrorKind::BrokenPipe, "generic io")),
        ] {
            assert!(
                matches!(
                    classify_sidecar_exec_error(no_fallback),
                    SidecarExecFailure::Definite(_)
                ),
                "MUST-2：ShuttingDown / AfterDispatchDisconnected / SlotColdForInFlight / Io 严禁回退 oneshot"
            );
        }
    }

    fn test_noop_request<'a>(
        distro: &'a str,
        login_shell: bool,
        logger: Option<&'a DiagnosticLogger>,
    ) -> PooledScriptRequest<'a> {
        PooledScriptRequest {
            distribution: distro,
            user: "elves-test",
            cd: None,
            login_shell,
            script: &NOOP_SCRIPT,
            script_args: &[],
            stdin_bytes: b"",
            timeout: Duration::from_secs(2),
            max_stdout_bytes: 1024,
            max_stderr_bytes: 1024,
            logger,
        }
    }

    #[tokio::test]
    async fn run_pooled_script_with_policy_blocks_stopped_wsl_without_wake() {
        let distro = "opt046-worker-stopped-distro";
        let _guard = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
        let before = crate::wsl_gateway::metrics_snapshot();
        let req = test_noop_request(distro, false, None);
        let err = run_pooled_script_with_policy(&req, WakePolicy::RequireRunning)
            .await
            .expect_err("RequireRunning 遇到 Stopped 发行版必须拦截");
        assert!(err.is_wsl_stopped());
        let after = crate::wsl_gateway::metrics_snapshot();
        assert_eq!(after.wake_count, before.wake_count);
        assert!(after.blocked_stopped_count >= before.blocked_stopped_count + 1);
    }

    #[tokio::test]
    async fn run_pooled_script_with_lease_passive_piggyback_skips_cold_sidecar_without_fallback() {
        let distro = "opt046-worker-passive-cold";
        let _guard = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, true);
        let before = crate::wsl_gateway::metrics_snapshot();
        let temp_dir = tempfile::tempdir().expect("tempdir");
        let log_path = temp_dir.path().join("worker-passive.log");
        let logger = DiagnosticLogger::with_path(log_path.clone());
        let req = test_noop_request(distro, true, Some(&logger));
        let err = run_pooled_script_with_lease(
            &req,
            LeaseKind::PassivePiggyback,
            WakePolicy::RequireRunning,
        )
        .await
        .expect_err("PassivePiggyback 在 Cold 态 Sidecar 下必须静默跳过");
        match err {
            RunError::Io(io_err) => assert_eq!(io_err.kind(), io::ErrorKind::WouldBlock),
            other => panic!("期望 WouldBlock，实得 {other:?}"),
        }
        let logged = std::fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            !logged.contains("wsl_worker.fallback"),
            "PassivePiggyback 跳过绝不得回退启动一次性 wsl_python：{logged}"
        );
        let after = crate::wsl_gateway::metrics_snapshot();
        assert_eq!(after.wake_count, before.wake_count);
    }

    #[tokio::test]
    async fn run_pooled_script_guarded_rejects_before_dispatch_without_waking_wsl() {
        struct RejectGuard;

        #[async_trait::async_trait]
        impl crate::codex_service::ServiceDispatchGuard for RejectGuard {
            async fn prepare_dispatch(
                &self,
            ) -> anyhow::Result<Box<dyn crate::codex_service::ServiceDispatchPermit>> {
                Err(crate::ApiError::new(403, "只读模式拒绝执行").into())
            }
        }

        let distro = "opt046-worker-guarded-reject";
        let _guard = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
        let before = crate::wsl_gateway::metrics_snapshot();
        let req = test_noop_request(distro, false, None);
        let err = run_pooled_script_guarded_with_policy(
            &req,
            &RejectGuard,
            WakePolicy::AllowWake(WakeReason::UserConfigSave),
        )
        .await
        .expect_err("授权拒绝必须在派发前拦截");
        assert!(matches!(err, GuardedRunError::BeforeDispatch(_)));
        let after = crate::wsl_gateway::metrics_snapshot();
        assert_eq!(after.wake_count, before.wake_count);
    }

    #[tokio::test]
    async fn background_readonly_lease_downgrades_to_passive_after_idle_ttl_without_waking() {
        let distro = "opt046-worker-bg-readonly-idle";
        let _guard = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, true);
        crate::wsl_gateway::wake_policy::set_foreground_idle_for_test(
            distro,
            Duration::from_secs(360),
        );
        assert_eq!(
            background_readonly_lease(distro),
            LeaseKind::PassivePiggyback,
            "空闲满 60s 后周期后台只读脚本必须自动降级为 PassivePiggyback"
        );
        let req = test_noop_request(distro, false, None);
        let err = run_background_readonly_script(&req)
            .await
            .expect_err("空闲满 60s 且 Sidecar 为 Cold 时不得冷启 Sidecar");
        match err {
            RunError::Io(io_err) => assert_eq!(io_err.kind(), io::ErrorKind::WouldBlock),
            other => panic!("期望 WouldBlock，实得 {other:?}"),
        }
        assert!(
            crate::wsl_gateway::idle_duration(distro) >= Duration::from_secs(355),
            "后台只读脚本绝不得重置 5 分钟保眠空闲时钟"
        );
        crate::wsl_gateway::wake_policy::clear_foreground_activity_for_test(distro);
    }

    async fn run_pooled_with_counting_fallback(
        mgr: &WslSidecarManager,
        req: &PooledScriptRequest<'_>,
        counter: &std::sync::Arc<std::sync::atomic::AtomicUsize>,
        fallback_stdout: &'static [u8],
    ) -> Result<RunOutput, RunError> {
        let fb = std::sync::Arc::clone(counter);
        run_pooled_script_on_manager(
            mgr,
            req,
            LeaseKind::ActiveForeground,
            WakePolicy::AllowWake(WakeReason::UserConfigSave),
            move |_r, _p| {
                fb.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                Box::pin(async move {
                    Ok(RunOutput {
                        status: elves_core::process::exit_status_from_code(0),
                        stdout: fallback_stdout.to_vec(),
                        stderr: Vec::new(),
                    })
                })
            },
        )
        .await
    }

    #[tokio::test]
    async fn opt046_must2_shutdown_never_triggers_oneshot_fallback() {
        let distro = "opt046-must2-shutdown-no-fallback";
        let (_g, ctrl, inner, _key) = crate::wsl_sidecar::client::tests::make_mock_manager_fixture(
            distro,
            Duration::from_secs(60),
        );
        let mgr = WslSidecarManager::from_inner_for_test(inner);
        mgr.shutdown_all().await;

        let req = test_noop_request(distro, false, None);
        let fallback_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let err = run_pooled_with_counting_fallback(&mgr, &req, &fallback_calls, b"")
            .await
            .expect_err("关停期必须直接失败而非回退 oneshot");
        assert!(
            matches!(err, RunError::Io(_)),
            "期望确定性 ShuttingDown 包装错误，实得 {err:?}"
        );
        assert_eq!(
            fallback_calls.load(std::sync::atomic::Ordering::Acquire),
            0,
            "MUST-2：shutdown_all() 后严禁逆向拉起 oneshot fallback"
        );
        assert_eq!(
            ctrl.spawn_count.load(std::sync::atomic::Ordering::Acquire),
            0,
            "MUST-2：shutdown_all() 后严禁冷启 Sidecar"
        );
    }

    #[tokio::test]
    async fn opt046_must2_after_dispatch_disconnect_never_replays_oneshot_while_pre_dispatch_allows()
     {
        let distro = "opt046-must2-after-dispatch-no-replay";
        let (_g, ctrl, inner, _key) = crate::wsl_sidecar::client::tests::make_mock_manager_fixture(
            distro,
            Duration::from_secs(60),
        );
        let mgr = WslSidecarManager::from_inner_for_test(inner);
        static WRITE_SCRIPT: CachedScript =
            CachedScript::new("must2_write.py", "print('non-idempotent')\n");

        // 1) 脚本已写入 writer_tx 送达 Sidecar（exec_received_count==1）后断连：严禁回退 oneshot 双执行！
        *ctrl.crash_on_exec_label.lock().unwrap() = Some("must2_write.py".to_owned());
        let mut req = test_noop_request(distro, false, None);
        req.script = &WRITE_SCRIPT;
        let fallback_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let err = run_pooled_with_counting_fallback(&mgr, &req, &fallback_calls, b"fallback")
            .await
            .expect_err("派发后断连必须返回 OutcomeUnknown 确定错误");
        assert!(matches!(err, RunError::Io(_)));
        assert_eq!(
            ctrl.exec_received_count
                .load(std::sync::atomic::Ordering::Acquire),
            1,
            "Mock Sidecar 必须已真实收到脚本执行请求"
        );
        assert_eq!(
            fallback_calls.load(std::sync::atomic::Ordering::Acquire),
            0,
            "MUST-2：已入线派发后断连严禁回退 oneshot 双执行非幂等写脚本"
        );

        // 2) 对照：派发前启动失败（PreDispatchDisconnected，未入线、exec_received_count 不变）允许回退一次 oneshot
        let distro2 = "opt046-must2-pre-dispatch-fallback";
        let (_g2, ctrl2, inner2, _key2) =
            crate::wsl_sidecar::client::tests::make_mock_manager_fixture(
                distro2,
                Duration::from_secs(60),
            );
        *ctrl2.fail_spawn_reason.lock().unwrap() =
            Some("simulated pre-dispatch spawn error".into());
        let mgr2 = WslSidecarManager::from_inner_for_test(inner2);
        let req2 = test_noop_request(distro2, false, None);
        let fb2_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let out = run_pooled_with_counting_fallback(&mgr2, &req2, &fb2_calls, b"oneshot-ok")
            .await
            .expect("明确派发前失败应允许回退一次 oneshot");
        assert_eq!(out.stdout, b"oneshot-ok");
        assert_eq!(
            fb2_calls.load(std::sync::atomic::Ordering::Acquire),
            1,
            "派发前未入线失败应准确回退一次 oneshot"
        );
        assert_eq!(
            ctrl2
                .exec_received_count
                .load(std::sync::atomic::Ordering::Acquire),
            0
        );
        mgr.shutdown_all().await;
        mgr2.shutdown_all().await;
    }
}
