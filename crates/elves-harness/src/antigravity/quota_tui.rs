//! 官方 AGY TUI 额度采集：只发送 /usage，读取 statusLine JSON，不创建或接续对话。
use super::acp::EnvConfig;
use anyhow::{Context, bail, ensure};
use base64::Engine;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

const QUERY_TIMEOUT: Duration = Duration::from_secs(30);
const TRUST_PROMPT_GRACE: Duration = Duration::from_secs(2);
const ONBOARDING_PROMPT_GRACE: Duration = Duration::from_millis(500);
// 用户要求自动查询且复用 TUI：前台每 60 秒读取，连续 3 分钟无读取则释放该实例的终端和进程。
const IDLE_TIMEOUT: Duration = Duration::from_secs(180);
// PTY 读线程收尾时限（rewind_tui 与 quota_tui 共用）：
// T1（2s）是 conhost 退出后等待读线程正常收到 EOF 的余量；
// T2（1s）是 Windows 下循环调用 CancelSynchronousIo 取消同步阻塞读的上限；
// Monitor::close 的超时（MONITOR_CLOSE_TIMEOUT）直接依赖这两个值。
pub(super) const PTY_READER_JOIN_TIMEOUT: Duration = Duration::from_secs(2);
pub(super) const PTY_READER_CANCEL_TIMEOUT: Duration = Duration::from_secs(1);
const PTY_READER_POLL_INTERVAL: Duration = Duration::from_millis(25);
// WSL 后台 TUI 收尾与临时目录清理超时（4s）：
// 同步终止并等待 WSL 内所属 `agy` 及其子进程彻底退出，避免 Windows 侧 `job.terminate()` 仅结束 `wsl.exe` 后
// Linux 侧 `agy` 仍短暂持有 `presence/*.lock` 导致多轮 `/rewind` 后重连报 409。
const WSL_CLEANUP_TIMEOUT: Duration = Duration::from_secs(4);
// Monitor::close 等待工作线程退出的总上限（10s）：
// 取值依据 = 读线程收尾上限（T1 2s + T2 1s = 3s）+ WSL 进程收尾与目录清理超时（4s）+ 进程退出与调度余量（3s）。
const MONITOR_CLOSE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_OUTPUT: usize = 256 * 1024;
const SINK_ENV: &str = "ELVES_AGY_QUOTA_STATUS";
/// 用户要求后台非交互命令全程无弹窗：官方 `agy` TUI 启动时默认按 15 分钟冷却以 `DETACHED_PROCESS`
/// 拉起 `--bg-updater`，后者再无 `CREATE_NO_WINDOW` 地执行 `agy.exe --version`，会在 Windows 11 下触发
/// Windows Terminal 弹窗及 `0x800700e8` 报错。实机反汇编确认仅当 `AGY_CLI_DISABLE_AUTO_UPDATE=true`
/// （精确匹配小写 `"true"`）时 `updater.triggerUpdateShared` 才会跳过后台更新。
pub(crate) const AGY_DISABLE_AUTO_UPDATE_ENV: &str = "AGY_CLI_DISABLE_AUTO_UPDATE";
pub(crate) const AGY_DISABLE_AUTO_UPDATE_VALUE: &str = "true";

#[derive(Default)]
pub(super) struct Pool {
    monitors: tokio::sync::Mutex<HashMap<String, Monitor>>,
    /// 跟踪已触发异步关闭的旧监控任务句柄：保证 `read`、`close_instance` 与 `Pool::close` 均可等待其彻底收尾，
    /// 既不阻塞 `quota-usage` 锁，也绝不发生新旧 PTY 进程重叠、`agy_update` 租约冲突或关机临时目录残留。
    closing: tokio::sync::Mutex<HashMap<String, tokio::task::JoinHandle<()>>>,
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
            let started = Instant::now();
            let join = tokio::task::spawn_blocking(move || thread.join());
            if tokio::time::timeout(MONITOR_CLOSE_TIMEOUT, join)
                .await
                .is_err()
            {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.quota_tui",
                    json!({
                        "instanceId": self.config.instance_id(),
                        "phase": "monitor_close",
                        "outcome": "timeout",
                        "elapsedMs": started.elapsed().as_millis() as u64,
                    }),
                );
            }
        }
    }
}

impl Pool {
    async fn wait_closing(&self, instance_id: &str) {
        let handle = self.closing.lock().await.remove(instance_id);
        if let Some(handle) = handle {
            let _ = handle.await;
        }
    }

    pub(super) async fn read(&self, config: &EnvConfig, scope: &str) -> anyhow::Result<Value> {
        const MAX_RETRIES: u8 = 2;
        let key = config.instance_id();
        self.wait_closing(&key).await;
        let mut retries = 0u8;
        loop {
            ensure!(!self.closed.load(Ordering::Acquire), "AGY 额度监控已关闭");
            // 账号、CLI 配置变化或任意监控已失活时，先统一移出并释放全局锁再逐一等待其退出，
            // 既避免阻塞其他实例，也避免在锁内 retain 时静默 detach 正在收尾的工作线程。
            let stale = {
                let mut monitors = self.monitors.lock().await;
                ensure!(!self.closed.load(Ordering::Acquire), "AGY 额度监控已关闭");
                let stale_keys: Vec<String> = monitors
                    .iter()
                    .filter(|(k, m)| {
                        !m.alive.load(Ordering::Acquire)
                            || (k.as_str() == key.as_str()
                                && (m.config != *config || m.scope != scope))
                    })
                    .map(|(k, _)| k.clone())
                    .collect();
                stale_keys
                    .into_iter()
                    .filter_map(|k| monitors.remove(&k))
                    .collect::<Vec<_>>()
            };
            for monitor in &stale {
                monitor.stop.store(true, Ordering::Release);
                let _ = monitor.sender.send(Request::Stop);
            }
            for old in stale {
                old.close().await;
            }
            let (reply, result) = oneshot::channel();
            let (monitor_alive, send_res) = {
                let mut monitors = self.monitors.lock().await;
                ensure!(!self.closed.load(Ordering::Acquire), "AGY 额度监控已关闭");
                if let Some(existing) = monitors.get(&key) {
                    let identity_changed = existing.config != *config || existing.scope != scope;
                    let dead = !existing.alive.load(Ordering::Acquire);
                    if identity_changed || dead {
                        // 不在第二段锁内直接 retain/detach；走有界重试回到第一段锁安全移出并在锁外 close/join。
                        if retries < MAX_RETRIES {
                            retries += 1;
                            continue;
                        }
                        if identity_changed {
                            bail!("AGY 额度监控身份已变更，下一次刷新将重新启动");
                        }
                        bail!("AGY 额度监控已退出，下一次刷新将重新启动");
                    }
                } else {
                    monitors.insert(key.clone(), start(config.clone(), scope.to_owned())?);
                }
                let monitor = &monitors[&key];
                (
                    monitor.alive.clone(),
                    monitor.sender.send(Request::Read(reply)),
                )
            };
            if send_res.is_err() {
                let dead = {
                    let mut monitors = self.monitors.lock().await;
                    if monitors
                        .get(&key)
                        .is_some_and(|m| Arc::ptr_eq(&m.alive, &monitor_alive))
                    {
                        monitors.remove(&key)
                    } else {
                        None
                    }
                };
                if let Some(dead) = dead {
                    dead.close().await;
                }
                // 遇监控刚退出导致的 send 失败时，安全重建一次 monitor。
                if retries < MAX_RETRIES && !self.closed.load(Ordering::Acquire) {
                    retries += 1;
                    continue;
                }
                bail!("AGY 额度监控已退出，下一次刷新将重新启动");
            }
            match result.await {
                Ok(outcome) => return outcome,
                Err(_) if retries < MAX_RETRIES && !self.closed.load(Ordering::Acquire) => {
                    // 临界窗口内工作线程因空闲超时退出导致未执行即断开通道时，释放锁外清理并重建一次。
                    let dead = {
                        let mut monitors = self.monitors.lock().await;
                        if monitors
                            .get(&key)
                            .is_some_and(|m| Arc::ptr_eq(&m.alive, &monitor_alive))
                        {
                            monitors.remove(&key)
                        } else {
                            None
                        }
                    };
                    if let Some(dead) = dead {
                        dead.close().await;
                    }
                    retries += 1;
                    continue;
                }
                Err(err) => return Err(err).context("AGY 额度监控未返回结果"),
            }
        }
    }

