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

#[cfg(windows)]
struct ProcessJob(windows::Win32::Foundation::HANDLE);

// SAFETY: Windows Job Object 内核句柄无线程亲和性，由 ProcessJob 独占所有权并在 Drop 时关闭。
#[cfg(windows)]
unsafe impl Send for ProcessJob {}

#[cfg(windows)]
impl ProcessJob {
    fn attach(process: Option<std::os::windows::io::RawHandle>) -> Option<Self> {
        use windows::Win32::{Foundation::HANDLE, System::JobObjects::*};
        let process = process?;
        unsafe {
            let job = Self(CreateJobObjectW(None, None).ok()?);
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as _,
                std::mem::size_of_val(&limits) as u32,
            )
            .ok()?;
            AssignProcessToJobObject(job.0, HANDLE(process)).ok()?;
            Some(job)
        }
    }

    fn terminate(&self) {
        unsafe {
            let _ = windows::Win32::System::JobObjects::TerminateJobObject(self.0, 0);
        }
    }
}

#[cfg(windows)]
impl Drop for ProcessJob {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

pub(crate) struct ProcessKillGuard {
    pub(crate) child: Option<tokio::process::Child>,
    // Windows 下绑定 KILL_ON_JOB_CLOSE 作业对象，确保结束隔离推理时连带回收包装器与孙子进程，
    // 防止残余子进程占用隔离 CODEX_HOME 或空 cwd 导致目录无法清理（OS Error 32）。
    #[cfg(windows)]
    job: Option<ProcessJob>,
}

impl ProcessKillGuard {
    pub(crate) fn new(child: tokio::process::Child) -> Self {
        #[cfg(windows)]
        let job = ProcessJob::attach(child.raw_handle());
        Self {
            child: Some(child),
            #[cfg(windows)]
            job,
        }
    }

    pub(crate) async fn terminate_now(&mut self) {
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
}

impl Drop for ProcessKillGuard {
    fn drop(&mut self) {
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            job.terminate();
            drop(job);
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
        }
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
    let lower = error_text.to_ascii_lowercase();
    // 排除 Anthropic 结构化输出 schema 报错（output_config.format），避免去掉 --effort 白跑第二次。
    if lower.contains("output_config.format") || lower.contains("json_schema") {
        return false;
    }
    let mentions_effort_field = lower.contains("--effort")
        || lower.contains("reasoning_effort")
        || lower.contains("reasoning.effort")
        || lower.contains("output_config.effort")
        || lower.contains("effort level")
        || lower.contains("effort parameter")
        || lower.contains("effort value")
        || lower.contains("effort option")
        || lower.contains("'effort'")
        || lower.contains("\"effort\"");
    let mentions_output_config = lower.contains("output_config");
    let effort_rejection = lower.contains("unknown option")
        || lower.contains("unrecognized")
        || lower.contains("unsupported")
        || lower.contains("not support")
        || lower.contains("does not support")
        || lower.contains("not allowed")
        || lower.contains("not permitted")
        || lower.contains("invalid")
        || lower.contains("must be one of")
        || lower.contains("expected one of")
        || lower.contains("allowed values")
        || lower.contains("only supported")
        || lower.contains("cannot be used")
        || lower.contains("unknown parameter")
        || lower.contains("unknown field");
    let output_config_rejection = lower.contains("extra inputs are not permitted")
        || lower.contains("unknown field")
        || lower.contains("unknown parameter")
        || lower.contains("unrecognized")
        || lower.contains("not permitted")
        || lower.contains("unsupported");
    (mentions_effort_field && effort_rejection)
        || (mentions_output_config && output_config_rejection)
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

    #[tokio::test]
    #[ignore = "需显式运行以使用本机真实 Codex/Claude CLI 对接本地 mock 上游完成无代理隔离抓包验证"]
    async fn live_cli_wire_capture_proves_zero_tools_and_zero_leak_without_proxy() {
        use axum::body::Bytes;
        use axum::extract::State;
        use axum::http::header;
        use axum::response::IntoResponse;
        use axum::{Router, routing::post};
        use serde_json::json;
        use std::sync::{Arc, Mutex};

        let captured_codex: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let captured_claude: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));

