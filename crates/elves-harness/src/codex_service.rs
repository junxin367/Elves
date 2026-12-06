use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, bail};
use async_trait::async_trait;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;

use crate::codex_server::PrivateServer;
use crate::service_transport::{self, WriteFrame};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(45);

pub trait ServiceDispatchPermit: Send {
    fn commit(
        self: Box<Self>,
        dispatch: Box<dyn FnOnce() -> anyhow::Result<()> + Send>,
    ) -> anyhow::Result<()>;
}

#[async_trait]
pub trait ServiceDispatchGuard: Send + Sync {
    async fn prepare_dispatch(&self) -> anyhow::Result<Box<dyn ServiceDispatchPermit>>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ServiceTransport {
    /// Elves 私有 app-server（经 proxy 的 WebSocket）：Harness 退出或升级后执行中的任务继续，再启动时接上。
    PrivateServer,
    /// app-server 是 Harness 的 stdio 子进程，随 Harness 一起结束；仅在私有服务不可用时兜底。
    Stdio,
}

impl ServiceTransport {
    pub(crate) fn execution_label(self) -> &'static str {
        match self {
            Self::PrivateServer => "app-server-private-proxy",
            Self::Stdio => "app-server-stdio",
        }
    }

    pub(crate) fn supports_handoff(self) -> bool {
        matches!(self, Self::PrivateServer)
    }
}

pub(crate) struct RunningService {
    pub(crate) child: Child,
    // 占用检查绑定实际启动的实例目录，不能借用后来切换的设置或其他 Codex Home。
    pub(crate) codex_home: Option<PathBuf>,
    pub(crate) transport: ServiceTransport,
    /// 私有服务的身份（进程、代次、套接字）；stdio 兜底时为空。
    pub(crate) server: Option<PrivateServer>,
    pub(crate) stdin: mpsc::Sender<WriteFrame>,
    pub(crate) stdout: BufReader<Box<dyn AsyncRead + Send + Sync + Unpin>>,
}

#[cfg(test)]
impl RunningService {
    pub(crate) fn for_test(child: Child) -> anyhow::Result<Self> {
        Self::for_test_with_transport(child, ServiceTransport::Stdio)
    }

    pub(crate) fn for_test_with_transport(
        mut child: Child,
        transport: ServiceTransport,
    ) -> anyhow::Result<Self> {
        let (stdin, _) = service_transport::spawn_writer(
            child.stdin.take().context("missing stdin")?,
            REQUEST_TIMEOUT,
        );
        let stdout: Box<dyn AsyncRead + Send + Sync + Unpin> =
            Box::new(child.stdout.take().context("missing stdout")?);
        Ok(Self {
            child,
            codex_home: None,
            transport,
            server: None,
            stdin,
            stdout: BufReader::new(stdout),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Candidate {
    path: PathBuf,
    shell: bool,
    version: Option<crate::cli_wrapper::CodexCliVersion>,
    ordinal: usize,
}

pub(crate) async fn spawn_service() -> anyhow::Result<RunningService> {
    spawn_service_with(true).await
}

/// 为提示词优化、会话命名等一次性隔离无工具推理启动独立的临时 stdio `codex app-server`：
/// - 必须使用调用方指定的隔离 `CODEX_HOME` 与空工作目录，杜绝读取用户主目录或项目的 `AGENTS.md` / Skills / MCP / Hooks；
/// - 不附加 `--analytics-default-enabled`，不接入 Elves 私有持久化服务，也不注入编码工具运行时 PATH；
/// - 返回检测到的 Codex CLI 版本供调用方在遇到旧版内置计划工具泄漏时给出明确升级提示。
pub(crate) async fn spawn_isolated_inference_service(
    codex_home: &Path,
    working_directory: &Path,
) -> anyhow::Result<(RunningService, Option<crate::cli_wrapper::CodexCliVersion>)> {
    let candidates = discover_candidates().await;
    let mut errors = Vec::new();
    for candidate in candidates {
        match stdio_isolated_service(&candidate, codex_home, working_directory) {
            Ok(service) => {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "remote_access.isolated_inference.codex_started",
                    json!({
                        "executable": candidate.path.to_string_lossy(),
                        "version": candidate.version.as_ref().map(|v| v.raw.as_str()),
                        "shell": candidate.shell,
                        "processId": service.child.id(),
                        "codexHome": codex_home.to_string_lossy(),
                        "cwd": working_directory.to_string_lossy(),
                        "hidden": true
                    }),
                );
                return Ok((service, candidate.version));
            }
            Err(error) => errors.push(format!("{}: {error}", candidate.path.display())),
        }
    }
    let message = if errors.is_empty() {
        "未找到 Codex CLI 可执行文件".to_string()
    } else {
        format!("无法启动 Codex CLI 隔离推理进程：{}", errors.join("；"))
    };
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "remote_access.isolated_inference.codex_unavailable",
        json!({ "error": truncate_error(&message) }),
    );
    bail!(message)
}

async fn spawn_service_with(allow_private: bool) -> anyhow::Result<RunningService> {
    let settings = crate::settings::SettingsStore::default()
        .load()
        .unwrap_or_default();
    let codex_home = crate::codex_home::codex_home_dir_for_settings(&settings);
    let candidates = discover_candidates().await;
    let mut errors = Vec::new();
    for candidate in candidates {
        match spawn_candidate(&candidate, &codex_home, allow_private).await {
            Ok(service) => {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "remote_access.codex_service.started",
                    json!({
                        "executable": candidate.path.to_string_lossy(),
                        "shell": candidate.shell,
                        "processId": service.child.id(),
                        "serverProcessId": service.server.as_ref().map(|server| server.process_id),
                        "serverGeneration": service.server.as_ref().map(|server| server.generation.clone()),
                        "codexHome": codex_home.to_string_lossy(),
                        "transport": service.transport.execution_label(),
                        "hidden": true
                    }),
                );
                return Ok(service);
            }
            Err(error) => errors.push(format!("{}: {error}", candidate.path.display())),
        }
    }
    let message = if errors.is_empty() {
        "未找到 Codex CLI 可执行文件".to_string()
    } else {
        format!("无法启动 Codex CLI app-server：{}", errors.join("；"))
    };
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "remote_access.codex_service.unavailable",
        json!({ "error": truncate_error(&message) }),
    );
    bail!(message)
}

