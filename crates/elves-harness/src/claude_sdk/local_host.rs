//! 本机 Windows Claude Agent SDK（stream-json）常驻宿主。
//!
//! 职责与 `host.py` 完全对等，但零 Python / WSL 依赖：
//! - 生产环境通过 `elves.exe --claude-host --session <uuid>` + `CREATE_BREAKAWAY_FROM_JOB` 独立运行，
//!   使托盘退出或重启 Harness 时正在执行的本机 Claude 会话继续执行、重连自动补发状态与待审批请求；
//!   安装程序覆盖升级 `elves.exe` 时由 `--stop-remaining-elves` 一并关闭（与 `--proxy-service` 同边界）。
//! - 通过本机用户隔离的 Windows Named Pipe（`first_pipe_instance` + `reject_remote_clients`）承载单客户端连接。
//! - 测试或独立 Harness 未注册 `service_executable` 时，退回同进程后台任务监听 Named Pipe，协议行为保持一致。

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs::{File, OpenOptions};
use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::sync::{Mutex as AsyncMutex, Notify, mpsc};

use super::Io;

/// `elves.exe` 本机 Claude 常驻宿主子命令参数。
/// 用户要求：托盘退出或重启 Harness 时保活执行中的本机 Claude 会话；安装程序覆盖升级时与代理服务一并关闭。
pub const CLAUDE_HOST_ARG: &str = "--claude-host";

const MAX_LINE: usize = 64 * 1024 * 1024;
const MAX_TASK_STARTED_ENTRIES: usize = 512;
const MAX_GENERATION_TIMING_ENTRIES: usize = 2048;
const MAX_STDERR_LINES: usize = 40;
const MAX_STDERR_LINE_CHARS: usize = 2000;
const MAX_STDERR_TAIL_BYTES: usize = 4000;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const POLL_INITIAL: Duration = Duration::from_millis(20);
const POLL_MAX: Duration = Duration::from_millis(100);
const PIPE_BUSY_RETRY: Duration = Duration::from_millis(10);

#[derive(Clone, Copy, Debug)]
pub(crate) struct HostTimingConfig {
    /// 无人连接且无任何工作时，宿主等待多久再收尾；覆盖 Harness 重启后立即重连的间隙。
    pub idle_grace: Duration,
    /// 近期仍有 CLI 输出即视为有工作，兼容未发会话状态帧的旧版本 CLI。
    pub activity_window: Duration,
    /// 仅剩未回答审批/问答且无人连接时最长保留时间。
    pub blocked_limit: Duration,
    /// 关闭 stdin 后等待 CLI 自行退出的上限（与 `host.py` 保持一致）。
    pub stop_timeout: Duration,
    /// 发出强制终止后再等待退出的宽限时间（`stop_timeout + kill_grace < peer.rs GRACEFUL_EXIT(40s)`）。
    pub kill_grace: Duration,
    /// 宿主向 Harness 写数据的单向超时（读方向不设超时，避免长时间审批被误判断线）。
    pub client_send_timeout: Duration,
}

impl Default for HostTimingConfig {
    fn default() -> Self {
        Self {
            idle_grace: Duration::from_secs(3),
            activity_window: Duration::from_secs(5),
            blocked_limit: Duration::from_secs(12 * 3600),
            stop_timeout: Duration::from_secs(30),
            kill_grace: Duration::from_secs(5),
            client_send_timeout: Duration::from_secs(60),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct LocalHostSpec {
    pub argv: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub attach_only: bool,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub default_env: BTreeMap<String, String>,
    /// 仅用于测试隔离 Named Pipe 名称；生产留空由会话 UUID 与当前用户目录派生。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pipe_name: Option<String>,
    /// 仅用于测试隔离锁目录；生产留空使用 Elves 本地状态目录。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock_dir: Option<PathBuf>,
    /// 临时修复方案（2026-12-21）：透传上次 result 持久化的 duration_api_ms 作为 --resume 首轮差分基线。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_api_duration_ms: Option<u64>,
}

/// 校验会话标识格式（与 `host.py` `SESSION_PATTERN` 一致：标准小写 UUID）。
pub(crate) fn is_valid_session_id(session: &str) -> bool {
    let bytes = session.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !matches!(b, b'0'..=b'9' | b'a'..=b'f') {
            return false;
        }
    }
    true
}

fn session_short_hex(session: &str) -> String {
    session.replace('-', "").chars().take(16).collect()
}

/// 为当前 Windows 用户和指定会话派生唯一的本机 Named Pipe 名称。
/// Debug 独立并存版或显式 `ELVES_STATE_DIR` 隔离环境下将状态目录纳入作用域哈希，
/// 避免 Debug 版误连或抢占正式版运行中的本机 Windows Claude 常驻宿主；正式默认目录保持既有命名兼容。
pub(crate) fn pipe_name_for_session(session: &str) -> String {
    let mut scope = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .or_else(|| std::env::var_os("USERNAME"))
        .map(|value| value.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_else(|| "default".to_owned());
    if crate::paths::is_debug_edition() || crate::paths::state_dir_redirected() {
        let state_scope = crate::paths::default_app_state_dir()
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase();
        scope.push_str("|state=");
        scope.push_str(&state_scope);
    }
    let mut hasher = Sha256::new();
    hasher.update(scope.as_bytes());
    let digest = hasher.finalize();
    let user_hash = format!(
        "{:02x}{:02x}{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3]
    );
    format!(
        r"\\.\pipe\elves-claude-sdk-{}-{}",
        user_hash,
        session_short_hex(session)
    )
}

fn lock_file_path(session: &str, override_dir: Option<&Path>) -> anyhow::Result<PathBuf> {
    let dir = match override_dir {
        Some(path) => path.to_path_buf(),
        None => crate::paths::default_app_state_dir().join("claude-sdk-locks"),
    };
    std::fs::create_dir_all(&dir)
        .with_context(|| format!("无法创建 Claude 宿主锁目录：{}", dir.display()))?;
    Ok(dir.join(format!("{}.lock", session_short_hex(session))))
}

/// 入口：`elves.exe --claude-host --session <uuid>`。
/// 从 stdin 读取一行 JSON `LocalHostSpec` 后，以独立常驻进程运行对应会话的本机 Claude 宿主。
pub fn run_claude_host_process(session: &str) -> anyhow::Result<()> {
    if !is_valid_session_id(session) {
        bail!("会话标识无效");
    }
    let stdin = std::io::stdin();
    let mut reader = std::io::BufReader::new(stdin.lock());
    let mut line = String::new();
    let read = reader
        .read_line(&mut line)
        .context("读取本机 Claude 宿主启动参数失败")?;
    if read == 0 || line.len() > MAX_LINE {
        bail!("本机 Claude 宿主启动参数为空或超出长度限制");
    }
    let spec: LocalHostSpec =
        serde_json::from_str(line.trim()).context("解析本机 Claude 宿主启动参数失败")?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .context("初始化本机 Claude 宿主异步运行时失败")?;
    runtime.block_on(run_host_server(session.to_owned(), spec))
}

/// 连接到已运行的本机 Claude 宿主；若不存在则按 `attach_only` 决定返回 `host_exit(none)` 或拉起新宿主。
pub(crate) async fn connect_or_spawn_host(
    session: &str,
    spec: LocalHostSpec,
) -> anyhow::Result<Io> {
    if !is_valid_session_id(session) {
        bail!("会话标识无效");
    }
    #[cfg(windows)]
    {
        connect_or_spawn_named_pipe(session, spec).await
    }
    #[cfg(not(windows))]
    {
        connect_in_process_duplex(session, spec, HostTimingConfig::default()).await
    }
}

#[cfg(windows)]
async fn connect_or_spawn_named_pipe(session: &str, spec: LocalHostSpec) -> anyhow::Result<Io> {
    use tokio::net::windows::named_pipe::ClientOptions;

    const ERROR_FILE_NOT_FOUND: i32 = 2;
    const ERROR_PIPE_BUSY: i32 = 231;

    let pipe_name = spec
        .pipe_name
        .clone()
        .unwrap_or_else(|| pipe_name_for_session(session));
    let deadline = Instant::now() + CONNECT_TIMEOUT;
    // 用户要求优化冷启动耗时：建连轮询从 20ms 起步渐进退避至 100ms，与 host.py 保持一致。
    let mut poll_wait = POLL_INITIAL;
    let mut started = false;

    loop {
        match ClientOptions::new().open(&pipe_name) {
            Ok(client) => {
                let (reader, writer) = tokio::io::split(client);
                return Ok(Io {
                    writer: Box::new(writer),
                    reader: Box::new(reader),
                    stderr: None,
                    guard: Box::new(()),
                });
            }
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                if Instant::now() > deadline {
                    bail!("本机 Claude 宿主管道持续繁忙，无法建连");
                }
                tokio::time::sleep(PIPE_BUSY_RETRY).await;
            }
            Err(error) if error.raw_os_error() == Some(ERROR_FILE_NOT_FOUND) => {
                if spec.attach_only {
                    return Ok(duplex_host_exit_none());
                }
                if Instant::now() > deadline {
                    bail!("本机 Claude 宿主未能启动");
                }
                if !started {
                    spawn_host_backend(session, &spec).await?;
                    started = true;
                }
                tokio::time::sleep(poll_wait).await;
                poll_wait = Duration::from_secs_f64(
                    (poll_wait.as_secs_f64() * 1.5).min(POLL_MAX.as_secs_f64()),
                );
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("连接本机 Claude 宿主失败（{pipe_name}）"));
            }
        }
    }
}

#[cfg(windows)]
async fn spawn_host_backend(session: &str, spec: &LocalHostSpec) -> anyhow::Result<()> {
    // 生产环境下由 `elves.exe --claude-host` 承载独立常驻进程并配置 `CREATE_BREAKAWAY_FROM_JOB`，
    // 使 Harness 退出或重启时执行中的本机 Claude 会话继续执行。
    // 测试或未注册 service_executable 时退回同进程后台任务监听 Named Pipe。
    if spec.pipe_name.is_none()
        && let Some(exe) = crate::service::service_executable()
    {
        return spawn_detached_host_process(&exe, session, spec).await;
    }
    let session_owned = session.to_owned();
    let spec_owned = spec.clone();
    tokio::spawn(async move {
        let _ = run_host_server(session_owned, spec_owned).await;
    });
    Ok(())
}

#[cfg(windows)]
async fn spawn_detached_host_process(
    exe: &Path,
    session: &str,
    spec: &LocalHostSpec,
) -> anyhow::Result<()> {
    const ERROR_ACCESS_DENIED: i32 = 5;

    let build_cmd = |breakaway: bool| {
        let mut command = crate::process::hidden_tokio_command(exe);
        crate::claude::strip_claude_parent_session_env(&mut command);
        crate::process::set_hidden_tokio_breakaway(&mut command, breakaway);
        command
            .args([CLAUDE_HOST_ARG, "--session", session])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        command
    };

    let mut child = match build_cmd(true).spawn() {
        Ok(child) => child,
        Err(error) if error.raw_os_error() == Some(ERROR_ACCESS_DENIED) => build_cmd(false)
            .spawn()
            .context("无法启动本机 Claude 宿主进程（脱离作业回退后仍失败）")?,
        Err(error) => {
            return Err(error).context("无法启动本机 Claude 宿主进程");
        }
    };

    let mut stdin = child
        .stdin
        .take()
        .context("本机 Claude 宿主进程 stdin 不可用")?;
    let mut payload = serde_json::to_vec(spec).context("序列化本机 Claude 宿主参数失败")?;
    payload.push(b'\n');
    stdin
        .write_all(&payload)
        .await
        .context("写入本机 Claude 宿主参数失败")?;
    stdin
        .flush()
        .await
        .context("刷新本机 Claude 宿主参数失败")?;
    drop(stdin);
    // 故意不设置 kill_on_drop：宿主作为独立后台进程继续运行直到空闲或显式停止。
    drop(child);
    Ok(())
}

fn duplex_host_exit_none() -> Io {
    let (client_end, mut server_end) = tokio::io::duplex(4096);
    tokio::spawn(async move {
        let frame = json!({
            "type": "host_exit",
            "code": Value::Null,
            "error": "none",
            "stderr": ""
        });
        let _ = server_end.write_all(format!("{frame}\n").as_bytes()).await;
        let _ = server_end.shutdown().await;
    });
    let (reader, writer) = tokio::io::split(client_end);
    Io {
        writer: Box::new(writer),
        reader: Box::new(reader),
        stderr: None,
        guard: Box::new(()),
    }
}

#[cfg(not(windows))]
async fn connect_in_process_duplex(
    session: &str,
    spec: LocalHostSpec,
    config: HostTimingConfig,
) -> anyhow::Result<Io> {
    if spec.attach_only {
        return Ok(duplex_host_exit_none());
    }
    let (client_end, server_end) = tokio::io::duplex(1 << 20);
    let host = Arc::new(LocalHost::new(session.to_owned(), spec, config));
    let _ = host.start_cli().await;
    let host_attach = host.clone();
    tokio::spawn(async move {
        let (r, w) = tokio::io::split(server_end);
        host_attach.attach(r, w).await;
    });
    tokio::spawn(async move {
        host.supervise().await;
        host.cleanup().await;
    });
    let (reader, writer) = tokio::io::split(client_end);
    Ok(Io {
        writer: Box::new(writer),
        reader: Box::new(reader),
        stderr: None,
        guard: Box::new(()),
    })
}

/// 运行单个本机 Claude 会话的常驻宿主服务（供 `--claude-host` 进程与测试调用）。
pub(crate) async fn run_host_server(session: String, spec: LocalHostSpec) -> anyhow::Result<()> {
    run_host_server_with_config(session, spec, HostTimingConfig::default()).await
}

pub(crate) async fn run_host_server_with_config(
    session: String,
    spec: LocalHostSpec,
    config: HostTimingConfig,
) -> anyhow::Result<()> {
    if !is_valid_session_id(&session) {
        bail!("会话标识无效");
    }
    let lock_path = lock_file_path(&session, spec.lock_dir.as_deref())?;
    let lock_file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(&lock_path)
        .with_context(|| format!("无法打开本机 Claude 宿主锁文件：{}", lock_path.display()))?;
    if lock_file.try_lock_exclusive().is_err() {
        // 已有同会话宿主持有锁，静默退出（与 host.py 一致）。
        return Ok(());
    }

    #[cfg(windows)]
    {
        run_named_pipe_server(session, spec, config, lock_file).await
    }
    #[cfg(not(windows))]
    {
        let _ = (spec, config, lock_file);
        bail!("当前平台不支持本机 Windows Named Pipe 宿主");
    }
}

#[cfg(windows)]
async fn run_named_pipe_server(
    session: String,
    spec: LocalHostSpec,
    config: HostTimingConfig,
    _lock_file: File,
) -> anyhow::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let pipe_name = spec
        .pipe_name
        .clone()
        .unwrap_or_else(|| pipe_name_for_session(&session));
    let host = Arc::new(LocalHost::new(session, spec, config));

