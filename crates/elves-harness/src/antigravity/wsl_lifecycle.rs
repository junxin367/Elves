//! WSL 子进程优雅退出包装、UTF-16LE `wsl.exe` 系统报错解码透传与按发行版指数退避。
//!
//! 根因与约束（AGY-012）：
//! 1. 直接给 `wsl.exe` 短命令挂 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Windows `ProcessJob`，在主进程
//!    已退出但慢退出/阻塞的 Windows Interop MCP 子进程仍存活时，Rust 侧 `Drop` `ProcessJob` 会强杀
//!    Windows 侧 `wslhost.exe` / `node.exe`，导致 Linux 侧 `/init` 与 `Relay(<pid>)` 孤儿永久滞留并
//!    耗尽 WSL 2 的 2,048 条 VMBus 通道。
//! 2. 因此所有 WSL 短命令统一在 Linux 侧以独立进程组（`setsid`）+ 唯一标记环境变量
//!    `ELVES_AGY_CMD_TOKEN` 包装运行：主进程退出后、离开 Linux 前先对同组及同标记残留子进程发
//!    `SIGTERM`（无残留则 0 延迟退出；有残留则最多等待 2.5s），超窗再发 `SIGKILL` 收尾；
//!    超时/取消路径同样坚持“先 Linux 优雅收敛、再等 `wsl.exe` 自然退出、最后 Windows `ProcessJob` 兜底”。
//! 3. `wsl.exe` 在宿主系统异常时常将 UTF-16LE 报错（如 `Wsl/Service/WSAENOBUFS`）写往 `stdout` 而非
//!    `stderr`；本模块统一解码并识别 WSL 系统级故障，对持续失败按发行版实施指数退避，避免高频重试雪上加霜。

use std::process::Stdio;
use std::time::{Duration, Instant};

use tokio::process::{Child, Command};

use super::acp::EnvConfig;
pub(crate) use crate::wsl_gateway::{
    check_wsl_backoff, classify_and_record_wsl_output, decode_wsl_output, extract_wsl_system_error,
    format_wsl_backoff_error, is_wsl_service_resource_error, record_wsl_success,
    record_wsl_system_failure,
};

/// 官方 `agy` 短命令运行时的 HOME 隔离模式（OPT-014）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CliHomeMode {
    /// 保持用户真实 HOME（用于 `agy logout` 等需要变更正式配置目录状态的命令）。
    UserHome,
    /// 使用无 MCP 隔离 HOME（用于 `agy usage --json`、`agy login --status`、`agy models` 等只读查询命令，
    /// 避免后台只读查询反复拉起用户全局及跨端 Interop MCP 进程）。
    IsolatedNoMcp,
}

/// 注入到单次 WSL 短命令 Linux 进程树的唯一标记环境变量名，用于精确清理残留子进程而不伤及无关会话。
pub(crate) const WSL_CMD_TOKEN_ENV: &str = "ELVES_AGY_CMD_TOKEN";

macro_rules! wsl_graceful_wrapper_core {
    () => {
        concat!(
            r#"export AGY_CLI_DISABLE_AUTO_UPDATE=true ELVES_AGY_CMD_TOKEN="$1"; shift; g=0; "#,
            r#"gf=-Fla; printf x | grep -Fla x >/dev/null 2>&1 || gf=-Fl; "#,
            r#"c(){ local s="$1" q st f a=0; "#,
            r#"if [ "$g" -gt 0 ] && kill -0 -- -"$g" 2>/dev/null; then "#,
            r#"for f in /proc/[0-9]*/stat; do q="${f#/proc/}"; q="${q%/stat}"; "#,
            r#"[ "$q" = "$$" ] || [ "$q" = "$PPID" ] && continue; "#,
            r#"read -r st < "$f" 2>/dev/null || continue; set -- ${st##*) }; "#,
            r#"[ "$3" = "$g" ] || continue; case "$1" in Z|X) continue;; esac; "#,
            r#"a=1; [ "$s" != 0 ] && kill -s "$s" -- -"$g" 2>/dev/null || true; break; done; fi; "#,
            r#"for f in $(env -u ELVES_AGY_CMD_TOKEN grep "$gf" "ELVES_AGY_CMD_TOKEN=$ELVES_AGY_CMD_TOKEN" /proc/[0-9]*/environ 2>/dev/null); do "#,
            r#"q="${f#/proc/}"; q="${q%/environ}"; [ "$q" = "$$" ] || [ "$q" = "$PPID" ] && continue; "#,
            r#"read -r st < "/proc/$q/stat" 2>/dev/null || continue; st="${st##*) }"; case "$st" in Z*|X*) continue;; esac; "#,
            r#"a=1; [ "$s" != 0 ] && kill -s "$s" "$q" 2>/dev/null || true; done; return $((1-a)); }; "#,
            r#"if command -v setsid >/dev/null 2>&1; then setsid "$@" & p=$!; g=$p; else "$@" & p=$!; fi; "#,
            r#"trap 'c TERM' TERM INT; wait "$p"; rc=$?; "#,
            r#"if c TERM; then i=0; while [ "$i" -lt 50 ] && c 0; do sleep 0.05 2>/dev/null || sleep 1; i=$((i+1)); done; "#,
            r#"if c 0; then c KILL || true; i=0; while [ "$i" -lt 10 ] && c 0; do sleep 0.05 2>/dev/null || sleep 1; i=$((i+1)); done; fi; fi; "#,
            r#"exit "$rc""#,
        )
    };
}

/// WSL 短命令单行优雅退出包装器（经 `/bin/bash -lc` 在目标登录环境运行，保留 `TZ`、`PATH` 与 `~`）：
/// - 注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 与本次唯一的 `ELVES_AGY_CMD_TOKEN`；
/// - 使用 `setsid` 让目标命令运行在独立进程组，原样继承 `stdout`/`stderr` 不混入任何杂音；
/// - 兼容 BusyBox `grep`（不支持 `-a` 时自动回退 `-Fl`）；
/// - 等待主进程结束并记录真实退出码；进程组活态判定过滤僵尸态 `Z`/`X` 避免空转，无残留活进程 0 延迟返回；
/// - 若存在残留同组/同标记活进程，先发 `TERM` 最多等待 2.5s（每 50ms 检查，清空即刻退出），
///   仍顽固存活再发 `KILL` 并最多等待 0.5s 确认收敛，最终以主进程真实退出码退出 Linux；
/// - 统一使用 POSIX 无 `SIG` 前缀信号名（`TERM` / `KILL`），避免在 `/bin/sh` (`dash`) 环境下 `kill -s SIGTERM` 报 `rc=2` 静默失效。
const WSL_GRACEFUL_WRAPPER_SCRIPT: &str = wsl_graceful_wrapper_core!();

