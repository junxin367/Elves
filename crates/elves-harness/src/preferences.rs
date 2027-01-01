//! 远程设置管理实例的用户级全局指令，并为文件预览确认引擎目录，不提供任意路径写入。
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use anyhow::Context;
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::process::Command;
use tokio::sync::Mutex;

use super::{ApiError, WebState};

// 用户要求直接编辑用户级全局指令；128 KiB 只限制单个 UTF-8 指令文件，避免把整份日志误当指令载入。
const MAX_INSTRUCTION_BYTES: usize = 128 * 1024;

#[cfg(test)]
pub(crate) fn test_environment(
    id: &str,
    label: &str,
    distribution: &str,
    user: &str,
    home: &str,
) -> Environment {
    Environment {
        id: id.into(),
        label: label.into(),
        distribution: distribution.into(),
        user: user.into(),
        home: home.into(),
        claude_executable: String::new(),
        executables: BTreeMap::new(),
        configured: false,
        error: None,
        codex_home: String::new(),
        claude_home: String::new(),
    }
}
// WSL2 首次冷启内核及并发拉起多个停止中的发行版时，单个发行版冷启即可达 4～5 秒；
// 放宽探测上限至 20 秒避免启动高峰误杀新发行版（热态仅约 200ms，不增加正常路径耗时）。
const DETECTION_TIMEOUT: Duration = Duration::from_secs(20);
// 运行中且已成功探测的 WSL 静态元数据（home/user/CLI 路径）在后台非强制刷新时 5 分钟内直接复用，
// 避免每 60 秒对运行中发行版重复拉起 `sh -c`。
const RUNNING_WSL_REPROBE_TTL: Duration = Duration::from_secs(5 * 60);
const WSL_PROBE_BACKOFF_BASE: Duration = Duration::from_secs(30);
const WSL_PROBE_BACKOFF_MAX: Duration = Duration::from_secs(5 * 60);
const WSL_ENV_CACHE_FILE: &str = "wsl-environments-cache.json";
const ENV_CACHE_FRESH_TTL: Duration = Duration::from_secs(60);
// 仅当 `wsl --list` 列表命令本身失败/超时时缩短缓存 TTL 为 5 秒；
// 单个 WSL 发行版探测超时改由按发行版独立指数退避吸收，避免引发全局 5 秒雪崩冷启。
const ENV_CACHE_DEGRADED_TTL: Duration = Duration::from_secs(5);
// 用户拍板（2026-12-28 OPT-046 决策 1A）：
// - WSL 时区探测结果内存缓存 15 分钟，减少后台额度刷新期对 WSL 登录 Shell 的重复探针；
// - Running WSL 在 Elves 内连续空闲满 5 分钟（0 活跃会话/宿主、无新轮次且未跨过最近 resetsAt）暂停后台 60s 额度探测。
pub(crate) const WSL_TIMEZONE_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
pub(crate) const QUOTA_IDLE_PAUSE_THRESHOLD: Duration = Duration::from_secs(5 * 60);
const TIMEZONE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_TIMEZONE_PROBE_BYTES: usize = 16 * 1024;
pub(crate) const WSL_TIMEZONE_PROBE_SCRIPT_SH: &str = r#"printf '__ELVES_TZ__%s\n' "${TZ-}"; printf '__ELVES_DATE__%s\n' "$(date '+%Y-%m-%d %H:%M:%S %Z %z' 2>/dev/null || true)"; printf '__ELVES_LOCALTIME__%s\n' "$(readlink -f /etc/localtime 2>/dev/null || true)""#;

static WSL_TIMEZONE_PROBE_PY: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new(
        "wsl_timezone_probe.py",
        r#"import os, sys, time
tz = os.environ.get("TZ", "")
dt = time.strftime("%Y-%m-%d %H:%M:%S %Z %z")
try:
    lt = os.path.realpath("/etc/localtime") if os.path.exists("/etc/localtime") else ""
except Exception:
    lt = ""
sys.stdout.write(f"__ELVES_TZ__{tz}\n__ELVES_DATE__{dt}\n__ELVES_LOCALTIME__{lt}")
"#,
    );

#[derive(Clone)]
struct CachedWslTimeZone {
    checked_at: Instant,
    time_zone: Option<String>,
}

static WSL_TIMEZONE_CACHE: OnceLock<
    std::sync::RwLock<HashMap<(String, String), CachedWslTimeZone>>,
> = OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Environment {
    pub id: String,
    pub label: String,
    pub distribution: String,
    pub user: String,
    pub home: String,
    pub claude_executable: String,
    #[serde(default)]
    pub executables: BTreeMap<String, String>,
    pub configured: bool,
    pub error: Option<String>,
    pub(super) codex_home: String,
    pub(super) claude_home: String,
}

impl Environment {
    /// Antigravity 用户级本地配置目录固定位于所属环境的 `~/.gemini`。
    pub(super) fn antigravity_home(&self) -> String {
        if self.home.is_empty() {
            String::new()
        } else {
            format!("{}/.gemini", self.home.trim_end_matches(['/', '\\']))
        }
    }
}

struct EnvSnapshot {
    seq: u64,
    detected_at: Instant,
    degraded: bool,
    values: Vec<Environment>,
}

struct InflightEnvRefresh {
    seq: u64,
    started_at: Instant,
    force: bool,
    rx: tokio::sync::watch::Receiver<Option<Arc<EnvSnapshot>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedWslEnvironment {
    #[serde(flatten)]
    env: Environment,
    /// 记录该条目探测时的用户模式（`"default"` 默认用户 / `"explicit"` 按 `remote-claude-wsl.json` 显式 `--user`）；
    /// 兼容旧缓存文件缺失该字段时按 `env.configured` 兜底判断。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    probed_user_mode: Option<String>,
}

#[derive(Clone)]
struct WslProbeRecord {
    /// 探测时使用的显式 `--user`（默认用户为 `None`），防止切换 `remote-claude-wsl.json` 后复用旧用户缓存。
    target_user: Option<String>,
    /// 最近一次有效（`error.is_none()` 且 `home` 非空）的环境快照，用于发行版停止或临时退避时兜底复用。
    last_valid: Option<PersistedWslEnvironment>,
    /// 最近一次探测结果（可能包含错误）。
    latest: Environment,
    /// 最近一次实际执行 `probe_wsl` 的时刻（从磁盘持久化缓存恢复时尚未实测则为 `None`）。
    probed_at: Option<Instant>,
    failures: u32,
    next_retry_at: Option<Instant>,
}

#[derive(Debug)]
enum WslProbeDecision {
    ProbeNow,
    Reuse(PersistedWslEnvironment),
}

struct EnvRefreshGuard {
    directory: PathBuf,
    seq: u64,
}

impl Drop for EnvRefreshGuard {
    fn drop(&mut self) {
        if let Some(inflight) = ENV_REFRESH_INFLIGHT.get()
            && let Ok(mut guard) = inflight.lock()
            && guard
                .get(&self.directory)
                .is_some_and(|entry| entry.seq == self.seq)
        {
            guard.remove(&self.directory);
        }
    }
}

static ENV_REFRESH_SEQ: AtomicU64 = AtomicU64::new(1);
static ENVIRONMENTS: OnceLock<std::sync::RwLock<HashMap<PathBuf, Arc<EnvSnapshot>>>> =
    OnceLock::new();
static ENV_REFRESH_INFLIGHT: OnceLock<std::sync::Mutex<HashMap<PathBuf, InflightEnvRefresh>>> =
    OnceLock::new();
static ENV_PROBE_LOCKS: OnceLock<std::sync::Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> =
    OnceLock::new();
static WSL_PROBE_RECORDS: OnceLock<
    std::sync::Mutex<HashMap<PathBuf, HashMap<String, WslProbeRecord>>>,
> = OnceLock::new();
static INSTRUCTION_WRITE: OnceLock<Mutex<()>> = OnceLock::new();
#[cfg(test)]
static TEST_ENVIRONMENTS: OnceLock<Mutex<BTreeMap<PathBuf, Vec<Environment>>>> = OnceLock::new();

#[cfg(test)]
pub(super) async fn fixture_environments(directory: &Path, values: Vec<Environment>) {
    TEST_ENVIRONMENTS
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .await
        .insert(directory.to_path_buf(), values);
}

fn response(value: Value) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response()
}

// 用户要求所有 WSL 实例按同一规则接入；这里只校验名称格式，不按具体发行版名称限制产品能力。
pub(super) fn valid_distribution_name(name: &str) -> bool {
    !name.is_empty()
        && !matches!(name, "." | "..")
        && name.len() <= 200
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn native_environment() -> Environment {
    let home = directories::BaseDirs::new()
        .map(|dirs| dirs.home_dir().to_path_buf())
        .unwrap_or_default();
    let executables: BTreeMap<_, _> = super::instances::TYPES
        .iter()
        // 按注册表筛选本机可检测的会话类型（Codex / Claude / Antigravity），WSL 独立检测。
        .filter(|kind| kind.detect_local)
        .filter_map(|kind| {
            let executable = std::env::var_os("PATH")
                .into_iter()
                .flat_map(|value| std::env::split_paths(&value).collect::<Vec<_>>())
                .flat_map(|path| {
                    if cfg!(windows) {
                        vec![
                            path.join(format!("{}.exe", kind.command)),
                            path.join(format!("{}.cmd", kind.command)),
                            path.join(format!("{}.bat", kind.command)),
                        ]
                    } else {
                        vec![path.join(kind.command)]
                    }
                })
                .chain(if cfg!(windows) {
                    vec![home.join(format!(".local/bin/{}.exe", kind.command))]
                } else if cfg!(target_os = "macos") {
                    // macOS 复用 macos_env 单一候选表，覆盖 Homebrew、Node 版本管理器与 Antigravity.app 内置 bin。
                    elves_core::macos_env::macos_executable_candidates(kind.command, Some(&home))
                } else {
                    vec![home.join(format!(".local/bin/{}", kind.command))]
                })
                .chain(if kind.id == "antigravity" && cfg!(windows) {
                    // 官方 Antigravity Windows CLI 默认安装至 %LOCALAPPDATA%\agy\bin\agy.exe。
                    directories::BaseDirs::new()
                        .map(|dirs| vec![dirs.data_local_dir().join("agy/bin/agy.exe")])
                        .unwrap_or_default()
                } else {
                    vec![]
                })
                .chain(if kind.id == "codex" {
                    let mut paths = crate::cli_wrapper::default_user_runtime_candidates();
                    if let Some(server) = crate::codex_server::running_for_settings() {
                        paths.push(server.cli_path);
                    }
                    paths
                } else {
                    vec![]
                })
                .find(|path| {
                    path.is_file()
                        && (kind.id != "codex" || !crate::cli_wrapper::is_desktop_codex_path(path))
                });
            executable.map(|path| (kind.id.to_owned(), path.to_string_lossy().into_owned()))
        })
        .collect();
    Environment {
        id: "local".into(),
        label: "本机".into(),
        distribution: String::new(),
        user: String::new(),
        home: home.to_string_lossy().into_owned(),
        claude_executable: executables.get("claude").cloned().unwrap_or_default(),
        executables,
        configured: false,
        error: None,
        codex_home: crate::codex_home::default_codex_home_dir()
            .to_string_lossy()
            .into_owned(),
        claude_home: crate::claude::Claude::local_claude_home()
            .unwrap_or_else(|_| home.join(".claude"))
            .to_string_lossy()
            .into_owned(),
    }
}

fn is_wsl_command(command: &Command) -> bool {
    Path::new(command.as_std().get_program())
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            name.eq_ignore_ascii_case("wsl.exe") || name.eq_ignore_ascii_case("wsl")
        })
}

fn extract_wsl_target_from_command(command: &Command) -> Option<crate::wsl_gateway::WslTarget> {
    let args: Vec<String> = command
        .as_std()
        .get_args()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    let mut distro: Option<String> = None;
    let mut user: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if let Some(val) = arg
            .strip_prefix("--distribution=")
            .or_else(|| arg.strip_prefix("-d="))
        {
            distro = Some(val.to_owned());
        } else if let Some(val) = arg
            .strip_prefix("--user=")
            .or_else(|| arg.strip_prefix("-u="))
        {
            user = Some(val.to_owned());
        } else {
            match arg {
                "--distribution" | "-d" => {
                    if let Some(val) = args.get(i + 1) {
                        distro = Some(val.clone());
                        i += 2;
                        continue;
                    }
                }
                "--user" | "-u" => {
                    if let Some(val) = args.get(i + 1) {
                        user = Some(val.clone());
                        i += 2;
                        continue;
                    }
                }
                "--exec" | "-e" => break,
                _ => {}
            }
        }
        i += 1;
    }
    distro.map(|d| crate::wsl_gateway::WslTarget::new(&d, user.as_deref()))
}

