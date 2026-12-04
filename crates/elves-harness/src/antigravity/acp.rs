//! Antigravity 官方 CLI 的 ACP（Agent Client Protocol）stdio JSON-RPC 2.0 传输层。
//!
//! 严格遵循 AGENTS.md 约定：所有与 Antigravity 的交互、状态读取、会话管理及能力探测
//! 均只通过官方 `agy acp` 提供的标准 ACP 协议进行，不绕过 CLI 读写内部状态文件或提取凭据。

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, mpsc, oneshot};

use super::super::ApiError;
use crate::service_transport::{WriteFrame, guarded_write, spawn_writer};

const WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const RPC_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
const STDERR_TAIL_LIMIT: usize = 8192;
const ANTIGRAVITY_AUTH_STDOUT_PREFIX: &str =
    "Open the following link to authenticate the ACP server: ";

/// Antigravity 运行环境配置：支持本机（Windows/Linux/macOS，distribution 为空）与 WSL 发行版实例。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct EnvConfig {
    pub distribution: String,
    pub user: String,
    pub executable: String,
}

impl Default for EnvConfig {
    fn default() -> Self {
        Self {
            distribution: String::new(),
            user: String::new(),
            executable: String::new(),
        }
    }
}

impl EnvConfig {
    pub(crate) fn is_local(&self) -> bool {
        self.distribution.is_empty()
    }

    pub(crate) fn instance_id(&self) -> String {
        super::super::instances::id("antigravity", &self.distribution, &self.user)
    }

    pub(crate) fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            !self.executable.is_empty() && !self.executable.contains('\0'),
            "Antigravity 可执行文件路径无效"
        );
        if self.is_local() {
            anyhow::ensure!(
                Path::new(&self.executable).is_absolute(),
                "本机 Antigravity 可执行文件路径必须为绝对路径"
            );
            return Ok(());
        }
        anyhow::ensure!(
            super::super::preferences::valid_distribution_name(&self.distribution)
                && !self.user.is_empty()
                && !self.user.contains('\0')
                && self.executable.starts_with('/'),
            "Antigravity WSL 配置无效"
        );
        Ok(())
    }
}

/// 来自 ACP Agent 的反向请求（如 `session/request_permission`）。
#[derive(Debug, Clone)]
pub(crate) struct AcpIncomingRequest {
    pub id: Value,
    pub method: String,
    pub params: Value,
}

/// 单条活跃的 `agy acp` JSON-RPC 2.0 进程连接。
pub(crate) struct AcpClient {
    writer: mpsc::Sender<WriteFrame>,
    writer_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    next_id: AtomicU64,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<anyhow::Result<Value>>>>>,
    live: Arc<AtomicBool>,
    stderr_tail: Arc<Mutex<String>>,
    login_email: Arc<Mutex<Option<String>>>,
    child: Mutex<Option<Child>>,
    pub(crate) initialize_result: Mutex<Value>,
    // 在收帧入口登记表单，防止业务处理/落盘尚未完成时，普通 prompt 抢先成为问题答案。
    elicitations: Arc<Mutex<HashSet<String>>>,
}

pub(crate) struct AcpChannels {
    pub updates: mpsc::UnboundedReceiver<Value>,
    pub requests: mpsc::UnboundedReceiver<AcpIncomingRequest>,
}