    /// 只关闭指定实例的额度监控，不影响池本身：下一次刷新会按需重建。
    /// 监控终端是长期存活的 agy 进程（页面可见时每分钟刷新，空闲 3 分钟才退出），会一直让 `agy update` 让路，
    /// 所以 `agy update` 前要先关掉它；它只是只读额度的辅助进程，重建不丢任何用户状态。
    pub(super) async fn close_instance(&self, instance_id: &str) {
        let monitor = self.monitors.lock().await.remove(instance_id);
        if let Some(monitor) = monitor {
            monitor.stop.store(true, Ordering::Release);
            let _ = monitor.sender.send(Request::Stop);
            monitor.close().await;
        }
        self.wait_closing(instance_id).await;
    }

    /// 立即将监控移出活跃池并通知退出，同时把后台收尾句柄登记到 `self.closing`：
    /// 不阻塞当前 `quota-usage` 锁，但后续同实例 `read`、`close_instance`（含 `agy update`）或 `Pool::close` 都会等待其彻底收尾。
    pub(super) async fn close_instance_detached(&self, instance_id: &str) {
        let monitor = self.monitors.lock().await.remove(instance_id);
        if let Some(monitor) = monitor {
            monitor.stop.store(true, Ordering::Release);
            let _ = monitor.sender.send(Request::Stop);
            let mut closing = self.closing.lock().await;
            let prev = closing.remove(instance_id);
            let handle = tokio::spawn(async move {
                if let Some(prev) = prev {
                    let _ = prev.await;
                }
                monitor.close().await;
            });
            closing.insert(instance_id.to_owned(), handle);
        }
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
        let closing = std::mem::take(&mut *self.closing.lock().await);
        for (_, handle) in closing {
            let _ = handle.await;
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
            let alive_flag = worker_alive.clone();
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
                if failed {
                    // 失败退出前先将 alive 置为 false 再回传结果，避免紧随其后的请求向即将退出的通道投递任务。
                    alive_flag.store(false, Ordering::Release);
                }
                let _ = reply.send(result);
                if failed {
                    break;
                }
            }
            // 跳出循环（含空闲超时或收到停止）后立即标记失活并关闭接收端，再销毁终端（WSL 清理可耗时 2 秒），
            // 消除销毁窗口期内新请求向已停止消费的通道投递导致丢请求的竞态。
            alive_flag.store(false, Ordering::Release);
            drop(receiver);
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

    /// 造一个只登记 agy 进程、收到停止请求才退出的监控，模拟真实监控终端对更新的挡路。
    fn fake_monitor(config: &EnvConfig) -> Monitor {
        let lease = super::super::agy_update::lease_helper(config);
        let (sender, receiver) = mpsc::channel();
        let alive = Arc::new(AtomicBool::new(true));
        let thread_alive = alive.clone();
        let thread = std::thread::spawn(move || {
            let _lease = lease;
            let _alive = WorkerAlive(thread_alive);
            while let Ok(request) = receiver.recv() {
                if matches!(request, Request::Stop) {
                    break;
                }
            }
        });
        Monitor {
            config: config.clone(),
            scope: String::new(),
            sender,
            stop: Arc::new(AtomicBool::new(false)),
            alive,
            thread: Some(thread),
        }
    }

    #[tokio::test]
    async fn close_instance_releases_only_that_instances_update_lease() {
        let target = EnvConfig {
            distribution: "quota-close-target".into(),
            user: "tester".into(),
            executable: "/home/tester/.local/bin/agy".into(),
        };
        let other = EnvConfig {
            distribution: "quota-close-other".into(),
            ..target.clone()
        };
        let pool = Pool::default();
        pool.monitors
            .lock()
            .await
            .insert(target.instance_id(), fake_monitor(&target));
        pool.monitors
            .lock()
            .await
            .insert(other.instance_id(), fake_monitor(&other));
        assert!(
            super::super::agy_update::in_use(&target),
            "额度监控登记着 agy 进程，更新会让路"
        );

        pool.close_instance(&target.instance_id()).await;

        assert!(
            !super::super::agy_update::in_use(&target),
            "关闭后该实例可以更新"
        );
        assert!(
            super::super::agy_update::in_use(&other),
            "其他实例的监控不受影响"
        );
        assert!(
            !pool.closed.load(Ordering::Acquire),
            "不是整体关闭，池仍然可用"
        );
        // 重复关闭、关闭不存在的实例都不能出错。
        pool.close_instance(&target.instance_id()).await;
        pool.close_instance("antigravity:wsl:never-created").await;
        pool.close().await;
        assert!(!super::super::agy_update::in_use(&other));
    }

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

    #[test]
    fn panel_title_detector_handles_plain_and_ansi_split_output() {
        assert!(contains_panel_title(b"header Models & Quota footer"));
        assert!(contains_panel_title(
            b"\x1b[1;37mModels\x1b[0m \x1b[38;5;244m&\x1b[0m \x1b]0;title\x07Quota"
        ));
        // ConPTY 差分渲染常用光标位移 CSI（C/H/f/G）替代空格，不得因拼成 "Models&Quota" 误判失败。
        assert!(contains_panel_title(
            b"\x1b[1;37mModels\x1b[1C&\x1b[1CQuota\x1b[0m"
        ));
        assert!(contains_panel_title(b"Models\x1b[2;10H&\x1b[2;12HQuota"));
        assert!(contains_panel_title(b"Models\x1b[10G&\x1b[12GQuota"));
        assert!(contains_panel_title(b"Models\x1b[3;8f & \x1b[3;12fQuota"));
        assert!(!contains_panel_title(b"\x1b[31mOther Panel\x1b[0m"));
        assert!(!contains_panel_title(b"Models Quota"));
    }

    #[test]
    fn workspace_trust_prompt_detector_handles_plain_and_ansi_split_output() {
        assert!(contains_workspace_trust_prompt(
            b"Do you trust the contents of this project?\n> Yes, I trust this folder"
        ));
        assert!(contains_workspace_trust_prompt(
            b"\x1b[1mDo\x1b[1Cyou\x1b[1Ctrust\x1b[0m the contents of this project?"
        ));
        assert!(contains_workspace_trust_prompt(
            b"\x1b[36m>\x1b[0m Yes,\x1b[1CI\x1b[1Ctrust this folder"
        ));
        assert!(!contains_workspace_trust_prompt(
            b"Models & Quota\nGemini Models 80%"
        ));
    }

    #[test]
    fn quota_command_uses_isolated_trusted_temp_workspace_for_local_and_wsl() {
        let dir = tempfile::Builder::new()
            .prefix("elves-agy-quota-")
            .tempdir()
            .unwrap();
        let fake_exe = dir.path().join("fake-agy.exe");
        std::fs::write(&fake_exe, b"").unwrap();
        let local_cfg = EnvConfig {
            executable: fake_exe.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let local_cmd = command(&local_cfg, dir.path()).unwrap();
        let expected_ws = normalize_trusted_workspace_path(
            &std::fs::canonicalize(dir.path().join("workspace")).unwrap(),
        );
        assert!(dir.path().join("workspace").is_dir());
        assert_eq!(
            local_cmd.get_cwd().map(Path::new),
            Some(expected_ws.as_path())
        );
        let argv: Vec<String> = local_cmd
            .get_argv()
            .iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        let settings_idx = argv.iter().position(|a| a == "--settings").unwrap();
        let parsed: Value = serde_json::from_str(&argv[settings_idx + 1]).unwrap();
        assert_eq!(parsed["statusLine"]["enabled"], true);
        assert!(
            !parsed["statusLine"]["command"]
                .as_str()
                .unwrap_or("")
                .contains('"'),
            "Windows statusLine 回调严禁包含双引号（Go exec.Command cmd /c 会转义为 \\\" 导致必败）: {parsed}"
        );
        assert_eq!(
            local_cmd.get_env(AGY_DISABLE_AUTO_UPDATE_ENV),
            Some(std::ffi::OsStr::new(AGY_DISABLE_AUTO_UPDATE_VALUE)),
            "本机后台额度 TUI 必须显式设置 AGY_CLI_DISABLE_AUTO_UPDATE=true 阻断 --bg-updater 弹窗"
        );
        assert_eq!(parsed["editorMode"], "default");
        assert_eq!(parsed["showFeedbackSurvey"], false);
        assert_eq!(
            parsed["trustedWorkspaces"],
            json!([expected_ws.to_string_lossy()])
        );

        #[cfg(windows)]
        {
            let wsl_cfg = EnvConfig {
                distribution: "Ubuntu".into(),
                user: "dev".into(),
                executable: "/usr/local/bin/agy".into(),
            };
            let wsl_cmd = command(&wsl_cfg, dir.path()).unwrap();
            let wsl_argv: Vec<String> = wsl_cmd
                .get_argv()
                .iter()
                .map(|s| s.to_string_lossy().into_owned())
                .collect();
            let linux_dir = wsl_temp_directory(dir.path()).unwrap();
            let linux_ws = format!("{linux_dir}/workspace");
            assert!(
                wsl_argv
                    .windows(2)
                    .any(|pair| pair[0] == "--cd" && pair[1] == "~"),
                "WSL 启动须保持 --cd ~ 继承登录环境，再在脚本内切入空白工作区: {wsl_argv:?}"
            );
            assert!(
                wsl_argv
                    .iter()
                    .any(|arg| arg.contains(r#"mkdir -- "$1/workspace""#)
                        && arg.contains(r#"cd -- "$1/workspace""#)
                        && arg.contains("export AGY_CLI_DISABLE_AUTO_UPDATE=true;")),
                "WSL 启动脚本须创建并切入隔离空白 workspace 子目录并禁用自动更新: {wsl_argv:?}"
            );
            let wsl_settings_idx = wsl_argv.iter().position(|a| a == "--settings").unwrap();
            let wsl_parsed: Value = serde_json::from_str(&wsl_argv[wsl_settings_idx + 1]).unwrap();
            assert_eq!(wsl_parsed["trustedWorkspaces"], json!([linux_ws]));
            assert_eq!(wsl_parsed["editorMode"], "default");
            assert_eq!(wsl_parsed["showFeedbackSurvey"], false);
        }
    }

    #[cfg(windows)]
    #[test]
    fn normalize_trusted_workspace_path_strips_windows_verbatim_prefix() {
        assert_eq!(
            normalize_trusted_workspace_path(Path::new(r"\\?\C:\Users\dev\Temp\ws")),
            PathBuf::from(r"C:\Users\dev\Temp\ws")
        );
        assert_eq!(
            normalize_trusted_workspace_path(Path::new(r"\\?\UNC\server\share\ws")),
            PathBuf::from(r"\\server\share\ws")
        );
        assert_eq!(
            normalize_trusted_workspace_path(Path::new(r"\\?\unc\server\share\ws")),
            PathBuf::from(r"\\server\share\ws")
        );
        assert_eq!(
            normalize_trusted_workspace_path(Path::new(
                r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\ws"
            )),
            PathBuf::from(r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\ws")
        );
        assert_eq!(
            normalize_trusted_workspace_path(Path::new(r"C:\Users\dev\Temp\ws")),
            PathBuf::from(r"C:\Users\dev\Temp\ws")
        );
    }

    #[test]
    fn prepare_local_workspace_rejects_preexisting_directory() {
        let dir = tempfile::Builder::new()
            .prefix("elves-agy-quota-")
            .tempdir()
            .unwrap();
        let first = prepare_local_workspace(dir.path()).unwrap();
        assert!(first.is_dir());
        assert!(prepare_local_workspace(dir.path()).is_err());
    }

    #[test]
    fn wsl_temp_dir_cleanup_guard_tracks_wsl_path_and_disarms_on_success() {
        let dir = tempfile::Builder::new()
            .prefix("elves-agy-quota-")
            .tempdir()
            .unwrap();
        let local_cfg = EnvConfig::default();
        let local_guard = WslTempDirCleanup::new(&local_cfg, dir.path());
        assert!(local_guard.linux_directory.is_none());

        let wsl_cfg = EnvConfig {
            distribution: "Ubuntu".into(),
            user: "dev".into(),
            executable: "/usr/local/bin/agy".into(),
        };
        let mut wsl_guard = WslTempDirCleanup::new(&wsl_cfg, dir.path());
        assert_eq!(
            wsl_guard.linux_directory.as_deref(),
            wsl_temp_directory(dir.path()).as_deref()
        );
        wsl_guard.disarm();
        assert!(wsl_guard.linux_directory.is_none());
    }

    #[tokio::test]
    async fn pool_read_releases_lock_before_closing_old_monitor_and_rebuilds_on_disconnect() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = EnvConfig {
            executable: dir
                .path()
                .join("missing-agy-for-pool-test.exe")
                .to_string_lossy()
                .into_owned(),
            ..Default::default()
        };
        let pool = Arc::new(Pool::default());

        // 1. 放入一个关闭耗时 150ms 的旧监控（scope = "old"）；触发替换为 "new" 时，
        //    Pool::read 必须先释放 monitors 全局锁再等待旧监控退出，不能阻塞其他实例访问锁。
        let (tx, rx) = mpsc::channel::<Request>();
        let stop = Arc::new(AtomicBool::new(false));
        let alive = Arc::new(AtomicBool::new(true));
        let (closing_tx, closing_rx) = oneshot::channel();
        let thread = std::thread::spawn(move || {
            let _ = rx.recv();
            let _ = closing_tx.send(());
            std::thread::sleep(Duration::from_millis(150));
        });
        pool.monitors.lock().await.insert(
            cfg.instance_id(),
            Monitor {
                config: cfg.clone(),
                scope: "old".into(),
                sender: tx,
                stop,
                alive,
                thread: Some(thread),
            },
        );
        let reader = {
            let pool = pool.clone();
            let cfg = cfg.clone();
            tokio::spawn(async move { pool.read(&cfg, "new").await })
        };
        closing_rx.await.unwrap();
        // 旧监控仍在 150ms 退出等待期间，全局 monitors 锁必须已经释放，可立即获取。
        let lock_res = tokio::time::timeout(Duration::from_millis(50), pool.monitors.lock()).await;
        assert!(
            lock_res.is_ok(),
            "old.close().await 期间不得持有 self.monitors 全局锁"
        );
        drop(lock_res);
        // 重建后的新监控指向不存在的可执行文件，会返回启动错误（而非通道断开错）。
        let err = reader.await.unwrap().unwrap_err();
        assert!(
            !err.to_string().contains("未返回结果"),
            "替换旧监控后应启动新监控并返回实际错误: {err:#}"
        );

        // 2. 模拟临界窗口：监控 alive 仍为 true，但接收端在未回传结果前断开（触发 RecvError），
        //    Pool::read 必须清理旧监控并安全重建一次。
        let (tx2, rx2) = mpsc::channel::<Request>();
        let stop2 = Arc::new(AtomicBool::new(false));
        let alive2 = Arc::new(AtomicBool::new(true));
        let alive2_worker = alive2.clone();
        let thread2 = std::thread::spawn(move || {
            let req = rx2.recv();
            alive2_worker.store(false, Ordering::Release);
            drop(req); // 模拟未执行即退出导致 oneshot::RecvError
            drop(rx2);
        });
        pool.monitors.lock().await.insert(
            cfg.instance_id(),
            Monitor {
                config: cfg.clone(),
                scope: "rebuild".into(),
                sender: tx2,
                stop: stop2,
                alive: alive2,
                thread: Some(thread2),
            },
        );
        let rebuilt_err = pool.read(&cfg, "rebuild").await.unwrap_err();
        assert!(
            rebuilt_err.to_string().contains("无法启动 AGY 后台 TUI"),
            "首次 RecvError 后应安全重建一次 monitor 并尝试启动终端: {rebuilt_err:#}"
        );

        // 3. 模拟临界窗口：监控 alive 仍为 true 但 receiver 已提前关闭（触发 send 失败），
        //    Pool::read 必须移除死 monitor 并安全重建一次。
        let (tx3, rx3) = mpsc::channel::<Request>();
        drop(rx3);
        pool.monitors.lock().await.insert(
            cfg.instance_id(),
            Monitor {
                config: cfg.clone(),
                scope: "send-rebuild".into(),
                sender: tx3,
                stop: Arc::new(AtomicBool::new(false)),
                alive: Arc::new(AtomicBool::new(true)),
                thread: None,
            },
        );
        let send_rebuilt_err = pool.read(&cfg, "send-rebuild").await.unwrap_err();
        assert!(
            send_rebuilt_err
                .to_string()
                .contains("无法启动 AGY 后台 TUI"),
            "首次 send 失败后应安全重建一次 monitor 并尝试启动终端: {send_rebuilt_err:#}"
        );

        pool.close().await;
    }

    #[tokio::test]
    async fn pool_read_closes_dead_monitors_outside_lock_without_detaching() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = EnvConfig {
            executable: dir
                .path()
                .join("missing-agy-for-pool-dead-test.exe")
                .to_string_lossy()
                .into_owned(),
            ..Default::default()
        };
        let pool = Arc::new(Pool::default());

        // 1. 放入另一个实例的已失活监控（alive=false）且其工作线程仍在收尾，以及本实例存活监控；
        //    Pool::read 必须在释放全局锁后完整 join 回收该失活监控，而不能在锁内 retain 静默 detach。
        let (other_tx, other_rx) = mpsc::channel::<Request>();
        let other_finished = Arc::new(AtomicBool::new(false));
        let other_finished_worker = other_finished.clone();
        let (other_closing_tx, other_closing_rx) = oneshot::channel();
        let other_thread = std::thread::spawn(move || {
            let _ = other_rx.recv();
            let _ = other_closing_tx.send(());
            std::thread::sleep(Duration::from_millis(120));
            other_finished_worker.store(true, Ordering::Release);
        });

        let (ok_tx, ok_rx) = mpsc::channel::<Request>();
        let ok_alive = Arc::new(AtomicBool::new(true));
        let ok_stop = Arc::new(AtomicBool::new(false));
        let ok_thread = std::thread::spawn(move || {
            while let Ok(Request::Read(reply)) = ok_rx.recv() {
                let _ = reply.send(Ok(json!({"ok": true})));
            }
        });

        {
            let mut monitors = pool.monitors.lock().await;
            monitors.insert(
                "other-dead-instance".into(),
                Monitor {
                    config: cfg.clone(),
                    scope: "other".into(),
                    sender: other_tx,
                    stop: Arc::new(AtomicBool::new(true)),
                    alive: Arc::new(AtomicBool::new(false)),
                    thread: Some(other_thread),
                },
            );
            monitors.insert(
                cfg.instance_id(),
                Monitor {
                    config: cfg.clone(),
                    scope: "ok".into(),
                    sender: ok_tx,
                    stop: ok_stop,
                    alive: ok_alive,
                    thread: Some(ok_thread),
                },
            );
        }

        let reader = {
            let pool = pool.clone();
            let cfg = cfg.clone();
            tokio::spawn(async move { pool.read(&cfg, "ok").await })
        };
        other_closing_rx.await.unwrap();
        // 失活监控仍在锁外 join 等待期间，全局 monitors 锁必须已释放。
        let lock_res = tokio::time::timeout(Duration::from_millis(40), pool.monitors.lock()).await;
        assert!(
            lock_res.is_ok(),
            "锁外回收失活监控期间不得持有 self.monitors 全局锁"
        );
        drop(lock_res);

        let value = reader.await.unwrap().unwrap();
        assert_eq!(value, json!({"ok": true}));
        assert!(
            other_finished.load(Ordering::Acquire),
            "失活监控的工作线程必须被 close().await 完整 join，不得静默 detach"
        );
        assert!(
            !pool
                .monitors
                .lock()
                .await
                .contains_key("other-dead-instance")
        );
        if let Some(old_ok) = pool.monitors.lock().await.remove(&cfg.instance_id()) {
            old_ok.close().await;
        }

        // 2. 模拟两段锁之间本 key 监控变为 !alive：第一段锁回收另一失活监控期间将目标监控标为 !alive，
        //    第二段锁不得 detach，必须走有界重试回到第一段锁安全 close/join 旧线程后再重建。
        let target_alive = Arc::new(AtomicBool::new(true));
        let target_old_finished = Arc::new(AtomicBool::new(false));
        let target_old_finished_worker = target_old_finished.clone();
        let (target_tx, target_rx) = mpsc::channel::<Request>();
        let target_thread = std::thread::spawn(move || {
            let _ = target_rx.recv();
            std::thread::sleep(Duration::from_millis(60));
            target_old_finished_worker.store(true, Ordering::Release);
        });

        let (trigger_tx, trigger_rx) = mpsc::channel::<Request>();
        let flip_alive = target_alive.clone();
        let trigger_thread = std::thread::spawn(move || {
            let _ = trigger_rx.recv();
            // 在第一段锁释放后的 close().await 阶段把目标 key 翻为 !alive，迫使第二段锁命中 dead 分支。
            flip_alive.store(false, Ordering::Release);
        });

        {
            let mut monitors = pool.monitors.lock().await;
            monitors.insert(
                "flip-trigger".into(),
                Monitor {
                    config: cfg.clone(),
                    scope: "trigger".into(),
                    sender: trigger_tx,
                    stop: Arc::new(AtomicBool::new(true)),
                    alive: Arc::new(AtomicBool::new(false)),
                    thread: Some(trigger_thread),
                },
            );
            monitors.insert(
                cfg.instance_id(),
                Monitor {
                    config: cfg.clone(),
                    scope: "target".into(),
                    sender: target_tx,
                    stop: Arc::new(AtomicBool::new(false)),
                    alive: target_alive,
                    thread: Some(target_thread),
                },
            );
        }

        let err = pool.read(&cfg, "target").await.unwrap_err();
        assert!(
            target_old_finished.load(Ordering::Acquire),
            "第二段锁发现本 key 失活后必须回到第一段锁安全 join 旧线程再重建"
        );
        assert!(
            err.to_string().contains("无法启动 AGY 后台 TUI"),
            "安全关闭旧监控后应重建新监控并返回实际启动错误: {err:#}"
        );

        pool.close().await;
    }

    #[cfg(windows)]
    #[test]
    fn join_pty_reader_bounded_cancels_blocked_sync_pipe_read_on_windows() {
        use std::ffi::c_void;
        use std::os::windows::io::{FromRawHandle, OwnedHandle};

        #[repr(C)]
        struct SecurityAttributes {
            n_length: u32,
            lp_security_descriptor: *mut c_void,
            b_inherit_handle: i32,
        }

        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn CreatePipe(
                h_read_pipe: *mut *mut c_void,
                h_write_pipe: *mut *mut c_void,
                lp_pipe_attributes: *mut SecurityAttributes,
                n_size: u32,
            ) -> i32;
        }

        // 与 portable-pty（filedescriptor::Pipe）一致的同步匿名管道；禁止使用 std::io::pipe（Windows 上可能走重叠 I/O）。
        let mut sa = SecurityAttributes {
            n_length: std::mem::size_of::<SecurityAttributes>() as u32,
            lp_security_descriptor: std::ptr::null_mut(),
            b_inherit_handle: 0,
        };
        let (mut raw_read, mut raw_write) = (std::ptr::null_mut(), std::ptr::null_mut());
        let ok = unsafe { CreatePipe(&mut raw_read, &mut raw_write, &mut sa, 0) };
        assert_ne!(ok, 0, "CreatePipe 应成功创建同步匿名管道");
        let mut read_file = unsafe { std::fs::File::from_raw_handle(raw_read) };
        // 保持写端打开，模拟并发子进程继承写端导致 ReadFile 收不到 EOF。
        let _keep_write_open = unsafe { OwnedHandle::from_raw_handle(raw_write) };

        let started_read = Arc::new(AtomicBool::new(false));
        let reader_exited = Arc::new(AtomicBool::new(false));
        let started_clone = started_read.clone();
        let exited_clone = reader_exited.clone();
        let reader = std::thread::Builder::new()
            .name("test-pty-reader-cancel".into())
            .spawn(move || {
                let mut buf = [0u8; 64];
                started_clone.store(true, Ordering::Release);
                while let Ok(n) = read_file.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                }
                exited_clone.store(true, Ordering::Release);
            })
            .unwrap();

        while !started_read.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(5));
        }
        std::thread::sleep(Duration::from_millis(30));

