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
use super::order_barrier::{OrderBarriers, OrderWait};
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

/// 请求通道里的一项：请求本身，加上“排在它之前的通知须先处理完”的等待句柄（通知泵未挂载时为 `None`）。
/// 用户要求（AGY-009）审批和问答不得早于它所属的工具卡出现，等待只发生在请求一侧，不阻塞通知泵。
pub(crate) struct OrderedRequest {
    pub request: AcpIncomingRequest,
    pub order: Option<OrderWait>,
}

/// 响应方在等待表里的登记：`ordered` 为真（`session/prompt`）时，收帧任务交付结果前会先发屏障帧，
/// 并把等待句柄随结果一起交给请求方，请求方等通知泵追上之后才把结果返回给调用者。
struct PendingReply {
    tx: oneshot::Sender<ReplyEnvelope>,
    ordered: bool,
}

type ReplyEnvelope = (anyhow::Result<Value>, Option<OrderWait>);

/// 把屏障帧排入通知队列并返回等待句柄；通知泵未挂载时返回 `None`（没有可等的顺序）。
fn enqueue_order_marker(order: &OrderBarriers, updates: &mpsc::UnboundedSender<Value>) -> Option<OrderWait> {
    order.issue().map(|(marker, wait)| {
        let _ = updates.send(marker);
        wait
    })
}
type PendingReplies = Arc<Mutex<HashMap<u64, PendingReply>>>;

/// 整棵 `agy acp` 进程树的终止句柄。
/// 只杀根进程会留下 agy 自己拉起的子进程（实测：非读 stdin 的 MCP 子进程在根进程被强杀或 stdin 关闭后仍然存活），
/// 它们会长期占用内存、端口和文件。Windows 上把根进程放进带 `KILL_ON_JOB_CLOSE` 的作业对象，
/// 终止或丢弃句柄时整棵树一起结束；其他平台暂沿用只结束根进程的原行为（未实现进程组，见 product-behavior 的进程回收条目）。
#[derive(Default)]
struct ProcessTree {
    #[cfg(windows)]
    job: Option<super::quota_tui::ProcessJob>,
}

impl ProcessTree {
    #[cfg(windows)]
    fn attach(child: &Child) -> Self {
        match super::quota_tui::ProcessJob::attach(child.raw_handle()) {
            Ok(job) => Self { job: Some(job) },
            Err(error) => {
                // 绑定失败不影响会话本身，退回只结束根进程；写诊断日志，不静默。
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "harness.antigravity_process_tree",
                    json!({ "result": "attachFailed", "message": error.to_string() }),
                );
                Self::default()
            }
        }
    }

    #[cfg(not(windows))]
    fn attach(_child: &Child) -> Self {
        Self::default()
    }

    /// 结束整棵进程树；未绑定作业对象时什么也不做（调用方仍需自行结束根进程）。
    fn terminate(&self) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            job.terminate();
        }
    }
}

/// 单条活跃的 `agy acp` JSON-RPC 2.0 进程连接。
pub(crate) struct AcpClient {
    writer: mpsc::Sender<WriteFrame>,
    writer_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    next_id: AtomicU64,
    pending: PendingReplies,
    live: Arc<AtomicBool>,
    stderr_tail: Arc<Mutex<String>>,
    login_email: Arc<Mutex<Option<String>>>,
    child: Arc<Mutex<Option<Child>>>,
    pub(crate) initialize_result: Mutex<Value>,
    // 在收帧入口登记表单，防止业务处理/落盘尚未完成时，普通 prompt 抢先成为问题答案。
    elicitations: Arc<Mutex<HashSet<String>>>,
    // 顺序屏障：保证回执和反向请求不会先于排在它们之前的通知被处理，说明见 `order_barrier.rs`。
    order: Arc<OrderBarriers>,
    // 最近一次收到或发出任何帧的时间（毫秒），空闲回收据此判断该进程是否还有动静。
    activity_ms: Arc<AtomicU64>,
    tree: Arc<ProcessTree>,
}

impl Drop for AcpClient {
    fn drop(&mut self) {
        self.live.store(false, Ordering::Release);
        // 最后一份 Arc<AcpClient> 丢弃时立即终止整棵进程树与根进程，
        // 确保取消/中止路径（如 prewarm_task abort）绝不遗留孤儿进程占用会话锁或阻塞升级。
        self.tree.terminate();
        if let Ok(mut slot) = self.child.try_lock()
            && let Some(mut c) = slot.take()
        {
            let _ = c.start_kill();
        }
    }
}

pub(crate) struct AcpChannels {
    pub updates: mpsc::UnboundedReceiver<Value>,
    pub requests: mpsc::UnboundedReceiver<OrderedRequest>,
}

impl AcpClient {
    /// 启动指定本机或 WSL 环境中的 `agy acp` 进程；恢复桌面 App/IDE 历史会话时可传官方 `--app-data-dir` 参数，
    /// 选择“无限制模式”时传递官方 `--dangerously-skip-permissions` 参数，
    /// 自动压缩阈值通过官方 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 环境变量传入（已设上下文大小时传换算后的精确 Token 数如 `570000`，否则传百分比默认 `95%`，需 agy >= 1.5.15）。
    /// 用户要求（2026-12-05）：运行期间一律禁用 agy 自带的后台自动更新（`AGY_CLI_DISABLE_AUTO_UPDATE=true`，值必须是 `true`），
    /// 更新由 `agy_update` 在启动时和实例空闲时用官方 `agy update` 完成；进程存活期间在 `agy_update` 里登记（只计数，更新据此让路，不会让启动等待）。
    pub(crate) async fn spawn(
        config: &EnvConfig,
        cwd: &str,
        linux_cwd: &str,
        app_data_dir: Option<&str>,
        dangerously_skip_permissions: bool,
        auto_compact_override: Option<&str>,
    ) -> anyhow::Result<(Arc<Self>, AcpChannels)> {
        Self::spawn_with_kind(
            super::agy_update::LeaseKind::Session,
            config,
            cwd,
            linux_cwd,
            app_data_dir,
            dangerously_skip_permissions,
            auto_compact_override,
        )
        .await
    }

