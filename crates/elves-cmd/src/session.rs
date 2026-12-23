//! 后台持久会话管理器（`SessionManager`）：支持 `start`、`read`、`write`、`kill`、`list`，
//! 内置 `wait_for`（文本/正则就绪匹配或 `port:NNNN` 端口监听探测）与 Win32 `ProcessJob` 整树清理。

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::{Child, ChildStdin};
use tokio::sync::{Mutex, Notify};
use uuid::Uuid;

use crate::diag::log_cmd_error;
use crate::distill::distill_output;
use crate::runner::{build_shell_command, resolve_working_dir};

pub const MAX_CONCURRENT_SESSIONS: usize = 16;
pub const MAX_SESSION_BUFFER_BYTES: usize = 256 * 1024;
pub const DEFAULT_WAIT_TIMEOUT_MS: u64 = 10_000;
pub const MAX_WAIT_TIMEOUT_MS: u64 = 120_000;

#[derive(Debug, Clone, Deserialize)]
pub struct SessionRequest {
    pub action: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub input: Option<String>,
    #[serde(default)]
    pub wait_for: Option<String>,
    #[serde(default)]
    pub wait_timeout_ms: Option<u64>,
    #[serde(default)]
    pub full: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionResponse {
    pub ok: bool,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub ready: bool,
    pub output: String,
    pub truncated: bool,
}

struct RingState {
    base_offset: usize,
    bytes: VecDeque<u8>,
    read_cursor: usize,
    closed_pipes: u8,
}

impl RingState {
    fn new() -> Self {
        Self {
            base_offset: 0,
            bytes: VecDeque::with_capacity(16 * 1024),
            read_cursor: 0,
            closed_pipes: 0,
        }
    }

    fn append(&mut self, chunk: &[u8]) {
        for &b in chunk {
            if self.bytes.len() >= MAX_SESSION_BUFFER_BYTES {
                self.bytes.pop_front();
                self.base_offset = self.base_offset.saturating_add(1);
            }
            self.bytes.push_back(b);
        }
        if self.read_cursor < self.base_offset {
            self.read_cursor = self.base_offset;
        }
    }

    fn snapshot_all(&self) -> Vec<u8> {
        self.bytes.iter().copied().collect()
    }

    fn take_unread(&mut self, full: bool) -> Vec<u8> {
        let start_idx = if full {
            0
        } else {
            self.read_cursor.saturating_sub(self.base_offset)
        };
        let out: Vec<u8> = self.bytes.iter().skip(start_idx).copied().collect();
        self.read_cursor = self.base_offset.saturating_add(self.bytes.len());
        out
    }
}

struct ManagedSession {
    id: String,
    command: String,
    cwd: PathBuf,
    child: Child,
    stdin: Option<ChildStdin>,
    #[cfg(windows)]
    job: Option<elves_core::windows_integration::ProcessJob>,
    ring: Arc<StdMutex<RingState>>,
    notify: Arc<Notify>,
    started_at: Instant,
    cached_exit: Option<i32>,
}

impl ManagedSession {
    fn refresh_status(&mut self) -> (bool, Option<i32>) {
        if let Some(code) = self.cached_exit {
            return (false, Some(code));
        }
        match self.child.try_wait() {
            Ok(Some(status)) => {
                let code = status.code().unwrap_or(1);
                self.cached_exit = Some(code);
                (false, Some(code))
            }
            Ok(None) => (true, None),
            Err(_) => (false, Some(1)),
        }
    }
}

#[derive(Clone, Default)]
pub struct SessionManager {
    sessions: Arc<Mutex<HashMap<String, ManagedSession>>>,
}

impl SessionManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn handle(&self, req: SessionRequest) -> Result<SessionResponse, String> {
        match req.action.trim().to_ascii_lowercase().as_str() {
            "start" => self.start_session(req).await,
            "read" => self.read_session(req).await,
            "write" => self.write_session(req).await,
            "kill" | "stop" => self.kill_session(req).await,
            "list" => Ok(self.list_sessions().await),
            other => {
                let msg = format!(
                    "不支持的 session action `{other}`（支持 start / read / write / kill / list）"
                );
                log_cmd_error("session.invalid_action", other, &msg, 0);
                Err(msg)
            }
        }
    }