/// OPT-014（用户要求，2026-12-13 实机验证）：对只读查询命令（`agy usage --json`、`agy login --status`、
/// `agy models`）先在目标 WSL 用户下准备固定无 MCP 隔离目录（`$HOME/.cache/elves/agy-usage-home`，空 `.gemini/config/`），
/// 仅当真实 `$HOME/.gemini/antigravity-cli` 已存在时建立目录软链（而非单文件软链，避免 token 刷新原子 `rename()`
/// 替换断链，同时不读取或复制凭据文件），并按存在性同步 `agy 1.6.x` 0 字节统一会话标记 `.gemini/antigravity-unified-session`；
/// 若真实目录尚不存在则清理悬空软链并保持空目录、绝不修改真实 `$HOME`；
/// 若目录或软链准备失败则保留真实 `$HOME` 安全回退，防止已登录实例被误判 401 登出。
const WSL_ISOLATED_GRACEFUL_WRAPPER_SCRIPT: &str = concat!(
    r#"_rh="${HOME%/}"; case "$_rh" in /*) _ih="$_rh/.cache/elves/agy-usage-home"; "#,
    r#"if (umask 077 && mkdir -p "$_ih/.gemini/config") 2>/dev/null; then "#,
    r#"_s="$_rh/.gemini/antigravity-cli"; _d="$_ih/.gemini/antigravity-cli"; "#,
    r#"if [ -d "$_s" ]; then if [ "$(readlink "$_d" 2>/dev/null)" != "$_s" ]; then "#,
    r#"[ -L "$_d" ] || rm -rf "$_d" 2>/dev/null || true; "#,
    r#"ln -sfn "$_s" "$_d" 2>/dev/null || true; fi; "#,
    r#"elif [ -L "$_d" ]; then rm -f "$_d" 2>/dev/null || true; fi; "#,
    r#"_m=.gemini/antigravity-unified-session; "#,
    r#"if [ -f "$_rh/$_m" ]; then : >>"$_ih/$_m" 2>/dev/null; else rm -f "$_ih/$_m" 2>/dev/null; fi; "#,
    r#"if { [ ! -d "$_s" ] || [ -L "$_d" ]; } && cd "$_ih" 2>/dev/null; then export HOME="$_ih"; fi; "#,
    r#"fi;; esac; "#,
    wsl_graceful_wrapper_core!(),
);

/// WSL 按专属环境变量精准清理单行脚本（`/bin/sh -c`，不依赖 Python，绝不误杀无关进程）：
/// - 参数 `$1` 为环境变量名（如 `ELVES_AGY_CMD_TOKEN` 或 `ELVES_ACP_CONN_ID`），`$2` 为唯一值；
/// - 兼容 BusyBox `grep`（不支持 `-a` 时自动回退 `-Fl`）；
/// - 先对匹配到的非僵尸活进程（及其作为组长的进程组）发 POSIX `TERM`（严禁使用 `SIGTERM`，Ubuntu/Debian `dash` 下 `kill -s SIGTERM` 会报 `rc=2` 静默失效），最多等 1.5s；
/// - 仍存活则发 POSIX `KILL` 并最多等 0.5s 确认离开活态。
const WSL_ENV_CLEANUP_SCRIPT: &str = concat!(
    r#"_k="$1"; _v="$2"; _gf=-Fla; printf x | grep -Fla x >/dev/null 2>&1 || _gf=-Fl; "#,
    r#"c(){ _s="$1"; _a=0; "#,
    r#"for _f in $(grep "$_gf" "$_k=$_v" /proc/[0-9]*/environ 2>/dev/null); do "#,
    r#"_q="${_f#/proc/}"; _q="${_q%/environ}"; [ "$_q" = "$$" ] || [ "$_q" = "$PPID" ] && continue; "#,
    r#"read -r _st < "/proc/$_q/stat" 2>/dev/null || continue; set -- ${_st##*) }; case "$1" in Z|X) continue;; esac; "#,
    r#"_a=1; if [ "$_s" != 0 ]; then [ "$3" = "$_q" ] && kill -s "$_s" -- -"$_q" 2>/dev/null || true; kill -s "$_s" "$_q" 2>/dev/null || true; fi; "#,
    r#"done; return $((1-_a)); }; "#,
    r#"if c TERM; then _i=0; while [ "$_i" -lt 30 ] && c 0; do sleep 0.05 2>/dev/null || sleep 1; _i=$((_i+1)); done; "#,
    r#"if c 0; then c KILL || true; _i=0; while [ "$_i" -lt 10 ] && c 0; do sleep 0.05 2>/dev/null || sleep 1; _i=$((_i+1)); done; fi; fi"#
);

const WSL_CLEANUP_COMMAND_TIMEOUT: Duration = Duration::from_secs(4);
const WSL_SYNC_CLEANUP_FALLBACK_TIMEOUT: Duration = Duration::from_millis(1200);
const WSL_SYNC_CHILD_GRACEFUL_WAIT: Duration = Duration::from_millis(300);
const WSL_CHILD_GRACEFUL_WAIT: Duration = Duration::from_millis(1500);
const WSL_CHILD_KILL_WAIT: Duration = Duration::from_secs(2);

/// 生成单次 WSL 短命令专属标记令牌（纯 ASCII，不含 Shell 元字符）。
pub(crate) fn next_wsl_cmd_token() -> String {
    format!("elves-agy-cmd-{}", uuid::Uuid::new_v4().simple())
}

/// 跨平台封装可选的 Windows `ProcessJob`，供短命令与超时优雅清理统一托管。
#[derive(Default)]
pub(crate) struct OptionalProcessJob {
    #[cfg(windows)]
    inner: Option<elves_core::windows_integration::ProcessJob>,
}