impl AcpClient {
    /// 启动指定本机或 WSL 环境中的 `agy acp` 进程；恢复桌面 App/IDE 历史会话时可传官方 `--app-data-dir` 参数，
    /// 选择“无限制模式”时传递官方 `--dangerously-skip-permissions` 参数，
    /// 自动压缩阈值通过官方 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 环境变量传入（已设上下文大小时传换算后的精确 Token 数如 `570000`，否则传百分比默认 `95%`，需 agy >= 1.5.15）。
    pub(crate) async fn spawn(
        config: &EnvConfig,
        cwd: &str,
        linux_cwd: &str,
        app_data_dir: Option<&str>,
        dangerously_skip_permissions: bool,
        auto_compact_override: Option<&str>,
    ) -> anyhow::Result<(Arc<Self>, AcpChannels)> {
        config.validate()?;
        let verified_data_dir = app_data_dir.filter(|dir| super::local_store::valid_app_data_dir(dir));
        let mut command = if config.is_local() {
            let mut cmd = crate::process::hidden_tokio_command(&config.executable);
            cmd.arg("acp");
            if dangerously_skip_permissions {
                cmd.arg("--dangerously-skip-permissions");
            }
            if let Some(dir) = verified_data_dir {
                cmd.args(["--app-data-dir", dir]);
            }
            if let Some(value) = auto_compact_override {
                cmd.env("AGY_CLI_AUTO_COMPACT_OVERRIDE", value);
            }
            if !cwd.is_empty() && Path::new(cwd).is_dir() {
                cmd.current_dir(cwd);
            }
            cmd
        } else {
            anyhow::ensure!(cfg!(windows), "WSL Antigravity 实例需要 Windows WSL2");
            let mut cmd = crate::process::hidden_tokio_command("wsl.exe");
            cmd.args([
                "--distribution",
                &config.distribution,
                "--user",
                &config.user,
            ]);
            if !linux_cwd.is_empty() {
                cmd.args(["--cd", linux_cwd]);
            }
            // 用户与系统时区及 PATH 须来自目标 WSL 登录环境，避免绕过 /etc/profile。
            cmd.args(["--exec", "/bin/bash", "-lc", "exec \"$@\"", "--"]);
            if let Some(value) = auto_compact_override {
                cmd.args(["env", &format!("AGY_CLI_AUTO_COMPACT_OVERRIDE={value}")]);
            }
            cmd.arg(&config.executable);
            cmd.arg("acp");
            if dangerously_skip_permissions {
                cmd.arg("--dangerously-skip-permissions");
            }
            if let Some(dir) = verified_data_dir {
                cmd.args(["--app-data-dir", dir]);
            }
            cmd
        };
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        Self::spawn_command(command).await
    }