    // 先在会话文件排他锁保护下启动原生 CLI 并落定 cli_pid / failure，再对外创建 Named Pipe；
    // 避免客户端在 start_cli 完成前抢先连入命中 cli_pid.is_none() 收到空 host_exit。
    if let Err(error) = host.start_cli().await {
        let mut core = host.lock_core();
        core.failure = Some(format!("{error:#}"));
    }
    {
        let mut core = host.lock_core();
        core.detached_at = Instant::now();
    }

    let first_server = match ServerOptions::new()
        .first_pipe_instance(true)
        .reject_remote_clients(true)
        .create(&pipe_name)
    {
        Ok(server) => server,
        Err(error) => {
            // 若管道首实例创建失败，立即回收已拉起的 CLI，防止孤儿进程泄漏。
            host.cleanup().await;
            return Err(error)
                .with_context(|| format!("创建本机 Claude 宿主管道失败：{pipe_name}"));
        }
    };

    let accept_done = host.done.clone();
    let accept_host = host.clone();
    let accept_pipe = pipe_name.clone();
    let accept_task = tokio::spawn(async move {
        let mut server = first_server;
        loop {
            let connected = tokio::select! {
                biased;
                _ = accept_done.notified() => break,
                res = server.connect() => res,
            };
            if connected.is_err() {
                break;
            }
            let accepted = server;
            let host_clone = accept_host.clone();
            tokio::spawn(async move {
                let (reader, writer) = tokio::io::split(accepted);
                host_clone.attach(reader, writer).await;
            });
            match ServerOptions::new()
                .reject_remote_clients(true)
                .create(&accept_pipe)
            {
                Ok(next) => server = next,
                Err(_) => break,
            }
        }
    });

    host.supervise().await;
    host.done.notify_waiters();
    accept_task.abort();
    host.cleanup().await;
    Ok(())
}

// ------------------------------------------------------------------ 宿主状态与核心逻辑

struct ClientSlot {
    id: u64,
    tx: mpsc::UnboundedSender<Vec<u8>>,
    cancel: Arc<Notify>,
}

struct GenerationCurrent {
    message_id: String,
    first: Option<Instant>,
    last: Option<Instant>,
}

struct HostCore {
    client: Option<ClientSlot>,
    next_client_id: u64,
    cli_pid: Option<u32>,
    cli_created_time: Option<u64>,
    exit_code: Option<i32>,
    failure: Option<String>,
    failure_reported: bool,
    stopping: bool,
    stop_at: Option<Instant>,
    last: HashMap<&'static str, Value>,
    started: BTreeMap<String, Value>,
    task_started_at: HashMap<String, u64>,
    task_started_order: VecDeque<String>,
    api_baseline: Option<(i64, i64)>,
    resumed_baseline: bool,
    generation_current: Option<GenerationCurrent>,
    generation_open_messages: usize,
    generation_timings: HashMap<String, u64>,
    generation_timings_order: VecDeque<String>,
    requests: BTreeMap<String, Value>,
    state: String,
    compacting: bool,
    flight: HashSet<String>,
    activity: Option<Instant>,
    detached_at: Instant,
    stderr_tail: VecDeque<String>,
}