    async fn start_session(&self, req: SessionRequest) -> Result<SessionResponse, String> {
        let raw_cmd = req
            .command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                let msg = "session start 必须提供非空 command".to_owned();
                log_cmd_error("session.empty_command", "", &msg, 0);
                msg
            })?
            .to_owned();

        let cwd = resolve_working_dir(req.cwd.as_deref()).map_err(|msg| {
            log_cmd_error("session.invalid_cwd", &raw_cmd, &msg, 0);
            msg
        })?;

        {
            let mut map = self.sessions.lock().await;
            prune_finished_sessions(&mut map);
            if map.len() >= MAX_CONCURRENT_SESSIONS {
                let msg = format!(
                    "并发后台会话数已达上限（{MAX_CONCURRENT_SESSIONS}），请先 kill 闲置会话"
                );
                log_cmd_error("session.limit_exceeded", &raw_cmd, &msg, 0);
                return Err(msg);
            }
        }

        let mut cmd = build_shell_command(&raw_cmd, &cwd);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|err| {
            let msg = format!("启动后台会话失败：{err}");
            log_cmd_error("session.spawn_failed", &raw_cmd, &msg, 0);
            msg
        })?;

        #[cfg(windows)]
        let job = child
            .raw_handle()
            .and_then(|h| elves_core::windows_integration::ProcessJob::attach(h, true).ok());

        let stdin = child.stdin.take();
        let ring = Arc::new(StdMutex::new(RingState::new()));
        let notify = Arc::new(Notify::new());

        if let Some(stdout) = child.stdout.take() {
            spawn_pipe_pump(stdout, Arc::clone(&ring), Arc::clone(&notify));
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_pipe_pump(stderr, Arc::clone(&ring), Arc::clone(&notify));
        }

        let id = format!("s-{}", &Uuid::new_v4().simple().to_string()[..10]);
        let mut session = ManagedSession {
            id: id.clone(),
            command: raw_cmd.clone(),
            cwd: cwd.clone(),
            child,
            stdin,
            #[cfg(windows)]
            job,
            ring: Arc::clone(&ring),
            notify: Arc::clone(&notify),
            started_at: Instant::now(),
            cached_exit: None,
        };

        let mut ready = true;
        if let Some(ref wait_spec) = req
            .wait_for
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
        {
            let wait_ms = req
                .wait_timeout_ms
                .unwrap_or(DEFAULT_WAIT_TIMEOUT_MS)
                .clamp(50, MAX_WAIT_TIMEOUT_MS);
            ready = wait_until_ready(&mut session, wait_spec, Duration::from_millis(wait_ms)).await;
            if !ready {
                log_cmd_error(
                    "session.wait_for_timeout",
                    &raw_cmd,
                    &format!("wait_for `{wait_spec}` 在 {wait_ms}ms 内未就绪"),
                    wait_ms,
                );
            }
        }

        let (running, exit_code) = session.refresh_status();
        let raw_bytes = ring
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take_unread(false);
        let distilled = distill_output(&String::from_utf8_lossy(&raw_bytes), false);

        self.sessions.lock().await.insert(id.clone(), session);

        Ok(SessionResponse {
            ok: true,
            action: "start".to_owned(),
            session_id: Some(id),
            command: Some(raw_cmd),
            cwd: Some(cwd.to_string_lossy().into_owned()),
            running,
            exit_code,
            ready,
            output: distilled.text,
            truncated: distilled.truncated,
        })
    }

    async fn read_session(&self, req: SessionRequest) -> Result<SessionResponse, String> {
        let id = require_session_id(&req)?;
        let mut map = self.sessions.lock().await;
        let Some(sess) = map.get_mut(&id) else {
            return Err(format!("未找到会话 `{id}`"));
        };
        let (running, exit_code) = sess.refresh_status();
        let raw_bytes = sess
            .ring
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take_unread(req.full);
        let distilled = distill_output(&String::from_utf8_lossy(&raw_bytes), false);
        Ok(SessionResponse {
            ok: true,
            action: "read".to_owned(),
            session_id: Some(id),
            command: Some(sess.command.clone()),
            cwd: Some(sess.cwd.to_string_lossy().into_owned()),
            running,
            exit_code,
            ready: running,
            output: distilled.text,
            truncated: distilled.truncated,
        })
    }

    async fn write_session(&self, req: SessionRequest) -> Result<SessionResponse, String> {
        let id = require_session_id(&req)?;
        let data = req.input.unwrap_or_default();
        let mut map = self.sessions.lock().await;
        let Some(sess) = map.get_mut(&id) else {
            return Err(format!("未找到会话 `{id}`"));
        };
        let Some(ref mut stdin) = sess.stdin else {
            return Err(format!("会话 `{id}` 的 stdin 已关闭"));
        };
        stdin.write_all(data.as_bytes()).await.map_err(|err| {
            let msg = format!("向会话 `{id}` 写入 stdin 失败：{err}");
            log_cmd_error("session.write_failed", &sess.command, &msg, 0);
            msg
        })?;
        let _ = stdin.flush().await;
        let (running, exit_code) = sess.refresh_status();
        Ok(SessionResponse {
            ok: true,
            action: "write".to_owned(),
            session_id: Some(id),
            command: Some(sess.command.clone()),
            cwd: Some(sess.cwd.to_string_lossy().into_owned()),
            running,
            exit_code,
            ready: running,
            output: String::new(),
            truncated: false,
        })
    }

    async fn kill_session(&self, req: SessionRequest) -> Result<SessionResponse, String> {
        let id = require_session_id(&req)?;
        let mut removed = self
            .sessions
            .lock()
            .await
            .remove(&id)
            .ok_or_else(|| format!("未找到会话 `{id}`"))?;

        removed.stdin.take();
        #[cfg(windows)]
        if let Some(ref job) = removed.job {
            let _ = job.terminate();
        }
        let _ = removed.child.start_kill();
        let status = tokio::time::timeout(Duration::from_millis(500), removed.child.wait())
            .await
            .ok()
            .and_then(Result::ok);
        let exit_code = status.and_then(|s| s.code()).or(removed.cached_exit);
        let raw_bytes = removed
            .ring
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take_unread(false);
        let distilled = distill_output(&String::from_utf8_lossy(&raw_bytes), false);

        Ok(SessionResponse {
            ok: true,
            action: "kill".to_owned(),
            session_id: Some(id),
            command: Some(removed.command),
            cwd: Some(removed.cwd.to_string_lossy().into_owned()),
            running: false,
            exit_code,
            ready: false,
            output: distilled.text,
            truncated: distilled.truncated,
        })
    }

    async fn list_sessions(&self) -> SessionResponse {
        let mut map = self.sessions.lock().await;
        let mut lines = Vec::new();
        for sess in map.values_mut() {
            let (running, code) = sess.refresh_status();
            let age_s = sess.started_at.elapsed().as_secs();
            lines.push(format!(
                "{}\trunning={running}\texit={:?}\tage={age_s}s\tcwd={}\tcmd={}",
                sess.id,
                code,
                sess.cwd.display(),
                sess.command
            ));
        }
        lines.sort();
        SessionResponse {
            ok: true,
            action: "list".to_owned(),
            session_id: None,
            command: None,
            cwd: None,
            running: !lines.is_empty(),
            exit_code: Some(0),
            ready: true,
            output: if lines.is_empty() {
                "[当前无后台会话]\n".to_owned()
            } else {
                format!("{}\n", lines.join("\n"))
            },
            truncated: false,
        }
    }
}

