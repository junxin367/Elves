//! 统一的一次性隔离无工具推理引擎，为「项目提示词优化」与「会话命名」共用。
//!
//! 设计边界：
//! - 隔离完全在 CLI 启动与协议层完成，不依赖本地协议代理（45221）做任何魔术前缀或请求清洗；
//! - 每次调用都在 `<state_dir>/isolated-runtime/<kind>/<uuid>/` 创建独立空工作目录，退出后回收并在服务启动时清扫遗留目录；
//! - Codex 在存在 `auth.json` 时启用隔离 `CODEX_HOME`（白名单极简 `config.toml` + 关闭自定义 provider WS），
//!   仅在 Keyring-only 登录态下回退主 `CODEX_HOME` + 空 `cwd` + 全层 MCP 禁用；
//! - Claude 经目标本机或 WSL 实例启动，使用空 `cwd` + `--safe-mode` + 无工具/无 MCP/禁用 Hooks 参数，并对旧版或企业策略做有限单次降级重试。

pub(crate) mod claude_runner;
pub(crate) mod codex_runner;

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Context;
use serde_json::Value;

use crate::HarnessAuthorization;
use crate::claude::WslConfig;

pub(crate) const ISOLATED_RUNTIME_DIR: &str = "isolated-runtime";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Caller {
    PromptOptimize,
    ConversationNaming,
}