async fn spawn_candidate(
    candidate: &Candidate,
    codex_home: &Path,
    allow_private: bool,
) -> anyhow::Result<RunningService> {
    // 用户要求（2026-11-21）：优先使用 Elves 私有 app-server，执行中的 Codex 才能撑过 Harness 退出与升级；
    // 私有服务不可用时退回 stdio，此时 Harness 退出会结束 Codex，关停判定会拦住执行中的任务。
    if allow_private && crate::codex_server::supported() {
        match private_service(candidate, codex_home).await {
            Ok(service) => return Ok(service),
            Err(error) => {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "remote_access.codex_service.private_server_unavailable",
                    json!({
                        "executable": candidate.path.to_string_lossy(),
                        "fallback": "stdio",
                        "reason": truncate_error(&format!("{error:#}")),
                    }),
                );
            }
        }
    }
    stdio_service(candidate, codex_home)
}

fn apply_service_environment(command: &mut Command, candidate: &Candidate, codex_home: &Path) {
    // 用户要求服务模式独立于 Codex App；为 app-server 及其命令子进程注入 Elves 自带工具，
    // 只修改子进程环境，不写入用户或系统 PATH。私有服务与 stdio 兜底必须使用同一套环境。
    let tool_runtime = crate::tool_runtime::apply_to_command(command);
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "remote_access.codex_service.tool_runtime",
        json!({"runtime":tool_runtime.diagnostic_value()}),
    );
    // 用户要求 Node REPL 与 Codex App 使用同一 CLI 入口；node_repl 通过此环境变量定位当前 Codex。
    command.env("CODEX_CLI_PATH", &candidate.path);
    // 服务模式只指定 Codex 数据目录；保留真实 HOME/USERPROFILE，避免 Cargo、Git 等工具读错用户配置。
    command.env("CODEX_HOME", codex_home);
}

async fn private_service(
    candidate: &Candidate,
    codex_home: &Path,
) -> anyhow::Result<RunningService> {
    // .cmd/.sh 包装器启动的是一棵子进程树，记录到的 PID 不是真正的 app-server，无法按身份安全停止。
    anyhow::ensure!(!candidate.shell, "Codex CLI 是脚本包装器，不使用私有服务");
    let version = candidate
        .version
        .as_ref()
        .map(|version| version.raw.clone())
        .context("无法确认 Codex CLI 版本，不使用私有服务")?;
    let server_command = |socket: &Path| {
        let listen = format!("unix://{}", socket.display());
        let mut command = command_with_args(
            candidate,
            [
                "app-server",
                "--listen",
                &listen,
                "--analytics-default-enabled",
            ],
        );
        apply_service_environment(&mut command, candidate, codex_home);
        // 私有服务比 Harness 活得久，工作目录不能放在 Elves 安装目录里，否则卸载时目录被占用。
        command.current_dir(std::env::temp_dir());
        command
    };
    let proxy_command = |socket: &Path| {
        let mut command = command_with_args(
            candidate,
            [
                "app-server",
                "proxy",
                "--sock",
                socket.to_string_lossy().as_ref(),
            ],
        );
        command.env("CODEX_HOME", codex_home);
        command
    };
    let server = crate::codex_server::ensure(
        &candidate.path,
        &version,
        codex_home,
        &server_command,
        &proxy_command,
    )
    .await?;
    let connection =
        crate::codex_server::connect(proxy_command(&server.socket), REQUEST_TIMEOUT).await?;
    Ok(RunningService {
        child: connection.child,
        codex_home: Some(codex_home.to_path_buf()),
        transport: ServiceTransport::PrivateServer,
        server: Some(server),
        stdin: connection.stdin,
        stdout: connection.stdout,
    })
}