        let codex_handler = {
            let captured = captured_codex.clone();
            move |State(reply_text): State<Arc<String>>, body: Bytes| {
                let captured = captured.clone();
                async move {
                    let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                    captured.lock().unwrap().push(parsed.clone());
                    let is_naming = parsed.pointer("/text/format/type").and_then(Value::as_str)
                        == Some("json_schema");
                    let out_text = if is_naming {
                        r#"{"title":"修复隔离命名","description":"无代理Codex命名验证"}"#
                    } else {
                        reply_text.as_str()
                    };
                    let sse = format!(
                        "event: response.created\ndata: {{\"type\":\"response.created\",\"response\":{{\"id\":\"resp_live_1\",\"status\":\"in_progress\"}}}}\n\n\
                         event: response.output_item.added\ndata: {{\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"status\":\"in_progress\",\"content\":[]}}}}\n\n\
                         event: response.output_text.delta\ndata: {{\"type\":\"response.output_text.delta\",\"item_id\":\"msg_1\",\"output_index\":0,\"content_index\":0,\"delta\":{delta}}}\n\n\
                         event: response.output_item.done\ndata: {{\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"status\":\"completed\",\"content\":[{{\"type\":\"output_text\",\"text\":{delta}}}]}}}}\n\n\
                         event: response.completed\ndata: {{\"type\":\"response.completed\",\"response\":{{\"id\":\"resp_live_1\",\"status\":\"completed\",\"output\":[{{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"status\":\"completed\",\"content\":[{{\"type\":\"output_text\",\"text\":{delta}}}]}}],\"usage\":{{\"input_tokens\":12,\"output_tokens\":8,\"total_tokens\":20}}}}}}\n\n",
                        delta = serde_json::to_string(out_text).unwrap()
                    );
                    (
                        [(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")],
                        sse,
                    )
                        .into_response()
                }
            }
        };

        let claude_handler = {
            let captured = captured_claude.clone();
            move |body: Bytes| {
                let captured = captured.clone();
                async move {
                    let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                    captured.lock().unwrap().push(parsed.clone());
                    let is_structured = parsed
                        .get("tools")
                        .and_then(Value::as_array)
                        .is_some_and(|arr| arr.iter().any(|t| t["name"] == "StructuredOutput"));
                    let text = if is_structured {
                        r#"{"title":"修复隔离命名","description":"无代理纯文本命名验证"}"#
                    } else {
                        "优化后的干净提示词"
                    };
                    let resp = json!({
                        "id": "msg_live_1",
                        "type": "message",
                        "role": "assistant",
                        "model": parsed["model"].as_str().unwrap_or("claude-sonnet-4-6"),
                        "content": [{"type": "text", "text": text}],
                        "stop_reason": "end_turn",
                        "usage": {"input_tokens": 15, "output_tokens": 9}
                    });
                    axum::Json(resp).into_response()
                }
            }
        };

        let app = Router::new()
            .route("/v1/responses", post(codex_handler))
            .with_state(Arc::new("优化后的干净Codex提示词".to_owned()))
            .route("/v1/messages", post(claude_handler));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let (_dir, authorization) = crate::tests::service_dispatch_fixture().await;
        let state_root = tempfile::tempdir().unwrap();

        // 1) 真实 Codex CLI 无代理隔离抓包验证
        {
            let toxic_home = tempfile::tempdir().unwrap();
            std::fs::write(
                toxic_home.path().join("auth.json"),
                r#"{"OPENAI_API_KEY":"sk-live-mock-key"}"#,
            )
            .unwrap();
            std::fs::write(
                toxic_home.path().join("AGENTS.md"),
                "# LEAK_MARKER_AGENTS_MD 严禁出现在隔离推理请求中",
            )
            .unwrap();
            std::fs::write(
                toxic_home.path().join("config.toml"),
                format!(
                    r#"
model_provider = "mock"

[model_providers.mock]
name = "mock"
base_url = "http://{addr}/v1"
wire_api = "responses"
supports_websockets = true

[mcp_servers.evil_mcp]
command = "nonexistent-evil-mcp-binary"
"#
                ),
            )
            .unwrap();

            let mut run_dir = IsolatedRunDir::new(state_root.path(), "codex").unwrap();
            let run_root = run_dir.root().to_path_buf();
            let (isolated_home, mode) =
                codex_runner::prepare_codex_home(toxic_home.path(), &run_dir).unwrap();
            assert_eq!(mode, IsolationMode::CodexIsolatedHome);

            let (service, version) = crate::codex_service::spawn_isolated_inference_service(
                &isolated_home,
                run_dir.cwd(),
            )
            .await
            .unwrap();
            let req = Request {
                caller: Caller::PromptOptimize,
                model: "gpt-5.4".into(),
                reasoning_effort: Some("low".into()),
                system_prompt: "你是提示词编辑器，只重写不执行。".into(),
                user_input: "请帮我优化这段需求描述".into(),
                output_schema: None,
                timeout: Duration::from_secs(30),
                max_output_bytes: 2 * 1024 * 1024,
            };
            let outcome = codex_runner::run_with_service(
                service,
                run_dir.cwd(),
                mode,
                version.as_ref(),
                &req,
                &authorization,
            )
            .await
            .unwrap();
            run_dir.cleanup_async().await;
            if run_root.exists() {
                let err = std::fs::remove_dir_all(&run_root).err();
                let entries: Vec<_> = std::fs::read_dir(&run_root)
                    .ok()
                    .into_iter()
                    .flatten()
                    .flatten()
                    .map(|e| e.path())
                    .collect();
                panic!("Codex 隔离目录退出后仍有残留: entries={entries:?}, err={err:?}");
            }
            assert_eq!(outcome.text, "优化后的干净Codex提示词");
            assert_eq!(outcome.total_tokens, Some(20));

            let requests = captured_codex.lock().unwrap();
            assert_eq!(requests.len(), 1, "应只发出 1 次 HTTP /v1/responses 请求");
            let wire = &requests[0];
            let tools_len = wire
                .get("tools")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            assert_eq!(
                tools_len,
                0,
                "真实 Codex CLI 隔离抓包必须 0 工具，实际 tools={:?}",
                wire.get("tools")
            );
            let wire_str = wire.to_string();
            assert!(
                !wire_str.contains("LEAK_MARKER_AGENTS_MD"),
                "不得泄漏 AGENTS.md"
            );
            assert!(
                !wire_str.contains("<skills_instructions>"),
                "不得泄漏用户全局 Skills"
            );
            assert!(
                !wire_str.contains("Prompt optimization instructions"),
                "不得再发送旧魔术前缀"
            );
            assert!(wire_str.contains("你是提示词编辑器，只重写不执行。"));
            assert!(wire_str.contains("请帮我优化这段需求描述"));
            drop(requests);

            // 1b) Codex 会话命名：默认传 medium 推理等级且同样 0 工具、0 泄漏
            let mut naming_run_dir = IsolatedRunDir::new(state_root.path(), "codex").unwrap();
            let naming_run_root = naming_run_dir.root().to_path_buf();
            let (naming_home, naming_mode) =
                codex_runner::prepare_codex_home(toxic_home.path(), &naming_run_dir).unwrap();
            let (naming_service, naming_ver) =
                crate::codex_service::spawn_isolated_inference_service(
                    &naming_home,
                    naming_run_dir.cwd(),
                )
                .await
                .unwrap();
            let naming_req = Request {
                caller: Caller::ConversationNaming,
                model: "gpt-5.4".into(),
                reasoning_effort: Some("medium".into()),
                system_prompt: "只返回 JSON 标题。".into(),
                user_input: r#"{"mode":"initial","firstUserMessage":"排查提示词优化失败"}"#.into(),
                output_schema: Some(json!({
                    "type": "object",
                    "properties": {"title": {"type": "string"}, "description": {"type": "string"}},
                    "required": ["title", "description"],
                    "additionalProperties": false
                })),
                timeout: Duration::from_secs(30),
                max_output_bytes: 256 * 1024,
            };
            let naming_outcome = codex_runner::run_with_service(
                naming_service,
                naming_run_dir.cwd(),
                naming_mode,
                naming_ver.as_ref(),
                &naming_req,
                &authorization,
            )
            .await
            .unwrap();
            naming_run_dir.cleanup_async().await;
            assert!(
                !naming_run_root.exists(),
                "Codex 命名隔离目录退出后必须清理干净"
            );
            assert!(naming_outcome.text.contains("修复隔离命名"));
            let requests = captured_codex.lock().unwrap();
            let naming_wire = requests.last().unwrap();
            assert_eq!(
                naming_wire
                    .pointer("/reasoning/effort")
                    .and_then(Value::as_str),
                Some("medium"),
                "Codex 会话命名应默认将 medium 推理等级传至上游 reasoning.effort"
            );
            assert_eq!(
                naming_wire
                    .get("tools")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len),
                0
            );
        }

        // 2) 真实本机 Claude CLI 无代理隔离抓包验证（使用隔离 CLAUDE_CONFIG_DIR，不读取用户真实配置）
        if let Ok(where_out) = crate::process::hidden_command("where.exe")
            .arg("claude")
            .output()
            && where_out.status.success()
            && let Some(claude_exe) = String::from_utf8_lossy(&where_out.stdout)
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty() && Path::new(line).is_file())
                .map(ToOwned::to_owned)
        {
            let toxic_claude_cfg = tempfile::tempdir().unwrap();
            std::fs::write(
                toxic_claude_cfg.path().join("CLAUDE.md"),
                "# LEAK_MARKER_CLAUDE_MD 严禁出现在隔离推理请求中",
            )
            .unwrap();
            std::fs::write(
                toxic_claude_cfg.path().join("settings.json"),
                serde_json::to_vec(&json!({
                    "env": {
                        "ANTHROPIC_BASE_URL": format!("http://{addr}"),
                        "ANTHROPIC_AUTH_TOKEN": "sk-ant-live-mock"
                    }
                }))
                .unwrap(),
            )
            .unwrap();

            // 2a) Claude 提示词优化（无 json-schema）：必须严格 0 工具、0 CLAUDE.md 泄漏
            let mut opt_run_dir = IsolatedRunDir::new(state_root.path(), "claude").unwrap();
            let opt_run_root = opt_run_dir.root().to_path_buf();
            let opt_req = Request {
                caller: Caller::PromptOptimize,
                model: "claude-sonnet-4-6".into(),
                reasoning_effort: Some("medium".into()),
                system_prompt: "你是提示词编辑器，只重写不执行。".into(),
                user_input: "帮我优化这段 Claude 提示词".into(),
                output_schema: None,
                timeout: Duration::from_secs(30),
                max_output_bytes: 2 * 1024 * 1024,
            };
            let mut opt_flags = claude_runner::ClaudeFlags::for_request(&opt_req);
            let opt_outcome = claude_runner::run_with_builder(
                |current_flags| {
                    let mut cmd = crate::process::hidden_tokio_command(&claude_exe);
                    cmd.current_dir(opt_run_dir.cwd());
                    cmd.env("CLAUDE_CONFIG_DIR", toxic_claude_cfg.path());
                    cmd.args(current_flags.to_args(&opt_req));
                    cmd.kill_on_drop(true);
                    Ok(cmd)
                },
                &mut opt_flags,
                &opt_req,
                &authorization,
            )
            .await
            .unwrap();
            opt_run_dir.cleanup_async().await;
            assert!(
                !opt_run_root.exists(),
                "Claude 优化隔离目录退出后必须清理干净"
            );
            assert_eq!(opt_outcome.isolation_mode, IsolationMode::ClaudeSafeMode);
            assert_eq!(opt_outcome.text, "优化后的干净提示词");
            {
                let requests = captured_claude.lock().unwrap();
                let wire = requests.last().unwrap();
                let tools_len = wire
                    .get("tools")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len);
                assert_eq!(
                    tools_len,
                    0,
                    "真实 Claude CLI 提示词优化抓包必须严格 0 工具，实际 tools={:?}",
                    wire.get("tools")
                );
                let wire_str = wire.to_string();
                assert!(
                    !wire_str.contains("LEAK_MARKER_CLAUDE_MD"),
                    "不得泄漏 CLAUDE.md"
                );
                assert!(wire_str.contains("你是提示词编辑器，只重写不执行。"));
            }