    pub(crate) async fn spawn_command(mut command: Command) -> anyhow::Result<(Arc<Self>, AcpChannels)> {
        let mut child = command.spawn().context("无法启动 Antigravity ACP CLI")?;
        let stdin = child.stdin.take().context("Antigravity ACP stdin 不可用")?;
        let stdout = child.stdout.take().context("Antigravity ACP stdout 不可用")?;
        let stderr = child.stderr.take().context("Antigravity ACP stderr 不可用")?;

        let (writer, writer_task) = spawn_writer(stdin, WRITE_TIMEOUT);
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<anyhow::Result<Value>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let live = Arc::new(AtomicBool::new(true));
        let stderr_tail = Arc::new(Mutex::new(String::new()));
        let (update_tx, update_rx) = mpsc::unbounded_channel();
        let (request_tx, request_rx) = mpsc::unbounded_channel();
        let elicitations = Arc::new(Mutex::new(HashSet::new()));
        let read_elicitations = elicitations.clone();

        let stderr_sink = stderr_tail.clone();
        let login_email=Arc::new(Mutex::new(None));
        let login=login_email.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                // 只取本连接官方 CLI 的成功登录展示行；不解析 Token、认证链接或完整日志。
                if let Some(email)=super::quota_identity::authenticated_email(&line) {
                    *login.lock().await=Some(email);
                }
                let mut tail = stderr_sink.lock().await;
                if tail.len() < STDERR_TAIL_LIMIT {
                    tail.push_str(&line);
                    tail.push('\n');
                }
            }
        });

        let read_pending = pending.clone();
        let read_live = live.clone();
        let read_stderr = stderr_tail.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            let reason = loop {
                line.clear();
                let read = (&mut reader)
                    .take((MAX_FRAME_BYTES + 1) as u64)
                    .read_until(b'\n', &mut line)
                    .await;
                let size = match read {
                    Ok(0) => break String::from("Antigravity ACP 进程已退出"),
                    Ok(size) => size,
                    Err(error) => break format!("读取 Antigravity ACP 输出失败：{error}"),
                };
                if size > MAX_FRAME_BYTES {
                    break String::from("Antigravity ACP 输出帧超过 32 MiB 上限");
                }
                let text = String::from_utf8_lossy(&line);
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if trimmed.starts_with(ANTIGRAVITY_AUTH_STDOUT_PREFIX) {
                    // 未登录环境下 agy acp 收到 authenticate 会打印 OAuth 链接并阻塞等待浏览器回调；
                    // Elves 不在后台探测或普通请求中无限阻塞，立即按 401 返回登录指引。
                    let mut waiters = read_pending.lock().await;
                    for (_, tx) in waiters.drain() {
                        let _ = tx.send(Err(ApiError::new(
                            401,
                            "Antigravity 实例尚未登录，请先在目标环境执行 `agy` 或 `agy acp --login` 完成登录后重试",
                        )
                        .into()));
                    }
                    break String::from("Antigravity 实例尚未登录，已停止等待交互式 OAuth");
                }
                let Ok(frame) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                let has_method = frame.get("method").and_then(Value::as_str).is_some();
                let has_id = frame.get("id").is_some_and(|id| !id.is_null());
                if frame["method"] == "$/cancel_request" {
                    if let Some(id) = frame["params"].get("requestId").filter(|id| !id.is_null()) {
                        // 取消与请求走同一有序通道，不能先处理取消、再迟到登记已失效的表单。
                        let _ = request_tx.send(AcpIncomingRequest {
                            id: id.clone(), method: "$/cancel_request".into(),
                            params: frame["params"].clone(),
                        });
                    }
                } else if has_method && has_id {
                    let method = frame["method"].as_str().unwrap_or_default().to_owned();
                    if method == "elicitation/create"
                        && !read_elicitations.lock().await.insert(frame["id"].to_string()) {
                        // 重放可能排在业务答复之后才被消费，收帧处就去重，避免已答问题再次登记。
                        continue;
                    }
                    let _ = request_tx.send(AcpIncomingRequest {
                        id: frame["id"].clone(),
                        method,
                        params: frame.get("params").cloned().unwrap_or(Value::Null),
                    });
                } else if has_method {
                    let _ = update_tx.send(frame);
                } else if has_id {
                    if let Some(id) = frame["id"].as_u64()
                        && let Some(tx) = read_pending.lock().await.remove(&id)
                    {
                        if let Some(error) = frame.get("error").filter(|v| !v.is_null()) {
                            let code = error["code"].as_i64().unwrap_or(-32603);
                            let msg = error["message"].as_str().unwrap_or("ACP 请求失败");
                            let _ = tx.send(Err(map_acp_rpc_error(code, msg, error.get("data"))));
                        } else {
                            let _ = tx.send(Ok(frame.get("result").cloned().unwrap_or(Value::Null)));
                        }
                    }
                }
            };
            read_live.store(false, Ordering::Release);
            let tail = read_stderr.lock().await.trim().to_owned();
            let detail = if tail.is_empty() {
                reason
            } else {
                format!("{reason}（{}）", tail.chars().take(240).collect::<String>())
            };
            let mut waiters = read_pending.lock().await;
            for (_, tx) in waiters.drain() {
                let _ = tx.send(Err(ApiError::new(503, detail.clone()).into()));
            }
        });

        Ok((
            Arc::new(Self {
                writer,
                writer_task: Mutex::new(Some(writer_task)),
                next_id: AtomicU64::new(1),
                pending,
                live,
                stderr_tail,
                login_email,
                child: Mutex::new(Some(child)),
                initialize_result: Mutex::new(Value::Null),
                elicitations,
            }),
            AcpChannels {
                updates: update_rx,
                requests: request_rx,
            },
        ))
    }

    pub(crate) fn is_live(&self) -> bool {
        self.live.load(Ordering::Acquire)
    }

    pub(super) async fn has_pending_elicitation(&self) -> bool {
        !self.elicitations.lock().await.is_empty()
    }

    pub(super) async fn login_email(&self)->Option<String>{self.login_email.lock().await.clone()}

    #[cfg(test)]
    pub(crate) fn test_closed_writer() -> Arc<Self> {
        // 确定性模拟 stdout 仍在线但写入队列已关闭，不依赖 Windows 管道关闭的调度时序。
        let (writer, receiver) = mpsc::channel(1);
        drop(receiver);
        Arc::new(Self {
            writer,
            writer_task: Mutex::new(None),
            next_id: AtomicU64::new(1),
            pending: Arc::new(Mutex::new(HashMap::new())),
            live: Arc::new(AtomicBool::new(true)),
            stderr_tail: Arc::new(Mutex::new(String::new())),
            login_email: Arc::new(Mutex::new(None)),
            child: Mutex::new(None),
            initialize_result: Mutex::new(Value::Null),
            elicitations: Arc::new(Mutex::new(HashSet::new())),
        })
    }

    pub(crate) async fn close(&self) {
        self.live.store(false, Ordering::Release);
        if let Some(mut child) = self.child.lock().await.take() {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
        }
    }

    /// 删除只用于已确认空闲的连接。实测 session/close 回执后磁盘摘要仍可能是 RUNNING，
    /// 原生 CLI 收到 stdin EOF 并正常退出才落盘 IDLE；直接 kill 会留下过期状态，不能据此放宽执行保护。
    pub(crate) async fn close_idle_for_deletion(&self) -> anyhow::Result<()> {
        self.live.store(false, Ordering::Release);
        if let Some(task) = self.writer_task.lock().await.take() {
            task.abort();
            let _ = task.await;
        }
        let mut slot = self.child.lock().await;
        if let Some(child) = slot.as_mut() {
            // 退出码不是原生历史的完成证据；退出后仍必须严格核对落盘状态和全部文件占用。
            let _status = tokio::time::timeout(Duration::from_secs(10), child.wait())
                .await.context("原生空闲连接未确认退出，本次未删除")??;
        }
        slot.take();
        Ok(())
    }

    async fn write_frame(&self, frame: &Value) -> anyhow::Result<()> {
        let mut bytes = serde_json::to_vec(frame)?;
        bytes.push(b'\n');
        guarded_write(&self.writer, bytes, None, WRITE_TIMEOUT).await
    }

    pub(crate) async fn request_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> anyhow::Result<Value> {
        self.request_observing_write(method, params, timeout, None).await
    }

    async fn request_observing_write(
        &self, method: &str, params: Value, timeout: Option<Duration>, written: Option<oneshot::Sender<()>>,
    ) -> anyhow::Result<Value> {
        // 仅在检查表单待答复时短暂持锁并立即释放，绝不跨 write_frame().await 持锁，
        // 避免大载荷（如多张图片）写入背压与 stdout 读取新 elicitation/create 互相阻塞导致 15s 超时断链。
        if method == "session/prompt" && !self.elicitations.lock().await.is_empty() {
            return Err(ApiError::new(409, "Antigravity 正在等待问题答复，请先回答或取消当前表单").into());
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let write_started = std::time::Instant::now();
        if let Err(error) = self.write_frame(&frame).await {
            if method == "session/prompt" {
                crate::send_timing::record_stage("agyPromptWriteMs", write_started.elapsed());
                crate::send_timing::checkpoint("agy_prompt_written", json!({"rpcId":id,"ok":false}));
            }
            self.pending.lock().await.remove(&id);
            return Err(error);
        }
        if method == "session/prompt" {
            crate::send_timing::record_stage("agyPromptWriteMs", write_started.elapsed());
            // 用户要求发送耗时可归因：这只证明 stdin 写入成功，绝不称为 CLI 已接收或模型已采用。
            crate::send_timing::checkpoint("agy_prompt_written", json!({"rpcId":id,"ok":true}));
        }
        // 仅允许开始核对本次写入后的转录；写入本身不是接收回执。
        if let Some(written) = written { let _ = written.send(()); }
        let reply = match timeout {
            Some(duration) => match tokio::time::timeout(duration, rx).await {
                Ok(received) => received,
                Err(_) => {
                    self.pending.lock().await.remove(&id);
                    let tail = self.stderr_tail.lock().await.trim().to_owned();
                    let extra = if tail.is_empty() {
                        String::new()
                    } else {
                        format!("（{}）", tail.chars().take(200).collect::<String>())
                    };
                    return Err(ApiError::new(
                        504,
                        format!("Antigravity ACP 请求 {method} 超时{extra}"),
                    )
                    .into());
                }
            },
            None => rx.await,
        };
        match reply {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(api_err)) => Err(api_err.into()),
            Err(_) => Err(ApiError::new(503, format!("Antigravity ACP 连接已中断（{method}）")).into()),
        }
    }

    pub(crate) async fn notify(&self, method: &str, params: Value) -> anyhow::Result<()> {
        self.write_frame(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }))
        .await
    }

    pub(crate) async fn respond_result(&self, id: Value, result: Value) -> anyhow::Result<()> {
        // 不跨 write_frame().await 持有 elicitations 锁；写失败或写完前 id 仍保留在集合中，不放宽表单门禁。
        self.write_frame(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        }))
        .await?;
        self.elicitations.lock().await.remove(&id.to_string());
        Ok(())
    }

    pub(crate) async fn respond_error(
        &self,
        id: Value,
        code: i64,
        message: &str,
    ) -> anyhow::Result<()> {
        // 不跨 write_frame().await 持有 elicitations 锁；写失败或写完前 id 仍保留在集合中，不放宽表单门禁。
        self.write_frame(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message },
        }))
        .await?;
        self.elicitations.lock().await.remove(&id.to_string());
        Ok(())
    }

    pub(crate) async fn initialize(&self) -> anyhow::Result<Value> {
        let result = self
            .request_with_timeout(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "fs": { "readTextFile": false, "writeTextFile": false },
                        "terminal": false,
                        // 用户要求 AGY 原生问答显示表单；只声明已实现的 form，不声明 URL 授权流程。
                        "elicitation": { "form": {} },
                        "_meta": { "antigravity": { "tier": true } }
                    },
                    "clientInfo": {
                        "name": "elves",
                        "title": "Elves",
                        "version": crate::version::VERSION
                    }
                }),
                Some(RPC_TIMEOUT),
            )
            .await?;
        *self.initialize_result.lock().await = result.clone();
        Ok(result)
    }

    pub(crate) async fn authenticate(&self, method_id: &str) -> anyhow::Result<Value> {
        self.request_with_timeout(
            "authenticate",
            json!({ "methodId": method_id }),
            Some(RPC_TIMEOUT),
        )
        .await
    }

    pub(crate) async fn session_list(&self) -> anyhow::Result<Vec<Value>> {
        let result = self
            .request_with_timeout("session/list", json!({}), Some(RPC_TIMEOUT))
            .await?;
        Ok(result["sessions"].as_array().cloned().unwrap_or_default())
    }

    pub(crate) async fn session_new(&self, cwd: &str) -> anyhow::Result<Value> {
        self.request_with_timeout(
            "session/new",
            json!({
                "cwd": cwd,
                "mcpServers": [],
            }),
            Some(RPC_TIMEOUT),
        )
        .await
    }

    pub(crate) async fn session_load(&self, session_id: &str, cwd: &str) -> anyhow::Result<Value> {
        self.request_with_timeout(
            "session/load",
            json!({
                "sessionId": session_id,
                "cwd": cwd,
                "mcpServers": [],
            }),
            Some(RPC_TIMEOUT),
        )
        .await
    }

    pub(crate) async fn session_resume(
        &self,
        session_id: &str,
        cwd: &str,
    ) -> anyhow::Result<Value> {
        self.request_with_timeout(
            "session/resume",
            json!({
                "sessionId": session_id,
                "cwd": cwd,
                "mcpServers": [],
            }),
            Some(RPC_TIMEOUT),
        )
        .await
    }

    pub(crate) async fn session_close(&self, session_id: &str) -> anyhow::Result<Value> {
        self.request_with_timeout(
            "session/close",
            json!({ "sessionId": session_id }),
            Some(Duration::from_secs(15)),
        )
        .await
    }

    pub(crate) async fn session_set_config_option(
        &self,
        session_id: &str,
        config_id: &str,
        value: &str,
    ) -> anyhow::Result<Value> {
        self.request_with_timeout(
            "session/set_config_option",
            json!({
                "sessionId": session_id,
                "configId": config_id,
                "value": value,
            }),
            Some(RPC_TIMEOUT),
        )
        .await
    }

    pub(crate) async fn session_set_mode(
        &self,
        session_id: &str,
        mode_id: &str,
    ) -> anyhow::Result<Value> {
        self.request_with_timeout(
            "session/set_mode",
            json!({
                "sessionId": session_id,
                "modeId": mode_id,
            }),
            Some(RPC_TIMEOUT),
        )
        .await
    }

    pub(crate) async fn session_prompt(
        &self,
        session_id: &str,
        prompt: Vec<Value>,
    ) -> anyhow::Result<Value> {
        self.session_prompt_observing_write(session_id, prompt, None).await
    }

    pub(super) async fn session_prompt_observing_write(
        &self, session_id: &str, prompt: Vec<Value>, written: Option<oneshot::Sender<()>>,
    ) -> anyhow::Result<Value> {
        if let Some(timing) = crate::send_timing::current() {
            timing.set_native_session_id(session_id);
            timing.mark_dispatched();
            timing.checkpoint("agy_prompt_dispatched", json!({}));
        }
        let result = self.request_observing_write(
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": prompt,
            }),
            None, written,
        )
        .await;
        crate::send_timing::checkpoint("agy_prompt_completed", json!({"ok":result.is_ok()}));
        // 写入后连接中断不能等同于未发送。保留未知回执，阻止队列自动重发同一消息。
        result.map_err(|failure| {
            // 用户要求只展示原生最终提示；明确的 RPC 拒绝不是断线，不能按映射后的 503 标成送达未知。
            if failure.is::<AcpRpcFailure>() {
                return failure;
            }
            if let Some(dispatch) = failure.downcast_ref::<crate::service_transport::DispatchFailure>() {
                let mut mapped = ApiError::new(503, failure.to_string());
                mapped.outcome_unknown = dispatch.dispatched;
                return mapped.into();
            }
            if let Some(api) = failure.downcast_ref::<ApiError>().filter(|e| matches!(e.code, 503 | 504)) {
                let mut mapped = api.clone();
                mapped.outcome_unknown = true;
                return mapped.into();
            }
            failure
        })
    }

    pub(crate) async fn session_cancel(&self, session_id: &str) -> anyhow::Result<()> {
        self.notify("session/cancel", json!({ "sessionId": session_id }))
            .await
    }
}

