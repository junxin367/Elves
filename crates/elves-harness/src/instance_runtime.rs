//! 会话实例运行时信息（版本、可执行路径、安装来源）与新版本识别、手动升级逻辑。
//!
//! 用户要求（2026-12-06）：
//! 1. 在「设置 → 会话实例」页展示当前实例的真实版本和程序路径（Codex 复用 codex_service 实际选路，
//!    避免与 PATH 首项不一致）。
//! 2. 增加新版本识别与手动升级：Codex npm/pnpm 走两步「检查更新 → 手动升级」，Codex App 运行时目录
//!    诚实标为「外部托管」仅识别版本不强行覆盖；Claude 与 Antigravity 严格经各自官方 CLI
//!    （`claude update` / `agy update`）一步检查并升级，不绕过 CLI 直连私有上游接口。
//! 3. 所有子进程统一经 `crate::process::hidden_tokio_command` 无窗口启动；Antigravity 版本探测同步注入
//!    `AGY_CLI_DISABLE_AUTO_UPDATE=true` 并登记 `lease_helper`，Claude 探测注入 `DISABLE_AUTOUPDATER=1`。

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use anyhow::Context;
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::Mutex;

use crate::antigravity::agy_update::{
    self, AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE, ManualUpdateBlocked,
    UpdateOutcome,
};
use crate::permissions::ConfigFile;
use crate::{ApiError, WebState};

// 用户要求提升设置页切换实例速度：CLI 版本属于低频变化元数据，缓存窗口与模型目录对齐为 5 分钟；
// 手动「重新读取」（force=true）、升级或安装成功时会显式失效并重新探测。
const VERSION_CACHE_TTL: Duration = Duration::from_secs(300);
const UPDATE_CHECK_CACHE_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const UPDATE_CHECK_HTTP_TIMEOUT: Duration = Duration::from_secs(12);
const UPGRADE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const OUTPUT_LIMIT: usize = 16 * 1024;
const CODEX_NPM_REGISTRY_URL: &str = "https://registry.npmjs.org/@openai/codex";
const CODEX_WINDOWS_INSTALL_SCRIPT_URL: &str = "https://chatgpt.com/codex/install.ps1";
const CODEX_UNIX_INSTALL_SCRIPT_URL: &str = "https://chatgpt.com/codex/install.sh";
const CLAUDE_WINDOWS_INSTALL_SCRIPT_URL: &str = "https://claude.ai/install.ps1";
const AGY_WINDOWS_INSTALL_SCRIPT_URL: &str = "https://antigravity.google/cli/install.ps1";

#[derive(Clone, Debug)]
struct CachedCodexRuntime {
    at: Instant,
    path: String,
    version: Option<String>,
    error: Option<String>,
}

#[derive(Clone, Debug)]
struct CachedUpdateCheck {
    at: Instant,
    checked_at_ms: u64,
    latest_version: Option<String>,
    install_tag: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum InstallKind {
    OfficialInstaller,
    Homebrew,
    Npm,
    Pnpm,
    NativeCli,
    External,
    Missing,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct InstallClassification {
    pub kind: InstallKind,
    pub strategy: &'static str,
    pub source_label: String,
    pub external_reason: String,
}

#[derive(Clone, Debug)]
pub(super) struct ProbedRuntime {
    pub path: String,
    pub version: Option<String>,
    pub version_error: String,
}

#[derive(Clone, Debug)]
pub(super) struct UpgradeExecution {
    pub ok: bool,
    pub previous_version: Option<String>,
    pub current_version: Option<String>,
    pub upgraded: bool,
    pub up_to_date: bool,
    pub message: String,
    pub output: String,
}

#[derive(Clone, Debug)]
pub(super) struct InstallExecution {
    pub ok: bool,
    pub installed: bool,
    pub version: Option<String>,
    pub path: String,
    pub message: String,
    pub output: String,
}

type CodexCache = Option<CachedCodexRuntime>;
type ClaudeVersionCache = BTreeMap<String, (Instant, Result<String, String>)>;
type AgyVersionCache = BTreeMap<String, (Instant, Result<((u64, u64, u64), String), String>)>;
type UpdateCheckCache = BTreeMap<String, CachedUpdateCheck>;

static CODEX_RUNTIME_CACHE: OnceLock<Mutex<CodexCache>> = OnceLock::new();
static CLAUDE_VERSION_CACHE: OnceLock<Mutex<ClaudeVersionCache>> = OnceLock::new();
static AGY_VERSION_CACHE: OnceLock<Mutex<AgyVersionCache>> = OnceLock::new();
static UPDATE_CHECK_CACHE: OnceLock<Mutex<UpdateCheckCache>> = OnceLock::new();
static UPGRADING_INSTANCES: OnceLock<std::sync::Mutex<HashSet<String>>> = OnceLock::new();

fn upgrading_set() -> &'static std::sync::Mutex<HashSet<String>> {
    UPGRADING_INSTANCES.get_or_init(|| std::sync::Mutex::new(HashSet::new()))
}

pub(crate) fn is_upgrading(instance_id: &str) -> bool {
    // 仅反映用户手动触发的升级/安装（UPGRADING_INSTANCES）；后台静默 agy_update 按产品规则对用户完全无感，
    // 绝不透出到设置页 updating 状态，避免泄露后台更新提示或把设置页锁死。
    upgrading_set()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(instance_id)
}

struct UpgradeGuard {
    instance_id: String,
}

impl UpgradeGuard {
    fn acquire(instance_id: &str) -> Result<Self, ApiError> {
        let mut set = upgrading_set().lock().unwrap_or_else(|e| e.into_inner());
        if !set.insert(instance_id.to_owned()) {
            return Err(ApiError::new(409, "该实例正在升级中，请稍候。"));
        }
        Ok(Self {
            instance_id: instance_id.to_owned(),
        })
    }
}

impl Drop for UpgradeGuard {
    fn drop(&mut self) {
        upgrading_set()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.instance_id);
    }
}

pub(super) fn parse_semver_tuple(text: &str) -> Option<(u64, u64, u64)> {
    parse_semver_display(text).map(|(tuple, _)| tuple)
}