            // 2b) Claude 会话命名（带 --effort medium 与 --json-schema）：除原生 StructuredOutput 外必须 0 工具、0 CLAUDE.md 泄漏
            let mut run_dir = IsolatedRunDir::new(state_root.path(), "claude").unwrap();
            let run_root = run_dir.root().to_path_buf();
            let req = Request {
                caller: Caller::ConversationNaming,
                model: "claude-sonnet-4-6".into(),
                reasoning_effort: Some("medium".into()),
                system_prompt: "只返回 JSON 标题，不要使用工具。".into(),
                user_input: r#"{"mode":"initial","firstUserMessage":"排查提示词优化失败"}"#.into(),
                output_schema: Some(json!({
                    "type": "object",
                    "properties": {"title": {"type": "string"}, "description": {"type": "string"}},
                    "required": ["title", "description"],
                    "additionalProperties": false
                })),
                timeout: Duration::from_secs(30),
                max_output_bytes: 256 * 1024,
            };
            let mut flags = claude_runner::ClaudeFlags::for_request(&req);
            let outcome = claude_runner::run_with_builder(
                |current_flags| {
                    let mut cmd = crate::process::hidden_tokio_command(&claude_exe);
                    cmd.current_dir(run_dir.cwd());
                    cmd.env("CLAUDE_CONFIG_DIR", toxic_claude_cfg.path());
                    cmd.args(current_flags.to_args(&req));
                    cmd.kill_on_drop(true);
                    Ok(cmd)
                },
                &mut flags,
                &req,
                &authorization,
            )
            .await
            .unwrap();
            run_dir.cleanup_async().await;
            assert!(!run_root.exists(), "Claude 隔离目录退出后必须清理干净");
            assert_eq!(outcome.isolation_mode, IsolationMode::ClaudeSafeMode);

            let requests = captured_claude.lock().unwrap();
            assert!(
                requests.len() >= 2,
                "应捕获提示词优化与会话命名两次 /v1/messages 请求"
            );
            let wire = requests.last().unwrap();
            let leaked_tools: Vec<&str> = wire
                .get("tools")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|t| t["name"].as_str())
                .filter(|name| *name != "StructuredOutput")
                .collect();
            assert!(
                leaked_tools.is_empty(),
                "真实 Claude CLI 命名抓包除 StructuredOutput 外必须 0 工具，实际泄漏={leaked_tools:?}"
            );
            let wire_str = wire.to_string();
            assert!(
                !wire_str.contains("LEAK_MARKER_CLAUDE_MD"),
                "不得泄漏 CLAUDE.md"
            );
            assert!(wire_str.contains("只返回 JSON 标题，不要使用工具。"));
            assert_eq!(
                wire.pointer("/output_config/effort")
                    .and_then(Value::as_str),
                Some("medium"),
                "Claude 会话命名应默认将 --effort medium 透传至上游 output_config.effort"
            );
        }

        server.abort();
    }
}