impl HostCore {
    fn new(argv: &[String], initial_api_duration_ms: Option<u64>) -> Self {
        // duration_api_ms 在 Claude Code 2.1.337/2.1.341 实测为跨进程会话累计值（--resume 首轮会继承历史累计）。
        // 临时修复方案（2026-12-21）：若传入上次 result 持久化的 initial_api_duration_ms，则作为首轮差分起点，
        // 并保留 0 <= delta <= wall 与无排队/无子代理校验；失败时仅记录拒绝原因并重置基线。
        // 若后续 CLI 更改累计口径或出现异常速度，可结合 claude.sdk.api_baseline_rejected / from_resumed_baseline 日志移除本透传。
        let has_session_id = argv.iter().any(|item| item == "--session-id");
        let has_resume = argv.iter().any(|item| item == "--resume");
        let (api_baseline, resumed_baseline) = if has_session_id && !has_resume {
            (Some((-1, 0)), false)
        } else if let Some(initial) =
            initial_api_duration_ms.filter(|&v| v <= 9_007_199_254_740_991)
        {
            (Some((-1, initial as i64)), true)
        } else {
            (None, false)
        };
        Self {
            client: None,
            next_client_id: 1,
            cli_pid: None,
            cli_created_time: None,
            exit_code: None,
            failure: None,
            failure_reported: false,
            stopping: false,
            stop_at: None,
            last: HashMap::new(),
            started: BTreeMap::new(),
            task_started_at: HashMap::new(),
            task_started_order: VecDeque::new(),
            api_baseline,
            resumed_baseline,
            generation_current: None,
            generation_open_messages: 0,
            generation_timings: HashMap::new(),
            generation_timings_order: VecDeque::new(),
            requests: BTreeMap::new(),
            state: "idle".to_owned(),
            compacting: false,
            flight: HashSet::new(),
            activity: None,
            detached_at: Instant::now(),
            stderr_tail: VecDeque::new(),
        }
    }

    fn stderr_summary(&self) -> String {
        let joined = self
            .stderr_tail
            .iter()
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        if joined.len() <= MAX_STDERR_TAIL_BYTES {
            return joined;
        }
        let mut start = joined.len() - MAX_STDERR_TAIL_BYTES;
        while start < joined.len() && !joined.is_char_boundary(start) {
            start += 1;
        }
        joined[start..].to_owned()
    }

    fn push_stderr(&mut self, line: String) {
        self.stderr_tail.push_back(line);
        while self.stderr_tail.len() > MAX_STDERR_LINES {
            self.stderr_tail.pop_front();
        }
    }

    fn has_work(&self, activity_window: Duration) -> bool {
        let has_non_ambient_task = self
            .last
            .get("tasks")
            .and_then(|frame| frame.get("tasks"))
            .and_then(Value::as_array)
            .is_some_and(|tasks| {
                tasks
                    .iter()
                    .any(|task| task.is_object() && task.get("ambient") != Some(&Value::Bool(true)))
            });
        !self.requests.is_empty()
            || !self.flight.is_empty()
            || self.compacting
            || self.state != "idle"
            || has_non_ambient_task
            || !self.started.is_empty()
            || self
                .activity
                .is_some_and(|last| last.elapsed() < activity_window)
    }

    fn send_to_client(&mut self, bytes: Vec<u8>) {
        if let Some(slot) = self.client.as_ref()
            && slot.tx.send(bytes).is_err()
        {
            let id = slot.id;
            self.drop_client(id);
        }
    }

    fn send_value_to_client(&mut self, value: &Value) {
        if self.client.is_none() {
            return;
        }
        if let Ok(mut bytes) = serde_json::to_vec(value) {
            bytes.push(b'\n');
            self.send_to_client(bytes);
        }
    }

    fn drop_client(&mut self, id: u64) {
        if self.client.as_ref().is_some_and(|slot| slot.id == id) {
            if let Some(slot) = self.client.take() {
                slot.cancel.notify_waiters();
            }
            self.detached_at = Instant::now();
        }
    }

    /// 观测一条 CLI 输出帧；返回需要额外发送的宿主合成帧（如 `host_api_timing` / `host_generation_timings`）
    /// 以及本帧是否已被原地增强（`task_started` / `background_tasks_changed`）而需要重序列化转发。
    fn observe(&mut self, session: &str, frame: &mut Value) -> (Vec<Value>, bool) {
        let mut synthetic = Vec::new();
        let mut rewritten = false;

        if let Some(gen_receipt) = self.observe_generation(session, frame) {
            self.last.insert("generation_timings", gen_receipt.clone());
            synthetic.push(gen_receipt);
        }

        let kind = frame.get("type").and_then(Value::as_str).map(str::to_owned);
        let sub = frame
            .get("subtype")
            .and_then(Value::as_str)
            .map(str::to_owned);

        match kind.as_deref() {
            Some("result") => {
                let (baseline, timing, rejected) = self.api_timing(session, frame);
                if let Some(baseline) = baseline {
                    self.last.insert("api_baseline", baseline.clone());
                    synthetic.push(baseline);
                }
                if let Some(receipt) = timing {
                    self.last.insert("api_timing", receipt.clone());
                    synthetic.push(receipt);
                }
                if let Some(rejected) = rejected {
                    synthetic.push(rejected);
                }
            }
            Some("system") => match sub.as_deref() {
                Some("init") => {
                    self.last.insert("init", frame.clone());
                }
                Some("session_state_changed") => {
                    let state = frame
                        .get("state")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("idle")
                        .to_owned();
                    self.state = state;
                    if self.state == "idle" {
                        self.flight.clear();
                    }
                    self.last.insert("state", frame.clone());
                }
                Some("status") => {
                    self.compacting =
                        frame.get("status").and_then(Value::as_str) == Some("compacting");
                    self.last.insert("status", frame.clone());
                }
                Some("background_tasks_changed") => {
                    if let Some(tasks) = frame.get_mut("tasks").and_then(Value::as_array_mut) {
                        let mut live = HashSet::new();
                        for task in tasks.iter_mut() {
                            if let Some(obj) = task.as_object_mut() {
                                if let Some(task_id) = obj
                                    .get("task_id")
                                    .and_then(Value::as_str)
                                    .map(str::to_owned)
                                {
                                    if let Some(&started_at) = self.task_started_at.get(&task_id) {
                                        elves_protocol_types::FrameMapMut::new(obj)
                                            .set_elves_task_started_at_ms(started_at);
                                    }
                                    if obj.get("ambient") != Some(&Value::Bool(true)) {
                                        live.insert(task_id);
                                    }
                                }
                            }
                        }
                        self.last.insert("tasks", frame.clone());
                        self.started.retain(|key, _| live.contains(key));
                        rewritten = true;
                    }
                }
                Some("task_started") => {
                    if let Some(task_id) = frame
                        .get("task_id")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                    {
                        let started_at = if let Some(&existing) = self.task_started_at.get(&task_id)
                        {
                            existing
                        } else {
                            let now = elves_core::now_ms();
                            self.task_started_at.insert(task_id.clone(), now);
                            self.task_started_order.push_back(task_id.clone());
                            now
                        };
                        elves_protocol_types::FrameMut::new(frame)
                            .set_elves_task_started_at_ms(started_at);
                        self.started.insert(task_id, frame.clone());
                        while self.task_started_at.len() > MAX_TASK_STARTED_ENTRIES {
                            let oldest_pos = self
                                .task_started_order
                                .iter()
                                .position(|key| !self.started.contains_key(key));
                            let Some(pos) = oldest_pos else {
                                break;
                            };
                            if let Some(evicted) = self.task_started_order.remove(pos) {
                                self.task_started_at.remove(&evicted);
                            }
                        }
                        rewritten = true;
                    }
                }
                Some("task_notification") => {
                    let terminal = matches!(
                        frame.get("status").and_then(Value::as_str),
                        Some(
                            "completed"
                                | "failed"
                                | "stopped"
                                | "killed"
                                | "cancelled"
                                | "canceled"
                        )
                    );
                    if terminal && let Some(task_id) = frame.get("task_id").and_then(Value::as_str)
                    {
                        self.started.remove(task_id);
                        self.task_started_at.remove(task_id);
                        self.task_started_order.retain(|key| key != task_id);
                        if let Some(last_tasks) = self.last.get_mut("tasks")
                            && let Some(list) =
                                last_tasks.get_mut("tasks").and_then(Value::as_array_mut)
                        {
                            list.retain(|task| {
                                task.get("task_id").and_then(Value::as_str) != Some(task_id)
                            });
                        }
                    }
                }
                _ => {}
            },
            Some("command_lifecycle") => {
                if let Some(uuid) = frame.get("command_uuid").and_then(Value::as_str) {
                    if matches!(
                        frame.get("state").and_then(Value::as_str),
                        Some("queued" | "started")
                    ) {
                        self.flight.insert(uuid.to_owned());
                    } else {
                        self.flight.remove(uuid);
                    }
                }
            }
            Some("control_request") => {
                if let Some(request_id) = frame.get("request_id").and_then(Value::as_str)
                    && frame
                        .get("request")
                        .and_then(|req| req.get("subtype"))
                        .and_then(Value::as_str)
                        == Some("can_use_tool")
                {
                    self.requests.insert(request_id.to_owned(), frame.clone());
                }
            }
            Some("control_cancel_request") => {
                if let Some(request_id) = frame.get("request_id").and_then(Value::as_str) {
                    self.requests.remove(request_id);
                }
            }
            _ => {}
        }

        (synthetic, rewritten)
    }