fn require_session_id(req: &SessionRequest) -> Result<String, String> {
    req.session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| format!("session `{}` 必须指定 session_id", req.action))
}

fn prune_finished_sessions(map: &mut HashMap<String, ManagedSession>) {
    let mut dead_keys = Vec::new();
    for (k, sess) in map.iter_mut() {
        let (running, _) = sess.refresh_status();
        if !running && sess.started_at.elapsed() > Duration::from_secs(60) {
            dead_keys.push(k.clone());
        }
    }
    for k in dead_keys {
        map.remove(&k);
    }
}

fn spawn_pipe_pump<R>(mut reader: R, ring: Arc<StdMutex<RingState>>, notify: Arc<Notify>)
where
    R: AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let mut buf = vec![0u8; 8192];
        loop {
            match reader.read(&mut buf).await {
                Ok(0) | Err(_) => {
                    {
                        let mut guard = ring.lock().unwrap_or_else(|e| e.into_inner());
                        guard.closed_pipes = guard.closed_pipes.saturating_add(1);
                    }
                    notify.notify_waiters();
                    break;
                }
                Ok(n) => {
                    {
                        let mut guard = ring.lock().unwrap_or_else(|e| e.into_inner());
                        guard.append(&buf[..n]);
                    }
                    notify.notify_waiters();
                }
            }
        }
    });
}

async fn wait_until_ready(sess: &mut ManagedSession, spec: &str, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    if let Some(port_str) = spec.strip_prefix("port:")
        && let Ok(port) = port_str.trim().parse::<u16>()
    {
        while Instant::now() < deadline {
            if TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
                return true;
            }
            let (running, _) = sess.refresh_status();
            if !running {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        return false;
    }

    let compiled_re = Regex::new(spec).ok();
    loop {
        let matched = {
            let snap = sess
                .ring
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .snapshot_all();
            let text = String::from_utf8_lossy(&snap);
            match compiled_re {
                Some(ref re) => re.is_match(&text),
                None => text.contains(spec),
            }
        };
        if matched {
            return true;
        }
        let (running, _) = sess.refresh_status();
        let closed = sess
            .ring
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .closed_pipes;
        if !running && closed >= 2 {
            return false;
        }
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        let remain = deadline - now;
        let _ = tokio::time::timeout(
            remain.min(Duration::from_millis(100)),
            sess.notify.notified(),
        )
        .await;
    }
}