/// 从 CLI `--version` 或 ACP `agentInfo.version` 输出中提取严格三段 SemVer 版本号
/// （支持 `1.5.24`、`v1.5.28`、`2.1.336 (Claude Code)`、`agy 2.4.10-beta.1`、`codex-cli 0.169.0-alpha.11.1`）。
pub(crate) fn parse_semver_display(text: &str) -> Option<((u64, u64, u64), String)> {
    for raw_token in text.split(|c: char| c.is_whitespace() || matches!(c, '(' | ')' | ',' | ';')) {
        let token = raw_token.trim().trim_start_matches(['v', 'V']);
        if token.is_empty() {
            continue;
        }
        let core = token.split(['-', '+']).next().unwrap_or(token);
        let mut parts = core.split('.');
        let (Some(a), Some(b), Some(c)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        if parts.next().is_some() {
            continue;
        }
        if let (Ok(major), Ok(minor), Ok(patch)) =
            (a.parse::<u64>(), b.parse::<u64>(), c.parse::<u64>())
        {
            return Some(((major, minor, patch), token.to_owned()));
        }
    }
    None
}

fn env_location_label(distribution: &str, user: &str) -> String {
    if distribution.is_empty() {
        if cfg!(windows) {
            "Windows 本机".into()
        } else {
            "本机".into()
        }
    } else if user.is_empty() {
        format!("WSL {distribution}")
    } else {
        format!("WSL {distribution}（用户 {user}）")
    }
}

fn normalize_path_slashes(path: &str) -> String {
    path.trim().replace('\\', "/").to_ascii_lowercase()
}

fn candidate_normalized_install_paths(path: &str) -> Vec<String> {
    let mut norms = vec![normalize_path_slashes(path)];
    let raw_path = Path::new(path.trim());
    if let Ok(target) = std::fs::read_link(raw_path) {
        let resolved = if target.is_absolute() {
            target
        } else {
            raw_path
                .parent()
                .map(|parent| parent.join(&target))
                .unwrap_or(target)
        };
        let norm = normalize_path_slashes(&resolved.to_string_lossy());
        if !norms.contains(&norm) {
            norms.push(norm);
        }
    }
    if let Ok(canon) = std::fs::canonicalize(raw_path) {
        let norm = normalize_path_slashes(&canon.to_string_lossy());
        if !norms.contains(&norm) {
            norms.push(norm);
        }
    }
    norms
}

pub(super) fn is_codex_official_installer_path(path: &str) -> bool {
    candidate_normalized_install_paths(path).iter().any(|norm| {
        norm.contains("/programs/openai/codex/bin/")
            || norm.ends_with("/programs/openai/codex/bin/codex.exe")
            || norm.ends_with("/programs/openai/codex/bin/codex")
            || norm.contains("/.codex/packages/standalone/")
    })
}

pub(super) fn is_codex_app_runtime_path(path: &str) -> bool {
    if is_codex_official_installer_path(path) {
        return false;
    }
    candidate_normalized_install_paths(path).iter().any(|norm| {
        norm.contains("/openai/codex/bin/")
            || norm.ends_with("/openai/codex/bin/codex.exe")
            || norm.ends_with("/openai/codex/bin/codex")
    })
}

fn is_homebrew_codex_path(path: &str) -> bool {
    candidate_normalized_install_paths(path)
        .iter()
        .any(|norm| norm.contains("/caskroom/codex/") || norm.contains("/cellar/codex/"))
}

fn is_npm_codex_path(path: &str) -> bool {
    if candidate_normalized_install_paths(path).iter().any(|norm| {
        norm.contains("/node_modules/@openai/codex")
            || norm.contains("/npm/codex.cmd")
            || norm.ends_with("/npm/codex")
            || norm.ends_with("/npm/codex.exe")
            || norm.contains("/.npm-global/bin/codex")
    }) {
        return true;
    }
    let p = Path::new(path);
    if let Some(parent) = p.parent() {
        if parent
            .join("node_modules")
            .join("@openai")
            .join("codex")
            .join("package.json")
            .is_file()
            || parent.parent().is_some_and(|root| {
                root.join("lib")
                    .join("node_modules")
                    .join("@openai")
                    .join("codex")
                    .join("package.json")
                    .is_file()
            })
        {
            return true;
        }
    }
    false
}

fn is_pnpm_codex_path(path: &str) -> bool {
    candidate_normalized_install_paths(path)
        .iter()
        .any(|norm| norm.contains("/pnpm/codex") || norm.contains("/.local/share/pnpm/codex"))
}

/// 按后端与可执行文件路径诚实分类安装来源及升级策略。
pub(super) fn classify_install(
    backend: &str,
    path: &str,
    distribution: &str,
    user: &str,
) -> InstallClassification {
    let location = env_location_label(distribution, user);
    let trimmed = path.trim();
    if trimmed.is_empty() {
        let installable =
            distribution.is_empty() && matches!(backend, "codex" | "claude" | "antigravity");
        return InstallClassification {
            kind: InstallKind::Missing,
            strategy: if installable {
                "installable"
            } else {
                "unsupported"
            },
            source_label: format!("未安装 · {location}"),
            external_reason: String::new(),
        };
    }
    let norm = normalize_path_slashes(trimmed);
    match backend {
        "codex" => {
            if is_codex_official_installer_path(trimmed) {
                InstallClassification {
                    kind: InstallKind::OfficialInstaller,
                    strategy: "two-step",
                    source_label: format!("官方安装器 · {location}"),
                    external_reason: String::new(),
                }
            } else if is_codex_app_runtime_path(trimmed) {
                InstallClassification {
                    kind: InstallKind::External,
                    strategy: "external",
                    source_label: format!("Codex App 托管 · {location}"),
                    external_reason: "当前路径由 Codex App 托管，请通过 Codex App 更新。".into(),
                }
            } else if is_homebrew_codex_path(trimmed) {
                InstallClassification {
                    kind: InstallKind::Homebrew,
                    strategy: "two-step",
                    source_label: format!("Homebrew 安装 · {location}"),
                    external_reason: String::new(),
                }
            } else if is_npm_codex_path(trimmed) {
                InstallClassification {
                    kind: InstallKind::Npm,
                    strategy: "two-step",
                    source_label: format!("npm 全局安装 · {location}"),
                    external_reason: String::new(),
                }
            } else if is_pnpm_codex_path(trimmed) {
                InstallClassification {
                    kind: InstallKind::Pnpm,
                    strategy: "two-step",
                    source_label: format!("pnpm 全局安装 · {location}"),
                    external_reason: String::new(),
                }
            } else {
                InstallClassification {
                    kind: InstallKind::External,
                    strategy: "external",
                    source_label: format!("独立安装 · {location}"),
                    external_reason: "无法确认该路径对应的包管理器，请通过原安装方式更新。".into(),
                }
            }
        }
        "claude" => {
            let prefix = if norm.contains("/.local/bin/") || norm.contains("/.claude/") {
                "原生安装器"
            } else if norm.contains("/npm/")
                || norm.contains("/.npm-global/")
                || norm.contains("/node_modules/")
            {
                "npm 安装"
            } else {
                "原生 CLI"
            };
            InstallClassification {
                kind: InstallKind::NativeCli,
                strategy: "one-step",
                source_label: format!("{prefix} · {location}"),
                external_reason: String::new(),
            }
        }
        "antigravity" => InstallClassification {
            kind: InstallKind::NativeCli,
            strategy: "one-step",
            source_label: format!("官方安装器 · {location}"),
            external_reason: String::new(),
        },
        _ => InstallClassification {
            kind: InstallKind::External,
            strategy: "unsupported",
            source_label: location,
            external_reason: String::new(),
        },
    }
}

pub(super) fn auto_update_description(backend: &str) -> &'static str {
    match backend {
        "codex" => {
            "写入 config.toml 关闭启动更新检查（check_for_update_on_startup = false），不影响手动升级。"
        }
        "claude" => {
            "在原生配置写入 env.DISABLE_AUTOUPDATER = \"1\"，阻止 Claude CLI 后台自动更新，不影响手动升级。"
        }
        "antigravity" => {
            "停止 Elves 在启动与空闲时自动执行 agy update，仅保留手动升级；子进程仍禁用自带弹窗自更新。"
        }
        _ => "开启后停止自动升级，仅保留手动升级。",
    }
}

pub(super) fn install_description(backend: &str) -> &'static str {
    match backend {
        "codex" => "本机尚未安装 Codex CLI，点击右侧经 OpenAI 官方安装脚本一键安装。",
        "claude" => {
            if cfg!(windows) {
                "本机尚未安装 Claude CLI，点击右侧经 Anthropic 官方安装脚本一键安装（需已安装 Git for Windows）。"
            } else {
                "本机尚未安装 Claude CLI，点击右侧经 Anthropic 官方安装脚本一键安装。"
            }
        }
        "antigravity" => "本机尚未安装 Antigravity CLI，点击右侧经 Google 官方安装脚本一键安装。",
        _ => "本机尚未安装此 CLI。",
    }
}

/// 探测 Antigravity CLI 版本（同时满足 `>= 1.5.15` 自动压缩门禁与页面展示，统一注入禁用自更新环境变量并登记 helper 租约）。
pub(super) async fn probe_antigravity_version(
    config: &crate::antigravity::acp::EnvConfig,
    force: bool,
) -> Result<((u64, u64, u64), String), String> {
    let key = format!("{}:{}", config.instance_id(), config.executable);
    let cache = AGY_VERSION_CACHE.get_or_init(|| Mutex::new(BTreeMap::new()));
    if !force {
        if let Some((at, result)) = cache.lock().await.get(&key)
            && at.elapsed() < VERSION_CACHE_TTL
        {
            return result.clone();
        }
    }
    if let Err(err) = crate::instances::validate_instance_env_config(config) {
        return Err(err.to_string());
    }
    #[cfg(test)]
    if config.executable == "/fixture/agy" {
        return Ok(((1, 5, 15), "1.5.15".to_owned()));
    }
    // 严格遵守 Antigravity 协议约束：任何 Elves 拉起的 agy 进程都必须设置 AGY_CLI_DISABLE_AUTO_UPDATE=true
    // 并登记 lease_helper，避免自带更新进程在 Windows 上弹窗或与后台更新撞车。
    let _lease = agy_update::lease_helper(config);
    let command = if config.is_local() {
        let mut cmd = crate::process::hidden_tokio_command(&config.executable);
        cmd.arg("--version")
            .env(AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE);
        if let Some(base) = directories::BaseDirs::new()
            && base.home_dir().is_dir()
        {
            cmd.current_dir(base.home_dir());
        }
        cmd
    } else {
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
            "AGY_CLI_DISABLE_AUTO_UPDATE=true exec \"$@\"",
            "--",
            &config.executable,
            "--version",
        ]);
        cmd
    };
    let result = match crate::preferences::output(command).await {
        Ok(bytes) => {
            let text = String::from_utf8_lossy(&bytes);
            parse_semver_display(&text).ok_or_else(|| "Antigravity CLI 版本输出无法识别".to_owned())
        }
        Err(err) => Err(err.message),
    };
    cache
        .lock()
        .await
        .insert(key, (Instant::now(), result.clone()));
    result
}

pub(crate) async fn invalidate_antigravity_version_cache(instance_id: &str) {
    if let Some(cache) = AGY_VERSION_CACHE.get() {
        cache
            .lock()
            .await
            .retain(|key, _| !key.starts_with(&format!("{instance_id}:")));
    }
}