impl Caller {
    pub(crate) fn client_name(self) -> &'static str {
        match self {
            Self::PromptOptimize => "elves_prompt_optimize",
            Self::ConversationNaming => "elves_conversation_naming",
        }
    }

    pub(crate) fn thread_source(self) -> &'static str {
        match self {
            Self::PromptOptimize => "prompt_optimize",
            Self::ConversationNaming => "thread_title",
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::PromptOptimize => "优化",
            Self::ConversationNaming => "命名",
        }
    }

    pub(crate) fn timeout_message(self) -> &'static str {
        match self {
            Self::PromptOptimize => "优化超时，原输入未改动",
            Self::ConversationNaming => "会话命名超时",
        }
    }

    /// OPT-046（R3-MUST-4）：后台自动会话命名严格 `RequireRunning` 零唤醒；
    /// 用户显式前台提示词优化允许 `AllowWake(UserExplicitWorkspaceRead)`。
    pub(crate) const fn wsl_wake_policy(self) -> crate::wsl_gateway::WakePolicy {
        match self {
            Self::ConversationNaming => crate::wsl_gateway::WakePolicy::RequireRunning,
            Self::PromptOptimize => crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserExplicitWorkspaceRead,
            ),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Target {
    Codex,
    Claude(WslConfig),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum IsolationMode {
    CodexIsolatedHome,
    CodexKeyringFallback,
    ClaudeSafeMode,
    ClaudeCompatFallback,
}

impl IsolationMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::CodexIsolatedHome => "codex_isolated_home",
            Self::CodexKeyringFallback => "codex_keyring_fallback",
            Self::ClaudeSafeMode => "claude_safe_mode",
            Self::ClaudeCompatFallback => "claude_compat_fallback",
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Request {
    pub(crate) caller: Caller,
    pub(crate) model: String,
    pub(crate) reasoning_effort: Option<String>,
    pub(crate) system_prompt: String,
    pub(crate) user_input: String,
    pub(crate) output_schema: Option<Value>,
    pub(crate) timeout: Duration,
    pub(crate) max_output_bytes: u64,
}

#[derive(Clone, Debug)]
pub(crate) struct Outcome {
    pub(crate) text: String,
    pub(crate) total_tokens: Option<u64>,
    pub(crate) isolation_mode: IsolationMode,
}

#[derive(Debug)]
pub(crate) struct DispatchError {
    pub(crate) error: anyhow::Error,
    /// 请求已提交到上游模型但在收到明确终态前中断/超时；调用方不得自动重发。
    pub(crate) outcome_unknown: bool,
    pub(crate) isolation_mode: Option<IsolationMode>,
}

impl DispatchError {
    pub(crate) fn definitive(error: anyhow::Error, isolation_mode: Option<IsolationMode>) -> Self {
        Self {
            error,
            outcome_unknown: false,
            isolation_mode,
        }
    }

    pub(crate) fn unknown(error: anyhow::Error, isolation_mode: Option<IsolationMode>) -> Self {
        Self {
            error,
            outcome_unknown: true,
            isolation_mode,
        }
    }
}

pub(crate) struct ProcessKillGuard {
    pub(crate) child: Option<tokio::process::Child>,
    wsl: Option<(crate::wsl_gateway::WslTarget, String)>,
    // Windows 下仅对本机子进程绑定 KILL_ON_JOB_CLOSE 作业对象，确保结束隔离推理时连带回收包装器与孙子进程，
    // 防止残余子进程占用隔离 CODEX_HOME 或空 cwd 导致目录无法清理（OS Error 32）；
    // WSL 子进程走 SupervisedWslChild 4 阶段优雅关闭（先关 stdin 等 EOF，再按 ELVES_WSL_TOKEN 清理 Linux，最后才兜底）。
    #[cfg(windows)]
    job: Option<elves_core::windows_integration::ProcessJob>,
}

impl ProcessKillGuard {
    pub(crate) fn new(child: tokio::process::Child) -> Self {
        #[cfg(windows)]
        let job = child.raw_handle().and_then(|handle| {
            elves_core::windows_integration::ProcessJob::attach(handle, false).ok()
        });
        Self {
            child: Some(child),
            wsl: None,
            #[cfg(windows)]
            job,
        }
    }

    pub(crate) fn new_wsl(
        child: tokio::process::Child,
        target: crate::wsl_gateway::WslTarget,
        token: String,
    ) -> Self {
        Self {
            child: Some(child),
            wsl: Some((target, token)),
            #[cfg(windows)]
            job: None,
        }
    }

    async fn terminate_local_now(&mut self) {
        #[cfg(windows)]
        if let Some(job) = self.job.as_ref() {
            job.terminate();
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        }
        #[cfg(windows)]
        let _ = self.job.take();
    }

    fn drop_local_child(&mut self) {
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            job.terminate();
            drop(job);
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
        }
    }

    pub(crate) async fn terminate_now(&mut self) {
        if let Some((target, token)) = self.wsl.take() {
            if let Some(child) = self.child.take() {
                let _ = crate::wsl_gateway::SupervisedWslChild::from_spawned(
                    child,
                    Some(target),
                    token,
                )
                .graceful_shutdown()
                .await;
            }
            return;
        }
        self.terminate_local_now().await;
    }
}

impl Drop for ProcessKillGuard {
    fn drop(&mut self) {
        if let Some((target, token)) = self.wsl.take() {
            if let Some(child) = self.child.take() {
                // 交由 SupervisedWslChild::drop 执行取消安全、无 Runtime 不 panic 的 4 阶段优雅回收。
                drop(crate::wsl_gateway::SupervisedWslChild::from_spawned(
                    child,
                    Some(target),
                    token,
                ));
            }
            return;
        }
        self.drop_local_child();
    }
}

/// 隔离运行目录：位于 `<state_dir>/isolated-runtime/<kind>/<uuid>/`，避开 `%TEMP%` 触发 Codex 告警，
/// 且子目录 `cwd/` 永远为空，杜绝加载用户项目目录中的 `AGENTS.md`、`CLAUDE.md`、Skills 或 MCP 配置。
pub(crate) struct IsolatedRunDir {
    root: PathBuf,
    cwd: PathBuf,
    cleaned: bool,
}

impl IsolatedRunDir {
    pub(crate) fn new(state_dir: &Path, kind: &str) -> anyhow::Result<Self> {
        let base = state_dir.join(ISOLATED_RUNTIME_DIR).join(kind);
        let root = base.join(uuid::Uuid::new_v4().to_string());
        let cwd = root.join("cwd");
        std::fs::create_dir_all(&cwd)
            .with_context(|| format!("创建隔离推理运行目录失败：{}", cwd.display()))?;
        Ok(Self {
            root,
            cwd,
            cleaned: false,
        })
    }

    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn cwd(&self) -> &Path {
        &self.cwd
    }

    /// 异步路径清理隔离运行目录：使用 `tokio::time::sleep` 退避重试，避免阻塞 Tokio 工作线程。
    pub(crate) async fn cleanup_async(&mut self) {
        if self.cleaned {
            return;
        }
        self.cleaned = true;
        let path = self.root.clone();
        for attempt in 0..15 {
            let step_path = path.clone();
            let done = tokio::task::spawn_blocking(move || try_remove_dir_once(&step_path))
                .await
                .unwrap_or(true);
            if done {
                return;
            }
            if attempt < 14 {
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
        }
    }
}

impl Drop for IsolatedRunDir {
    fn drop(&mut self) {
        if self.cleaned {
            return;
        }
        self.cleaned = true;
        // Drop 可能在 Tokio 异步工作线程（例如 Abortable 取消）中触发：先做一次非阻塞快速删除，
        // 若 Windows 句柄释放存在短暂窗口，再交由后台阻塞线程重试，绝不阻塞异步工作线程。
        if try_remove_dir_once(&self.root) {
            return;
        }
        let path = self.root.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn_blocking(move || remove_dir_with_retry(&path));
        } else {
            let _ = std::thread::Builder::new()
                .name("isolated-dir-cleanup".into())
                .spawn(move || remove_dir_with_retry(&path));
        }
    }
}

fn try_remove_dir_once(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_dir() => {
            std::fs::remove_dir_all(path).is_ok()
        }
        _ => true,
    }
}