async fn run_supervised_wsl_command_output(
    mut command: Command,
    timeout: Duration,
    capture_stderr: bool,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> std::io::Result<Option<std::process::Output>> {
    let target = extract_wsl_target_from_command(&command);
    if let Some(wsl_target) = target.as_ref() {
        crate::wsl_gateway::check_wsl_wake(&wsl_target.distro_lower, wake_policy)
            .await
            .map_err(|stopped| std::io::Error::other(stopped.to_string()))?;
    }
    let token = crate::wsl_gateway::next_wsl_token();
    crate::wsl_gateway::inject_wsl_token_env(&mut command, &token);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(if capture_stderr {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .kill_on_drop(false);
    crate::process::apply_hidden_tokio_flags(&mut command);
    let child = command.spawn()?;
    let supervised = crate::wsl_gateway::SupervisedWslChild::from_spawned(child, target, token);
    // 短查询不发送 stdin 数据：复用网关统一 wait_supervised_output 收集输出并在超时时走 4 阶段优雅回收。
    crate::wsl_gateway::supervision::wait_supervised_output(supervised, timeout).await
}

fn log_environment_probe_failure(
    diagnostic_target: Option<&str>,
    reason: &str,
    started: Instant,
    timeout: Option<Duration>,
    error: Option<&std::io::Error>,
) {
    let Some(target) = diagnostic_target else {
        return;
    };
    let mut detail = json!({
        "target": target,
        "reason": reason,
        "elapsedMs": started.elapsed().as_millis() as u64,
    });
    if let Some(map) = detail.as_object_mut() {
        if let Some(limit) = timeout {
            map.insert("timeoutMs".into(), json!(limit.as_millis() as u64));
        }
        if let Some(err) = error {
            map.insert("error".into(), json!(err.to_string()));
        }
    }
    let _ =
        crate::diagnostic_log::append_diagnostic_log("harness.environment_probe_failed", detail);
}

async fn output_with_options(
    mut command: Command,
    timeout: Duration,
    diagnostic_target: Option<&str>,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Result<Vec<u8>, ApiError> {
    let started = Instant::now();
    let output = if is_wsl_command(&command) {
        match run_supervised_wsl_command_output(
            command,
            timeout,
            diagnostic_target.is_some(),
            wake_policy,
        )
        .await
        {
            Ok(Some(output)) => output,
            Ok(None) => {
                log_environment_probe_failure(
                    diagnostic_target,
                    "timeout",
                    started,
                    Some(timeout),
                    None,
                );
                return Err(ApiError::new(504, "环境检测超时"));
            }
            Err(error) => {
                log_environment_probe_failure(
                    diagnostic_target,
                    "spawn_failed",
                    started,
                    None,
                    Some(&error),
                );
                return Err(ApiError::new(503, "无法读取运行环境"));
            }
        }
    } else {
        command.stdin(Stdio::null()).kill_on_drop(true);
        if diagnostic_target.is_none() {
            command.stderr(Stdio::null());
        }
        crate::process::apply_hidden_tokio_flags(&mut command);
        match tokio::time::timeout(timeout, command.output()).await {
            Ok(Ok(output)) => output,
            Ok(Err(error)) => {
                log_environment_probe_failure(
                    diagnostic_target,
                    "spawn_failed",
                    started,
                    None,
                    Some(&error),
                );
                return Err(ApiError::new(503, "无法读取运行环境"));
            }
            Err(_) => {
                log_environment_probe_failure(
                    diagnostic_target,
                    "timeout",
                    started,
                    Some(timeout),
                    None,
                );
                return Err(ApiError::new(504, "环境检测超时"));
            }
        }
    };
    if !output.status.success() || output.stdout.len() > 64 * 1024 {
        let stdout_too_large = output.stdout.len() > 64 * 1024;
        let stderr_decoded = crate::antigravity::wsl_lifecycle::decode_wsl_output(&output.stderr);
        let stdout_decoded = if stdout_too_large {
            String::new()
        } else {
            crate::antigravity::wsl_lifecycle::decode_wsl_output(&output.stdout)
        };
        let wsl_err = if stdout_too_large {
            None
        } else {
            crate::antigravity::wsl_lifecycle::extract_wsl_system_error(
                &output.stdout,
                &output.stderr,
            )
        };
        if let Some(target) = diagnostic_target {
            let stderr_preview: String = stderr_decoded.chars().take(240).collect();
            let stdout_preview: String = stdout_decoded.chars().take(240).collect();
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "harness.environment_probe_failed",
                json!({
                    "target": target,
                    "reason": if stdout_too_large { "stdout_too_large" } else { "non_zero_exit" },
                    "statusCode": output.status.code(),
                    "elapsedMs": started.elapsed().as_millis() as u64,
                    "stderr": stderr_preview,
                    "stdout": if stderr_preview.is_empty() { stdout_preview } else { String::new() },
                    "wslError": wsl_err,
                }),
            );
        }
        if let Some(detail) = wsl_err {
            return Err(ApiError::new(503, format!("环境检测未成功：{detail}")));
        }
        if !stdout_too_large
            && diagnostic_target.is_some_and(|t| t.starts_with("wsl:"))
            && (crate::antigravity::wsl_lifecycle::is_wsl_service_resource_error(
                &stdout_decoded,
                output.status.code(),
            ) || crate::antigravity::wsl_lifecycle::is_wsl_service_resource_error(
                &stderr_decoded,
                output.status.code(),
            ))
        {
            let detail = if !stderr_decoded.is_empty() {
                stderr_decoded.chars().take(240).collect::<String>()
            } else if !stdout_decoded.is_empty() {
                stdout_decoded.chars().take(240).collect::<String>()
            } else {
                format!("wsl.exe 异常退出（{:?}）", output.status.code())
            };
            return Err(ApiError::new(503, format!("环境检测未成功：{detail}")));
        }
        return Err(ApiError::new(503, "环境检测未成功"));
    }
    Ok(output.stdout)
}

pub(super) async fn output_with_policy(
    command: Command,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Result<Vec<u8>, ApiError> {
    output_with_options(command, DETECTION_TIMEOUT, None, wake_policy).await
}

pub(super) async fn output(command: Command) -> Result<Vec<u8>, ApiError> {
    output_with_policy(
        command,
        crate::wsl_gateway::WakePolicy::AllowWake(
            crate::wsl_gateway::WakeReason::UserManualRefresh,
        ),
    )
    .await
}

/// 判断指定发行版名称是否出现在给定的运行中 WSL 列表内（大小写不敏感）。
pub(super) fn distribution_in_running_list(distribution: &str, running: &[String]) -> bool {
    !distribution.is_empty()
        && running
            .iter()
            .any(|name| name.eq_ignore_ascii_case(distribution))
}

/// 直接刷新一次运行中 WSL 发行版列表并回写网关共享缓存；不启动任何已停止发行版。
async fn running_wsl_distributions_fresh() -> Vec<String> {
    crate::wsl_gateway::running_wsl_distributions_fresh().await
}

/// 用户要求（2026-12-09）：共享运行中 WSL 发行版列表缓存（含 singleflight 去重），
/// 让同一次侧栏刷新中的 Antigravity / Claude 发现、外部占用与环境探测共用一份状态快照，
/// 既不反复拉起 `wsl.exe --list --running --quiet`，也绝不唤醒已停止的 WSL 发行版。
/// OPT-046 收编至 `wsl_gateway` 统一 1.5s 缓存 + singleflight 唯一真源。
pub(super) async fn running_wsl_distributions() -> Vec<String> {
    crate::wsl_gateway::running_wsl_distributions().await
}

/// 构造无窗口、去垫片且受管（`kill_on_drop(false)`）的 WSL 时区回退探测命令（Claude 与 Antigravity 共用唯一实现）。
pub(crate) fn build_wsl_time_zone_command(distribution: &str, user: &str) -> Command {
    let mut command = crate::wsl_gateway::hidden_tokio_wsl_supervised_command();
    command
        .args([
            "--distribution",
            distribution,
            "--user",
            user,
            "--cd",
            "~",
            "--exec",
            "/bin/bash",
            "-lc",
            "exec \"$@\"",
            "--",
            "sh",
            "-c",
            WSL_TIMEZONE_PROBE_SCRIPT_SH,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

/// 用户拍板（2026-12-28 OPT-046 决策 1A）：WSL 时区内存缓存 15 分钟（Claude 与 Antigravity 共用）。
/// - 缓存命中直接返回，避免每次 60s 额度刷新额外拉起登录 Shell 探针；
/// - 缓存未命中时前置 `RequireRunning` 零唤醒：优先走常驻 `wsl_worker` 守护池，缺失 python3 时平滑回退受管 sh/date 探测。
pub(crate) async fn wsl_time_zone_cached(distribution: &str, user: &str) -> Option<String> {
    if distribution.trim().is_empty() || !cfg!(windows) {
        return None;
    }
    let cache_key = (
        distribution.trim().to_ascii_lowercase(),
        user.trim().to_owned(),
    );
    let cache = WSL_TIMEZONE_CACHE.get_or_init(|| std::sync::RwLock::new(HashMap::new()));
    if let Some(entry) = cache
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&cache_key)
        .filter(|entry| entry.checked_at.elapsed() < WSL_TIMEZONE_CACHE_TTL)
    {
        return entry.time_zone.clone();
    }
    if crate::wsl_sidecar::WslSidecarManager::global().is_shutting_down() {
        return None;
    }
    if crate::wsl_gateway::check_wsl_wake(
        distribution,
        crate::wsl_gateway::WakePolicy::RequireRunning,
    )
    .await
    .is_err()
    {
        return None;
    }
    if crate::wsl_gateway::check_wsl_backoff(distribution).is_some() {
        return None;
    }
    let output = match crate::wsl_worker::run_background_readonly_script(
        &crate::wsl_worker::PooledScriptRequest {
            distribution,
            user,
            cd: Some("~"),
            login_shell: true,
            script: &WSL_TIMEZONE_PROBE_PY,
            script_args: &[],
            stdin_bytes: &[],
            timeout: TIMEZONE_PROBE_TIMEOUT,
            max_stdout_bytes: MAX_TIMEZONE_PROBE_BYTES,
            max_stderr_bytes: 4 * 1024,
            logger: None,
        },
    )
    .await
    {
        Ok(out) if out.status.success() => std::process::Output {
            status: out.status,
            stdout: out.stdout,
            stderr: out.stderr,
        },
        // OPT-046（R2-MUST-2 / Helium F2）：仅非关停且 python3 非零退出（如极简 WSL 缺 python3）时回退一次受管
        // `wsl.exe date`；所有 Err（含 WslStopped/ColdPassiveSkipped/ShuttingDown/Timeout/AfterDispatchDisconnected
        // /SlotColdForInFlight 等）及关停态一律直接返回 None，绝不补拉裸 wsl.exe。
        Ok(_) if !crate::wsl_sidecar::WslSidecarManager::global().is_shutting_down() => {
            if crate::wsl_gateway::check_wsl_wake(
                distribution,
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .await
            .is_err()
                || crate::wsl_gateway::check_wsl_backoff(distribution).is_some()
            {
                return None;
            }
            let command = build_wsl_time_zone_command(distribution, user);
            run_supervised_wsl_command_output(
                command,
                TIMEZONE_PROBE_TIMEOUT,
                true,
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .await
            .ok()??
        }
        Ok(_) | Err(_) => return None,
    };
    let stdout_text = crate::wsl_gateway::decode_wsl_output(&output.stdout);
    let stderr_text = crate::wsl_gateway::decode_wsl_output(&output.stderr);
    let wsl_err = crate::wsl_gateway::extract_wsl_system_error(&output.stdout, &output.stderr);
    if wsl_err.is_some()
        || (!output.status.success()
            && (crate::wsl_gateway::is_wsl_service_resource_error(
                &stdout_text,
                output.status.code(),
            ) || crate::wsl_gateway::is_wsl_service_resource_error(
                &stderr_text,
                output.status.code(),
            )))
    {
        let detail = wsl_err.unwrap_or_else(|| format!("wsl.exe 异常退出（{}）", output.status));
        crate::wsl_gateway::record_wsl_system_failure(distribution, detail);
        return None;
    }
    crate::wsl_gateway::record_wsl_success(distribution);
    if !output.status.success() || output.stdout.len() > MAX_TIMEZONE_PROBE_BYTES {
        return None;
    }
    let resolved = crate::account_profile::time_zone_from_probe(&stdout_text);
    let mut guard = cache.write().unwrap_or_else(|e| e.into_inner());
    if guard.len() >= 64 && !guard.contains_key(&cache_key) {
        guard.retain(|_, v| v.checked_at.elapsed() < WSL_TIMEZONE_CACHE_TTL);
        if guard.len() >= 64 {
            guard.clear();
        }
    }
    guard.insert(
        cache_key,
        CachedWslTimeZone {
            checked_at: Instant::now(),
            time_zone: resolved.clone(),
        },
    );
    resolved
}

/// 用户拍板（2026-12-28 OPT-046 决策 1A）：判定 `Running` WSL 发行版是否满足后台 60s 额度自动轮询静默保眠条件：
/// 仅当以下条件同时满足时暂停发起原生 CLI 额度探测并返回现有缓存快照，确保 Sidecar 归零、WSL2 可自然休眠：
/// 1) 已有可展示的额度对象快照；
/// 2) 发行版距上次前台活跃已连续空闲满 5 分钟（`wsl_gateway::idle_duration >= QUOTA_IDLE_PAUSE_THRESHOLD`）；
/// 3) 当前该发行版无活跃会话与无活跃宿主（`!has_active_session_or_host`）；
/// 4) 自上次额度快照采集（`observedAtMs`）以来该发行版无新完成轮次（`latest_turn_updated_at_ms <= observed_at_ms`）；
/// 5) 额度快照未跨过最近 `resetsAt`（`!usage_has_expired_window(usage, now_ms)`）。
pub(crate) fn should_pause_running_wsl_quota_poll(
    distribution: &str,
    has_active_session_or_host: bool,
    latest_turn_updated_at_ms: u64,
    usage: &Value,
    now_ms: u64,
) -> bool {
    if distribution.trim().is_empty() || !usage.is_object() || has_active_session_or_host {
        return false;
    }
    if crate::wsl_gateway::idle_duration(distribution) < QUOTA_IDLE_PAUSE_THRESHOLD {
        return false;
    }
    let observed_at_ms = usage["observedAtMs"].as_u64().unwrap_or(0);
    if observed_at_ms > 0 && latest_turn_updated_at_ms > observed_at_ms {
        return false;
    }
    !crate::quota_snapshot::usage_has_expired_window(usage, now_ms)
}

#[cfg(test)]
pub(crate) fn seed_wsl_time_zone_cache_for_test(
    distribution: &str,
    user: &str,
    time_zone: Option<String>,
    age: Duration,
) {
    let key = (
        distribution.trim().to_ascii_lowercase(),
        user.trim().to_owned(),
    );
    let checked_at = Instant::now().checked_sub(age).unwrap_or_else(Instant::now);
    WSL_TIMEZONE_CACHE
        .get_or_init(|| std::sync::RwLock::new(HashMap::new()))
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            key,
            CachedWslTimeZone {
                checked_at,
                time_zone,
            },
        );
}

#[cfg(test)]
pub(crate) fn clear_wsl_time_zone_cache_for_test(distribution: &str, user: &str) {
    let key = (
        distribution.trim().to_ascii_lowercase(),
        user.trim().to_owned(),
    );
    if let Some(cache) = WSL_TIMEZONE_CACHE.get() {
        cache
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
    }
}

fn wsl_names(bytes: &[u8]) -> Vec<String> {
    let text = crate::antigravity::wsl_lifecycle::decode_wsl_output(bytes);
    text.lines()
        .map(|line| line.trim().trim_start_matches('\u{feff}').to_owned())
        .filter(|name| valid_distribution_name(name) && !name.starts_with("docker-desktop"))
        .collect()
}

fn inherited_windows_executable(path: &str) -> bool {
    let Some(relative) = path.strip_prefix("/mnt/").filter(|relative| {
        cfg!(windows)
            && relative
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphabetic)
            && relative.as_bytes().get(1) == Some(&b'/')
    }) else {
        return false;
    };
    let native = PathBuf::from(format!("{}:/{}", &relative[..1], &relative[2..]));
    // WSL 会继承 Windows PATH；Windows PE 或 npm 的 cmd/exe 同名垫片仍属于本机实例，不能重复登记。
    // 只读文件头和同目录标记；共享磁盘中的真实 Linux ELF 仍按 WSL 程序识别。
    let mut magic = [0; 4];
    if std::fs::File::open(&native)
        .and_then(|mut file| file.read_exact(&mut magic))
        .is_ok()
    {
        if magic == *b"\x7fELF" {
            return false;
        }
        if magic[..2] == *b"MZ" {
            return true;
        }
    }
    ["cmd", "bat", "exe"].iter().any(|extension| {
        let mut sibling = native.as_os_str().to_owned();
        sibling.push(format!(".{extension}"));
        Path::new(&sibling).is_file()
    })
}

async fn probe_wsl(
    distribution: String,
    configured: &Value,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Environment {
    let selected = configured["distribution"]
        .as_str()
        .is_some_and(|name| name.eq_ignore_ascii_case(&distribution));
    let mut environment = Environment {
        id: format!("wsl:{distribution}"),
        label: format!("WSL · {distribution}"),
        distribution,
        user: String::new(),
        home: String::new(),
        claude_executable: String::new(),
        executables: BTreeMap::new(),
        configured: selected,
        error: None,
        codex_home: String::new(),
        claude_home: String::new(),
    };
    let mut command = crate::wsl_gateway::hidden_tokio_wsl_supervised_command();
    command.args(["--distribution", &environment.distribution]);
    if selected && let Some(user) = configured["user"].as_str().filter(|user| !user.is_empty()) {
        command.args(["--user", user]);
    }
    // 用户要求按检测到的类型实例控制；命令仅来自静态注册表，探测不执行模型或恢复会话。
    let mut script = String::from(
        "PATH=\"$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:$PATH\"; printf '%s\\n' \"$HOME\" \"$(id -un)\" \"${CODEX_HOME:-$HOME/.codex}\" \"${CLAUDE_CONFIG_DIR:-$HOME/.claude}\"",
    );
    for kind in super::instances::TYPES {
        script.push_str(&format!(" \"$(command -v {} 2>/dev/null)\"", kind.command));
    }
    script.push_str(" 'end'");
    command.args(["--exec", "sh", "-c", &script]);
    let target_label = format!("wsl:{}", environment.distribution);
    match output_with_options(command, DETECTION_TIMEOUT, Some(&target_label), wake_policy).await {
        Ok(bytes) => {
            let text = crate::antigravity::wsl_lifecycle::decode_wsl_output(&bytes);
            let fields: Vec<_> = text.lines().collect();
            if fields.len() >= 5 + super::instances::TYPES.len() && fields[0].starts_with('/') {
                crate::antigravity::wsl_lifecycle::record_wsl_success(&environment.distribution);
                environment.home = fields[0].into();
                environment.user = fields[1].into();
                environment.codex_home = fields[2].into();
                environment.claude_home = fields[3].into();
                for (index, kind) in super::instances::TYPES.iter().enumerate() {
                    let path = fields[4 + index];
                    environment.executables.insert(
                        kind.id.into(),
                        if inherited_windows_executable(path) {
                            String::new()
                        } else {
                            path.into()
                        },
                    );
                }
                environment.claude_executable = environment
                    .executables
                    .get("claude")
                    .cloned()
                    .unwrap_or_default();
            } else if let Some(wsl_err) =
                crate::antigravity::wsl_lifecycle::extract_wsl_system_error(&bytes, &[])
            {
                crate::antigravity::wsl_lifecycle::record_wsl_system_failure(
                    &environment.distribution,
                    &wsl_err,
                );
                environment.error = Some(wsl_err);
            } else {
                environment.error = Some("无法识别该环境的用户目录".into());
            }
        }
        Err(error) => {
            if crate::antigravity::wsl_lifecycle::is_wsl_service_resource_error(
                &error.message,
                None,
            ) {
                crate::antigravity::wsl_lifecycle::record_wsl_system_failure(
                    &environment.distribution,
                    &error.message,
                );
            }
            environment.error = Some(error.message);
        }
    }
    environment
}

/// 判断已探测的 WSL 环境条目是否匹配目标发行版与用户：
/// - 要求环境本身无探测错误（`error.is_none()`）且发行版名大小写不敏感匹配；
/// - `allow_empty_user = false` 时要求 `env.user == user` 精确匹配；
/// - `allow_empty_user = true` 时空 `user` 通配该发行版下首个无错环境。
pub(crate) fn environment_matches_wsl(
    env: &Environment,
    distribution: &str,
    user: &str,
    allow_empty_user: bool,
) -> bool {
    env.error.is_none()
        && env.distribution.eq_ignore_ascii_case(distribution)
        && ((allow_empty_user && user.is_empty()) || env.user == user)
}

// 额度读取只复用已经确认的 WSL Home，不为读账号配置触发全机发行版或 CLI 探测。
pub(super) async fn cached_user_home(
    directory: &Path,
    distribution: &str,
    user: &str,
) -> Option<String> {
    let snap = ENVIRONMENTS
        .get()?
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(directory)?
        .clone();
    snap.values
        .iter()
        .find(|e| environment_matches_wsl(e, distribution, user, false))
        .map(|e| e.home.clone())
        .filter(|s| s.starts_with('/'))
}

fn is_valid_wsl_env_cache_entry(env: &Environment) -> bool {
    !env.distribution.is_empty()
        && valid_distribution_name(&env.distribution)
        && env.error.is_none()
        && env.home.starts_with('/')
        && !env.user.is_empty()
}

fn env_probe_lock(directory: &Path) -> Arc<Mutex<()>> {
    let locks = ENV_PROBE_LOCKS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut guard = locks.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(directory.to_path_buf())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn configured_target_user<'a>(distribution: &str, configured: &'a Value) -> Option<&'a str> {
    let selected = configured["distribution"]
        .as_str()
        .is_some_and(|name| name.eq_ignore_ascii_case(distribution));
    if !selected {
        return None;
    }
    configured["user"].as_str().filter(|user| !user.is_empty())
}

fn probed_user_mode_for_target(target_user: Option<&str>) -> String {
    if target_user.is_some() {
        "explicit".into()
    } else {
        "default".into()
    }
}

fn persisted_entry_matches_configured(
    entry: &PersistedWslEnvironment,
    distribution: &str,
    configured: &Value,
) -> bool {
    match configured_target_user(distribution, configured) {
        Some(expected_user) => entry.env.user == expected_user,
        None => match entry.probed_user_mode.as_deref() {
            Some("default") => true,
            Some("explicit") => false,
            _ => !entry.env.configured,
        },
    }
}

fn load_persisted_wsl_environments(directory: &Path) -> HashMap<String, PersistedWslEnvironment> {
    let path = directory.join(WSL_ENV_CACHE_FILE);
    let Ok(bytes) = std::fs::read(&path) else {
        return HashMap::new();
    };
    let Ok(items) = serde_json::from_slice::<Vec<PersistedWslEnvironment>>(&bytes) else {
        return HashMap::new();
    };
    items
        .into_iter()
        .filter(|entry| is_valid_wsl_env_cache_entry(&entry.env))
        .map(|entry| (entry.env.distribution.to_ascii_lowercase(), entry))
        .collect()
}

fn save_persisted_wsl_environments(directory: &Path, values: &[PersistedWslEnvironment]) {
    let mut valid: Vec<&PersistedWslEnvironment> = values
        .iter()
        .filter(|entry| is_valid_wsl_env_cache_entry(&entry.env))
        .collect();
    valid.sort_by(|a, b| {
        a.env
            .distribution
            .to_ascii_lowercase()
            .cmp(&b.env.distribution.to_ascii_lowercase())
    });
    let Ok(serialized) = serde_json::to_vec(&valid) else {
        return;
    };
    let path = directory.join(WSL_ENV_CACHE_FILE);
    if std::fs::read(&path).is_ok_and(|existing| existing == serialized) {
        return;
    }
    let _ = crate::settings::atomic_write(&path, &serialized);
}

/// 按连续失败次数计算 WSL 探测/生命周期指数退避时长（饱和左移上限 2^4=16 倍，并封顶于 `max`）。
pub(crate) fn wsl_exponential_backoff(failures: u32, base: Duration, max: Duration) -> Duration {
    let shift = failures.saturating_sub(1).min(4);
    let secs = base.as_secs().saturating_mul(1u64 << shift);
    Duration::from_secs(secs).min(max)
}

fn normalize_reused_wsl_environment(
    mut env: Environment,
    distribution: &str,
    configured: &Value,
) -> Environment {
    let selected = configured["distribution"]
        .as_str()
        .is_some_and(|name| name.eq_ignore_ascii_case(distribution));
    env.id = format!("wsl:{distribution}");
    env.label = format!("WSL · {distribution}");
    env.distribution = distribution.to_owned();
    env.configured = selected;
    env
}

fn normalize_reused_wsl_entry(
    mut entry: PersistedWslEnvironment,
    distribution: &str,
    configured: &Value,
) -> PersistedWslEnvironment {
    if entry.probed_user_mode.is_none() {
        entry.probed_user_mode = Some(if entry.env.configured {
            "explicit".into()
        } else {
            "default".into()
        });
    }
    entry.env = normalize_reused_wsl_environment(entry.env, distribution, configured);
    entry
}

fn reused_wsl_entry_from_record(
    record: &WslProbeRecord,
    distribution: &str,
    configured: &Value,
    expected_user: Option<&str>,
) -> PersistedWslEnvironment {
    PersistedWslEnvironment {
        env: normalize_reused_wsl_environment(record.latest.clone(), distribution, configured),
        probed_user_mode: Some(probed_user_mode_for_target(expected_user)),
    }
}

/// 决定单个已安装 WSL 发行版在本轮环境扫描中应立即探测还是复用缓存：
/// - 用户要求（2026-12-09）：设置页不区分“未运行”等 WSL 状态，同时后台禁止周期性频繁唤醒已停止 WSL。
///   - 处于 `Stopped` 状态且已命中与当前 `configured` 目标用户一致的内存/磁盘持久缓存（含未安装 CLI 的负缓存）的发行版，
///     无论 `force=false` 还是 `force=true` 均直接复用缓存、绝不唤醒；
///   - 处于 `Stopped` 状态但尚未建档（无有效缓存、或 `remote-claude-wsl.json` 切换了目标用户且本进程尚未按新用户探测过，
///     涵盖升级首启、新导入及改名后的新发行版）允许执行 1 次只读建档探测，成功后写入 `wsl-environments-cache.json` 长期复用；
///   - 若该一次性冷启探测失败/超时，后台刷新（`force=false`）不再反复唤醒它，
///     仅当发行版后续自行变为 `Running`，或 `force=true` 且已过单发行版退避冷却期时才重试；
/// - 处于 `Running` 状态的发行版在 `force=true` 时立即重探，常规刷新遵循 5 分钟热复用与按发行版独立指数退避。
fn decide_wsl_probe(
    distribution: &str,
    running: &[String],
    record: Option<&WslProbeRecord>,
    persisted: Option<&PersistedWslEnvironment>,
    configured: &Value,
    force: bool,
    now: Instant,
) -> WslProbeDecision {
    let expected_user = configured_target_user(distribution, configured);
    let matching_record = record.filter(|rec| rec.target_user.as_deref() == expected_user);
    let best_valid = matching_record
        .and_then(|r| r.last_valid.as_ref())
        .or_else(|| {
            persisted
                .filter(|entry| persisted_entry_matches_configured(entry, distribution, configured))
        })
        .filter(|entry| is_valid_wsl_env_cache_entry(&entry.env));
    if !distribution_in_running_list(distribution, running) {
        if let Some(entry) = best_valid {
            return WslProbeDecision::Reuse(normalize_reused_wsl_entry(
                entry.clone(),
                distribution,
                configured,
            ));
        }
        return match matching_record {
            None => WslProbeDecision::ProbeNow,
            Some(rec) => {
                if force && rec.next_retry_at.is_none_or(|until| now >= until) {
                    WslProbeDecision::ProbeNow
                } else {
                    WslProbeDecision::Reuse(reused_wsl_entry_from_record(
                        rec,
                        distribution,
                        configured,
                        expected_user,
                    ))
                }
            }
        };
    }
    if force {
        return WslProbeDecision::ProbeNow;
    }
    // OPT-046（决策 1A 保眠协同）：Running WSL 连续前台空闲满 5 分钟且已有有效缓存时，
    // 后台常规刷新直接复用缓存，不按 5 分钟周期反复重探打断 WSL2 自然休眠。
    if let Some(entry) = best_valid
        && crate::wsl_gateway::idle_duration(distribution) >= QUOTA_IDLE_PAUSE_THRESHOLD
    {
        return WslProbeDecision::Reuse(normalize_reused_wsl_entry(
            entry.clone(),
            distribution,
            configured,
        ));
    }
    if let Some(rec) = matching_record {
        if rec.next_retry_at.is_some_and(|until| now < until) {
            let entry = best_valid
                .map(|valid| normalize_reused_wsl_entry(valid.clone(), distribution, configured))
                .unwrap_or_else(|| {
                    reused_wsl_entry_from_record(rec, distribution, configured, expected_user)
                });
            return WslProbeDecision::Reuse(entry);
        }
        if rec.latest.error.is_none()
            && is_valid_wsl_env_cache_entry(&rec.latest)
            && rec
                .probed_at
                .is_some_and(|at| now.saturating_duration_since(at) < RUNNING_WSL_REPROBE_TTL)
        {
            let entry = best_valid
                .map(|valid| normalize_reused_wsl_entry(valid.clone(), distribution, configured))
                .unwrap_or_else(|| {
                    reused_wsl_entry_from_record(rec, distribution, configured, expected_user)
                });
            return WslProbeDecision::Reuse(entry);
        }
    }
    WslProbeDecision::ProbeNow
}

async fn probe_all_environments(directory: PathBuf, seq: u64, force: bool) -> Arc<EnvSnapshot> {
    // 按目录串行化环境探测与缓存回写，防止后台 SWR 与前台 force=true 并发时对同一未建档
    // Stopped WSL 重复冷启，或先启动的旧 seq 任务后完成时覆写新任务写入的探测记录与持久化缓存。
    let probe_lock = env_probe_lock(&directory);
    let _probe_guard = probe_lock.lock().await;
    if let Some(existing) = ENVIRONMENTS
        .get_or_init(|| std::sync::RwLock::new(HashMap::new()))
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&directory)
        .cloned()
        && existing.seq > seq
    {
        return existing;
    }
    // 将同步 PATH 遍历、配置与持久化 WSL 环境缓存读取下沉到阻塞线程池，避免在 Tokio worker 上执行磁盘 stat。
    let dir_for_local = directory.clone();
    let (local_env, configured, persisted) = tokio::task::spawn_blocking(move || {
        let local = native_environment();
        let configured = std::fs::read(dir_for_local.join("remote-claude-wsl.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
        let persisted = load_persisted_wsl_environments(&dir_for_local);
        (local, configured, persisted)
    })
    .await
    .unwrap_or_else(|_| (native_environment(), None, HashMap::new()));
    // 实例探测与 Claude 执行使用同一默认发行版和用户，不覆盖显式选择。
    let configured = configured.unwrap_or_else(|| json!(super::claude::WslConfig::default()));
    let mut values = vec![local_env];
    let mut degraded = false;
    if cfg!(windows) {
        let mut command = crate::wsl_gateway::hidden_tokio_wsl_supervised_command();
        command.args(["--list", "--quiet"]);
        let (list_result, running_names) = tokio::join!(
            output_with_options(
                command,
                DETECTION_TIMEOUT,
                Some("wsl:list"),
                crate::wsl_gateway::WakePolicy::RequireRunning,
            ),
            running_wsl_distributions_fresh()
        );
        match list_result {
            Ok(bytes) => {
                let installed_names = wsl_names(&bytes);
                let existing_records: HashMap<String, WslProbeRecord> = {
                    let store =
                        WSL_PROBE_RECORDS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
                    store
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .get(&directory)
                        .cloned()
                        .unwrap_or_default()
                };
                let now = Instant::now();
                let mut to_probe: Vec<(usize, String)> = Vec::new();
                let mut wsl_slots: Vec<Option<PersistedWslEnvironment>> =
                    Vec::with_capacity(installed_names.len());
                for (index, name) in installed_names.iter().enumerate() {
                    let key = name.to_ascii_lowercase();
                    match decide_wsl_probe(
                        name,
                        &running_names,
                        existing_records.get(&key),
                        persisted.get(&key),
                        &configured,
                        force,
                        now,
                    ) {
                        WslProbeDecision::ProbeNow => {
                            wsl_slots.push(None);
                            to_probe.push((index, name.clone()));
                        }
                        WslProbeDecision::Reuse(entry) => {
                            wsl_slots.push(Some(entry));
                        }
                    }
                }
                let probed_results = stream::iter(to_probe.into_iter().map(|(index, name)| {
                    let configured = configured.clone();
                    let wake_policy = if force {
                        crate::wsl_gateway::WakePolicy::AllowWake(
                            crate::wsl_gateway::WakeReason::UserManualRefresh,
                        )
                    } else if distribution_in_running_list(&name, &running_names) {
                        crate::wsl_gateway::WakePolicy::RequireRunning
                    } else {
                        // 未建档新发行版一次性冷建档允许唤醒，但不刷新 5 分钟前台活跃时钟。
                        crate::wsl_gateway::WakePolicy::AllowWake(
                            crate::wsl_gateway::WakeReason::ActiveSessionRecovery,
                        )
                    };
                    async move {
                        (
                            index,
                            name.clone(),
                            probe_wsl(name, &configured, wake_policy).await,
                        )
                    }
                }))
                .buffered(3)
                .collect::<Vec<_>>()
                .await;
                let probe_finished_at = Instant::now();
                let installed_keys: std::collections::HashSet<String> = installed_names
                    .iter()
                    .map(|name| name.to_ascii_lowercase())
                    .collect();
                {
                    let store =
                        WSL_PROBE_RECORDS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
                    let mut all_dirs = store.lock().unwrap_or_else(|e| e.into_inner());
                    let dir_records = all_dirs.entry(directory.clone()).or_default();
                    // 清理已卸载或改名的旧 WSL 发行版缓存，避免幽灵残留。
                    dir_records.retain(|key, _| installed_keys.contains(key));
                    for (index, name, probed_env) in probed_results {
                        let key = name.to_ascii_lowercase();
                        let expected_user = configured_target_user(&name, &configured);
                        let target_user = expected_user.map(str::to_owned);
                        let user_mode = probed_user_mode_for_target(expected_user);
                        let matching_prev = dir_records
                            .get(&key)
                            .filter(|rec| rec.target_user.as_deref() == expected_user);
                        let prev_valid = matching_prev
                            .and_then(|rec| rec.last_valid.clone())
                            .or_else(|| {
                                persisted
                                    .get(&key)
                                    .filter(|entry| {
                                        persisted_entry_matches_configured(
                                            entry,
                                            &name,
                                            &configured,
                                        )
                                    })
                                    .cloned()
                            })
                            .filter(|entry| is_valid_wsl_env_cache_entry(&entry.env));
                        let (resolved, next_record) = if probed_env.error.is_none()
                            && is_valid_wsl_env_cache_entry(&probed_env)
                        {
                            let entry = PersistedWslEnvironment {
                                env: probed_env.clone(),
                                probed_user_mode: Some(user_mode),
                            };
                            let rec = WslProbeRecord {
                                target_user,
                                last_valid: Some(entry.clone()),
                                latest: probed_env,
                                probed_at: Some(probe_finished_at),
                                failures: 0,
                                next_retry_at: None,
                            };
                            (entry, rec)
                        } else {
                            // 单个发行版探测失败/超时时按发行版独立指数退避（不触发全局 5s 降级），
                            // 仅当存在与当前目标用户匹配的历史有效元数据时平滑回退，避免串用旧用户路由。
                            let prev_failures = matching_prev.map_or(0, |rec| rec.failures);
                            let failures = prev_failures.saturating_add(1);
                            let retry_after = wsl_exponential_backoff(
                                failures,
                                WSL_PROBE_BACKOFF_BASE,
                                WSL_PROBE_BACKOFF_MAX,
                            );
                            let fallback = prev_valid
                                .as_ref()
                                .map(|entry| {
                                    normalize_reused_wsl_entry(entry.clone(), &name, &configured)
                                })
                                .unwrap_or_else(|| PersistedWslEnvironment {
                                    env: probed_env.clone(),
                                    probed_user_mode: Some(user_mode),
                                });
                            let rec = WslProbeRecord {
                                target_user,
                                last_valid: prev_valid,
                                latest: probed_env,
                                probed_at: Some(probe_finished_at),
                                failures,
                                next_retry_at: Some(probe_finished_at + retry_after),
                            };
                            (fallback, rec)
                        };
                        dir_records.insert(key, next_record);
                        wsl_slots[index] = Some(resolved);
                    }
                }
                let persisted_for_save: Vec<PersistedWslEnvironment> =
                    wsl_slots.into_iter().flatten().collect();
                values.extend(persisted_for_save.iter().map(|entry| entry.env.clone()));
                let dir_for_save = directory.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    save_persisted_wsl_environments(&dir_for_save, &persisted_for_save);
                })
                .await;
            }
            Err(_) => {
                // 仅当 `wsl.exe --list --quiet` 本身失败时才标记全局降级（5s 后重试列表）。
                degraded = true;
            }
        }
    }
    let snapshot = Arc::new(EnvSnapshot {
        seq,
        detected_at: Instant::now(),
        degraded,
        values,
    });
    let cache = ENVIRONMENTS.get_or_init(|| std::sync::RwLock::new(HashMap::new()));
    let mut guard = cache.write().unwrap_or_else(|e| e.into_inner());
    let should_replace = guard
        .get(&directory)
        .is_none_or(|existing| existing.seq <= seq);
    if should_replace {
        guard.insert(directory, snapshot.clone());
    }
    snapshot
}

fn start_or_join_env_refresh(
    directory: &Path,
    min_started_at: Option<Instant>,
    force: bool,
) -> tokio::sync::watch::Receiver<Option<Arc<EnvSnapshot>>> {
    let inflight = ENV_REFRESH_INFLIGHT.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut guard = inflight.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = guard.get(directory)
        && min_started_at.is_none_or(|min_at| entry.started_at >= min_at)
        && (!force || entry.force)
    {
        return entry.rx.clone();
    }
    let seq = ENV_REFRESH_SEQ.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = tokio::sync::watch::channel(None);
    let dir_owned = directory.to_path_buf();
    guard.insert(
        dir_owned.clone(),
        InflightEnvRefresh {
            seq,
            started_at: Instant::now(),
            force,
            rx: rx.clone(),
        },
    );
    drop(guard);
    // 在独立后台任务中运行单飞探测：即使触发它的前端请求中途被取消，刷新仍能安全收尾并更新快照，
    // 防止其他等待者白等或反复拉起重复的 wsl.exe 进程。
    tokio::spawn(async move {
        let _guard = EnvRefreshGuard {
            directory: dir_owned.clone(),
            seq,
        };
        let snapshot = probe_all_environments(dir_owned, seq, force).await;
        let _ = tx.send(Some(snapshot));
    });
    rx
}

pub(super) async fn detect(directory: &Path, force: bool) -> Vec<Environment> {
    #[cfg(test)]
    if let Some(values) = TEST_ENVIRONMENTS
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .await
        .get(directory)
        .cloned()
    {
        // HTTP 回归只访问本次夹具；force 检测也不能枚举或改写开发机上的真实 Claude 配置。
        return values;
    }
    let cached = ENVIRONMENTS
        .get_or_init(|| std::sync::RwLock::new(HashMap::new()))
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(directory)
        .cloned();
    if !force && let Some(snap) = cached {
        let ttl = if snap.degraded {
            ENV_CACHE_DEGRADED_TTL
        } else {
            ENV_CACHE_FRESH_TTL
        };
        if snap.detected_at.elapsed() >= ttl {
            // SWR（Stale-While-Revalidate）：TTL 过期后立即返回旧快照并在后台单飞刷新；
            // 已建档缓存的停止态 WSL 绝不唤醒，仅对运行中发行版及尚未建档的新/改名发行版执行探测。
            let _ = start_or_join_env_refresh(directory, None, false);
        }
        return snap.values.clone();
    }
    // 冷启动磁盘缓存先行（SWR）：服务刚启动且内存快照为空时，优先读取磁盘已建档的 wsl-environments-cache.json
    // 组合本机环境立即返回首屏，同时在后台异步执行真实 wsl.exe 探针刷新，消除首屏 /api/settings/environments 0.5-2s 同步等待。
    // 严格核验每条缓存的 persisted_entry_matches_configured：只要检测到用户切换了 WSL 目标用户，立即放弃冷启快返走真实探测。
    #[cfg(not(test))]
    if !force && cached.is_none() {
        let dir_for_cold = directory.to_path_buf();
        let cold_values = tokio::task::spawn_blocking(move || {
            let persisted = load_persisted_wsl_environments(&dir_for_cold);
            if persisted.is_empty() {
                return None;
            }
            let local = native_environment();
            let configured = std::fs::read(dir_for_cold.join("remote-claude-wsl.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .unwrap_or_else(|| json!(super::claude::WslConfig::default()));
            let mut entries = Vec::with_capacity(persisted.len());
            for entry in persisted.into_values() {
                let dist = entry.env.distribution.clone();
                if !persisted_entry_matches_configured(&entry, &dist, &configured) {
                    // 目标用户配置已变化，绝不能返回旧用户环境缓存导致跨用户串用。
                    return None;
                }
                entries.push(normalize_reused_wsl_environment(
                    entry.env,
                    &dist,
                    &configured,
                ));
            }
            entries.sort_by(|a, b| {
                a.distribution
                    .to_ascii_lowercase()
                    .cmp(&b.distribution.to_ascii_lowercase())
            });
            let mut values = Vec::with_capacity(1 + entries.len());
            values.push(local);
            values.extend(entries);
            Some(values)
        })
        .await
        .ok()
        .flatten();
        if let Some(values) = cold_values {
            // 仅当 ENVIRONMENTS 仍为空时写入 seq=0 且已过期的种子快照，
            // 让后台探测完成前的并发调用者与 cached_user_home() 立即共享快照，避免重复 spawn_blocking。
            let expired_at = Instant::now()
                .checked_sub(ENV_CACHE_FRESH_TTL + Duration::from_secs(1))
                .unwrap_or_else(Instant::now);
            let seed = Arc::new(EnvSnapshot {
                seq: 0,
                detected_at: expired_at,
                degraded: false,
                values: values.clone(),
            });
            {
                let cache = ENVIRONMENTS.get_or_init(|| std::sync::RwLock::new(HashMap::new()));
                let mut guard = cache.write().unwrap_or_else(|e| e.into_inner());
                guard.entry(directory.to_path_buf()).or_insert(seed);
            }
            let _ = start_or_join_env_refresh(directory, None, false);
            return values;
        }
    }
    // force=true 要求拿到不早于本次点击启动的探测结果，避免直接复用点击前已开始的陈旧后台 SWR 任务。
    let min_started_at = force.then(Instant::now);
    for _ in 0..2 {
        let mut rx = start_or_join_env_refresh(directory, min_started_at, force);
        loop {
            if let Some(snap) = rx.borrow().clone() {
                return snap.values.clone();
            }
            if rx.changed().await.is_err() {
                break;
            }
        }
    }
    let seq = ENV_REFRESH_SEQ.fetch_add(1, Ordering::Relaxed);
    probe_all_environments(directory.to_path_buf(), seq, force)
        .await
        .values
        .clone()
}

/// 供 `/api/session` 首屏握手零 `wsl.exe` 阻塞地读取当前已知环境目录：
/// - 测试构建仅在显式注入 `fixture_environments` 时返回夹具，否则返回 `None` 保持单测与宿主机隔离；
/// - 正式运行优先命中 `ENVIRONMENTS` 内存快照，未命中时仅在阻塞线程池读取本机 `PATH` 与已落盘的 `wsl-environments-cache.json`。
#[allow(unreachable_code)]
pub(crate) async fn peek_or_local(directory: &Path) -> Option<Vec<Environment>> {
    #[cfg(test)]
    {
        return TEST_ENVIRONMENTS
            .get_or_init(|| Mutex::new(BTreeMap::new()))
            .lock()
            .await
            .get(directory)
            .cloned();
    }
    if let Some(snap) = ENVIRONMENTS
        .get_or_init(|| std::sync::RwLock::new(HashMap::new()))
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(directory)
        .cloned()
    {
        return Some(snap.values.clone());
    }
    let dir_owned = directory.to_path_buf();
    let values = tokio::task::spawn_blocking(move || {
        let local = native_environment();
        let persisted = load_persisted_wsl_environments(&dir_owned);
        let mut entries: Vec<Environment> =
            persisted.into_values().map(|entry| entry.env).collect();
        entries.sort_by(|a, b| {
            a.distribution
                .to_ascii_lowercase()
                .cmp(&b.distribution.to_ascii_lowercase())
        });
        let mut all = Vec::with_capacity(1 + entries.len());
        all.push(local);
        all.extend(entries);
        all
    })
    .await
    .unwrap_or_else(|_| vec![native_environment()]);
    Some(values)
}

pub(super) async fn environments_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    let authorization = state.authorization(device.clone(), None);
    let force = payload["force"] == true;
    let values = detect(&state.controller.state_dir, force).await;
    // 用户要求已检测到的 Claude 实例在未配置回顾时默认关闭；检测函数本身仍只读，
    // 默认值写入在设备授权下单独执行，并保留用户已显式选择的值及只读访问边界。
    let is_desktop = state.desktop && device.key_id == super::desktop::DEVICE_KEY_ID;
    let recap_authorization = state.authorization(device, Some("initializeClaudeRecap"));
    let recap_defaults = super::permissions::initialize_claude_recaps_with_force(
        &values,
        &recap_authorization,
        state.settings.read_only || (!is_desktop && state.controller.auth.is_read_only()),
        force,
    )
    .await;
    let mut instances = super::instances::catalog(&values);
    state
        .controller
        .engines
        .claude()
        .add_known_instances(&values, &mut instances)
        .await;
    state
        .controller
        .engines
        .antigravity()
        .add_known_instances(&values, &mut instances)
        .await;
    // 用户要求：会话命名与提示词优化禁用 Claude 账号登录方式且不在下拉选项中出现；
    // 在独立阻塞线程中按原生 settings.json 为已安装 Claude 实例标注 `connectionMode`（"api" / "account"）。
    let claude_ids: Vec<String> = instances
        .iter()
        .filter(|inst| inst.backend == "claude" && inst.installed)
        .map(|inst| inst.id.clone())
        .collect();
    if !claude_ids.is_empty() {
        let envs_for_mode = values.clone();
        let mode_map = tokio::task::spawn_blocking(move || {
            claude_ids
                .into_iter()
                .map(|id| {
                    let mode = crate::instance_settings::claude_instance_connection_mode(
                        &envs_for_mode,
                        &id,
                    );
                    (id, mode)
                })
                .collect::<std::collections::HashMap<String, &'static str>>()
        })
        .await
        .unwrap_or_default();
        for inst in &mut instances {
            if let Some(mode) = mode_map.get(&inst.id) {
                inst.connection_mode = Some(*mode);
            }
        }
    }
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    // 用户要求远程端不暴露宿主机底层主目录与二进制绝对路径（防止远程枚举拼装宿主机凭据路径），
    // 同时保持前端按实例身份指纹（InstanceFingerprint）隔离只读缓存的能力：非空路径在远程端统一映射为稳定不可逆指纹。
    let response_environments = if is_desktop {
        values
    } else {
        values
            .into_iter()
            .map(redact_environment_for_remote)
            .collect()
    };
    if !is_desktop {
        for inst in &mut instances {
            inst.executable = redact_remote_host_path(&inst.executable);
        }
    }
    Ok(
        json!({"ok":true,"environments":response_environments,"types":super::instances::TYPES,"instances":instances,
        "claudeRecapDefaults":recap_defaults}),
    )
}

fn redact_remote_host_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        String::new()
    } else {
        let digest = elves_core::sha256_hex(trimmed);
        format!("redacted:{}", &digest[..16])
    }
}

fn redact_environment_for_remote(mut env: Environment) -> Environment {
    env.home = redact_remote_host_path(&env.home);
    env.claude_executable = redact_remote_host_path(&env.claude_executable);
    env.codex_home = redact_remote_host_path(&env.codex_home);
    env.claude_home = redact_remote_host_path(&env.claude_home);
    for path in env.executables.values_mut() {
        *path = redact_remote_host_path(path);
    }
    env
}

pub(super) async fn environments(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    Ok(response(environments_value(&state, device, payload).await?))
}

// /mnt/<盘符> 与 WSL UNC 指向同一原生项目。只接受服务器确认的发行版，绝不放开普通网络共享。
pub(super) fn wsl_path(distribution: &str, path: &str) -> Result<PathBuf, ApiError> {
    if !valid_distribution_name(distribution)
        || !path.starts_with('/')
        || path.starts_with("//")
        || path.contains('\0')
        || path.contains('\\')
        || path.split('/').any(|part| part == "..")
    {
        return Err(ApiError::new(400, "WSL 文件路径无效"));
    }
    if !cfg!(windows) {
        return Ok(PathBuf::from(path));
    }
    let bytes = path.as_bytes();
    if path.starts_with("/mnt/")
        && bytes.get(5).is_some_and(u8::is_ascii_alphabetic)
        && (bytes.len() == 6 || bytes.get(6) == Some(&b'/'))
    {
        return Ok(PathBuf::from(format!(
            "{}:/{}",
            &path[5..6],
            path.get(7..).unwrap_or("")
        )));
    }
    Ok(PathBuf::from(format!(
        r"\\wsl.localhost\{}\{}",
        distribution,
        path[1..].replace('/', "\\")
    )))
}

/// 将单条会话记录的 `cwd` / `linux_cwd` 归一化为宿主机根目录（WSL 会话优先映射 UNC 路径）。
pub(crate) struct ConversationRootEntry<'a> {
    pub(crate) state: (bool, bool, bool), // (deleted, closed, is_local)
    pub(crate) instance_id: String,
    pub(crate) native_id: &'a str,
    pub(crate) distribution: &'a str,
    pub(crate) linux_cwd: &'a str,
    pub(crate) cwd: &'a str,
}

impl<'a> ConversationRootEntry<'a> {
    pub(crate) fn new(
        state: (bool, bool, bool),
        instance_id: String,
        native_id: &'a str,
        distribution: &'a str,
        linux_cwd: &'a str,
        cwd: &'a str,
    ) -> Self {
        Self {
            state,
            instance_id,
            native_id,
            distribution,
            linux_cwd,
            cwd,
        }
    }
}

pub(crate) fn wsl_distribution_for_conversation(
    deleted: bool,
    is_local: bool,
    distribution: &str,
) -> Option<String> {
    (!deleted && !is_local && !distribution.is_empty()).then(|| distribution.to_owned())
}

pub(crate) fn collect_visible_conversation_roots<'a>(
    deletions: &crate::session_deletion::Store,
    entries: impl IntoIterator<Item = ConversationRootEntry<'a>>,
) -> Vec<PathBuf> {
    entries
        .into_iter()
        .filter(|entry| {
            let (deleted, closed, _) = entry.state;
            !closed
                && crate::session_deletion::is_visible_conversation(
                    deletions,
                    deleted,
                    &entry.instance_id,
                    entry.native_id,
                    None,
                )
        })
        .filter_map(|entry| {
            conversation_host_root(
                entry.state.2,
                entry.distribution,
                entry.linux_cwd,
                entry.cwd,
            )
        })
        .collect()
}

pub(crate) fn conversation_host_root(
    is_local: bool,
    distribution: &str,
    linux_cwd: &str,
    cwd: &str,
) -> Option<PathBuf> {
    if cfg!(windows) && !is_local && !distribution.is_empty() {
        let linux = if !linux_cwd.is_empty() {
            linux_cwd
        } else {
            cwd
        };
        if linux.is_empty() {
            None
        } else {
            wsl_path(distribution, linux).ok()
        }
    } else if !cwd.is_empty() {
        Some(PathBuf::from(cwd))
    } else {
        None
    }
}

pub(super) fn wsl_distribution(path: &Path) -> Option<String> {
    let raw = path.to_string_lossy();
    let (_, wsl_unc) = elves_core::strip_extended_and_parse_wsl_unc(&raw);
    wsl_unc
        .map(|(distribution, _)| distribution)
        .filter(|distribution| valid_distribution_name(distribution))
}

/// 校验会话上下文中的非空 `wslUser` 与服务端推导的 `instanceId` 一致后再探测目标 WSL 环境。
async fn probe_verified_wsl_environment(
    context: &Value,
    backend: &str,
    distribution: &str,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Result<Environment, ApiError> {
    let user = context["wslUser"]
        .as_str()
        .filter(|user| !user.is_empty())
        .ok_or_else(|| ApiError::new(403, "无法确认会话所属的 WSL 用户"))?;
    if context["instanceId"] != super::instances::id(backend, distribution, user) {
        return Err(ApiError::new(403, "会话实例身份已变化，请重新打开会话"));
    }
    Ok(probe_wsl(
        distribution.to_owned(),
        &json!({"distribution": distribution, "user": user}),
        wake_policy,
    )
    .await)
}

async fn cached_valid_wsl_environments(state_dir: Option<&Path>) -> Vec<Environment> {
    let cached_wsl_envs: Vec<Environment> = {
        let map = ENVIRONMENTS
            .get_or_init(|| std::sync::RwLock::new(HashMap::new()))
            .read()
            .unwrap_or_else(|e| e.into_inner());
        match state_dir {
            Some(dir) => map
                .get(dir)
                .map(|snap| {
                    snap.values
                        .iter()
                        .filter(|env| !env.distribution.is_empty() && env.error.is_none())
                        .cloned()
                        .collect()
                })
                .unwrap_or_default(),
            None => map
                .values()
                .flat_map(|snap| snap.values.iter().cloned())
                .filter(|env| !env.distribution.is_empty() && env.error.is_none())
                .collect(),
        }
    };
    #[cfg(test)]
    {
        let map = TEST_ENVIRONMENTS
            .get_or_init(|| Mutex::new(BTreeMap::new()))
            .lock()
            .await;
        let fixture_envs: Vec<Environment> = match state_dir {
            Some(dir) => map
                .get(dir)
                .into_iter()
                .flat_map(|list| list.iter().cloned())
                .filter(|env| !env.distribution.is_empty() && env.error.is_none())
                .collect(),
            None => map
                .values()
                .flat_map(|list| list.iter().cloned())
                .filter(|env| !env.distribution.is_empty() && env.error.is_none())
                .collect(),
        };
        if !fixture_envs.is_empty() {
            return fixture_envs;
        }
    }
    if !cached_wsl_envs.is_empty() {
        return cached_wsl_envs;
    }
    // 冷启动阶段内存快照尚未填充时，只读回退磁盘持久化缓存 wsl-environments-cache.json（零 wsl.exe 唤醒），
    // 确保服务重启后首屏媒体读取与自定义 WSL 引擎目录禁区校验均不缺失 WSL 根路径。
    let Some(dir) = state_dir.map(Path::to_path_buf) else {
        return Vec::new();
    };
    tokio::task::spawn_blocking(move || {
        load_persisted_wsl_environments(&dir)
            .into_values()
            .map(|entry| entry.env)
            .filter(|env| !env.distribution.is_empty() && env.error.is_none())
            .collect()
    })
    .await
    .unwrap_or_default()
}

/// 汇总本机与已缓存 WSL 环境的全部引擎目录、引擎配置根及用户主目录（零额外 `wsl.exe` 子进程探测），
/// 供统一路径信任域策略（`workspace::path_security`）构建远程受信任根与引擎凭据禁区使用。
pub(crate) async fn known_engine_roots_and_homes(
    state_dir: &Path,
) -> (Vec<PathBuf>, Vec<PathBuf>, Vec<PathBuf>) {
    let mut trusted_roots = Vec::new();
    let mut engine_homes = Vec::new();
    let mut user_homes = Vec::new();

    let mut all_envs = vec![native_environment()];
    all_envs.extend(cached_valid_wsl_environments(Some(state_dir)).await);

    let to_host_path = |env: &Environment, raw: &str| -> Option<PathBuf> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let path = if env.distribution.is_empty() {
            PathBuf::from(trimmed)
        } else {
            wsl_path(&env.distribution, trimmed).ok()?
        };
        path.is_absolute().then_some(path)
    };

    for env in &all_envs {
        if let Some(user_home) = to_host_path(env, &env.home)
            && !user_homes.contains(&user_home)
        {
            user_homes.push(user_home);
        }
        let agy_home = env.antigravity_home();
        for raw_engine in [
            env.codex_home.as_str(),
            env.claude_home.as_str(),
            agy_home.as_str(),
        ] {
            if let Some(engine_path) = to_host_path(env, raw_engine)
                && !engine_homes.contains(&engine_path)
            {
                engine_homes.push(engine_path);
            }
        }
        let backends: &[&str] = if env.distribution.is_empty() {
            &["codex", "claude", "antigravity"]
        } else {
            &["claude", "antigravity"]
        };
        for backend in backends {
            if let Ok(roots) = harness_roots(env, backend) {
                for root in roots {
                    if !trusted_roots.contains(&root) {
                        trusted_roots.push(root);
                    }
                }
            }
        }
    }

    (trusted_roots, engine_homes, user_homes)
}

pub(super) async fn harness_file_roots_with_policy(
    context: &Value,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Result<Vec<PathBuf>, ApiError> {
    // 用户要求文件访问覆盖当前 harness 的配置、指令、Skill 和插件；
    // 目录只由服务端确认的实例推导，不能接受客户端指定用户目录或借用另一实例。
    // 新建会话按 projectId 读取 workspaceContext 时不含 threadId / backend / instanceId，
    // 远程端在新建态切换 Claude / Antigravity（含已检测 WSL 实例）点击已选 Skill 芯片预览 SKILL.md 时放行已确认的引擎目录。
    if context["threadId"].is_null()
        && context.get("backend").is_none()
        && context.get("instanceId").is_none()
        && context.get("projectId").is_some_and(|v| !v.is_null())
    {
        let mut all_roots = Vec::new();
        let local_env = native_environment();
        for b in ["codex", "claude", "antigravity"] {
            if let Ok(roots) = harness_roots(&local_env, b) {
                for root in roots {
                    if !all_roots.contains(&root) {
                        all_roots.push(root);
                    }
                }
            }
        }
        let cached_wsl_envs = cached_valid_wsl_environments(None).await;
        for env in &cached_wsl_envs {
            if matches!(wake_policy, crate::wsl_gateway::WakePolicy::RequireRunning)
                && crate::wsl_gateway::check_wsl_wake(
                    &env.distribution,
                    crate::wsl_gateway::WakePolicy::RequireRunning,
                )
                .await
                .is_err()
            {
                continue;
            }
            for b in ["claude", "antigravity"] {
                if let Ok(roots) = harness_roots(env, b) {
                    for root in roots {
                        if !all_roots.contains(&root) {
                            all_roots.push(root);
                        }
                    }
                }
            }
        }
        return Ok(all_roots);
    }
    let backend = context["backend"].as_str().unwrap_or("codex");
    let wsl_distro = context["wslDistribution"]
        .as_str()
        .filter(|name| valid_distribution_name(name));
    let environment = match backend {
        "codex"
            if context["instanceId"]
                .as_str()
                .is_none_or(|id| id == "codex:local") =>
        {
            native_environment()
        }
        "claude" | "antigravity" => {
            if let Some(distribution) = wsl_distro {
                if crate::wsl_gateway::check_wsl_wake(distribution, wake_policy)
                    .await
                    .is_err()
                {
                    return Ok(Vec::new());
                }
                probe_verified_wsl_environment(context, backend, distribution, wake_policy).await?
            } else if backend == "antigravity"
                || context["instanceId"].as_str() == Some("claude:local")
            {
                native_environment()
            } else {
                return Err(ApiError::new(403, "无法确认会话所属的 Claude 实例"));
            }
        }
        _ => return Err(ApiError::new(403, "该会话实例尚不支持引擎文件访问")),
    };
    harness_roots(&environment, backend)
}

fn harness_roots(environment: &Environment, backend: &str) -> Result<Vec<PathBuf>, ApiError> {
    if environment.error.is_some() {
        return Err(ApiError::new(503, "无法读取会话引擎的用户目录"));
    }
    let antigravity_home;
    let home: &str = match backend {
        "codex" => &environment.codex_home,
        "claude" => &environment.claude_home,
        "antigravity" => {
            antigravity_home = environment.antigravity_home();
            &antigravity_home
        }
        _ => return Err(ApiError::new(403, "会话引擎类型无效")),
    };
    if home.is_empty() || environment.home.is_empty() {
        return Err(ApiError::new(403, "会话引擎目录无效"));
    }
    let mut roots = Vec::new();
    // 引擎目录包含其配置与扩展资源；通用 .agents 目录承载跨引擎 Skill，不放开整个用户主目录。
    for value in [
        home.to_owned(),
        format!("{}/.agents", environment.home.trim_end_matches(['/', '\\'])),
    ] {
        let path = if environment.distribution.is_empty() {
            PathBuf::from(&value)
        } else {
            wsl_path(&environment.distribution, &value)?
        };
        if !path.is_absolute() {
            return Err(ApiError::new(403, "会话引擎目录无效"));
        }
        if !roots.contains(&path) {
            roots.push(path);
        }
    }
    Ok(roots)
}

/// 解析后的用户级全局指令文件目标：
/// - `Local`：本机 Windows/非 WSL 路径，保留原 `std::fs` 原子替换与软链接 `403` 校验；
/// - `Wsl`：OPT-046（2-b4）废除跨 `\\wsl.localhost` 9P `std::fs` 直读写，改经目标 `(distribution, user)`
///   `WslSidecar` 以原生 Linux 用户身份读写（100% 保真 `uid:gid` 与 `mode`，拒绝软链返回 `403`）。
#[derive(Debug, Clone, PartialEq, Eq)]
enum InstructionTarget {
    Local {
        path: PathBuf,
        display: String,
    },
    Wsl {
        distribution: String,
        user: String,
        linux_path: String,
        display: String,
        /// 仅用于逻辑路径展示核对与旧兼容检查，严禁作为 9P `std::fs` 读写目标。
        host_path: PathBuf,
    },
}

fn instruction_target(
    environments: &[Environment],
    payload: &Value,
) -> Result<InstructionTarget, ApiError> {
    // 用户要求指令仅为实例的用户级全局设置；旧客户端也不能再通过作用范围或项目参数访问项目文件。
    if payload
        .get("scope")
        .is_some_and(|value| value.as_str() != Some("global"))
        || payload
            .get("projectId")
            .is_some_and(|value| !value.is_null())
    {
        return Err(ApiError::new(400, "自定义指令仅支持用户级全局设置"));
    }
    let id = payload["instanceId"]
        .as_str()
        .ok_or_else(|| ApiError::new(400, "请选择会话实例"))?;
    let instance = super::instances::catalog(environments)
        .into_iter()
        .find(|item| item.id == id && item.installed)
        .ok_or_else(|| ApiError::new(404, "会话实例暂不可用"))?;
    let environment = environments
        .iter()
        .find(|item| item.id == instance.environment_id && item.error.is_none())
        .ok_or_else(|| ApiError::new(404, "会话实例暂不可用"))?;
    let kind = super::instances::TYPES
        .iter()
        .find(|kind| kind.id == instance.backend)
        .ok_or_else(|| ApiError::new(400, "指令会话类型无效"))?;
    let name = kind.instruction_file;
    let antigravity_home;
    let home: &str = match kind.id {
        "codex" => &environment.codex_home,
        "claude" => &environment.claude_home,
        "antigravity" => {
            // 用户确认：读取修改 ~/.gemini/GEMINI.md 属于本地用户配置，不涉及调用谷歌上游能力。
            antigravity_home = environment.antigravity_home();
            &antigravity_home
        }
        _ => return Err(ApiError::new(400, "该会话类型尚未支持自定义指令")),
    };
    let display = format!("{}/{name}", home.trim_end_matches(['/', '\\']));
    if environment.distribution.is_empty() {
        let root = PathBuf::from(home);
        if !root.is_absolute() || root.as_os_str().is_empty() {
            return Err(ApiError::new(400, "指令目录不是绝对路径"));
        }
        return Ok(InstructionTarget::Local {
            path: root.join(name),
            display,
        });
    }
    let user = environment.user.trim();
    if user.is_empty() || user.contains('\0') {
        return Err(ApiError::new(400, "WSL 实例用户信息无效"));
    }
    let root = wsl_path(&environment.distribution, home)?;
    if !root.is_absolute() || root.as_os_str().is_empty() {
        return Err(ApiError::new(400, "指令目录不是绝对路径"));
    }
    let linux_path = format!("{}/{name}", home.trim_end_matches('/'));
    let _ = wsl_path(&environment.distribution, &linux_path)?;
    Ok(InstructionTarget::Wsl {
        distribution: environment.distribution.clone(),
        user: user.to_owned(),
        linux_path,
        display,
        host_path: root.join(name),
    })
}

/// 将 `WslSidecar` 原生指令文件读写的结构化错误精确映射为 HTTP `ApiError`（禁止错误文本子串匹配）：
/// `Forbidden -> 403`、`Conflict -> 409`、`PayloadTooLarge -> 413`、`InvalidEncoding -> 422`、`WslStopped -> 503`。
fn map_wsl_instruction_sidecar_error(
    err: crate::wsl_sidecar::SidecarError,
    writing: bool,
) -> ApiError {
    if let Some(stopped) = err.wsl_stopped_error() {
        return ApiError::new(
            503,
            format!(
                "WSL 发行版 {} 当前已停止，暂不自动唤醒；请先启动该 WSL 实例或在保存指令时按需唤醒",
                stopped.distro
            ),
        );
    }
    match err {
        crate::wsl_sidecar::SidecarError::WslStopped(stopped) => ApiError::new(
            503,
            format!(
                "WSL 发行版 {} 当前已停止，暂不自动唤醒；请先启动该 WSL 实例或在保存指令时按需唤醒",
                stopped.distro
            ),
        ),
        crate::wsl_sidecar::SidecarError::ColdPassiveSkipped { distro } => ApiError::new(
            503,
            format!("WSL 发行版 {distro} 当前为空闲冷态，暂不自动启动辅助进程"),
        ),
        crate::wsl_sidecar::SidecarError::ShuttingDown { .. }
        | crate::wsl_sidecar::SidecarError::SlotColdForInFlight { .. }
        | crate::wsl_sidecar::SidecarError::PreDispatchDisconnected { .. }
        | crate::wsl_sidecar::SidecarError::AfterDispatchDisconnected { .. } => ApiError::new(
            503,
            if writing {
                "保存指令失败，请重新读取核对文件状态"
            } else {
                "无法读取指令文件，请检查 WSL 实例状态"
            },
        ),
        crate::wsl_sidecar::SidecarError::Forbidden { message, .. } => ApiError::new(
            403,
            if message.is_empty() {
                "指令文件不能是链接、目录、只读或特殊文件".to_owned()
            } else {
                message
            },
        ),
        crate::wsl_sidecar::SidecarError::Conflict { message, .. } => ApiError::new(
            409,
            if message.is_empty() {
                "指令文件已被其他窗口或原生程序修改，请重新读取后保存".to_owned()
            } else {
                message
            },
        ),
        crate::wsl_sidecar::SidecarError::PayloadTooLarge { message, .. } => ApiError::new(
            413,
            if message.is_empty() {
                "指令文件超过 128 KiB".to_owned()
            } else {
                message
            },
        ),
        crate::wsl_sidecar::SidecarError::StdoutLimitExceeded { .. } => {
            ApiError::new(413, "指令文件超过 128 KiB")
        }
        crate::wsl_sidecar::SidecarError::InvalidEncoding { message, .. } => ApiError::new(
            422,
            if message.is_empty() {
                "指令文件需要使用 UTF-8 编码".to_owned()
            } else {
                message
            },
        ),
        crate::wsl_sidecar::SidecarError::Timeout(_) => ApiError::new(
            503,
            if writing {
                "保存 WSL 指令文件超时，请重新读取核对"
            } else {
                "读取 WSL 指令文件超时，请稍后重试"
            },
        ),
        crate::wsl_sidecar::SidecarError::Remote {
            message,
            http_status,
            ..
        } => {
            let status = match http_status {
                Some(code @ (400 | 403 | 409 | 413 | 422)) => code,
                _ => 503,
            };
            ApiError::new(
                status,
                if message.is_empty() {
                    if writing {
                        "保存指令失败，请检查所选环境的文件权限".to_owned()
                    } else {
                        "无法读取指令文件".to_owned()
                    }
                } else {
                    message
                },
            )
        }
        crate::wsl_sidecar::SidecarError::Io(_) => ApiError::new(
            503,
            if writing {
                "保存指令失败，请检查所选环境的文件权限"
            } else {
                "无法读取指令文件，请检查 WSL 实例状态"
            },
        ),
    }
}

fn read_instruction(path: &Path) -> Result<(String, bool, String), ApiError> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(value) => Some(value),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(ApiError::new(403, "无法读取指令文件")),
    };
    if let Some(metadata) = &metadata {
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(ApiError::new(403, "指令文件不能是链接、目录或特殊文件"));
        }
        if metadata.len() > MAX_INSTRUCTION_BYTES as u64 {
            return Err(ApiError::new(413, "指令文件超过 128 KiB"));
        }
    }
    let exists = metadata.is_some();
    let bytes = if exists {
        std::fs::read(path).map_err(|_| ApiError::new(403, "无法读取指令文件"))?
    } else {
        Vec::new()
    };
    if bytes.len() > MAX_INSTRUCTION_BYTES {
        return Err(ApiError::new(413, "指令文件超过 128 KiB"));
    }
    let revision = elves_core::sha256_hex(&format!(
        "{}:{}",
        exists,
        elves_core::sha256_hex(String::from_utf8_lossy(&bytes).as_ref())
    ));
    let text =
        String::from_utf8(bytes).map_err(|_| ApiError::new(422, "指令文件需要使用 UTF-8 编码"))?;
    Ok((text, exists, revision))
}