    fn observe_generation(&mut self, session: &str, frame: &Value) -> Option<Value> {
        if frame
            .get("parent_tool_use_id")
            .is_some_and(|v| !v.is_null())
        {
            return None;
        }
        if let Some(frame_session) = frame.get("session_id")
            && !frame_session.is_null()
            && frame_session.as_str() != Some(session)
        {
            return None;
        }
        if frame.get("type").and_then(Value::as_str) == Some("result") {
            self.generation_current = None;
            self.generation_open_messages = 0;
            return None;
        }
        if frame.get("type").and_then(Value::as_str) != Some("stream_event") {
            return None;
        }
        let event = frame.get("event").and_then(Value::as_object)?;
        let kind = event.get("type").and_then(Value::as_str)?;
        if kind == "message_start" {
            self.generation_open_messages += 1;
            let identity = event
                .get("message")
                .and_then(|m| m.get("id"))
                .and_then(Value::as_str);
            self.generation_current = if self.generation_open_messages == 1 {
                identity.and_then(|id| {
                    let char_len = id.chars().count();
                    if char_len > 0 && char_len <= 256 && !self.generation_timings.contains_key(id)
                    {
                        Some(GenerationCurrent {
                            message_id: id.to_owned(),
                            first: None,
                            last: None,
                        })
                    } else {
                        None
                    }
                })
            } else {
                None
            };
            return None;
        }

        if kind == "content_block_delta" {
            let current = self.generation_current.as_mut()?;
            let delta = event.get("delta").and_then(Value::as_object)?;
            let has_output = ["text", "thinking", "partial_json"].iter().any(|key| {
                delta
                    .get(*key)
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            });
            if has_output {
                let now = Instant::now();
                if current.first.is_none() {
                    current.first = Some(now);
                }
                current.last = Some(now);
            }
            return None;
        }

        if kind == "message_stop" {
            self.generation_open_messages = self.generation_open_messages.saturating_sub(1);
            let current = self.generation_current.take()?;
            let (Some(first), Some(last)) = (current.first, current.last) else {
                return None;
            };
            if last < first {
                return None;
            }
            let duration_ms = last.duration_since(first).as_millis() as u64;
            let message_id = current.message_id;
            if self
                .generation_timings
                .insert(message_id.clone(), duration_ms)
                .is_none()
            {
                self.generation_timings_order.push_back(message_id);
            }
            while self.generation_timings.len() > MAX_GENERATION_TIMING_ENTRIES {
                if let Some(evicted) = self.generation_timings_order.pop_front() {
                    self.generation_timings.remove(&evicted);
                } else {
                    break;
                }
            }
            let messages: Vec<Value> = self
                .generation_timings_order
                .iter()
                .filter_map(|key| {
                    self.generation_timings.get(key).map(|&value| {
                        json!({
                            "message_id": key,
                            "duration_ms": value,
                        })
                    })
                })
                .collect();
            return Some(json!({
                "type": "host_generation_timings",
                "session_id": session,
                "messages": messages,
            }));
        }

        None
    }

    fn api_timing(
        &mut self,
        session: &str,
        frame: &Value,
    ) -> (Option<Value>, Option<Value>, Option<Value>) {
        if frame.get("session_id").and_then(Value::as_str) != Some(session)
            || frame
                .get("parent_tool_use_id")
                .is_some_and(|v| !v.is_null())
        {
            return (None, None, None);
        }
        let Some(index) = elves_core::valid_safe_int(frame.get("result_index")) else {
            self.api_baseline = None;
            self.resumed_baseline = false;
            return (None, None, None);
        };
        let Some(cumulative) = elves_core::valid_safe_int(frame.get("duration_api_ms")) else {
            self.api_baseline = None;
            self.resumed_baseline = false;
            return (None, None, None);
        };
        // 无论本轮是否允许计速，只要 duration_api_ms 合法都先更新并转发持久化基线，防止排队/报错轮导致后续重启断链。
        let baseline = Some(json!({
            "type": "host_api_baseline",
            "session_id": session,
            "duration_api_ms": cumulative,
        }));
        let previous = self.api_baseline;
        if let Some((prev_index, _)) = previous
            && index <= prev_index
        {
            return (baseline, None, None);
        }
        let was_resumed = self.resumed_baseline;
        self.api_baseline = Some((index, cumulative));
        self.resumed_baseline = false;
        let reject = |reason: &str| -> (Option<Value>, Option<Value>, Option<Value>) {
            if !was_resumed {
                return (baseline.clone(), None, None);
            }
            let wall = elves_core::valid_safe_int(frame.get("duration_ms"));
            (
                baseline.clone(),
                None,
                Some(json!({
                    "type": "host_api_baseline_rejected",
                    "session_id": session,
                    "reason": reason,
                    "result_index": index,
                    "duration_api_ms": cumulative,
                    "prev_duration_api_ms": previous.map(|(_, prev)| prev),
                    "duration_ms": wall,
                })),
            )
        };
        if frame["is_error"] == true || frame["subtype"].as_str().is_some_and(|s| s != "success") {
            return reject("non_success");
        }

        let queued_nonzero = frame
            .get("queued_turn_count")
            .is_some_and(|v| v != &json!(0));
        if queued_nonzero {
            return reject("queued_overlap");
        }
        if let Some(agents) = frame.get("subagent_stats")
            && !agents.is_null()
        {
            let Some(obj) = agents.as_object() else {
                return reject("subagent");
            };
            if obj.get("spawned").is_some_and(|v| v != &json!(0))
                || obj.get("completed").is_some_and(|v| v != &json!(0))
            {
                return reject("subagent");
            }
        }

        let Some((prev_index, prev_cumulative)) = previous else {
            return (baseline, None, None);
        };
        if index != prev_index + 1 {
            return reject("index_gap");
        }
        let Some(owner) = frame.get("user_message_uuid").and_then(Value::as_str) else {
            return reject("identity_mismatch");
        };
        if !is_valid_session_id(owner) || frame.get("user_message_uuids") != Some(&json!([owner])) {
            return reject("identity_mismatch");
        }
        let Some(raw_messages) = frame.get("begun_message_ids").and_then(Value::as_array) else {
            return reject("identity_mismatch");
        };
        if raw_messages.is_empty() || raw_messages.len() > 2048 {
            return reject("identity_mismatch");
        }
        let mut seen = HashSet::with_capacity(raw_messages.len());
        let mut messages = Vec::with_capacity(raw_messages.len());
        for item in raw_messages {
            let Some(text) = item.as_str() else {
                return reject("identity_mismatch");
            };
            let char_len = text.chars().count();
            if char_len == 0 || char_len > 256 || !seen.insert(text) {
                return reject("identity_mismatch");
            }
            messages.push(text.to_owned());
        }
        let delta = cumulative - prev_cumulative;
        let Some(wall) = elves_core::valid_safe_int(frame.get("duration_ms")) else {
            return reject("invalid_wall");
        };
        if delta < 0 {
            return reject("cumulative_regressed");
        }
        if delta > wall {
            return reject("delta_exceeds_wall");
        }
        let mut receipt = json!({
            "type": "host_api_timing",
            "session_id": session,
            "user_id": owner,
            "message_ids": messages,
            "duration_ms": delta,
        });
        if was_resumed {
            receipt["from_resumed_baseline"] = json!(true);
        }
        (baseline, Some(receipt), None)
    }
}

pub(crate) struct LocalHost {
    session: String,
    spec: LocalHostSpec,
    config: HostTimingConfig,
    core: StdMutex<HostCore>,
    cli_stdin: AsyncMutex<Option<ChildStdin>>,
    cli_child: AsyncMutex<Option<Child>>,
    done: Arc<Notify>,
}

impl LocalHost {
    pub(crate) fn new(session: String, spec: LocalHostSpec, config: HostTimingConfig) -> Self {
        let core = HostCore::new(&spec.argv, spec.initial_api_duration_ms);
        Self {
            session,
            spec,
            config,
            core: StdMutex::new(core),
            cli_stdin: AsyncMutex::new(None),
            cli_child: AsyncMutex::new(None),
            done: Arc::new(Notify::new()),
        }
    }

