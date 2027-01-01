//! 实例的原生全局配置与远程会话覆盖分开保存；会话菜单不得改写用户配置文件。
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Mutex, OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};

use super::{ApiError, HarnessAuthorization, WebState};

const MAX_CONFIG_BYTES: usize = 2 * 1024 * 1024;
pub(super) const GLOBAL_CONFIG_SCOPE: &str = "__global__";
static CONFIG_LOCKS: OnceLock<std::sync::Mutex<HashMap<String, Arc<RwLock<()>>>>> = OnceLock::new();

/// 通过 `crate::wsl_python::CachedScript` 经短 `-c` 引导 + `stdin` 首行 Base64 传输 21 KiB 配置写入脚本，
/// 彻底规避 Windows `CreateProcessW` 32,767 字符上限、管道死锁与无界 `wait_with_output()` OOM。
static CLAUDE_CONFIG_FILE_SCRIPT: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new(
        "claude_config_file.py",
        include_str!("claude_config_file.py"),
    );

fn scope_lock(scope: &str) -> Arc<RwLock<()>> {
    let trimmed = scope.trim();
    let key = if trimmed.is_empty() {
        GLOBAL_CONFIG_SCOPE
    } else {
        trimmed
    };
    let map = CONFIG_LOCKS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|err| err.into_inner());
    guard
        .entry(key.to_owned())
        .or_insert_with(|| Arc::new(RwLock::new(())))
        .clone()
}

pub(super) enum ConfigLockGuard {
    Read(#[allow(dead_code)] OwnedRwLockReadGuard<()>),
    Write(#[allow(dead_code)] OwnedRwLockWriteGuard<()>),
}

/// 按实例作用域获取配置读写锁：不同实例互不阻塞，同一实例内读共享、写独占（防止读写撕裂快照）。
pub(super) async fn config_lock_for(scope: &str, write: bool) -> ConfigLockGuard {
    let lock = scope_lock(scope);
    if write {
        ConfigLockGuard::Write(lock.write_owned().await)
    } else {
        ConfigLockGuard::Read(lock.read_owned().await)
    }
}

/// 按实例作用域获取配置独占写锁。
pub(super) async fn config_write_lock_for(scope: &str) -> OwnedRwLockWriteGuard<()> {
    scope_lock(scope).write_owned().await
}

/// 兼容未指定具体实例作用域的全局配置读写锁入口（归入 `"__global__"` 作用域）。
#[allow(dead_code)]
pub(super) async fn config_lock(write: bool) -> ConfigLockGuard {
    config_lock_for(GLOBAL_CONFIG_SCOPE, write).await
}

/// 兼容未指定具体实例作用域的全局配置独占写锁入口（归入 `"__global__"` 作用域）。
#[allow(dead_code)]
pub(super) async fn config_write_lock() -> OwnedRwLockWriteGuard<()> {
    config_write_lock_for(GLOBAL_CONFIG_SCOPE).await
}
type ModeCache = BTreeMap<String, (Instant, Vec<String>)>;
static CLAUDE_MODE_CACHE: OnceLock<Mutex<ModeCache>> = OnceLock::new();

#[cfg(test)]
pub(crate) async fn cache_test_claude_modes(config: &crate::claude::WslConfig, modes: &[&str]) {
    let key = format!("{}:{}", config.instance_id(), config.executable);
    let modes = modes.iter().map(|mode| mode.to_string()).collect();
    CLAUDE_MODE_CACHE
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .await
        .insert(key, (Instant::now(), modes));
}

#[cfg(test)]
pub(crate) async fn clear_test_claude_modes(config: &crate::claude::WslConfig) {
    let key = format!("{}:{}", config.instance_id(), config.executable);
    if let Some(cache) = CLAUDE_MODE_CACHE.get() {
        cache.lock().await.remove(&key);
    }
}

// 用户要求菜单只提供 App 的四种选择；read-only 仅兼容旧会话已保存的权限，不再作为网页菜单项。
pub(super) const CODEX_MODES: &[&str] = &[
    "configured",
    "auto",
    "guardian-approvals",
    "full-access",
    "read-only",
];
pub(super) const CLAUDE_MODES: &[&str] = &[
    "configured",
    "default",
    "manual",
    "acceptEdits",
    "plan",
    "bypassPermissions",
    "dontAsk",
    "auto",
];
// 用户要求 Antigravity 权限菜单去除计划模式，增加无限制模式（bypassPermissions，对应官方 `agy acp --dangerously-skip-permissions`）；
// 其余三项严格对齐官方 `agy acp` 的 `session/set_mode` 可用模式。
pub(super) const ANTIGRAVITY_MODES: &[&str] =
    &["default", "accept-edits", "auto", "bypassPermissions"];

pub(super) fn validate_mode<'a>(backend: &str, value: &'a Value) -> Result<&'a str, ApiError> {
    let modes = match backend {
        "codex" => CODEX_MODES,
        "claude" => CLAUDE_MODES,
        "antigravity" => ANTIGRAVITY_MODES,
        _ => return Err(ApiError::new(400, "该实例尚不支持权限设置")),
    };
    value
        .as_str()
        .filter(|mode| modes.contains(mode))
        .ok_or_else(|| ApiError::new(400, "会话权限模式无效"))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Selection {
    pub instance_id: String,
    pub mode: String,
    #[serde(default)]
    pub revision: u64,
}

pub(crate) fn validate_storage(value: &Value) -> anyhow::Result<()> {
    let selections: BTreeMap<String, Selection> = serde_json::from_value(value.clone())?;
    for (thread, selection) in selections {
        anyhow::ensure!(
            !thread.is_empty() && !selection.instance_id.is_empty(),
            "会话权限记录缺少身份"
        );
        let backend = if selection.instance_id.starts_with("claude") {
            "claude"
        } else if selection.instance_id.starts_with("antigravity") {
            "antigravity"
        } else {
            "codex"
        };
        validate_mode(backend, &json!(selection.mode))?;
    }
    Ok(())
}

pub(super) struct SessionPermissions {
    storage: crate::storage::Database,
    selections: Mutex<BTreeMap<String, Selection>>,
}

impl SessionPermissions {
    pub fn open(directory: &Path) -> anyhow::Result<Self> {
        let storage = crate::storage::Database::open(directory)?;
        let selections = storage.load(crate::storage::Domain::Permissions)?;
        Ok(Self {
            storage,
            selections: Mutex::new(selections),
        })
    }

    pub async fn get(&self, thread: &str) -> Option<Selection> {
        self.selections.lock().await.get(thread).cloned()
    }