fn save_instruction(path: &Path, content: &str, expected: &str) -> anyhow::Result<()> {
    use std::io::Write;

    anyhow::ensure!(
        content.len() <= MAX_INSTRUCTION_BYTES,
        "指令内容超过 128 KiB"
    );
    if read_instruction(path)?.2 != expected {
        return Err(ApiError::new(409, "指令文件已变化，请重新读取").into());
    }
    let parent = path.parent().context("指令目录无效")?;
    std::fs::create_dir_all(parent)?;
    let permissions = std::fs::metadata(path)
        .ok()
        .map(|metadata| metadata.permissions());
    if permissions
        .as_ref()
        .is_some_and(std::fs::Permissions::readonly)
    {
        return Err(ApiError::new(403, "指令文件为只读，未修改文件权限").into());
    }
    // 用户要求直接保存原生文件；不能借用固定 AGENTS.md.tmp / CLAUDE.md.tmp，避免覆盖编辑器的临时文件或链接。
    let temporary = parent.join(format!(".elves-instructions-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|_| ApiError::new(503, "无法创建指令临时文件，请检查文件权限"))?;
    let result = (|| -> anyhow::Result<()> {
        if let Some(permissions) = permissions {
            file.set_permissions(permissions)?;
        }
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        drop(file);
        if read_instruction(path)?.2 != expected {
            return Err(ApiError::new(409, "指令文件已变化，请重新读取").into());
        }
        std::fs::rename(&temporary, path)?;
        Ok(())
    })();
    let _ = std::fs::remove_file(&temporary);
    result.map_err(|failure| {
        if failure.downcast_ref::<ApiError>().is_some() {
            failure
        } else {
            ApiError::new(503, "保存指令失败，请检查所选环境的文件权限").into()
        }
    })
}

fn validate_instruction_write_input<'a>(
    payload: &'a Value,
    current_revision: &str,
) -> Result<&'a str, ApiError> {
    let content = payload["content"]
        .as_str()
        .filter(|value| value.len() <= MAX_INSTRUCTION_BYTES)
        .ok_or_else(|| ApiError::new(400, "指令内容无效或超过 128 KiB"))?;
    if payload["expectedRevision"].as_str() != Some(current_revision) {
        return Err(ApiError::new(
            409,
            "指令文件已被其他窗口或原生程序修改，请重新读取后保存",
        ));
    }
    Ok(content)
}