    fn lock_core(&self) -> std::sync::MutexGuard<'_, HostCore> {
        self.core.lock().unwrap_or_else(|err| err.into_inner())
    }

    pub(crate) fn build_cli_command(&self) -> anyhow::Result<tokio::process::Command> {
        if self.spec.argv.is_empty() || self.spec.cwd.trim().is_empty() {
            bail!("宿主启动参数无效");
        }
        let cwd_path = Path::new(&self.spec.cwd);
        if !cwd_path.is_absolute() {
            bail!("宿主工作目录必须是绝对路径：{}", self.spec.cwd);
        }

        let mut command = crate::process::hidden_tokio_command(&self.spec.argv[0]);
        // 先剥离父 Claude 会话继承环境变量，再叠加本次启动的 default_env / env（保留 CLAUDE_EFFORT 与显式配置）。
        crate::claude::strip_claude_parent_session_env(&mut command);
        command
            .args(&self.spec.argv[1..])
            .current_dir(cwd_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        // 用户要求未显式配置自动压缩阈值时默认按 95% 生效；仅在环境与原生 settings(.local).json 均未配置时注入。
        for (key, value) in &self.spec.default_env {
            if !has_configured_claude_env(key, cwd_path) {
                command.env(key, value);
            }
        }
        for (key, value) in &self.spec.env {
            command.env(key, value);
        }
        Ok(command)
    }

    pub(crate) async fn start_cli(self: &Arc<Self>) -> anyhow::Result<()> {
        let mut command = self.build_cli_command()?;

        let mut child = command
            .spawn()
            .with_context(|| format!("无法启动本机 Claude CLI：{}", self.spec.argv[0]))?;
        let pid = child.id();
        let created_time = pid
            .and_then(|id| elves_core::process::process_identity(id).map(|(created, _)| created));
        let stdin = child.stdin.take().context("Claude CLI stdin 不可用")?;
        let stdout = child.stdout.take().context("Claude CLI stdout 不可用")?;
        let stderr = child.stderr.take().context("Claude CLI stderr 不可用")?;

        {
            let mut core = self.lock_core();
            core.cli_pid = pid;
            core.cli_created_time = created_time;
        }
        *self.cli_stdin.lock().await = Some(stdin);
        *self.cli_child.lock().await = Some(child);

        let host_out = self.clone();
        tokio::spawn(async move {
            host_out.pump_stdout(stdout).await;
        });
        let host_err = self.clone();
        tokio::spawn(async move {
            host_err.pump_stderr(stderr).await;
        });
        Ok(())
    }

    async fn write_cli(&self, data: &[u8]) -> bool {
        let mut guard = self.cli_stdin.lock().await;
        let Some(stdin) = guard.as_mut() else {
            return false;
        };
        if stdin.write_all(data).await.is_err() {
            return false;
        }
        stdin.flush().await.is_ok()
    }

    async fn close_cli_input(&self) {
        let mut guard = self.cli_stdin.lock().await;
        if let Some(mut stdin) = guard.take() {
            let _ = stdin.shutdown().await;
        }
    }

    async fn stop(&self) {
        {
            let mut core = self.lock_core();
            if !core.stopping {
                core.stopping = true;
                core.stop_at = Some(Instant::now());
            }
        }
        self.close_cli_input().await;
    }

    async fn kill(&self) {
        {
            let mut core = self.lock_core();
            let backdated = Instant::now()
                .checked_sub(self.config.stop_timeout)
                .unwrap_or_else(Instant::now);
            core.stop_at = Some(match core.stop_at {
                Some(prev) => prev.min(backdated),
                None => backdated,
            });
            core.stopping = true;
        }
        self.close_cli_input().await;
    }

    async fn force_terminate_cli(&self) {
        let (pid, created) = {
            let core = self.lock_core();
            (core.cli_pid, core.cli_created_time)
        };
        if let Some(pid) = pid {
            terminate_process_tree(pid, created);
        }
        let mut guard = self.cli_child.lock().await;
        if let Some(child) = guard.as_mut() {
            let _ = child.start_kill();
        }
    }

    async fn pump_stdout(self: Arc<Self>, stdout: tokio::process::ChildStdout) {
        let mut reader = BufReader::new(stdout);
        loop {
            match read_line_limited(&mut reader, MAX_LINE).await {
                Ok(LineRead::Eof) | Err(_) => break,
                Ok(LineRead::TooLong) => {
                    self.force_terminate_cli().await;
                    break;
                }
                Ok(LineRead::Line(mut raw)) => {
                    // 去除 Windows 可能的 `\r\n` 尾部回车，统一为 LF 帧。
                    if raw.ends_with(b"\r\n") {
                        raw.truncate(raw.len() - 2);
                        raw.push(b'\n');
                    } else if !raw.ends_with(b"\n") {
                        raw.push(b'\n');
                    }

                    let parsed = serde_json::from_slice::<Value>(&raw).ok();
                    let mut core = self.lock_core();
                    core.activity = Some(Instant::now());
                    if let Some(mut frame) = parsed
                        && frame.is_object()
                    {
                        let (synthetic, rewritten) = core.observe(&self.session, &mut frame);
                        for receipt in synthetic {
                            core.send_value_to_client(&receipt);
                        }
                        if rewritten {
                            core.send_value_to_client(&frame);
                        } else {
                            core.send_to_client(raw);
                        }
                    } else {
                        core.send_to_client(raw);
                    }
                }
            }
        }
    }

    async fn pump_stderr(self: Arc<Self>, stderr: tokio::process::ChildStderr) {
        let mut reader = BufReader::new(stderr);
        loop {
            match read_line_limited(&mut reader, 64 * 1024).await {
                Ok(LineRead::Eof) | Err(_) => break,
                Ok(LineRead::TooLong) => continue,
                Ok(LineRead::Line(raw)) => {
                    let text = String::from_utf8_lossy(&raw);
                    let line = text.trim_end_matches(&['\r', '\n'][..]).to_owned();
                    let truncated: String = line.chars().take(MAX_STDERR_LINE_CHARS).collect();
                    let mut core = self.lock_core();
                    core.push_stderr(line);
                    core.send_value_to_client(&json!({
                        "type": "host_stderr",
                        "line": truncated,
                    }));
                }
            }
        }
    }

    pub(crate) async fn attach<R, W>(self: Arc<Self>, reader: R, mut writer: W)
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let attach_outcome = {
            let mut core = self.lock_core();
            if core.client.is_some() {
                AttachOutcome::Busy
            } else if core.failure.is_some() || core.cli_pid.is_none() || core.exit_code.is_some() {
                if core.failure.is_some() {
                    core.failure_reported = true;
                }
                AttachOutcome::Exited(json!({
                    "type": "host_exit",
                    "code": core.exit_code,
                    "error": core.failure.as_deref().unwrap_or(""),
                    "stderr": core.stderr_summary(),
                }))
            } else {
                let id = core.next_client_id;
                core.next_client_id += 1;
                let (tx, rx) = mpsc::unbounded_channel();
                let cancel = Arc::new(Notify::new());

                // 原子按顺序推入首帧和重连补发帧，保证早于任何后续 stdout 实时帧。
                let mut replay = Vec::new();
                replay.push(json!({
                    "type": "host_hello",
                    "pid": core.cli_pid,
                    "state": core.state,
                    "tasks": core.started.len(),
                    "requests": core.requests.len(),
                }));
                for name in [
                    "init",
                    "state",
                    "status",
                    "tasks",
                    "api_baseline",
                    "api_timing",
                    "generation_timings",
                ] {
                    if let Some(frame) = core.last.get(name) {
                        replay.push(frame.clone());
                    }
                }
                for frame in core.started.values() {
                    replay.push(frame.clone());
                }
                for frame in core.requests.values() {
                    replay.push(frame.clone());
                }
                for frame in replay {
                    if let Ok(mut bytes) = serde_json::to_vec(&frame) {
                        bytes.push(b'\n');
                        let _ = tx.send(bytes);
                    }
                }
                core.client = Some(ClientSlot {
                    id,
                    tx,
                    cancel: cancel.clone(),
                });
                AttachOutcome::Attached { id, rx, cancel }
            }
        };

        let send_timeout = self.config.client_send_timeout;
        match attach_outcome {
            AttachOutcome::Busy => {
                let frame = json!({
                    "type": "host_error",
                    "code": "busy",
                    "message": "该 Claude 会话已被另一个 Elves 连接占用",
                });
                let _ = write_frame_with_timeout(&mut writer, &frame, send_timeout).await;
                let _ = writer.shutdown().await;
            }
            AttachOutcome::Exited(frame) => {
                let _ = write_frame_with_timeout(&mut writer, &frame, send_timeout).await;
                let _ = writer.shutdown().await;
            }
            AttachOutcome::Attached { id, mut rx, cancel } => {
                let writer_host = self.clone();
                let writer_task = tokio::spawn(async move {
                    while let Some(bytes) = rx.recv().await {
                        let write_res = tokio::time::timeout(send_timeout, async {
                            writer.write_all(&bytes).await?;
                            writer.flush().await
                        })
                        .await;
                        if !matches!(write_res, Ok(Ok(()))) {
                            break;
                        }
                    }
                    let _ = writer.shutdown().await;
                    writer_host.lock_core().drop_client(id);
                });

                self.pump_client(id, reader, cancel).await;
                self.lock_core().drop_client(id);
                let _ = tokio::time::timeout(Duration::from_millis(200), writer_task).await;
            }
        }
    }

    async fn pump_client<R>(&self, _id: u64, reader: R, cancel: Arc<Notify>)
    where
        R: AsyncRead + Unpin,
    {
        let mut buf_reader = BufReader::new(reader);
        loop {
            // 读方向严禁设超时：等待用户批准审批或长时间思考期间 Harness 无写入，不能误判断线。
            let read_res = tokio::select! {
                biased;
                _ = cancel.notified() => break,
                res = read_line_limited(&mut buf_reader, MAX_LINE) => res,
            };
            let mut raw = match read_res {
                Ok(LineRead::Line(line)) => line,
                Ok(LineRead::Eof | LineRead::TooLong) | Err(_) => break,
            };
            if let Ok(frame) = serde_json::from_slice::<Value>(&raw)
                && let Some(obj) = frame.as_object()
            {
                if let Some(kind) = obj.get("type").and_then(Value::as_str) {
                    if kind == "host_stop" {
                        self.stop().await;
                        continue;
                    }
                    if kind == "host_kill" {
                        self.kill().await;
                        continue;
                    }
                    if kind.starts_with("host_") {
                        continue;
                    }
                    if kind == "control_response"
                        && let Some(req_id) = obj
                            .get("response")
                            .and_then(|r| r.get("request_id"))
                            .and_then(Value::as_str)
                    {
                        self.lock_core().requests.remove(req_id);
                    }
                }
            }
            if !raw.ends_with(b"\n") {
                raw.push(b'\n');
            }
            if !self.write_cli(&raw).await {
                break;
            }
        }
    }

    pub(crate) async fn supervise(&self) {
        loop {
            let stopping = self.lock_core().stopping;
            tokio::time::sleep(if stopping {
                Duration::from_millis(50)
            } else {
                Duration::from_millis(250)
            })
            .await;

            let polled_code = {
                let mut guard = self.cli_child.lock().await;
                match guard.as_mut() {
                    Some(child) => match child.try_wait() {
                        Ok(Some(status)) => Some(status.code().unwrap_or(-1)),
                        Ok(None) => None,
                        Err(_) => Some(-1),
                    },
                    None => None,
                }
            };

            let action = {
                let mut core = self.lock_core();
                if let Some(code) = polled_code {
                    core.exit_code = Some(code);
                }
                if core.failure.is_some() {
                    if core.failure_reported || core.client.is_some() {
                        SuperviseAction::ExitAfter(Duration::from_millis(200))
                    } else if core.detached_at.elapsed() > Duration::from_secs(15) {
                        SuperviseAction::ExitNow
                    } else {
                        SuperviseAction::Continue
                    }
                } else if let Some(code) = core.exit_code {
                    if core.client.is_some() {
                        let frame = json!({
                            "type": "host_exit",
                            "code": code,
                            "error": "",
                            "stderr": core.stderr_summary(),
                        });
                        core.send_value_to_client(&frame);
                        SuperviseAction::ExitAfter(Duration::from_millis(80))
                    } else {
                        SuperviseAction::ExitNow
                    }
                } else if core.stopping {
                    let waited = core.stop_at.map(|t| t.elapsed()).unwrap_or_default();
                    if waited > self.config.stop_timeout + self.config.kill_grace
                        || waited > self.config.stop_timeout
                    {
                        SuperviseAction::ForceKill
                    } else {
                        SuperviseAction::Continue
                    }
                } else if core.client.is_some() {
                    SuperviseAction::Continue
                } else {
                    let away = core.detached_at.elapsed();
                    if !core.has_work(self.config.activity_window) {
                        if away >= self.config.idle_grace {
                            SuperviseAction::GracefulStop
                        } else {
                            SuperviseAction::Continue
                        }
                    } else if core.state == "requires_action" && away >= self.config.blocked_limit {
                        SuperviseAction::GracefulStop
                    } else {
                        SuperviseAction::Continue
                    }
                }
            };

            match action {
                SuperviseAction::Continue => {}
                SuperviseAction::GracefulStop => self.stop().await,
                SuperviseAction::ForceKill => self.force_terminate_cli().await,
                SuperviseAction::ExitNow => return,
                SuperviseAction::ExitAfter(delay) => {
                    tokio::time::sleep(delay).await;
                    return;
                }
            }
        }
    }

    pub(crate) async fn cleanup(&self) {
        self.done.notify_waiters();
        let still_running = {
            let mut guard = self.cli_child.lock().await;
            guard
                .as_mut()
                .is_some_and(|child| matches!(child.try_wait(), Ok(None)))
        };
        if still_running {
            self.force_terminate_cli().await;
        }
    }
}

