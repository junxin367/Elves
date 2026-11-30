//! 官方 AGY TUI 额度采集：只发送 /usage，读取 statusLine JSON，不创建或接续对话。
use super::acp::EnvConfig;
use anyhow::{Context, bail, ensure};
use base64::Engine;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

const QUERY_TIMEOUT: Duration = Duration::from_secs(30);
// 用户要求自动查询且复用 TUI：前台每 60 秒读取，连续 3 分钟无读取则释放该实例的终端和进程。
const IDLE_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_OUTPUT: usize = 256 * 1024;
const SINK_ENV: &str = "ELVES_AGY_QUOTA_STATUS";

#[derive(Default)]
pub(super) struct Pool {
    monitors: tokio::sync::Mutex<HashMap<String, Monitor>>,
    closed: AtomicBool,
}

enum Request {
    Read(oneshot::Sender<anyhow::Result<Value>>),
    Stop,
}
struct Monitor {
    config: EnvConfig,
    scope: String,
    sender: mpsc::Sender<Request>,
    stop: Arc<AtomicBool>,
    alive: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}
struct WorkerAlive(Arc<AtomicBool>);
impl Drop for WorkerAlive {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
impl Drop for Monitor {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = self.sender.send(Request::Stop);
    }
}
impl Monitor {
    async fn close(mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = self.sender.send(Request::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = tokio::task::spawn_blocking(move || thread.join()).await;
        }
    }
}

impl Pool {
    pub(super) async fn read(&self, config: &EnvConfig, scope: &str) -> anyhow::Result<Value> {
        ensure!(!self.closed.load(Ordering::Acquire), "AGY 额度监控已关闭");
        let (reply, result) = oneshot::channel();
        {
            let mut monitors = self.monitors.lock().await;
            ensure!(!self.closed.load(Ordering::Acquire), "AGY 额度监控已关闭");
            let key = config.instance_id();
            let replace = monitors.get(&key).is_some_and(|m| {
                m.config != *config || m.scope != scope || !m.alive.load(Ordering::Acquire)
            });
            // 账号或 CLI 配置改变时先回收旧进程，旧回调不能被新账号复用。
            if replace && let Some(old) = monitors.remove(&key) {
                old.close().await;
            }
            monitors.retain(|_, m| m.alive.load(Ordering::Acquire));
            if !monitors.contains_key(&key) {
                monitors.insert(key.clone(), start(config.clone(), scope.to_owned())?);
            }
            monitors[&key]
                .sender
                .send(Request::Read(reply))
                .map_err(|_| anyhow::anyhow!("AGY 额度监控已退出，下一次刷新将重新启动"))?;
        }
        result.await.context("AGY 额度监控未返回结果")?
    }

    pub(super) async fn close(&self) {
        self.closed.store(true, Ordering::Release);
        let monitors = std::mem::take(&mut *self.monitors.lock().await);
        for monitor in monitors.values() {
            monitor.stop.store(true, Ordering::Release);
            let _ = monitor.sender.send(Request::Stop);
        }
        for (_, monitor) in monitors {
            monitor.close().await;
        }
    }
}