fn stdio_service(candidate: &Candidate, codex_home: &Path) -> anyhow::Result<RunningService> {
    let mut command = candidate_command(candidate);
    apply_service_environment(&mut command, candidate, codex_home);
    let working_directory = std::env::current_dir().context("读取 Elves 工作目录失败")?;
    command
        .current_dir(working_directory)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // stdio 兜底的 app-server 随 Harness 一起结束；执行中的任务无法交接，关停判定会拦截。
        .kill_on_drop(true);

    let mut child = command
        .spawn()
        .with_context(|| format!("启动 {} 失败", candidate.path.display()))?;
    let stdin = child
        .stdin
        .take()
        .context("Codex CLI service 标准输入不可用")?;
    let (stdin, _writer_task) = service_transport::spawn_writer(stdin, REQUEST_TIMEOUT);
    let stdout = child
        .stdout
        .take()
        .context("Codex CLI service 标准输出不可用")?;
    if let Some(stderr) = child.stderr.take() {
        let executable = candidate.path.to_string_lossy().to_string();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "remote_access.codex_service.stderr",
                    json!({
                        "executable": executable,
                        "message": truncate_error(&line)
                    }),
                );
            }
        });
    }
    let stdout: Box<dyn AsyncRead + Send + Sync + Unpin> = Box::new(stdout);
    Ok(RunningService {
        child,
        codex_home: Some(codex_home.to_path_buf()),
        transport: ServiceTransport::Stdio,
        server: None,
        stdin,
        stdout: BufReader::new(stdout),
    })
}

fn stdio_isolated_service(
    candidate: &Candidate,
    codex_home: &Path,
    working_directory: &Path,
) -> anyhow::Result<RunningService> {
    // 用户要求隔离推理不开启遥测、不进入私有服务，并显式绑定隔离 CODEX_HOME 与独立空 cwd。
    let mut command = command_with_args(candidate, ["app-server"]);
    command.env("CODEX_CLI_PATH", &candidate.path);
    command.env("CODEX_HOME", codex_home);
    command
        .current_dir(working_directory)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = command
        .spawn()
        .with_context(|| format!("启动 {} 失败", candidate.path.display()))?;
    let stdin = child
        .stdin
        .take()
        .context("Codex CLI 隔离进程标准输入不可用")?;
    let (stdin, _writer_task) = service_transport::spawn_writer(stdin, REQUEST_TIMEOUT);
    let stdout = child
        .stdout
        .take()
        .context("Codex CLI 隔离进程标准输出不可用")?;
    if let Some(stderr) = child.stderr.take() {
        let executable = candidate.path.to_string_lossy().to_string();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "remote_access.isolated_inference.codex_stderr",
                    json!({
                        "executable": executable,
                        "message": truncate_error(&line)
                    }),
                );
            }
        });
    }
    let stdout: Box<dyn AsyncRead + Send + Sync + Unpin> = Box::new(stdout);
    Ok(RunningService {
        child,
        codex_home: Some(codex_home.to_path_buf()),
        transport: ServiceTransport::Stdio,
        server: None,
        stdin,
        stdout: BufReader::new(stdout),
    })
}

fn command_with_args<const N: usize>(
    candidate: &Candidate,
    args: [&str; N],
) -> Command {
    #[cfg(not(windows))]
    if candidate.shell {
        let command_line = std::iter::once(format!("\"{}\"", candidate.path.display()))
            .chain(
                args.iter()
                    .map(|arg| format!("\"{}\"", arg.replace('"', "\\\""))),
            )
            .collect::<Vec<_>>()
            .join(" ");
        let mut command = crate::process::hidden_tokio_command("sh");
        command.args(["-lc", &command_line]);
        return command;
    }

    // Rust invokes .cmd/.bat through cmd.exe with the required quoting. Building
    // a cmd /c string with ordinary args escapes its quotes as literal backslashes.
    let mut command = crate::process::hidden_tokio_command(&candidate.path);
    command.args(args);
    command
}

fn candidate_command(candidate: &Candidate) -> Command {
    command_with_args(candidate, ["app-server", "--analytics-default-enabled"])
}

async fn discover_candidates() -> Vec<Candidate> {
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |path: PathBuf, shell: bool| {
        if crate::cli_wrapper::is_desktop_codex_path(&path) {
            return;
        }
        let key = format!("{}:{shell}", path.to_string_lossy().to_ascii_lowercase());
        if seen.insert(key) {
            let ordinal = candidates.len();
            candidates.push(Candidate {
                path,
                shell,
                version: None,
                ordinal,
            });
        }
    };

    for path in crate::cli_wrapper::default_user_runtime_candidates() {
        if path.is_file() {
            add(path, false);
        }
    }
    let mut discovery_command =
        crate::process::hidden_tokio_command(if cfg!(windows) { "where.exe" } else { "sh" });
    discovery_command.args(if cfg!(windows) {
        vec!["codex".to_string()]
    } else {
        vec!["-lc".to_string(), "command -v codex".to_string()]
    });
    if let Ok(output) = discovery_command.output().await {
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            let path = PathBuf::from(line.trim());
            if path.as_os_str().is_empty() {
                continue;
            }
            if cfg!(windows) && path.extension().is_none() {
                continue;
            }
            let shell = path.extension().is_none()
                || path.extension().is_some_and(|extension| {
                    extension.eq_ignore_ascii_case("cmd")
                        || extension.eq_ignore_ascii_case("bat")
                        || extension.eq_ignore_ascii_case("sh")
                });
            add(path, shell);
        }
    }
    add(PathBuf::from("codex"), true);
    // 保留主线的 CLI 选择约束：按实际版本优先使用较新运行时，不能误启桌面可执行文件。
    for candidate in &mut candidates {
        candidate.version = crate::cli_wrapper::probe_codex_cli_version(&candidate.path);
    }
    candidates.sort_by(compare_candidates);
    candidates
}

