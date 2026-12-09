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
// WSL2 首次冷启内核及并发拉起多个停止中的发行版时，单个发行版冷启即可达 4～5 秒；
// 放宽探测上限至 20 秒避免启动高峰误杀新发行版（热态仅约 200ms，不增加正常路径耗时）。
const DETECTION_TIMEOUT: Duration = Duration::from_secs(20);
const RUNNING_WSL_TIMEOUT: Duration = Duration::from_secs(8);
// 用户要求（2026-12-09）：共享运行中 WSL 发行版列表缓存（5s + singleflight），
// 让同一次侧栏刷新中的 Antigravity / Claude 发现、外部占用与环境探测共用一份状态快照，
// 既不反复拉起 `wsl.exe --list --running --quiet`，也绝不唤醒已停止的 WSL 发行版。
const RUNNING_WSL_CACHE_TTL: Duration = Duration::from_secs(5);
// 运行中且已成功探测的 WSL 静态元数据（home/user/CLI 路径）在后台非强制刷新时 5 分钟内直接复用，
// 避免每 60 秒对运行中发行版重复拉起 `sh -c`。
const RUNNING_WSL_REPROBE_TTL: Duration = Duration::from_secs(5 * 60);
const WSL_PROBE_BACKOFF_BASE: Duration = Duration::from_secs(30);
const WSL_PROBE_BACKOFF_MAX: Duration = Duration::from_secs(5 * 60);
const WSL_ENV_CACHE_FILE: &str = "wsl-environments-cache.json";
pub(super) const WSL_STOPPED_UNPROBED_ERROR: &str = "WSL 发行版未运行，启动后将自动识别";
const ENV_CACHE_FRESH_TTL: Duration = Duration::from_secs(60);
// 仅当 `wsl --list` 列表命令本身失败/超时时缩短缓存 TTL 为 5 秒；
// 单个 WSL 发行版探测超时改由按发行版独立指数退避吸收，避免引发全局 5 秒雪崩冷启。
const ENV_CACHE_DEGRADED_TTL: Duration = Duration::from_secs(5);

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

#[derive(Clone)]
struct RunningWslCacheEntry {
    checked_at: Instant,
    distributions: Arc<Vec<String>>,
}

#[derive(Clone)]
struct WslProbeRecord {
    /// 最近一次有效（`error.is_none()` 且 `home` 非空）的环境快照，用于发行版停止或临时退避时兜底复用。
    last_valid: Option<Environment>,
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
    Reuse(Environment),
    StoppedUnknown,
}

struct EnvRefreshGuard {
    directory: PathBuf,
    seq: u64,
}

impl Drop for EnvRefreshGuard {
    fn drop(&mut self) {
        if let Some(inflight) = ENV_REFRESH_INFLIGHT.get()
            && let Ok(mut guard) = inflight.lock()
            && guard.get(&self.directory).is_some_and(|entry| entry.seq == self.seq)
        {
            guard.remove(&self.directory);
        }
    }
}

struct RunningWslInflightGuard;

impl Drop for RunningWslInflightGuard {
    fn drop(&mut self) {
        if let Some(inflight) = RUNNING_WSL_INFLIGHT.get()
            && let Ok(mut guard) = inflight.lock()
        {
            *guard = None;
        }
    }
}

static ENV_REFRESH_SEQ: AtomicU64 = AtomicU64::new(1);
static ENVIRONMENTS: OnceLock<std::sync::RwLock<HashMap<PathBuf, Arc<EnvSnapshot>>>> =
    OnceLock::new();
static ENV_REFRESH_INFLIGHT: OnceLock<std::sync::Mutex<HashMap<PathBuf, InflightEnvRefresh>>> =
    OnceLock::new();
static RUNNING_WSL_CACHE: OnceLock<std::sync::RwLock<Option<RunningWslCacheEntry>>> =
    OnceLock::new();
static RUNNING_WSL_INFLIGHT: OnceLock<
    std::sync::Mutex<Option<tokio::sync::watch::Receiver<Option<Arc<Vec<String>>>>>>,
> = OnceLock::new();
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
                        && (kind.id != "codex"
                            || !crate::cli_wrapper::is_desktop_codex_path(path))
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
        claude_home: std::env::var("CLAUDE_CONFIG_DIR")
            .ok()
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| home.join(".claude").to_string_lossy().into_owned()),
    }
}