impl OptionalProcessJob {
    pub(crate) fn attach(child: &Child) -> Self {
        #[cfg(windows)]
        {
            Self {
                inner: child.raw_handle().and_then(|handle| {
                    elves_core::windows_integration::ProcessJob::attach(handle, false).ok()
                }),
            }
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            Self {}
        }
    }

    pub(crate) fn terminate(&self) {
        #[cfg(windows)]
        if let Some(ref job) = self.inner {
            job.terminate();
        }
    }
}

/// 构造带 Linux 进程组优雅退出包装的 WSL 短命令（经 `wsl_gateway` 去垫片无窗口启动，且 `kill_on_drop(false)`）。
///
/// 严格保留目标 WSL 发行版、用户、Home 目录（`--cd ~`）和 `/bin/bash -lc` 登录环境（继承目标 WSL 的有效 `TZ` 与 `PATH`），
/// 同时注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 与唯一标记 `ELVES_AGY_CMD_TOKEN=<token>`。
pub(crate) fn build_wsl_graceful_command(
    config: &EnvConfig,
    token: &str,
    home_mode: CliHomeMode,
    program_args: &[&str],
) -> anyhow::Result<Command> {
    crate::instances::validate_instance_env_config(config)?;
    anyhow::ensure!(!config.is_local(), "仅 WSL 实例使用 WSL 优雅退出包装命令");
    anyhow::ensure!(cfg!(windows), "WSL Antigravity 实例需要 Windows WSL2");
    anyhow::ensure!(
        elves_core::is_ascii_token(token, 128, false, b"-_."),
        "WSL 命令跟踪标记无效"
    );
    let wrapper = match home_mode {
        CliHomeMode::UserHome => WSL_GRACEFUL_WRAPPER_SCRIPT,
        CliHomeMode::IsolatedNoMcp => WSL_ISOLATED_GRACEFUL_WRAPPER_SCRIPT,
    };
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
        wrapper,
        "--",
        token,
        &config.executable,
    ]);
    cmd.args(program_args);
    Ok(cmd)
}

fn valid_env_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// 构造按唯一环境变量在目标 WSL 内精准执行 `SIGTERM -> SIGKILL` 清理的轻量命令（经 `wsl_gateway` 去垫片）。
pub(crate) fn build_wsl_env_cleanup_command(
    distribution: &str,
    user: &str,
    env_key: &str,
    env_value: &str,
) -> anyhow::Result<Command> {
    anyhow::ensure!(cfg!(windows), "WSL 清理命令仅支持 Windows 宿主");
    anyhow::ensure!(
        !distribution.is_empty()
            && !user.is_empty()
            && valid_env_key(env_key)
            && elves_core::is_ascii_token(env_value, 128, false, b"-_."),
        "WSL 进程清理参数无效"
    );
    let mut cmd = crate::wsl_gateway::hidden_tokio_wsl_supervised_command();
    cmd.args([
        "--distribution",
        distribution,
        "--user",
        user,
        "--cd",
        "~",
        "--exec",
        "/bin/sh",
        "-c",
        WSL_ENV_CLEANUP_SCRIPT,
        "--",
        env_key,
        env_value,
    ]);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    Ok(cmd)
}

/// 构造按 `ELVES_AGY_CMD_TOKEN` 清理单次 WSL 短命令进程树的轻量命令。
pub(crate) fn build_wsl_token_cleanup_command(
    distribution: &str,
    user: &str,
    token: &str,
) -> anyhow::Result<Command> {
    build_wsl_env_cleanup_command(distribution, user, WSL_CMD_TOKEN_ENV, token)
}

async fn run_wsl_cleanup_command(mut cmd: Command) {
    let Ok(mut cleanup_child) = cmd.spawn() else {
        return;
    };
    if tokio::time::timeout(WSL_CLEANUP_COMMAND_TIMEOUT, cleanup_child.wait())
        .await
        .is_err()
    {
        let _ = cleanup_child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(1), cleanup_child.wait()).await;
    }
}