/// 探测目标本机或 WSL Claude CLI 版本（固定于 Home 目录、注入 `DISABLE_AUTOUPDATER=1` 避免探测触发副作用）。
pub(super) async fn probe_claude_version(
    config: &crate::claude::WslConfig,
    force: bool,
) -> Result<String, String> {
    if config.executable.trim().is_empty() {
        return Err("未检测到 Claude CLI 可执行文件".into());
    }
    let key = format!(
        "{}:{}:{}",
        config.distribution, config.user, config.executable
    );
    let cache = CLAUDE_VERSION_CACHE.get_or_init(|| Mutex::new(BTreeMap::new()));
    if !force {
        if let Some((at, result)) = cache.lock().await.get(&key)
            && at.elapsed() < VERSION_CACHE_TTL
        {
            return result.clone();
        }
    }
    #[cfg(test)]
    if config.executable == "/fixture/claude" || config.executable == "/fixture/bin/claude" {
        return Ok("2.1.336".to_owned());
    }
    let mut command = match crate::claude::Claude::home_probe_command(config) {
        Ok(cmd) => cmd,
        Err(err) => return Err(err.to_string()),
    };
    command.arg("--version");
    let result = match crate::preferences::output(command).await {
        Ok(bytes) => {
            let text = String::from_utf8_lossy(&bytes);
            parse_semver_display(&text)
                .map(|(_, display)| display)
                .ok_or_else(|| "Claude CLI 版本输出无法识别".to_owned())
        }
        Err(err) => Err(err.message),
    };
    cache
        .lock()
        .await
        .insert(key, (Instant::now(), result.clone()));
    result
}

pub(super) async fn invalidate_claude_version_cache(config: &crate::claude::WslConfig) {
    if let Some(cache) = CLAUDE_VERSION_CACHE.get() {
        let key = format!(
            "{}:{}:{}",
            config.distribution, config.user, config.executable
        );
        cache.lock().await.remove(&key);
    }
    crate::instance_settings::invalidate_claude_capability_caches(config).await;
}

/// 探测本机 Codex 实际选中的运行时路径与版本（复用 `codex_service::selected_runtime` 排序逻辑）。
pub(super) async fn probe_local_codex_runtime(
    fallback_executable: &str,
    force: bool,
) -> ProbedRuntime {
    #[cfg(test)]
    if fallback_executable.starts_with("/fixture") {
        return ProbedRuntime {
            path: fallback_executable.to_owned(),
            version: Some("0.170.0".to_owned()),
            version_error: String::new(),
        };
    }
    let cache = CODEX_RUNTIME_CACHE.get_or_init(|| Mutex::new(None));
    if !force {
        if let Some(entry) = cache.lock().await.as_ref()
            && entry.at.elapsed() < VERSION_CACHE_TTL
            && (entry.path.is_empty() || Path::new(&entry.path).is_file())
        {
            return ProbedRuntime {
                path: entry.path.clone(),
                version: entry.version.clone(),
                version_error: entry.error.clone().unwrap_or_default(),
            };
        }
    }
    let (path, version, error) = match crate::codex_service::selected_runtime().await {
        Some(selected) => {
            let path_str = selected.path.to_string_lossy().into_owned();
            let ver = selected.version.map(|v| v.raw).or_else(|| {
                crate::cli_wrapper::probe_codex_cli_version(&selected.path).map(|v| v.raw)
            });
            let err = if ver.is_none() {
                Some("未能读取 Codex CLI 版本输出".to_owned())
            } else {
                None
            };
            (path_str, ver, err)
        }
        None => {
            let path_str = fallback_executable.trim().to_owned();
            if path_str.is_empty()
                || crate::cli_wrapper::is_desktop_codex_path(Path::new(&path_str))
            {
                (
                    String::new(),
                    None,
                    Some("未检测到 Codex CLI 可执行文件".to_owned()),
                )
            } else {
                let ver = crate::cli_wrapper::probe_codex_cli_version(Path::new(&path_str))
                    .map(|v| v.raw);
                let err = if ver.is_none() {
                    Some("未能读取 Codex CLI 版本输出".to_owned())
                } else {
                    None
                };
                (path_str, ver, err)
            }
        }
    };
    *cache.lock().await = Some(CachedCodexRuntime {
        at: Instant::now(),
        path: path.clone(),
        version: version.clone(),
        error: error.clone(),
    });
    ProbedRuntime {
        path,
        version,
        version_error: error.unwrap_or_default(),
    }
}

pub(super) async fn invalidate_codex_runtime_cache() {
    if let Some(cache) = CODEX_RUNTIME_CACHE.get() {
        *cache.lock().await = None;
    }
}

fn update_cache_key(instance_id: &str, path: &str) -> String {
    format!("{instance_id}:{}", normalize_path_slashes(path))
}

/// 按当前版本通道从 npm dist-tags 中选取目标最新版本：
/// - 稳定版仅比较 `latest`；
/// - 预发布版（如 `0.169.0-alpha.11.1`）在 `latest` 与 `alpha` 中取较新者，避免误把 alpha 用户降级到旧稳定版。
pub(super) fn select_codex_update_target(
    current_version: Option<&str>,
    dist_tags: &Value,
) -> Option<(String, String)> {
    let latest_raw = dist_tags["latest"]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let alpha_raw = dist_tags["alpha"]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let is_prerelease = current_version.is_some_and(|v| v.contains('-'));
    if !is_prerelease {
        return latest_raw.map(|v| (v.to_owned(), "latest".to_owned()));
    }
    match (latest_raw, alpha_raw) {
        (Some(latest), Some(alpha)) => {
            match (
                crate::cli_wrapper::parse_codex_cli_version(latest),
                crate::cli_wrapper::parse_codex_cli_version(alpha),
            ) {
                (Some(l), Some(a))
                    if crate::cli_wrapper::compare_codex_versions(&a, &l) == Ordering::Greater =>
                {
                    Some((alpha.to_owned(), "alpha".to_owned()))
                }
                _ => Some((latest.to_owned(), "latest".to_owned())),
            }
        }
        (Some(latest), None) => Some((latest.to_owned(), "latest".to_owned())),
        (None, Some(alpha)) => Some((alpha.to_owned(), "alpha".to_owned())),
        (None, None) => None,
    }
}

pub(super) fn is_newer_codex_version(current: Option<&str>, candidate: Option<&str>) -> bool {
    let (Some(current), Some(candidate)) = (current, candidate) else {
        return false;
    };
    let (Some(cur), Some(cand)) = (
        crate::cli_wrapper::parse_codex_cli_version(current),
        crate::cli_wrapper::parse_codex_cli_version(candidate),
    ) else {
        return false;
    };
    crate::cli_wrapper::compare_codex_versions(&cand, &cur) == Ordering::Greater
}

async fn read_cached_update_check(instance_id: &str, path: &str) -> Option<CachedUpdateCheck> {
    let cache = UPDATE_CHECK_CACHE.get_or_init(|| Mutex::new(BTreeMap::new()));
    let key = update_cache_key(instance_id, path);
    cache
        .lock()
        .await
        .get(&key)
        .filter(|entry| entry.at.elapsed() < UPDATE_CHECK_CACHE_TTL)
        .cloned()
}

async fn clear_cached_update_check(instance_id: &str) {
    if let Some(cache) = UPDATE_CHECK_CACHE.get() {
        let prefix = format!("{instance_id}:");
        cache
            .lock()
            .await
            .retain(|key, _| !key.starts_with(&prefix));
    }
}