async fn output_with_options(
    mut command: Command,
    timeout: Duration,
    diagnostic_target: Option<&str>,
) -> Result<Vec<u8>, ApiError> {
    let started = Instant::now();
    command.stdin(Stdio::null()).kill_on_drop(true);
    if diagnostic_target.is_none() {
        command.stderr(Stdio::null());
    }
    crate::process::apply_hidden_tokio_flags(&mut command);
    let output = match tokio::time::timeout(timeout, command.output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(error)) => {
            if let Some(target) = diagnostic_target {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "harness.environment_probe_failed",
                    json!({
                        "target": target,
                        "reason": "spawn_failed",
                        "elapsedMs": started.elapsed().as_millis() as u64,
                        "error": error.to_string(),
                    }),
                );
            }
            return Err(ApiError::new(503, "无法读取运行环境"));
        }
        Err(_) => {
            if let Some(target) = diagnostic_target {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "harness.environment_probe_failed",
                    json!({
                        "target": target,
                        "reason": "timeout",
                        "timeoutMs": timeout.as_millis() as u64,
                        "elapsedMs": started.elapsed().as_millis() as u64,
                    }),
                );
            }
            return Err(ApiError::new(504, "环境检测超时"));
        }
    };
    if !output.status.success() || output.stdout.len() > 64 * 1024 {
        if let Some(target) = diagnostic_target {
            let stderr_preview: String = String::from_utf8_lossy(&output.stderr)
                .trim()
                .chars()
                .take(240)
                .collect();
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "harness.environment_probe_failed",
                json!({
                    "target": target,
                    "reason": if output.stdout.len() > 64 * 1024 { "stdout_too_large" } else { "non_zero_exit" },
                    "statusCode": output.status.code(),
                    "elapsedMs": started.elapsed().as_millis() as u64,
                    "stderr": stderr_preview,
                }),
            );
        }
        return Err(ApiError::new(503, "环境检测未成功"));
    }
    Ok(output.stdout)
}

pub(super) async fn output(command: Command) -> Result<Vec<u8>, ApiError> {
    output_with_options(command, DETECTION_TIMEOUT, None).await
}

async fn query_running_wsl_distributions_raw() -> Vec<String> {
    if !cfg!(windows) {
        return Vec::new();
    }
    let mut command = crate::process::hidden_tokio_command("wsl.exe");
    command.args(["--list", "--running", "--quiet"]);
    output_with_options(command, RUNNING_WSL_TIMEOUT, None)
        .await
        .map(|bytes| wsl_names(&bytes))
        .unwrap_or_default()
}

fn update_running_wsl_cache(distributions: Vec<String>) -> Arc<Vec<String>> {
    let shared = Arc::new(distributions);
    let cache = RUNNING_WSL_CACHE.get_or_init(|| std::sync::RwLock::new(None));
    *cache.write().unwrap_or_else(|e| e.into_inner()) = Some(RunningWslCacheEntry {
        checked_at: Instant::now(),
        distributions: shared.clone(),
    });
    shared
}

/// 判断指定发行版名称是否出现在给定的运行中 WSL 列表内（大小写不敏感）。
pub(super) fn distribution_in_running_list(distribution: &str, running: &[String]) -> bool {
    !distribution.is_empty()
        && running
            .iter()
            .any(|name| name.eq_ignore_ascii_case(distribution))
}

/// 直接刷新一次运行中 WSL 发行版列表并回写 5s 共享缓存；不启动任何已停止发行版。
async fn running_wsl_distributions_fresh() -> Vec<String> {
    let list = query_running_wsl_distributions_raw().await;
    update_running_wsl_cache(list).as_ref().clone()
}