fn start(config: EnvConfig, scope: String) -> anyhow::Result<Monitor> {
    let runtime = tokio::runtime::Handle::current();
    let (sender, receiver) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));
    let alive = Arc::new(AtomicBool::new(true));
    let (worker_config, worker_stop, worker_alive) = (config.clone(), stop.clone(), alive.clone());
    let thread = std::thread::Builder::new()
        .name("agy-quota-tui".into())
        .spawn(move || {
            let _runtime = runtime.enter();
            let _alive = WorkerAlive(worker_alive);
            let mut terminal = None;
            while let Ok(Request::Read(reply)) = receiver.recv_timeout(IDLE_TIMEOUT) {
                if worker_stop.load(Ordering::Acquire) {
                    break;
                }
                let result = (|| {
                    if terminal.is_none() {
                        terminal = Some(Terminal::start(&worker_config)?);
                    }
                    terminal.as_mut().unwrap().query(&worker_stop)
                })();
                let failed = result.is_err();
                let _ = reply.send(result);
                if failed {
                    break;
                }
            }
            drop(terminal);
        })?;
    Ok(Monitor {
        config,
        scope,
        sender,
        stop,
        alive,
        thread: Some(thread),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_terminal_accepts_only_authenticated_idle_empty_sessions() {
        let valid = json!({"email":"fixture@example.test","agent_state":"idle",
            "conversation_id":"","quota":{"gemini-5h":{"remaining_fraction":0.5}}});
        assert!(validate_snapshot(&valid).is_ok());
        for (field, value) in [
            ("conversation_id", json!("a-real-user-conversation")),
            ("agent_state", json!("working")),
            ("tool_confirmation_pending", json!(true)),
            ("quota", Value::Null),
            ("email", Value::Null),
        ] {
            let mut invalid = valid.clone();
            invalid[field] = value;
            assert!(
                validate_snapshot(&invalid).is_err(),
                "{field} must stop this terminal"
            );
        }
    }
}

// 回调只写独立监控目录，不覆盖用户的 statusLine、Hooks、MCP 或原生会话文件。
// Windows 用 EncodedCommand，避免 agy/cmd/PowerShell 三层对路径引号的不同处理。
const WINDOWS_SINK: &str = r#"$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
$body=[Console]::In.ReadToEnd()
$path=$env:ELVES_AGY_QUOTA_STATUS
$tmp=$path+'.'+$PID
[IO.File]::WriteAllText($tmp,$body,[Text.UTF8Encoding]::new($false))
if([IO.File]::Exists($path)){[IO.File]::Replace($tmp,$path,[NullString]::Value)}else{
  try{[IO.File]::Move($tmp,$path)}catch{
    if([IO.File]::Exists($path)){[IO.File]::Replace($tmp,$path,[NullString]::Value)}else{throw}
  }
}
[Console]::Write('elves-quota')
"#;
const UNIX_SINK: &str = r#"umask 077; p="${ELVES_AGY_QUOTA_STATUS}.$$"; cat > "$p" && mv -f "$p" "$ELVES_AGY_QUOTA_STATUS"; printf elves-quota"#;

fn settings(windows: bool) -> String {
    let command = if windows {
        let bytes: Vec<_> = WINDOWS_SINK
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        format!(
            "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        )
    } else {
        UNIX_SINK.to_owned()
    };
    json!({"statusLine":{"type":"command","enabled":true,"command":command}}).to_string()
}

fn command(config: &EnvConfig, directory: &Path) -> anyhow::Result<CommandBuilder> {
    config.validate()?;
    let mut cmd;
    if config.is_local() {
        cmd = CommandBuilder::new(&config.executable);
        cmd.cwd(
            directories::BaseDirs::new()
                .context("无法确定 AGY 用户主目录")?
                .home_dir(),
        );
        cmd.env(SINK_ENV, directory.join("status.json"));
    } else {
        ensure!(cfg!(windows), "WSL Antigravity 实例需要 Windows WSL2");
        let name = directory
            .file_name()
            .context("AGY 监控目录无效")?
            .to_string_lossy();
        let linux_directory = format!("/tmp/{name}");
        cmd = CommandBuilder::new("wsl.exe");
        // 目标发行版、用户、Home 与登录环境必须一致；WSL 回调也在该环境运行，不借用宿主机的 CLI 或账号。
        cmd.args(["--distribution", &config.distribution, "--user", &config.user,
            "--cd", "~", "--exec", "/bin/bash", "-lc",
            r#"set -e; umask 077; mkdir -- "$1"; export ELVES_AGY_QUOTA_STATUS="$1/status.json"; shift; exec "$@""#,
            "--", &linux_directory, &config.executable]);
    }
    cmd.args(["--settings", &settings(cfg!(windows) && config.is_local())]);
    cmd.env("TERM", "xterm-256color");
    Ok(cmd)
}

struct Terminal {
    config: EnvConfig,
    child: Box<dyn Child + Send + Sync>,
    master: Option<Box<dyn MasterPty + Send>>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    output: Arc<Mutex<Vec<u8>>>,
    reader: Option<std::thread::JoinHandle<()>>,
    directory: tempfile::TempDir,
    ready: bool,
    #[cfg(windows)]
    job: ProcessJob,
}
impl Terminal {
    fn start(config: &EnvConfig) -> anyhow::Result<Self> {
        let builder = tempfile::Builder::new()
            .prefix("elves-agy-quota-")
            .to_owned();
        // WSL 目录由目标用户在启动脚本中创建；Windows 的 WSL 文件共享使用默认用户，
        // 不能用该共享创建或读取其他目标用户的私有回调。此本机 TempDir 只提供唯一目录名。
        let directory = builder.tempdir()?;
        // 用户要求全程无窗口：portable-pty 在 Windows 用 CreatePseudoConsole 创建无窗口控制台，
        // Unix 用 PTY；不可改成可见终端后隐藏，也不可用普通重定向管道替代 TTY。
        let pair = portable_pty::native_pty_system()
            .openpty(PtySize {
                rows: 40,
                cols: 160,
                pixel_width: 0,
                pixel_height: 0,
            })
            .context("无法创建 AGY 后台伪终端")?;
        let mut reader = pair.master.try_clone_reader()?;
        let writer = Arc::new(Mutex::new(pair.master.take_writer()?));
        let mut child = pair
            .slave
            .spawn_command(command(config, directory.path())?)
            .context("无法启动 AGY 后台 TUI")?;
        drop(pair.slave);
        #[cfg(windows)]
        let job = match ProcessJob::attach(child.as_raw_handle()) {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
        let output = Arc::new(Mutex::new(Vec::new()));
        let (sink, input) = (output.clone(), writer.clone());
        let pump = std::thread::Builder::new()
            .name("agy-quota-output".into())
            .spawn(move || {
                let mut chunk = [0; 8192];
                let mut tail = Vec::new();
                while let Ok(n) = reader.read(&mut chunk) {
                    if n == 0 {
                        break;
                    }
                    tail.extend_from_slice(&chunk[..n]);
                    // ConPTY 和部分 TUI 会查询光标位置，后台终端也必须响应，避免初始化卡住。
                    if tail.windows(4).any(|p| p == b"\x1b[6n") {
                        let _ = input.lock().unwrap().write_all(b"\x1b[1;1R");
                    }
                    if tail.len() > 3 {
                        tail.drain(..tail.len() - 3);
                    }
                    let mut bytes = sink.lock().unwrap();
                    bytes.extend_from_slice(&chunk[..n]);
                    if bytes.len() > MAX_OUTPUT {
                        let extra = bytes.len() - MAX_OUTPUT;
                        bytes.drain(..extra);
                    }
                }
            });
        let reader = match pump {
            Ok(reader) => reader,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error.into());
            }
        };
        Ok(Self {
            config: config.clone(),
            child,
            master: Some(pair.master),
            writer,
            output,
            reader: Some(reader),
            directory,
            ready: false,
            #[cfg(windows)]
            job,
        })
    }

    fn send(&self, input: &[u8]) -> anyhow::Result<()> {
        let mut writer = self.writer.lock().unwrap();
        writer.write_all(input)?;
        writer.flush()?;
        Ok(())
    }

    fn wsl_directory(&self) -> String {
        format!(
            "/tmp/{}",
            self.directory.path().file_name().unwrap().to_string_lossy()
        )
    }

    fn wsl_file_command(&self, script: &str, path: &str) -> Option<Vec<u8>> {
        let mut command =
            tokio::process::Command::from(elves_core::process::hidden_command("wsl.exe"));
        command.args([
            "--distribution",
            &self.config.distribution,
            "--user",
            &self.config.user,
            "--cd",
            "~",
            "--exec",
            "/bin/bash",
            "-lc",
            "exec \"$@\"",
            "--",
            "/bin/sh",
            "-c",
            script,
            "--",
            path,
        ]);
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        let output = tokio::runtime::Handle::current()
            .block_on(async {
                tokio::time::timeout(Duration::from_secs(2), command.output()).await
            })
            .ok()?
            .ok()?;
        (output.status.success() && output.stdout.len() <= MAX_OUTPUT + 256)
            .then_some(output.stdout)
    }

    fn snapshot(&self) -> Option<(Vec<u8>, Value, String)> {
        if !self.config.is_local() {
            // 只读自己创建的 statusLine 输出；登录和上游请求仍全部由同一官方 CLI 完成。
            let output = self.wsl_file_command(
                r#"test -f "$1" && test ! -L "$1" && test "$(stat -c %s -- "$1" 2>/dev/null)" -le 262144 || exit 1; stat -c %y -- "$1"; head -c 262145 -- "$1""#,
                &format!("{}/status.json", self.wsl_directory()),
            )?;
            let end = output.iter().position(|c| *c == b'\n')?;
            let modified = String::from_utf8(output[..end].to_vec()).ok()?;
            let bytes = output[end + 1..].to_vec();
            let value = serde_json::from_slice(&bytes).ok()?;
            return Some((bytes, value, modified));
        }
        let path = self.directory.path().join("status.json");
        let meta = path.symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > MAX_OUTPUT as u64 {
            return None;
        }
        let mut bytes = Vec::new();
        let file = std::fs::File::open(path).ok()?;
        let modified = format!("{:?}", file.metadata().ok()?.modified().ok()?);
        file.take(MAX_OUTPUT as u64 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > MAX_OUTPUT {
            return None;
        }
        let value = serde_json::from_slice(&bytes).ok()?;
        Some((bytes, value, modified))
    }

    fn check(&mut self, stop: &AtomicBool, deadline: Instant) -> anyhow::Result<()> {
        ensure!(!stop.load(Ordering::Acquire), "AGY 额度监控已停止");
        if let Some(status) = self.child.try_wait()? {
            bail!("AGY 后台 TUI 已退出（{status}）；需要支持 --settings 与 statusLine 的官方 CLI");
        }
        let output = self.output.lock().unwrap();
        let text = String::from_utf8_lossy(&output);
        ensure!(
            !text.contains("Statusline Error") && !text.contains("Statusline error:"),
            "AGY 官方 statusLine 回调执行失败，无法读取额度"
        );
        if self.ready {
            let lower = text.to_ascii_lowercase();
            ensure!(
                !lower.contains("error") && !lower.contains("failed"),
                "AGY 原生 TUI 在 /usage 查询期间报告错误；未发布旧回调，请在该实例 CLI 核对登录或网络"
            );
        }
        ensure!(
            Instant::now() < deadline,
            "AGY 后台 TUI 额度查询超时；未收到完整 /usage 与 statusLine 回执"
        );
        Ok(())
    }

    fn query(&mut self, stop: &AtomicBool) -> anyhow::Result<Value> {
        let deadline = Instant::now() + QUERY_TIMEOUT;
        if !self.ready {
            loop {
                if Instant::now() >= deadline {
                    // 初始化状态不是已退出证据，不能因尚未返回邮箱而清除已有账号和额度。
                    bail!(
                        "AGY TUI 初始化超时，未获得同一实例的登录账号及额度；请在所属实例 CLI 核对登录与网络"
                    );
                }
                self.check(stop, deadline)?;
                if let Some((_, value, _)) = self.snapshot() {
                    // 已登录 CLI 启动也会短暂经过 authenticating，必须等原生认证结束，
                    // 不能把初始化中的空邮箱误判为退出并清除原账号快照。
                    if value["agent_state"] == "idle" {
                        // 空闲的独立空 TUI 可以执行只读 /usage；首次回调可能尚无账号或 quota，
                        // 不能先等待查询结果再发查询。发布数据前仍必须验证官方账号与完整额度。
                        validate_idle_session(&value)?;
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(if self.config.is_local() {
                    50
                } else {
                    250
                }));
            }
            self.ready = true;
        }
        // 仅操作这个专用、无对话的终端。先关闭上次 /usage 或原生公告，再清空输入并执行固定官方命令。
        self.send(b"\x1b")?;
        std::thread::sleep(Duration::from_millis(150));
        self.output.lock().unwrap().clear();
        // 不删除正被回调原子替换的文件；用文件更新时间区分本次回调，避免删除与 Replace 竞争。
        let previous = self.snapshot().map(|(_, _, at)| at);
        self.send(b"\x15/usage\r")?;
        let mut last = Vec::new();
        let mut changed = Instant::now();
        let mut panel_at = None;
        loop {
            self.check(stop, deadline)?;
            if panel_at.is_none()
                && String::from_utf8_lossy(&self.output.lock().unwrap()).contains("Models & Quota")
            {
                panel_at = Some(Instant::now());
            }
            if let Some((bytes, value, modified)) = self.snapshot() {
                validate_idle_session(&value)?;
                if bytes != last {
                    last = bytes;
                    changed = Instant::now();
                }
                // 输入变化也会触发旧额度回调；必须等本次 /usage 面板完成且回调稳定后再发布。
                // 这里只用终端标题确认命令完成，额度数值全部来自官方 JSON，绝不解析进度条或屏幕百分比。
                if Some(modified) != previous
                    && panel_at.is_some_and(|at| at.elapsed() >= Duration::from_millis(500))
                    && changed.elapsed() >= Duration::from_millis(500)
                    && value["quota"].as_object().is_some_and(|q| !q.is_empty())
                {
                    validate_snapshot(&value)?;
                    return Ok(value);
                }
            }
            std::thread::sleep(Duration::from_millis(if self.config.is_local() {
                50
            } else {
                250
            }));
        }
    }
}

fn validate_idle_session(value: &Value) -> anyhow::Result<()> {
    ensure!(
        value["conversation_id"].as_str().is_some_and(str::is_empty)
            && value["agent_state"] == "idle"
            && value["tool_confirmation_pending"] != true,
        "AGY 额度专用 TUI 未确认空闲的空会话状态，已停止查询"
    );
    Ok(())
}

fn validate_snapshot(value: &Value) -> anyhow::Result<()> {
    validate_idle_session(value)?;
    if super::quota_identity::email(value["email"].as_str().unwrap_or("")).is_none() {
        return Err(super::error(
            401,
            "Antigravity 官方 CLI 未返回可确认的登录账号",
        ));
    }
    ensure!(
        value["quota"].as_object().is_some_and(|q| !q.is_empty()),
        "AGY 官方 statusLine 未提供额度字段"
    );
    Ok(())
}

impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = self.send(b"\x1b\x03\x03");
        #[cfg(unix)]
        if let Some(pid) = self.child.process_id() {
            // portable-pty 为子进程创建独立会话，只终止本监控拥有的进程组。
            unsafe {
                libc::kill(-(pid as i32), libc::SIGTERM);
            }
        }
        #[cfg(windows)]
        self.job.terminate();
        let _ = self.child.kill();
        let _ = self.child.wait();
        // reader 保持排空，直到关闭 ConPTY/PTY；反过来等待 reader 会造成 ClosePseudoConsole 死锁。
        drop(self.master.take());
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        if !self.config.is_local() {
            // 仅清理此监控生成的回调与临时替换文件，不递归删除，不触碰用户的原生配置或会话。
            let _ = self.wsl_file_command(
                r#"rm -f -- "$1/status.json" "$1"/status.json.*; rmdir -- "$1""#,
                &self.wsl_directory(),
            );
        }
    }
}

#[cfg(windows)]
struct ProcessJob(windows::Win32::Foundation::HANDLE);
#[cfg(windows)]
impl ProcessJob {
    fn attach(process: Option<std::os::windows::io::RawHandle>) -> anyhow::Result<Self> {
        use windows::Win32::{Foundation::HANDLE, System::JobObjects::*};
        let process = process.context("AGY 后台进程句柄不可用")?;
        unsafe {
            let job = Self(CreateJobObjectW(None, None)?);
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as _,
                std::mem::size_of_val(&limits) as u32,
            )?;
            AssignProcessToJobObject(job.0, HANDLE(process))?;
            Ok(job)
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