fn notify_instructions_saved(state: &WebState, payload: &Value) {
    // 指令保存不改变模型或 Skills 目录；用明确影响标记和回执版本避免设置页重复加载。
    state
        .controller
        .engines
        .shared_settings()
        .instance_settings_changed(
            &state.controller,
            payload["instanceId"].as_str().unwrap_or(""),
            &json!({"instructions":true}),
        );
}

async fn instructions_inner(
    state: &WebState,
    device: crate::Device,
    payload: Value,
    read_only_channel: bool,
) -> Result<Value, ApiError> {
    let writing = payload.get("content").is_some();
    if writing && read_only_channel {
        return Err(ApiError::new(400, "只读通道不支持写入指令"));
    }
    if writing && state.settings.read_only {
        return Err(ApiError::new(403, "当前为只读访问"));
    }
    let mut authorization = state.authorization(device, None);
    if writing {
        authorization.write_action = Some("saveInstructions".into());
    }
    let environments = detect(&state.controller.state_dir, false).await;
    let target = instruction_target(&environments, &payload)?;
    let allow_wake = writing || payload["manualRefresh"] == true || payload["allowWake"] == true;
    let wake_policy = if allow_wake {
        crate::wsl_gateway::WakePolicy::AllowWake(crate::wsl_gateway::WakeReason::UserConfigSave)
    } else {
        crate::wsl_gateway::WakePolicy::RequireRunning
    };
    let _lock = INSTRUCTION_WRITE
        .get_or_init(|| Mutex::new(()))
        .lock()
        .await;
    let (display, text, exists, revision) = match target {
        InstructionTarget::Local { path, display } => {
            let (mut text, mut exists, mut revision) = read_instruction(&path)?;
            if writing {
                let content = validate_instruction_write_input(&payload, &revision)?;
                let permit = authorization
                    .prepare_dispatch()
                    .await
                    .map_err(super::authorization_error)?;
                permit
                    .commit(|| {
                        let parent = path
                            .parent()
                            .ok_or_else(|| ApiError::new(400, "指令目录无效"))?;
                        std::fs::create_dir_all(parent).map_err(|_| {
                            ApiError::new(403, "无法创建指令目录，请检查所选环境的文件权限")
                        })?;
                        // 用户要求保存实际原生指令；同一目录原子替换，并用读取版本防止覆盖其他窗口的新内容。
                        save_instruction(&path, content, &revision)?;
                        Ok(())
                    })
                    .map_err(super::authorization_error)?;
                (text, exists, revision) = read_instruction(&path)?;
                notify_instructions_saved(state, &payload);
            }
            (display, text, exists, revision)
        }
        InstructionTarget::Wsl {
            distribution,
            user,
            linux_path,
            display,
            ..
        } => {
            // 用户确认（OPT-046 2-b4 / .md 场景 3）：
            // - 彻底废除跨 `\\wsl.localhost` 9P `std::fs` 直读直写，改走目标 `(distribution, user)` `WslSidecar`；
            // - 切页被动读取传 `RequireRunning` 零唤醒，保存或手动重读传 `AllowWake(UserConfigSave)`；
            // - 读写均设 `reject_symlink: true`，对目标及父目录末级软链接严格返回 `403` 防穿越，
            //   并在目标 Linux 用户进程内原子保存以 100% 保真 `uid:gid` 与 `mode`（如 `640`）。
            const WSL_INSTRUCTION_IO_TIMEOUT: Duration = Duration::from_secs(15);
            let key = crate::wsl_sidecar::SidecarKey::new(&distribution, &user);
            let read_res = crate::wsl_sidecar::WslSidecarManager::global()
                .read_text_file(
                    &key,
                    crate::wsl_sidecar::ReadTextFileRequest {
                        path: &linux_path,
                        max_bytes: MAX_INSTRUCTION_BYTES,
                        reject_symlink: true,
                        timeout: WSL_INSTRUCTION_IO_TIMEOUT,
                    },
                    crate::wsl_sidecar::LeaseKind::ActiveForeground,
                    wake_policy,
                )
                .await
                .map_err(|err| map_wsl_instruction_sidecar_error(err, false))?;
            let (mut text, mut exists, mut revision) =
                (read_res.content, read_res.exists, read_res.revision);
            if writing {
                let content = validate_instruction_write_input(&payload, &revision)?;
                if read_res.readonly {
                    return Err(ApiError::new(403, "指令文件为只读，未修改文件权限"));
                }
                let permit = authorization
                    .prepare_dispatch()
                    .await
                    .map_err(super::authorization_error)?;
                permit
                    .commit(|| Ok(()))
                    .map_err(super::authorization_error)?;
                let write_res = crate::wsl_sidecar::WslSidecarManager::global()
                    .atomic_write_text_file(
                        &key,
                        crate::wsl_sidecar::AtomicWriteTextFileRequest {
                            path: linux_path,
                            content: content.to_owned(),
                            expected_revision: Some(revision),
                            create_parents: true,
                            default_mode: 0o644,
                            reject_symlink: true,
                        },
                        wake_policy,
                        WSL_INSTRUCTION_IO_TIMEOUT,
                    )
                    .await
                    .map_err(|err| map_wsl_instruction_sidecar_error(err, true))?;
                text = content.to_owned();
                exists = true;
                revision = write_res.revision;
                notify_instructions_saved(state, &payload);
            }
            (display, text, exists, revision)
        }
    };
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let (settings_epoch, instance_revision) = state
        .controller
        .engines
        .shared_settings()
        .instance_version();
    Ok(
        json!({"ok":true,"instanceId":payload["instanceId"],"path":display,
        "content":text,"exists":exists,"revision":revision,
        "settingsEpoch":settings_epoch,"instanceRevision":instance_revision}),
    )
}