    pub async fn save(
        &self,
        thread: &str,
        instance: &str,
        mode: &str,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<u64> {
        let mut selections = self.selections.lock().await;
        let mut next = selections.clone();
        let revision = next
            .get(thread)
            .map_or(0, |value| value.revision)
            .checked_add(1)
            .ok_or_else(|| ApiError::new(409, "会话权限版本已达上限"))?;
        next.insert(
            thread.to_owned(),
            Selection {
                instance_id: instance.to_owned(),
                mode: mode.to_owned(),
                revision,
            },
        );
        let permit = authorization.prepare_dispatch().await?;
        permit.commit(|| {
            self.storage
                .write(crate::storage::Domain::Permissions, &next)
        })?;
        *selections = next;
        Ok(revision)
    }
}

pub(super) struct ConfigFile {
    pub instance_id: String,
    pub path: PathBuf,
    pub display: String,
    pub backend: String,
    pub installed: bool,
    pub claude_config: Option<super::claude::WslConfig>,
    pub antigravity_config: Option<super::antigravity::acp::EnvConfig>,
    pub antigravity_root: Option<PathBuf>,
    pub antigravity_home_root: Option<PathBuf>,
    pub home: String,
}

pub(super) fn config_target(
    environments: &[super::preferences::Environment],
    instance_id: &str,
) -> Result<ConfigFile, ApiError> {
    let instance = super::instances::catalog(environments)
        .into_iter()
        .find(|instance| instance.id == instance_id)
        .ok_or_else(|| ApiError::new(404, "会话实例暂不可用，请重新检测"))?;
    let environment = environments
        .iter()
        .find(|environment| {
            environment.id == instance.environment_id && environment.error.is_none()
        })
        .ok_or_else(|| ApiError::new(404, "无法确认该实例的配置目录"))?;
    let antigravity_home;
    let (home, name): (&str, &str) = match instance.backend.as_str() {
        "codex" => (&environment.codex_home, "config.toml"),
        "claude" => (&environment.claude_home, "settings.json"),
        "antigravity" => {
            // 用户确认：读取修改 Antigravity 本地用户配置文件不涉及调用谷歌上游能力，允许按本机或 WSL 实例直接管理。
            antigravity_home = environment.antigravity_home();
            (&antigravity_home, "config/config.json")
        }
        _ => return Err(ApiError::new(400, "该实例尚不支持权限设置")),
    };
    let root = if environment.distribution.is_empty() {
        PathBuf::from(home)
    } else {
        super::preferences::wsl_path(&environment.distribution, home)?
    };
    if home.is_empty() || !root.is_absolute() {
        return Err(ApiError::new(403, "实例配置目录无效"));
    }
    let antigravity_home_root = if instance.backend == "antigravity" && !environment.home.is_empty()
    {
        if environment.distribution.is_empty() {
            Some(PathBuf::from(&environment.home))
        } else {
            super::preferences::wsl_path(&environment.distribution, &environment.home).ok()
        }
    } else {
        None
    };
    Ok(ConfigFile {
        instance_id: instance_id.to_owned(),
        path: root.join(name),
        display: format!("{}/{name}", home.trim_end_matches(['/', '\\'])),
        backend: instance.backend.clone(),
        installed: instance.installed,
        home: environment.home.clone(),
        antigravity_root: (instance.backend == "antigravity").then_some(root),
        antigravity_home_root,
        antigravity_config: (instance.backend == "antigravity").then(|| {
            super::antigravity::acp::EnvConfig {
                distribution: environment.distribution.clone(),
                user: environment.user.clone(),
                executable: environment
                    .executables
                    .get("antigravity")
                    .cloned()
                    .unwrap_or_default(),
            }
        }),
        claude_config: (instance.backend == "claude").then(|| super::claude::WslConfig {
            distribution: environment.distribution.clone(),
            user: environment.user.clone(),
            executable: environment.claude_executable.clone(),
        }),
    })
}

fn modes_from_help(text: &str) -> Vec<String> {
    let Some(section) = text.split("--permission-mode ").nth(1) else {
        return Vec::new();
    };
    let section = section.split("\n  -").next().unwrap_or(section);
    CLAUDE_MODES
        .iter()
        .filter(|mode| {
            **mode != "configured"
                && (section.contains(&format!("\"{mode}\""))
                    || section.contains(&format!("'{mode}'")))
        })
        .map(|mode| (*mode).to_owned())
        .collect()
}

/// 权限模式清单在这段时间内直接使用；过期后先继续使用旧清单并在后台重新探测。
const CLAUDE_MODE_FRESH: Duration = Duration::from_secs(60);

#[derive(Debug, PartialEq)]
enum ModePlan {
    /// 清单仍新鲜（含上次探测失败得到的空清单，一分钟内不重复探测）。
    Serve,
    /// 清单已过期但曾经探测成功：先用旧清单，后台重新探测。
    ServeAndRefresh,
    /// 从未探测，或过期的清单是空的：同步探测。
    Probe,
}

/// `cached` 为（清单年龄，清单是否为空）。
fn mode_plan(cached: Option<(Duration, bool)>) -> ModePlan {
    match cached {
        None => ModePlan::Probe,
        Some((age, _)) if age < CLAUDE_MODE_FRESH => ModePlan::Serve,
        Some((_, false)) => ModePlan::ServeAndRefresh,
        Some((_, true)) => ModePlan::Probe,
    }
}
static CLAUDE_MODE_REFRESHING: OnceLock<Mutex<std::collections::BTreeSet<String>>> =
    OnceLock::new();

/// 只运行 --help，不初始化模型、MCP 或用户会话；按实际实例版本识别 manual / default 等名称。
async fn probe_claude_modes(
    config: &super::claude::WslConfig,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Vec<String> {
    let mut command = if config.distribution.is_empty() {
        crate::process::hidden_tokio_command(&config.executable)
    } else {
        let mut command = crate::wsl_gateway::hidden_tokio_wsl_supervised_command();
        command.args([
            "--distribution",
            &config.distribution,
            "--user",
            &config.user,
        ]);
        super::claude::Claude::wsl_login_exec(&mut command, &config.executable);
        command
    };
    command.arg("--help");
    super::preferences::output_with_policy(command, wake_policy)
        .await
        .ok()
        .map(|bytes| modes_from_help(&String::from_utf8_lossy(&bytes)))
        .unwrap_or_default()
}

/// 用户要求继续缩短冷启动：每次启动 CLI 前都要核对权限模式名称，过期的清单以前要同步再跑一次
/// `wsl.exe … claude --help`（实测约 0.3 秒，且在发送的关键路径上）。已有非空清单时即使过期也先使用，
/// 同时在后台重新探测；CLI 升级后最多一次沿用旧清单，下一次即为新清单。从未探测成功过才同步等待。
fn settings_access_policy(write: bool) -> crate::wsl_gateway::WakePolicy {
    if write {
        crate::wsl_gateway::WakePolicy::AllowWake(crate::wsl_gateway::WakeReason::UserConfigSave)
    } else {
        crate::wsl_gateway::WakePolicy::RequireRunning
    }
}

pub(super) async fn claude_modes(config: &super::claude::WslConfig) -> Vec<String> {
    claude_modes_with_policy(
        config,
        crate::wsl_gateway::WakePolicy::AllowWake(
            crate::wsl_gateway::WakeReason::ActiveSessionRecovery,
        ),
    )
    .await
}

pub(super) async fn claude_modes_with_policy(
    config: &super::claude::WslConfig,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Vec<String> {
    let key = format!("{}:{}", config.instance_id(), config.executable);
    let cache = CLAUDE_MODE_CACHE.get_or_init(|| Mutex::new(BTreeMap::new()));
    let cached = cache.lock().await.get(&key).cloned();
    match mode_plan(
        cached
            .as_ref()
            .map(|(at, modes)| (at.elapsed(), modes.is_empty())),
    ) {
        ModePlan::Serve => return cached.unwrap().1,
        ModePlan::ServeAndRefresh => {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                let (config, key) = (config.clone(), key);
                runtime.spawn(async move {
                    let refreshing =
                        CLAUDE_MODE_REFRESHING.get_or_init(|| Mutex::new(Default::default()));
                    if !refreshing.lock().await.insert(key.clone()) {
                        return;
                    }
                    let modes =
                        probe_claude_modes(&config, crate::wsl_gateway::WakePolicy::RequireRunning)
                            .await;
                    refreshing.lock().await.remove(&key);
                    // 探测失败得到空清单时保留旧清单，不能让一次失败抹掉已确认的模式名称。
                    if !modes.is_empty() {
                        CLAUDE_MODE_CACHE
                            .get_or_init(|| Mutex::new(BTreeMap::new()))
                            .lock()
                            .await
                            .insert(key, (Instant::now(), modes));
                    }
                });
                return cached.unwrap().1;
            }
        }
        ModePlan::Probe => {}
    }
    let probe_policy = match wake_policy {
        crate::wsl_gateway::WakePolicy::RequireRunning => {
            crate::wsl_gateway::WakePolicy::RequireRunning
        }
        crate::wsl_gateway::WakePolicy::AllowWake(_) => crate::wsl_gateway::WakePolicy::AllowWake(
            crate::wsl_gateway::WakeReason::ActiveSessionRecovery,
        ),
    };
    let modes = probe_claude_modes(config, probe_policy).await;
    if !modes.is_empty() {
        cache
            .lock()
            .await
            .insert(key, (Instant::now(), modes.clone()));
    }
    modes
}

pub(super) async fn configured_claude_mode_with_policy(
    directory: &Path,
    instance: &str,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Result<String, ApiError> {
    let environments = super::preferences::detect(directory, false).await;
    let target = config_target(&environments, instance)?;
    if target.backend != "claude" {
        return Err(ApiError::new(400, "Claude 权限配置实例不匹配"));
    }
    let (text, _) = read_file_with_policy(&target.path, wake_policy)?;
    let settings = global_view("claude", &text)?;
    Ok(settings["permissionMode"]
        .as_str()
        .filter(|mode| !mode.is_empty())
        .unwrap_or("default")
        .to_owned())
}

pub(super) fn read_file(path: &Path) -> Result<(String, String), ApiError> {
    read_file_with_policy(
        path,
        crate::wsl_gateway::WakePolicy::AllowWake(crate::wsl_gateway::WakeReason::UserConfigSave),
    )
}

/// 按调用方 [`WakePolicy`] 读取实例配置文件：在任何 `std::fs` 9P 访问前先经 `guard_wsl_unc_path_sync` 门控，
/// 防止 `RequireRunning` 只读路径触碰 `\\wsl.localhost\<stopped_distro>\...` 隐式冷唤醒停机 WSL。
pub(super) fn read_file_with_policy(
    path: &Path,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Result<(String, String), ApiError> {
    crate::wsl_gateway::guard_wsl_unc_path_sync(path, wake_policy).map_err(|stopped| {
        ApiError::new(
            503,
            format!(
                "WSL 发行版 {} 当前已停止，暂不自动唤醒以读取实例配置",
                stopped.distro
            ),
        )
    })?;
    let (bytes, exists) = match elves_core::retry_on_file_locked(|| std::fs::symlink_metadata(path))
    {
        Ok(metadata) => {
            if metadata.file_type().is_symlink()
                || !metadata.is_file()
                || metadata.len() > MAX_CONFIG_BYTES as u64
            {
                return Err(ApiError::new(403, "配置文件必须为不超过 2 MiB 的普通文件"));
            }
            (
                elves_core::read_bytes_with_lock_retry(path)
                    .map_err(|_| ApiError::new(403, "无法读取实例配置文件"))?,
                true,
            )
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (Vec::new(), false),
        Err(_) => return Err(ApiError::new(403, "无法读取实例配置文件")),
    };
    if bytes.len() > MAX_CONFIG_BYTES {
        return Err(ApiError::new(413, "实例配置文件超过 2 MiB"));
    }
    let revision = elves_core::sha256_hex(&format!(
        "{}:{}",
        exists,
        elves_core::sha256_hex(String::from_utf8_lossy(&bytes).as_ref())
    ));
    let text = String::from_utf8(bytes)
        .map_err(|_| ApiError::new(422, "实例配置文件需要使用 UTF-8 编码"))?;
    Ok((text, revision))
}

pub(super) fn save_file(path: &Path, text: &str, expected: &str) -> anyhow::Result<()> {
    use std::io::Write;
    if text.len() > MAX_CONFIG_BYTES {
        return Err(ApiError::new(413, "实例配置文件超过 2 MiB").into());
    }
    if read_file(path)?.1 != expected {
        return Err(ApiError::new(409, "实例配置已变化，请重新读取").into());
    }
    let permissions = std::fs::metadata(path)
        .ok()
        .map(|metadata| metadata.permissions());
    if permissions
        .as_ref()
        .is_some_and(std::fs::Permissions::readonly)
    {
        return Err(ApiError::new(403, "实例配置文件为只读，未修改原文件").into());
    }
    let parent = path
        .parent()
        .ok_or_else(|| ApiError::new(400, "实例配置目录无效"))?;
    std::fs::create_dir_all(parent)?;
    let temporary = parent.join(format!(".permissions-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        if let Some(permissions) = permissions {
            std::fs::set_permissions(&temporary, permissions)?;
        }
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        drop(file);
        if read_file(path)?.1 != expected {
            return Err(ApiError::new(409, "实例配置已变化，请重新读取").into());
        }
        elves_core::replace_file_with_lock_retry(&temporary, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

pub(super) async fn save_settings_file(
    target: &ConfigFile,
    text: &str,
    changes: &Value,
    expected: &str,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let config = target
        .claude_config
        .as_ref()
        .filter(|config| !config.distribution.is_empty());
    #[cfg(test)]
    let config = config.filter(|config| config.executable != "/fixture/claude");
    let Some(config) = config else {
        let permit = authorization
            .prepare_dispatch()
            .await
            .map_err(super::authorization_error)?;
        permit
            .commit(|| save_file(&target.path, text, expected))
            .map_err(super::authorization_error)?;
        authorization
            .controller
            .engines
            .shared_settings()
            .instance_settings_changed(&authorization.controller, &target.instance_id, changes);
        return Ok(());
    };
    // 用户要求保存原生配置时保留 Linux 权限；不能用 Windows Permissions 经 UNC 重建文件。
    // 只向所属发行版/用户发送一个允许的设置值，文件内容和凭据留在原实例内。
    let timeout = Duration::from_secs(15);
    let mut req_bytes = serde_json::to_vec(&json!({
        "path": target.display,
        "changes": changes,
        "expectedRevision": expected
    }))
    .map_err(|_| ApiError::new(500, "序列化 Claude 配置写入请求失败"))?;
    req_bytes.push(b'\n');
    let unknown = |detail: Option<String>| {
        let message = match detail.filter(|d| !d.is_empty()) {
            Some(d) => format!("无法确认 Claude 配置保存结果，请重新读取核对（{d}）"),
            None => "无法确认 Claude 配置保存结果，请重新读取核对".to_owned(),
        };
        let mut failure = ApiError::new(503, message);
        failure.outcome_unknown = true;
        failure
    };
    let output = match crate::wsl_worker::run_pooled_script_guarded(
        &crate::wsl_worker::PooledScriptRequest {
            distribution: &config.distribution,
            user: &config.user,
            cd: None,
            login_shell: false,
            script: &CLAUDE_CONFIG_FILE_SCRIPT,
            script_args: &[],
            stdin_bytes: &req_bytes,
            timeout,
            max_stdout_bytes: 4096,
            max_stderr_bytes: 4096,
            logger: None,
        },
        authorization,
    )
    .await
    {
        Ok(output) => output,
        Err(crate::wsl_python::GuardedRunError::BeforeDispatch(failure)) => {
            return Err(super::authorization_error(failure));
        }
        Err(crate::wsl_python::GuardedRunError::AfterDispatch(err)) => {
            return Err(unknown(Some(err.to_string())));
        }
    };
    if !output.status.success() {
        let diag = crate::wsl_python::summarize_wsl_diagnostic(&output.stderr, &output.stdout);
        return Err(unknown((!diag.is_empty()).then_some(diag)));
    }
    let response: Value = serde_json::from_slice(&output.stdout).map_err(|_| unknown(None))?;
    if response["ok"] != true {
        let code = response["code"].as_u64().unwrap_or(503) as u16;
        return Err(ApiError::new(
            if [400, 403, 409, 413, 422, 503].contains(&code) {
                code
            } else {
                503
            },
            response["message"]
                .as_str()
                .unwrap_or("Claude 配置保存失败，请重新读取核对"),
        ));
    }
    authorization
        .controller
        .engines
        .shared_settings()
        .instance_settings_changed(&authorization.controller, &target.instance_id, changes);
    Ok(())
}

fn global_view(backend: &str, text: &str) -> Result<Value, ApiError> {
    if backend == "codex" {
        let document = text
            .parse::<toml_edit::DocumentMut>()
            .map_err(|_| ApiError::new(422, "Codex 配置格式无效，未覆盖原文件"))?;
        let approval = document
            .get("approval_policy")
            .and_then(toml_edit::Item::as_str);
        let sandbox = document
            .get("sandbox_mode")
            .and_then(toml_edit::Item::as_str);
        let custom_approval = document.get("approval_policy").is_some() && approval.is_none();
        Ok(json!({
            "approvalPolicy":approval.unwrap_or(""),
            "sandboxMode":sandbox.unwrap_or(""),
            "permissionProfile":document.get("default_permissions").and_then(toml_edit::Item::as_str),
            "customApproval":custom_approval
        }))
    } else {
        let document: Value = if text.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(text)
                .map_err(|_| ApiError::new(422, "Claude 配置格式无效，未覆盖原文件"))?
        };
        if !document.is_object() {
            return Err(ApiError::new(422, "Claude 配置必须为 JSON 对象"));
        }
        Ok(json!({"permissionMode":document["permissions"]["defaultMode"].as_str().unwrap_or("")}))
    }
}

fn updated_config(backend: &str, text: &str, settings: &Value) -> Result<String, ApiError> {
    let object = settings
        .as_object()
        .ok_or_else(|| ApiError::new(400, "权限配置无效"))?;
    if backend == "codex" {
        if object
            .keys()
            .any(|key| !["approvalPolicy", "sandboxMode"].contains(&key.as_str()))
        {
            return Err(ApiError::new(400, "只允许修改批准策略和沙盒设置"));
        }
        let mut document = text
            .parse::<toml_edit::DocumentMut>()
            .map_err(|_| ApiError::new(422, "Codex 配置格式无效，未覆盖原文件"))?;
        for (field, key, allowed) in [
            (
                "approvalPolicy",
                "approval_policy",
                &["", "on-request", "never"][..],
            ),
            (
                "sandboxMode",
                "sandbox_mode",
                &["", "read-only", "workspace-write", "danger-full-access"][..],
            ),
        ] {
            let Some(value) = object.get(field) else {
                continue;
            };
            let value = value
                .as_str()
                .filter(|value| allowed.contains(value))
                .ok_or_else(|| ApiError::new(400, "Codex 权限配置值无效"))?;
            if field == "sandboxMode" && document.get("default_permissions").is_some() {
                return Err(ApiError::new(
                    409,
                    "该实例正在使用命名权限配置，请在原生配置中调整沙盒",
                ));
            }
            if value.is_empty() {
                document.remove(key);
            } else {
                let mut replacement = toml_edit::Value::from(value);
                if let Some(original) = document.get(key).and_then(toml_edit::Item::as_value) {
                    *replacement.decor_mut() = original.decor().clone();
                }
                document[key] = toml_edit::Item::Value(replacement);
            }
        }
        // 用户要求与原生设置页一样修改实例全局配置；TOML 注释、模型、密钥及其他表均须原样保留。
        Ok(document.to_string())
    } else {
        if object.len() != 1 || !object.contains_key("permissionMode") {
            return Err(ApiError::new(400, "只允许修改 Claude 默认权限模式"));
        }
        let mode = object["permissionMode"]
            .as_str()
            .filter(|mode| mode.is_empty() || CLAUDE_MODES.contains(mode) && *mode != "configured")
            .ok_or_else(|| ApiError::new(400, "Claude 权限模式无效"))?;
        let mut document: Value = if text.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(text)
                .map_err(|_| ApiError::new(422, "Claude 配置格式无效，未覆盖原文件"))?
        };
        let root = document
            .as_object_mut()
            .ok_or_else(|| ApiError::new(422, "Claude 配置必须为 JSON 对象"))?;
        let permissions = root
            .entry("permissions")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(|| ApiError::new(422, "Claude permissions 配置格式无效"))?;
        if mode.is_empty() {
            permissions.remove("defaultMode");
        } else {
            permissions.insert("defaultMode".into(), json!(mode));
        }
        // 只替换默认模式，必须保留原生 allow / ask / deny、Hooks、MCP 和其他设置。
        let mut output = serde_json::to_string_pretty(&document).unwrap();
        let has_crlf = text.as_bytes().windows(2).any(|w| w == b"\r\n");
        if has_crlf {
            output = output.replace('\n', "\r\n");
        }
        output.push_str(if has_crlf { "\r\n" } else { "\n" });
        Ok(output)
    }
}

async fn settings_inner(
    state: &WebState,
    device: crate::Device,
    payload: Value,
    read_only_channel: bool,
) -> Result<Value, ApiError> {
    let instance = payload["instanceId"]
        .as_str()
        .filter(|value| !value.is_empty() && value.len() <= 160)
        .ok_or_else(|| ApiError::new(400, "请选择会话实例"))?;
    let write = match payload["operation"].as_str().unwrap_or("read") {
        "read" => false,
        "save" => true,
        _ => return Err(ApiError::new(400, "权限配置操作无效")),
    };
    if write && read_only_channel {
        return Err(ApiError::new(400, "只读通道不支持修改权限配置"));
    }
    if write && state.settings.read_only {
        return Err(ApiError::new(403, "当前为只读访问"));
    }
    let authorization = state
        .controller
        .authorization(device, write.then_some("setPermissions"));
    let environments = super::preferences::detect(&state.controller.state_dir, false).await;
    let target = match config_target(&environments, instance) {
        Ok(target) => {
            if !target.installed {
                return Err(ApiError::new(
                    409,
                    "该实例尚未安装，请先在「会话实例」页完成安装",
                ));
            }
            Some(target)
        }
        Err(err) if instance.starts_with("antigravity:wsl:") => {
            // 用户要求（UI-023）：Antigravity 默认权限保存在本机 Elves 实例偏好文件中（不读写 WSL 内配置文件）；
            // 当 WSL 探针降级暂未带回可执行文件路径、但该 WSL 发行版仍在系统中且已被历史会话登记为已知实例时（对齐 /api/settings/environments 的 add_known_instances 口径），
            // 允许继续读写默认权限偏好，避免新建会话发前预检报 404「会话实例暂不可用，请重新检测」。
            let mut known = super::instances::catalog(&environments);
            state
                .controller
                .engines
                .antigravity()
                .add_known_instances(&environments, &mut known)
                .await;
            if known
                .iter()
                .any(|item| item.id == instance && item.installed)
            {
                None
            } else {
                return Err(err);
            }
        }
        Err(err) => return Err(err),
    };
    if target.as_ref().is_none_or(|t| t.backend == "antigravity") {
        // Antigravity 默认权限模式按实例保存在 Elves 偏好文件，新会话创建时经官方 ACP session/set_mode 应用，
        // 不向谷歌原生 settings.json 写入未定义字段。
        let _serial = config_lock_for(instance, write).await;
        let (_current_mode, revision) = super::instance_settings::antigravity_permission_view(
            &state.controller.state_dir,
            instance,
        )?;
        if write {
            if payload["expectedRevision"] != revision {
                return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
            }
            let object = payload["settings"]
                .as_object()
                .ok_or_else(|| ApiError::new(400, "权限配置无效"))?;
            if object.len() != 1 || !object.contains_key("permissionMode") {
                return Err(ApiError::new(400, "只允许修改 Antigravity 默认权限模式"));
            }
            let mode = object["permissionMode"]
                .as_str()
                .filter(|mode| mode.is_empty() || ANTIGRAVITY_MODES.contains(mode))
                .ok_or_else(|| ApiError::new(400, "Antigravity 权限模式无效"))?;
            super::instance_settings::save_antigravity_permission_mode(
                &state.controller.state_dir,
                instance,
                mode,
                &revision,
                &authorization,
            )
            .await?;
            state
                .controller
                .engines
                .shared_settings()
                .instance_settings_changed(&state.controller, instance, &payload["settings"]);
        }
        let (mode, revision) = super::instance_settings::antigravity_permission_view(
            &state.controller.state_dir,
            instance,
        )?;
        authorization
            .check()
            .await
            .map_err(super::authorization_error)?;
        let (settings_epoch, instance_revision) = state
            .controller
            .engines
            .shared_settings()
            .instance_version();
        return Ok(json!({
            "ok": true,
            "instanceId": instance,
            "backend": "antigravity",
            "settingsEpoch": settings_epoch,
            "instanceRevision": instance_revision,
            "path": "Elves 实例偏好（默认权限模式）",
            "revision": revision,
            "settings": { "permissionMode": mode },
            "supportedModes": ANTIGRAVITY_MODES,
            "readOnly": state.settings.read_only
        }));
    }
    let Some(target) = target else {
        return Err(ApiError::new(404, "会话实例暂不可用，请重新检测"));
    };
    let access_policy = settings_access_policy(write);
    let supported_modes = match &target.claude_config {
        Some(config) => Some(claude_modes_with_policy(config, access_policy).await),
        None => None,
    };
    let _serial = config_lock_for(instance, write).await;
    let (mut text, revision) = read_file_with_policy(&target.path, access_policy)?;
    if write {
        if payload["expectedRevision"] != revision {
            return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
        }
        if target.backend == "claude"
            && let Some(mode) = payload["settings"]["permissionMode"]
                .as_str()
                .filter(|mode| !mode.is_empty())
            && supported_modes
                .as_ref()
                .is_none_or(|modes| !modes.iter().any(|supported| supported == mode))
        {
            return Err(ApiError::new(
                409,
                "该 Claude CLI 尚未确认支持此权限模式，请重新读取",
            ));
        }
        text = updated_config(&target.backend, &text, &payload["settings"])?;
        save_settings_file(
            &target,
            &text,
            &payload["settings"],
            &revision,
            &authorization,
        )
        .await?;
    }
    let (text, revision) = read_file_with_policy(&target.path, access_policy)?;
    let settings = global_view(&target.backend, &text)?;
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    let (settings_epoch, instance_revision) = state
        .controller
        .engines
        .shared_settings()
        .instance_version();
    Ok(json!({
        "ok":true, "instanceId":instance, "backend":target.backend,
        "settingsEpoch":settings_epoch,"instanceRevision":instance_revision,
        "path":target.display, "revision":revision, "settings":settings,
        "supportedModes":supported_modes,
        "readOnly":state.settings.read_only
    }))
}

pub(super) async fn settings_read_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    settings_inner(state, device, payload, true).await
}

pub(super) async fn settings(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    let value = settings_inner(&state, device, payload, false).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response())
}

fn claude_recap_config(text: &str) -> Result<Value, ApiError> {
    let document: Value = if text.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(text.trim_start_matches('\u{feff}'))
            .map_err(|_| ApiError::new(422, "Claude 配置格式无效，未覆盖原文件"))?
    };
    if !document.is_object() {
        return Err(ApiError::new(422, "Claude 配置必须为 JSON 对象"));
    }
    if document
        .get("awaySummaryEnabled")
        .is_some_and(|value| !value.is_boolean())
    {
        return Err(ApiError::new(422, "Claude 离开期间回顾配置必须为布尔值"));
    }
    Ok(document)
}

fn updated_claude_recap(text: &str, enabled: bool) -> Result<String, ApiError> {
    let mut document = claude_recap_config(text)?;
    // 用户要求开关控制原生回顾生成；只修改所选实例的 Session recap 配置，保留权限、模型及其他设置。
    document["awaySummaryEnabled"] = json!(enabled);
    let mut output = serde_json::to_string_pretty(&document).unwrap();
    let ending = if text.as_bytes().windows(2).any(|w| w == b"\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    if ending == "\r\n" {
        output = output.replace('\n', ending);
    }
    if text.starts_with('\u{feff}') {
        output.insert(0, '\u{feff}');
    }
    output.push_str(ending);
    Ok(output)
}

fn missing_claude_recap_default(text: &str) -> Result<Option<String>, ApiError> {
    let document = claude_recap_config(text)?;
    // 用户要求识别到的 Claude 实例默认关闭回顾；仅补缺失值，手动开启或关闭后再次检测都不得覆盖。
    if document.get("awaySummaryEnabled").is_some() {
        return Ok(None);
    }
    updated_claude_recap(text, false).map(Some)
}

/// 已确认无需自动写入回顾默认值的 Claude 实例短缓存（TTL 120s），避免每次 `/api/settings/environments` 重复同步读盘或触碰 UNC 路径。
fn recap_init_cache() -> &'static std::sync::Mutex<HashMap<(String, PathBuf), Instant>> {
    static CACHE: OnceLock<std::sync::Mutex<HashMap<(String, PathBuf), Instant>>> = OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

const RECAP_INIT_CACHE_TTL: Duration = Duration::from_secs(120);

#[cfg(test)]
pub(super) async fn initialize_claude_recaps(
    environments: &[super::preferences::Environment],
    authorization: &HarnessAuthorization,
    read_only: bool,
) -> Vec<Value> {
    initialize_claude_recaps_with_force(environments, authorization, read_only, true).await
}

pub(super) async fn initialize_claude_recaps_with_force(
    environments: &[super::preferences::Environment],
    authorization: &HarnessAuthorization,
    read_only: bool,
    force: bool,
) -> Vec<Value> {
    let candidates: Vec<_> = super::instances::catalog(environments)
        .into_iter()
        .filter(|instance| instance.backend == "claude" && instance.ready)
        .collect();
    if candidates.is_empty() {
        return Vec::new();
    }
    // 严格遵守“绝不唤醒已停止 WSL 发行版”约束：正式运行下仅对本机或当前已处于 Running 态的 WSL 实例检查配置，
    // 彻底避免经 `\\wsl.localhost\<distro>\...` UNC 路径冷拉起已停止的 WSL 虚拟机（隔离测试夹具保留原有直测路径）。
    #[cfg(not(test))]
    let running_wsl: Vec<String> = if candidates
        .iter()
        .any(|instance| !instance.distribution.is_empty())
    {
        super::preferences::running_wsl_distributions().await
    } else {
        Vec::new()
    };
    let mut results = Vec::new();
    for instance in candidates {
        #[cfg(not(test))]
        if !instance.distribution.is_empty()
            && !running_wsl
                .iter()
                .any(|name| name.eq_ignore_ascii_case(&instance.distribution))
        {
            results.push(
                json!({"instanceId": instance.id, "initialized": false, "skippedStoppedWsl": true}),
            );
            continue;
        }
        let target = match config_target(environments, &instance.id) {
            Ok(target) => target,
            Err(failure) => {
                results.push(json!({
                    "instanceId": instance.id,
                    "initialized": false,
                    "error": failure.message,
                    "code": failure.status_code()
                }));
                continue;
            }
        };
        let cache_key = (instance.id.clone(), target.path.clone());
        if !force
            && recap_init_cache()
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .get(&cache_key)
                .is_some_and(|at| at.elapsed() < RECAP_INIT_CACHE_TTL)
        {
            results.push(json!({"instanceId": instance.id, "initialized": false}));
            continue;
        }
        let result = async {
            // 先在阻塞线程池无锁只读检查；99% 场景已有明确配置，直接缓存并跳过该实例作用域配置写锁。
            let read_path = target.path.clone();
            let (text, _revision) = tokio::task::spawn_blocking(move || read_file(&read_path))
                .await
                .map_err(|_| ApiError::new(500, "读取 Claude 配置任务异常"))??;
            if missing_claude_recap_default(&text)?.is_none() {
                recap_init_cache()
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .insert(cache_key.clone(), Instant::now());
                return Ok(false);
            }
            if read_only {
                return Err(ApiError::new(403, "当前为只读访问，未自动关闭回顾"));
            }
            // 确需写入默认值时再持该实例作用域写锁并复读防并发竞态，不阻塞其他实例。
            let _serial = config_write_lock_for(&instance.id).await;
            let write_read_path = target.path.clone();
            let (fresh_text, revision) =
                tokio::task::spawn_blocking(move || read_file(&write_read_path))
                    .await
                    .map_err(|_| ApiError::new(500, "读取 Claude 配置任务异常"))??;
            let Some(updated) = missing_claude_recap_default(&fresh_text)? else {
                recap_init_cache()
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .insert(cache_key.clone(), Instant::now());
                return Ok(false);
            };
            save_settings_file(
                &target,
                &updated,
                &json!({"awaySummaryEnabled":false}),
                &revision,
                authorization,
            )
            .await?;
            recap_init_cache()
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .insert(cache_key.clone(), Instant::now());
            Ok(true)
        }
        .await;
        results.push(match result {
            Ok(initialized) => json!({"instanceId":instance.id,"initialized":initialized}),
            // 初始化失败不能阻止检测其他实例，也不能被当成已关闭；网页必须展示具体失败原因。
            Err(failure) => json!({
                "instanceId":instance.id,"initialized":false,"error":failure.message,"code":failure.status_code()
            }),
        });
    }
    results
}

async fn claude_recap_settings_inner(
    state: &WebState,
    device: crate::Device,
    payload: Value,
    read_only_channel: bool,
) -> Result<Value, ApiError> {
    let instance = payload["instanceId"]
        .as_str()
        .filter(|value| !value.is_empty() && value.len() <= 160)
        .ok_or_else(|| ApiError::new(400, "请选择 Claude 会话实例"))?;
    let write = match payload["operation"].as_str().unwrap_or("read") {
        "read" => false,
        "save" => true,
        _ => return Err(ApiError::new(400, "回顾配置操作无效")),
    };
    if write && read_only_channel {
        return Err(ApiError::new(400, "只读通道不支持修改回顾配置"));
    }
    if write && state.settings.read_only {
        return Err(ApiError::new(403, "当前为只读访问"));
    }
    let enabled = if write {
        Some(
            payload["enabled"]
                .as_bool()
                .ok_or_else(|| ApiError::new(400, "回顾开关必须为布尔值"))?,
        )
    } else {
        None
    };
    let authorization = state
        .controller
        .authorization(device, write.then_some("setClaudeRecap"));
    let environments = super::preferences::detect(&state.controller.state_dir, false).await;
    let target = config_target(&environments, instance)?;
    if target.backend != "claude" {
        return Err(ApiError::new(400, "离开期间回顾仅支持 Claude 会话实例"));
    }
    if !target.installed {
        return Err(ApiError::new(
            409,
            "该实例尚未安装，请先在「会话实例」页完成安装",
        ));
    }
    // 与权限设置共用同实例作用域文件锁及版本检查，防止两个设置页互相覆盖同一实例的 settings.json。
    let access_policy = settings_access_policy(write);
    let _serial = config_lock_for(instance, write).await;
    let (text, revision) = read_file_with_policy(&target.path, access_policy)?;
    if let Some(enabled) = enabled {
        if payload["expectedRevision"].as_str() != Some(&revision) {
            return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
        }
        let updated = updated_claude_recap(&text, enabled)?;
        save_settings_file(
            &target,
            &updated,
            &json!({"awaySummaryEnabled":enabled}),
            &revision,
            &authorization,
        )
        .await?;
    }
    let (text, revision) = read_file_with_policy(&target.path, access_policy)?;
    let document = claude_recap_config(&text)?;
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    // 原生未配置时默认开启；返回值只包含这一项配置，不能将整个配置文件或凭据返回网页。
    Ok(json!({
        "ok":true, "instanceId":instance, "backend":"claude",
        "enabled":document["awaySummaryEnabled"].as_bool().unwrap_or(true),
        "explicit":document.get("awaySummaryEnabled").is_some(),
        "revision":revision, "readOnly":state.settings.read_only
    }))
}

pub(super) async fn claude_recap_read_value(
    state: &WebState,
    device: crate::Device,
    payload: Value,
) -> Result<Value, ApiError> {
    claude_recap_settings_inner(state, device, payload, true).await
}

pub(super) async fn claude_recap_settings(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    let value = claude_recap_settings_inner(&state, device, payload, false).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response())
}

pub(super) struct CodexPolicy {
    pub approval: &'static str,
    pub reviewer: &'static str,
    pub sandbox: &'static str,
    pub profile: &'static str,
}

/// 权限菜单、会话执行和 Open in 共用预设。“帮我批准”交给原生自动审核，不能退化为人工审批或完全访问。
pub(super) fn codex_policy(mode: &str) -> Result<CodexPolicy, ApiError> {
    let (approval, reviewer, sandbox, profile) = match mode {
        "auto" => ("on-request", "user", "workspace-write", ":workspace"),
        "guardian-approvals" => ("on-request", "auto_review", "workspace-write", ":workspace"),
        "read-only" => ("on-request", "user", "read-only", ":read-only"),
        "full-access" => ("never", "user", "danger-full-access", ":danger-full-access"),
        _ => return Err(ApiError::new(400, "Codex 会话权限模式无效")),
    };
    Ok(CodexPolicy {
        approval,
        reviewer,
        sandbox,
        profile,
    })
}

pub(super) fn codex_cli_permissions(
    instance: &str,
    selection: Option<&Selection>,
) -> Result<Vec<String>, ApiError> {
    let Some(selection) = selection else {
        return Ok(Vec::new());
    };
    if selection.instance_id != instance {
        return Err(ApiError::new(409, "会话权限所属实例已变化"));
    }
    if selection.mode == "configured" {
        return Ok(Vec::new());
    }
    let policy = codex_policy(&selection.mode)?;
    let mut args = vec![
        "--sandbox".into(),
        policy.sandbox.into(),
        "--ask-for-approval".into(),
        policy.approval.into(),
        "-c".into(),
        format!("approvals_reviewer={}", policy.reviewer),
    ];
    if policy.sandbox == "workspace-write" {
        // CLI 自动包含当前工作目录；清空配置里的额外可写目录，避免继承与会话预设不同的网络或临时目录权限。
        for setting in [
            "sandbox_workspace_write.writable_roots=[]",
            "sandbox_workspace_write.network_access=false",
            "sandbox_workspace_write.exclude_tmpdir_env_var=false",
            "sandbox_workspace_write.exclude_slash_tmp=false",
        ] {
            args.extend(["-c".into(), setting.into()]);
        }
    }
    Ok(args)
}

pub(super) fn codex_preset(mode: &str, cwd: &str) -> Result<Value, ApiError> {
    let policy = codex_policy(mode)?;
    let sandbox = match policy.sandbox {
        "read-only" => json!({"type":"readOnly"}),
        "workspace-write" => json!({"type":"workspaceWrite","writableRoots":[cwd],
            "networkAccess":false,"excludeTmpdirEnvVar":false,"excludeSlashTmp":false}),
        "danger-full-access" => json!({"type":"dangerFullAccess"}),
        _ => return Err(ApiError::new(409, "不支持此会话沙盒")),
    };
    Ok(
        json!({"approvalPolicy":policy.approval,"approvalsReviewer":policy.reviewer,"sandboxPolicy":sandbox}),
    )
}

pub(super) fn codex_config_preset(config: &Value) -> Result<Value, ApiError> {
    let config = config.get("config").unwrap_or(config);
    let approval = config
        .get("approval_policy")
        .filter(|value| value.is_string() || value.is_object())
        .ok_or_else(|| ApiError::new(503, "无法确认实例的批准策略"))?;
    let sandbox = match config["sandbox_mode"].as_str() {
        Some("read-only") => json!({"type":"readOnly"}),
        Some("danger-full-access") => json!({"type":"dangerFullAccess"}),
        Some("workspace-write") => json!({"type":"workspaceWrite",
            "writableRoots":config["sandbox_workspace_write"]["writable_roots"].as_array().cloned().unwrap_or_default(),
            "networkAccess":config["sandbox_workspace_write"]["network_access"].as_bool().unwrap_or(false),
            "excludeTmpdirEnvVar":config["sandbox_workspace_write"]["exclude_tmpdir_env_var"].as_bool().unwrap_or(false),
            "excludeSlashTmp":config["sandbox_workspace_write"]["exclude_slash_tmp"].as_bool().unwrap_or(false)}),
        _ => return Err(ApiError::new(409, "该实例使用当前远程端尚不支持的沙盒配置")),
    };
    Ok(json!({"approvalPolicy":approval,
        "approvalsReviewer":config["approvals_reviewer"].as_str().unwrap_or("user"),"sandboxPolicy":sandbox}))
}

pub(super) fn apply_codex(
    payload: &Value,
    params: &mut Value,
    cwd: &str,
    creating: bool,
) -> anyhow::Result<()> {
    let Some(mode) = payload.get("permissionMode") else {
        return Ok(());
    };
    let mode = validate_mode("codex", mode)?;
    let mut preset = if mode == "configured" {
        payload
            .get("permissionConfig")
            .filter(|value| {
                value["approvalPolicy"].is_string() || value["approvalPolicy"].is_object()
            })
            .cloned()
            .ok_or_else(|| ApiError::new(503, "实例权限尚未读取，请重新选择权限"))?
    } else {
        codex_preset(mode, cwd)?
    };
    if preset["sandboxPolicy"]["type"] == "workspaceWrite" {
        let roots = preset["sandboxPolicy"]["writableRoots"]
            .as_array_mut()
            .ok_or_else(|| ApiError::new(503, "实例可写目录配置无效"))?;
        if !cwd.is_empty() && !roots.iter().any(|root| root == cwd) {
            roots.push(json!(cwd));
        }
    }
    params["approvalPolicy"] = preset["approvalPolicy"].clone();
    params["approvalsReviewer"] = preset["approvalsReviewer"].clone();
    if creating {
        let mode = match preset["sandboxPolicy"]["type"].as_str() {
            Some("readOnly") => "read-only",
            Some("workspaceWrite") => "workspace-write",
            Some("dangerFullAccess") => "danger-full-access",
            _ => return Err(ApiError::new(409, "不支持此会话沙盒").into()),
        };
        params["sandbox"] = json!(mode);
        if mode == "workspace-write" {
            let sandbox = &preset["sandboxPolicy"];
            params["config"] = json!({
                "sandbox_workspace_write.writable_roots":sandbox["writableRoots"],
                "sandbox_workspace_write.network_access":sandbox["networkAccess"],
                "sandbox_workspace_write.exclude_tmpdir_env_var":sandbox["excludeTmpdirEnvVar"],
                "sandbox_workspace_write.exclude_slash_tmp":sandbox["excludeSlashTmp"]
            });
        }
    } else {
        params["sandboxPolicy"] = preset["sandboxPolicy"].clone();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_claude_mode_lists_are_served_while_refreshing_in_the_background() {
        // 用户要求继续缩短冷启动：启动 CLI 前核对权限模式名称不再因清单过期同步多跑一次 `claude --help`。
        let fresh = CLAUDE_MODE_FRESH - Duration::from_secs(1);
        let stale = CLAUDE_MODE_FRESH + Duration::from_secs(1);
        assert_eq!(mode_plan(None), ModePlan::Probe, "从未探测过只能同步等待");
        assert_eq!(mode_plan(Some((fresh, false))), ModePlan::Serve);
        assert_eq!(
            mode_plan(Some((fresh, true))),
            ModePlan::Serve,
            "一分钟内不重复探测失败得到的空清单"
        );
        assert_eq!(
            mode_plan(Some((stale, false))),
            ModePlan::ServeAndRefresh,
            "过期的非空清单先用，后台刷新"
        );
        assert_eq!(
            mode_plan(Some((stale, true))),
            ModePlan::Probe,
            "过期且为空的清单没有可用内容，需要同步探测"
        );
    }

    #[test]
    fn global_codex_updates_preserve_comments_and_unrelated_config() {
        let original = "# 用户配置\napproval_policy = \"on-request\" # 审批说明\n\
sandbox_mode = \"workspace-write\" # 沙盒说明\nmodel = \"fixture\"\n\n\
[mcp_servers.fixture]\ncommand = \"fixture-command\"\n";
        let updated = updated_config(
            "codex",
            original,
            &json!({
                "approvalPolicy":"never","sandboxMode":"danger-full-access"
            }),
        )
        .unwrap();
        assert_eq!(
            updated,
            original
                .replace("\"on-request\"", "\"never\"")
                .replace("\"workspace-write\"", "\"danger-full-access\"")
        );
        let view = global_view("codex", &updated).unwrap();
        assert_eq!(view["approvalPolicy"], "never");
        assert_eq!(view["sandboxMode"], "danger-full-access");
        let cleared = updated_config("codex", &updated, &json!({"approvalPolicy":""})).unwrap();
        assert!(!cleared.contains("approval_policy"));
        assert!(cleared.contains("sandbox_mode = \"danger-full-access\""));
        assert!(cleared.contains("[mcp_servers.fixture]"));
    }

    #[test]
    fn named_codex_profiles_and_invalid_fields_cannot_be_overwritten() {
        let original = "default_permissions = \"fixture\"\napproval_policy = { reject = { sandbox_approval = true } }\n";
        assert_eq!(
            global_view("codex", original).unwrap()["customApproval"],
            true
        );
        assert!(
            updated_config(
                "codex",
                original,
                &json!({"sandboxMode":"danger-full-access"})
            )
            .is_err()
        );
        assert!(updated_config("codex", original, &json!({"model":"different"})).is_err());
        assert!(updated_config("codex", original, &json!({"approvalPolicy":"invalid"})).is_err());
        assert!(
            updated_config("codex", "invalid = [", &json!({"approvalPolicy":"never"})).is_err()
        );
        let updated =
            updated_config("codex", original, &json!({"approvalPolicy":"on-request"})).unwrap();
        assert!(updated.contains("default_permissions = \"fixture\""));
    }

    #[test]
    fn global_claude_updates_only_default_mode_and_preserve_other_rules() {
        let original = json!({
            "permissions":{"defaultMode":"default","allow":["Read"],"ask":["Bash"],"deny":["Write"]},
            "hooks":{"Stop":[{"command":"fixture"}]},"enabledMcpjsonServers":["fixture"]
        });
        let text = serde_json::to_string_pretty(&original)
            .unwrap()
            .replace('\n', "\r\n");
        let updated =
            updated_config("claude", &text, &json!({"permissionMode":"acceptEdits"})).unwrap();
        assert!(updated.ends_with("\r\n"));
        let mut expected = original.clone();
        expected["permissions"]["defaultMode"] = json!("acceptEdits");
        assert_eq!(serde_json::from_str::<Value>(&updated).unwrap(), expected);
        let cleared = updated_config("claude", &updated, &json!({"permissionMode":""})).unwrap();
        expected["permissions"]
            .as_object_mut()
            .unwrap()
            .remove("defaultMode");
        assert_eq!(serde_json::from_str::<Value>(&cleared).unwrap(), expected);
        assert!(updated_config("claude", "[]", &json!({"permissionMode":"default"})).is_err());
        assert!(
            updated_config(
                "claude",
                "{\"permissions\":[]}",
                &json!({"permissionMode":"default"})
            )
            .is_err()
        );
        assert!(updated_config("claude", "{}", &json!({"permissionMode":"configured"})).is_err());
        assert!(
            updated_config(
                "claude",
                "{}",
                &json!({"permissionMode":"default","allow":[]})
            )
            .is_err()
        );
    }

    #[test]
    fn claude_recap_toggle_preserves_other_native_settings_and_file_format() {
        let original = json!({
            "permissions":{"defaultMode":"manual","deny":["Write"]},
            "model":"fixture-model","hooks":{"Stop":[{"command":"fixture"}]},
            "env":{"FIXTURE_SECRET":"must-stay-local"}
        });
        let text = format!(
            "\u{feff}{}\r\n",
            serde_json::to_string_pretty(&original)
                .unwrap()
                .replace('\n', "\r\n")
        );
        let disabled = updated_claude_recap(&text, false).unwrap();
        assert!(disabled.starts_with('\u{feff}'));
        assert!(disabled.ends_with("\r\n"));
        assert!(!disabled.replace("\r\n", "").contains('\n'));
        let mut expected = original;
        expected["awaySummaryEnabled"] = json!(false);
        assert_eq!(claude_recap_config(&disabled).unwrap(), expected);
        let enabled = updated_claude_recap(&disabled, true).unwrap();
        expected["awaySummaryEnabled"] = json!(true);
        assert_eq!(claude_recap_config(&enabled).unwrap(), expected);
        assert_eq!(
            updated_claude_recap("", false).unwrap(),
            "{\n  \"awaySummaryEnabled\": false\n}\n"
        );
        for invalid in ["{broken", "[]", "null", r#"{"awaySummaryEnabled":"false"}"#] {
            assert!(updated_claude_recap(invalid, false).is_err());
        }
    }

    #[test]
    fn claude_recap_default_only_fills_absent_values_and_preserves_explicit_choices() {
        let original = r#"{"model":"unchanged","permissions":{"defaultMode":"manual"}}"#;
        let updated = missing_claude_recap_default(original).unwrap().unwrap();
        let mut expected: Value = serde_json::from_str(original).unwrap();
        expected["awaySummaryEnabled"] = json!(false);
        assert_eq!(claude_recap_config(&updated).unwrap(), expected);
        assert!(missing_claude_recap_default(&updated).unwrap().is_none());
        for enabled in [true, false] {
            let explicit = updated_claude_recap(original, enabled).unwrap();
            assert!(missing_claude_recap_default(&explicit).unwrap().is_none());
        }
        assert!(missing_claude_recap_default("{broken").is_err());
        assert!(missing_claude_recap_default(r#"{"awaySummaryEnabled":null}"#).is_err());
    }

    #[test]
    fn claude_recap_saves_share_revision_checks_with_permission_updates() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("settings.json");
        std::fs::write(&path, r#"{"permissions":{"defaultMode":"manual"}}"#).unwrap();
        let (text, revision) = read_file(&path).unwrap();
        let stale_toggle = updated_claude_recap(&text, false).unwrap();
        let permissions =
            updated_config("claude", &text, &json!({"permissionMode":"acceptEdits"})).unwrap();
        save_file(&path, &permissions, &revision).unwrap();
        assert!(save_file(&path, &stale_toggle, &revision).is_err());
        let (latest, revision) = read_file(&path).unwrap();
        save_file(
            &path,
            &updated_claude_recap(&latest, false).unwrap(),
            &revision,
        )
        .unwrap();
        let saved = claude_recap_config(&read_file(&path).unwrap().0).unwrap();
        assert_eq!(saved["permissions"]["defaultMode"], "acceptEdits");
        assert_eq!(saved["awaySummaryEnabled"], false);
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn claude_recap_configuration_targets_are_bound_to_distribution_and_user() {
        let make_environment = |id: &str, distribution: &str, user: &str| {
            serde_json::from_value::<super::super::preferences::Environment>(json!({
                "id":id, "label":distribution, "distribution":distribution, "user":user,
                "home":format!("/home/{user}"), "claudeExecutable":"/fixture/bin/claude",
                "executables":{"claude":"/fixture/bin/claude"}, "configured":false, "error":null,
                "codexHome":format!("/home/{user}/.codex"), "claudeHome":format!("/home/{user}/.claude")
            }))
            .unwrap()
        };
        let environments = vec![
            make_environment("one", "fixture-a", "one"),
            make_environment("two", "fixture-a", "two"),
            make_environment("three", "fixture-b", "one"),
        ];
        let targets: Vec<_> = environments
            .iter()
            .map(|environment| {
                let id = super::super::instances::id(
                    "claude",
                    &environment.distribution,
                    &environment.user,
                );
                let target = config_target(&environments, &id).unwrap();
                assert_eq!(target.backend, "claude");
                assert_eq!(
                    target.path,
                    super::super::preferences::wsl_path(
                        &environment.distribution,
                        &format!("{}/settings.json", environment.claude_home),
                    )
                    .unwrap()
                );
                target.path
            })
            .collect();
        assert_ne!(targets[0], targets[1]);
        if cfg!(windows) {
            assert_ne!(targets[0], targets[2]);
        }
        assert!(config_target(&environments, "claude:local").is_err());
        assert!(config_target(&environments, "claude:wsl:unknown").is_err());
    }

    #[test]
    fn global_file_saves_reject_stale_revisions_without_losing_external_changes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        let missing = read_file(&path).unwrap().1;
        save_file(&path, "approval_policy = \"on-request\"\n", &missing).unwrap();
        let first = read_file(&path).unwrap().1;
        assert_ne!(first, missing);
        std::fs::write(&path, "# 外部更新\napproval_policy = \"never\"\n").unwrap();
        assert!(save_file(&path, "approval_policy = \"on-request\"\n", &first).is_err());
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "# 外部更新\napproval_policy = \"never\"\n"
        );
        let latest = read_file(&path).unwrap().1;
        save_file(&path, "approval_policy = \"on-request\"\n", &latest).unwrap();
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn open_in_codex_permissions_match_presets_and_reject_foreign_selections() {
        let instance = "codex:local";
        let args = |instance_id: &str, mode: &str| {
            codex_cli_permissions(
                instance,
                Some(&Selection {
                    instance_id: instance_id.into(),
                    mode: mode.into(),
                    revision: 1,
                }),
            )
        };
        assert!(codex_cli_permissions(instance, None).unwrap().is_empty());
        assert!(args(instance, "configured").unwrap().is_empty());
        assert!(args("codex:other", "full-access").is_err());
        assert!(args(instance, "--dangerously-bypass-approvals-and-sandbox").is_err());
        for (mode, sandbox, approval, reviewer) in [
            ("read-only", "read-only", "on-request", "user"),
            ("full-access", "danger-full-access", "never", "user"),
            ("auto", "workspace-write", "on-request", "user"),
            (
                "guardian-approvals",
                "workspace-write",
                "on-request",
                "auto_review",
            ),
        ] {
            let actual = args(instance, mode).unwrap();
            assert_eq!(
                &actual[..5],
                ["--sandbox", sandbox, "--ask-for-approval", approval, "-c"]
            );
            assert_eq!(actual[5], format!("approvals_reviewer={reviewer}"));
            if sandbox == "workspace-write" {
                assert_eq!(
                    &actual[6..],
                    [
                        "-c",
                        "sandbox_workspace_write.writable_roots=[]",
                        "-c",
                        "sandbox_workspace_write.network_access=false",
                        "-c",
                        "sandbox_workspace_write.exclude_tmpdir_env_var=false",
                        "-c",
                        "sandbox_workspace_write.exclude_slash_tmp=false",
                    ]
                );
            } else {
                assert_eq!(actual.len(), 6);
            }
        }
    }

    #[test]
    fn codex_full_access_and_workspace_presets_keep_approval_semantics() {
        let preset = codex_preset("full-access", "/fixture").unwrap();
        assert_eq!(preset["approvalPolicy"], "never");
        assert_eq!(preset["sandboxPolicy"]["type"], "dangerFullAccess");
        let mut params = json!({"threadId":"fixture","model":"unchanged"});
        apply_codex(
            &json!({"permissionMode":"auto"}),
            &mut params,
            "/fixture",
            false,
        )
        .unwrap();
        assert_eq!(params["approvalPolicy"], "on-request");
        assert_eq!(params["sandboxPolicy"]["type"], "workspaceWrite");
        assert_eq!(
            params["sandboxPolicy"]["writableRoots"],
            json!(["/fixture"])
        );
        assert_eq!(params["model"], "unchanged");
        for creating in [false, true] {
            let mut reviewed = json!({"threadId":"fixture"});
            apply_codex(
                &json!({"permissionMode":"guardian-approvals"}),
                &mut reviewed,
                "/fixture",
                creating,
            )
            .unwrap();
            assert_eq!(reviewed["approvalPolicy"], "on-request");
            assert_eq!(reviewed["approvalsReviewer"], "auto_review");
            if creating {
                assert_eq!(reviewed["sandbox"], "workspace-write");
                assert_eq!(
                    reviewed["config"]["sandbox_workspace_write.network_access"],
                    false
                );
            } else {
                assert_eq!(reviewed["sandboxPolicy"]["type"], "workspaceWrite");
                assert_eq!(reviewed["sandboxPolicy"]["networkAccess"], false);
            }
            apply_codex(
                &json!({"permissionMode":"auto"}),
                &mut reviewed,
                "/fixture",
                creating,
            )
            .unwrap();
            assert_eq!(reviewed["approvalsReviewer"], "user");
        }
        let legacy = codex_preset("read-only", "/fixture").unwrap();
        assert_eq!(legacy["sandboxPolicy"]["type"], "readOnly");
        assert_eq!(legacy["approvalPolicy"], "on-request");
        apply_codex(
            &json!({"permissionMode":"full-access"}),
            &mut params,
            "/fixture",
            true,
        )
        .unwrap();
        assert_eq!(params["sandbox"], "danger-full-access");
        assert_eq!(params["approvalPolicy"], "never");
        assert!(
            apply_codex(
                &json!({"permissionMode":"configured"}),
                &mut params,
                "/fixture",
                false
            )
            .is_err()
        );
        assert!(validate_mode("codex", &json!("bypassPermissions")).is_err());
        assert!(validate_mode("claude", &json!("full-access")).is_err());
    }

    #[test]
    fn configured_codex_permissions_preserve_native_restrictions() {
        let preset = codex_config_preset(&json!({"config":{
            "approval_policy":"on-request","sandbox_mode":"danger-full-access"
        }}))
        .unwrap();
        assert_eq!(
            preset["approvalPolicy"], "on-request",
            "完整访问范围不能自行变成免审批"
        );
        let preset = codex_config_preset(&json!({"config":{
            "approval_policy":"never","sandbox_mode":"workspace-write",
            "approvals_reviewer":"auto_review",
            "sandbox_workspace_write":{"writable_roots":["/extra"],"network_access":true}
        }}))
        .unwrap();
        let mut params = json!({});
        apply_codex(
            &json!({"permissionMode":"configured","permissionConfig":preset}),
            &mut params,
            "/fixture",
            true,
        )
        .unwrap();
        assert_eq!(params["sandbox"], "workspace-write");
        assert_eq!(params["approvalPolicy"], "never");
        assert_eq!(params["approvalsReviewer"], "auto_review");
        assert_eq!(
            params["config"]["sandbox_workspace_write.writable_roots"],
            json!(["/extra", "/fixture"])
        );
        assert_eq!(
            params["config"]["sandbox_workspace_write.network_access"],
            true
        );
        assert!(codex_config_preset(&json!({"config":{"approval_policy":"never"}})).is_err());
    }

    #[test]
    fn claude_help_modes_come_from_the_actual_permission_option() {
        let modes = modes_from_help(
            "  --permission-mode <mode>  choices: \"acceptEdits\", \"manual\", \"plan\", \"auto\"\n  --other \"bypassPermissions\"",
        );
        assert_eq!(modes, ["manual", "acceptEdits", "plan", "auto"]);
        assert!(modes_from_help("  --other \"bypassPermissions\"").is_empty());
    }

    #[tokio::test]
    async fn config_locks_isolate_distinct_instances_and_serialize_same_scope() {
        let scope_a = "test:scope:claude-wsl-a";
        let scope_b = "test:scope:codex-local";
        let guard_a = config_write_lock_for(scope_a).await;

        // 不同实例作用域的写锁与读锁必须立即获得，不得被慢 WSL 实例阻塞。
        let guard_b =
            tokio::time::timeout(Duration::from_millis(200), config_write_lock_for(scope_b))
                .await
                .expect("不同实例作用域写锁不应互相阻塞");
        drop(guard_b);

        // 同一实例作用域在写锁持有期间，后续写锁必须排队等待。
        let blocked =
            tokio::time::timeout(Duration::from_millis(40), config_write_lock_for(scope_a)).await;
        assert!(blocked.is_err(), "同实例作用域写锁必须互斥排队");

        drop(guard_a);
        let acquired =
            tokio::time::timeout(Duration::from_millis(200), config_write_lock_for(scope_a)).await;
        assert!(acquired.is_ok(), "释放写锁后同实例作用域应立即获锁");

        // 空作用域回落到 GLOBAL_CONFIG_SCOPE，与无参 config_write_lock 互斥。
        let global_guard = config_write_lock().await;
        let empty_blocked =
            tokio::time::timeout(Duration::from_millis(40), config_write_lock_for("  ")).await;
        assert!(
            empty_blocked.is_err(),
            "空作用域必须归一化到 __global__ 并与无参全局锁互斥"
        );
        drop(global_guard);
    }
}