    /// 后台辅助探测（订阅等级、模型目录）用的 `agy acp`：不算会话活动（见 `agy_update::LeaseKind::Helper`）。
    pub(crate) async fn spawn_helper(
        config: &EnvConfig,
        cwd: &str,
        linux_cwd: &str,
        app_data_dir: Option<&str>,
        dangerously_skip_permissions: bool,
        auto_compact_override: Option<&str>,
    ) -> anyhow::Result<(Arc<Self>, AcpChannels)> {
        Self::spawn_with_kind(
            super::agy_update::LeaseKind::Helper,
            config,
            cwd,
            linux_cwd,
            app_data_dir,
            dangerously_skip_permissions,
            auto_compact_override,
        )
        .await
    }

    async fn spawn_with_kind(
        kind: super::agy_update::LeaseKind,
        config: &EnvConfig,
        cwd: &str,
        linux_cwd: &str,
        app_data_dir: Option<&str>,
        dangerously_skip_permissions: bool,
        auto_compact_override: Option<&str>,
    ) -> anyhow::Result<(Arc<Self>, AcpChannels)> {
        config.validate()?;
        // 登记这个 agy 进程，更新据此让路。登记只是计数：用户要求启动会话任何情况下都不能被更新拖住，
        // 所以这里既不加锁也不等待，更新进行中也立即往下启动。
        let lease = match kind {
            super::agy_update::LeaseKind::Session => super::agy_update::lease(config),
            super::agy_update::LeaseKind::Helper => super::agy_update::lease_helper(config),
        };
        let mut command = Self::acp_command(
            config,
            cwd,
            linux_cwd,
            app_data_dir,
            dangerously_skip_permissions,
            auto_compact_override,
        )?;
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        Self::spawn_command_leased(command, Some(lease)).await
    }