/// 当前已在运行的 WSL 发行版名称（5s 内存缓存 + singleflight 去重，不唤醒未运行发行版）；
/// 供后台只读发现、外部占用探测、环境探测及自动更新门禁共用。
/// 读取失败（含没有任何发行版在运行时 `wsl.exe` 的非零退出）一律按都未运行处理。
pub(super) async fn running_wsl_distributions() -> Vec<String> {
    if !cfg!(windows) {
        return Vec::new();
    }
    if let Some(entry) = RUNNING_WSL_CACHE
        .get_or_init(|| std::sync::RwLock::new(None))
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        && entry.checked_at.elapsed() < RUNNING_WSL_CACHE_TTL
    {
        return entry.distributions.as_ref().clone();
    }
    for _ in 0..2 {
        let mut rx = {
            let inflight = RUNNING_WSL_INFLIGHT.get_or_init(|| std::sync::Mutex::new(None));
            let mut guard = inflight.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.as_ref() {
                existing.clone()
            } else {
                let (tx, rx) = tokio::sync::watch::channel(None);
                *guard = Some(rx.clone());
                drop(guard);
                tokio::spawn(async move {
                    let _guard = RunningWslInflightGuard;
                    let shared = update_running_wsl_cache(query_running_wsl_distributions_raw().await);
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

/// 被动后台 WSL 门禁：检查目标发行版当前是否处于 `Running` 状态（命中 5s 共享缓存）。
pub(super) async fn is_wsl_distribution_running(distribution: &str) -> bool {
    if distribution.is_empty() || !cfg!(windows) {
        return false;
    }
    let running = running_wsl_distributions().await;
    distribution_in_running_list(distribution, &running)
}

fn wsl_names(bytes: &[u8]) -> Vec<String> {
    let text = if bytes.contains(&0) {
        let units: Vec<_> = bytes
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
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

async fn probe_wsl(distribution: String, configured: &Value) -> Environment {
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
    let mut command = crate::process::hidden_tokio_command("wsl.exe");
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
    match output_with_options(command, DETECTION_TIMEOUT, Some(&target_label)).await {
        Ok(bytes) => {
            let text = String::from_utf8_lossy(&bytes);
            let fields: Vec<_> = text.lines().collect();
            if fields.len() >= 5 + super::instances::TYPES.len() && fields[0].starts_with('/') {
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
            } else {
                environment.error = Some("无法识别该环境的用户目录".into());
            }
        }
        Err(error) => environment.error = Some(error.message),
    }
    environment
}

// 额度读取只复用已经确认的 WSL Home，不为读账号配置触发全机发行版或 CLI 探测。
pub(super) async fn cached_user_home(directory: &Path, distribution: &str, user: &str) -> Option<String> {
    let snap = ENVIRONMENTS
        .get()?
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(directory)?
        .clone();
    snap.values
        .iter()
        .find(|e| {
            e.error.is_none()
                && e.distribution.eq_ignore_ascii_case(distribution)
                && e.user == user
        })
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

fn load_persisted_wsl_environments(directory: &Path) -> HashMap<String, Environment> {
    let path = directory.join(WSL_ENV_CACHE_FILE);
    let Ok(bytes) = std::fs::read(&path) else {
        return HashMap::new();
    };
    let Ok(items) = serde_json::from_slice::<Vec<Environment>>(&bytes) else {
        return HashMap::new();
    };
    items
        .into_iter()
        .filter(is_valid_wsl_env_cache_entry)
        .map(|env| (env.distribution.to_ascii_lowercase(), env))
        .collect()
}

fn save_persisted_wsl_environments(directory: &Path, values: &[Environment]) {
    let mut valid: Vec<&Environment> = values
        .iter()
        .filter(|env| is_valid_wsl_env_cache_entry(env))
        .collect();
    valid.sort_by(|a, b| a.distribution.to_ascii_lowercase().cmp(&b.distribution.to_ascii_lowercase()));
    let Ok(serialized) = serde_json::to_vec(&valid) else {
        return;
    };
    let path = directory.join(WSL_ENV_CACHE_FILE);
    if std::fs::read(&path).is_ok_and(|existing| existing == serialized) {
        return;
    }
    let _ = crate::settings::atomic_write(&path, &serialized);
}

fn wsl_probe_backoff(failures: u32) -> Duration {
    let shift = failures.saturating_sub(1).min(4);
    let multiplier = 1u64 << shift;
    Duration::from_secs(
        WSL_PROBE_BACKOFF_BASE
            .as_secs()
            .saturating_mul(multiplier)
            .min(WSL_PROBE_BACKOFF_MAX.as_secs()),
    )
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

fn stopped_unknown_environment(distribution: &str, configured: &Value) -> Environment {
    let selected = configured["distribution"]
        .as_str()
        .is_some_and(|name| name.eq_ignore_ascii_case(distribution));
    Environment {
        id: format!("wsl:{distribution}"),
        label: format!("WSL · {distribution}"),
        distribution: distribution.to_owned(),
        user: String::new(),
        home: String::new(),
        claude_executable: String::new(),
        executables: BTreeMap::new(),
        configured: selected,
        error: Some(WSL_STOPPED_UNPROBED_ERROR.into()),
        codex_home: String::new(),
        claude_home: String::new(),
    }
}

/// 决定单个已安装 WSL 发行版在本轮环境扫描中应立即探测、复用缓存，还是返回未运行占位：
/// - 处于 `Stopped` 状态的发行版一律绝不执行 `probe_wsl`（避免唤醒未运行发行版触发 VHDX 反复挂载/读盘），
///   优先复用内存或磁盘持久化的上次有效元数据；
/// - 处于 `Running` 状态的发行版在 `force=true` 时立即重探，常规刷新遵循 5 分钟热复用与按发行版独立指数退避。
fn decide_wsl_probe(
    distribution: &str,
    running: &[String],
    record: Option<&WslProbeRecord>,
    persisted: Option<&Environment>,
    configured: &Value,
    force: bool,
    now: Instant,
) -> WslProbeDecision {
    let best_valid = record
        .and_then(|r| r.last_valid.as_ref())
        .or(persisted)
        .filter(|env| is_valid_wsl_env_cache_entry(env));
    if !distribution_in_running_list(distribution, running) {
        return match best_valid {
            Some(env) => WslProbeDecision::Reuse(normalize_reused_wsl_environment(
                env.clone(),
                distribution,
                configured,
            )),
            None => WslProbeDecision::StoppedUnknown,
        };
    }
    if force {
        return WslProbeDecision::ProbeNow;
    }
    if let Some(rec) = record {
        if rec.next_retry_at.is_some_and(|until| now < until) {
            let env = best_valid.unwrap_or(&rec.latest).clone();
            return WslProbeDecision::Reuse(normalize_reused_wsl_environment(
                env,
                distribution,
                configured,
            ));
        }
        if rec.latest.error.is_none()
            && is_valid_wsl_env_cache_entry(&rec.latest)
            && rec
                .probed_at
                .is_some_and(|at| now.saturating_duration_since(at) < RUNNING_WSL_REPROBE_TTL)
        {
            return WslProbeDecision::Reuse(normalize_reused_wsl_environment(
                rec.latest.clone(),
                distribution,
                configured,
            ));
        }
    }
    WslProbeDecision::ProbeNow
}

async fn probe_all_environments(directory: PathBuf, seq: u64, force: bool) -> Arc<EnvSnapshot> {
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
        let mut command = crate::process::hidden_tokio_command("wsl.exe");
        command.args(["--list", "--quiet"]);
        let (list_result, running_names) = tokio::join!(
            output_with_options(command, DETECTION_TIMEOUT, Some("wsl:list")),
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
                let mut wsl_slots: Vec<Option<Environment>> = Vec::with_capacity(installed_names.len());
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
                        WslProbeDecision::Reuse(env) => {
                            wsl_slots.push(Some(env));
                        }
                        WslProbeDecision::StoppedUnknown => {
                            wsl_slots.push(Some(stopped_unknown_environment(name, &configured)));
                        }
                    }
                }
                let probed_results = stream::iter(to_probe.into_iter().map(|(index, name)| {
                    let configured = configured.clone();
                    async move { (index, name.clone(), probe_wsl(name, &configured).await) }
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
                        let prev_valid = dir_records
                            .get(&key)
                            .and_then(|rec| rec.last_valid.clone())
                            .or_else(|| persisted.get(&key).cloned())
                            .filter(is_valid_wsl_env_cache_entry);
                        let (resolved, next_record) = if probed_env.error.is_none()
                            && is_valid_wsl_env_cache_entry(&probed_env)
                        {
                            let rec = WslProbeRecord {
                                last_valid: Some(probed_env.clone()),
                                latest: probed_env.clone(),
                                probed_at: Some(probe_finished_at),
                                failures: 0,
                                next_retry_at: None,
                            };
                            (probed_env, rec)
                        } else {
                            // 单个运行中发行版探测失败/超时时按发行版独立指数退避（不触发全局 5s 降级），
                            // 若有历史有效元数据则继续平滑返回，避免偶发抖动打断现有实例路由。
                            let prev_failures =
                                dir_records.get(&key).map_or(0, |rec| rec.failures);
                            let failures = prev_failures.saturating_add(1);
                            let retry_after = wsl_probe_backoff(failures);
                            let fallback = prev_valid
                                .as_ref()
                                .map(|env| {
                                    normalize_reused_wsl_environment(
                                        env.clone(),
                                        &name,
                                        &configured,
                                    )
                                })
                                .unwrap_or_else(|| probed_env.clone());
                            let rec = WslProbeRecord {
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
                values.extend(wsl_slots.into_iter().flatten());
                let dir_for_save = directory.clone();
                let values_for_save = values.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    save_persisted_wsl_environments(&dir_for_save, &values_for_save);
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
    if !force
        && let Some(snap) = cached
    {
        let ttl = if snap.degraded {
            ENV_CACHE_DEGRADED_TTL
        } else {
            ENV_CACHE_FRESH_TTL
        };
        if snap.detected_at.elapsed() >= ttl {
            // SWR（Stale-While-Revalidate）：TTL 过期后立即返回旧快照并在后台单飞刷新；
            // 后台刷新只探测当前处于 Running 状态的 WSL，绝不唤醒已停止发行版。
            let _ = start_or_join_env_refresh(directory, None, false);
        }
        return snap.values.clone();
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

pub(super) async fn environments_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    let authorization = state.controller.authorization(device.clone(), None);
    let values = detect(&state.controller.state_dir, payload["force"] == true).await;
    // 用户要求已检测到的 Claude 实例在未配置回顾时默认关闭；检测函数本身仍只读，
    // 默认值写入在设备授权下单独执行，并保留用户已显式选择的值及只读访问边界。
    let recap_authorization = state
        .controller
        .authorization(device, Some("initializeClaudeRecap"));
    let recap_defaults = super::permissions::initialize_claude_recaps(
        &values,
        &recap_authorization,
        state.settings.read_only,
    )
    .await;
    let mut instances = super::instances::catalog(&values);
    state
        .controller
        .claude
        .add_known_instances(&values, &mut instances)
        .await;
    state
        .controller
        .antigravity
        .add_known_instances(&values, &mut instances)
        .await;
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    Ok(json!({"ok":true,"environments":values,"types":super::instances::TYPES,"instances":instances,
        "claudeRecapDefaults":recap_defaults}))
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

pub(super) fn wsl_distribution(path: &Path) -> Option<String> {
    let text = path.to_string_lossy().replace('\\', "/");
    let text = text
        .strip_prefix("//?/UNC/")
        .map(|value| format!("//{value}"))
        .unwrap_or(text);
    let mut parts = text.strip_prefix("//")?.split('/');
    let host = parts.next()?;
    if !["wsl.localhost", "wsl$"]
        .iter()
        .any(|value| host.eq_ignore_ascii_case(value))
    {
        return None;
    }
    let distribution = parts.next()?;
    valid_distribution_name(distribution).then(|| distribution.to_owned())
}

pub(super) async fn harness_file_roots(context: &Value) -> Result<Vec<PathBuf>, ApiError> {
    // 用户要求文件访问覆盖当前 harness 的配置、指令、Skill 和插件；
    // 目录只由服务端确认的实例推导，不能接受客户端指定用户目录或借用另一实例。
    let backend = context["backend"].as_str().unwrap_or("codex");
    let environment = match backend {
        "codex"
            if context["instanceId"]
                .as_str()
                .is_none_or(|id| id == "codex:local") =>
        {
            native_environment()
        }
        "claude" => {
            let distribution = context["wslDistribution"]
                .as_str()
                .filter(|name| valid_distribution_name(name));
            if let Some(distribution) = distribution {
                let user = context["wslUser"]
                    .as_str()
                    .filter(|user| !user.is_empty())
                    .ok_or_else(|| ApiError::new(403, "无法确认会话所属的 WSL 用户"))?;
                if context["instanceId"] != super::instances::id("claude", distribution, user) {
                    return Err(ApiError::new(403, "会话实例身份已变化，请重新打开会话"));
                }
                probe_wsl(
                    distribution.to_owned(),
                    &json!({"distribution":distribution,"user":user}),
                )
                .await
            } else if context["instanceId"].as_str() == Some("claude:local") {
                native_environment()
            } else {
                return Err(ApiError::new(403, "无法确认会话所属的 Claude 实例"));
            }
        }
        "antigravity" => {
            let distribution = context["wslDistribution"]
                .as_str()
                .filter(|name| valid_distribution_name(name));
            if let Some(distribution) = distribution {
                let user = context["wslUser"]
                    .as_str()
                    .filter(|user| !user.is_empty())
                    .ok_or_else(|| ApiError::new(403, "无法确认会话所属的 WSL 用户"))?;
                if context["instanceId"] != super::instances::id("antigravity", distribution, user)
                {
                    return Err(ApiError::new(403, "会话实例身份已变化，请重新打开会话"));
                }
                probe_wsl(
                    distribution.to_owned(),
                    &json!({"distribution":distribution,"user":user}),
                )
                .await
            } else {
                native_environment()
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

fn instruction_target(
    environments: &[Environment],
    payload: &Value,
) -> Result<(PathBuf, String), ApiError> {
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
    let root = if environment.distribution.is_empty() {
        PathBuf::from(home)
    } else {
        wsl_path(&environment.distribution, home)?
    };
    if !root.is_absolute() || root.as_os_str().is_empty() {
        return Err(ApiError::new(400, "指令目录不是绝对路径"));
    }
    Ok((root.join(name), display))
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
    let revision = super::hash(&format!(
        "{}:{}",
        exists,
        super::hash(&String::from_utf8_lossy(&bytes))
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
    let temporary = parent.join(format!(
        ".elves-instructions-{}.tmp",
        uuid::Uuid::new_v4()
    ));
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
    let mut authorization = state.controller.authorization(device, None);
    if writing {
        authorization.write_action = Some("saveInstructions".into());
    }
    let environments = detect(&state.controller.state_dir, false).await;
    let (path, display) = instruction_target(&environments, &payload)?;
    let _lock = INSTRUCTION_WRITE
        .get_or_init(|| Mutex::new(()))
        .lock()
        .await;
    let (mut text, mut exists, mut revision) = read_instruction(&path)?;
    if writing {
        let content = payload["content"]
            .as_str()
            .filter(|value| value.len() <= MAX_INSTRUCTION_BYTES)
            .ok_or_else(|| ApiError::new(400, "指令内容无效或超过 128 KiB"))?;
        if payload["expectedRevision"].as_str() != Some(&revision) {
            return Err(ApiError::new(
                409,
                "指令文件已被其他窗口或原生程序修改，请重新读取后保存",
            ));
        }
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
        // 指令保存不改变模型或 Skills 目录；用明确影响标记和回执版本避免设置页重复加载。
        state.controller.shared_settings.instance_settings_changed(
            &state.controller,
            payload["instanceId"].as_str().unwrap_or(""),
            &json!({"instructions":true}),
        );
    }
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let (settings_epoch, instance_revision) = state.controller.shared_settings.instance_version();
    Ok(json!({"ok":true,"instanceId":payload["instanceId"],"path":display,
        "content":text,"exists":exists,"revision":revision,
        "settingsEpoch":settings_epoch,"instanceRevision":instance_revision}))
}

pub(super) async fn instructions_read_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    instructions_inner(state, device, payload, true).await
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
            default_three.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(),
            vec!["codex:local", "claude:local", "antigravity:local"]
        );
        assert!(default_three.iter().all(|v| !v.installed && !v.ready && !v.legacy_default && v.status == "未安装"));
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
        assert_eq!(
            wsl_names(&bytes),
            ["Ubuntu", "claude-us", "wsl-elves-us"]
        );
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
            local_target.0,
            PathBuf::from(&local.codex_home).join("AGENTS.md")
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
                target.0,
                wsl_path(&wsl.distribution, home).unwrap().join(name)
            );
            assert_eq!(target.1, format!("{home}/{name}"));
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
                .code,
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
                    .code,
                400
            );
        }
        for id in ["claude:local", "codex:wsl:unknown"] {
            assert_eq!(
                instruction_target(&environments, &json!({"instanceId":id}))
                    .unwrap_err()
                    .code,
                404
            );
        }
        // 本机检测到 Claude 可执行文件时，应解析本机 claude_home 下的 CLAUDE.md 且与 WSL 隔离。
        let mut local_with_claude = local.clone();
        local_with_claude
            .executables
            .insert("claude".into(), "C:\\Users\\fixture\\.local\\bin\\claude.exe".into());
        let local_claude_target = instruction_target(
            &[local_with_claude.clone(), wsl.clone()],
            &json!({"instanceId":"claude:local"}),
        )
        .unwrap();
        assert_eq!(
            local_claude_target.0,
            PathBuf::from(&local.claude_home).join("CLAUDE.md")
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
        assert_eq!(harness_roots(&unavailable, "codex").unwrap_err().code, 503);
        assert_eq!(
            instruction_target(&[unavailable], &json!({"instanceId":"codex:local"}))
                .unwrap_err()
                .code,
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
            assert_eq!(harness_file_roots(&context).await.unwrap_err().code, 403);
        }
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
        assert_eq!(error.downcast_ref::<ApiError>().unwrap().code, 409);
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
            "包含探测失败或超时的降级快照必须缩短 TTL，防止长期锁死新改名 WSL"
        );
    }

    #[test]
    fn decide_wsl_probe_never_wakes_stopped_distribution_and_reuses_persisted_cache() {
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
                ("antigravity".into(), "/home/elves-test/.local/bin/agy".into()),
            ]),
            configured: false,
            error: None,
            codex_home: "/home/elves-test/.codex".into(),
            claude_home: "/home/elves-test/.claude".into(),
        };
        let invalid_env = stopped_unknown_environment("wsl-stopped-new", &json!({}));
        save_persisted_wsl_environments(temp.path(), &[cached_env.clone(), invalid_env]);
        let persisted = load_persisted_wsl_environments(temp.path());
        assert_eq!(persisted.len(), 1, "仅有效且无错误的 WSL 环境元数据允许持久化缓存");
        let now = Instant::now();
        let running = vec!["wsl-cc-us".to_owned()];

        // 1) 已停止且命中磁盘持久缓存的发行版：无论 force=false 还是 force=true 均复用缓存，绝不唤醒。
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
                WslProbeDecision::Reuse(env) => {
                    assert_eq!(env.user, "elves-test");
                    assert!(env.error.is_none());
                    assert_eq!(
                        env.executables.get("antigravity").map(String::as_str),
                        Some("/home/elves-test/.local/bin/agy")
                    );
                }
                other => panic!("已停止发行版（force={force}）必须复用持久缓存而非唤醒：{other:?}"),
            }
        }

        // 2) 已停止且从未探测过的发行版：返回 StoppedUnknown 占位，绝不冷启。
        assert!(matches!(
            decide_wsl_probe("wsl-brand-new", &running, None, None, &json!({}), false, now),
            WslProbeDecision::StoppedUnknown
        ));

        // 3) 正在运行的发行版：5 分钟热态复用；独立退避期内复用历史有效值；force=true 立即重探。
        let fresh_rec = WslProbeRecord {
            last_valid: Some(cached_env.clone()),
            latest: cached_env.clone(),
            probed_at: Some(now),
            failures: 0,
            next_retry_at: None,
        };
        assert!(matches!(
            decide_wsl_probe("wsl-cc-us", &running, Some(&fresh_rec), None, &json!({}), false, now),
            WslProbeDecision::Reuse(_)
        ));
        assert!(matches!(
            decide_wsl_probe("wsl-cc-us", &running, Some(&fresh_rec), None, &json!({}), true, now),
            WslProbeDecision::ProbeNow
        ));
        let backed_off = WslProbeRecord {
            last_valid: Some(cached_env),
            latest: Environment {
                error: Some("环境检测超时".into()),
                ..stopped_unknown_environment("wsl-cc-us", &json!({}))
            },
            probed_at: Some(now),
            failures: 2,
            next_retry_at: Some(now + Duration::from_secs(60)),
        };
        match decide_wsl_probe(
            "wsl-cc-us",
            &running,
            Some(&backed_off),
            None,
            &json!({}),
            false,
            now,
        ) {
            WslProbeDecision::Reuse(env) => assert!(env.error.is_none(), "单发行版退避期间应平滑回退上次有效缓存"),
            other => panic!("退避期内不得立即重探：{other:?}"),
        }
        assert_eq!(wsl_probe_backoff(1), Duration::from_secs(30));
        assert_eq!(wsl_probe_backoff(2), Duration::from_secs(60));
        assert_eq!(wsl_probe_backoff(10), WSL_PROBE_BACKOFF_MAX);
    }
}