enum AttachOutcome {
    Busy,
    Exited(Value),
    Attached {
        id: u64,
        rx: mpsc::UnboundedReceiver<Vec<u8>>,
        cancel: Arc<Notify>,
    },
}

enum SuperviseAction {
    Continue,
    GracefulStop,
    ForceKill,
    ExitNow,
    ExitAfter(Duration),
}

enum LineRead {
    Line(Vec<u8>),
    Eof,
    TooLong,
}

async fn read_line_limited<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    limit: usize,
) -> std::io::Result<LineRead> {
    let mut out = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if out.is_empty() {
                return Ok(LineRead::Eof);
            }
            return Ok(LineRead::Line(out));
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if out.len() + take > limit {
                reader.consume(take);
                return Ok(LineRead::TooLong);
            }
            out.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(LineRead::Line(out));
        }
        let len = available.len();
        if out.len() + len > limit {
            reader.consume(len);
            return Ok(LineRead::TooLong);
        }
        out.extend_from_slice(available);
        reader.consume(len);
    }
}

async fn write_frame_with_timeout<W: AsyncWrite + Unpin>(
    writer: &mut W,
    frame: &Value,
    timeout: Duration,
) -> bool {
    let Ok(mut bytes) = serde_json::to_vec(frame) else {
        return false;
    };
    bytes.push(b'\n');
    matches!(
        tokio::time::timeout(timeout, async {
            writer.write_all(&bytes).await?;
            writer.flush().await
        })
        .await,
        Ok(Ok(()))
    )
}

/// 检查当前进程环境及用户/项目级 Claude `settings(.local).json` 是否已显式配置指定 env 键。
pub(crate) fn has_configured_claude_env(key: &str, cwd: &Path) -> bool {
    if let Ok(existing) = std::env::var(key)
        && !existing.trim().is_empty()
    {
        return true;
    }
    let config_dir = super::super::Claude::local_claude_home().ok();
    has_configured_claude_env_in(key, config_dir.as_deref(), cwd)
}

pub(crate) fn has_configured_claude_env_in(
    key: &str,
    config_dir: Option<&Path>,
    cwd: &Path,
) -> bool {
    let mut candidates = Vec::new();
    if let Some(dir) = config_dir {
        candidates.push(dir.join("settings.json"));
        candidates.push(dir.join("settings.local.json"));
    }
    for directory in cwd.ancestors() {
        let dot_claude = directory.join(".claude");
        candidates.push(dot_claude.join("settings.json"));
        candidates.push(dot_claude.join("settings.local.json"));
    }
    for path in candidates {
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(data) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(env_map) = data.get("env").and_then(Value::as_object) else {
            continue;
        };
        let Some(val) = env_map.get(key) else {
            continue;
        };
        let non_empty = match val {
            Value::Null => false,
            Value::String(s) => !s.trim().is_empty(),
            _ => true,
        };
        if non_empty {
            return true;
        }
    }
    false
}

// ------------------------------------------------------------------ Win32 进程树辅助

/// 递归终止进程树（处理 npm `.cmd` 包装器产生的 `cmd.exe -> node.exe` 子树），
/// 终止根进程前校验其创建时间，防止 PID 复用误杀无关进程。
#[cfg(windows)]
pub(crate) fn terminate_process_tree(root: u32, expected_created: Option<u64>) {
    // 若给定创建时间但根进程已不是原身份，直接跳过整棵树，防止误杀复用 PID 的新进程树。
    if let Some(expected) = expected_created
        && elves_core::process::process_identity(root).is_none_or(|(actual, _)| actual != expected)
    {
        return;
    }
    let descendants = elves_core::process::descendant_process_ids(root);
    for pid in descendants.into_iter().rev() {
        let created = elves_core::process::process_identity(pid).map(|(c, _)| c);
        let _ = elves_core::windows_integration::terminate_process_verified(
            pid,
            elves_core::windows_integration::TerminateVerifiedOptions {
                expected_created: created,
                exit_code: 1,
                wait_timeout: None,
                check_exit_code_before_terminate: false,
            },
        );
    }
    let _ = elves_core::windows_integration::terminate_process_verified(
        root,
        elves_core::windows_integration::TerminateVerifiedOptions {
            expected_created,
            exit_code: 1,
            wait_timeout: None,
            check_exit_code_before_terminate: false,
        },
    );
}