#[derive(Clone, Debug)]
pub(crate) struct SelectedCodexRuntime {
    pub path: PathBuf,
    pub version: Option<crate::cli_wrapper::CodexCliVersion>,
}

/// 返回 Codex 引擎实际优先选中的运行时路径与版本（与 `spawn_service` 保持同一候选排序规则，
/// 避免设置页显示 `PATH` 首项而与实际运行的 `OpenAI\Codex\bin` 或新版 CLI 不一致）。
pub(crate) async fn selected_runtime() -> Option<SelectedCodexRuntime> {
    let candidates = discover_candidates().await;
    if let Some(best) = candidates
        .into_iter()
        .find(|candidate| candidate.path.is_file() || candidate.version.is_some())
    {
        return Some(SelectedCodexRuntime {
            path: best.path,
            version: best.version,
        });
    }
    crate::codex_server::running_for_settings().map(|server| {
        let version = crate::cli_wrapper::parse_codex_cli_version(&server.cli_version)
            .or_else(|| crate::cli_wrapper::probe_codex_cli_version(&server.cli_path));
        SelectedCodexRuntime {
            path: server.cli_path,
            version,
        }
    })
}

fn compare_candidates(left: &Candidate, right: &Candidate) -> std::cmp::Ordering {
    match (&left.version, &right.version) {
        (Some(left), Some(right)) => crate::cli_wrapper::compare_codex_versions(right, left),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => left.ordinal.cmp(&right.ordinal),
    }
    .then_with(|| left.shell.cmp(&right.shell))
    .then_with(|| left.path.cmp(&right.path))
}