#[derive(Debug)]
struct AcpRpcFailure {
    code: i64,
    upstream_status_code: Option<u16>,
    native_message: String,
    native_details: Vec<String>,
    api: ApiError,
}

impl std::fmt::Display for AcpRpcFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.api.fmt(formatter)
    }
}

fn extract_acp_upstream_http_code(code: i64, data: Option<&Value>) -> Option<u16> {
    if (400..=599).contains(&code) {
        return u16::try_from(code).ok();
    }
    let data = data?;
    for pointer in [
        "/upstreamStatusCode",
        "/statusCode",
        "/status_code",
        "/httpStatusCode",
        "/http_status_code",
        "/status",
        "/error/statusCode",
        "/error/status_code",
        "/error/httpStatusCode",
        "/error/status",
        "/error/code",
    ] {
        if let Some(parsed) = data.pointer(pointer).and_then(|value| {
            value
                .as_u64()
                .and_then(|n| u16::try_from(n).ok())
                .or_else(|| value.as_str()?.trim().parse::<u16>().ok())
        }) && (400..=599).contains(&parsed)
        {
            return Some(parsed);
        }
    }
    None
}

pub(crate) fn map_acp_rpc_error(code: i64, message: &str, data: Option<&Value>) -> anyhow::Error {
    // 用户要求限额提示沿用目标实例原文，含换行、恢复时间和时区；不根据额度比例或错误码补造文案。
    // data 是不透明扩展，只读取明确的文本说明，不能把任意 JSON（可能含配置或凭据）直接展示。
    let mut native_details = Vec::new();
    if let Some(data) = data {
        for detail in [
            data.as_str(),
            data.get("message").and_then(Value::as_str),
            data.get("details").and_then(Value::as_str),
            data.get("error").and_then(|error| error.get("message")).and_then(Value::as_str),
        ].into_iter().flatten() {
            if detail != message && !native_details.iter().any(|known| known == detail) {
                native_details.push(detail.to_owned());
            }
        }
    }
    // 用户进一步要求错误内容逐字不变：主错误与扩展文本分开保存，不拼接、不 trim、不翻译。
    let native_message = message.to_owned();
    let upstream_status_code = extract_acp_upstream_http_code(code, data);
    let api = map_acp_api_error(code, upstream_status_code, &native_message);
    // 保留 ApiError downcast，既有 HTTP 回执仍使用原入口；额外保留原生响应来源，区分终态与传输断线。
    anyhow::Error::new(api.clone()).context(AcpRpcFailure {
        code,
        upstream_status_code,
        native_message,
        native_details,
        api,
    })
}