/// 异步在目标 WSL 发行版内按专属环境变量精准执行 `SIGTERM -> 有界等待 -> SIGKILL` 清理。
/// 供 `usage.rs` 短命令超时路径与 `acp.rs` WSL 会话宿主关闭路径共用，绝不误杀用户终端或无关会话。
pub(crate) async fn terminate_wsl_processes_by_env(
    distribution: &str,
    user: &str,
    env_key: &str,
    env_value: &str,
) {
    if !cfg!(windows)
        || distribution.is_empty()
        || user.is_empty()
        || crate::wsl_gateway::check_wsl_wake(
            distribution,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
        .is_err()
    {
        return;
    }
    let Ok(cmd) = build_wsl_env_cleanup_command(distribution, user, env_key, env_value) else {
        return;
    };
    run_wsl_cleanup_command(cmd).await;
}

/// 异步强杀子进程、在有界窗口内等待回收，并释放 Windows `OptionalProcessJob`。
pub(crate) async fn force_kill_child_and_job_async(child: &mut Child, job: OptionalProcessJob) {
    job.terminate();
    let _ = child.start_kill();
    let _ = tokio::time::timeout(WSL_CHILD_KILL_WAIT, child.wait()).await;
    drop(job);
}

/// 超时/取消/异常路径上的 WSL 短命令分阶段优雅终止：
/// 1. 绝不先 Drop 或 `terminate()` Windows `ProcessJob` 硬杀 `wslhost.exe` / Windows Interop；
/// 2. 先向目标 WSL 发起按 `ELVES_AGY_CMD_TOKEN` 精准定位的 Linux 侧 `SIGTERM -> SIGKILL` 清理；
/// 3. 等待原 `wsl.exe` `child.wait()` 短暂自然收敛（1.5s）；
/// 4. 仅当仍未自然退出时，最后才释放/终止 `ProcessJob` 与 `child.start_kill()` 兜底。
pub(crate) async fn terminate_wsl_command_gracefully(
    distribution: &str,
    user: &str,
    token: &str,
    child: &mut Child,
    job: OptionalProcessJob,
) {
    if !distribution.is_empty()
        && !user.is_empty()
        && !token.is_empty()
        && crate::wsl_gateway::check_wsl_wake(
            distribution,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
        .is_ok()
    {
        if let Ok(cmd) = build_wsl_token_cleanup_command(distribution, user, token) {
            run_wsl_cleanup_command(cmd).await;
        }
        if tokio::time::timeout(WSL_CHILD_GRACEFUL_WAIT, child.wait())
            .await
            .is_ok()
        {
            drop(job);
            return;
        }
    }
    force_kill_child_and_job_async(child, job).await;
}

/// 若给定 `Child` 尚未自然退出，则区分 WSL / 本机执行清理并释放 `OptionalProcessJob`。
pub(crate) async fn finalize_child_and_job(
    config: &EnvConfig,
    token: Option<&str>,
    child: &mut Child,
    job: OptionalProcessJob,
    force_cleanup: bool,
) {
    let already_exited = !force_cleanup && matches!(child.try_wait(), Ok(Some(_)));
    if already_exited {
        drop(job);
        return;
    }
    if !config.is_local() {
        terminate_wsl_command_gracefully(
            &config.distribution,
            &config.user,
            token.unwrap_or(""),
            child,
            job,
        )
        .await;
    } else {
        force_kill_child_and_job_async(child, job).await;
    }
}

/// 为带 `OptionalProcessJob` 的短命令提供异步 Future 取消安全保护（AGY-012）：
/// - 正常退出或超时/失败路径通过 `finish_normal()` / `finalize(true).await` 显式接管并撤防；
/// - 若外层异步 Future 在 `await` 期间被取消提前 `Drop`：
///   - WSL 实例且当前处于 Tokio 运行时内时，将 `child` + `job` + `(distribution, user, token)`
///     移交 `handle.spawn` 执行 `finalize_child_and_job(..., true)` 先 Linux 侧优雅收敛再释放 `job`，
///     绝不在同步 `Drop` 中直接触发 Windows `KILL_ON_JOB_CLOSE` 硬杀 `wslhost.exe` / Windows Interop；
///   - 本机实例或无 Tokio 运行时兜底则直接终止 `job` 与 `child`。
pub(crate) struct WslCommandDropGuard {
    config: EnvConfig,
    token: Option<String>,
    child: Option<Child>,
    job: Option<OptionalProcessJob>,
}

impl WslCommandDropGuard {
    pub(crate) fn new(
        config: EnvConfig,
        token: Option<String>,
        child: Child,
        job: OptionalProcessJob,
    ) -> Self {
        Self {
            config,
            token,
            child: Some(child),
            job: Some(job),
        }
    }

    pub(crate) fn child_mut(&mut self) -> &mut Child {
        self.child
            .as_mut()
            .expect("WslCommandDropGuard child 仅在终结收尾时移出")
    }

    /// 正常退出路径：撤防并立即释放 `OptionalProcessJob`。
    pub(crate) fn finish_normal(mut self) {
        self.child.take();
        if let Some(job) = self.job.take() {
            drop(job);
        }
    }

    /// 显式异常/超时收尾路径：WSL 实例放入独立 Tokio 任务执行后再等待完成，
    /// 即使等待收尾期间外层 Future 再次被取消，Linux 侧优雅清理仍会执行完毕再释放 `job`。
    pub(crate) async fn finalize(mut self, force_cleanup: bool) {
        let Some(mut child) = self.child.take() else {
            if let Some(job) = self.job.take() {
                drop(job);
            }
            return;
        };
        let job = self.job.take().unwrap_or_default();
        if !self.config.is_local()
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let config = self.config.clone();
            let token = self.token.take();
            let cleanup_task = handle.spawn(async move {
                finalize_child_and_job(&config, token.as_deref(), &mut child, job, force_cleanup)
                    .await;
            });
            let _ = cleanup_task.await;
            return;
        }
        finalize_child_and_job(
            &self.config,
            self.token.as_deref(),
            &mut child,
            job,
            force_cleanup,
        )
        .await;
    }
}

/// Tokio 运行时关闭或无运行时环境下的同步快速 Linux 侧按环境变量清理兜底（去垫片、无窗口、有界等待不阻塞退出）。
pub(crate) fn run_wsl_env_cleanup_sync(
    distribution: &str,
    user: &str,
    env_key: &str,
    env_value: &str,
) {
    if !cfg!(windows)
        || distribution.is_empty()
        || user.is_empty()
        || !valid_env_key(env_key)
        || !elves_core::is_ascii_token(env_value, 128, false, b"-_.")
        || crate::wsl_gateway::wake_policy::check_wsl_wake_sync(
            distribution,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .is_err()
    {
        return;
    }
    let mut cmd = crate::process::hidden_command(crate::wsl_gateway::resolve_wsl_executable());
    cmd.args([
        "--distribution",
        distribution,
        "--user",
        user,
        "--cd",
        "~",
        "--exec",
        "/bin/sh",
        "-c",
        WSL_ENV_CLEANUP_SCRIPT,
        "--",
        env_key,
        env_value,
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());
    let Ok(mut cleanup_child) = cmd.spawn() else {
        return;
    };
    let deadline = Instant::now() + WSL_SYNC_CLEANUP_FALLBACK_TIMEOUT;
    loop {
        match cleanup_child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = cleanup_child.kill();
                    let _ = cleanup_child.wait();
                    return;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }
}

fn run_wsl_token_cleanup_sync(distribution: &str, user: &str, token: &str) {
    run_wsl_env_cleanup_sync(distribution, user, WSL_CMD_TOKEN_ENV, token);
}

/// 同步/快速兜底终止子进程与 `OptionalProcessJob`：
/// 在无 Tokio 运行时或运行时关闭取消后台清理任务时，先快速尝试 Linux 侧 token 清理并短等 `wsl.exe` 自然退出，
/// 最后再终止 `ProcessJob` 与 `child.start_kill()`，最大程度避免硬杀 `wslhost.exe` 导致 Linux 孤儿残留。
fn sync_fallback_cleanup_child_and_job(
    config: &EnvConfig,
    token: Option<&str>,
    child: &mut Child,
    job: OptionalProcessJob,
    run_linux_cleanup: bool,
) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        drop(job);
        return;
    }
    if run_linux_cleanup
        && !config.is_local()
        && let Some(tok) = token.filter(|t| !t.is_empty())
    {
        run_wsl_token_cleanup_sync(&config.distribution, &config.user, tok);
        let wait_deadline = Instant::now() + WSL_SYNC_CHILD_GRACEFUL_WAIT;
        while Instant::now() < wait_deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                drop(job);
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    job.terminate();
    let _ = child.start_kill();
    drop(job);
}

/// 包裹交给 `handle.spawn` 的后台异步清理任务：若 Tokio 运行时正在关闭导致该任务未执行完即被取消 Drop，
/// 由本 Guard 在任务销毁时立即触发同步快速兜底清理，防止 `child` / `job` 绕过清理逻辑泄漏。
struct SpawnedCleanupFallbackGuard {
    config: EnvConfig,
    token: Option<String>,
    child: Option<Child>,
    job: Option<OptionalProcessJob>,
    linux_cleanup_started: bool,
}

impl Drop for SpawnedCleanupFallbackGuard {
    fn drop(&mut self) {
        let Some(mut child) = self.child.take() else {
            if let Some(job) = self.job.take() {
                drop(job);
            }
            return;
        };
        let job = self.job.take().unwrap_or_default();
        sync_fallback_cleanup_child_and_job(
            &self.config,
            self.token.as_deref(),
            &mut child,
            job,
            !self.linux_cleanup_started,
        );
    }
}

impl Drop for WslCommandDropGuard {
    fn drop(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        let job = self.job.take().unwrap_or_default();
        if matches!(child.try_wait(), Ok(Some(_))) {
            drop(job);
            return;
        }
        if !self.config.is_local()
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let mut fallback = SpawnedCleanupFallbackGuard {
                config: self.config.clone(),
                token: self.token.take(),
                child: Some(child),
                job: Some(job),
                linux_cleanup_started: false,
            };
            handle.spawn(async move {
                let config = fallback.config.clone();
                let token = fallback.token.clone();
                // OPT-046：取消回收前先经 RequireRunning 核验，停机 WSL 跳过 Linux 侧清理与 1.5s 空等，防止反向冷唤醒。
                if crate::wsl_gateway::check_wsl_wake(
                    &config.distribution,
                    crate::wsl_gateway::WakePolicy::RequireRunning,
                )
                .await
                .is_ok()
                {
                    if let Some(tok) = token.as_deref().filter(|t| !t.is_empty())
                        && let Ok(cmd) =
                            build_wsl_token_cleanup_command(&config.distribution, &config.user, tok)
                    {
                        fallback.linux_cleanup_started = true;
                        run_wsl_cleanup_command(cmd).await;
                    }
                    let exited = if let Some(child_ref) = fallback.child.as_mut() {
                        tokio::time::timeout(WSL_CHILD_GRACEFUL_WAIT, child_ref.wait())
                            .await
                            .is_ok()
                    } else {
                        true
                    };
                    if exited {
                        fallback.child.take();
                        if let Some(job) = fallback.job.take() {
                            drop(job);
                        }
                        return;
                    }
                }
                if let Some(mut child) = fallback.child.take() {
                    let job = fallback.job.take().unwrap_or_default();
                    force_kill_child_and_job_async(&mut child, job).await;
                }
            });
            return;
        }
        sync_fallback_cleanup_child_and_job(
            &self.config,
            self.token.as_deref(),
            &mut child,
            job,
            true,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wsl_gateway::probe::WslBackoffTracker;

    fn encode_utf16le(text: &str, with_bom: bool) -> Vec<u8> {
        let mut out = Vec::with_capacity(text.len() * 2 + 2);
        if with_bom {
            out.extend_from_slice(&[0xFF, 0xFE]);
        }
        for unit in text.encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        out
    }

    #[test]
    fn decode_wsl_output_handles_utf16le_with_and_without_bom_and_utf8() {
        let with_bom = encode_utf16le("Error code: Wsl/Service/WSAENOBUFS\r\n", true);
        assert_eq!(
            decode_wsl_output(&with_bom),
            "Error code: Wsl/Service/WSAENOBUFS"
        );

        let no_bom = encode_utf16le(
            "由于系统缓冲区空间不足或队列已满，不能执行套接字上的操作。\r\n错误代码: Wsl/Service/WSAENOBUFS\r\n",
            false,
        );
        assert_eq!(
            decode_wsl_output(&no_bom),
            "由于系统缓冲区空间不足或队列已满，不能执行套接字上的操作。\n错误代码: Wsl/Service/WSAENOBUFS"
        );

        let plain_ascii_utf16 = encode_utf16le("Wsl/Service/WSAENOBUFS", false);
        assert_eq!(
            decode_wsl_output(&plain_ascii_utf16),
            "Wsl/Service/WSAENOBUFS"
        );

        let utf8 = b"  {\"status\":\"SUCCESS\"}\r\n";
        assert_eq!(decode_wsl_output(utf8), "{\"status\":\"SUCCESS\"}");

        let invalid_utf8 = &[0xFF, 0x80, b'o', b'k'];
        let decoded = decode_wsl_output(invalid_utf8);
        assert!(decoded.ends_with("ok"));
    }

    #[test]
    fn extract_wsl_system_error_prefers_stdout_utf16le_and_ignores_normal_paths() {
        let stdout = encode_utf16le(
            "An operation on a socket could not be performed.\r\nError code: Wsl/Service/WSAENOBUFS\r\n",
            false,
        );
        let err = extract_wsl_system_error(&stdout, b"generic stderr")
            .expect("应从 UTF-16LE stdout 中提取 WSL 系统报错");
        assert!(err.contains("Wsl/Service/WSAENOBUFS"), "实际: {err}");

        let e_abort = encode_utf16le("Wsl/E_ABORT\r\n", true);
        let err_abort =
            extract_wsl_system_error(b"", &e_abort).expect("应支持从 stderr 提取 E_ABORT");
        assert_eq!(err_abort, "Wsl/E_ABORT");

        assert_eq!(
            extract_wsl_system_error(
                br#"{"cwd":"\\\\wsl.localhost\\wsl-cc-us\\home\\junes"}"#,
                b"path /wsl/tmp/file not found"
            ),
            None,
            "普通 UNC/Linux 路径不应误报为 WSL 系统错误"
        );
    }

    #[test]
    fn is_wsl_service_resource_error_classifies_exit_minus_one_and_resource_codes() {
        assert!(is_wsl_service_resource_error("", Some(-1)));
        assert!(is_wsl_service_resource_error(
            "Error code: Wsl/Service/WSAENOBUFS",
            Some(1)
        ));
        assert!(is_wsl_service_resource_error(
            "socket failed: WSAENOBUFS",
            None
        ));
        assert!(is_wsl_service_resource_error(
            "系统资源不足 (os error 1450)",
            Some(1)
        ));
        assert!(is_wsl_service_resource_error(
            "failed with E_ABORT",
            Some(1)
        ));
        assert!(!is_wsl_service_resource_error(
            "You are not logged into Antigravity.",
            Some(1)
        ));
        assert!(!is_wsl_service_resource_error(
            "{\"status\":\"SUCCESS\"}",
            Some(0)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn graceful_wrapper_and_cleanup_commands_are_short_single_line_and_preserve_login_env() {
        let config = EnvConfig {
            distribution: "wsl-cc-us".into(),
            user: "junes".into(),
            executable: "/home/junes/.local/bin/agy".into(),
        };
        let token = "elves-agy-cmd-testtoken123";
        let cmd =
            build_wsl_graceful_command(&config, token, CliHomeMode::UserHome, &["logout"]).unwrap();
        assert_eq!(
            cmd.as_std().get_program(),
            crate::wsl_gateway::resolve_wsl_executable().as_os_str()
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            &args[..9],
            [
                "--distribution",
                "wsl-cc-us",
                "--user",
                "junes",
                "--cd",
                "~",
                "--exec",
                "/bin/bash",
                "-lc",
            ]
        );
        let wrapper = &args[9];
        assert!(
            wrapper.len() < 1500 && !wrapper.contains('\n'),
            "包装脚本须为极短单行参数，实际长度: {}",
            wrapper.len()
        );
        assert!(
            !wrapper.contains(".cache/elves/agy-usage-home"),
            "UserHome 模式不得注入无 MCP 隔离目录前缀"
        );
        assert!(wrapper.contains("AGY_CLI_DISABLE_AUTO_UPDATE=true"));
        assert!(wrapper.contains(WSL_CMD_TOKEN_ENV));
        let setsid_pos = wrapper.find("setsid").expect("应包含 setsid");
        let term_pos = wrapper.find("c TERM").expect("应包含 POSIX c TERM");
        let kill_pos = wrapper.find("c KILL").expect("应包含 POSIX c KILL");
        assert!(
            setsid_pos < term_pos && term_pos < kill_pos,
            "包装脚本应按 setsid -> c TERM -> c KILL 顺序执行"
        );
        assert!(
            !wrapper.contains("kill -s SIG")
                && !wrapper.contains("c SIGTERM")
                && !wrapper.contains("c SIGKILL"),
            "包装脚本不得使用带 SIG 前缀的信号名：{wrapper}"
        );
        assert_eq!(
            &args[10..],
            ["--", token, "/home/junes/.local/bin/agy", "logout"]
        );

        let isolated_cmd = build_wsl_graceful_command(
            &config,
            token,
            CliHomeMode::IsolatedNoMcp,
            &["usage", "--json"],
        )
        .unwrap();
        let isolated_args: Vec<String> = isolated_cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(&isolated_args[..9], &args[..9]);
        let isolated_wrapper = &isolated_args[9];
        assert!(
            isolated_wrapper.len() < 2048 && !isolated_wrapper.contains('\n'),
            "隔离包装脚本须为短单行参数，实际长度: {}",
            isolated_wrapper.len()
        );
        assert!(
            isolated_wrapper.contains(".cache/elves/agy-usage-home")
                && isolated_wrapper.contains(".gemini/antigravity-cli")
                && isolated_wrapper.contains("antigravity-unified-session")
                && isolated_wrapper.contains("readlink")
                && isolated_wrapper.contains("ln -sfn")
                && isolated_wrapper.contains(r#"export HOME="$_ih""#),
            "IsolatedNoMcp 模式须包含目录软链、统一会话标记同步与隔离 HOME 切换逻辑：{isolated_wrapper}"
        );
        assert!(isolated_wrapper.ends_with(WSL_GRACEFUL_WRAPPER_SCRIPT));
        assert_eq!(
            &isolated_args[10..],
            ["--", token, "/home/junes/.local/bin/agy", "usage", "--json"]
        );

        let cleanup = build_wsl_token_cleanup_command("wsl-cc-us", "junes", token).unwrap();
        assert_eq!(
            cleanup.as_std().get_program(),
            crate::wsl_gateway::resolve_wsl_executable().as_os_str()
        );
        let cleanup_args: Vec<String> = cleanup
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        let cleanup_script = &cleanup_args[9];
        assert!(cleanup_script.len() < 1024 && !cleanup_script.contains('\n'));
        let c_term = cleanup_script
            .find("c TERM")
            .expect("清理脚本应含 POSIX c TERM");
        let c_kill = cleanup_script
            .find("c KILL")
            .expect("清理脚本应含 POSIX c KILL");
        assert!(c_term < c_kill, "清理脚本须先 c TERM 后 c KILL");
        assert!(
            !cleanup_script.contains("kill -s SIG")
                && !cleanup_script.contains("c SIGTERM")
                && !cleanup_script.contains("c SIGKILL"),
            "清理脚本不得使用带 SIG 前缀的信号名：{cleanup_script}"
        );
        assert_eq!(&cleanup_args[10..], ["--", WSL_CMD_TOKEN_ENV, token]);
    }

    #[test]
    fn posix_sh_signal_names_are_enforced_in_wrapper_and_cleanup_scripts() {
        for (name, script) in [
            ("WSL_GRACEFUL_WRAPPER_SCRIPT", WSL_GRACEFUL_WRAPPER_SCRIPT),
            (
                "WSL_ISOLATED_GRACEFUL_WRAPPER_SCRIPT",
                WSL_ISOLATED_GRACEFUL_WRAPPER_SCRIPT,
            ),
            ("WSL_ENV_CLEANUP_SCRIPT", WSL_ENV_CLEANUP_SCRIPT),
        ] {
            assert!(
                !script.contains("kill -s SIG")
                    && !script.contains("c SIGTERM")
                    && !script.contains("c SIGKILL")
                    && !script.contains("SIGTERM")
                    && !script.contains("SIGKILL"),
                "{name} 在 /bin/sh (dash) 下禁止使用 SIG 前缀信号名：{script}"
            );
            assert!(
                script.contains("c TERM") && script.contains("c KILL"),
                "{name} 必须使用 POSIX 信号名 TERM / KILL：{script}"
            );
            assert!(
                script.contains("kill -s "),
                "{name} 必须通过 kill -s 投递信号：{script}"
            );
        }
        // 清理脚本直接跑在 /bin/sh -c (Ubuntu/Debian 为 dash)，禁止 bash 专属语法如 `local ` 或 `[[`。
        assert!(
            !WSL_ENV_CLEANUP_SCRIPT.contains("local ")
                && !WSL_ENV_CLEANUP_SCRIPT.contains("[[")
                && !WSL_ENV_CLEANUP_SCRIPT.contains("function "),
            "WSL_ENV_CLEANUP_SCRIPT 必须保持 POSIX /bin/sh 兼容：{WSL_ENV_CLEANUP_SCRIPT}"
        );
    }

    #[test]
    fn decode_wsl_output_handles_unaligned_utf16le_and_odd_utf8_prefix_streams() {
        // 1) 前一块被 read_until(b'\n') 截断后残留前导 0x00，导致 W\0s\0l\0/\0 位于奇偏移 1。
        let leading_nul = b"\0W\0s\0l\0/\0S\0e\0r\0v\0i\0c\0e\0/\0W\0S\0A\0E\0N\0O\0B\0U\0F\0S\0";
        assert_eq!(decode_wsl_output(leading_nul), "Wsl/Service/WSAENOBUFS");
        assert_eq!(
            extract_wsl_system_error(leading_nul, b"").as_deref(),
            Some("Wsl/Service/WSAENOBUFS")
        );

        // 2) 奇长度 UTF-8 前缀紧接 UTF-16LE 的 Wsl/Service/WSAENOBUFS（索引 5 为奇偏移）。
        let mut odd_utf8_mixed = b"err:\n".to_vec();
        odd_utf8_mixed.extend_from_slice(&encode_utf16le("Wsl/Service/WSAENOBUFS\r\n", false));
        assert_eq!(
            decode_wsl_output(&odd_utf8_mixed),
            "err:\nWsl/Service/WSAENOBUFS"
        );
        let extracted = extract_wsl_system_error(&odd_utf8_mixed, b"")
            .expect("奇长度 UTF-8 前缀混合流应精准提取 Wsl/Service/WSAENOBUFS");
        assert!(
            extracted.contains("Wsl/Service/WSAENOBUFS"),
            "实际: {extracted}"
        );

        // 3) 奇长度 UTF-8 前缀后接含中文与英文前缀的无 BOM UTF-16LE 系统报错。
        let mut odd_utf8_cn_mixed = b"log: init\n".to_vec();
        assert_eq!(odd_utf8_cn_mixed.len() % 2, 0);
        odd_utf8_cn_mixed.insert(0, b'['); // 长度 11（奇数）
        odd_utf8_cn_mixed.extend_from_slice(&encode_utf16le(
            "错误代码: Wsl/Service/WSAENOBUFS\r\n",
            false,
        ));
        let decoded_cn = decode_wsl_output(&odd_utf8_cn_mixed);
        assert!(
            decoded_cn.contains("[log: init")
                && decoded_cn.contains("错误代码: Wsl/Service/WSAENOBUFS"),
            "实际: {decoded_cn}"
        );

        // 4) 偶长度 UTF-8 前缀紧接无 BOM UTF-16LE，前缀不应被错当成 UTF-16LE 乱码。
        let mut even_utf8_mixed = b"warn\n".to_vec();
        even_utf8_mixed.pop(); // "warn" (4 bytes)
        even_utf8_mixed.extend_from_slice(&encode_utf16le(
            "Error code: Wsl/Service/WSAENOBUFS\r\n",
            false,
        ));
        let decoded_even = decode_wsl_output(&even_utf8_mixed);
        assert_eq!(decoded_even, "warnError code: Wsl/Service/WSAENOBUFS");

        // 5) 奇偏移前导 0x00 且不含 Wsl/ 特征的纯 UTF-16LE 续行。
        let mut unaligned_plain = vec![0u8];
        unaligned_plain.extend_from_slice(&encode_utf16le("An error occurred.\r\n", false));
        assert_eq!(decode_wsl_output(&unaligned_plain), "An error occurred.");
    }

    #[test]
    fn contains_wsl_error_code_prefix_rejects_lowercase_paths_and_ordinary_logs() {
        for benign in [
            "wsl/config",
            "failed to read wsl/config.json",
            "path /wsl/tmp/file not found",
            r#"{"cwd":"\\wsl.localhost\wsl-cc-us\home\junes"}"#,
            "Wsl/config",
            "Wsl/docs/readme.md",
            "see Wsl/Guide for details",
            "Wsl/Config/settings.toml",
            "/home/junes/wsl/service/main.rs",
            "/home/junes/Wsl/Service/main.rs",
            "my-Wsl/Service/test",
            "Wsl/0x",
            "Wsl/A",
        ] {
            assert_eq!(
                extract_wsl_system_error(benign.as_bytes(), b""),
                None,
                "普通路径/日志不应触发 WSL 系统错误提取：{benign}"
            );
            assert!(
                !is_wsl_service_resource_error(benign, Some(1)),
                "普通路径/日志不应误判为 WSL 服务资源错误：{benign}"
            );
        }

        for real_err in [
            "Error code: Wsl/Service/WSAENOBUFS",
            "错误代码: Wsl/Service/CreateInstance/E_UNEXPECTED",
            "Wsl/CallVm/E_ABORT",
            "Wsl/E_ABORT",
            "Wsl/0x800705aa",
            "Error code: Wsl/CreateInstance/CreateVm/HCS_E_HYPERV_NOT_INSTALLED",
            "Wsl/InstallDistro/0x80070005",
            "Wsl/WSL_E_DISTRO_NOT_FOUND",
            "(Wsl/Service/E_UNEXPECTED)",
        ] {
            assert!(
                is_wsl_service_resource_error(real_err, Some(1)),
                "真实 wsl.exe 错误码必须被识别：{real_err}"
            );
            assert!(
                extract_wsl_system_error(real_err.as_bytes(), b"").is_some(),
                "真实 wsl.exe 错误码必须被提取：{real_err}"
            );
        }
    }

    #[test]
    fn wsl_command_drop_guard_is_send() {
        fn assert_send<T: Send>() {}
        assert_send::<WslCommandDropGuard>();
        assert_send::<SpawnedCleanupFallbackGuard>();
    }

    #[test]
    fn wrapper_and_cleanup_scripts_fallback_for_busybox_grep_and_ignore_zombies() {
        for (name, script) in [
            ("WSL_GRACEFUL_WRAPPER_SCRIPT", WSL_GRACEFUL_WRAPPER_SCRIPT),
            (
                "WSL_ISOLATED_GRACEFUL_WRAPPER_SCRIPT",
                WSL_ISOLATED_GRACEFUL_WRAPPER_SCRIPT,
            ),
        ] {
            assert!(
                script.contains("gf=-Fla; printf x | grep -Fla x")
                    && script.contains("|| gf=-Fl;")
                    && script.contains(r#"grep "$gf""#),
                "{name} 须兼容不支持 -a 的 BusyBox grep"
            );
            assert!(
                script.contains("/proc/[0-9]*/stat")
                    && script.contains(r#"[ "$3" = "$g" ]"#)
                    && script.contains("case \"$1\" in Z|X) continue;; esac;"),
                "{name} 须按 /proc/*/stat 过滤同进程组僵尸态 Z/X 避免空转"
            );
        }
        assert!(
            WSL_ENV_CLEANUP_SCRIPT.contains("_gf=-Fla; printf x | grep -Fla x")
                && WSL_ENV_CLEANUP_SCRIPT.contains("|| _gf=-Fl;")
                && WSL_ENV_CLEANUP_SCRIPT.contains(r#"grep "$_gf""#),
            "WSL_ENV_CLEANUP_SCRIPT 须兼容不支持 -a 的 BusyBox grep"
        );
    }

    #[test]
    fn backoff_tracker_escalates_per_distribution_and_resets_on_success() {
        let tracker = WslBackoffTracker::default();
        let t0 = Instant::now();

        assert!(tracker.check_at("wsl-cc-us", t0).is_none());

        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "Wsl/Service/WSAENOBUFS", t0),
            Duration::from_secs(30)
        );
        // 发行版维度互相独立，且同发行版大小写不敏感。
        assert!(tracker.check_at("wsl-elves-us", t0).is_none());
        let (rem, msg) = tracker
            .check_at("WSL-CC-US", t0 + Duration::from_secs(10))
            .expect("10s 时应仍在 30s 退避窗口内");
        assert_eq!(rem, Duration::from_secs(20));
        assert_eq!(msg, "Wsl/Service/WSAENOBUFS");
        assert!(
            tracker
                .check_at("wsl-cc-us", t0 + Duration::from_secs(31))
                .is_none(),
            "超过退避窗口后应允许重试"
        );

        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "err2", t0 + Duration::from_secs(31)),
            Duration::from_secs(60)
        );
        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "err3", t0 + Duration::from_secs(100)),
            Duration::from_secs(120)
        );
        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "err4", t0 + Duration::from_secs(230)),
            Duration::from_secs(240)
        );
        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "err5", t0 + Duration::from_secs(500)),
            Duration::from_secs(300)
        );
        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "err6", t0 + Duration::from_secs(900)),
            Duration::from_secs(300),
            "连续失败退避上限应封顶在 300s"
        );

        // 任一次成功后立即归零重置，再次失败重新从 30s 开始。
        tracker.record_success("WSL-CC-US");
        assert!(
            tracker
                .check_at("wsl-cc-us", t0 + Duration::from_secs(901))
                .is_none()
        );
        assert_eq!(
            tracker.record_failure_at("wsl-cc-us", "fresh", t0 + Duration::from_secs(905)),
            Duration::from_secs(30)
        );
    }

    #[test]
    fn split_utf16le_lines_reassembled_preserve_alignment_for_acp_stdout() {
        // 模拟 acp.rs 通过 read_until(b'\n') 逐块读取 wsl.exe 的 UTF-16LE stdout，
        // 第一块会在 0x0A 处截断，紧跟的 0x00 落到下一块开头；原样拼接后应完整还原报错。
        let raw = encode_utf16le(
            "An operation on a socket could not be performed.\r\nError code: Wsl/Service/WSAENOBUFS\r\n",
            false,
        );
        let mut reassembled = Vec::new();
        let mut start = 0;
        for (idx, &b) in raw.iter().enumerate() {
            if b == b'\n' {
                reassembled.extend_from_slice(&raw[start..=idx]);
                start = idx + 1;
            }
        }
        if start < raw.len() {
            reassembled.extend_from_slice(&raw[start..]);
        }
        let err = extract_wsl_system_error(&reassembled, b"")
            .expect("拼接后的 UTF-16LE 分片应准确还原 Wsl/Service/WSAENOBUFS");
        assert!(err.contains("Wsl/Service/WSAENOBUFS"), "实际: {err}");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn opt046_r3_must3_stopped_wsl_cleanup_short_circuits_without_spawn() {
        let distro = "opt046-r3m3-cleanup-stopped";
        let _stopped =
            crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
        let w0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
        let b0 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
        let spawn_dummy = || {
            elves_core::process::hidden_tokio_command("cmd.exe")
                .args(["/C", "ping -n 6 127.0.0.1 >NUL"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap()
        };
        terminate_wsl_processes_by_env(distro, "elves-test", "ELVES_AGY_CMD_TOKEN", "tok-async")
            .await;
        run_wsl_env_cleanup_sync(distro, "elves-test", "ELVES_AGY_CMD_TOKEN", "tok-sync");
        let mut c1 = spawn_dummy();
        terminate_wsl_command_gracefully(
            distro,
            "elves-test",
            "tok-graceful",
            &mut c1,
            OptionalProcessJob::default(),
        )
        .await;
        let cfg = EnvConfig {
            distribution: distro.into(),
            user: "elves-test".into(),
            executable: "agy".into(),
        };
        drop(WslCommandDropGuard::new(
            cfg,
            Some("tok-drop".into()),
            spawn_dummy(),
            OptionalProcessJob::default(),
        ));
        let deadline = Instant::now() + Duration::from_secs(2);
        while crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro)
            < b0 + 4
            && Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        crate::wsl_gateway::wake_policy::assert_stopped_zero_wake_for_test(distro, w0, b0, 4);
    }
}