pub(super) async fn instructions_read_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    instructions_inner(state, device, payload, true).await
}

/// 用户拍板（2026-12-28 OPT-046 决策 1A）：Claude 与 Antigravity 共用的 WSL 额度探测静默保眠与停机零唤醒门控唯一实现。
/// - 前台交互（点开弹窗、手动刷新或账号核验）立即刷新发行版前台活跃时钟并放行；
/// - 后台自动轮询遇 `Stopped` WSL 前置 `RequireRunning` 零唤醒；
/// - 后台自动轮询遇 `Running` WSL 连续空闲满 5 分钟（0 活跃会话/宿主、无新轮次且未跨过最近 `resetsAt`）暂停拉起原生 CLI。
pub(crate) async fn allow_wsl_quota_probe_shared<F, Fut>(
    distribution: &str,
    is_local: bool,
    interactive: bool,
    cached_usage: &Value,
    activity_fn: F,
) -> bool
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = (bool, u64)>,
{
    if is_local {
        return true;
    }
    if interactive {
        crate::wsl_gateway::record_foreground_activity(distribution);
        let _ = crate::wsl_gateway::check_wsl_wake(
            distribution,
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserManualRefresh,
            ),
        )
        .await;
        return true;
    }
    if crate::wsl_gateway::check_wsl_wake(
        distribution,
        crate::wsl_gateway::WakePolicy::RequireRunning,
    )
    .await
    .is_err()
    {
        return false;
    }
    let (has_active, latest_updated) = activity_fn().await;
    !should_pause_running_wsl_quota_poll(
        distribution,
        has_active,
        latest_updated,
        cached_usage,
        elves_core::now_ms(),
    )
}