#[cfg(not(windows))]
pub(crate) fn terminate_process_tree(root: u32, expected_created: Option<u64>) {
    // 非 Windows（含 macOS）统一委托 elves_core::process 递归优雅终止进程树：
    // 先校验根进程启动指纹并快照后代，发送 SIGTERM 等待宽限期，超时后再按身份复验执行 SIGKILL 兜底。
    let _ = elves_core::process::terminate_unix_process_tree(
        root,
        expected_created,
        std::time::Duration::from_secs(2),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncBufReadExt;

    #[test]
    fn build_cli_command_strips_parent_session_env_and_preserves_explicit_env() {
        let dir = tempfile::tempdir().unwrap();
        let mut env = BTreeMap::new();
        env.insert(
            "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS".to_owned(),
            "1".to_owned(),
        );
        let state = LocalHost::new(
            "12345678-9abc-def0-1234-56789abcdef0".to_owned(),
            LocalHostSpec {
                argv: vec!["claude".to_owned(), "--print".to_owned()],
                cwd: dir.path().to_string_lossy().into_owned(),
                attach_only: false,
                env,
                default_env: BTreeMap::new(),
                pipe_name: None,
                lock_dir: None,
                initial_api_duration_ms: None,
            },
            HostTimingConfig::default(),
        );
        let command = state.build_cli_command().unwrap();
        let envs: Vec<(String, Option<String>)> = command
            .as_std()
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        for key in crate::claude::CLAUDE_PARENT_SESSION_ENV_VARS {
            assert!(
                envs.iter()
                    .any(|(k, v)| k.eq_ignore_ascii_case(key) && v.is_none()),
                "本机宿主启动 CLI 时必须剥离父会话变量 {key}"
            );
        }
        assert!(
            !envs
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case("CLAUDE_EFFORT") && v.is_none()),
            "必须保留 CLAUDE_EFFORT"
        );
        assert!(envs.iter().any(|(k, v)| {
            k == "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS" && v.as_deref() == Some("1")
        }));
        // 用户要求（2026-12-23）：命令加速只供 Harness 内部使用，agent 进程不得带上 Elves 工具变量或被改写 PATH。
        let injected: Vec<_> = envs
            .iter()
            .map(|(k, _)| k.to_ascii_uppercase())
            .filter(|k| k.starts_with("ELVES_") || k == "PATH")
            .collect();
        assert!(injected.is_empty(), "Claude 进程环境被注入：{injected:?}");
    }

    #[test]
    fn session_id_validation_matches_uuid_pattern() {
        assert!(is_valid_session_id("12345678-9abc-def0-1234-56789abcdef0"));
        assert!(!is_valid_session_id("12345678-9ABC-def0-1234-56789abcdef0"));
        assert!(!is_valid_session_id("not-a-uuid"));
        assert!(!is_valid_session_id(
            "12345678-9abc-def0-1234-56789abcdef00"
        ));
    }

    #[test]
    fn default_env_detection_respects_user_and_project_settings() {
        let dir = tempfile::tempdir().unwrap();
        let config_dir = dir.path().join("claude-home");
        let project = dir.path().join("repo").join("sub");
        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        assert!(!has_configured_claude_env_in(
            "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
            Some(&config_dir),
            &project
        ));

        // 项目祖先目录配置后立即命中。
        let repo_claude = dir.path().join("repo").join(".claude");
        std::fs::create_dir_all(&repo_claude).unwrap();
        std::fs::write(
            repo_claude.join("settings.local.json"),
            r#"{"env":{"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":"80"}}"#,
        )
        .unwrap();
        assert!(has_configured_claude_env_in(
            "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
            Some(&config_dir),
            &project
        ));

        // 删掉项目配置、改为仅空白值时不命中；用户 settings.json 写入数值后命中。
        std::fs::write(
            repo_claude.join("settings.local.json"),
            r#"{"env":{"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":"   "}}"#,
        )
        .unwrap();
        assert!(!has_configured_claude_env_in(
            "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
            Some(&config_dir),
            &project
        ));
        std::fs::write(
            config_dir.join("settings.json"),
            r#"{"env":{"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":90}}"#,
        )
        .unwrap();
        assert!(has_configured_claude_env_in(
            "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
            Some(&config_dir),
            &project
        ));
    }

    #[test]
    fn host_core_observes_api_timing_generation_and_task_timestamps() {
        let session = "12345678-9abc-def0-1234-56789abcdef0";
        let owner = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let mut core = HostCore::new(
            &[
                "claude.exe".to_owned(),
                "--session-id".to_owned(),
                session.to_owned(),
            ],
            None,
        );

        // task_started 注入 _elvesTaskStartedAtMs，并在 background_tasks_changed 中沿用。
        let mut started = json!({
            "type": "system",
            "subtype": "task_started",
            "task_id": "t-1",
            "description": "bg"
        });
        let (_, rewritten) = core.observe(session, &mut started);
        assert!(rewritten);
        let ts = started["_elvesTaskStartedAtMs"].as_u64().unwrap();

        let mut tasks_frame = json!({
            "type": "system",
            "subtype": "background_tasks_changed",
            "tasks": [{"task_id": "t-1", "status": "running"}]
        });
        let (_, rewritten2) = core.observe(session, &mut tasks_frame);
        assert!(rewritten2);
        assert_eq!(tasks_frame["tasks"][0]["_elvesTaskStartedAtMs"], json!(ts));

        // generation timing 统计顶层 stream_event。
        let mut msg_start = json!({
            "type": "stream_event",
            "session_id": session,
            "event": {"type": "message_start", "message": {"id": "msg_1"}}
        });
        let _ = core.observe(session, &mut msg_start);
        let mut delta = json!({
            "type": "stream_event",
            "session_id": session,
            "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "hi"}}
        });
        let _ = core.observe(session, &mut delta);
        let mut msg_stop = json!({
            "type": "stream_event",
            "session_id": session,
            "event": {"type": "message_stop"}
        });
        let (gen_syn, _) = core.observe(session, &mut msg_stop);
        assert_eq!(gen_syn.len(), 1);
        assert_eq!(gen_syn[0]["type"], "host_generation_timings");
        assert_eq!(gen_syn[0]["messages"][0]["message_id"], "msg_1");

        // result 同时发出持久化基线 host_api_baseline 与差分计时 host_api_timing。
        let mut result_frame = json!({
            "type": "result",
            "session_id": session,
            "result_index": 0,
            "duration_api_ms": 420,
            "duration_ms": 500,
            "queued_turn_count": 0,
            "user_message_uuid": owner,
            "user_message_uuids": [owner],
            "begun_message_ids": ["msg_1"]
        });
        let (res_syn, _) = core.observe(session, &mut result_frame);
        assert_eq!(res_syn.len(), 2);
        assert_eq!(res_syn[0]["type"], "host_api_baseline");
        assert_eq!(res_syn[0]["duration_api_ms"], 420);
        assert_eq!(res_syn[1]["type"], "host_api_timing");
        assert_eq!(res_syn[1]["duration_ms"], 420);
        assert_eq!(res_syn[1]["user_id"], owner);
        assert!(res_syn[1].get("from_resumed_baseline").is_none());
    }

    #[test]
    fn host_core_resumed_baseline_diff_reject_and_continuity() {
        let session = "12345678-9abc-def0-1234-56789abcdef0";
        let owner = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let resume_argv = [
            "claude.exe".to_owned(),
            "--resume".to_owned(),
            session.to_owned(),
        ];

        // 1) --resume 首轮带持久化基线：2652 - 1975 = 677ms <= 1525ms，标记 from_resumed_baseline=true。
        let mut resumed = HostCore::new(&resume_argv, Some(1975));
        let mut r0 = json!({
            "type": "result",
            "session_id": session,
            "result_index": 0,
            "duration_api_ms": 2652,
            "duration_ms": 1525,
            "queued_turn_count": 0,
            "user_message_uuid": owner,
            "user_message_uuids": [owner],
            "begun_message_ids": ["msg_r0"]
        });
        let (syn0, _) = resumed.observe(session, &mut r0);
        assert_eq!(syn0.len(), 2);
        assert_eq!(syn0[0]["type"], "host_api_baseline");
        assert_eq!(syn0[0]["duration_api_ms"], 2652);
        assert_eq!(syn0[1]["type"], "host_api_timing");
        assert_eq!(syn0[1]["duration_ms"], 677);
        assert_eq!(syn0[1]["from_resumed_baseline"], true);

        // 2) 同进程第 2 轮不再带 from_resumed_baseline。
        let mut r1 = json!({
            "type": "result",
            "session_id": session,
            "result_index": 1,
            "duration_api_ms": 3190,
            "duration_ms": 550,
            "queued_turn_count": 0,
            "user_message_uuid": owner,
            "user_message_uuids": [owner],
            "begun_message_ids": ["msg_r1"]
        });
        let (syn1, _) = resumed.observe(session, &mut r1);
        assert_eq!(syn1[1]["type"], "host_api_timing");
        assert_eq!(syn1[1]["duration_ms"], 538);
        assert!(syn1[1].get("from_resumed_baseline").is_none());

        // 3) 遇到回退为从 0 累计的 CLI 版本：拒绝首轮并发出 cumulative_regressed，同时更新基线。
        let mut regressed = HostCore::new(&resume_argv, Some(2000));
        let mut reg_r0 = json!({
            "type": "result",
            "session_id": session,
            "result_index": 0,
            "duration_api_ms": 400,
            "duration_ms": 500,
            "queued_turn_count": 0,
            "user_message_uuid": owner,
            "user_message_uuids": [owner],
            "begun_message_ids": ["msg_reg0"]
        });
        let (reg_syn, _) = regressed.observe(session, &mut reg_r0);
        assert_eq!(reg_syn[0]["duration_api_ms"], 400);
        assert_eq!(reg_syn[1]["type"], "host_api_baseline_rejected");
        assert_eq!(reg_syn[1]["reason"], "cumulative_regressed");

        // 4) 外部原生终端插聊导致 delta > wall：拒绝首轮并发出 delta_exceeds_wall。
        let mut external = HostCore::new(&resume_argv, Some(1000));
        let mut ext_r0 = json!({
            "type": "result",
            "session_id": session,
            "result_index": 0,
            "duration_api_ms": 5000,
            "duration_ms": 600,
            "queued_turn_count": 0,
            "user_message_uuid": owner,
            "user_message_uuids": [owner],
            "begun_message_ids": ["msg_ext0"]
        });
        let (ext_syn, _) = external.observe(session, &mut ext_r0);
        assert_eq!(ext_syn[0]["duration_api_ms"], 5000);
        assert_eq!(ext_syn[1]["type"], "host_api_baseline_rejected");
        assert_eq!(ext_syn[1]["reason"], "delta_exceeds_wall");

        // 5) 首轮因排队被拒时仍推进基线不断链，下一轮正常差分。
        let mut queued = HostCore::new(&resume_argv, Some(1000));
        let mut q_r0 = json!({
            "type": "result",
            "session_id": session,
            "result_index": 0,
            "duration_api_ms": 1800,
            "duration_ms": 900,
            "queued_turn_count": 1,
            "user_message_uuid": owner,
            "user_message_uuids": [owner],
            "begun_message_ids": ["msg_q0"]
        });
        let (q_syn0, _) = queued.observe(session, &mut q_r0);
        assert_eq!(q_syn0[0]["duration_api_ms"], 1800);
        assert_eq!(q_syn0[1]["type"], "host_api_baseline_rejected");
        assert_eq!(q_syn0[1]["reason"], "queued_overlap");
        let mut q_r1 = json!({
            "type": "result",
            "session_id": session,
            "result_index": 1,
            "duration_api_ms": 2200,
            "duration_ms": 500,
            "queued_turn_count": 0,
            "user_message_uuid": owner,
            "user_message_uuids": [owner],
            "begun_message_ids": ["msg_q1"]
        });
        let (q_syn1, _) = queued.observe(session, &mut q_r1);
        assert_eq!(q_syn1[0]["duration_api_ms"], 2200);
        assert_eq!(q_syn1[1]["type"], "host_api_timing");
        assert_eq!(q_syn1[1]["duration_ms"], 400);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn named_pipe_host_supports_attach_busy_reconnect_replay_and_stop() {
        let dir = tempfile::tempdir().unwrap();
        // 使用本机自带 node 或 powershell 模拟极简 stream-json CLI。
        let fake_cli = dir.path().join("fake-claude.cmd");
        let script = dir.path().join("fake-claude.mjs");
        std::fs::write(
            &script,
            r#"
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
emit({ type: "system", subtype: "init", model: "claude-test" });
emit({ type: "system", subtype: "session_state_changed", state: "requires_action" });
emit({
  type: "control_request",
  request_id: "req-1",
  request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo ok" } }
});
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_response") {
    emit({ type: "system", subtype: "session_state_changed", state: "idle" });
  }
});
rl.on("close", () => process.exit(0));
"#,
        )
        .unwrap();
        std::fs::write(
            &fake_cli,
            format!("@echo off\r\nnode \"{}\"\r\n", script.display()),
        )
        .unwrap();

        let session = uuid::Uuid::new_v4().to_string();
        let pipe_name = format!(
            r"\\.\pipe\elves-claude-test-{}",
            session_short_hex(&session)
        );
        let spec = LocalHostSpec {
            argv: vec![
                fake_cli.to_string_lossy().into_owned(),
                "--session-id".to_owned(),
                session.clone(),
            ],
            cwd: dir.path().to_string_lossy().into_owned(),
            attach_only: false,
            env: BTreeMap::new(),
            default_env: BTreeMap::new(),
            pipe_name: Some(pipe_name.clone()),
            lock_dir: Some(dir.path().join("locks")),
            initial_api_duration_ms: None,
        };

        // attach_only 宿主尚未启动时必须返回 host_exit(error:"none")。
        let mut attach_only_spec = spec.clone();
        attach_only_spec.attach_only = true;
        let none_io = connect_or_spawn_host(&session, attach_only_spec)
            .await
            .unwrap();
        let mut none_reader = BufReader::new(none_io.reader);
        let mut none_line = String::new();
        none_reader.read_line(&mut none_line).await.unwrap();
        let none_frame: Value = serde_json::from_str(&none_line).unwrap();
        assert_eq!(none_frame["type"], "host_exit");
        assert_eq!(none_frame["error"], "none");

        // 启动宿主并连接第一个客户端。
        let host_task = tokio::spawn(run_host_server_with_config(
            session.clone(),
            spec.clone(),
            HostTimingConfig {
                idle_grace: Duration::from_millis(200),
                activity_window: Duration::from_millis(100),
                ..HostTimingConfig::default()
            },
        ));

        let io1 = connect_or_spawn_host(&session, spec.clone()).await.unwrap();
        let mut r1 = BufReader::new(io1.reader);
        let mut frames1 = Vec::new();
        for _ in 0..4 {
            let mut line = String::new();
            tokio::time::timeout(Duration::from_secs(10), r1.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            frames1.push(serde_json::from_str::<Value>(&line).unwrap());
        }
        assert_eq!(frames1[0]["type"], "host_hello");
        assert!(frames1.iter().any(|f| f["subtype"] == "init"));
        assert!(frames1.iter().any(|f| f["request_id"] == "req-1"));

        // 第二个并发客户端必须收到 busy 拒绝。
        let io_busy = connect_or_spawn_host(&session, spec.clone()).await.unwrap();
        let mut r_busy = BufReader::new(io_busy.reader);
        let mut busy_line = String::new();
        tokio::time::timeout(Duration::from_secs(5), r_busy.read_line(&mut busy_line))
            .await
            .unwrap()
            .unwrap();
        let busy_frame: Value = serde_json::from_str(&busy_line).unwrap();
        assert_eq!(busy_frame["type"], "host_error");
        assert_eq!(busy_frame["code"], "busy");

        // 断开第一个客户端：存在未决审批 req-1，宿主应保活，重连后补发 init、state、req-1！
        drop(io1.writer);
        drop(r1);
        tokio::time::sleep(Duration::from_millis(350)).await;

        let mut io2 = connect_or_spawn_host(&session, spec.clone()).await.unwrap();
        let mut r2 = BufReader::new(io2.reader);
        let mut replayed = Vec::new();
        for _ in 0..4 {
            let mut line = String::new();
            tokio::time::timeout(Duration::from_secs(5), r2.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            replayed.push(serde_json::from_str::<Value>(&line).unwrap());
        }
        assert_eq!(replayed[0]["type"], "host_hello");
        assert_eq!(replayed[0]["requests"], 1);
        assert_eq!(replayed[1]["subtype"], "init");
        assert_eq!(replayed[2]["subtype"], "session_state_changed");
        assert_eq!(replayed[3]["request_id"], "req-1");

        // 发送 host_stop 优雅停止，验证宿主退出。
        io2.writer
            .write_all(b"{\"type\":\"host_stop\"}\n")
            .await
            .unwrap();
        io2.writer.flush().await.unwrap();
        let mut exit_line = String::new();
        tokio::time::timeout(Duration::from_secs(10), r2.read_line(&mut exit_line))
            .await
            .unwrap()
            .unwrap();
        let exit_frame: Value = serde_json::from_str(&exit_line).unwrap();
        assert_eq!(exit_frame["type"], "host_exit");
        assert_eq!(exit_frame["code"], 0);

        tokio::time::timeout(Duration::from_secs(5), host_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn local_host_reports_startup_failure_and_exits_promptly() {
        let dir = tempfile::tempdir().unwrap();
        let session = uuid::Uuid::new_v4().to_string();
        let pipe_name = format!(
            r"\\.\pipe\elves-claude-fail-{}",
            session_short_hex(&session)
        );
        let missing_cli = dir.path().join("definitely-missing-claude-cli.exe");
        let spec = LocalHostSpec {
            argv: vec![
                missing_cli.to_string_lossy().into_owned(),
                "--session-id".to_owned(),
                session.clone(),
            ],
            cwd: dir.path().to_string_lossy().into_owned(),
            attach_only: false,
            env: BTreeMap::new(),
            default_env: BTreeMap::new(),
            pipe_name: Some(pipe_name),
            lock_dir: Some(dir.path().join("locks")),
            initial_api_duration_ms: None,
        };

        let host_task = tokio::spawn(run_host_server_with_config(
            session.clone(),
            spec.clone(),
            HostTimingConfig::default(),
        ));

        let io = connect_or_spawn_host(&session, spec).await.unwrap();
        let mut reader = BufReader::new(io.reader);
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let frame: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(frame["type"], "host_exit");
        assert!(
            !frame["error"].as_str().unwrap_or("").is_empty(),
            "启动失败必须携带真实 error 而不是空 host_exit：{frame}"
        );

        // 客户端收到失败回执后，宿主应在短时间内自动退出，不再空等 15 秒。
        tokio::time::timeout(Duration::from_secs(3), host_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}