        let begin = Instant::now();
        let outcome = join_pty_reader_bounded(reader);
        let elapsed = begin.elapsed();
        assert_eq!(outcome, ReaderShutdownOutcome::ReaderCancelled);
        assert!(
            reader_exited.load(Ordering::Acquire),
            "CancelSynchronousIo 生效后读线程必须已结束"
        );
        assert!(
            elapsed
                <= PTY_READER_JOIN_TIMEOUT + PTY_READER_CANCEL_TIMEOUT + Duration::from_millis(500),
            "收尾辅助必须在 T1+T2+0.5s 内返回，实际耗时={elapsed:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn join_pty_reader_bounded_abandons_blocked_pipe_read_on_non_windows() {
        use std::os::fd::FromRawFd;

        let mut fds = [0; 2];
        let rc = unsafe { libc::pipe(fds.as_mut_ptr()) };
        assert_eq!(rc, 0, "libc::pipe 应成功创建管道");
        let mut read_file = unsafe { std::fs::File::from_raw_fd(fds[0]) };
        let write_file = unsafe { std::fs::File::from_raw_fd(fds[1]) };

        let started_read = Arc::new(AtomicBool::new(false));
        let started_clone = started_read.clone();
        let reader = std::thread::Builder::new()
            .name("test-pty-reader-abandon".into())
            .spawn(move || {
                let mut buf = [0u8; 64];
                started_clone.store(true, Ordering::Release);
                while let Ok(n) = read_file.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                }
            })
            .unwrap();