pub(super) fn turn_error(failure: &anyhow::Error) -> Value {
    let mut value = json!({
        "source": "antigravity",
        "message": failure.to_string(),
        "statusCodeSource": "localFallback",
    });
    if let Some(native) = failure.downcast_ref::<AcpRpcFailure>() {
        value["nativeMessage"] = json!(native.native_message);
        if !native.native_details.is_empty() {
            value["nativeDetails"] = json!(native.native_details);
        }
        value["code"] = json!(native.code);
        value["statusCode"] = json!(native.api.code);
        // 区分上游真实 HTTP 状态码与本地 JSON-RPC 映射兜底（例如 -32603 映射的 503）；
        // 前端仅展示真实上游 HTTP 错误码，绝不将本地兜底 503 伪装为上游错误码前缀。
        if let Some(upstream_code) = native.upstream_status_code {
            value["upstreamStatusCode"] = json!(upstream_code);
            value["statusCodeSource"] = json!("upstream");
        } else {
            value["statusCodeSource"] = json!("localFallback");
        }
    } else if let Some(api) = failure.downcast_ref::<ApiError>() {
        value["statusCode"] = json!(api.code);
    }
    value
}

pub(super) fn needs_login(failure:&anyhow::Error)->bool {
    failure.downcast_ref::<AcpRpcFailure>().is_some_and(|e|e.api.code==401)
        || failure.downcast_ref::<ApiError>().is_some_and(|e|e.code==401)
}