/// 查询公共 npm 注册表检测 `@openai/codex` 最新版本（仅用于 Codex 实例）。
pub(super) async fn check_codex_update(
    instance_id: &str,
    path: &str,
    current_version: Option<&str>,
    authorization: &crate::HarnessAuthorization,
) -> Result<(Option<String>, bool, u64), ApiError> {
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    let client = reqwest::Client::builder()
        .timeout(UPDATE_CHECK_HTTP_TIMEOUT)
        .user_agent(format!("Elves/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|err| ApiError::new(502, format!("无法初始化版本检查客户端：{err}")))?;
    let response = client
        .get(CODEX_NPM_REGISTRY_URL)
        .header(
            reqwest::header::ACCEPT,
            "application/vnd.npm.install-v1+json",
        )
        .send()
        .await
        .map_err(|err| ApiError::new(502, format!("检查新版本失败：{err}")))?;
    if !response.status().is_success() {
        return Err(ApiError::new(
            502,
            format!("版本源返回异常状态码 HTTP {}", response.status().as_u16()),
        ));
    }
    let body: Value = response
        .json()
        .await
        .map_err(|err| ApiError::new(502, format!("无法解析版本元数据：{err}")))?;
    let Some((latest, tag)) = select_codex_update_target(current_version, &body["dist-tags"])
    else {
        return Err(ApiError::new(502, "版本源未返回有效的最新版本号"));
    };
    let checked_at_ms = elves_core::now_ms();
    let has_update = is_newer_codex_version(current_version, Some(&latest));
    let cache = UPDATE_CHECK_CACHE.get_or_init(|| Mutex::new(BTreeMap::new()));
    cache.lock().await.insert(
        update_cache_key(instance_id, path),
        CachedUpdateCheck {
            at: Instant::now(),
            checked_at_ms,
            latest_version: Some(latest.clone()),
            install_tag: tag,
        },
    );
    Ok((Some(latest), has_update, checked_at_ms))
}

/// 构造返回给前端「版本与升级」卡片的统一 `runtime` 视图对象。
pub(super) async fn build_runtime_view(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance_id: &str,
    probed: ProbedRuntime,
    antigravity_active_sessions: usize,
) -> Value {
    let class = classify_install(
        &target.backend,
        &probed.path,
        &environment.distribution,
        &environment.user,
    );
    let cached_check = if target.backend == "codex" && !probed.path.is_empty() {
        read_cached_update_check(instance_id, &probed.path).await
    } else {
        None
    };
    let latest_version = cached_check.as_ref().and_then(|c| c.latest_version.clone());
    let has_update = if target.backend == "codex" {
        is_newer_codex_version(probed.version.as_deref(), latest_version.as_deref())
    } else {
        false
    };
    let last_checked_at_ms = cached_check.as_ref().map(|c| c.checked_at_ms);

    // 与 execute_manual_upgrade 保持一致：Antigravity（含 WSL）与本机 Codex 在存在活跃会话时都会拒绝强杀升级，
    // 这里统一提前反馈「会话占用」，避免前端显示可用按钮点击后必然返回 409。
    let blocked_reason = match target.backend.as_str() {
        "antigravity" if antigravity_active_sessions > 0 => {
            format!(
                "当前有 {antigravity_active_sessions} 个进行中的会话，为避免中断任务请待会话结束后再升级。"
            )
        }
        "codex" if instance_id == "codex:local" && class.strategy == "two-step" => {
            let active = codex_active_blocker_count(state).await;
            if active > 0 {
                format!("当前有 {active} 个进行中的会话，为避免文件占用请待会话结束后再升级。")
            } else {
                String::new()
            }
        }
        _ => String::new(),
    };

    let installed = !probed.path.is_empty();
    json!({
        "installed": installed,
        "version": probed.version,
        "path": probed.path,
        "installSource": class.source_label,
        "updateStrategy": class.strategy,
        "latestVersion": latest_version,
        "hasUpdate": has_update,
        "lastCheckedAtMs": last_checked_at_ms,
        "updating": is_upgrading(instance_id),
        "blockedReason": blocked_reason,
        "externalReason": class.external_reason,
        "versionError": probed.version_error,
        "autoUpdateDescription": auto_update_description(&target.backend),
        "installDescription": if !installed && class.strategy == "installable" {
            install_description(&target.backend)
        } else {
            ""
        },
    })
}

/// 统计当前是否存在无法安全停服释放的活跃 Codex 会话（复用 `HarnessService::inspect_maintenance_blockers`）。
async fn codex_active_blocker_count(state: &WebState) -> usize {
    state
        .controller
        .engines
        .codex()
        .inspect_maintenance_blockers(Duration::ZERO, "harness.upgrade_server_check_failed")
        .await
        .blockers
        .len()
}

/// 升级/退出登录 Codex 前确认授权及无活跃会话，并优雅释放空闲私有 `codex app-server` 与残留断连句柄。
pub(super) async fn prepare_codex_maintenance(
    state: &WebState,
    authorization: &crate::HarnessAuthorization,
    action_label: &str,
) -> Result<(), ApiError> {
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    let snapshot = state
        .controller
        .engines
        .codex()
        .inspect_maintenance_blockers(
            Duration::from_secs(1),
            "harness.upgrade_server_check_failed",
        )
        .await;
    if !snapshot.blockers.is_empty() {
        if snapshot
            .blockers
            .iter()
            .all(crate::codex::is_unknown_private_server_blocker)
        {
            return Err(ApiError::new(
                409,
                format!(
                    "无法确认后台 Codex 服务的会话状态，为避免中断任务暂不执行{action_label}。"
                ),
            ));
        }
        return Err(ApiError::new(
            409,
            format!(
                "当前有 {} 个进行中的 Codex 会话或待处理操作，为避免中断任务请待结束后再{action_label}。",
                snapshot.blockers.len()
            ),
        ));
    }
    // 仅停止已经过 inspect_maintenance_blockers 确认空闲的脱离私有服务，绝不盲杀未经核对的后台服务。
    if let Some(server) = snapshot
        .unconnected_server
        .filter(crate::codex_server::alive)
    {
        crate::codex_server::stop(&server).map_err(|_| {
            ApiError::new(
                409,
                format!("无法停止后台 Codex 服务，请稍后重试{action_label}。"),
            )
        })?;
    }
    state.controller.engines.codex().release().await;
    if snapshot.transport == crate::codex::HandoffStatus::PrivateServer
        && let Some(server) = snapshot.runtime_server.as_ref()
        && crate::codex_server::alive(server)
    {
        crate::codex_server::stop(server).map_err(|_| {
            ApiError::new(
                409,
                format!("无法停止后台 Codex 服务，请稍后重试{action_label}。"),
            )
        })?;
    }
    Ok(())
}

/// 升级 Codex 前确认授权及无活跃会话，并优雅释放空闲私有 `codex app-server` 与残留断连句柄，避免 `EBUSY` 文件锁。
async fn prepare_codex_upgrade(
    state: &WebState,
    authorization: &crate::HarnessAuthorization,
) -> Result<(), ApiError> {
    prepare_codex_maintenance(state, authorization, "升级").await
}

#[derive(Debug)]
pub(crate) enum ChildOutputOutcome {
    Completed { success: bool, output: String },
    TimedOut { message: String },
}

#[derive(Debug)]
pub(crate) enum ChildOutputError {
    MissingPipe(&'static str),
    WaitFailed(std::io::Error),
}

/// 异步限长读取子进程输出流：最多保留 `limit` 字节，超出上限后继续读空管道，
/// 避免子进程因管道写满阻塞，返回 UTF-8 有损解码结果。
pub(crate) async fn read_limited_async(mut reader: impl AsyncRead + Unpin, limit: usize) -> String {
    let mut out = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            // 超出上限后继续读空管道，避免子进程因管道写满而卡住。
            Ok(n) => {
                let room = limit.saturating_sub(out.len());
                out.extend_from_slice(&chunk[..n.min(room)]);
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

async fn read_combined_child_streams(
    stdout: tokio::process::ChildStdout,
    stderr: tokio::process::ChildStderr,
    output_limit: usize,
) -> String {
    let (out, err) = tokio::join!(
        read_limited_async(stdout, output_limit),
        read_limited_async(stderr, output_limit)
    );
    [out.trim(), err.trim()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn child_timeout_outcome(label: &str, timeout: Duration) -> ChildOutputOutcome {
    ChildOutputOutcome::TimedOut {
        message: format!(
            "{label} 超过 {} 分钟仍未完成，已取消",
            timeout.as_secs() / 60
        ),
    }
}

/// 在指定超时内并发限长读取子进程 stdout/stderr 并等待退出；
/// 超时后立即发起 `start_kill` 并返回统一超时文案，由各调用方保留各自的错误映射。
pub(crate) async fn collect_child_output_with_timeout(
    child: &mut tokio::process::Child,
    label: &str,
    timeout: Duration,
    output_limit: usize,
) -> Result<ChildOutputOutcome, ChildOutputError> {
    let stdout = child
        .stdout
        .take()
        .ok_or(ChildOutputError::MissingPipe("stdout"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or(ChildOutputError::MissingPipe("stderr"))?;
    let finished = tokio::time::timeout(timeout, async {
        let combined = read_combined_child_streams(stdout, stderr, output_limit).await;
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status.success(), combined))
    })
    .await;
    match finished {
        Ok(Ok((success, output))) => Ok(ChildOutputOutcome::Completed { success, output }),
        Ok(Err(err)) => Err(ChildOutputError::WaitFailed(err)),
        Err(_) => {
            let _ = child.start_kill();
            Ok(child_timeout_outcome(label, timeout))
        }
    }
}

/// 在指定超时内并发限长读取受管 WSL 子进程 stdout/stderr 并等待退出；
/// 超时或外部取消时统一经 `SupervisedWslChild` 4 阶段有界优雅关闭（严禁 0ms `start_kill`）。
pub(crate) async fn collect_supervised_child_output_with_timeout(
    mut supervised: crate::wsl_gateway::SupervisedWslChild,
    label: &str,
    timeout: Duration,
    output_limit: usize,
) -> Result<ChildOutputOutcome, ChildOutputError> {
    let stdout = supervised
        .take_stdout()
        .ok_or(ChildOutputError::MissingPipe("stdout"))?;
    let stderr = supervised
        .take_stderr()
        .ok_or(ChildOutputError::MissingPipe("stderr"))?;
    let finished = tokio::time::timeout(timeout, async {
        let combined = read_combined_child_streams(stdout, stderr, output_limit).await;
        let status = supervised.wait().await?;
        Ok::<_, std::io::Error>((status.success(), combined))
    })
    .await;
    match finished {
        Ok(Ok((success, output))) => Ok(ChildOutputOutcome::Completed { success, output }),
        Ok(Err(err)) => {
            let _ = supervised.graceful_shutdown().await;
            Err(ChildOutputError::WaitFailed(err))
        }
        Err(_) => {
            let _ = supervised.graceful_shutdown().await;
            Ok(child_timeout_outcome(label, timeout))
        }
    }
}

fn extract_wsl_target_from_command(
    command: &tokio::process::Command,
) -> Option<crate::wsl_gateway::WslTarget> {
    let program = Path::new(command.as_std().get_program());
    let is_wsl_exe = program
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            name.eq_ignore_ascii_case("wsl.exe") || name.eq_ignore_ascii_case("wsl")
        });
    if !is_wsl_exe {
        return None;
    }
    let args: Vec<String> = command
        .as_std()
        .get_args()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    let mut distro = None;
    let mut user = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--distribution" | "-d" => {
                if let Some(val) = args.get(i + 1) {
                    distro = Some(val.as_str());
                    i += 2;
                    continue;
                }
            }
            "--user" | "-u" => {
                if let Some(val) = args.get(i + 1) {
                    user = Some(val.as_str());
                    i += 2;
                    continue;
                }
            }
            "--exec" | "-e" => break,
            _ => {}
        }
        i += 1;
    }
    let distro = distro?;
    Some(crate::wsl_gateway::WslTarget::new(distro, user))
}

/// 构造本机 CLI 的无窗口 `update` 命令：显式清除可能继承的禁用自动更新环境变量，
/// 并在用户家目录存在时将其设为工作目录。
/// 必须经 `crate::process::hidden_tokio_command` 创建以遵守无窗口启动约束。
pub(crate) fn build_local_cli_update_command(
    executable: &str,
    disable_auto_update_env: &str,
) -> tokio::process::Command {
    let mut cmd = crate::process::hidden_tokio_command(executable);
    cmd.arg("update").env_remove(disable_auto_update_env);
    if let Some(base) = directories::BaseDirs::new()
        && base.home_dir().is_dir()
    {
        cmd.current_dir(base.home_dir());
    }
    cmd
}

pub(crate) async fn run_command_with_output(
    mut command: tokio::process::Command,
    label: &str,
    authorization: &crate::HarnessAuthorization,
) -> Result<(bool, String), ApiError> {
    let wsl_supervision = extract_wsl_target_from_command(&command).map(|target| {
        let token = crate::wsl_gateway::next_wsl_token();
        crate::wsl_gateway::inject_wsl_token_env(&mut command, &token);
        (target, token)
    });
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    if let Some((ref target, _)) = wsl_supervision {
        crate::wsl_gateway::check_wsl_wake(
            &target.distro_lower,
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserConfigSave,
            ),
        )
        .await
        .map_err(|stopped| ApiError::new(503, stopped.to_string()))?;
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(wsl_supervision.is_none());
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(crate::authorization_error)?;
    let mut spawn_result: Option<anyhow::Result<tokio::process::Child>> = None;
    permit
        .commit(|| {
            spawn_result = Some(command.spawn().with_context(|| format!("无法启动 {label}")));
            Ok(())
        })
        .map_err(crate::authorization_error)?;
    let mut child = spawn_result
        .expect("permit.commit ran closure")
        .map_err(|err| ApiError::new(500, format!("启动{label}失败：{err:#}")))?;
    if wsl_supervision.is_some() {
        crate::wsl_gateway::wake_policy::invalidate_running_wsl_cache();
    }
    let collected = if let Some((target, token)) = wsl_supervision {
        let supervised =
            crate::wsl_gateway::SupervisedWslChild::from_spawned(child, Some(target), token);
        collect_supervised_child_output_with_timeout(
            supervised,
            label,
            UPGRADE_TIMEOUT,
            OUTPUT_LIMIT,
        )
        .await
    } else {
        collect_child_output_with_timeout(&mut child, label, UPGRADE_TIMEOUT, OUTPUT_LIMIT).await
    };
    match collected {
        Ok(ChildOutputOutcome::Completed { success, output }) => Ok((success, output)),
        Ok(ChildOutputOutcome::TimedOut { message }) => Ok((false, message)),
        Err(ChildOutputError::MissingPipe(pipe)) => {
            Err(ApiError::new(500, format!("{label} {pipe} 不可用")))
        }
        Err(ChildOutputError::WaitFailed(err)) => {
            Err(ApiError::new(500, format!("等待{label}结果失败：{err:#}")))
        }
    }
}

pub(crate) fn summarize_error_line(output: &str, fallback: &str) -> String {
    output
        .lines()
        .map(str::trim)
        .rfind(|line| !line.is_empty())
        .map(|line| line.chars().take(160).collect::<String>())
        .unwrap_or_else(|| fallback.to_owned())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CodexVersionTransition {
    Upgraded,
    Same,
    Downgraded,
    Unknown,
}

fn classify_codex_version_transition(
    before: Option<&str>,
    after: Option<&str>,
) -> CodexVersionTransition {
    let (Some(prev_str), Some(curr_str)) = (before, after) else {
        return CodexVersionTransition::Unknown;
    };
    if prev_str == curr_str {
        return CodexVersionTransition::Same;
    }
    match (
        crate::cli_wrapper::parse_codex_cli_version(prev_str),
        crate::cli_wrapper::parse_codex_cli_version(curr_str),
    ) {
        (Some(prev), Some(curr)) => {
            match crate::cli_wrapper::compare_codex_versions(&curr, &prev) {
                Ordering::Greater => CodexVersionTransition::Upgraded,
                Ordering::Equal => CodexVersionTransition::Same,
                Ordering::Less => CodexVersionTransition::Downgraded,
            }
        }
        _ => CodexVersionTransition::Unknown,
    }
}

async fn execute_codex_manual_upgrade(
    state: &WebState,
    environment: &crate::preferences::Environment,
    instance_id: &str,
    authorization: &crate::HarnessAuthorization,
) -> Result<UpgradeExecution, ApiError> {
    let fallback = environment
        .executables
        .get("codex")
        .map(String::as_str)
        .unwrap_or("");
    let before = probe_local_codex_runtime(fallback, true).await;
    let class = classify_install(
        "codex",
        &before.path,
        &environment.distribution,
        &environment.user,
    );
    if class.kind == InstallKind::External {
        return Err(ApiError::new(
            409,
            if class.external_reason.is_empty() {
                "当前 Codex 路径由外部托管，请通过原安装方式更新。".into()
            } else {
                class.external_reason
            },
        ));
    }
    if !matches!(
        class.kind,
        InstallKind::OfficialInstaller
            | InstallKind::Homebrew
            | InstallKind::Npm
            | InstallKind::Pnpm
    ) {
        return Err(ApiError::new(
            409,
            "未检测到可手动升级的 Codex CLI 安装路径。",
        ));
    }
    // 先校验缓存目标是否确实高于当前版本；缓存缺失或已过期/外部已升级时先实时拉取版本源，
    // 防止官方安装脚本无 CODEX_RELEASE 时把 alpha 用户静默降级回稳定版，或拿旧缓存把新版降级。
    let mut target_check = read_cached_update_check(instance_id, &before.path).await;
    let cache_has_newer = target_check.as_ref().is_some_and(|entry| {
        is_newer_codex_version(before.version.as_deref(), entry.latest_version.as_deref())
    });
    if !cache_has_newer {
        let (_, has_update, _) = check_codex_update(
            instance_id,
            &before.path,
            before.version.as_deref(),
            authorization,
        )
        .await?;
        target_check = read_cached_update_check(instance_id, &before.path).await;
        if !has_update && let Some(curr) = before.version.as_deref() {
            return Ok(UpgradeExecution {
                ok: true,
                previous_version: before.version.clone(),
                current_version: before.version.clone(),
                upgraded: false,
                up_to_date: true,
                message: format!("已是最新版本 v{curr}。"),
                output: String::new(),
            });
        }
    }
    let (ok, output) = match class.kind {
        InstallKind::OfficialInstaller => {
            prepare_codex_upgrade(state, authorization).await?;
            let target_release = target_check
                .as_ref()
                .and_then(|c| c.latest_version.as_deref())
                .filter(|ver| {
                    before.version.is_none()
                        || is_newer_codex_version(before.version.as_deref(), Some(ver))
                });
            let mut cmd = build_codex_official_installer_command(target_release)?;
            if let Some(base) = directories::BaseDirs::new()
                && base.home_dir().is_dir()
            {
                cmd.current_dir(base.home_dir());
            }
            run_command_with_output(cmd, "Codex 官方安装脚本升级", authorization).await?
        }
        InstallKind::Homebrew => {
            prepare_codex_upgrade(state, authorization).await?;
            let cmd = build_unix_login_shell_command(
                "set -euo pipefail; brew upgrade --cask codex || brew install --cask codex",
            );
            run_command_with_output(cmd, "Homebrew 升级 Codex", authorization).await?
        }
        InstallKind::Npm | InstallKind::Pnpm => {
            let pkg_manager = if class.kind == InstallKind::Pnpm {
                "pnpm"
            } else {
                "npm"
            };
            prepare_codex_upgrade(state, authorization).await?;
            let tag = target_check
                .as_ref()
                .map(|entry| entry.install_tag.clone())
                .unwrap_or_else(|| {
                    if before.version.as_deref().is_some_and(|v| v.contains('-')) {
                        "alpha".to_owned()
                    } else {
                        "latest".to_owned()
                    }
                });
            let package_spec = format!("@openai/codex@{tag}");
            let (cmd, label) = if cfg!(windows) {
                let program = if pkg_manager == "pnpm" {
                    "pnpm.cmd"
                } else {
                    "npm.cmd"
                };
                let mut cmd = crate::process::hidden_tokio_command(program);
                if pkg_manager == "pnpm" {
                    cmd.args(["add", "-g", &package_spec]);
                } else {
                    cmd.args(["install", "-g", &package_spec]);
                }
                if let Some(base) = directories::BaseDirs::new()
                    && base.home_dir().is_dir()
                {
                    cmd.current_dir(base.home_dir());
                }
                (cmd, format!("{program} 升级 Codex"))
            } else {
                let script =
                    render_unix_codex_pkg_upgrade_script(pkg_manager, &package_spec, &before.path);
                (
                    build_unix_login_shell_command(&script),
                    format!("{pkg_manager} 升级 Codex"),
                )
            };
            run_command_with_output(cmd, &label, authorization).await?
        }
        _ => unreachable!(),
    };
    state.controller.engines.codex().clear_retry_after().await;
    invalidate_codex_runtime_cache().await;
    let after = probe_local_codex_runtime(fallback, true).await;
    // 仅在升级成功或本地版本已实际变化时清除已检目标缓存，避免失败后点击「重试升级」丢失通道与目标版本。
    if ok || after.version != before.version {
        clear_cached_update_check(instance_id).await;
    }
    if !ok {
        let reason = summarize_error_line(&output, "Codex 升级命令执行失败");
        return Ok(UpgradeExecution {
            ok: false,
            previous_version: before.version,
            current_version: after.version,
            upgraded: false,
            up_to_date: false,
            message: format!("升级失败：{reason}"),
            output,
        });
    }
    let transition =
        classify_codex_version_transition(before.version.as_deref(), after.version.as_deref());
    let upgraded = transition == CodexVersionTransition::Upgraded;
    let up_to_date = transition == CodexVersionTransition::Same;
    let message = match (transition, &before.version, &after.version) {
        (CodexVersionTransition::Upgraded, Some(prev), Some(curr)) => {
            format!("已从 v{prev} 升级至 v{curr}，新会话将使用新版本。")
        }
        (CodexVersionTransition::Same, _, Some(curr)) => format!("已是最新版本 v{curr}。"),
        (CodexVersionTransition::Downgraded, _, Some(curr)) => {
            format!("升级命令已执行完成，当前版本 v{curr}。")
        }
        _ => "升级命令已执行完成。".into(),
    };
    Ok(UpgradeExecution {
        ok: true,
        previous_version: before.version,
        current_version: after.version,
        upgraded,
        up_to_date,
        message,
        output,
    })
}

/// 按所选实例执行手动升级（Codex 走对应包管理器，Claude 走原生 `claude update`，Antigravity 走官方 `agy update`）。
pub(super) async fn execute_manual_upgrade(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance_id: &str,
    authorization: &crate::HarnessAuthorization,
) -> Result<UpgradeExecution, ApiError> {
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    let _guard = UpgradeGuard::acquire(instance_id)?;
    match target.backend.as_str() {
        "codex" => {
            execute_codex_manual_upgrade(state, environment, instance_id, authorization).await
        }
        "claude" => {
            let config = target
                .claude_config
                .as_ref()
                .filter(|c| !c.executable.trim().is_empty())
                .ok_or_else(|| ApiError::new(409, "未检测到 Claude CLI 可执行文件。"))?;
            let before_version = probe_claude_version(config, true).await.ok();
            // 手动升级必须清除可能继承的 DISABLE_AUTOUPDATER，并通过目标环境的原生 Claude CLI 执行 `claude update`。
            let command = if config.distribution.is_empty() {
                build_local_cli_update_command(&config.executable, "DISABLE_AUTOUPDATER")
            } else {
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
                    "unset DISABLE_AUTOUPDATER; exec \"$@\"",
                    "--",
                    &config.executable,
                    "update",
                ]);
                cmd
            };
            let (ok, output) =
                run_command_with_output(command, "claude update", authorization).await?;
            invalidate_claude_version_cache(config).await;
            let after_version = probe_claude_version(config, true).await.ok();
            if !ok {
                let reason = summarize_error_line(&output, "claude update 执行失败");
                return Ok(UpgradeExecution {
                    ok: false,
                    previous_version: before_version,
                    current_version: after_version,
                    upgraded: false,
                    up_to_date: false,
                    message: format!("升级失败：{reason}"),
                    output,
                });
            }
            let upgraded = match (&before_version, &after_version) {
                (Some(prev), Some(curr)) => prev != curr,
                _ => false,
            };
            let lower = output.to_ascii_lowercase();
            let up_to_date = !upgraded
                && (lower.contains("up to date")
                    || lower.contains("up-to-date")
                    || lower.contains("latest version"));
            let message = match (&before_version, &after_version) {
                (Some(prev), Some(curr)) if upgraded => {
                    format!("已从 v{prev} 升级至 v{curr}，新会话将使用新版本。")
                }
                (_, Some(curr)) if up_to_date => format!("已是最新版本 v{curr}。"),
                _ => "claude update 已完成。".into(),
            };
            Ok(UpgradeExecution {
                ok: true,
                previous_version: before_version,
                current_version: after_version,
                upgraded,
                up_to_date,
                message,
                output,
            })
        }
        "antigravity" => {
            let config = target
                .antigravity_config
                .as_ref()
                .filter(|c| !c.executable.trim().is_empty())
                .ok_or_else(|| ApiError::new(409, "未检测到 Antigravity CLI 可执行文件。"))?;
            let before_version = probe_antigravity_version(config, true)
                .await
                .ok()
                .map(|(_, display)| display);
            authorization
                .check()
                .await
                .map_err(crate::authorization_error)?;
            if let Err(active) = state
                .controller
                .engines
                .antigravity()
                .prepare_manual_upgrade(instance_id)
                .await
            {
                return Err(ApiError::new(
                    409,
                    format!("当前有 {active} 个进行中的会话，为避免中断任务请待会话结束后再升级。"),
                ));
            }
            let manual = agy_update::run_manual_update(config, authorization)
                .await
                .map_err(|blocked| match blocked {
                    ManualUpdateBlocked::Updating => {
                        ApiError::new(409, "该实例正在升级中，请稍候。")
                    }
                    ManualUpdateBlocked::SessionRunning(n) => ApiError::new(
                        409,
                        format!("当前有 {n} 个进行中的会话，为避免中断任务请待会话结束后再升级。"),
                    ),
                    ManualUpdateBlocked::Unauthorized(err) => err,
                })?;
            let upgraded_flag = matches!(manual.outcome, UpdateOutcome::Updated);
            state
                .controller
                .engines
                .antigravity()
                .finish_manual_upgrade(instance_id, upgraded_flag)
                .await;
            invalidate_antigravity_version_cache(instance_id).await;
            let after_version = probe_antigravity_version(config, true)
                .await
                .ok()
                .map(|(_, display)| display);
            match manual.outcome {
                UpdateOutcome::Updated => {
                    let message = match (&before_version, &after_version) {
                        (Some(prev), Some(curr)) if prev != curr => {
                            format!("已从 v{prev} 升级至 v{curr}，新会话将使用新版本。")
                        }
                        (_, Some(curr)) => format!("已升级至 v{curr}，新会话将使用新版本。"),
                        _ => "已升级至最新版本，新会话将使用新版本。".into(),
                    };
                    Ok(UpgradeExecution {
                        ok: true,
                        previous_version: before_version,
                        current_version: after_version,
                        upgraded: true,
                        up_to_date: false,
                        message,
                        output: manual.output,
                    })
                }
                UpdateOutcome::UpToDate => {
                    let message = match &after_version {
                        Some(curr) => format!("已是最新版本 v{curr}。"),
                        None => "已是最新版本。".into(),
                    };
                    Ok(UpgradeExecution {
                        ok: true,
                        previous_version: before_version,
                        current_version: after_version,
                        upgraded: false,
                        up_to_date: true,
                        message,
                        output: manual.output,
                    })
                }
                UpdateOutcome::Failed(reason) => Ok(UpgradeExecution {
                    ok: false,
                    previous_version: before_version,
                    current_version: after_version,
                    upgraded: false,
                    up_to_date: false,
                    message: format!("升级失败：{reason}"),
                    output: manual.output,
                }),
            }
        }
        _ => Err(ApiError::new(400, "该实例类型暂不支持手动升级。")),
    }
}

fn sanitize_codex_release_tag(release: Option<&str>) -> Option<&str> {
    release.map(str::trim).filter(|v| {
        !v.is_empty()
            && v.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
    })
}

fn build_unix_login_shell_command(script: &str) -> tokio::process::Command {
    let home = directories::BaseDirs::new()
        .map(|base| base.home_dir().to_path_buf())
        .filter(|dir| dir.is_dir());
    let shell =
        elves_core::macos_env::resolve_unix_login_shell(std::env::var_os("SHELL").as_deref());
    let merged_path = elves_core::macos_env::merge_macos_gui_path(
        None,
        std::env::var_os("PATH").as_deref(),
        home.as_deref(),
    );
    let mut cmd = crate::process::hidden_tokio_command(shell);
    cmd.args(["-lc", script]).env("PATH", merged_path);
    if let Some(home_dir) = home {
        cmd.current_dir(home_dir);
    }
    cmd
}

fn render_unix_codex_install_or_upgrade_script(release: Option<&str>) -> String {
    let clean_release = sanitize_codex_release_tag(release);
    let export_release = match clean_release {
        Some(ver) => format!("export CODEX_RELEASE='{ver}'; "),
        None => String::new(),
    };
    if clean_release.is_some() {
        return format!(
            "set -euo pipefail; export CODEX_NON_INTERACTIVE=1; {export_release}curl -fsSL '{CODEX_UNIX_INSTALL_SCRIPT_URL}' | sh"
        );
    }
    // macOS / Unix 一键零门槛安装：优先运行 OpenAI 官方零 Node 独立安装器（落盘 ~/.local/bin/codex）；
    // 若网络受限失败，依次回退登录 Shell 下的 npm（全局目录无写权限时自动切换 ~/.local 前缀）与 Homebrew Cask。
    format!(
        concat!(
            "set -uo pipefail; ",
            "export CODEX_NON_INTERACTIVE=1; ",
            "if command -v curl >/dev/null 2>&1 && curl -fsSL '{url}' | sh; then exit 0; fi; ",
            "if command -v npm >/dev/null 2>&1; then ",
            "  npm_prefix=\"$(npm config get prefix 2>/dev/null || printf '')\"; ",
            "  if [ -n \"$npm_prefix\" ] && [ -w \"$npm_prefix\" ] && ( [ ! -e \"$npm_prefix/lib/node_modules\" ] || [ -w \"$npm_prefix/lib/node_modules\" ] ); then ",
            "    if npm install -g @openai/codex@latest; then exit 0; fi; ",
            "  else ",
            "    mkdir -p \"$HOME/.local\" && if npm install -g --prefix \"$HOME/.local\" @openai/codex@latest; then exit 0; fi; ",
            "  fi; ",
            "fi; ",
            "if command -v brew >/dev/null 2>&1; then ",
            "  if brew install --cask codex; then exit 0; fi; ",
            "fi; ",
            "echo 'Codex 官方安装脚本、npm 与 Homebrew 安装均未成功，请检查网络连接。' >&2; exit 1"
        ),
        url = CODEX_UNIX_INSTALL_SCRIPT_URL,
    )
}

fn render_unix_codex_pkg_upgrade_script(
    pkg_manager: &str,
    package_spec: &str,
    current_path: &str,
) -> String {
    if pkg_manager == "pnpm" {
        return format!("set -euo pipefail; pnpm add -g '{package_spec}'");
    }
    let norm = normalize_path_slashes(current_path);
    if norm.contains("/.local/bin/codex") || norm.contains("/.local/lib/node_modules/") {
        return format!(
            "set -euo pipefail; mkdir -p \"$HOME/.local\"; npm install -g --prefix \"$HOME/.local\" '{package_spec}'"
        );
    }
    format!(
        concat!(
            "set -euo pipefail; ",
            "npm_prefix=\"$(npm config get prefix 2>/dev/null || printf '')\"; ",
            "if [ -n \"$npm_prefix\" ] && [ -w \"$npm_prefix\" ] && ( [ ! -e \"$npm_prefix/lib/node_modules\" ] || [ -w \"$npm_prefix/lib/node_modules\" ] ); then ",
            "  npm install -g '{spec}'; ",
            "else ",
            "  mkdir -p \"$HOME/.local\" && npm install -g --prefix \"$HOME/.local\" '{spec}'; ",
            "fi"
        ),
        spec = package_spec,
    )
}

fn build_codex_official_installer_command(
    release: Option<&str>,
) -> Result<tokio::process::Command, ApiError> {
    if cfg!(windows) {
        let mut cmd = crate::process::hidden_tokio_command("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &format!("irm {CODEX_WINDOWS_INSTALL_SCRIPT_URL} | iex"),
        ])
        .env("CODEX_NON_INTERACTIVE", "1");
        if let Some(ver) = sanitize_codex_release_tag(release) {
            cmd.env("CODEX_RELEASE", ver);
        }
        Ok(cmd)
    } else {
        let script = render_unix_codex_install_or_upgrade_script(release);
        let mut cmd = build_unix_login_shell_command(&script);
        cmd.env("CODEX_NON_INTERACTIVE", "1");
        if let Some(ver) = sanitize_codex_release_tag(release) {
            cmd.env("CODEX_RELEASE", ver);
        }
        Ok(cmd)
    }
}