fn remove_dir_with_retry(path: &Path) {
    for attempt in 0..15 {
        if try_remove_dir_once(path) {
            return;
        }
        if attempt < 14 {
            std::thread::sleep(Duration::from_millis(80));
        }
    }
}

/// Harness 启动时清扫异常退出遗留的隔离运行目录（跳过符号链接，只清理 `isolated-runtime/{codex,claude}/<entry>`）。
pub(crate) fn cleanup_stale_dirs(state_dir: &Path) {
    let base = state_dir.join(ISOLATED_RUNTIME_DIR);
    let Ok(base_meta) = std::fs::symlink_metadata(&base) else {
        return;
    };
    if base_meta.file_type().is_symlink() || !base_meta.is_dir() {
        return;
    }
    for kind in ["codex", "claude"] {
        let kind_dir = base.join(kind);
        let Ok(kind_meta) = std::fs::symlink_metadata(&kind_dir) else {
            continue;
        };
        if kind_meta.file_type().is_symlink() || !kind_meta.is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&kind_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if std::fs::symlink_metadata(&path)
                .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.is_dir())
            {
                let _ = std::fs::remove_dir_all(&path);
            }
        }
    }
}

/// 识别目标 CLI 或上游模型明确拒绝 `effort` / `reasoning_effort` / `output_config`（不含 `output_config.format`）的报错，
/// 仅在明确失败后触发一次省略 `effort` 的兼容降级重试，绝不吞掉限流、鉴权、JSON Schema 报错或网络故障。
pub(crate) fn is_unsupported_effort_error(error_text: &str) -> bool {
    elves_protocol_types::classify_cli_effort_error(error_text)
        == elves_protocol_types::ElvesErrorKind::EffortUnsupported
}

pub(crate) async fn run(
    state_dir: &Path,
    target: &Target,
    request: &Request,
    authorization: &HarnessAuthorization,
) -> Result<Outcome, DispatchError> {
    match target {
        Target::Codex => codex_runner::run(state_dir, request, authorization).await,
        Target::Claude(config) => {
            claude_runner::run(state_dir, config, request, authorization).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolated_run_dir_creates_empty_cwd_cleans_on_drop_and_startup_sweeps_stale() {
        let state = tempfile::tempdir().unwrap();
        let captured_root;
        {
            let run_dir = IsolatedRunDir::new(state.path(), "codex").unwrap();
            captured_root = run_dir.root().to_path_buf();
            assert!(run_dir.cwd().is_dir());
            assert_eq!(std::fs::read_dir(run_dir.cwd()).unwrap().count(), 0);
        }
        assert!(!captured_root.exists(), "Drop 后应自动清理隔离运行目录");

        let stale_codex = state
            .path()
            .join(ISOLATED_RUNTIME_DIR)
            .join("codex")
            .join("stale-uuid-1");
        let stale_claude = state
            .path()
            .join(ISOLATED_RUNTIME_DIR)
            .join("claude")
            .join("stale-uuid-2");
        std::fs::create_dir_all(&stale_codex).unwrap();
        std::fs::create_dir_all(&stale_claude).unwrap();
        cleanup_stale_dirs(state.path());
        assert!(!stale_codex.exists());
        assert!(!stale_claude.exists());
    }

    #[test]
    fn is_unsupported_effort_error_matches_real_rejections_and_ignores_unrelated_errors() {
        assert!(is_unsupported_effort_error(
            "error: unknown option '--effort'"
        ));
        assert!(is_unsupported_effort_error(
            "Unsupported value: 'medium' is not supported for reasoning.effort"
        ));
        assert!(is_unsupported_effort_error(
            "Model does not support effort level 'medium'"
        ));
        assert!(is_unsupported_effort_error(
            "400 output_config: Extra inputs are not permitted"
        ));
        // 严禁误判普通鉴权、断流、best-effort 词组或 output_config.format schema 报错
        assert!(!is_unsupported_effort_error(
            "Invalid API key (best-effort retry failed)"
        ));
        assert!(!is_unsupported_effort_error(
            "service not available: unexpected EOF after effort"
        ));
        assert!(!is_unsupported_effort_error(
            "400 output_config.format is unsupported by this endpoint"
        ));
        assert!(!is_unsupported_effort_error("rate_limit_error"));
    }

    include!("../tests/acceptance/isolated_inference.rs");
}