#[cfg(test)]
pub(crate) fn test_wsl_environment(distro: &str) -> Environment {
    Environment {
        id: format!("wsl:{distro}"),
        label: format!("WSL · {distro}"),
        distribution: distro.into(),
        user: "elves-test".into(),
        home: "/home/elves-test".into(),
        claude_executable: "/home/elves-test/.local/bin/claude".into(),
        executables: BTreeMap::from([
            ("claude".into(), "/home/elves-test/.local/bin/claude".into()),
            (
                "antigravity".into(),
                "/home/elves-test/.local/bin/agy".into(),
            ),
        ]),
        configured: false,
        error: None,
        codex_home: "/home/elves-test/.codex".into(),
        claude_home: "/home/elves-test/.claude".into(),
    }
}

#[cfg(test)]
pub(crate) fn test_mixed_extension_environments(
    home: &Path,
    claude_distro: &str,
    agy_distro: &str,
) -> Vec<Environment> {
    let mut e_claude = test_wsl_environment(claude_distro);
    e_claude.executables.remove("antigravity");
    let mut e_agy = test_wsl_environment(agy_distro);
    e_agy.executables.remove("claude");
    e_agy.claude_executable.clear();
    let local = Environment {
        id: "local".into(),
        label: "Local".into(),
        distribution: String::new(),
        user: String::new(),
        home: home.to_string_lossy().into_owned(),
        claude_executable: String::new(),
        executables: BTreeMap::from([("codex".into(), "codex".into())]),
        configured: false,
        error: None,
        codex_home: home.join(".codex").to_string_lossy().into_owned(),
        claude_home: home.join(".claude").to_string_lossy().into_owned(),
    };
    vec![local, e_claude, e_agy]
}