        while !started_read.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(5));
        }
        std::thread::sleep(Duration::from_millis(30));

        let begin = Instant::now();
        let outcome = join_pty_reader_bounded(reader);
        let elapsed = begin.elapsed();
        drop(write_file);
        assert_eq!(outcome, ReaderShutdownOutcome::ReaderAbandoned);
        assert!(
            elapsed <= PTY_READER_JOIN_TIMEOUT + Duration::from_millis(500),
            "非 Windows 收尾辅助必须在 T1+0.5s 内放弃等待返回，实际耗时={elapsed:?}"
        );
    }

    #[test]
    fn join_pty_reader_bounded_returns_joined_when_reader_exits_promptly() {
        let reader = std::thread::spawn(|| {});
        let outcome = join_pty_reader_bounded(reader);
        assert_eq!(outcome, ReaderShutdownOutcome::Joined);
    }

    #[test]
    fn wsl_cleanup_script_matches_only_session_temp_markers_and_reaps_pid() {
        assert!(WSL_CLEANUP_SCRIPT.contains("ELVES_AGY_REWIND_DIR="));
        assert!(WSL_CLEANUP_SCRIPT.contains("ELVES_AGY_QUOTA_STATUS="));
        assert!(WSL_CLEANUP_SCRIPT.contains("signal.SIGTERM"));
        assert!(WSL_CLEANUP_SCRIPT.contains("signal.SIGKILL"));
        assert!(WSL_CLEANUP_SCRIPT.contains("$1/pid"));
        assert!(WSL_CLEANUP_SCRIPT.contains("rmdir -- \"$1\""));
        assert!(
            MONITOR_CLOSE_TIMEOUT
                >= PTY_READER_JOIN_TIMEOUT + PTY_READER_CANCEL_TIMEOUT + WSL_CLEANUP_TIMEOUT
        );
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "手工运行：Windows ConPTY + 并发 hidden_command 15 次复现，验证 join_pty_reader_bounded 15/15 在 T1+T2 内收尾"]
    fn windows_conpty_concurrent_spawn_15x_repro_finishes_within_bounds() {
        let log_dir = tempfile::tempdir().expect("创建临时日志目录");
        let log_path = log_dir.path().join("conpty-repro.log");
        let logger = elves_core::diagnostic_log::DiagnosticLogger::with_path(log_path.clone());

        let stop = Arc::new(AtomicBool::new(false));
        let children: Arc<Mutex<Vec<std::process::Child>>> = Arc::new(Mutex::new(Vec::new()));
        let stop_spawn = stop.clone();
        let children_spawn = children.clone();
        let spawner = std::thread::spawn(move || {
            while !stop_spawn.load(Ordering::Acquire) {
                if let Ok(child) = crate::process::hidden_command("python")
                    .args(["-c", "import time; time.sleep(6)"])
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
                {
                    children_spawn
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(child);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        });
        std::thread::sleep(Duration::from_millis(50));

        let bound = PTY_READER_JOIN_TIMEOUT + PTY_READER_CANCEL_TIMEOUT;
        let mut within_bounds = 0usize;
        let mut cancelled = 0usize;
        let mut abandoned = 0usize;
        let mut joined = 0usize;
        let mut max_elapsed_ms = 0u64;
        let mut first_cancel_elapsed_ms: Option<u64> = None;

        for _ in 0..15 {
            let pair = portable_pty::native_pty_system()
                .openpty(PtySize {
                    rows: 40,
                    cols: 160,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .expect("openpty 应成功");
            let mut reader = pair.master.try_clone_reader().expect("clone reader");
            let writer = pair.master.take_writer().expect("take writer");
            drop(pair.slave);
            let reader_handle = std::thread::Builder::new()
                .name("repro-conpty-reader".into())
                .spawn(move || {
                    let mut chunk = [0u8; 4096];
                    while let Ok(n) = reader.read(&mut chunk) {
                        if n == 0 {
                            break;
                        }
                    }
                })
                .expect("spawn reader");
            std::thread::sleep(Duration::from_millis(15));
            drop(pair.master);
            drop(writer);
            let started = Instant::now();
            let outcome = join_pty_reader_bounded(reader_handle);
            let elapsed = started.elapsed();
            let elapsed_ms = elapsed.as_millis() as u64;
            max_elapsed_ms = max_elapsed_ms.max(elapsed_ms);
            if elapsed <= bound {
                within_bounds += 1;
            }
            log_quota_tui_teardown_to(&logger, "antigravity:local", outcome, elapsed);
            match outcome {
                ReaderShutdownOutcome::Joined => joined += 1,
                ReaderShutdownOutcome::ReaderCancelled => {
                    cancelled += 1;
                    if first_cancel_elapsed_ms.is_none() {
                        first_cancel_elapsed_ms = Some(elapsed_ms);
                    }
                }
                ReaderShutdownOutcome::ReaderAbandoned => abandoned += 1,
            }
        }

        stop.store(true, Ordering::Release);
        let _ = spawner.join();
        for mut child in children.lock().unwrap_or_else(|e| e.into_inner()).drain(..) {
            let _ = child.kill();
            let _ = child.wait();
        }

        std::thread::sleep(Duration::from_millis(350));
        let cancel_log_sample = std::fs::read_to_string(&log_path).ok().and_then(|text| {
            text.lines()
                .find(|line| line.contains("\"readerCancelled\""))
                .map(str::to_owned)
        });

        println!(
            "WINDOWS_CONPTY_REPRO within_bounds={within_bounds}/15 joined={joined} cancelled={cancelled} abandoned={abandoned} max_elapsed_ms={max_elapsed_ms} first_cancel_elapsed_ms={first_cancel_elapsed_ms:?}"
        );
        if let Some(sample) = &cancel_log_sample {
            println!("CANCEL_LOG_SAMPLE={sample}");
        }
        assert_eq!(
            within_bounds, 15,
            "15 次 ConPTY 并发复现必须全部在 T1+T2 内收尾"
        );
        assert_eq!(
            abandoned, 0,
            "Windows CancelSynchronousIo 应能取消阻塞读线程而不必放弃"
        );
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

fn settings_with_sink(windows: bool, trusted_workspace: &str) -> (String, Option<PathBuf>) {
    let (command, prepend_path_dir) = if windows {
        if let Some(native) = super::rewind_tui::native_windows_sink_command("quota", None) {
            (native.command, native.prepend_path_dir)
        } else {
            let bytes: Vec<_> = WINDOWS_SINK
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect();
            (
                format!(
                    "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {}",
                    base64::engine::general_purpose::STANDARD.encode(bytes)
                ),
                None,
            )
        }
    } else {
        (UNIX_SINK.to_owned(), None)
    };
    let raw = json!({
        "statusLine": {"type": "command", "enabled": true, "command": command},
        // 仅对本次监控自建的空白临时工作区声明会话级信任（不写入用户 settings.json，也不信任用户主目录/项目），
        // 避免主目录未在 trustedWorkspaces 中时被官方工作区信任弹窗卡死在 initializing；
        // 同时临时锁定默认编辑模式并关闭反馈问卷，保证只读 /usage 命令稳定。
        "trustedWorkspaces": [trusted_workspace],
        "editorMode": "default",
        "showFeedbackSurvey": false
    })
    .to_string();
    (raw, prepend_path_dir)
}

pub(super) fn normalize_trusted_workspace_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if raw
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"\\?\UNC\"))
        {
            return PathBuf::from(format!(r"\\{}", &raw[8..]));
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            // 仅剥离驱动器前缀 `\\?\X:\...`，避免破坏 `\\?\Volume{...}\...` 等设备命名空间路径。
            let bytes = stripped.as_bytes();
            if bytes.first().is_some_and(u8::is_ascii_alphabetic)
                && bytes.get(1) == Some(&b':')
                && matches!(bytes.get(2), Some(b'\\') | Some(b'/') | None)
            {
                return PathBuf::from(stripped);
            }
        }
    }
    path.to_path_buf()
}

fn prepare_local_workspace(directory: &Path) -> anyhow::Result<PathBuf> {
    let workspace = directory.join("workspace");
    std::fs::create_dir(&workspace).context("无法创建 AGY 额度监控空白工作区")?;
    let canonical = std::fs::canonicalize(&workspace).unwrap_or(workspace);
    Ok(normalize_trusted_workspace_path(&canonical))
}

/// 统一收口 Antigravity 后台无窗口 ConPTY / PTY 命令构造（供额度采集与 `/rewind` 共享，保持单一审计入口）。
pub(super) fn hidden_conpty_command(program: &str) -> CommandBuilder {
    CommandBuilder::new(program)
}

fn command(config: &EnvConfig, directory: &Path) -> anyhow::Result<CommandBuilder> {
    config.validate()?;
    let mut cmd;
    let trusted_workspace;
    if config.is_local() {
        let workspace = prepare_local_workspace(directory)?;
        trusted_workspace = workspace.to_string_lossy().into_owned();
        cmd = hidden_conpty_command(&config.executable);
        cmd.cwd(&workspace);
        cmd.env(SINK_ENV, directory.join("status.json"));
        cmd.env(AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE);
    } else {
        ensure!(cfg!(windows), "WSL Antigravity 实例需要 Windows WSL2");
        let linux_directory = wsl_temp_directory(directory).context("AGY 监控目录无效")?;
        trusted_workspace = format!("{linux_directory}/workspace");
        cmd = hidden_conpty_command("wsl.exe");
        // 目标发行版、用户、Home 与登录环境必须一致；WSL 回调也在该环境运行，不借用宿主机的 CLI 或账号。
        // 先经 `--cd ~` 进入登录环境，再切入本次监控新建的空白 workspace 子目录，避免把用户主目录暴露为工作区或触发信任弹窗。
        // 同时显式注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，防止后台 TUI 触发自动更新衍生子进程。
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
            r#"set -e; umask 077; mkdir -- "$1"; printf '%s\n' "$$" > "$1/pid"; mkdir -- "$1/workspace"; export ELVES_AGY_QUOTA_STATUS="$1/status.json"; export AGY_CLI_DISABLE_AUTO_UPDATE=true; cd -- "$1/workspace"; shift; exec "$@""#,
            "--",
            &linux_directory,
            &config.executable,
        ]);
    }
    let (settings, prepend_path_dir) =
        settings_with_sink(cfg!(windows) && config.is_local(), &trusted_workspace);
    if let Some(dir) = prepend_path_dir {
        super::rewind_tui::prepend_env_path(&mut cmd, &dir);
    }
    cmd.args(["--settings", &settings]);
    cmd.env("TERM", "xterm-256color");
    Ok(cmd)
}

pub(super) struct WslTempDirCleanup<'a> {
    config: &'a EnvConfig,
    linux_directory: Option<String>,
}