fn map_acp_api_error(code: i64, upstream_status_code: Option<u16>, message: &str) -> ApiError {
    let lower = message.to_ascii_lowercase();
    if code == -32000
        || lower.contains("authentication required")
        || lower.contains("no browser is available here")
    {
        return ApiError::new(401, message);
    }
    if lower.contains("subscription_required") {
        return ApiError::new(403, message);
    }
    if lower.contains("trajectory not found") {
        return ApiError::new(404, message);
    }
    if code == -32601 {
        return ApiError::new(501, message);
    }
    if code == -32602 {
        return ApiError::new(400, message);
    }
    if let Some(http_code) = upstream_status_code {
        return ApiError::new(http_code, message);
    }
    ApiError::new(503, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turn_error_marks_local_fallback_vs_upstream_http_code() {
        let local_err = map_acp_rpc_error(-32603, "RESOURCE_EXHAUSTED: Weekly quota exhausted.", None);
        let projected = turn_error(&local_err);
        assert_eq!(projected["source"], "antigravity");
        assert_eq!(projected["statusCode"], 503);
        assert_eq!(projected["statusCodeSource"], "localFallback");
        assert!(projected.get("upstreamStatusCode").is_none(), "本地兜底 503 不得标为上游真实错误码");

        let upstream_err = map_acp_rpc_error(429, "Too Many Requests", None);
        let projected_upstream = turn_error(&upstream_err);
        assert_eq!(projected_upstream["upstreamStatusCode"], 429);
        assert_eq!(projected_upstream["statusCodeSource"], "upstream");

        let data_529 = map_acp_rpc_error(
            -32603,
            "Overloaded",
            Some(&json!({"statusCode": 529, "details": "Upstream busy"})),
        );
        let projected_529 = turn_error(&data_529);
        assert_eq!(projected_529["statusCode"], 529);
        assert_eq!(projected_529["upstreamStatusCode"], 529);
        assert_eq!(projected_529["statusCodeSource"], "upstream");

        let auth_401 = map_acp_rpc_error(401, "Unauthorized", None);
        assert!(needs_login(&auth_401), "真实 401 状态码应触发登录引导");

        let generic = anyhow::anyhow!("Antigravity CLI exited unexpectedly");
        let projected_generic = turn_error(&generic);
        assert_eq!(projected_generic["source"], "antigravity");
        assert_eq!(projected_generic["statusCodeSource"], "localFallback");
    }
}