pub(crate) fn normalize_model(model: &Value) -> Option<Value> {
    if model.get("hidden").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let model_name = model
        .get("model")
        .and_then(Value::as_str)
        .or_else(|| model.get("id").and_then(Value::as_str))
        .filter(|value| !value.trim().is_empty())?;
    let mut supported = model
        .get("supportedReasoningEfforts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    // 用户要求：没有桌面注入时，GPT 默认提供 Ultra；此补齐仅作用于 CLI 兜底，
    // 桌面界面增强仍按 Codex 的可见等级和功能开关独立处理。
    if model_name
        .trim()
        .rsplit('/')
        .next()
        .is_some_and(|slug| slug.to_ascii_lowercase().starts_with("gpt-"))
        && !supported
            .iter()
            .any(|effort| effort["reasoningEffort"] == "ultra")
    {
        supported.push(json!({
            "reasoningEffort": "ultra",
            "description": "Maximum reasoning with automatic task delegation"
        }));
    }
    let service_tiers = model
        .get("serviceTiers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let request_model = model
        .get("requestModel")
        .or_else(|| model.get("request_model"))
        .and_then(Value::as_str)
        .unwrap_or(model_name);
    // Fast 仅开放给实际请求的 GPT 模型及目录明确提供的档位；显式不支持、未知和非 GPT 保持关闭。
    let fast_supported = request_model
        .trim()
        .rsplit('/')
        .next()
        .is_some_and(|slug| slug.to_ascii_lowercase().starts_with("gpt-"))
        && !["supportsFast", "supports_fast", "fastModeSupported"]
            .iter()
            .any(|key| model.get(*key).and_then(Value::as_bool) == Some(false))
        && service_tiers
            .iter()
            .any(|tier| matches!(tier["id"].as_str(), Some("priority" | "fast")));
    Some(json!({
        "id": model.get("id").and_then(Value::as_str).unwrap_or(model_name),
        "model": model_name,
        "requestModel":request_model,
        "displayName": model.get("displayName").and_then(Value::as_str).unwrap_or(model_name),
        "supportedReasoningEfforts": supported,
        "defaultReasoningEffort": model.get("defaultReasoningEffort").cloned().unwrap_or(Value::Null),
        "serviceTiers":service_tiers,
        "fastModeSupported":fast_supported
    }))
}

fn service_history_items_page(page: &Value) -> (Vec<Value>, Option<String>) {
    let mut items = page
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|entry| entry.get("item").cloned().unwrap_or_else(|| entry.clone()))
        .collect::<Vec<_>>();
    items.reverse();
    let next_cursor = page
        .get("nextCursor")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    (items, next_cursor)
}

pub(crate) fn normalize_history_items_page(
    page: &Value,
    previous_cursor: Option<&str>,
) -> anyhow::Result<(Vec<Value>, Option<String>)> {
    let (items, next_cursor) = service_history_items_page(page);
    // 保留主线的分页防循环检查；历史项顺序和消息原始字段仍由新版解析逻辑处理。
    anyhow::ensure!(
        previous_cursor.is_none() || next_cursor.as_deref() != previous_cursor,
        "历史分页游标未前进"
    );
    Ok((items, next_cursor))
}

pub(crate) fn normalize_thread_response(response: &Value) -> anyhow::Result<Value> {
    let thread = response
        .get("thread")
        .context("Codex CLI service 未返回会话元数据")?;
    let mut normalized = normalize_thread(thread)?;
    if let Some(read_state) = response.get("readState") {
        normalized["readState"] = read_state.clone();
        if let Some(first_unread) = read_state.get("firstUnread") {
            normalized["hasUnreadTurn"] = json!(!first_unread.is_null());
        }
    }
    Ok(normalized)
}

pub(crate) fn normalize_thread(thread: &Value) -> anyhow::Result<Value> {
    let ephemeral = thread
        .get("ephemeral")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let parent_thread_id = thread
        .get("parentThreadId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty());
    let thread_source = thread
        .get("threadSource")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty());
    let source_is_subagent = thread
        .get("source")
        .and_then(Value::as_object)
        .is_some_and(|source| source.contains_key("subAgent") || source.contains_key("subagent"));
    if ephemeral
        || thread.get("attachedToThreadId").is_some_and(|parent| !parent.is_null())
        || parent_thread_id.is_some()
        || source_is_subagent
        || thread_source.is_some_and(|source| source.eq_ignore_ascii_case("subagent"))
        || thread.get("sideConversation") == Some(&Value::Bool(true))
    {
        bail!("Codex CLI service 只提供主会话元数据");
    }
    normalize_thread_metadata_with_preview(thread, true)
}

pub(crate) fn attached_parent_id(thread: &Value) -> Option<&str> {
    thread["attachedToThreadId"].as_str()
        .filter(|parent| !parent.is_empty() && thread["id"] != *parent)
}

pub(crate) fn normalize_session_response(response: &Value) -> anyhow::Result<Value> {
    if attached_parent_id(&response["thread"]).is_none() {
        return normalize_thread_response(response);
    }
    let raw = &response["thread"];
    anyhow::ensure!(raw["ephemeral"] == false && subagent_parent_id(raw).is_none(),
        "原生持久侧边身份无效");
    let mut value = normalize_thread_metadata(raw)?;
    value["viewKind"] = json!("side");
    value["serviceSide"] = json!(true);
    value["parentThreadId"] = raw["attachedToThreadId"].clone();
    value["attachedToThreadId"] = raw["attachedToThreadId"].clone();
    if let Some(read_state) = response.get("readState") {
        value["readState"] = read_state.clone();
        if let Some(first) = read_state.get("firstUnread") {
            value["hasUnreadTurn"] = json!(!first.is_null());
        }
    }
    Ok(value)
}

pub(crate) fn subagent_parent_id(thread: &Value) -> Option<&str> {
    thread["parentThreadId"]
        .as_str()
        .or_else(|| thread["source"]["subAgent"]["thread_spawn"]["parent_thread_id"].as_str())
        .or_else(|| thread["source"]["subagent"]["thread_spawn"]["parent_thread_id"].as_str())
        .filter(|parent| !parent.is_empty() && thread["id"] != *parent)
}

pub(crate) fn normalize_subagent_thread(thread: &Value) -> anyhow::Result<Value> {
    let parent = subagent_parent_id(thread).context("子智能体缺少有效父会话关系")?;
    anyhow::ensure!(
        thread["sideConversation"] != true,
        "侧边会话不能作为子智能体读取"
    );
    let mut value = normalize_thread_metadata(thread)?;
    // 用户要求服务模式恢复子智能体只读查看；此专用转换不改变普通会话和所有写入口的校验。
    value["readOnly"] = json!(true);
    value["viewKind"] = json!("subagent");
    value["parentThreadId"] = json!(parent);
    value["agentName"] = thread["agentNickname"]
        .as_str()
        .or_else(|| thread["source"]["subAgent"]["thread_spawn"]["agent_nickname"].as_str())
        .or_else(|| thread["source"]["subagent"]["thread_spawn"]["agent_nickname"].as_str())
        .or_else(|| thread["agentRole"].as_str())
        .map(|name| json!(name))
        .unwrap_or_else(|| value["title"].clone());
    value["priority"]["eligible"] = json!(false);
    value["requests"] = json!([]);
    value["requestsKnown"] = json!(true);
    value["queuedMessages"] = json!([]);
    value["queuedEdits"] = json!([]);
    value["editableMessage"] = Value::Null;
    Ok(value)
}

// 小于此值视为 Unix 秒；与远程会话服务的时间戳归一化规则
// 及 app.js 的 sidebarTimestamp() 使用同一阈值，三处需同步核对。
const UNIX_SECONDS_LIMIT: u64 = 100_000_000_000;

// 用户要求各实例会话的排序和日期分组使用相同单位：app-server 的
// createdAt / updatedAt 是 Unix 秒，网页和 Claude 会话为毫秒，统一输出毫秒。
// 已是毫秒的值（如侧边会话的 now_ms()）保持不变，重复规范化不会再次放大。
fn thread_timestamp_ms(value: Option<&Value>) -> Value {
    let Some(value) = value else {
        return Value::Null;
    };
    if let Some(at) = value.as_u64() {
        return json!(if at < UNIX_SECONDS_LIMIT {
            at.saturating_mul(1000)
        } else {
            at
        });
    }
    match value.as_f64() {
        Some(at) if at.is_finite() && at > 0.0 => json!(if at < UNIX_SECONDS_LIMIT as f64 {
            (at * 1000.0).round() as u64
        } else {
            at.round() as u64
        }),
        _ => value.clone(),
    }
}

pub(crate) fn normalize_thread_metadata(thread: &Value) -> anyhow::Result<Value> {
    normalize_thread_metadata_with_preview(thread, false)
}

fn normalize_thread_metadata_with_preview(
    thread: &Value,
    short_preview: bool,
) -> anyhow::Result<Value> {
    let id = thread["id"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
        .context("Codex CLI service 返回了无效会话 ID")?;
    let thread_source = thread["threadSource"].as_str();
    let cwd = thread
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .context("Codex CLI service 返回了无效会话工作目录")?;
    let title = thread
        .get("name")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            thread
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        })
        .map(std::borrow::Cow::Borrowed)
        .or_else(|| {
            thread
                .get("preview")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(|preview| {
                    if short_preview {
                        std::borrow::Cow::Owned(provisional_title(preview))
                    } else {
                        std::borrow::Cow::Borrowed(preview)
                    }
                })
                .filter(|value| !value.is_empty())
        })
        .unwrap_or(std::borrow::Cow::Borrowed("新会话"));
    let status = thread.get("status").cloned().unwrap_or(Value::Null);
    let status_type = status.as_str().or_else(|| status["type"].as_str());
    let active = match status_type {
        Some("active" | "inProgress" | "running") => Some(true),
        Some("idle") => Some(false),
        _ => None,
    };
    let unread = thread.get("hasUnreadTurn").and_then(Value::as_bool);
    Ok(json!({
        "id": id,
        "title": title,
        "cwd": cwd,
        "createdAt": thread_timestamp_ms(thread.get("createdAt")),
        "updatedAt": thread_timestamp_ms(thread.get("updatedAt")),
        "recencyAt": thread_timestamp_ms(thread.get("recencyAt").or_else(|| thread.get("updatedAt"))),
        "model": thread.get("model").cloned().unwrap_or(Value::Null),
        "reasoningEffort": thread.get("reasoningEffort").cloned().unwrap_or(Value::Null),
        "status": status.clone(),
        "priority": {
            "status": status,
            "attentionState": match active { Some(true) => "active", Some(false) => "idle", None => "unknown" },
            "active": active,
            "eligible": true
        },
        "hasUnreadTurn": unread,
        "lastTurnOutcome": thread.get("lastTurnOutcome").cloned().unwrap_or(Value::Null),
        "readOnly": false,
        "viewKind": "main",
        "parentThreadId": Value::Null,
        "ephemeral": thread.get("ephemeral").cloned().unwrap_or(Value::Null),
        "threadSource": thread_source,
        "source": thread.get("source").cloned().unwrap_or(Value::Null),
        "requests": thread.get("requests").cloned().unwrap_or(Value::Null),
        "requestsKnown": thread.get("requests").is_some_and(Value::is_array),
        "queuedMessages": Value::Null,
        "queuedEdits": Value::Null,
        "transcriptEvents": []
    }))
}