pub(super) async fn instructions(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    Ok(response(
        instructions_inner(&state, device, payload, false).await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn environment_detection_rejects_windows_interop_shims_but_keeps_linux_binaries() {
        let temp = tempfile::tempdir().unwrap();
        let program = temp.path().join("codex");
        let text = program.to_string_lossy().replace('\\', "/");
        let wsl = format!("/mnt/{}/{}", text[..1].to_lowercase(), &text[3..]);
        std::fs::write(&program, b"#!/bin/sh\nexec node.exe codex.js\n").unwrap();
        assert!(!inherited_windows_executable(&wsl));
        std::fs::write(program.with_extension("cmd"), b"@node codex.js").unwrap();
        assert!(inherited_windows_executable(&wsl));
        std::fs::write(&program, b"\x7fELFfixture-linux").unwrap();
        assert!(!inherited_windows_executable(&wsl));
        std::fs::write(&program, b"MZfixture-windows").unwrap();
        assert!(inherited_windows_executable(&wsl));
        assert!(!inherited_windows_executable("/usr/bin/codex"));
    }

    #[test]
    fn session_instances_catalog_includes_local_and_wsl_claude_with_isolated_defaults() {
        let environment = |distribution: &str, commands: &[&str], configured| Environment {
            id: if distribution.is_empty() {
                "local".into()
            } else {
                format!("wsl:{distribution}")
            },
            label: if distribution.is_empty() {
                "本机".into()
            } else {
                format!("WSL · {distribution}")
            },
            distribution: distribution.into(),
            user: if distribution.is_empty() {
                "".into()
            } else {
                "user".into()
            },
            home: "/home/user".into(),
            claude_executable: String::new(),
            executables: commands
                .iter()
                .map(|kind| ((*kind).into(), format!("/bin/{kind}")))
                .collect(),
            configured,
            error: None,
            codex_home: String::new(),
            claude_home: String::new(),
        };
        let environments = [
            environment("", &["claude", "codex"], false),
            environment("WSL1", &["claude"], true),
            environment("WSL2", &["claude"], false),
            environment("WSL3", &["codex"], false),
        ];
        let instances = super::super::instances::catalog(&environments);
        // 本机默认始终包含 Codex、Claude、Antigravity 三个实例（此处 Antigravity 未安装），外加 3 个 WSL 实例共 6 项。
        assert_eq!(instances.len(), 6);
        let local_claude = instances
            .iter()
            .find(|value| value.id == "claude:local")
            .expect("应识别本机 Claude 实例");
        assert!(local_claude.installed);
        assert!(local_claude.ready);
        assert!(!local_claude.legacy_default);
        assert_eq!(local_claude.connection_modes, vec!["native"]);
        assert_eq!(local_claude.label, "Claude");
        let local_agy = instances
            .iter()
            .find(|value| value.id == "antigravity:local")
            .expect("本机未安装 Antigravity 时也应默认提供该实例以便在设置页安装");
        assert!(!local_agy.installed);
        assert!(!local_agy.ready);
        assert!(!local_agy.legacy_default);
        assert_eq!(local_agy.status, "未安装");
        assert!(local_agy.connection_modes.is_empty());
        assert_eq!(
            instances
                .iter()
                .filter(|value| value.backend == "claude")
                .count(),
            3
        );
        assert_eq!(
            instances
                .iter()
                .filter(|value| value.backend == "codex")
                .count(),
            2
        );
        assert_eq!(instances.iter().filter(|value| value.ready).count(), 4);
        assert_eq!(
            instances
                .iter()
                .filter(|value| value.legacy_default)
                .count(),
            2
        );
        let ids: std::collections::HashSet<_> = instances.iter().map(|value| &value.id).collect();
        assert_eq!(ids.len(), 6);
        // 本机完全未安装任何 CLI 时，目录仍默认提供 codex:local / claude:local / antigravity:local 三个未安装项。
        let empty_local = environment("", &[], false);
        let default_three = super::super::instances::catalog(&[empty_local]);
        assert_eq!(
            default_three
                .iter()
                .map(|v| v.id.as_str())
                .collect::<Vec<_>>(),
            vec!["codex:local", "claude:local", "antigravity:local"]
        );
        assert!(
            default_three
                .iter()
                .all(|v| !v.installed && !v.ready && !v.legacy_default && v.status == "未安装")
        );
        let id = super::super::instances::id;
        assert_eq!(id("claude", "WSL1", "user"), id("claude", "wsl1", "user"));
        assert_ne!(id("claude", "WSL1", "other"), id("claude", "WSL1", "user"));
        let mut upgraded = environments[1].clone();
        upgraded
            .executables
            .insert("claude".into(), "/new/version/claude".into());
        assert_eq!(
            super::super::instances::catalog(&[upgraded])[0].id,
            id("claude", "WSL1", "user")
        );
    }

    #[test]
    fn environment_detection_uses_the_same_rules_for_all_distribution_names() {
        let names = "Ubuntu\r\nclaude-us\r\nwsl-elves-us\r\n";
        let bytes: Vec<_> = names.encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert_eq!(wsl_names(&bytes), ["Ubuntu", "claude-us", "wsl-elves-us"]);
        for name in ["Ubuntu", "claude-us", "CLAUDE-US", "work.profile_2"] {
            assert!(valid_distribution_name(name));
            assert!(wsl_path(name, "/home/fixture/file").is_ok());
        }
        assert!(wsl_path("Ubuntu", "/home/user/../outside").is_err());
        // 仅比较本机内存样例，不启动 WSL、访问真实发行版或执行 CLI。
        let environments: Vec<_> = ["Ubuntu", "claude-us", "CLAUDE-US"]
            .into_iter()
            .map(|name| Environment {
                id: format!("wsl:{name}"),
                label: format!("WSL · {name}"),
                distribution: name.into(),
                user: "fixture-user".into(),
                home: "/home/fixture".into(),
                claude_executable: "/fixture/bin/claude".into(),
                executables: BTreeMap::from([("claude".into(), "/fixture/bin/claude".into())]),
                configured: false,
                error: None,
                codex_home: "/home/fixture/.codex".into(),
                claude_home: "/home/fixture/.claude".into(),
            })
            .collect();
        let instances = super::super::instances::catalog(&environments);
        assert_eq!(instances.len(), 3);
        assert!(instances.iter().all(|instance| instance.ready));
        // 此样例只检测到 WSL Claude，不应凭空要求出现本机 Codex 或替它声明执行能力。
        assert!(
            instances
                .iter()
                .all(|instance| instance.backend == "claude")
        );
        assert!(
            instances
                .iter()
                .filter(|instance| instance.backend == "claude")
                .all(|instance| instance.connection_modes == ["native"])
        );
        assert!(instances.iter().all(|instance| instance.status == "可接入"));
    }

    #[test]
    fn instruction_target_resolves_only_the_selected_instances_global_file() {
        let temporary = tempfile::tempdir().unwrap();
        let local = Environment {
            id: "local".into(),
            label: "本机".into(),
            distribution: String::new(),
            user: String::new(),
            home: temporary.path().to_string_lossy().into_owned(),
            claude_executable: String::new(),
            executables: BTreeMap::from([("codex".into(), "/fixture/bin/codex".into())]),
            configured: false,
            error: None,
            codex_home: temporary
                .path()
                .join("custom-codex-home")
                .to_string_lossy()
                .into_owned(),
            claude_home: temporary
                .path()
                .join("custom-claude-home")
                .to_string_lossy()
                .into_owned(),
        };
        let wsl = Environment {
            id: "wsl:fixture-wsl".into(),
            distribution: "fixture-wsl".into(),
            user: "fixture-user".into(),
            home: "/home/fixture".into(),
            executables: BTreeMap::from([
                ("claude".into(), "/fixture/bin/claude".into()),
                ("codex".into(), "/fixture/bin/codex".into()),
            ]),
            codex_home: "/home/fixture/custom-codex".into(),
            claude_home: "/home/fixture/custom-claude".into(),
            ..local.clone()
        };
        let environments = [local.clone(), wsl.clone()];
        let local_target =
            instruction_target(&environments, &json!({"instanceId":"codex:local"})).unwrap();
        assert_eq!(
            local_target,
            InstructionTarget::Local {
                path: PathBuf::from(&local.codex_home).join("AGENTS.md"),
                display: format!(
                    "{}/AGENTS.md",
                    local.codex_home.trim_end_matches(['/', '\\'])
                ),
            }
        );
        assert_eq!(
            harness_roots(&local, "codex").unwrap(),
            [
                PathBuf::from(&local.codex_home),
                temporary.path().join(".agents")
            ]
        );
        for (backend, home, name) in [
            ("claude", &wsl.claude_home, "CLAUDE.md"),
            ("codex", &wsl.codex_home, "AGENTS.md"),
        ] {
            let id = super::super::instances::id(backend, &wsl.distribution, &wsl.user);
            let target = instruction_target(&environments, &json!({"instanceId":id})).unwrap();
            assert_eq!(
                target,
                InstructionTarget::Wsl {
                    distribution: wsl.distribution.clone(),
                    user: wsl.user.clone(),
                    linux_path: format!("{home}/{name}"),
                    display: format!("{home}/{name}"),
                    host_path: wsl_path(&wsl.distribution, home).unwrap().join(name),
                }
            );
            assert_eq!(
                harness_roots(&wsl, backend).unwrap(),
                [
                    wsl_path(&wsl.distribution, home).unwrap(),
                    wsl_path(&wsl.distribution, "/home/fixture/.agents").unwrap()
                ]
            );
        }
        let uninstalled_local = Environment {
            executables: BTreeMap::new(),
            ..local.clone()
        };
        assert_eq!(
            instruction_target(&[uninstalled_local], &json!({"instanceId":"codex:local"}))
                .unwrap_err()
                .status_code(),
            404
        );
        for payload in [
            json!({"instanceId":"codex:local","scope":"project","projectId":"fixture"}),
            json!({"instanceId":"codex:local","projectId":"fixture"}),
            json!({"backend":"codex","environmentId":"local","scope":"global"}),
        ] {
            assert_eq!(
                instruction_target(&environments, &payload)
                    .unwrap_err()
                    .status_code(),
                400
            );
        }
        for id in ["claude:local", "codex:wsl:unknown"] {
            assert_eq!(
                instruction_target(&environments, &json!({"instanceId":id}))
                    .unwrap_err()
                    .status_code(),
                404
            );
        }
        // 本机检测到 Claude 可执行文件时，应解析本机 claude_home 下的 CLAUDE.md 且与 WSL 隔离。
        let mut local_with_claude = local.clone();
        local_with_claude.executables.insert(
            "claude".into(),
            "C:\\Users\\fixture\\.local\\bin\\claude.exe".into(),
        );
        let local_claude_target = instruction_target(
            &[local_with_claude.clone(), wsl.clone()],
            &json!({"instanceId":"claude:local"}),
        )
        .unwrap();
        assert_eq!(
            local_claude_target,
            InstructionTarget::Local {
                path: PathBuf::from(&local.claude_home).join("CLAUDE.md"),
                display: format!(
                    "{}/CLAUDE.md",
                    local.claude_home.trim_end_matches(['/', '\\'])
                ),
            }
        );
        assert_eq!(
            harness_roots(&local_with_claude, "claude").unwrap(),
            [
                PathBuf::from(&local.claude_home),
                temporary.path().join(".agents")
            ]
        );
        let unavailable = Environment {
            error: Some("模拟不可用".into()),
            ..local
        };
        assert_eq!(
            harness_roots(&unavailable, "codex")
                .unwrap_err()
                .status_code(),
            503
        );
        assert_eq!(
            instruction_target(&[unavailable], &json!({"instanceId":"codex:local"}))
                .unwrap_err()
                .status_code(),
            404
        );
    }

    #[tokio::test]
    async fn harness_file_roots_reject_unknown_or_mismatched_instances_before_probing() {
        for context in [
            json!({"backend":"unknown"}),
            json!({"backend":"codex","instanceId":"codex:wsl:other"}),
            json!({"backend":"claude","wslDistribution":"Other","wslUser":"fixture","instanceId":"claude:local"}),
            json!({"backend":"claude","wslDistribution":"../Other","wslUser":"fixture"}),
            json!({"backend":"claude","wslDistribution":"Other"}),
        ] {
            assert_eq!(
                harness_file_roots_with_policy(
                    &context,
                    crate::wsl_gateway::WakePolicy::AllowWake(
                        crate::wsl_gateway::WakeReason::UserExplicitWorkspaceRead,
                    ),
                )
                .await
                .unwrap_err()
                .status_code(),
                403
            );
        }
    }

    #[tokio::test]
    async fn harness_file_roots_allows_local_and_cached_wsl_engine_dirs_for_new_session_project_context()
     {
        let local_env = native_environment();
        let temp = tempfile::tempdir().unwrap();
        let wsl_env: Environment = serde_json::from_value(json!({
            "id": "wsl:fixture-distro",
            "label": "WSL · fixture-distro",
            "distribution": "fixture-distro",
            "user": "elves-test",
            "home": "/home/elves-test",
            "claudeExecutable": "/usr/local/bin/claude",
            "executables": {"claude": "/usr/local/bin/claude"},
            "configured": false,
            "error": null,
            "codexHome": "",
            "claudeHome": "/home/elves-test/.claude"
        }))
        .unwrap();
        fixture_environments(temp.path(), vec![wsl_env.clone()]).await;

        let roots = harness_file_roots_with_policy(
            &json!({"threadId": null, "projectId": "proj-1"}),
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserExplicitWorkspaceRead,
            ),
        )
        .await
        .unwrap();
        for backend in ["claude", "antigravity"] {
            for expected in harness_roots(&local_env, backend).unwrap() {
                assert!(
                    roots.contains(&expected),
                    "新建项目上下文应放行本机 {backend} 目录 {expected:?}，实际：{roots:?}"
                );
            }
            for expected in harness_roots(&wsl_env, backend).unwrap() {
                assert!(
                    roots.contains(&expected),
                    "新建项目上下文应放行已缓存 WSL {backend} 目录 {expected:?}，实际：{roots:?}"
                );
            }
        }
        TEST_ENVIRONMENTS
            .get_or_init(|| Mutex::new(BTreeMap::new()))
            .lock()
            .await
            .remove(temp.path());
    }

    #[test]
    fn instruction_revision_distinguishes_missing_empty_and_changed_files() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("AGENTS.md");
        let missing = read_instruction(&path).unwrap();
        assert!(!missing.1);
        std::fs::write(&path, "").unwrap();
        let empty = read_instruction(&path).unwrap();
        assert!(empty.1);
        assert_ne!(missing.2, empty.2);
        std::fs::write(&path, "中文指令\n").unwrap();
        assert_ne!(empty.2, read_instruction(&path).unwrap().2);
    }

    #[test]
    fn instruction_save_preserves_external_edits_and_creates_native_utf8_file() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(".claude/CLAUDE.md");
        let initial = read_instruction(&path).unwrap().2;
        save_instruction(&path, "原生中文指令\n", &initial).unwrap();
        let saved = read_instruction(&path).unwrap();
        assert_eq!(saved.0, "原生中文指令\n");
        std::fs::write(&path, "原生程序修改\n").unwrap();
        let error = save_instruction(&path, "旧网页草稿", &saved.2).unwrap_err();
        assert_eq!(error.downcast_ref::<ApiError>().unwrap().status_code(), 409);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "原生程序修改\n");
    }

    #[test]
    fn instruction_save_does_not_overwrite_editor_temporary_files() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("AGENTS.md");
        let editor_backup = path.with_extension("md.tmp");
        std::fs::write(&editor_backup, "编辑器未保存的工作").unwrap();
        let revision = read_instruction(&path).unwrap().2;
        save_instruction(&path, "新的原生指令\r\n", &revision).unwrap();
        assert_eq!(
            std::fs::read_to_string(&editor_backup).unwrap(),
            "编辑器未保存的工作"
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "新的原生指令\r\n");
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 2);
    }

    #[test]
    fn environment_detection_timeout_and_degraded_cache_ttl_cover_cold_wsl_startup() {
        assert!(
            DETECTION_TIMEOUT >= Duration::from_secs(20),
            "WSL2 冷启探测超时必须覆盖多发行版并发冷启动"
        );
        assert!(
            ENV_CACHE_DEGRADED_TTL < ENV_CACHE_FRESH_TTL
                && ENV_CACHE_DEGRADED_TTL <= Duration::from_secs(10),
            "当 wsl --list 本身失败时降级快照必须缩短 TTL，防止长期锁死新改名或刚就绪的 WSL"
        );
    }

    #[test]
    fn decide_wsl_probe_builds_cache_once_and_never_rewakes_cached_stopped_distribution() {
        let temp = tempfile::tempdir().unwrap();
        let cached_env = Environment {
            id: "wsl:wsl-elves-us".into(),
            label: "WSL · wsl-elves-us".into(),
            distribution: "wsl-elves-us".into(),
            user: "elves-test".into(),
            home: "/home/elves-test".into(),
            claude_executable: "/home/elves-test/.local/bin/claude".into(),
            executables: BTreeMap::from([
                ("claude".into(), "/home/elves-test/.local/bin/claude".into()),
                (
                    "antigravity".into(),
                    "/home/elves-test/.local/bin/agy".into(),
                ),
            ]),
            configured: false,
            error: None,
            codex_home: "/home/elves-test/.codex".into(),
            claude_home: "/home/elves-test/.claude".into(),
        };
        let empty_cli_env = Environment {
            id: "wsl:ubuntu-plain".into(),
            label: "WSL · ubuntu-plain".into(),
            distribution: "ubuntu-plain".into(),
            user: "ubuntu".into(),
            home: "/home/ubuntu".into(),
            claude_executable: String::new(),
            executables: BTreeMap::from([
                ("codex".into(), String::new()),
                ("claude".into(), String::new()),
                ("antigravity".into(), String::new()),
            ]),
            configured: false,
            error: None,
            codex_home: "/home/ubuntu/.codex".into(),
            claude_home: "/home/ubuntu/.claude".into(),
        };
        let failed_env = Environment {
            id: "wsl:wsl-broken".into(),
            label: "WSL · wsl-broken".into(),
            distribution: "wsl-broken".into(),
            user: String::new(),
            home: String::new(),
            claude_executable: String::new(),
            executables: BTreeMap::new(),
            configured: false,
            error: Some("环境检测超时".into()),
            codex_home: String::new(),
            claude_home: String::new(),
        };
        let cached_entry = PersistedWslEnvironment {
            env: cached_env.clone(),
            probed_user_mode: Some("default".into()),
        };
        let empty_cli_entry = PersistedWslEnvironment {
            env: empty_cli_env.clone(),
            probed_user_mode: Some("default".into()),
        };
        let failed_entry = PersistedWslEnvironment {
            env: failed_env.clone(),
            probed_user_mode: Some("default".into()),
        };
        save_persisted_wsl_environments(
            temp.path(),
            &[cached_entry.clone(), empty_cli_entry, failed_entry],
        );
        let persisted = load_persisted_wsl_environments(temp.path());
        assert_eq!(
            persisted.len(),
            2,
            "有效正缓存与无 CLI 负缓存均应持久化，探测失败的无效环境不得落盘"
        );
        let now = Instant::now();
        let running = vec!["opt046-probe-test".to_owned()];

        // 1) 已停止且命中磁盘持久缓存（正缓存与无 CLI 负缓存）的发行版：无论 force 真假均复用缓存，绝不唤醒。
        for force in [false, true] {
            match decide_wsl_probe(
                "wsl-elves-us",
                &running,
                None,
                persisted.get("wsl-elves-us"),
                &json!({}),
                force,
                now,
            ) {
                WslProbeDecision::Reuse(entry) => {
                    assert_eq!(entry.env.user, "elves-test");
                    assert!(entry.env.error.is_none());
                    assert_eq!(
                        entry.env.executables.get("antigravity").map(String::as_str),
                        Some("/home/elves-test/.local/bin/agy")
                    );
                }
                other => {
                    panic!("已停止发行版（force={force}）命中正缓存必须复用而非唤醒：{other:?}")
                }
            }
            assert!(
                matches!(
                    decide_wsl_probe(
                        "ubuntu-plain",
                        &running,
                        None,
                        persisted.get("ubuntu-plain"),
                        &json!({}),
                        force,
                        now,
                    ),
                    WslProbeDecision::Reuse(ref entry) if entry.env.error.is_none()
                ),
                "已停止发行版（force={force}）命中无 CLI 负缓存也必须复用而不重复唤醒"
            );
        }

        // 2) remote-claude-wsl.json 切换 configured.user 或取消显式用户时不得复用旧用户缓存。
        let switched_user_cfg = json!({"distribution": "wsl-elves-us", "user": "alice"});
        assert!(
            matches!(
                decide_wsl_probe(
                    "wsl-elves-us",
                    &running,
                    None,
                    persisted.get("wsl-elves-us"),
                    &switched_user_cfg,
                    false,
                    now,
                ),
                WslProbeDecision::ProbeNow
            ),
            "configured.user 变更后必须重探新用户，不能复用旧用户持久缓存"
        );
        let explicit_entry = PersistedWslEnvironment {
            env: Environment {
                user: "alice".into(),
                configured: true,
                ..cached_env.clone()
            },
            probed_user_mode: Some("explicit".into()),
        };
        assert!(
            matches!(
                decide_wsl_probe(
                    "wsl-elves-us",
                    &running,
                    None,
                    Some(&explicit_entry),
                    &json!({}),
                    false,
                    now,
                ),
                WslProbeDecision::ProbeNow
            ),
            "取消显式 configured.user 后不能继续把旧显式用户缓存当作默认用户复用"
        );
        let selected_default_user_cfg = json!({"distribution": "wsl-elves-us", "user": ""});
        assert!(
            matches!(
                decide_wsl_probe(
                    "wsl-elves-us",
                    &running,
                    None,
                    persisted.get("wsl-elves-us"),
                    &selected_default_user_cfg,
                    false,
                    now,
                ),
                WslProbeDecision::Reuse(ref entry) if entry.env.configured && entry.probed_user_mode.as_deref() == Some("default")
            ),
            "仅选中发行版而未指定显式用户时应直接复用默认用户缓存并保留 default 模式标记"
        );

        // 3) 已停止但尚未建档（升级首启 / 新导入 / 改名后的新发行版）：允许执行 1 次建档探测。
        for force in [false, true] {
            assert!(matches!(
                decide_wsl_probe(
                    "wsl-brand-new",
                    &running,
                    None,
                    None,
                    &json!({}),
                    force,
                    now
                ),
                WslProbeDecision::ProbeNow
            ));
        }

        // 4) 已停止且首次冷启探测失败的发行版：后台刷新（force=false）永不自动重试；
        //    force=true 在退避冷却期内仍不重试，超过退避期后允许再试。
        let failed_stopped_rec = WslProbeRecord {
            target_user: None,
            last_valid: None,
            latest: failed_env.clone(),
            probed_at: Some(now),
            failures: 1,
            next_retry_at: Some(now + Duration::from_secs(30)),
        };
        assert!(matches!(
            decide_wsl_probe(
                "wsl-broken",
                &running,
                Some(&failed_stopped_rec),
                None,
                &json!({}),
                false,
                now + Duration::from_secs(600),
            ),
            WslProbeDecision::Reuse(ref entry) if entry.env.error.as_deref() == Some("环境检测超时")
        ));
        assert!(matches!(
            decide_wsl_probe(
                "wsl-broken",
                &running,
                Some(&failed_stopped_rec),
                None,
                &json!({}),
                true,
                now + Duration::from_secs(10),
            ),
            WslProbeDecision::Reuse(_)
        ));
        assert!(matches!(
            decide_wsl_probe(
                "wsl-broken",
                &running,
                Some(&failed_stopped_rec),
                None,
                &json!({}),
                true,
                now + Duration::from_secs(30),
            ),
            WslProbeDecision::ProbeNow
        ));

        // 5) 正在运行的发行版：5 分钟热态复用；独立退避期内复用历史有效值；force=true 立即重探；
        //    切换 configured.user 时即使在 5 分钟热复用期内也立即重探。
        crate::wsl_gateway::record_foreground_activity("opt046-probe-test");
        let fresh_rec = WslProbeRecord {
            target_user: None,
            last_valid: Some(cached_entry.clone()),
            latest: cached_env.clone(),
            probed_at: Some(now),
            failures: 0,
            next_retry_at: None,
        };
        assert!(matches!(
            decide_wsl_probe(
                "opt046-probe-test",
                &running,
                Some(&fresh_rec),
                None,
                &json!({}),
                false,
                now
            ),
            WslProbeDecision::Reuse(_)
        ));
        assert!(matches!(
            decide_wsl_probe(
                "opt046-probe-test",
                &running,
                Some(&fresh_rec),
                None,
                &json!({"distribution": "opt046-probe-test", "user": "alice"}),
                false,
                now,
            ),
            WslProbeDecision::ProbeNow
        ));
        assert!(matches!(
            decide_wsl_probe(
                "opt046-probe-test",
                &running,
                Some(&fresh_rec),
                None,
                &json!({}),
                true,
                now
            ),
            WslProbeDecision::ProbeNow
        ));
        let backed_off = WslProbeRecord {
            target_user: None,
            last_valid: Some(cached_entry),
            latest: Environment {
                distribution: "opt046-probe-test".into(),
                ..failed_env
            },
            probed_at: Some(now),
            failures: 2,
            next_retry_at: Some(now + Duration::from_secs(60)),
        };
        match decide_wsl_probe(
            "opt046-probe-test",
            &running,
            Some(&backed_off),
            None,
            &json!({}),
            false,
            now,
        ) {
            WslProbeDecision::Reuse(entry) => assert!(
                entry.env.error.is_none(),
                "单发行版退避期间应平滑回退上次有效缓存"
            ),
            other => panic!("退避期内不得立即重探：{other:?}"),
        }
        assert_eq!(
            wsl_exponential_backoff(1, WSL_PROBE_BACKOFF_BASE, WSL_PROBE_BACKOFF_MAX),
            Duration::from_secs(30)
        );
        assert_eq!(
            wsl_exponential_backoff(2, WSL_PROBE_BACKOFF_BASE, WSL_PROBE_BACKOFF_MAX),
            Duration::from_secs(60)
        );
        // 决策 1A：Running WSL 连续前台空闲满 5 分钟时，常规后台刷新复用缓存，仅 force=true 允许重探。
        let idle_distro = "opt046-idle-wsl-probe";
        crate::wsl_gateway::wake_policy::set_foreground_idle_for_test(
            idle_distro,
            QUOTA_IDLE_PAUSE_THRESHOLD + Duration::from_secs(60),
        );
        let idle_running = vec![idle_distro.into()];
        let idle_stale = WslProbeRecord {
            probed_at: Some(now - RUNNING_WSL_REPROBE_TTL - Duration::from_secs(5)),
            ..fresh_rec
        };
        assert!(matches!(
            decide_wsl_probe(
                idle_distro,
                &idle_running,
                Some(&idle_stale),
                None,
                &json!({}),
                false,
                now
            ),
            WslProbeDecision::Reuse(_)
        ));
        assert!(matches!(
            decide_wsl_probe(
                idle_distro,
                &idle_running,
                Some(&idle_stale),
                None,
                &json!({}),
                true,
                now
            ),
            WslProbeDecision::ProbeNow
        ));
        assert_eq!(
            wsl_exponential_backoff(10, WSL_PROBE_BACKOFF_BASE, WSL_PROBE_BACKOFF_MAX),
            WSL_PROBE_BACKOFF_MAX
        );
    }

    #[tokio::test]
    async fn probe_all_environments_skips_stale_seq_without_overwriting_newer_cache() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().to_path_buf();
        let newer_env = Environment {
            id: "wsl:wsl-elves-us".into(),
            label: "WSL · wsl-elves-us".into(),
            distribution: "wsl-elves-us".into(),
            user: "elves-test".into(),
            home: "/home/elves-test".into(),
            claude_executable: "/home/elves-test/.local/bin/claude".into(),
            executables: BTreeMap::from([(
                "claude".into(),
                "/home/elves-test/.local/bin/claude".into(),
            )]),
            configured: true,
            error: None,
            codex_home: "/home/elves-test/.codex".into(),
            claude_home: "/home/elves-test/.claude".into(),
        };
        let newer_entry = PersistedWslEnvironment {
            env: newer_env.clone(),
            probed_user_mode: Some("explicit".into()),
        };
        save_persisted_wsl_environments(&dir, &[newer_entry]);
        let newer_snap = Arc::new(EnvSnapshot {
            seq: 10,
            detected_at: Instant::now(),
            degraded: false,
            values: vec![newer_env.clone()],
        });
        ENVIRONMENTS
            .get_or_init(|| std::sync::RwLock::new(HashMap::new()))
            .write()
            .unwrap()
            .insert(dir.clone(), newer_snap);

        let returned = probe_all_environments(dir.clone(), 5, false).await;
        assert_eq!(
            returned.seq, 10,
            "旧 seq 任务拿到目录锁后必须直接返回最新快照，不得执行过期探测"
        );
        assert_eq!(returned.values.len(), 1);
        assert_eq!(returned.values[0].distribution, "wsl-elves-us");
        let persisted = load_persisted_wsl_environments(&dir);
        assert!(
            persisted.contains_key("wsl-elves-us"),
            "旧 seq 任务不得覆写或清空新任务已持久化的 WSL 缓存"
        );
        ENVIRONMENTS
            .get_or_init(|| std::sync::RwLock::new(HashMap::new()))
            .write()
            .unwrap()
            .remove(&dir);
    }

    #[tokio::test]
    async fn opt046_1c2_instructions_passive_read_blocks_stopped_wsl_without_wake_and_preserves_symlink_403()
     {
        let (_dir, auth) = crate::tests::harness_fixture().await;
        let state = WebState {
            desktop: true,
            controller: auth.controller.clone(),
            settings: super::super::RemoteAccessSettings::default(),
        };
        let distro = "opt046-1c2-instr-stopped";
        let _stopped =
            crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
        fixture_environments(
            &auth.controller.state_dir,
            vec![test_wsl_environment(distro)],
        )
        .await;

        let before = crate::wsl_gateway::metrics_snapshot();
        for backend in ["claude", "antigravity"] {
            let inst_id = super::super::instances::id(backend, distro, "elves-test");
            let err = instructions_read_value(
                &state,
                auth.device.clone(),
                json!({ "instanceId": inst_id }),
            )
            .await
            .expect_err("Stopped WSL 被动读取指令文件必须拦截返回离线错");
            assert_eq!(
                err.status_code(),
                503,
                "Stopped WSL 被动读取 CLAUDE.md/GEMINI.md 应返回 503 离线提示，实际：{err:?}"
            );
        }
        let after = crate::wsl_gateway::metrics_snapshot();
        assert!(
            after.blocked_stopped_count >= before.blocked_stopped_count + 2,
            "Stopped WSL 被动读取必须命中 wsl_gateway RequireRunning 计数"
        );

        TEST_ENVIRONMENTS
            .get_or_init(|| Mutex::new(BTreeMap::new()))
            .lock()
            .await
            .remove(&auth.controller.state_dir);

        // 同步验证 L1836 拒绝符号链接/重解析点返回 403 契约保持不变；
        // Windows 宿主机缺乏 SeCreateSymbolicLinkPrivilege 时回退免特权 NTFS 目录联接（mklink /J），确保断言真实执行而非静默跳过。
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("real.md");
        std::fs::write(&target, "secret").unwrap();
        let link = temp.path().join("CLAUDE.md");
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&target, &link).is_ok();
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&target, &link).is_ok();
        if linked {
            let err = read_instruction(&link).unwrap_err();
            assert_eq!(err.status_code(), 403, "符号链接指令文件必须继续返回 403");
        } else {
            let real_dir = temp.path().join("real_dir");
            std::fs::create_dir_all(&real_dir).unwrap();
            let junction = temp.path().join("GEMINI.md");
            crate::antigravity::local_store::create_test_dir_link(&junction, &real_dir);
            let err = read_instruction(&junction).unwrap_err();
            assert_eq!(
                err.status_code(),
                403,
                "重解析点/目录联接指令目标必须严格返回 403"
            );
        }
    }

    #[tokio::test]
    async fn opt046_1c3_wsl_time_zone_cache_reuses_15_min_entry_and_blocks_stopped_when_expired() {
        let distro = "opt046-1c3-tz-cache";
        let user = "elves-test";
        let _stopped =
            crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);

        // 1) 15 分钟有效期内直接命中内存缓存，返回缓存值（若未命中缓存则会被 Stopped 门控拦截返回 None）。
        seed_wsl_time_zone_cache_for_test(
            distro,
            user,
            Some("Asia/Shanghai".into()),
            Duration::from_secs(600),
        );
        assert_eq!(
            wsl_time_zone_cached(distro, user).await.as_deref(),
            Some("Asia/Shanghai")
        );

        // 2) 超过 15 分钟缓存失效后重新探测：Stopped WSL 走 RequireRunning 零唤醒拦截并返回 None。
        let before_expired = crate::wsl_gateway::metrics_snapshot();
        seed_wsl_time_zone_cache_for_test(
            distro,
            user,
            Some("Asia/Shanghai".into()),
            WSL_TIMEZONE_CACHE_TTL + Duration::from_secs(5),
        );
        assert_eq!(wsl_time_zone_cached(distro, user).await, None);
        let after_miss = crate::wsl_gateway::metrics_snapshot();
        assert!(after_miss.blocked_stopped_count > before_expired.blocked_stopped_count);

        clear_wsl_time_zone_cache_for_test(distro, user);
    }

    #[test]
    fn opt046_2b4_wsl_instruction_sidecar_error_mapping_covers_403_409_413_422_503() {
        use crate::wsl_gateway::WslStoppedError;
        use crate::wsl_sidecar::SidecarError;

        let cases: Vec<(SidecarError, bool, u16)> = vec![
            (
                SidecarError::Forbidden {
                    code: "ESYMLINK".into(),
                    message: "符号链接已拒绝".into(),
                },
                false,
                403,
            ),
            (
                SidecarError::Conflict {
                    code: "ECONFLICT".into(),
                    message: "修订冲突".into(),
                },
                true,
                409,
            ),
            (
                SidecarError::PayloadTooLarge {
                    code: "ETOOLARGE".into(),
                    message: "文件过大".into(),
                },
                false,
                413,
            ),
            (
                SidecarError::StdoutLimitExceeded { limit: 128 * 1024 },
                false,
                413,
            ),
            (
                SidecarError::InvalidEncoding {
                    code: "EENCODING".into(),
                    message: "非 UTF-8".into(),
                },
                false,
                422,
            ),
            (
                SidecarError::WslStopped(WslStoppedError::new("opt046-stopped")),
                false,
                503,
            ),
            (
                SidecarError::ColdPassiveSkipped {
                    distro: "opt046-cold".into(),
                },
                false,
                503,
            ),
            (SidecarError::Timeout(Duration::from_secs(15)), true, 503),
            (
                SidecarError::Io(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "pipe broken",
                )),
                true,
                503,
            ),
            (
                SidecarError::Remote {
                    code: "EFORBIDDEN".into(),
                    message: "refused".into(),
                    not_sent: true,
                    http_status: Some(403),
                },
                true,
                403,
            ),
        ];
        for (err, writing, expected_status) in cases {
            let api = map_wsl_instruction_sidecar_error(err, writing);
            assert_eq!(api.status_code(), expected_status);
        }
    }
}