impl<'a> WslTempDirCleanup<'a> {
    pub(super) fn new(config: &'a EnvConfig, directory: &Path) -> Self {
        Self {
            config,
            linux_directory: (!config.is_local())
                .then(|| wsl_temp_directory(directory))
                .flatten(),
        }
    }

    pub(super) fn disarm(&mut self) {
        self.linux_directory = None;
    }
}

impl Drop for WslTempDirCleanup<'_> {
    fn drop(&mut self) {
        if let Some(path) = self.linux_directory.as_deref() {
            cleanup_wsl_dir_path(self.config, path);
        }
    }
}

pub(super) fn wsl_temp_directory(directory: &Path) -> Option<String> {
    let name = directory.file_name()?.to_string_lossy();
    (!name.is_empty()).then(|| format!("/tmp/{name}"))
}

pub(super) fn run_wsl_file_command(
    config: &EnvConfig,
    script: &str,
    path: &str,
) -> Option<Vec<u8>> {
    run_wsl_file_command_with_timeout(config, script, path, Duration::from_secs(2))
}

fn run_wsl_file_command_with_timeout(
    config: &EnvConfig,
    script: &str,
    path: &str,
    timeout: Duration,
) -> Option<Vec<u8>> {
    let mut command = crate::process::hidden_tokio_command("wsl.exe");
    command.args([
        "--distribution",
        &config.distribution,
        "--user",
        &config.user,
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
    let handle = tokio::runtime::Handle::try_current().ok()?;
    let output = handle
        .block_on(async { tokio::time::timeout(timeout, command.output()).await })
        .ok()?
        .ok()?;
    (output.status.success() && output.stdout.len() <= MAX_OUTPUT + 256).then_some(output.stdout)
}

// WSL 清理脚本（rewind_tui 与 quota_tui 共用）：
// 仅按本次运行专属临时目录环境变量（ELVES_AGY_REWIND_DIR / ELVES_AGY_QUOTA_STATUS）精确识别目标 Linux 进程与子进程，
// 绝不误杀用户终端或无关会话的 agy；先 SIGTERM 再 SIGKILL 并等待彻底离开 /proc（或进入已释放句柄的 Z 态），
// 确保内核已关闭 .db 与 presence/*.lock 后再删除临时目录。
const WSL_CLEANUP_SCRIPT: &str = r#"if command -v python3 >/dev/null 2>&1; then python3 -c '
import os, signal, sys, time
target = sys.argv[1]
markers = {
    ("ELVES_AGY_REWIND_DIR=" + target).encode(),
    ("ELVES_AGY_QUOTA_STATUS=" + target + "/status.json").encode(),
}
self_pids = {os.getpid(), os.getppid()}
recorded_pid = None
try:
    raw_pid = open(os.path.join(target, "pid"), "r", encoding="utf-8").read().strip()
    if raw_pid.isdigit():
        recorded_pid = int(raw_pid)
except OSError:
    pass
def is_zombie(pid):
    try:
        stat = open(f"/proc/{pid}/stat", "rb").read()
        rp = stat.rfind(b")")
        if rp != -1:
            rest = stat[rp + 2:].split(None, 1)
            return bool(rest and rest[0] == b"Z")
    except OSError:
        return True
    return False
def find_pids():
    matched = set()
    rec_pgid = None
    try:
        entries = os.listdir("/proc")
    except OSError:
        return matched
    for name in entries:
        if not name.isdigit():
            continue
        pid = int(name)
        if pid in self_pids or is_zombie(pid):
            continue
        try:
            env_b = open(f"/proc/{pid}/environ", "rb").read()
        except OSError:
            continue
        if any(m in env_b.split(b"\x00") for m in markers):
            matched.add(pid)
            if pid == recorded_pid:
                try:
                    pg = os.getpgid(pid)
                    if pg == pid:
                        rec_pgid = pg
                except OSError:
                    pass
    if rec_pgid is not None:
        for name in entries:
            if not name.isdigit():
                continue
            pid = int(name)
            if pid in self_pids or pid in matched or is_zombie(pid):
                continue
            try:
                if os.getpgid(pid) == rec_pgid:
                    matched.add(pid)
            except OSError:
                pass
    return matched
def send_sig(pids, sig):
    for pid in pids:
        try:
            os.kill(pid, sig)
        except OSError:
            pass
pids = find_pids()
if pids:
    send_sig(pids, signal.SIGTERM)
    end = time.monotonic() + 0.8
    while time.monotonic() < end:
        pids = find_pids()
        if not pids:
            break
        time.sleep(0.025)
    if pids:
        send_sig(pids, signal.SIGKILL)
        end = time.monotonic() + 1.2
        while time.monotonic() < end:
            pids = find_pids()
            if not pids:
                break
            time.sleep(0.025)
' "$1" 2>/dev/null || true
elif [ -f "$1/pid" ]; then
  pid=$(cat "$1/pid" 2>/dev/null || true)
  case "$pid" in ''|*[!0-9]*) pid="";; esac
  match_pid() { [ -n "$pid" ] && [ "$pid" != "$$" ] && [ -r "/proc/$pid/environ" ] && tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | grep -Fqx -e "ELVES_AGY_REWIND_DIR=$1" -e "ELVES_AGY_QUOTA_STATUS=$1/status.json"; }
  if match_pid; then
    kill -TERM "$pid" 2>/dev/null || true
    i=0
    while [ "$i" -lt 16 ]; do
      match_pid || break
      sleep 0.05
      i=$((i + 1))
    done
    if match_pid; then
      kill -KILL "$pid" 2>/dev/null || true
      i=0
      while [ "$i" -lt 24 ]; do
        match_pid || break
        sleep 0.05
        i=$((i + 1))
      done
    fi
  fi
fi
rm -f -- "$1/pid" "$1/status.json" "$1"/status.json.* "$1"/status-*.json "$1"/.tmp-*
rmdir -- "$1/workspace" 2>/dev/null || true
rmdir -- "$1""#;

pub(super) fn cleanup_wsl_dir_path(config: &EnvConfig, path: &str) {
    if config.is_local() || path.is_empty() {
        return;
    }
    // 先同步确保 WSL 内本次 TUI 及其子进程已退出并释放 presence 锁，再清理回调、pid 文件与临时目录（不递归删除）。
    let _ =
        run_wsl_file_command_with_timeout(config, WSL_CLEANUP_SCRIPT, path, WSL_CLEANUP_TIMEOUT);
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
    /// 额度终端存活期间登记在 `agy_update` 里，`agy update` 看到它在运行就让路（见 `agy_update`）。
    _lease: super::agy_update::AgyProcessLease,
}
impl Terminal {
    fn start(config: &EnvConfig) -> anyhow::Result<Self> {
        // 额度监控是后台辅助进程：不算会话活动，更新前由调度器关闭它。
        let lease = super::agy_update::lease_helper(config);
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
        // 子进程启动后 WSL 侧可能已创建 /tmp/elves-agy-quota-* 目录；若后续附着作业或起线程失败，
        // 通过 RAII guard 在 Err 返回路径自动清理该 WSL 临时目录，成功构造 Terminal 后 disarm。
        let mut wsl_cleanup = WslTempDirCleanup::new(config, directory.path());
        #[cfg(windows)]
        let job = match ProcessJob::attach(child.as_raw_handle()) {
            Ok(job) => job,
            Err(error) => {
                // WSL 实例启动回滚同样须先清理 Linux 侧再结束 Windows wsl.exe，避免 Interop 孤儿滞留（AGY-012）。
                if !config.is_local()
                    && let Some(path) = wsl_temp_directory(directory.path())
                {
                    cleanup_wsl_dir_path(config, &path);
                    wsl_cleanup.disarm();
                }
                let _ = child.kill();
                let _ = child.wait();
                // 读线程尚未启动时先关闭 reader/writer 管道句柄，避免 Windows ConPTY ClosePseudoConsole 挂死。
                drop(reader);
                drop(writer);
                drop(pair.master);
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
                        let _ = input
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .write_all(b"\x1b[1;1R");
                    }
                    if tail.len() > 3 {
                        tail.drain(..tail.len() - 3);
                    }
                    let mut bytes = sink.lock().unwrap_or_else(|e| e.into_inner());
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
                // WSL 实例先收敛 Linux 进程树再由 Windows ProcessJob 兜底，避免先杀 wslhost.exe 导致 VMBus 泄漏（AGY-012）。
                if !config.is_local()
                    && let Some(path) = wsl_temp_directory(directory.path())
                {
                    cleanup_wsl_dir_path(config, &path);
                    wsl_cleanup.disarm();
                }
                #[cfg(windows)]
                job.terminate();
                let _ = child.kill();
                let _ = child.wait();
                // 读线程创建失败时先关闭 writer 管道句柄，避免 Windows ConPTY ClosePseudoConsole 挂死。
                drop(writer);
                drop(pair.master);
                return Err(error.into());
            }
        };
        wsl_cleanup.disarm();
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
            _lease: lease,
        })
    }

    fn send(&self, input: &[u8]) -> anyhow::Result<()> {
        let mut writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        writer.write_all(input)?;
        writer.flush()?;
        Ok(())
    }

    fn wsl_directory(&self) -> String {
        wsl_temp_directory(self.directory.path()).unwrap_or_default()
    }

    fn wsl_file_command(&self, script: &str, path: &str) -> Option<Vec<u8>> {
        run_wsl_file_command(&self.config, script, path)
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
        let output = self.output.lock().unwrap_or_else(|e| e.into_inner());
        let text = String::from_utf8_lossy(&output);
        ensure!(
            !super::rewind_tui::is_statusline_error_output(&text),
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
            let mut last_agent_state = String::new();
            let mut saw_snapshot = false;
            let mut trust_prompt_at: Option<Instant> = None;
            let mut onboarding_prompt_at: Option<Instant> = None;
            loop {
                if Instant::now() >= deadline {
                    let output_bytes = self.output.lock().unwrap_or_else(|e| e.into_inner()).len();
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "antigravity.quota_tui_timeout",
                        json!({
                            "instanceId": self.config.instance_id(),
                            "phase": "init",
                            "snapshotPresent": saw_snapshot,
                            "agentState": last_agent_state,
                            "outputBytes": output_bytes,
                        }),
                    );
                    // 初始化状态不是已退出证据，不能因尚未返回邮箱而清除已有账号和额度。
                    bail!(
                        "AGY TUI 初始化超时，未获得同一实例的登录账号及额度；请在所属实例 CLI 核对登录与网络"
                    );
                }
                self.check(stop, deadline)?;
                if let Some((_, value, _)) = self.snapshot() {
                    saw_snapshot = true;
                    if let Some(state) = value["agent_state"].as_str() {
                        last_agent_state = state.to_owned();
                    }
                    // 已登录 CLI 启动也会短暂经过 authenticating，必须等原生认证结束，
                    // 不能把初始化中的空邮箱误判为退出并清除原账号快照。
                    if value["agent_state"] == "idle" {
                        // 空闲的独立空 TUI 可以执行只读 /usage；首次回调可能尚无账号或 quota，
                        // 不能先等待查询结果再发查询。发布数据前仍必须验证官方账号与完整额度。
                        validate_idle_session(&value)?;
                        break;
                    }
                }
                let (blocked_by_trust_prompt, blocked_by_onboarding) = {
                    let output = self.output.lock().unwrap_or_else(|e| e.into_inner());
                    let trust = contains_workspace_trust_prompt(&output);
                    let plain = super::rewind_tui::strip_ansi(&output);
                    let onboarding = saw_snapshot
                        && last_agent_state != "authenticating"
                        && super::rewind_tui::is_onboarding_prompt(&plain);
                    (trust, onboarding)
                };
                if blocked_by_onboarding {
                    let first_seen = *onboarding_prompt_at.get_or_insert_with(Instant::now);
                    if first_seen.elapsed() >= ONBOARDING_PROMPT_GRACE {
                        let output_bytes =
                            self.output.lock().unwrap_or_else(|e| e.into_inner()).len();
                        let _ = crate::diagnostic_log::append_diagnostic_log(
                            "antigravity.quota_tui_timeout",
                            json!({
                                "instanceId": self.config.instance_id(),
                                "phase": "init",
                                "reason": "onboarding_prompt",
                                "snapshotPresent": saw_snapshot,
                                "agentState": last_agent_state,
                                "outputBytes": output_bytes,
                            }),
                        );
                        bail!(
                            "AGY 后台 TUI 被首次引导向导阻塞，尚未完成 CLI 初始化；请在所属实例终端运行一次 agy 完成引导"
                        );
                    }
                } else {
                    onboarding_prompt_at = None;
                }
                if blocked_by_trust_prompt {
                    let first_seen = *trust_prompt_at.get_or_insert_with(Instant::now);
                    if first_seen.elapsed() >= TRUST_PROMPT_GRACE {
                        let output_bytes =
                            self.output.lock().unwrap_or_else(|e| e.into_inner()).len();
                        let _ = crate::diagnostic_log::append_diagnostic_log(
                            "antigravity.quota_tui_timeout",
                            json!({
                                "instanceId": self.config.instance_id(),
                                "phase": "init",
                                "reason": "workspace_trust_prompt",
                                "snapshotPresent": saw_snapshot,
                                "agentState": last_agent_state,
                                "outputBytes": output_bytes,
                            }),
                        );
                        bail!(
                            "AGY 后台 TUI 被工作区信任确认弹窗阻塞，未能进入空闲状态；请核对目标环境 CLI 版本与临时工作区权限"
                        );
                    }
                } else {
                    trust_prompt_at = None;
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
        self.output
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        // 不删除正被回调原子替换的文件；用文件更新时间区分本次回调，避免删除与 Replace 竞争。
        let previous = self.snapshot().map(|(_, _, at)| at);
        self.send(b"\x15/usage\r")?;
        let mut last = Vec::new();
        let mut changed = Instant::now();
        let mut panel_at = None;
        let mut snapshot_present = false;
        let mut modified_changed = false;
        let mut quota_non_empty = false;
        loop {
            if Instant::now() >= deadline {
                let output_bytes = self.output.lock().unwrap_or_else(|e| e.into_inner()).len();
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.quota_tui_timeout",
                    json!({
                        "instanceId": self.config.instance_id(),
                        "phase": "query",
                        "panelSeen": panel_at.is_some(),
                        "snapshotPresent": snapshot_present,
                        "modifiedChanged": modified_changed,
                        "quotaNonEmpty": quota_non_empty,
                        "stableMs": changed.elapsed().as_millis() as u64,
                        "outputBytes": output_bytes,
                    }),
                );
                bail!("AGY 后台 TUI 额度查询超时；未收到完整 /usage 与 statusLine 回执");
            }
            self.check(stop, deadline)?;
            if panel_at.is_none()
                && contains_panel_title(&self.output.lock().unwrap_or_else(|e| e.into_inner()))
            {
                panel_at = Some(Instant::now());
            }
            if let Some((bytes, value, modified)) = self.snapshot() {
                snapshot_present = true;
                validate_idle_session(&value)?;
                if bytes != last {
                    last = bytes;
                    changed = Instant::now();
                }
                modified_changed = Some(modified) != previous;
                quota_non_empty = value["quota"].as_object().is_some_and(|q| !q.is_empty());
                // 输入变化也会触发旧额度回调；必须等本次 /usage 面板完成且回调稳定后再发布。
                // 这里只用终端标题确认命令完成，额度数值全部来自官方 JSON，绝不解析进度条或屏幕百分比。
                if modified_changed
                    && panel_at.is_some_and(|at| at.elapsed() >= Duration::from_millis(500))
                    && changed.elapsed() >= Duration::from_millis(500)
                    && quota_non_empty
                {
                    validate_snapshot(&value)?;
                    // 每次读取完成后主动关闭 /usage 面板，避免残留至下一次查询干扰输入状态。
                    let _ = self.send(b"\x1b");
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

fn contains_panel_title(bytes: &[u8]) -> bool {
    let raw = String::from_utf8_lossy(bytes);
    if raw.contains("Models & Quota") {
        return true;
    }
    // Windows ConPTY 差分输出可能在标题字符间插入 ANSI 转义序列，或用光标位移 CSI（C/H/f/G 等）替代空格；
    // 剥离 CSI/OSC 时对光标位移终结符补空格，并同时按去空白规范化串兜底匹配，避免误触发 30 秒超时。
    let plain = super::rewind_tui::strip_ansi(bytes);
    if plain.contains("Models & Quota") {
        return true;
    }
    let compact: String = plain.chars().filter(|c| !c.is_whitespace()).collect();
    compact.contains("Models&Quota")
}

fn contains_workspace_trust_prompt(bytes: &[u8]) -> bool {
    let plain = super::rewind_tui::strip_ansi(bytes);
    let compact: String = plain
        .chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect();
    compact.contains("doyoutrustthecontentsofthisproject")
        || compact.contains("yes,itrustthisfolder")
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
    if crate::account_profile::normalize_email(value["email"].as_str().unwrap_or("")).is_none() {
        return Err(super::ApiError::backend_auth_required(
            "Antigravity 官方 CLI 未返回可确认的登录账号",
        )
        .into());
    }
    ensure!(
        value["quota"].as_object().is_some_and(|q| !q.is_empty()),
        "AGY 官方 statusLine 未提供额度字段"
    );
    Ok(())
}

impl Drop for Terminal {
    fn drop(&mut self) {
        let teardown_start = Instant::now();
        let _ = self.send(b"\x1b\x03\x03");
        if !self.config.is_local() {
            // AGY-012：WSL 实例严禁先强杀 Windows 侧 ProcessJob 再清理 Linux，否则阻塞中的 Windows Interop MCP
            // 会在 Linux 侧遗留 `/init` + `Relay` 孤儿并耗尽 WSL 2 VMBus 通道；必须先完成 Linux 侧优雅收敛，
            // 等待 wsl.exe 短暂自然退出后，仅在仍未退出时再由 Windows ProcessJob 兜底。
            cleanup_wsl_dir_path(&self.config, &self.wsl_directory());
            let wait_deadline = Instant::now() + Duration::from_millis(600);
            let mut exited = false;
            loop {
                if matches!(self.child.try_wait(), Ok(Some(_))) {
                    exited = true;
                    break;
                }
                if Instant::now() >= wait_deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            if !exited {
                #[cfg(windows)]
                self.job.terminate();
                let _ = self.child.kill();
                let _ = self.child.wait();
            }
        } else {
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
        }
        // reader 保持排空，直到关闭 ConPTY/PTY；反过来等待 reader 会造成 ClosePseudoConsole 死锁。
        drop(self.master.take());
        if let Some(reader) = self.reader.take() {
            let outcome = join_pty_reader_bounded(reader);
            log_quota_tui_teardown(
                &self.config.instance_id(),
                outcome,
                teardown_start.elapsed(),
            );
        }
    }
}

fn log_quota_tui_teardown(instance_id: &str, outcome: ReaderShutdownOutcome, elapsed: Duration) {
    log_quota_tui_teardown_to(
        &crate::diagnostic_log::DiagnosticLogger::default(),
        instance_id,
        outcome,
        elapsed,
    );
}

fn log_quota_tui_teardown_to(
    logger: &crate::diagnostic_log::DiagnosticLogger,
    instance_id: &str,
    outcome: ReaderShutdownOutcome,
    elapsed: Duration,
) {
    if outcome != ReaderShutdownOutcome::Joined {
        let _ = logger.append(
            "antigravity.quota_tui",
            json!({
                "instanceId": instance_id,
                "phase": "teardown",
                "readerHandling": outcome.as_log_str(),
                "elapsedMs": elapsed.as_millis() as u64,
            }),
        );
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ReaderShutdownOutcome {
    Joined,
    ReaderCancelled,
    ReaderAbandoned,
}

impl ReaderShutdownOutcome {
    pub(super) fn as_log_str(self) -> &'static str {
        match self {
            Self::Joined => "joined",
            Self::ReaderCancelled => "readerCancelled",
            Self::ReaderAbandoned => "readerAbandoned",
        }
    }
}

/// 有上限地回收 PTY 输出读线程（`rewind_tui` 与 `quota_tui` 共用）：
/// - 先在 T1 内等待正常 EOF 退出；
/// - T1 超时后，Windows 在 T2 内循环对读线程句柄调用 `CancelSynchronousIo` 取消阻塞的同步 `ReadFile`；
/// - T1+T2 后仍未结束（或非 Windows 平台 T1 超时）则放弃等待继续后续清理，确保不永久阻塞持锁线程。
pub(super) fn join_pty_reader_bounded(
    reader: std::thread::JoinHandle<()>,
) -> ReaderShutdownOutcome {
    join_pty_reader_with_timeouts(
        reader,
        PTY_READER_JOIN_TIMEOUT,
        PTY_READER_CANCEL_TIMEOUT,
        PTY_READER_POLL_INTERVAL,
    )
}

fn join_pty_reader_with_timeouts(
    reader: std::thread::JoinHandle<()>,
    join_timeout: Duration,
    cancel_timeout: Duration,
    poll_interval: Duration,
) -> ReaderShutdownOutcome {
    let join_deadline = Instant::now() + join_timeout;
    loop {
        if reader.is_finished() {
            let _ = reader.join();
            return ReaderShutdownOutcome::Joined;
        }
        let Some(remaining) = join_deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        std::thread::sleep(remaining.min(poll_interval));
    }
    if reader.is_finished() {
        let _ = reader.join();
        return ReaderShutdownOutcome::Joined;
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::IO::CancelSynchronousIo;

        let cancel_deadline = Instant::now() + cancel_timeout;
        loop {
            let handle = HANDLE(reader.as_raw_handle());
            // 读线程若恰不在同步 I/O 中单次取消不生效，必须循环调用 CancelSynchronousIo 直至退出或耗尽 T2。
            unsafe {
                let _ = CancelSynchronousIo(handle);
            }
            if reader.is_finished() {
                let _ = reader.join();
                return ReaderShutdownOutcome::ReaderCancelled;
            }
            let Some(remaining) = cancel_deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            std::thread::sleep(remaining.min(poll_interval));
        }
        if reader.is_finished() {
            let _ = reader.join();
            return ReaderShutdownOutcome::ReaderCancelled;
        }
    }
    #[cfg(not(windows))]
    let _ = cancel_timeout;
    drop(reader);
    ReaderShutdownOutcome::ReaderAbandoned
}

#[cfg(windows)]
pub(super) struct ProcessJob(windows::Win32::Foundation::HANDLE);
// SAFETY: Windows Job Object 内核句柄无线程亲和性，且由 ProcessJob 独占所有权并在 Drop 中统一关闭。
#[cfg(windows)]
unsafe impl Send for ProcessJob {}
// SAFETY: 句柄只通过 `&self` 调用 `TerminateJobObject`（内核保证可被多个线程并发调用）；创建只发生在 `attach`，关闭只发生在 `Drop`。
// `AcpClient` 放在 `Arc` 里跨线程共享并持有该句柄，需要 `Sync`。
#[cfg(windows)]
unsafe impl Sync for ProcessJob {}
#[cfg(windows)]
impl ProcessJob {
    pub(super) fn attach(process: Option<std::os::windows::io::RawHandle>) -> anyhow::Result<Self> {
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
    pub(super) fn terminate(&self) {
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