/// 为尚未安装的本机实例（`codex:local` / `claude:local` / `antigravity:local`）执行官方一键安装，
/// 安装完成后强制刷新本地环境目录与版本缓存，使设置页无需重启 Elves 即可立即识别。
pub(super) async fn execute_local_install(
    state: &WebState,
    backend: &str,
    instance_id: &str,
    authorization: &crate::HarnessAuthorization,
) -> Result<InstallExecution, ApiError> {
    if instance_id != format!("{backend}:local") {
        return Err(ApiError::new(400, "仅支持为本机默认实例执行一键安装。"));
    }
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    let _guard = UpgradeGuard::acquire(instance_id)?;
    let existing_envs = crate::preferences::detect(&state.controller.state_dir, true).await;
    let already_installed = existing_envs
        .iter()
        .find(|env| env.distribution.is_empty())
        .and_then(|env| env.executables.get(backend))
        .is_some_and(|path| !path.trim().is_empty());
    if already_installed {
        return Err(ApiError::new(409, "该实例已安装，如需更新请使用升级功能。"));
    }

    let (mut cmd, label, display_name) = match backend {
        "codex" => (
            build_codex_official_installer_command(None)?,
            "Codex 官方安装脚本",
            "Codex",
        ),
        "claude" => {
            let cmd = if cfg!(windows) {
                let mut c = crate::process::hidden_tokio_command("powershell.exe");
                c.args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-Command",
                    &format!("irm {CLAUDE_WINDOWS_INSTALL_SCRIPT_URL} | iex"),
                ])
                .env_remove("DISABLE_AUTOUPDATER");
                c
            } else {
                let mut c = build_unix_login_shell_command(
                    "set -o pipefail; unset DISABLE_AUTOUPDATER; curl -fsSL https://claude.ai/install.sh | bash",
                );
                c.env_remove("DISABLE_AUTOUPDATER");
                c
            };
            (cmd, "Claude 官方安装脚本", "Claude")
        }
        "antigravity" => {
            let cmd = if cfg!(windows) {
                let mut c = crate::process::hidden_tokio_command("powershell.exe");
                c.args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-Command",
                    &format!("irm {AGY_WINDOWS_INSTALL_SCRIPT_URL} | iex"),
                ])
                .env(AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE);
                c
            } else {
                let mut c = build_unix_login_shell_command(
                    "set -o pipefail; export AGY_CLI_DISABLE_AUTO_UPDATE=true; curl -fsSL https://antigravity.google/cli/install.sh | bash",
                );
                c.env(AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE);
                c
            };
            (cmd, "Antigravity 官方安装脚本", "Antigravity")
        }
        _ => return Err(ApiError::new(400, "该实例类型暂不支持一键安装。")),
    };
    if let Some(base) = directories::BaseDirs::new()
        && base.home_dir().is_dir()
    {
        cmd.current_dir(base.home_dir());
    }

    let (ok, output) = run_command_with_output(cmd, label, authorization).await?;

    invalidate_codex_runtime_cache().await;
    invalidate_antigravity_version_cache(instance_id).await;
    clear_cached_update_check(instance_id).await;

    let refreshed_envs = crate::preferences::detect(&state.controller.state_dir, true).await;
    let detected_path = refreshed_envs
        .iter()
        .find(|env| env.distribution.is_empty())
        .and_then(|env| env.executables.get(backend))
        .cloned()
        .unwrap_or_default();

    let (final_path, version) = match backend {
        "codex" => {
            if detected_path.is_empty() {
                (String::new(), None)
            } else {
                let probed = probe_local_codex_runtime(&detected_path, true).await;
                (probed.path, probed.version)
            }
        }
        "claude" => {
            if detected_path.is_empty() {
                (String::new(), None)
            } else {
                let cfg = crate::claude::WslConfig {
                    distribution: String::new(),
                    user: String::new(),
                    executable: detected_path.clone(),
                };
                invalidate_claude_version_cache(&cfg).await;
                let ver = probe_claude_version(&cfg, true).await.ok();
                (detected_path, ver)
            }
        }
        "antigravity" => {
            if detected_path.is_empty() {
                (String::new(), None)
            } else {
                let cfg = crate::antigravity::acp::EnvConfig {
                    distribution: String::new(),
                    user: String::new(),
                    executable: detected_path.clone(),
                };
                let ver = probe_antigravity_version(&cfg, true)
                    .await
                    .ok()
                    .map(|(_, display)| display);
                (detected_path, ver)
            }
        }
        _ => (detected_path, None),
    };

    if backend == "codex" && !final_path.is_empty() {
        // 清除安装前可能产生的 30s Codex 引擎启动退避，使安装后立即可拉取能力与模型目录。
        state.controller.engines.codex().clear_retry_after().await;
    }

    if !ok {
        let reason = summarize_error_line(&output, &format!("{label}执行失败"));
        if !final_path.is_empty() {
            // 若安装脚本虽返回非零退出码但可执行文件已实际落盘，与全局 ENVIRONMENTS 缓存保持一致返回 installed=true，
            // 避免前端停留在“未安装”且点击“重试安装”因已检测到可执行文件而陷入 409 死锁。
            return Ok(InstallExecution {
                ok: false,
                installed: true,
                version,
                path: final_path,
                message: format!(
                    "安装脚本退出异常（{reason}），但已检测到 {display_name} 可执行文件，请查看详情日志确认。"
                ),
                output,
            });
        }
        return Ok(InstallExecution {
            ok: false,
            installed: false,
            version: None,
            path: String::new(),
            message: format!("安装失败：{reason}"),
            output,
        });
    }

    if final_path.is_empty() {
        return Ok(InstallExecution {
            ok: false,
            installed: false,
            version: None,
            path: String::new(),
            message: format!(
                "{label}已结束，但尚未在预期位置检测到 {display_name} 可执行文件，请查看详情日志。"
            ),
            output,
        });
    }

    let ver_suffix = version
        .as_deref()
        .map(|v| format!(" v{v}"))
        .unwrap_or_default();
    Ok(InstallExecution {
        ok: true,
        installed: true,
        version,
        path: final_path,
        message: format!("已安装 {display_name}{ver_suffix}，现可开启「显示此实例」使用。"),
        output,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cli_version_strings_across_all_backends() {
        assert_eq!(
            parse_semver_display("1.5.24\n"),
            Some(((1, 5, 24), "1.5.24".into()))
        );
        assert_eq!(
            parse_semver_display("2.1.336 (Claude Code)"),
            Some(((2, 1, 336), "2.1.336".into()))
        );
        assert_eq!(
            parse_semver_display("codex-cli 0.169.0-alpha.11.1"),
            Some(((0, 169, 0), "0.169.0-alpha.11.1".into()))
        );
        assert_eq!(parse_semver_display("unknown output"), None);
    }

    #[test]
    fn classifies_codex_claude_and_antigravity_install_sources() {
        let app_codex = classify_install(
            "codex",
            r"C:\Users\junes\AppData\Local\OpenAI\Codex\bin\0.169.0-alpha.11.1\codex.exe",
            "",
            "",
        );
        assert_eq!(app_codex.kind, InstallKind::External);
        assert_eq!(app_codex.strategy, "external");
        assert!(app_codex.external_reason.contains("Codex App"));

        let official_codex = classify_install(
            "codex",
            r"C:\Users\junes\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe",
            "",
            "",
        );
        assert_eq!(official_codex.kind, InstallKind::OfficialInstaller);
        assert_eq!(official_codex.strategy, "two-step");
        assert!(official_codex.source_label.contains("官方安装器"));

        let missing_local_claude = classify_install("claude", "", "", "");
        assert_eq!(missing_local_claude.kind, InstallKind::Missing);
        assert_eq!(missing_local_claude.strategy, "installable");
        assert!(missing_local_claude.source_label.contains("未安装"));

        let missing_wsl_claude = classify_install("claude", "", "Ubuntu", "junes");
        assert_eq!(missing_wsl_claude.kind, InstallKind::Missing);
        assert_eq!(missing_wsl_claude.strategy, "unsupported");

        let npm_codex = classify_install(
            "codex",
            r"C:\Users\junes\AppData\Roaming\npm\codex.cmd",
            "",
            "",
        );
        assert_eq!(npm_codex.kind, InstallKind::Npm);
        assert_eq!(npm_codex.strategy, "two-step");

        let wsl_claude =
            classify_install("claude", "/home/junes/.local/bin/claude", "Ubuntu", "junes");
        assert_eq!(wsl_claude.kind, InstallKind::NativeCli);
        assert_eq!(wsl_claude.strategy, "one-step");
        assert!(wsl_claude.source_label.contains("Ubuntu"));

        let local_agy = classify_install(
            "antigravity",
            r"C:\Users\junes\AppData\Local\agy\bin\agy.exe",
            "",
            "",
        );
        assert_eq!(local_agy.kind, InstallKind::NativeCli);
        assert_eq!(local_agy.strategy, "one-step");

        let mac_standalone_codex = classify_install(
            "codex",
            "/Users/junes/.codex/packages/standalone/releases/0.180.0/codex",
            "",
            "",
        );
        assert_eq!(mac_standalone_codex.kind, InstallKind::OfficialInstaller);
        assert_eq!(mac_standalone_codex.strategy, "two-step");

        let mac_brew_codex = classify_install(
            "codex",
            "/opt/homebrew/Caskroom/codex/0.180.0/codex",
            "",
            "",
        );
        assert_eq!(mac_brew_codex.kind, InstallKind::Homebrew);
        assert_eq!(mac_brew_codex.strategy, "two-step");

        let unix_install = render_unix_codex_install_or_upgrade_script(None);
        assert!(unix_install.contains(CODEX_UNIX_INSTALL_SCRIPT_URL));
        assert!(unix_install.contains("--prefix \"$HOME/.local\""));
        assert!(unix_install.contains("brew install --cask codex"));

        let unix_targeted = render_unix_codex_install_or_upgrade_script(Some("0.180.0"));
        assert!(unix_targeted.contains("export CODEX_RELEASE='0.180.0'"));
        assert!(!unix_targeted.contains("brew install"));
    }

    #[test]
    fn codex_dist_tag_selection_respects_stable_and_alpha_channels() {
        let tags = json!({
            "latest": "0.171.0",
            "alpha": "0.172.0-alpha.3"
        });
        assert_eq!(
            select_codex_update_target(Some("0.170.0"), &tags),
            Some(("0.171.0".into(), "latest".into()))
        );
        assert!(is_newer_codex_version(Some("0.170.0"), Some("0.171.0")));
        assert!(!is_newer_codex_version(Some("0.171.0"), Some("0.171.0")));

        // alpha 用户不会误降级到旧稳定版，而是跟进更新的 alpha 通道
        assert_eq!(
            select_codex_update_target(Some("0.172.0-alpha.1"), &tags),
            Some(("0.172.0-alpha.3".into(), "alpha".into()))
        );
        assert!(is_newer_codex_version(
            Some("0.172.0-alpha.1"),
            Some("0.172.0-alpha.3")
        ));

        // 稳定版已超越 alpha 时，alpha 用户优先升级到更新的稳定版
        let newer_stable = json!({
            "latest": "0.173.0",
            "alpha": "0.172.0-alpha.9"
        });
        assert_eq!(
            select_codex_update_target(Some("0.172.0-alpha.5"), &newer_stable),
            Some(("0.173.0".into(), "latest".into()))
        );
    }

    #[test]
    fn manual_upgrade_guard_tracks_only_manual_operations() {
        let id = "antigravity:test-manual-guard-isolation";
        assert!(!is_upgrading(id));
        {
            let _guard = UpgradeGuard::acquire(id).expect("first acquire succeeds");
            assert!(is_upgrading(id));
            let conflict = UpgradeGuard::acquire(id);
            assert!(conflict.is_err());
            assert_eq!(conflict.err().unwrap().status_code(), 409);
        }
        assert!(!is_upgrading(id));
    }

    #[test]
    fn codex_version_transition_never_treats_downgrades_as_upgrades() {
        assert_eq!(
            classify_codex_version_transition(Some("0.170.0"), Some("0.171.0")),
            CodexVersionTransition::Upgraded
        );
        assert_eq!(
            classify_codex_version_transition(Some("0.171.0"), Some("0.171.0")),
            CodexVersionTransition::Same
        );
        assert_eq!(
            classify_codex_version_transition(Some("0.172.0-alpha.1"), Some("0.171.0")),
            CodexVersionTransition::Downgraded
        );
        assert_eq!(
            classify_codex_version_transition(Some("0.172.0"), Some("0.171.0")),
            CodexVersionTransition::Downgraded
        );
    }

    #[tokio::test]
    async fn read_limited_async_truncates_and_drains_reader() {
        use tokio::io::AsyncWriteExt;

        let large_input = vec![b'x'; 5000];
        let invalid_utf8: &[u8] = &[b'a', 0xff, b'b', b'c'];
        for (input, limit, expected) in [
            (&b""[..], 16usize, "".to_owned()),
            (&b"hello"[..], 16, "hello".to_owned()),
            (&b"abcdef"[..], 6, "abcdef".to_owned()),
            (large_input.as_slice(), 10, "x".repeat(10)),
            (invalid_utf8, 3, "a\u{fffd}b".to_owned()),
        ] {
            let (mut writer, reader) = tokio::io::duplex(256);
            let data = input.to_vec();
            let write_task = tokio::spawn(async move {
                writer.write_all(&data).await.unwrap();
                writer.shutdown().await.unwrap();
            });
            let text = read_limited_async(reader, limit).await;
            write_task.await.unwrap();
            assert_eq!(text, expected, "limit={limit}");
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn opt046_r3_must5_run_command_with_output_records_wsl_wake() {
        let distro = "opt046-r3m5-runtime-wake";
        let _stopped =
            crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
        let dir = tempfile::tempdir().unwrap();
        let ctrl = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let dev = ctrl.auth.attach_test_desktop_device("r3m5-dev").await;
        let auth = ctrl.authorization(dev, None);
        let mut cmd = crate::wsl_gateway::hidden_tokio_wsl_supervised_command();
        cmd.args(["--distribution", distro, "--exec", "true"]);
        let w0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
        let _ = run_command_with_output(cmd, "r3m5-probe", &auth).await;
        assert!(
            crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro) > w0,
            "run_command_with_output 对 WSL 命令必须经 check_wsl_wake 记账"
        );
    }
}