    /// 构造 `agy acp` 启动命令（不含管道与 kill_on_drop）；独立成函数以便核对参数与环境变量。
    fn acp_command(
        config: &EnvConfig,
        cwd: &str,
        linux_cwd: &str,
        app_data_dir: Option<&str>,
        dangerously_skip_permissions: bool,
        auto_compact_override: Option<&str>,
    ) -> anyhow::Result<Command> {
        let verified_data_dir = app_data_dir.filter(|dir| super::local_store::valid_app_data_dir(dir));
        let command = if config.is_local() {
            let mut cmd = crate::process::hidden_tokio_command(&config.executable);
            cmd.env(
                super::quota_tui::AGY_DISABLE_AUTO_UPDATE_ENV,
                super::quota_tui::AGY_DISABLE_AUTO_UPDATE_VALUE,
            );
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
            cmd.args([
                "env",
                &format!(
                    "{}={}",
                    super::quota_tui::AGY_DISABLE_AUTO_UPDATE_ENV,
                    super::quota_tui::AGY_DISABLE_AUTO_UPDATE_VALUE
                ),
            ]);
            if let Some(value) = auto_compact_override {
                cmd.arg(format!("AGY_CLI_AUTO_COMPACT_OVERRIDE={value}"));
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
        Ok(command)
    }

    /// 仅测试用：用夹具命令代替真实 agy，不登记更新租约。
    #[cfg(test)]
    pub(crate) async fn spawn_command(command: Command) -> anyhow::Result<(Arc<Self>, AcpChannels)> {
        Self::spawn_command_leased(command, None).await
    }

    /// `lease` 由读帧任务持有，进程退出（stdout 关闭）后随任务结束释放，期间 `agy update` 不会执行。
    async fn spawn_command_leased(
        mut command: Command,
        lease: Option<super::agy_update::AgyProcessLease>,
    ) -> anyhow::Result<(Arc<Self>, AcpChannels)> {
        // 更新进行中替换 agy 的瞬间，可执行文件路径可能短暂不存在或被占用，启动会失败：只在更新进行中、
        // 且只对启动失败重试几次（每次 1 秒），不让用户因此看到一次失败的会话启动；没有更新时一次失败就如实返回。
        let mut attempts = 0u8;
        let mut child = loop {
            match command.spawn() {
                Ok(child) => break child,
                Err(_) if attempts < 3 && lease.as_ref().is_some_and(|l| l.update_in_flight()) => {
                    attempts += 1;
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                Err(error) => return Err(error).context("无法启动 Antigravity ACP CLI"),
            }
        };
        let tree = Arc::new(ProcessTree::attach(&child));
        let stdin = child.stdin.take().context("Antigravity ACP stdin 不可用")?;
        let stdout = child.stdout.take().context("Antigravity ACP stdout 不可用")?;
        let stderr = child.stderr.take().context("Antigravity ACP stderr 不可用")?;
        let child = Arc::new(Mutex::new(Some(child)));

        let (writer, writer_task) = spawn_writer(stdin, WRITE_TIMEOUT);
        let pending: PendingReplies = Arc::new(Mutex::new(HashMap::new()));
        let live = Arc::new(AtomicBool::new(true));
        let stderr_tail = Arc::new(Mutex::new(String::new()));
        let (update_tx, update_rx) = mpsc::unbounded_channel();
        let (request_tx, request_rx) = mpsc::unbounded_channel();
        let elicitations = Arc::new(Mutex::new(HashSet::new()));
        let read_elicitations = elicitations.clone();
        let order = Arc::new(OrderBarriers::default());
        let read_order = order.clone();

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

        let activity_ms = Arc::new(AtomicU64::new(crate::now_ms()));
        let read_activity = activity_ms.clone();
        let read_pending = pending.clone();
        let read_live = live.clone();
        let read_stderr = stderr_tail.clone();
        // 使用 Weak 引用传入读帧任务，绝不延长 ProcessTree（Windows KILL_ON_JOB_CLOSE）与 Child（kill_on_drop）的生命周期，
        // 确保外层 AcpClient 在中止/取消路径被直接丢弃时仍立即终止整棵进程树。
        let read_tree = Arc::downgrade(&tree);
        let read_child = Arc::downgrade(&child);
        tokio::spawn(async move {
            let _lease = lease;
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            let (reason, terminate_orphan) = loop {
                line.clear();
                let read = (&mut reader)
                    .take((MAX_FRAME_BYTES + 1) as u64)
                    .read_until(b'\n', &mut line)
                    .await;
                let size = match read {
                    Ok(0) => break (String::from("Antigravity ACP 进程已退出"), false),
                    Ok(size) => size,
                    Err(error) => break (format!("读取 Antigravity ACP 输出失败：{error}"), true),
                };
                if size > MAX_FRAME_BYTES {
                    break (String::from("Antigravity ACP 输出帧超过 32 MiB 上限"), true);
                }
                let text = String::from_utf8_lossy(&line);
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                read_activity.store(crate::now_ms(), Ordering::Relaxed);
                if trimmed.starts_with(ANTIGRAVITY_AUTH_STDOUT_PREFIX) {
                    // 未登录环境下 agy acp 收到 authenticate 会打印 OAuth 链接并阻塞等待浏览器回调；
                    // Elves 不在后台探测或普通请求中无限阻塞，立即按 401 返回登录指引。
                    let mut waiters = read_pending.lock().await;
                    for (_, reply) in waiters.drain() {
                        // 合成的失败回包同样要排在已入队的通知之后：此前读到的文字帧可能还在队列里，
                        // 请求方若先收尾轮次，这些帧会落到已结束的轮次之后。
                        let order = if reply.ordered { enqueue_order_marker(&read_order, &update_tx) } else { None };
                        let _ = reply.tx.send((Err(ApiError::new(
                            401,
                            "Antigravity 实例尚未登录，请先在目标环境执行 `agy` 或 `agy acp --login` 完成登录后重试",
                        )
                        .into()), order));
                    }
                    break (String::from("Antigravity 实例尚未登录，已停止等待交互式 OAuth"), true);
                }
                let Ok(frame) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                let has_method = frame.get("method").and_then(Value::as_str).is_some();
                let has_id = frame.get("id").is_some_and(|id| !id.is_null());
                if frame["method"] == "$/cancel_request" {
                    if let Some(id) = frame["params"].get("requestId").filter(|id| !id.is_null()) {
                        // 取消与请求走同一有序通道，不能先处理取消、再迟到登记已失效的表单。
                        let _ = request_tx.send(OrderedRequest {
                            request: AcpIncomingRequest {
                                id: id.clone(), method: "$/cancel_request".into(),
                                params: frame["params"].clone(),
                            },
                            order: None,
                        });
                    }
                } else if has_method && has_id {
                    let method = frame["method"].as_str().unwrap_or_default().to_owned();
                    if method == "elicitation/create"
                        && !read_elicitations.lock().await.insert(frame["id"].to_string()) {
                        // 重放可能排在业务答复之后才被消费，收帧处就去重，避免已答问题再次登记。
                        continue;
                    }
                    // 屏障帧先进通知队列，再交付请求：请求消费者等通知泵处理完排在它之前的通知再登记，
                    // 审批/问答卡就不会早于它所属的工具卡出现；通知泵本身从不等待请求。
                    let order = enqueue_order_marker(&read_order, &update_tx);
                    let _ = request_tx.send(OrderedRequest {
                        request: AcpIncomingRequest {
                            id: frame["id"].clone(),
                            method,
                            params: frame.get("params").cloned().unwrap_or(Value::Null),
                        },
                        order,
                    });
                } else if has_method {
                    // Agent 发来的同名帧不是屏障，丢弃，避免它按可猜的编号提前放行真正的屏障。
                    if !super::order_barrier::is_barrier_method(&frame) {
                        let _ = update_tx.send(frame);
                    }
                } else if has_id {
                    if let Some(id) = frame["id"].as_u64()
                        && let Some(reply) = read_pending.lock().await.remove(&id)
                    {
                        // 用户要求（AGY-009）同一条原生回复不得被拆成两条消息：`session/prompt` 的回执与通知帧走不同通道，
                        // 先在通知队列里追加屏障帧，再把结果连同等待句柄交给请求方；请求方等通知泵追上后才返回，
                        // 轮次收尾因此不会先于回执之前到达的最后几个文字片段。
                        let order = if reply.ordered { enqueue_order_marker(&read_order, &update_tx) } else { None };
                        let result = if let Some(error) = frame.get("error").filter(|v| !v.is_null()) {
                            let code = error["code"].as_i64().unwrap_or(-32603);
                            let msg = error["message"].as_str().unwrap_or("ACP 请求失败");
                            Err(map_acp_rpc_error(code, msg, error.get("data")))
                        } else {
                            Ok(frame.get("result").cloned().unwrap_or(Value::Null))
                        };
                        let _ = reply.tx.send((result, order));
                    }
                }
            };
            if terminate_orphan {
                // 超大帧、读错或未登录主动中断收帧时先持锁终止并等待原生子进程彻底退出，再将 live 置 false：
                // 既避免 is_live()==false 后活进程滞留自锁，也防止并发 close/close_gracefully 看到 None 提前释放关闭租约。
                if let Some(tree) = read_tree.upgrade() {
                    tree.terminate();
                }
                if let Some(child_lock) = read_child.upgrade() {
                    let mut slot = child_lock.lock().await;
                    if let Some(c) = slot.as_mut() {
                        let _ = c.start_kill();
                        let _ = tokio::time::timeout(Duration::from_secs(3), c.wait()).await;
                    }
                    slot.take();
                }
            }
            read_live.store(false, Ordering::Release);
            let tail = read_stderr.lock().await.trim().to_owned();
            let detail = if tail.is_empty() {
                reason
            } else {
                format!("{reason}（{}）", tail.chars().take(240).collect::<String>())
            };
            let mut waiters = read_pending.lock().await;
            for (_, reply) in waiters.drain() {
                // 断开前已读到的通知还在队列里，合成的 503 也要排在它们之后，否则轮次会先以错误收尾，
                // 随后才处理的文字帧落成已结束轮次之后的新消息。此处 `update_tx` 仍然存活，屏障帧排在已入队帧之后。
                let order = if reply.ordered { enqueue_order_marker(&read_order, &update_tx) } else { None };
                let _ = reply.tx.send((Err(ApiError::new(503, detail.clone()).into()), order));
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
                child,
                initialize_result: Mutex::new(Value::Null),
                elicitations,
                order,
                activity_ms,
                tree,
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

    /// 距最近一次收发任何帧过去了多久；空闲回收用它判断进程是否还有动静（含被动唤醒推送的帧）。
    pub(super) fn idle_for(&self) -> Duration {
        Duration::from_millis(
            crate::now_ms().saturating_sub(self.activity_ms.load(Ordering::Relaxed)),
        )
    }

    /// 是否还有已发出但未收到回执的请求（如正在加载会话、切换模式）；有则不能当作空闲。
    pub(super) async fn has_in_flight_requests(&self) -> bool {
        !self.pending.lock().await.is_empty()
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
            child: Arc::new(Mutex::new(None)),
            initialize_result: Mutex::new(Value::Null),
            elicitations: Arc::new(Mutex::new(HashSet::new())),
            order: Arc::new(OrderBarriers::default()),
            activity_ms: Arc::new(AtomicU64::new(crate::now_ms())),
            tree: Arc::new(ProcessTree::default()),
        })
    }

    /// 顺序屏障：通知泵挂载/释放、读到屏障帧时放行等待方。
    pub(super) fn order(&self) -> &Arc<OrderBarriers> {
        &self.order
    }

    pub(crate) async fn close(&self) {
        self.live.store(false, Ordering::Release);
        // 先结束整棵进程树，再持 child 锁收尾根进程，防止并发收尾提前返回。
        self.tree.terminate();
        let mut slot = self.child.lock().await;
        if let Some(child) = slot.as_mut() {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
        }
        slot.take();
    }

    /// 空闲回收用的优雅关闭：关闭 stdin 让原生 CLI 自己落盘并退出（直接强杀会留下过期的 RUNNING 摘要），
    /// 等待至多 `wait`；超时则退回强制结束整棵进程树。根进程退出后仍会清理它遗留的子进程。
    pub(crate) async fn close_gracefully(&self, wait: Duration) {
        self.live.store(false, Ordering::Release);
        if let Some(task) = self.writer_task.lock().await.take() {
            task.abort();
            let _ = task.await;
        }
        let mut slot = self.child.lock().await;
        if let Some(child) = slot.as_mut() {
            if tokio::time::timeout(wait, child.wait()).await.is_err() {
                self.tree.terminate();
                let _ = child.start_kill();
                let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
            }
        }
        slot.take();
        // 根进程已退出：清理它遗留的 MCP 等子进程，避免成为孤儿长期占用资源。
        self.tree.terminate();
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
        // 根进程已按原生流程退出并落盘：再清理它遗留的子进程。
        self.tree.terminate();
        Ok(())
    }

    async fn write_frame(&self, frame: &Value) -> anyhow::Result<()> {
        self.activity_ms.store(crate::now_ms(), Ordering::Relaxed);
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
        // 只有 `session/prompt` 的回执需要排在前面的通知之后；登记必须在写入前完成，收帧任务读到回执时才能看到。
        self.pending.lock().await.insert(id, PendingReply { tx, ordered: method == "session/prompt" });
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
            Ok((result, order)) => {
                // 用户要求（AGY-009）：原生回复的最后几个文字帧不能晚于轮次收尾被处理，否则会在已完成的
                // 助手消息之后新建第二条消息，把同一条 Markdown 链接切成两段。回执（含 RPC 错误回执）
                // 交给调用方之前，先等通知泵处理完排在它前面的全部通知；连接中断时没有等待句柄，不会白等。
                if let Some(order) = order {
                    order.wait("prompt").await;
                }
                result.map_err(Into::into)
            }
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

    /// 标准 ACP `session/fork`：从源会话当前最新进度创建独立新会话（原会话与工作区文件不变）。
    /// 该请求会实际创建原生会话并落盘：写入后发生超时（504）或断连（503）必须标记 `outcome_unknown = true`，
    /// 防止可靠回执误判为“未发送失败”并放行前端重复创建分支；明确的 JSON-RPC 拒绝与写前失败保持 `outcome_unknown = false`。
    pub(crate) async fn session_fork(
        &self,
        session_id: &str,
        cwd: &str,
    ) -> anyhow::Result<Value> {
        let result = self
            .request_with_timeout(
                "session/fork",
                json!({
                    "sessionId": session_id,
                    "cwd": cwd,
                    "mcpServers": [],
                }),
                Some(RPC_TIMEOUT),
            )
            .await;
        result.map_err(map_mutating_rpc_error)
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
        result.map_err(map_mutating_rpc_error)
    }

    pub(crate) async fn session_cancel(&self, session_id: &str) -> anyhow::Result<()> {
        self.notify("session/cancel", json!({ "sessionId": session_id }))
            .await
    }
}

/// 将有副作用 ACP RPC（`session/prompt`、`session/fork`）的传输异常映射为准确的 `outcome_unknown` 语义：
/// 明确的原生 JSON-RPC 拒绝与写前失败（`dispatched == false`）保持 `outcome_unknown = false`；
/// 写后断连或超时（`dispatched == true` / 503 / 504）可能已落盘生效，标记 `outcome_unknown = true` 阻止重复提交。
fn map_mutating_rpc_error(failure: anyhow::Error) -> anyhow::Error {
    if failure.is::<AcpRpcFailure>() {
        return failure;
    }
    if let Some(dispatch) = failure.downcast_ref::<crate::service_transport::DispatchFailure>() {
        let mut mapped = ApiError::new(503, failure.to_string());
        mapped.outcome_unknown = dispatch.dispatched;
        return mapped.into();
    }
    if let Some(api) = failure
        .downcast_ref::<ApiError>()
        .filter(|e| matches!(e.code, 503 | 504))
    {
        let mut mapped = api.clone();
        mapped.outcome_unknown = true;
        return mapped.into();
    }
    failure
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

/// 识别官方 `agy acp` 返回的会话不存在错误（1.5.20/1.5.23 统一使用标准 JSON-RPC `-32002`，旧版可能返回 `trajectory not found`）。
/// 绝不将上游模型/资源 HTTP 404（如 `-32603` + `statusCode: 404`）或 401 未认证误判为会话不存在，避免误杀健康连接。
pub(super) fn is_session_not_found(failure: &anyhow::Error) -> bool {
    if let Some(e) = failure.downcast_ref::<AcpRpcFailure>() {
        return e.api.code == 404
            && (e.code == -32002
                || e.native_message
                    .to_ascii_lowercase()
                    .contains("trajectory not found"));
    }
    failure.downcast_ref::<ApiError>().is_some_and(|e| {
        if e.code != 404 {
            return false;
        }
        let lower = e.message.to_ascii_lowercase();
        lower.contains("session not found")
            || lower.contains("trajectory not found")
            || (lower.contains("conversation") && lower.contains("not found"))
    })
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
    // agy 1.5.20/1.5.23 对未知 sessionId 及跨应用会话统一返回标准 JSON-RPC -32002（Resource Not Found），
    // 明确映射为 404，避免回落为模糊的本地 503 兜底或触发无效的 session/load 重试。
    if code == -32002 || lower.contains("trajectory not found") {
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

        // agy 1.5.20/1.5.23 标准 -32002 必须映射为 404 且识别为 session_not_found，同时不伪造上游 HTTP 前缀。
        let missing_session = map_acp_rpc_error(-32002, "session not found", None);
        assert!(is_session_not_found(&missing_session));
        assert_eq!(
            missing_session.downcast_ref::<ApiError>().map(|e| e.code),
            Some(404)
        );
        let projected_missing = turn_error(&missing_session);
        assert_eq!(projected_missing["code"], -32002);
        assert_eq!(projected_missing["statusCode"], 404);
        assert_eq!(projected_missing["statusCodeSource"], "localFallback");
        assert!(projected_missing.get("upstreamStatusCode").is_none());

        // 旧版 `trajectory not found` 仍识别为会话缺失。
        let legacy_missing = map_acp_rpc_error(-32603, "Trajectory not found for id", None);
        assert!(is_session_not_found(&legacy_missing));

        // 非会话缺失的上游 HTTP 404（如模型不存在）与带认证文案的 -32002 绝不得误判为 session_not_found。
        let model_404 = map_acp_rpc_error(
            -32603,
            "models/foo not found",
            Some(&json!({"statusCode": 404})),
        );
        assert_eq!(model_404.downcast_ref::<ApiError>().map(|e| e.code), Some(404));
        assert!(
            !is_session_not_found(&model_404),
            "上游模型 404 不得被误判为会话不存在"
        );
        let raw_http_404 = map_acp_rpc_error(404, "Not Found", None);
        assert!(!is_session_not_found(&raw_http_404));

        let auth_with_32002 = map_acp_rpc_error(-32002, "Authentication required", None);
        assert!(needs_login(&auth_with_32002));
        assert!(
            !is_session_not_found(&auth_with_32002),
            "认证错误即使 code=-32002 也不得误判为 session_not_found"
        );

        let bare_model_404 = anyhow::Error::new(ApiError::new(404, "models/bar not found"));
        assert!(!is_session_not_found(&bare_model_404));
        let bare_session_404 = anyhow::Error::new(ApiError::new(404, "conversation \"abc\" not found"));
        assert!(is_session_not_found(&bare_session_404));
    }

    // ---- 更新治理：启动参数与租约（用户要求 2026-12-05，见 agy_update）----

    fn command_args(command: &Command) -> Vec<String> {
        command.as_std().get_args().map(|a| a.to_string_lossy().into_owned()).collect()
    }

    fn command_env(command: &Command, key: &str) -> Option<Option<String>> {
        command
            .as_std()
            .get_envs()
            .find(|(name, _)| *name == key)
            .map(|(_, value)| value.map(|v| v.to_string_lossy().into_owned()))
    }

    #[test]
    fn acp_command_disables_auto_update_but_keeps_the_other_launch_options() {
        let local = EnvConfig {
            executable: std::env::temp_dir().join("agy.exe").to_string_lossy().into_owned(),
            ..Default::default()
        };
        let plain = AcpClient::acp_command(&local, "", "", None, false, None).unwrap();
        // 值必须是 `true`：T3 Code 的实机注释指出 `1` 仍会让 agy 自更新。
        assert_eq!(command_env(&plain, "AGY_CLI_DISABLE_AUTO_UPDATE"), Some(Some("true".into())));
        assert_eq!(command_env(&plain, "AGY_CLI_AUTO_COMPACT_OVERRIDE"), None);
        assert_eq!(command_args(&plain), vec!["acp"]);

        let full = AcpClient::acp_command(&local, "", "", Some("antigravity-cli"), true, Some("570000")).unwrap();
        assert_eq!(command_env(&full, "AGY_CLI_DISABLE_AUTO_UPDATE"), Some(Some("true".into())));
        assert_eq!(command_env(&full, "AGY_CLI_AUTO_COMPACT_OVERRIDE"), Some(Some("570000".into())));
        assert_eq!(
            command_args(&full),
            vec!["acp", "--dangerously-skip-permissions", "--app-data-dir", "antigravity-cli"]
        );

        if cfg!(windows) {
            let wsl = EnvConfig {
                distribution: "acp-cmd-test".into(),
                user: "tester".into(),
                executable: "/home/tester/.local/bin/agy".into(),
            };
            let args = command_args(&AcpClient::acp_command(&wsl, "", "/work", None, true, Some("95%")).unwrap());
            let env_at = args.iter().position(|a| a == "env").expect("WSL 命令必须经 env 传递环境变量");
            assert_eq!(
                &args[env_at..],
                [
                    "env",
                    "AGY_CLI_DISABLE_AUTO_UPDATE=true",
                    "AGY_CLI_AUTO_COMPACT_OVERRIDE=95%",
                    "/home/tester/.local/bin/agy",
                    "acp",
                    "--dangerously-skip-permissions",
                ]
            );
            // 没有压缩阈值时也必须带禁用变量（此前只有设了阈值才会经 env）。
            let bare = command_args(&AcpClient::acp_command(&wsl, "", "", None, false, None).unwrap());
            let env_at = bare.iter().position(|a| a == "env").unwrap();
            assert_eq!(
                &bare[env_at..],
                ["env", "AGY_CLI_DISABLE_AUTO_UPDATE=true", "/home/tester/.local/bin/agy", "acp"]
            );
        }
    }

    #[cfg(windows)]
    fn fixture_command(path: &std::path::Path) -> Command {
        let mut command = crate::process::hidden_tokio_command(path);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        command
    }

    /// 注意必须用真正的 `.exe`：Windows 下 `.cmd` 会经 `cmd.exe` 启动，文件不存在时 `spawn` 照样成功，测不到启动失败。
    #[cfg(windows)]
    fn copy_of_cmd_exe(target: &std::path::Path) {
        let cmd_exe = std::env::var_os("ComSpec").expect("Windows 总有 ComSpec");
        std::fs::copy(cmd_exe, target).unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn spawn_retries_briefly_while_an_update_replaces_the_executable() {
        // 用户要求启动会话不能被更新影响：更新替换 agy 的瞬间可执行文件短暂不存在，启动会失败，
        // 此时应在更新进行中重试几次，而不是把一次失败的会话启动交给用户。
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("late-agy.exe");
        let config = EnvConfig {
            distribution: "spawn-retry-test".into(),
            user: "tester".into(),
            executable: "/home/tester/.local/bin/agy".into(),
        };
        super::super::agy_update::set_updating_for_test(&config, true);
        let lease = super::super::agy_update::lease(&config);
        let writer = tokio::spawn({
            let exe = exe.clone();
            async move {
                tokio::time::sleep(Duration::from_millis(600)).await;
                copy_of_cmd_exe(&exe);
            }
        });
        let mut command = fixture_command(&exe);
        command.args(["/c", "ping", "-n", "20", "127.0.0.1"]);
        let started = std::time::Instant::now();
        let (client, _channels) = AcpClient::spawn_command_leased(command, Some(lease))
            .await
            .expect("更新进行中的启动失败应被重试");
        let elapsed = started.elapsed();
        assert!(
            elapsed >= Duration::from_millis(500),
            "文件出现之前启动是失败的，能成功说明确实重试过：{elapsed:?}"
        );
        assert!(elapsed < Duration::from_secs(4), "重试要有上限，不能拖住会话启动");
        client.close().await;
        writer.await.unwrap();
        super::super::agy_update::set_updating_for_test(&config, false);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn spawn_failure_without_an_update_is_reported_immediately() {
        // 没有更新时的启动失败是真故障（路径错误、被删除），必须立刻如实返回，不能靠重试掩盖。
        let dir = tempfile::tempdir().unwrap();
        let config = EnvConfig {
            distribution: "spawn-no-retry-test".into(),
            user: "tester".into(),
            executable: "/home/tester/.local/bin/agy".into(),
        };
        let lease = super::super::agy_update::lease(&config);
        let started = std::time::Instant::now();
        let result = AcpClient::spawn_command_leased(
            fixture_command(&dir.path().join("missing-agy.exe")),
            Some(lease),
        )
        .await;
        assert!(result.is_err(), "不存在的可执行文件必须启动失败");
        assert!(
            started.elapsed() < Duration::from_millis(900),
            "没有更新时不应等待重试"
        );
    }

    #[tokio::test]
    async fn running_acp_process_holds_the_update_lease_until_it_exits() {
        let config = EnvConfig {
            distribution: "acp-lease-test".into(),
            user: "tester".into(),
            executable: "/home/tester/.local/bin/agy".into(),
        };
        let lease = super::super::agy_update::lease(&config);
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args(["-e", "process.stdin.resume();"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let (client, _channels) = AcpClient::spawn_command_leased(command, Some(lease)).await.unwrap();
        assert!(super::super::agy_update::in_use(&config), "进程存活期间不能更新");
        client.close().await;
        // 进程被结束后读帧任务收到 EOF 并释放租约。
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while super::super::agy_update::in_use(&config) {
            assert!(std::time::Instant::now() < deadline, "进程退出后租约应释放");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    // ---- 整棵进程树终止（用户要求 2026-12-05：回收或关闭 agy 时不能留下它拉起的子进程）----
    // Windows 没有进程树概念：实测只结束根进程时，agy 的 MCP 子进程（不读 stdin）会继续存活，
    // 因此用作业对象整树结束。用 node 子进程模拟“根进程再拉起一个不读 stdin 的子进程”。
    // 注意：libuv 在 Windows 上会把 `child_process.spawn` 的子进程放进自己的 KILL_ON_JOB_CLOSE 作业，
    // 根进程一死就被它自己清掉；必须用 `detached: true` 让子进程脱离，才能像真实 agy 的 MCP 子进程那样遗留，
    // 否则即使关闭逻辑什么都不做测试也会通过（已用“临时禁用 terminate”的反向验证确认过这一点）。

    #[cfg(windows)]
    async fn process_alive(pid: u64) -> bool {
        let mut command = crate::process::hidden_tokio_command("node");
        command.args([
            "-e",
            &format!("try{{process.kill({pid},0);console.log('alive')}}catch(e){{console.log('dead')}}"),
        ]);
        let output = command.output().await.unwrap();
        String::from_utf8_lossy(&output.stdout).trim() == "alive"
    }

    #[cfg(windows)]
    async fn wait_until_dead(pid: u64) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while std::time::Instant::now() < deadline {
            if !process_alive(pid).await {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }

    /// 根进程拉起一个长期存活且不读 stdin 的子进程，并通过通知帧告知其 PID。
    #[cfg(windows)]
    async fn spawn_process_tree_fixture(exit_when_stdin_ends: bool) -> (Arc<AcpClient>, u64) {
        let exit = if exit_when_stdin_ends { "process.stdin.on('end',()=>process.exit(0));" } else { "" };
        let script = format!(
            "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{{}},1000)'],{{stdio:'ignore',detached:true}});\
             console.log(JSON.stringify({{jsonrpc:'2.0',method:'fixture/child',params:{{pid:c.pid}}}}));\
             process.stdin.resume();{exit}"
        );
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args(["-e", &script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let (client, mut channels) = AcpClient::spawn_command(command).await.unwrap();
        let frame = tokio::time::timeout(Duration::from_secs(10), channels.updates.recv())
            .await
            .expect("应收到子进程 PID 通知")
            .unwrap();
        let pid = frame["params"]["pid"].as_u64().unwrap();
        assert!(process_alive(pid).await, "关闭前子进程应在运行");
        (client, pid)
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn close_terminates_the_whole_process_tree() {
        let (client, child_pid) = spawn_process_tree_fixture(false).await;
        client.close().await;
        assert!(wait_until_dead(child_pid).await, "强制关闭后根进程拉起的子进程也必须结束");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn graceful_close_waits_for_the_root_then_cleans_leftover_children() {
        let (client, child_pid) = spawn_process_tree_fixture(true).await;
        client.close_gracefully(Duration::from_secs(10)).await;
        assert!(!client.is_live());
        assert!(wait_until_dead(child_pid).await, "根进程自行退出后遗留的子进程必须被清理");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn graceful_close_falls_back_to_killing_the_tree_when_the_root_ignores_stdin_eof() {
        // 根进程不会因 stdin 结束而退出：超时后必须强制结束整棵进程树，而不是一直挂着。
        let (client, child_pid) = spawn_process_tree_fixture(false).await;
        let started = std::time::Instant::now();
        client.close_gracefully(Duration::from_millis(300)).await;
        assert!(started.elapsed() < Duration::from_secs(8));
        assert!(wait_until_dead(child_pid).await, "超时回退强杀后，子进程也必须结束");
    }

    // ---- 顺序屏障：客户端层（真实 stdout 读取任务 + 自定义消费者）----

    /// 用 node 模拟 agy：收到 `fixture/emit` 就把 `frames` 逐行写到 stdout，再答复空结果。
    async fn order_fixture() -> (Arc<AcpClient>, AcpChannels) {
        order_fixture_with("").await
    }

    /// `extra` 是在默认答复之前执行的脚本片段（可用 `q`），用于模拟进程中途退出等场景。
    async fn order_fixture_with(extra: &str) -> (Arc<AcpClient>, AcpChannels) {
        let script = format!("require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{\
            const q=JSON.parse(line);if(q.id===undefined)return;\
            if(q.method==='fixture/emit')for(const f of q.params.frames)console.log(JSON.stringify(f));\
            {extra}\
            console.log(JSON.stringify({{id:q.id,result:{{}}}}));}});");
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args(["-e", script.as_str()])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
        client.request_with_timeout("fixture/ping", json!({}), Some(Duration::from_secs(10))).await.unwrap();
        (client, channels)
    }

    fn chunk_frame(text: &str) -> Value {
        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{
            "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}}})
    }

    fn permission_frame(id: &str) -> Value {
        json!({"jsonrpc":"2.0","id":id,"method":"session/request_permission","params":{"toolCall":{"toolCallId":"t"}}})
    }

    type EventLog = Arc<std::sync::Mutex<Vec<String>>>;

    /// 模拟生产里的两个消费者：通知泵按序处理（每帧可人为变慢）并放行屏障；请求消费者先等屏障再记录。
    fn spawn_consumers(
        client: &Arc<AcpClient>,
        channels: AcpChannels,
        per_update_delay: Duration,
        log: EventLog,
    ) {
        let AcpChannels { mut updates, mut requests } = channels;
        let guard = client.order().attach();
        let pump_client = client.clone();
        let pump_log = log.clone();
        tokio::spawn(async move {
            let _guard = guard;
            while let Some(frame) = updates.recv().await {
                if let Some(id) = crate::antigravity::order_barrier::barrier_id(&frame) {
                    pump_client.order().release(id);
                } else {
                    // 延迟为零时不进定时器：Windows 上 sleep(0) 仍按定时器粒度等待，会把 3000 帧的突发用例拖成数十秒。
                    if !per_update_delay.is_zero() {
                        tokio::time::sleep(per_update_delay).await;
                    }
                    let text = frame["params"]["update"]["content"]["text"].as_str().unwrap_or("?").to_owned();
                    pump_log.lock().unwrap().push(format!("u:{text}"));
                }
            }
        });
        tokio::spawn(async move {
            while let Some(OrderedRequest { request, order }) = requests.recv().await {
                if let Some(order) = order {
                    order.wait("request").await;
                }
                log.lock().unwrap().push(format!("req:{}", request.id.as_str().unwrap_or("?")));
            }
        });
    }

    async fn emit(client: &AcpClient, frames: Vec<Value>) {
        client.request_with_timeout("fixture/emit", json!({"frames": frames}), Some(Duration::from_secs(10))).await.unwrap();
    }

    async fn wait_log_len(log: &EventLog, len: usize) {
        tokio::time::timeout(Duration::from_secs(8), async {
            while log.lock().unwrap().len() < len {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("消费者未在预期时间内处理完");
    }

    // 用户要求（AGY-009）：审批/问答卡不能早于它所属的工具卡出现。通知泵故意很慢时，
    // 排在请求之前的两帧通知也必须先处理完，请求才交给登记逻辑。
    #[tokio::test]
    async fn request_is_handled_only_after_preceding_updates() {
        let (client, channels) = order_fixture().await;
        let log: EventLog = Arc::default();
        spawn_consumers(&client, channels, Duration::from_millis(200), log.clone());
        emit(&client, vec![chunk_frame("u1"), chunk_frame("u2"), permission_frame("r1")]).await;
        wait_log_len(&log, 3).await;
        assert_eq!(*log.lock().unwrap(), ["u:u1", "u:u2", "req:r1"]);
        client.close().await;
    }

    // 响应性：通知泵不等任何请求；请求消费者一直不处理（卡住）时，后续通知照常处理。
    #[tokio::test]
    async fn update_pump_keeps_running_while_a_request_is_unhandled() {
        let (client, channels) = order_fixture().await;
        let AcpChannels { mut updates, requests } = channels;
        let guard = client.order().attach();
        let pump_client = client.clone();
        let processed = Arc::new(AtomicU64::new(0));
        let counter = processed.clone();
        tokio::spawn(async move {
            let _guard = guard;
            while let Some(frame) = updates.recv().await {
                match crate::antigravity::order_barrier::barrier_id(&frame) {
                    Some(id) => pump_client.order().release(id),
                    None => { counter.fetch_add(1, Ordering::AcqRel); }
                }
            }
        });
        let mut frames = vec![permission_frame("stuck")];
        frames.extend((0..50).map(|n| chunk_frame(&format!("c{n}"))));
        emit(&client, frames).await;
        tokio::time::timeout(Duration::from_secs(3), async {
            while processed.load(Ordering::Acquire) < 50 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("请求没有被处理时，通知泵不应被卡住");
        drop(requests);
        client.close().await;
    }

    // 响应性：请求前堆了大量通知时，请求在它们全部处理完之后才交付，且不会被饿死。
    #[tokio::test]
    async fn request_after_large_burst_is_handled_after_all_updates_without_starvation() {
        let (client, channels) = order_fixture().await;
        let log: EventLog = Arc::default();
        spawn_consumers(&client, channels, Duration::ZERO, log.clone());
        let mut frames: Vec<Value> = (0..3000).map(|n| chunk_frame(&n.to_string())).collect();
        frames.push(permission_frame("tail"));
        let started = std::time::Instant::now();
        emit(&client, frames).await;
        wait_log_len(&log, 3001).await;
        let log = log.lock().unwrap();
        assert_eq!(log.last().map(String::as_str), Some("req:tail"), "请求必须排在 3000 帧通知之后");
        assert_eq!(log.iter().filter(|entry| entry.starts_with("u:")).count(), 3000);
        assert!(started.elapsed() < Duration::from_secs(4), "突发后请求不应被拖慢，实际 {:?}", started.elapsed());
        drop(log);
        client.close().await;
    }

    // 响应性：没有积压时请求立即交付，不会因屏障多等到超时上限。
    #[tokio::test]
    async fn request_without_backlog_is_handled_promptly() {
        let (client, channels) = order_fixture().await;
        let log: EventLog = Arc::default();
        spawn_consumers(&client, channels, Duration::ZERO, log.clone());
        let started = std::time::Instant::now();
        emit(&client, vec![permission_frame("solo")]).await;
        wait_log_len(&log, 1).await;
        assert!(started.elapsed() < Duration::from_millis(1000), "无积压时应立即交付，实际 {:?}", started.elapsed());
        client.close().await;
    }

    // 握手阶段通知泵尚未挂载：请求不带等待句柄，原样交付，不能白等超时。
    #[tokio::test]
    async fn request_before_pump_attach_carries_no_order_wait() {
        let (client, channels) = order_fixture().await;
        let AcpChannels { updates: _updates, mut requests } = channels;
        emit(&client, vec![permission_frame("early")]).await;
        let received = tokio::time::timeout(Duration::from_secs(3), requests.recv()).await.unwrap().unwrap();
        assert!(received.order.is_none());
        assert_eq!(received.request.id, json!("early"));
        client.close().await;
    }

    // 进程在输出最后几帧通知后退出：合成的 503 回包也要排在这些通知之后，
    // 否则轮次先以错误收尾，随后处理的文字帧会落成已结束轮次之后的新消息。
    #[tokio::test]
    async fn disconnect_error_reply_waits_for_updates_queued_before_exit() {
        let tail = chunk_frame("tail").to_string();
        let (client, channels) = order_fixture_with(&format!(
            "if(q.method==='session/prompt'){{console.log({});setTimeout(()=>process.exit(0),150);return;}}",
            serde_json::to_string(&tail).unwrap()
        ))
        .await;
        let log: EventLog = Arc::default();
        spawn_consumers(&client, channels, Duration::from_millis(200), log.clone());
        let result = client.request_with_timeout("session/prompt", json!({}), Some(Duration::from_secs(10))).await;
        let at_return = log.lock().unwrap().clone();
        assert!(result.is_err(), "进程退出时未答复的 prompt 应以错误结束");
        assert_eq!(at_return, ["u:tail"], "错误回包返回时，断开前入队的通知必须已处理");
        client.close().await;
    }

    // Agent 发来与屏障帧同名的帧不能进入通知队列，否则可凭递增编号提前放行真正的屏障。
    #[tokio::test]
    async fn agent_cannot_forge_a_barrier_frame() {
        let (client, channels) = order_fixture().await;
        let AcpChannels { mut updates, requests: _requests } = channels;
        emit(&client, vec![
            json!({"jsonrpc":"2.0","method":"$/elves/order_barrier","params":{"barrierId":1}}),
            chunk_frame("real"),
        ])
        .await;
        let first = tokio::time::timeout(Duration::from_secs(3), updates.recv()).await.unwrap().unwrap();
        assert_eq!(first["params"]["update"]["content"]["text"], "real", "伪造的屏障帧应被丢弃");
        client.close().await;
    }

    #[tokio::test]
    async fn dropping_acp_client_without_close_immediately_terminates_child_and_releases_lease() {
        let mut command = crate::process::hidden_tokio_command("node");
        // 故意忽略 stdin EOF（用定时保活句柄），验证不调用 close() 直接 drop(client) 仍能立刻终止子进程，
        // 不会因为读帧任务持有强 Arc 而破坏 kill_on_drop / KILL_ON_JOB_CLOSE。
        command
            .args(["-e", "setInterval(() => {}, 60000);"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let config = EnvConfig {
            distribution: "drop-kill-test".into(),
            user: "tester".into(),
            executable: "/usr/bin/agy".into(),
        };
        let lease = super::super::agy_update::lease(&config);
        let (client, mut channels) = AcpClient::spawn_command_leased(command, Some(lease))
            .await
            .unwrap();
        assert!(super::super::agy_update::in_use(&config));
        drop(client);
        // 子进程被立即终止后，stdout 关闭，updates 通道在短时间内返回 None 且更新租约释放。
        let ended = tokio::time::timeout(Duration::from_secs(3), channels.updates.recv())
            .await
            .expect("直接 drop AcpClient 必须在 3 秒内终止忽略 stdin EOF 的子进程");
        assert!(ended.is_none());
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while super::super::agy_update::in_use(&config) {
            assert!(
                std::time::Instant::now() < deadline,
                "drop AcpClient 后读帧任务持有的更新租约必须及时释放"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}