fn provisional_title(preview: &str) -> String {
    use pulldown_cmark::{Event, Parser, TagEnd};

    // 用户要求对齐 Codex App 的临时标题：正文转单行纯文本，60 字符含省略号。
    // 只处理未命名的 Codex 主会话预览；正式标题、侧边会话和原消息内容不变。
    const MAX_PREVIEW_CHARS: usize = 60;
    let mut plain = String::new();
    for event in Parser::new(preview) {
        match event {
            Event::Text(text) | Event::Code(text) => plain.push_str(&text),
            Event::SoftBreak
            | Event::HardBreak
            | Event::End(
                TagEnd::Paragraph | TagEnd::Heading(_) | TagEnd::Item | TagEnd::CodeBlock,
            ) => plain.push(' '),
            _ => {}
        }
    }
    let one_line = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = one_line.char_indices();
    if let Some((end, _)) = chars.nth(MAX_PREVIEW_CHARS - 1)
        && chars.next().is_some()
    {
        return format!("{}…", one_line[..end].trim_end());
    }
    one_line
}

fn truncate_error(value: &str) -> String {
    const MAX_ERROR_CHARS: usize = 1_000;
    value.chars().take(MAX_ERROR_CHARS).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_thread_metadata_preserves_preview_object_status_and_outer_read_state() {
        let raw = json!({
            "thread":{"id":"main","name":null,"preview":"真实首条消息",
                "cwd":"C:/workspace","source":"vscode","threadSource":"user",
                "ephemeral":false,"parentThreadId":null,"status":{"type":"active"}},
            "readState":{"firstUnread":{"turnId":"unread-turn"},"revision":21}
        });
        let normalized = normalize_thread_response(&raw).unwrap();
        assert_eq!(normalized["title"], "真实首条消息");
        assert_eq!(normalized["priority"]["active"], true);
        assert_eq!(normalized["hasUnreadTurn"], true);
        assert_eq!(normalized["readState"], raw["readState"]);
        let mut long = raw.clone();
        let text = format!(
            "# **统计** [数字人功能](https://example.com/tasks/1)\n\n{}",
            "字".repeat(70)
        );
        long["thread"]["preview"] = json!(text);
        let short = normalize_thread_response(&long).unwrap();
        let short = short["title"].as_str().unwrap();
        assert!(short.starts_with("统计 数字人功能 "));
        assert!(short.ends_with('…'));
        assert_eq!(short.chars().count(), 60);
        assert!(!short.contains("https"));
        assert_eq!(
            normalize_thread_metadata(&long["thread"]).unwrap()["title"],
            long["thread"]["preview"]
        );
        long["thread"]["name"] = json!("已保存".repeat(30));
        assert_eq!(
            normalize_thread_response(&long).unwrap()["title"],
            long["thread"]["name"]
        );
        let mut unloaded = raw;
        unloaded["thread"]["status"]["type"] = json!("notLoaded");
        unloaded.as_object_mut().unwrap().remove("readState");
        let unknown = normalize_thread_response(&unloaded).unwrap();
        assert!(unknown["priority"]["active"].is_null());
        assert_eq!(unknown["priority"]["attentionState"], "unknown");
        assert!(unknown["hasUnreadTurn"].is_null());
    }

    #[test]
    fn service_history_items_page_restores_order_and_preserves_payloads_and_cursor() {
        let user = json!({
            "type":"userMessage","id":"user-1","clientId":"client-1",
            "content":[{"type":"text","text":"测试消息","text_elements":[]}]
        });
        let reasoning = json!({
            "type":"reasoning","id":"reasoning-1","summary":[],"content":[]
        });
        let assistant = json!({
            "type":"agentMessage","id":"assistant-1","text":"完整回复",
            "phase":"final_answer","memoryCitation":null,"delivery":null,"questions":null
        });
        let expected = vec![user.clone(), reasoning.clone(), assistant.clone()];
        let cursor = r#"{"requestedThreadId":"main","rolloutOrdinal":30,"scope":{"kind":"items","turnId":"turn-1"}}"#;
        for page in [
            json!({
                "data":[
                    {"item":assistant,"turnId":"turn-1"},
                    {"item":reasoning,"turnId":"turn-1"},
                    {"item":user,"turnId":"turn-1"}
                ],
                "nextCursor":cursor
            }),
            json!({"data":[assistant,reasoning,user],"nextCursor":cursor}),
        ] {
            let (items, next_cursor) = service_history_items_page(&page);
            assert_eq!(items, expected);
            assert_eq!(next_cursor.as_deref(), Some(cursor));
        }
    }

    #[test]
    fn normalize_model_keeps_ultra_and_drops_hidden_entries() {
        let model = normalize_model(&json!({
            "id": "gpt-6-astra",
            "model": "gpt-6-astra",
            "displayName": "GPT-6 Astra",
            "hidden": false,
            "supportedReasoningEfforts": [
                {"reasoningEffort": "medium"},
                {"reasoningEffort": "ultra"}
            ],
            "defaultReasoningEffort": "medium"
        }))
        .unwrap();
        assert_eq!(model["model"], "gpt-6-astra");
        assert_eq!(
            model["supportedReasoningEfforts"][1]["reasoningEffort"],
            "ultra"
        );
        assert!(normalize_model(&json!({"model":"hidden","hidden":true})).is_none());
    }

    #[test]
    fn service_model_catalog_adds_ultra_only_for_gpt_without_changing_defaults() {
        for model in ["gpt-5.5", "gpt-6.1-sol", "openai/gpt-6.1-terra"] {
            let original = json!({
                "model": model,
                "defaultReasoningEffort": "xhigh",
                "supportedReasoningEfforts": [{"reasoningEffort": "xhigh"}]
            });
            let normalized = normalize_model(&original).unwrap();
            assert_eq!(normalized["defaultReasoningEffort"], "xhigh");
            assert_eq!(
                normalized["supportedReasoningEfforts"][0]["reasoningEffort"],
                "xhigh"
            );
            assert_eq!(
                normalized["supportedReasoningEfforts"][1]["reasoningEffort"],
                "ultra"
            );
            assert_eq!(normalize_model(&normalized).unwrap(), normalized);
            assert_eq!(
                original["supportedReasoningEfforts"]
                    .as_array()
                    .unwrap()
                    .len(),
                1
            );
        }
        for model in ["claude-opus-5", "kimi-k3", "o3", "gptish-model"] {
            let normalized = normalize_model(&json!({
                "model": model,
                "supportedReasoningEfforts": [{"reasoningEffort": "high"}]
            }))
            .unwrap();
            assert_eq!(
                normalized["supportedReasoningEfforts"],
                json!([{"reasoningEffort": "high"}])
            );
        }
    }

    #[test]
    fn normalize_model_uses_id_when_model_name_is_missing() {
        let model = normalize_model(&json!({
            "id": "gpt-fallback",
            "supportedReasoningEfforts": []
        }))
        .unwrap();
        assert_eq!(model["model"], "gpt-fallback");
        assert_eq!(model["displayName"], "gpt-fallback");
    }

    #[test]
    fn normalize_thread_keeps_main_session_metadata_and_rejects_ephemeral_sessions() {
        let thread = normalize_thread(&json!({
            "id": "thread-1",
            "name": "主会话",
            "cwd": "C:/workspace",
            "createdAt": 1,
            "updatedAt": 2,
            "status": "idle",
            "ephemeral": false
        }))
        .unwrap();
        assert_eq!(thread["id"], "thread-1");
        assert_eq!(thread["title"], "主会话");
        assert_eq!(thread["viewKind"], "main");
        assert_eq!(thread["createdAt"], 1000);
        assert_eq!(thread["updatedAt"], 2000);
        assert_eq!(thread["recencyAt"], 2000);
        // app-server 返回 Unix 秒；侧栏日期分组与排序按毫秒比较，已是毫秒的值不能再放大。
        let seconds = normalize_thread(&json!({
            "id": "thread-seconds", "cwd": "C:/workspace",
            "createdAt": 1792319939, "updatedAt": 1792320819
        }))
        .unwrap();
        assert_eq!(seconds["createdAt"], 1_792_319_939_000_u64);
        assert_eq!(seconds["updatedAt"], 1_792_320_819_000_u64);
        assert_eq!(seconds["recencyAt"], 1_792_320_819_000_u64);
        let millis = normalize_thread_metadata(&seconds).unwrap();
        assert_eq!(millis["createdAt"], 1_792_319_939_000_u64);
        assert_eq!(millis["updatedAt"], 1_792_320_819_000_u64);
        assert!(
            normalize_thread(&json!({
                "id": "side-1",
                "cwd": "C:/workspace",
                "ephemeral": true
            }))
            .is_err()
        );
        let attached = json!({"id":"persistent-side","cwd":"C:/workspace","ephemeral":false,
            "attachedToThreadId":"main","parentThreadId":null});
        assert!(normalize_thread(&attached).is_err(), "持久侧边不得进入普通主会话目录");
        let normalized = normalize_session_response(&json!({"thread":attached,
            "readState":{"firstUnread":{"turnId":"side-turn"},"revision":"r1"}})).unwrap();
        assert_eq!(normalized["viewKind"], "side");
        assert_eq!(normalized["ephemeral"], false);
        assert_eq!(normalized["parentThreadId"], "main");
        assert_eq!(normalized["hasUnreadTurn"], true);
        for invalid in [json!(""), json!("persistent-side"), json!(42)] {
            let mut malformed = attached.clone();
            malformed["attachedToThreadId"] = invalid;
            assert!(normalize_session_response(&json!({"thread":malformed})).is_err());
        }
    }

    #[test]
    fn service_history_rejects_a_repeated_item_cursor() {
        let error = normalize_history_items_page(
            &json!({"data": [], "nextCursor": "same-cursor"}),
            Some("same-cursor"),
        )
        .unwrap_err();
        assert!(error.to_string().contains("历史分页游标未前进"));
    }

    #[test]
    fn service_candidates_prefer_newest_cli_runtime() {
        let mut candidates = vec![
            Candidate {
                path: PathBuf::from("codex-old.exe"),
                shell: false,
                version: crate::cli_wrapper::parse_codex_cli_version("codex-cli 0.130.0-alpha.5"),
                ordinal: 0,
            },
            Candidate {
                path: PathBuf::from("codex-current.exe"),
                shell: false,
                version: crate::cli_wrapper::parse_codex_cli_version("codex-cli 0.166.0-alpha.5.1"),
                ordinal: 1,
            },
        ];
        candidates.sort_by(compare_candidates);
        assert_eq!(candidates[0].path, PathBuf::from("codex-current.exe"));
    }

    #[test]
    fn service_transport_only_allows_private_server_handoff() {
        assert!(ServiceTransport::PrivateServer.supports_handoff());
        assert!(!ServiceTransport::Stdio.supports_handoff());
        assert_eq!(
            ServiceTransport::PrivateServer.execution_label(),
            "app-server-private-proxy"
        );
        assert_eq!(
            ServiceTransport::Stdio.execution_label(),
            "app-server-stdio"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn script_wrapper_candidates_use_stdio_transport() {
        // 脚本包装器记录不到真正的 app-server 进程，不能托管为私有服务，必须直接走 stdio。
        let directory = tempfile::tempdir().unwrap();
        let codex_home = directory.path().join("codex-home");
        let candidate_path = directory.path().join("codex-stub.cmd");
        std::fs::write(
            &candidate_path,
            "@echo off\r\nif \"%1\"==\"app-server\" exit /b 0\r\nexit /b 17\r\n",
        )
        .unwrap();
        let candidate = Candidate {
            path: candidate_path,
            shell: true,
            version: crate::cli_wrapper::parse_codex_cli_version("codex-cli 0.166.0"),
            ordinal: 0,
        };

        let mut service = spawn_candidate(&candidate, &codex_home, true).await.unwrap();
        assert_eq!(service.transport, ServiceTransport::Stdio);
        assert!(service.server.is_none());
        let _ = service.child.start_kill();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_batch_candidate_preserves_arguments_output_and_exit_status() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("Codex CLI & wrapper.cmd");
        std::fs::write(
            &path,
            "@echo off\r\necho arguments=%*\r\necho service-stderr 1>&2\r\nexit /b 19\r\n",
        )
        .unwrap();
        let output = candidate_command(&Candidate {
            path,
            shell: true,
            version: None,
            ordinal: 0,
        })
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output()
        .await
        .unwrap();
        assert_eq!(output.status.code(), Some(19));
        assert!(
            String::from_utf8_lossy(&output.stdout)
                .contains("arguments=app-server --analytics-default-enabled")
        );
        assert!(String::from_utf8_lossy(&output.stderr).contains("service-stderr"));
    }
}
