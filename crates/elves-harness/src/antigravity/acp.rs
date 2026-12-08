//! Antigravity 官方 CLI 的 ACP（Agent Client Protocol）stdio JSON-RPC 2.0 传输层。
//!
//! 严格遵循 AGENTS.md 约定：所有与 Antigravity 的交互、状态读取、会话管理及能力探测
//! 均只通过官方 `agy acp` 提供的标准 ACP 协议进行，不绕过 CLI 读写内部状态文件或提取凭据。

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, mpsc, oneshot, watch};

use super::super::ApiError;
use super::order_barrier::{OrderBarriers, OrderWait};
use crate::service_transport::{WriteFrame, guarded_write, spawn_writer};

const WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const RPC_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
const STDERR_TAIL_LIMIT: usize = 8192;
const ANTIGRAVITY_AUTH_STDOUT_PREFIX: &str =
    "Open the following link to authenticate the ACP server: ";
/// 注入 WSL `agy acp` 子进程的纯标识环境变量：用于 `/proc/<pid>/environ` 精准区分自家共享宿主与外部进程，不干扰协议与凭据。
pub(crate) const ELVES_ACP_CONN_ID_ENV: &str = "ELVES_ACP_CONN_ID";
/// 多路复用模式下，对 `session/new` / `session/fork` 返回前提前到达的早到帧设置安全上界，避免未认领会话造成内存泄漏。
const EARLY_SESSION_MAX_GROUPS: usize = 64;
const EARLY_SESSION_MAX_FRAMES: usize = 256;
const EARLY_SESSION_TTL: Duration = Duration::from_secs(15);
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

/// 响应方在等待表里的登记：`ordered_session` 非空（`session/prompt`）或旧单会话模式 `ordered_legacy` 为真时，
/// 收帧任务交付结果前会先向对应会话的通知队列追加屏障帧，并把等待句柄随结果一起交给请求方。
struct PendingReply {
    tx: oneshot::Sender<ReplyEnvelope>,
    ordered_legacy: bool,
    ordered_session: Option<String>,
}

type ReplyEnvelope = (anyhow::Result<Value>, Option<OrderWait>);

/// 把屏障帧排入通知队列并返回等待句柄；通知泵未挂载时返回 `None`（没有可等的顺序）。
fn enqueue_order_marker(order: &OrderBarriers, updates: &mpsc::UnboundedSender<Value>) -> Option<OrderWait> {
    order.issue().map(|(marker, wait)| {
        let _ = updates.send(marker);
        wait
    })
}
type PendingReplies = Arc<std::sync::Mutex<HashMap<u64, PendingReply>>>;

/// 在途 `PendingReply` RAII 守卫：无论外层 `tokio::time::timeout` 截断还是 HTTP/WS 任务被取消，
/// 丢弃 Future 时自动从 `pending` 移除未收包条目，彻底防止幽灵请求永久锁死宿主回收。
struct PendingReplyGuard {
    pending: PendingReplies,
    id: u64,
    active: bool,
}

impl PendingReplyGuard {
    fn insert(pending: &PendingReplies, id: u64, reply: PendingReply) -> Self {
        pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, reply);
        Self {
            pending: pending.clone(),
            id,
            active: true,
        }
    }

    fn disarm(&mut self) {
        self.active = false;
    }
}

impl Drop for PendingReplyGuard {
    fn drop(&mut self) {
        if self.active {
            self.pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&self.id);
        }
    }
}

/// 单个会话在共享 `AcpClient` 上的路由通道与独立顺序屏障。
struct SessionRoute {
    token: u64,
    updates: mpsc::UnboundedSender<Value>,
    requests: mpsc::UnboundedSender<OrderedRequest>,
    #[allow(dead_code)]
    order: Arc<OrderBarriers>,
    last_activity_ms: Arc<AtomicU64>,
}

enum EarlyFrame {
    Update(Value),
    Request(AcpIncomingRequest),
}

/// 单连接多路复用路由状态：采用同步 `std::sync::Mutex`，所有临界区仅为 O(1) 内存映射读写，绝不跨 `.await` 持锁。
#[derive(Default)]
struct SessionRouter {
    /// 读帧循环已终止（连接已关闭）：阻止崩溃后迟到的 `attach_session` 插入孤儿路由造成强引用环泄漏。
    closed: bool,
    /// 兼容旧单会话入口（`spawn` / `spawn_helper` / 单元测试）：设置后全部入站帧走默认单通道。
    legacy: Option<SessionRoute>,
    /// 多路复用模式：按 `native_session_id` 精确路由至对应会话的通知泵与请求泵。
    by_session: HashMap<String, SessionRoute>,
    /// `session/new` / `session/fork` 返回前提前到达的带 `sessionId` 帧缓冲，待 `attach_session` 原子接管。
    early: HashMap<String, (Instant, VecDeque<EarlyFrame>)>,
    /// Agent 反向请求 `rpc_id -> native_session_id` 反查表，供不含 `sessionId` 的 `$/cancel_request` 精确路由。
    request_owners: HashMap<String, String>,
    /// 按 `native_session_id` 统计当前在途 RPC 请求数，供会话级空闲回收精准判定。
    in_flight_by_session: HashMap<String, usize>,
    /// 按 `native_session_id` 登记未答复的 `elicitation/create` RPC ID，仅阻塞所属会话的 `session/prompt`。
    elicitations_by_session: HashMap<String, HashSet<String>>,
    /// 旧单会话模式的未答复 `elicitation/create` 集合（用于无 `sessionId` 或 `legacy` 路由）。
    legacy_elicitations: HashSet<String>,
}

impl SessionRouter {
    fn is_legacy(&self) -> bool {
        self.legacy.is_some()
    }

    fn cleanup_evicted_early_frame(&mut self, sid: &str, frame: EarlyFrame) {
        if let EarlyFrame::Request(req) = frame {
            let id_key = req.id.to_string();
            self.request_owners.remove(&id_key);
            if let Some(set) = self.elicitations_by_session.get_mut(sid) {
                set.remove(&id_key);
                if set.is_empty() {
                    self.elicitations_by_session.remove(sid);
                }
            }
        }
    }

    fn cleanup_evicted_early_group(&mut self, sid: &str, frames: VecDeque<EarlyFrame>) {
        for frame in frames {
            self.cleanup_evicted_early_frame(sid, frame);
        }
    }

    fn prune_stale_early(&mut self) {
        if self.early.is_empty() {
            return;
        }
        let now = Instant::now();
        let expired: Vec<String> = self
            .early
            .iter()
            .filter(|(_, (created, _))| now.saturating_duration_since(*created) >= EARLY_SESSION_TTL)
            .map(|(k, _)| k.clone())
            .collect();
        for sid in expired {
            if let Some((_, frames)) = self.early.remove(&sid) {
                self.cleanup_evicted_early_group(&sid, frames);
            }
        }
        while self.early.len() >= EARLY_SESSION_MAX_GROUPS {
            let Some(oldest) = self
                .early
                .iter()
                .min_by_key(|(_, (created, _))| *created)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some((_, frames)) = self.early.remove(&oldest) {
                self.cleanup_evicted_early_group(&oldest, frames);
            }
        }
    }

    fn push_early(&mut self, sid: &str, frame: EarlyFrame) {
        if !self.early.contains_key(sid) {
            self.prune_stale_early();
        }
        let evicted = {
            let (_, queue) = self
                .early
                .entry(sid.to_owned())
                .or_insert_with(|| (Instant::now(), VecDeque::new()));
            let popped = if queue.len() >= EARLY_SESSION_MAX_FRAMES {
                queue.pop_front()
            } else {
                None
            };
            queue.push_back(frame);
            popped
        };
        if let Some(evicted) = evicted {
            self.cleanup_evicted_early_frame(sid, evicted);
        }
    }

    fn record_elicitation(&mut self, sid: Option<&str>, id_key: String) -> bool {
        if self.is_legacy() {
            return self.legacy_elicitations.insert(id_key);
        }
        match sid {
            Some(sid) if !sid.is_empty() => self
                .elicitations_by_session
                .entry(sid.to_owned())
                .or_default()
                .insert(id_key),
            // 多路复用模式下拒绝无 sessionId 的表单污染 legacy_elicitations，防止幽灵表单永久锁死宿主回收。
            _ => false,
        }
    }

    fn clear_elicitation(&mut self, id_key: &str) {
        let now_ms = crate::now_ms();
        let removed_legacy = self.legacy_elicitations.remove(id_key);
        if removed_legacy
            && let Some(route) = &self.legacy
        {
            route.last_activity_ms.store(now_ms, Ordering::Relaxed);
        }
        if let Some(owner) = self.request_owners.remove(id_key) {
            self.touch_session(&owner, now_ms);
            if let Some(set) = self.elicitations_by_session.get_mut(&owner) {
                set.remove(id_key);
                if set.is_empty() {
                    self.elicitations_by_session.remove(&owner);
                }
            }
            return;
        }
        let mut empty_keys = Vec::new();
        let mut touched = Vec::new();
        for (sid, set) in &mut self.elicitations_by_session {
            if set.remove(id_key) {
                touched.push(sid.clone());
                if set.is_empty() {
                    empty_keys.push(sid.clone());
                }
            }
        }
        for sid in touched {
            self.touch_session(&sid, now_ms);
        }
        for sid in empty_keys {
            self.elicitations_by_session.remove(&sid);
        }
    }

    fn has_pending_elicitation_for(&self, sid: Option<&str>) -> bool {
        if self.is_legacy() {
            return !self.legacy_elicitations.is_empty();
        }
        match sid {
            Some(sid) if !sid.is_empty() => self
                .elicitations_by_session
                .get(sid)
                .is_some_and(|set| !set.is_empty()),
            _ => {
                !self.legacy_elicitations.is_empty()
                    || self
                        .elicitations_by_session
                        .values()
                        .any(|set| !set.is_empty())
            }
        }
    }

    fn issue_barrier_for(&self, legacy: bool, session_id: Option<&str>) -> Option<OrderWait> {
        if let Some(route) = self.legacy.as_ref().filter(|_| legacy) {
            return enqueue_order_marker(&route.order, &route.updates);
        }
        if let Some(sid) = session_id
            && let Some(route) = self.by_session.get(sid)
        {
            return enqueue_order_marker(&route.order, &route.updates);
        }
        None
    }

    fn touch_session(&self, sid: &str, now_ms: u64) {
        if let Some(route) = self.by_session.get(sid) {
            route.last_activity_ms.store(now_ms, Ordering::Relaxed);
        }
        if let Some(route) = &self.legacy {
            route.last_activity_ms.store(now_ms, Ordering::Relaxed);
        }
    }
}

/// RAII 在途请求计数守卫：确保写入失败、超时、任务取消或正常完成时均准确递减所属会话的在途计数。
struct SessionInFlightGuard {
    router: Arc<std::sync::Mutex<SessionRouter>>,
    session_id: String,
}

impl SessionInFlightGuard {
    fn acquire(router: &Arc<std::sync::Mutex<SessionRouter>>, session_id: String) -> Self {
        {
            let mut guard = router.lock().unwrap_or_else(|e| e.into_inner());
            *guard
                .in_flight_by_session
                .entry(session_id.clone())
                .or_insert(0) += 1;
            guard.touch_session(&session_id, crate::now_ms());
        }
        Self {
            router: router.clone(),
            session_id,
        }
    }
}

impl Drop for SessionInFlightGuard {
    fn drop(&mut self) {
        let mut guard = self.router.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = guard.in_flight_by_session.get_mut(&self.session_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                guard.in_flight_by_session.remove(&self.session_id);
            }
        }
        guard.touch_session(&self.session_id, crate::now_ms());
    }
}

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

/// 单条活跃的 `agy acp` JSON-RPC 2.0 进程连接（同时支持单会话旧模式与按 `sessionId` 多路复用共享模式）。
pub(crate) struct AcpClient {
    host_id: String,
    os_pid: Option<u32>,
    /// 多路复用共享连接写入串行门锁：与 `codex/runtime.rs` 对齐，防止最多 8 路并发会话同时 `try_send` 撞满容量-1 `spawn_writer` 通道。
    write_gate: Mutex<()>,
    writer: mpsc::Sender<WriteFrame>,
    writer_task: std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// 写入任务异常退出或 15s 写超时标志：即使卡死子进程 stdout 未断、`live` 仍为 `true`，池层也能立即驱逐该坏宿主。
    writer_broken: Arc<AtomicBool>,
    next_id: AtomicU64,
    next_attach_token: AtomicU64,
    pending: PendingReplies,
    live: Arc<AtomicBool>,
    /// 外部 `close*` 方法已接管进程退出等待，读帧任务不再抢先发出 `exited_tx = true`。
    closing_managed: Arc<AtomicBool>,
    exited_tx: Arc<watch::Sender<bool>>,
    exited_rx: watch::Receiver<bool>,
    stderr_tail: Arc<Mutex<String>>,
    login_email: Arc<Mutex<Option<String>>>,
    child: Arc<Mutex<Option<Child>>>,
    pub(crate) initialize_result: Mutex<Value>,
    // 顺序屏障（兼容旧单会话入口；多路复用模式下每个挂载会话各自持有独立的 OrderBarriers）。
    #[allow(dead_code)]
    order: Arc<OrderBarriers>,
    // 多路复用路由、会话级表单登记与在途请求统计。
    router: Arc<std::sync::Mutex<SessionRouter>>,
    // 最近一次收到或发出任何帧的时间（毫秒），空闲回收据此判断进程整体是否还有动静。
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
        let _ = self.exited_tx.send(true);
    }
}

pub(crate) struct AcpChannels {
    pub updates: mpsc::UnboundedReceiver<Value>,
    pub requests: mpsc::UnboundedReceiver<OrderedRequest>,
}

/// 在多路复用共享 `AcpClient` 上挂载单个会话后获得的独立通道、独立顺序屏障、附着代次令牌与会话级活跃时间戳。
pub(crate) struct AttachedSession {
    pub attach_token: u64,
    pub channels: AcpChannels,
    pub order: Arc<OrderBarriers>,
    pub last_activity_ms: Arc<AtomicU64>,
}

impl AcpClient {
    /// 启动支持按 `sessionId` 多路复用的共享 `agy acp` 进程（供 `AcpPool` 分组复用）。
    /// - 本机 Windows 实例通过 `os_pid()` 与 `RmGetList` 协同做 PID 级精准外部占用豁免；
    /// - WSL 实例注入纯标识环境变量 `ELVES_ACP_CONN_ID=<host_id>`，供 `/proc/<pid>/environ` 精准区分自家宿主；
    /// - 仍严格遵循 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 与 `agy_update::LeaseKind::Session` 非阻塞登记。
    pub(crate) async fn spawn_multiplexed(
        config: &EnvConfig,
        cwd: &str,
        linux_cwd: &str,
        app_data_dir: Option<&str>,
        dangerously_skip_permissions: bool,
        auto_compact_override: Option<&str>,
    ) -> anyhow::Result<Arc<Self>> {
        config.validate()?;
        let host_id = uuid::Uuid::new_v4().to_string();
        let lease = super::agy_update::lease(config);
        let mut command = Self::acp_command_with_conn_id(
            config,
            cwd,
            linux_cwd,
            app_data_dir,
            dangerously_skip_permissions,
            auto_compact_override,
            (!config.is_local()).then_some(host_id.as_str()),
        )?;
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let (client, _) =
            Self::spawn_command_inner(command, Some(lease), host_id, false).await?;
        Ok(client)
    }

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
        Self::acp_command_with_conn_id(
            config,
            cwd,
            linux_cwd,
            app_data_dir,
            dangerously_skip_permissions,
            auto_compact_override,
            None,
        )
    }

    fn acp_command_with_conn_id(
        config: &EnvConfig,
        cwd: &str,
        linux_cwd: &str,
        app_data_dir: Option<&str>,
        dangerously_skip_permissions: bool,
        auto_compact_override: Option<&str>,
        wsl_conn_id: Option<&str>,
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
            if let Some(conn_id) = wsl_conn_id.filter(|id| !id.is_empty()) {
                cmd.arg(format!("{ELVES_ACP_CONN_ID_ENV}={conn_id}"));
            }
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

    /// 仅测试用：用夹具命令代替真实 agy，不登记更新租约（旧单会话通道模式）。
    #[cfg(test)]
    pub(crate) async fn spawn_command(command: Command) -> anyhow::Result<(Arc<Self>, AcpChannels)> {
        Self::spawn_command_leased(command, None).await
    }

    /// 仅测试用：用夹具命令启动多路复用模式 `AcpClient`，不登记更新租约。
    #[cfg(test)]
    pub(crate) async fn spawn_command_multiplexed(command: Command) -> anyhow::Result<Arc<Self>> {
        let host_id = uuid::Uuid::new_v4().to_string();
        let (client, _) = Self::spawn_command_inner(command, None, host_id, false).await?;
        Ok(client)
    }

    /// `lease` 由读帧任务持有，进程退出（stdout 关闭）后随任务结束释放，期间 `agy update` 不会执行。
    async fn spawn_command_leased(
        command: Command,
        lease: Option<super::agy_update::AgyProcessLease>,
    ) -> anyhow::Result<(Arc<Self>, AcpChannels)> {
        let host_id = uuid::Uuid::new_v4().to_string();
        let (client, channels) = Self::spawn_command_inner(command, lease, host_id, true).await?;
        Ok((client, channels.expect("legacy spawn always returns channels")))
    }

    async fn spawn_command_inner(
        mut command: Command,
        lease: Option<super::agy_update::AgyProcessLease>,
        host_id: String,
        legacy_mode: bool,
    ) -> anyhow::Result<(Arc<Self>, Option<AcpChannels>)> {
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
        let os_pid = child.id();
        let tree = Arc::new(ProcessTree::attach(&child));
        let stdin = child.stdin.take().context("Antigravity ACP stdin 不可用")?;
        let stdout = child.stdout.take().context("Antigravity ACP stdout 不可用")?;
        let stderr = child.stderr.take().context("Antigravity ACP stderr 不可用")?;
        let child = Arc::new(Mutex::new(Some(child)));

        let (writer, writer_task) = spawn_writer(stdin, WRITE_TIMEOUT);
        let writer_broken = Arc::new(AtomicBool::new(false));
        let pending: PendingReplies = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let live = Arc::new(AtomicBool::new(true));
        let closing_managed = Arc::new(AtomicBool::new(false));
        let (exited_tx_raw, exited_rx) = watch::channel(false);
        let exited_tx = Arc::new(exited_tx_raw);
        let stderr_tail = Arc::new(Mutex::new(String::new()));
        let activity_ms = Arc::new(AtomicU64::new(crate::now_ms()));
        let order = Arc::new(OrderBarriers::default());

        let mut router_state = SessionRouter::default();
        let legacy_channels = if legacy_mode {
            let (update_tx, update_rx) = mpsc::unbounded_channel();
            let (request_tx, request_rx) = mpsc::unbounded_channel();
            router_state.legacy = Some(SessionRoute {
                token: 0,
                updates: update_tx,
                requests: request_tx,
                order: order.clone(),
                last_activity_ms: activity_ms.clone(),
            });
            Some(AcpChannels {
                updates: update_rx,
                requests: request_rx,
            })
        } else {
            None
        };
        let router = Arc::new(std::sync::Mutex::new(router_state));

        let stderr_sink = stderr_tail.clone();
        let login_email = Arc::new(Mutex::new(None));
        let login = login_email.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                // 只取本连接官方 CLI 的成功登录展示行；不解析 Token、认证链接或完整日志。
                if let Some(email) = super::quota_identity::authenticated_email(&line) {
                    *login.lock().await = Some(email);
                }
                let mut tail = stderr_sink.lock().await;
                if tail.len() < STDERR_TAIL_LIMIT {
                    tail.push_str(&line);
                    tail.push('\n');
                }
            }
        });

        let read_activity = activity_ms.clone();
        let read_pending = pending.clone();
        let read_live = live.clone();
        let read_closing_managed = closing_managed.clone();
        let read_stderr = stderr_tail.clone();
        let read_router = router.clone();
        let read_exited_tx = exited_tx.clone();
        // 使用 Weak 引用传入读帧任务，绝不延长 ProcessTree（Windows KILL_ON_JOB_CLOSE）与 Child（kill_on_drop）的生命周期，
        // 确保外层 AcpClient 在中止/取消路径被直接丢弃时仍立即终止整棵进程树。
        let read_tree = Arc::downgrade(&tree);
        let read_child = Arc::downgrade(&child);
        tokio::spawn(async move {
            let lease_guard = lease;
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
                let now_ms = crate::now_ms();
                read_activity.store(now_ms, Ordering::Relaxed);
                if trimmed.starts_with(ANTIGRAVITY_AUTH_STDOUT_PREFIX) {
                    // 未登录环境下 agy acp 收到 authenticate 会打印 OAuth 链接并阻塞等待浏览器回调；
                    // Elves 不在后台探测或普通请求中无限阻塞，立即按 401 返回登录指引。
                    let mut waiters = read_pending.lock().unwrap_or_else(|e| e.into_inner());
                    let r = read_router.lock().unwrap_or_else(|e| e.into_inner());
                    for (_, reply) in waiters.drain() {
                        // 合成的失败回包同样要排在已入队的通知之后：此前读到的文字帧可能还在队列里，
                        // 请求方若先收尾轮次，这些帧会落到已结束的轮次之后。
                        let order = r.issue_barrier_for(
                            reply.ordered_legacy,
                            reply.ordered_session.as_deref(),
                        );
                        let _ = reply.tx.send((Err(ApiError::new(
                            401,
                            "Antigravity 实例尚未登录，请先在目标环境执行 `agy` 或 `agy acp --login` 完成登录后重试",
                        )
                        .into()), order));
                    }
                    drop(r);
                    drop(waiters);
                    break (String::from("Antigravity 实例尚未登录，已停止等待交互式 OAuth"), true);
                }
                let Ok(frame) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                let has_method = frame.get("method").and_then(Value::as_str).is_some();
                let has_id = frame.get("id").is_some_and(|id| !id.is_null());
                if frame["method"] == "$/cancel_request" {
                    if let Some(id) = frame["params"].get("requestId").filter(|id| !id.is_null()) {
                        let req = AcpIncomingRequest {
                            id: id.clone(),
                            method: "$/cancel_request".into(),
                            params: frame["params"].clone(),
                        };
                        let id_key = id.to_string();
                        let mut r = read_router.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(route) = &r.legacy {
                            // 取消与请求走同一有序通道，不能先处理取消、再迟到登记已失效的表单。
                            let _ = route.requests.send(OrderedRequest {
                                request: req,
                                order: None,
                            });
                        } else {
                            let target_sid = frame["params"]
                                .get("sessionId")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned)
                                .or_else(|| r.request_owners.get(&id_key).cloned());
                            if let Some(sid) = target_sid {
                                if let Some(route) = r.by_session.get(&sid) {
                                    route.last_activity_ms.store(now_ms, Ordering::Relaxed);
                                    let _ = route.requests.send(OrderedRequest {
                                        request: req,
                                        order: None,
                                    });
                                } else {
                                    r.push_early(&sid, EarlyFrame::Request(req));
                                }
                            } else {
                                // 未带 sessionId 且未命中反查表时，向当前所有已挂载会话投递以防遗漏取消。
                                for route in r.by_session.values() {
                                    let _ = route.requests.send(OrderedRequest {
                                        request: req.clone(),
                                        order: None,
                                    });
                                }
                            }
                        }
                    }
                } else if has_method && has_id {
                    let method = frame["method"].as_str().unwrap_or_default().to_owned();
                    let params = frame.get("params").cloned().unwrap_or(Value::Null);
                    let sid = params
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    let id_key = frame["id"].to_string();
                    let mut r = read_router.lock().unwrap_or_else(|e| e.into_inner());
                    if method == "elicitation/create"
                        && !r.record_elicitation(sid.as_deref(), id_key.clone())
                    {
                        // 重放可能排在业务答复之后才被消费，收帧处就去重，避免已答问题再次登记。
                        continue;
                    }
                    let req = AcpIncomingRequest {
                        id: frame["id"].clone(),
                        method,
                        params,
                    };
                    if let Some(route) = &r.legacy {
                        // 屏障帧先进通知队列，再交付请求：请求消费者等通知泵处理完排在它之前的通知再登记，
                        // 审批/问答卡就不会早于它所属的工具卡出现；通知泵本身从不等待请求。
                        let order = enqueue_order_marker(&route.order, &route.updates);
                        let _ = route.requests.send(OrderedRequest {
                            request: req,
                            order,
                        });
                    } else if let Some(sid) = sid {
                        r.request_owners.insert(id_key, sid.clone());
                        if let Some(route) = r.by_session.get(&sid) {
                            route.last_activity_ms.store(now_ms, Ordering::Relaxed);
                            let order = enqueue_order_marker(&route.order, &route.updates);
                            let _ = route.requests.send(OrderedRequest {
                                request: req,
                                order,
                            });
                        } else {
                            r.push_early(&sid, EarlyFrame::Request(req));
                        }
                    }
                } else if has_method {
                    // Agent 发来的同名帧不是屏障，丢弃，避免它按可猜的编号提前放行真正的屏障。
                    if !super::order_barrier::is_barrier_method(&frame) {
                        let mut r = read_router.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(route) = &r.legacy {
                            let _ = route.updates.send(frame);
                        } else if let Some(sid) = frame
                            .get("params")
                            .and_then(|p| p.get("sessionId"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            if let Some(route) = r.by_session.get(sid) {
                                route.last_activity_ms.store(now_ms, Ordering::Relaxed);
                                let _ = route.updates.send(frame);
                            } else {
                                let sid_owned = sid.to_owned();
                                r.push_early(&sid_owned, EarlyFrame::Update(frame));
                            }
                        }
                    }
                } else if has_id
                    && let Some(id) = frame["id"].as_u64()
                    && let Some(reply) = read_pending
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&id)
                {
                    // 用户要求（AGY-009）同一条原生回复不得被拆成两条消息：`session/prompt` 的回执与通知帧走不同通道，
                    // 先在所属会话的通知队列里追加屏障帧，再把结果连同等待句柄交给请求方；请求方等通知泵追上后才返回，
                    // 轮次收尾因此不会先于回执之前到达的最后几个文字片段。
                    let order = {
                        let r = read_router.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(sid) = reply.ordered_session.as_deref() {
                            r.touch_session(sid, now_ms);
                        }
                        r.issue_barrier_for(
                            reply.ordered_legacy,
                            reply.ordered_session.as_deref(),
                        )
                    };
                    let result = if let Some(error) = frame.get("error").filter(|v| !v.is_null()) {
                        let code = error["code"].as_i64().unwrap_or(-32603);
                        let msg = error["message"].as_str().unwrap_or("ACP 请求失败");
                        Err(map_acp_rpc_error(code, msg, error.get("data")))
                    } else {
                        Ok(frame.get("result").cloned().unwrap_or(Value::Null))
                    };
                    let _ = reply.tx.send((result, order));
                }
            };
            let managed_close = read_closing_managed.load(Ordering::Acquire);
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
            } else if !managed_close {
                // 共享或独立进程意外崩溃（stdout EOF）且并非由外部 close_gracefully 接管：
                // 确认根进程退出并清理整棵 ProcessTree，避免 Windows 下孤儿 MCP 子进程持续滞留内存。
                if let Some(child_lock) = read_child.upgrade() {
                    let mut slot = child_lock.lock().await;
                    if let Some(c) = slot.as_mut()
                        && tokio::time::timeout(Duration::from_secs(2), c.wait())
                            .await
                            .is_err()
                    {
                        let _ = c.start_kill();
                        let _ = tokio::time::timeout(Duration::from_secs(2), c.wait()).await;
                    }
                    slot.take();
                }
                if let Some(tree) = read_tree.upgrade() {
                    tree.terminate();
                }
            }
            read_live.store(false, Ordering::Release);
            let tail = read_stderr.lock().await.trim().to_owned();
            let detail = if tail.is_empty() {
                reason
            } else {
                format!("{reason}（{}）", tail.chars().take(240).collect::<String>())
            };
            {
                let mut waiters = read_pending.lock().unwrap_or_else(|e| e.into_inner());
                let mut r = read_router.lock().unwrap_or_else(|e| e.into_inner());
                for (_, reply) in waiters.drain() {
                    // 断开前已读到的通知还在队列里，合成的 503 也要排在它们之后，否则轮次会先以错误收尾，
                    // 随后才处理的文字帧落成已结束轮次之后的新消息。此处各路由发送端仍存活，屏障帧排在已入队帧之后。
                    let order = r.issue_barrier_for(
                        reply.ordered_legacy,
                        reply.ordered_session.as_deref(),
                    );
                    let _ = reply.tx.send((Err(ApiError::new(503, detail.clone()).into()), order));
                }
                // 标记路由已关闭并释放所有会话路由发送端，防止迟到的 attach_session 形成强引用环。
                r.closed = true;
                r.legacy = None;
                r.by_session.clear();
                r.early.clear();
                r.request_owners.clear();
                r.elicitations_by_session.clear();
                r.legacy_elicitations.clear();
            }
            drop(lease_guard);
            // 若由外部 close_gracefully / close_idle_for_deletion 接管，则等其完成 child.wait() + tree.terminate()
            // 后再发 exited_tx = true，保证 `has_exited() == true` 严格代表 OS 句柄已 100% 释放。
            if !read_closing_managed.load(Ordering::Acquire) {
                let _ = read_exited_tx.send(true);
            }
        });

        Ok((
            Arc::new(Self {
                host_id,
                os_pid,
                write_gate: Mutex::new(()),
                writer,
                writer_task: std::sync::Mutex::new(Some(writer_task)),
                writer_broken,
                next_id: AtomicU64::new(1),
                next_attach_token: AtomicU64::new(1),
                pending,
                live,
                closing_managed,
                exited_tx,
                exited_rx,
                stderr_tail,
                login_email,
                child,
                initialize_result: Mutex::new(Value::Null),
                order,
                router,
                activity_ms,
                tree,
            }),
            legacy_channels,
        ))
    }

    pub(crate) fn host_id(&self) -> &str {
        &self.host_id
    }

    pub(crate) fn os_pid(&self) -> Option<u32> {
        self.os_pid
    }

    pub(crate) fn exited_watch(&self) -> watch::Receiver<bool> {
        self.exited_rx.clone()
    }

    /// 底层进程与整棵进程树是否已彻底退出并释放全部 OS 文件句柄。
    /// 与 `is_live()` 的区别：`close_gracefully` / `close_idle_for_deletion` 期间 `is_live()` 已为 false，
    /// 但 `has_exited()` 直到 `child.wait()` 与 `tree.terminate()` 彻底完成后才为 true。
    pub(crate) fn has_exited(&self) -> bool {
        *self.exited_rx.borrow()
    }

    /// 在多路复用共享连接上挂载指定 `native_session_id` 的独立通知/请求通道、顺序屏障与单调附着代次令牌，
    /// 并将 `session/new` 或 `session/fork` 返回前提前到达的早到帧按序回放进该通道。
    pub(crate) fn attach_session(&self, native_session_id: &str) -> AttachedSession {
        let attach_token = self.next_attach_token.fetch_add(1, Ordering::Relaxed);
        let (update_tx, update_rx) = mpsc::unbounded_channel();
        let (request_tx, request_rx) = mpsc::unbounded_channel();
        let order = Arc::new(OrderBarriers::default());
        let last_activity_ms = Arc::new(AtomicU64::new(crate::now_ms()));
        let mut r = self.router.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, early)) = r.early.remove(native_session_id) {
            for frame in early {
                match frame {
                    EarlyFrame::Update(v) => {
                        let _ = update_tx.send(v);
                    }
                    EarlyFrame::Request(req) => {
                        let _ = request_tx.send(OrderedRequest {
                            request: req,
                            order: None,
                        });
                    }
                }
            }
        }
        // 若读帧任务已关闭，不插入 by_session：update_tx/request_tx 随即 drop，下游泵任务立刻自然收尾，
        // 彻底避免 `ActiveRuntime -> AcpClient -> router -> tx` 不可回收强引用环。
        if !r.closed {
            r.by_session.insert(
                native_session_id.to_owned(),
                SessionRoute {
                    token: attach_token,
                    updates: update_tx,
                    requests: request_tx,
                    order: order.clone(),
                    last_activity_ms: last_activity_ms.clone(),
                },
            );
        }
        AttachedSession {
            attach_token,
            channels: AcpChannels {
                updates: update_rx,
                requests: request_rx,
            },
            order,
            last_activity_ms,
        }
    }

    /// 从多路复用共享连接上无条件注销指定 `native_session_id` 的路由与表单状态。
    pub(crate) fn detach_session(&self, native_session_id: &str) {
        self.detach_session_if_token(native_session_id, None);
    }

    /// 按附着代次令牌注销路由：当 `expected_token` 为 `Some(tok)` 时，仅当当前路由仍属于该代次才摘除，
    /// 防止滞后的异步关闭/清理任务 ABA 误拆同宿主重连后的最新会话路由与表单状态。
    pub(crate) fn detach_session_if_token(
        &self,
        native_session_id: &str,
        expected_token: Option<u64>,
    ) -> bool {
        let mut r = self.router.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(expected) = expected_token
            && !r
                .by_session
                .get(native_session_id)
                .is_some_and(|route| route.token == expected)
        {
            return false;
        }
        r.by_session.remove(native_session_id);
        r.early.remove(native_session_id);
        r.elicitations_by_session.remove(native_session_id);
        r.request_owners.retain(|_, sid| sid != native_session_id);
        true
    }

    pub(crate) fn is_live(&self) -> bool {
        self.live.load(Ordering::Acquire)
    }

    /// 写入通道是否已因超时或管道错误损坏（含 `writer_task` 提前退出但 stdout 尚未关闭的半死进程）。
    pub(crate) fn is_writer_broken(&self) -> bool {
        self.writer_broken.load(Ordering::Acquire)
            || self
                .writer_task
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .is_some_and(|task| task.is_finished())
    }

    /// 供共享进程池判定该连接是否仍健康可分配给新会话/恢复会话（读通道存活且写通道未损坏）。
    pub(crate) fn is_healthy_for_pool(&self) -> bool {
        self.is_live() && !self.is_writer_broken()
    }

    #[cfg(test)]
    pub(crate) fn mark_writer_broken(&self) {
        self.writer_broken.store(true, Ordering::Release);
    }

    /// 距最近一次收发任何帧过去了多久；空闲回收用它判断进程整体是否还有动静（含被动唤醒推送的帧）。
    pub(super) fn idle_for(&self) -> Duration {
        Duration::from_millis(
            crate::now_ms().saturating_sub(self.activity_ms.load(Ordering::Relaxed)),
        )
    }

    /// 是否还有已发出且接收方仍在等待回执的请求（整连接级）；有则整进程不能被关闭。
    pub(super) async fn has_in_flight_requests(&self) -> bool {
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .any(|reply| !reply.tx.is_closed())
    }

    /// 指定会话当前是否仍有在途 RPC 请求（供共享宿主下的会话级空闲回收使用）。
    pub(super) async fn session_has_in_flight(&self, native_session_id: &str) -> bool {
        let is_legacy = {
            let r = self.router.lock().unwrap_or_else(|e| e.into_inner());
            if !r.is_legacy() {
                return r
                    .in_flight_by_session
                    .get(native_session_id)
                    .is_some_and(|&count| count > 0);
            }
            true
        };
        if is_legacy {
            return self.has_in_flight_requests().await;
        }
        false
    }

    pub(super) async fn has_pending_elicitation(&self) -> bool {
        let mut r = self.router.lock().unwrap_or_else(|e| e.into_inner());
        r.prune_stale_early();
        r.has_pending_elicitation_for(None)
    }

    /// 指定会话当前是否有未答复的 `elicitation/create` 表单。
    pub(super) fn session_has_pending_elicitation(&self, native_session_id: &str) -> bool {
        let mut r = self.router.lock().unwrap_or_else(|e| e.into_inner());
        r.prune_stale_early();
        r.has_pending_elicitation_for(Some(native_session_id))
    }

    pub(super) async fn login_email(&self) -> Option<String> {
        self.login_email.lock().await.clone()
    }

    #[cfg(test)]
    pub(crate) fn test_closed_writer() -> Arc<Self> {
        // 确定性模拟 stdout 仍在线但写入队列已关闭，不依赖 Windows 管道关闭的调度时序。
        let (writer, receiver) = mpsc::channel(1);
        drop(receiver);
        let (exited_tx_raw, exited_rx) = watch::channel(false);
        Arc::new(Self {
            host_id: uuid::Uuid::new_v4().to_string(),
            os_pid: None,
            write_gate: Mutex::new(()),
            writer,
            writer_task: std::sync::Mutex::new(None),
            writer_broken: Arc::new(AtomicBool::new(false)),
            next_id: AtomicU64::new(1),
            next_attach_token: AtomicU64::new(1),
            pending: Arc::new(std::sync::Mutex::new(HashMap::new())),
            live: Arc::new(AtomicBool::new(true)),
            closing_managed: Arc::new(AtomicBool::new(false)),
            exited_tx: Arc::new(exited_tx_raw),
            exited_rx,
            stderr_tail: Arc::new(Mutex::new(String::new())),
            login_email: Arc::new(Mutex::new(None)),
            child: Arc::new(Mutex::new(None)),
            initialize_result: Mutex::new(Value::Null),
            order: Arc::new(OrderBarriers::default()),
            router: Arc::new(std::sync::Mutex::new(SessionRouter::default())),
            activity_ms: Arc::new(AtomicU64::new(crate::now_ms())),
            tree: Arc::new(ProcessTree::default()),
        })
    }

    /// 顺序屏障（兼容旧单会话入口与单元测试夹具；多路复用会话应使用 `AttachedSession::order`）。
    #[cfg(test)]
    pub(super) fn order(&self) -> &Arc<OrderBarriers> {
        &self.order
    }

    pub(crate) async fn close(&self) {
        self.closing_managed.store(true, Ordering::Release);
        self.live.store(false, Ordering::Release);
        // 先结束整棵进程树，再持 child 锁收尾根进程，防止并发收尾提前返回。
        self.tree.terminate();
        let mut slot = self.child.lock().await;
        if let Some(child) = slot.as_mut() {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
        }
        slot.take();
        let _ = self.exited_tx.send(true);
    }

    /// 空闲回收用的优雅关闭：关闭 stdin 让原生 CLI 自己落盘并退出（直接强杀会留下过期的 RUNNING 摘要），
    /// 等待至多 `wait`；超时则退回强制结束整棵进程树。根进程退出后仍会清理它遗留的子进程。
    pub(crate) async fn close_gracefully(&self, wait: Duration) {
        self.closing_managed.store(true, Ordering::Release);
        self.live.store(false, Ordering::Release);
        let task = self
            .writer_task
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(task) = task {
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
        let _ = self.exited_tx.send(true);
    }

    /// 删除只用于已确认空闲的连接。实测 session/close 回执后磁盘摘要仍可能是 RUNNING，
    /// 原生 CLI 收到 stdin EOF 并正常退出才落盘 IDLE；直接 kill 会留下过期状态，不能据此放宽执行保护。
    pub(crate) async fn close_idle_for_deletion(&self) -> anyhow::Result<()> {
        self.closing_managed.store(true, Ordering::Release);
        self.live.store(false, Ordering::Release);
        let task = self
            .writer_task
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(task) = task {
            task.abort();
            let _ = task.await;
        }
        let mut slot = self.child.lock().await;
        if let Some(child) = slot.as_mut() {
            // 退出码不是原生历史的完成证据；退出后仍必须严格核对落盘状态和全部文件占用。
            let _status = tokio::time::timeout(Duration::from_secs(10), child.wait())
                .await
                .context("原生空闲连接未确认退出，本次未删除")??;
        }
        slot.take();
        // 根进程已按原生流程退出并落盘：再清理它遗留的子进程。
        self.tree.terminate();
        let _ = self.exited_tx.send(true);
        Ok(())
    }

    async fn write_frame(&self, frame: &Value) -> anyhow::Result<()> {
        // 多路复用共享宿主最多允许 8 路会话并发写帧；经 `write_gate` 串行化写入容量-1 `spawn_writer`，
        // 并先通过 `writer.reserve()` 等待通道出现空位（彻底消除前一次调用在 `guarded_write().await` 中途被取消后
        // 残留帧导致后续 `try_send` 误撞 `Full` 并错误毒死健康宿主的问题）；仅通道已关闭、排队/写入超时或真实 I/O 失败才置位 `writer_broken`。
        let _gate = self.write_gate.lock().await;
        if self.is_writer_broken() {
            return Err(crate::service_transport::DispatchFailure::unwritten(
                "Antigravity ACP 写入通道已断开",
            )
            .into());
        }
        match tokio::time::timeout(WRITE_TIMEOUT, self.writer.reserve()).await {
            Ok(Ok(permit)) => {
                // 已确认容量-1 通道空闲且仍持有 `_gate`（无其他并发写者可抢占槽位），释放 permit 交由 guarded_write 立即写入。
                drop(permit);
            }
            Ok(Err(_)) => {
                self.writer_broken.store(true, Ordering::Release);
                return Err(crate::service_transport::DispatchFailure::unwritten(
                    "Antigravity ACP 写入通道已关闭",
                )
                .into());
            }
            Err(_) => {
                self.writer_broken.store(true, Ordering::Release);
                return Err(crate::service_transport::DispatchFailure::unwritten(
                    "Antigravity ACP 写入队列阻塞超时",
                )
                .into());
            }
        }
        self.activity_ms.store(crate::now_ms(), Ordering::Relaxed);
        let mut bytes = serde_json::to_vec(frame)?;
        bytes.push(b'\n');
        let res = guarded_write(&self.writer, bytes, None, WRITE_TIMEOUT).await;
        if res.is_err() {
            self.writer_broken.store(true, Ordering::Release);
        }
        res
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
        let req_session_id = params
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        // 仅在检查所属会话表单待答复时短暂持锁并立即释放，绝不跨 write_frame().await 持锁，
        // 避免大载荷（如多张图片）写入背压与 stdout 读取新 elicitation/create 互相阻塞导致 15s 超时断链；
        // 多路复用共享连接下只阻塞正在等待表单的同一会话，绝不阻塞同进程的其他会话。
        if method == "session/prompt" {
            let blocked = {
                let mut r = self.router.lock().unwrap_or_else(|e| e.into_inner());
                r.prune_stale_early();
                r.has_pending_elicitation_for(req_session_id.as_deref())
            };
            if blocked {
                return Err(
                    ApiError::new(409, "Antigravity 正在等待问题答复，请先回答或取消当前表单")
                        .into(),
                );
            }
        }
        let _in_flight_guard = req_session_id
            .as_ref()
            .map(|sid| SessionInFlightGuard::acquire(&self.router, sid.clone()));
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        // 只有 `session/prompt` 的回执需要排在所属会话前面的通知之后；登记必须在写入前完成，收帧任务读到回执时才能看到。
        // 使用 RAII PendingReplyGuard 确保无论外层超时或任务取消都能同步清除 pending 条目，不阻塞宿主回收。
        let ordered = method == "session/prompt";
        let mut pending_guard = PendingReplyGuard::insert(
            &self.pending,
            id,
            PendingReply {
                tx,
                ordered_legacy: ordered,
                ordered_session: ordered.then(|| req_session_id.clone()).flatten(),
            },
        );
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
        pending_guard.disarm();
        match reply {
            Ok((result, order)) => {
                // 用户要求（AGY-009）：原生回复的最后几个文字帧不能晚于轮次收尾被处理，否则会在已完成的
                // 助手消息之后新建第二条消息，把同一条 Markdown 链接切成两段。回执（含 RPC 错误回执）
                // 交给调用方之前，先等所属会话通知泵处理完排在它前面的全部通知；连接中断时没有等待句柄，不会白等。
                if let Some(order) = order {
                    order.wait("prompt").await;
                }
                result.map_err(Into::into)
            }
            Err(_) => Err(ApiError::new(503, format!("Antigravity ACP 连接已中断（{method}）")).into()),
        }
    }

    pub(crate) async fn notify(&self, method: &str, params: Value) -> anyhow::Result<()> {
        if let Some(sid) = params.get("sessionId").and_then(Value::as_str) {
            let r = self.router.lock().unwrap_or_else(|e| e.into_inner());
            r.touch_session(sid, crate::now_ms());
        }
        self.write_frame(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }))
        .await
    }

    pub(crate) async fn respond_result(&self, id: Value, result: Value) -> anyhow::Result<()> {
        // 不跨 write_frame().await 持有路由锁；写失败或写完前 id 仍保留在集合中，不放宽表单门禁。
        self.write_frame(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        }))
        .await?;
        self.router
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear_elicitation(&id.to_string());
        Ok(())
    }

    pub(crate) async fn respond_error(
        &self,
        id: Value,
        code: i64,
        message: &str,
    ) -> anyhow::Result<()> {
        // 不跨 write_frame().await 持有路由锁；写失败或写完前 id 仍保留在集合中，不放宽表单门禁。
        self.write_frame(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message },
        }))
        .await?;
        self.router
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear_elicitation(&id.to_string());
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

    fn attach_system_prompt_append(params: &mut Value, system_prompt_append: Option<&str>) {
        if let Some(append) = system_prompt_append.map(str::trim).filter(|s| !s.is_empty()) {
            // 官方 agy acp 1.5.25+ 仅在连接级 session/fork、session/resume、session/load 接受此扩展字段，
            // 且不落盘到 conversations/<id>.db；因此侧边会话每次创建与恢复都必须透传，维持任务边界约束。
            params["_meta"] = json!({
                "antigravity": {
                    "systemPrompt": {
                        "append": append,
                    }
                }
            });
        }
    }

    pub(crate) async fn session_load(
        &self,
        session_id: &str,
        cwd: &str,
        system_prompt_append: Option<&str>,
    ) -> anyhow::Result<Value> {
        let mut params = json!({
            "sessionId": session_id,
            "cwd": cwd,
            "mcpServers": [],
        });
        Self::attach_system_prompt_append(&mut params, system_prompt_append);
        self.request_with_timeout("session/load", params, Some(RPC_TIMEOUT))
            .await
    }

    pub(crate) async fn session_resume(
        &self,
        session_id: &str,
        cwd: &str,
        system_prompt_append: Option<&str>,
    ) -> anyhow::Result<Value> {
        let mut params = json!({
            "sessionId": session_id,
            "cwd": cwd,
            "mcpServers": [],
        });
        Self::attach_system_prompt_append(&mut params, system_prompt_append);
        self.request_with_timeout("session/resume", params, Some(RPC_TIMEOUT))
            .await
    }

    /// 标准 ACP `session/fork`：从源会话当前最新进度创建独立新会话（原会话与工作区文件不变）。
    /// 该请求会实际创建原生会话并落盘：写入后发生超时（504）或断连（503）必须标记 `outcome_unknown = true`，
    /// 防止可靠回执误判为“未发送失败”并放行前端重复创建分支；明确的 JSON-RPC 拒绝与写前失败保持 `outcome_unknown = false`。
    pub(crate) async fn session_fork(
        &self,
        session_id: &str,
        cwd: &str,
        system_prompt_append: Option<&str>,
    ) -> anyhow::Result<Value> {
        let mut params = json!({
            "sessionId": session_id,
            "cwd": cwd,
            "mcpServers": [],
        });
        Self::attach_system_prompt_append(&mut params, system_prompt_append);
        let result = self
            .request_with_timeout("session/fork", params, Some(RPC_TIMEOUT))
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

    #[test]
    fn acp_command_with_conn_id_injects_wsl_env_without_affecting_local() {
        let local = EnvConfig {
            distribution: String::new(),
            user: String::new(),
            executable: if cfg!(windows) {
                r"C:\agy\agy.exe".into()
            } else {
                "/usr/bin/agy".into()
            },
        };
        let local_cmd = AcpClient::acp_command_with_conn_id(
            &local,
            "",
            "",
            None,
            false,
            None,
            Some("host-abc"),
        )
        .unwrap();
        let local_envs: HashMap<String, Option<String>> = local_cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|x| x.to_string_lossy().into_owned())))
            .collect();
        assert!(!local_envs.contains_key(ELVES_ACP_CONN_ID_ENV));

        if cfg!(windows) {
            let wsl = EnvConfig {
                distribution: "Ubuntu".into(),
                user: "alice".into(),
                executable: "/usr/bin/agy".into(),
            };
            let wsl_cmd = AcpClient::acp_command_with_conn_id(
                &wsl,
                "",
                "/work",
                None,
                true,
                Some("95%"),
                Some("host-xyz"),
            )
            .unwrap();
            let args: Vec<String> = wsl_cmd
                .as_std()
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            assert!(
                args.iter().any(|a| a == "ELVES_ACP_CONN_ID=host-xyz"),
                "WSL 多路复用命令须通过 env 注入 ELVES_ACP_CONN_ID，实际参数: {args:?}"
            );
        }
    }

    #[tokio::test]
    async fn multiplexed_client_isolates_sessions_barriers_early_frames_and_cancel_requests() {
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args([
                "-e",
                r#"
                const rl = require('readline').createInterface({ input: process.stdin });
                rl.on('line', (line) => {
                  const q = JSON.parse(line);
                  if (q.method === 'session/new') {
                    const sid = q.params.cwd === 'c1' ? 's-1' : 's-2';
                    // 模拟 session/new 返回前提前推送 available_commands_update
                    console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'available_commands_update',availableCommands:[{name:'goal'}]}} }));
                    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{sessionId:sid}}));
                    return;
                  }
                  if (q.method === 'session/prompt') {
                    const sid = q.params.sessionId;
                    const text = q.params.prompt[0].text;
                    if (text === 'elicit') {
                      console.log(JSON.stringify({jsonrpc:'2.0',id:'elicit-s1',method:'elicitation/create',params:{sessionId:sid,mode:'form',message:'q',requestedSchema:{type:'object',properties:{}}}}));
                      console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{stopReason:'end_turn'}}));
                      return;
                    }
                    if (text === 'cancel_elicit') {
                      // 故意不带 sessionId，验证按 request_owners 反查路由到 s-1
                      console.log(JSON.stringify({jsonrpc:'2.0',method:'$/cancel_request',params:{requestId:'elicit-s1'}}));
                      console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{stopReason:'end_turn'}}));
                      return;
                    }
                    console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:sid+':'+text}}}}));
                    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{stopReason:'end_turn'}}));
                  }
                });
                "#,
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let client = AcpClient::spawn_command_multiplexed(command).await.unwrap();
        assert!(client.os_pid().is_some());

        // 1. session/new 返回前提前到达的早到帧应被精确缓冲并在 attach_session 后按所属会话交付。
        let r1 = client.session_new("c1").await.unwrap();
        assert_eq!(r1["sessionId"], "s-1");
        let mut s1 = client.attach_session("s-1");
        let early1 = tokio::time::timeout(Duration::from_secs(2), s1.channels.updates.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(early1["params"]["sessionId"], "s-1");
        assert_eq!(early1["params"]["update"]["sessionUpdate"], "available_commands_update");

        let r2 = client.session_new("c2").await.unwrap();
        assert_eq!(r2["sessionId"], "s-2");
        let mut s2 = client.attach_session("s-2");
        let early2 = tokio::time::timeout(Duration::from_secs(2), s2.channels.updates.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(early2["params"]["sessionId"], "s-2");

        // 2. s-1 通知泵故意慢 500ms，验证 s-2 的 prompt 回执不被 s-1 的屏障阻塞，且双方帧互不串台。
        let s1_log: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let s2_log: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let s1_order = s1.order.clone();
        let s1_log_c = s1_log.clone();
        tokio::spawn(async move {
            let _guard = s1_order.attach();
            while let Some(frame) = s1.channels.updates.recv().await {
                if let Some(id) = super::super::order_barrier::barrier_id(&frame) {
                    s1_order.release(id);
                } else {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    if let Some(t) = frame["params"]["update"]["content"]["text"].as_str() {
                        s1_log_c.lock().unwrap().push(t.to_owned());
                    }
                }
            }
        });
        let s2_order = s2.order.clone();
        let s2_log_c = s2_log.clone();
        tokio::spawn(async move {
            let _guard = s2_order.attach();
            while let Some(frame) = s2.channels.updates.recv().await {
                if let Some(id) = super::super::order_barrier::barrier_id(&frame) {
                    s2_order.release(id);
                } else if let Some(t) = frame["params"]["update"]["content"]["text"].as_str() {
                    s2_log_c.lock().unwrap().push(t.to_owned());
                }
            }
        });

        let c_a = client.clone();
        let t_a = tokio::spawn(async move {
            c_a.session_prompt("s-1", vec![json!({"type":"text","text":"slow"})]).await.unwrap();
        });
        tokio::time::sleep(Duration::from_millis(40)).await;
        let b_started = std::time::Instant::now();
        client.session_prompt("s-2", vec![json!({"type":"text","text":"fast"})]).await.unwrap();
        let b_elapsed = b_started.elapsed();
        assert!(
            b_elapsed < Duration::from_millis(300),
            "s-2 回执不应被 s-1 500ms 慢通知泵拖住，实际 {b_elapsed:?}"
        );
        t_a.await.unwrap();
        assert_eq!(s1_log.lock().unwrap().as_slice(), ["s-1:slow"]);
        assert_eq!(s2_log.lock().unwrap().as_slice(), ["s-2:fast"]);

        // 3. s-1 收到 elicitation/create 仅阻塞 s-1 的后续 prompt，不阻塞 s-2；
        //    且不带 sessionId 的 $/cancel_request 经 request_owners 精准路由到 s-1。
        client.session_prompt("s-1", vec![json!({"type":"text","text":"elicit"})]).await.unwrap();
        let req = tokio::time::timeout(Duration::from_secs(2), s1.channels.requests.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(req.request.method, "elicitation/create");
        assert!(client.session_has_pending_elicitation("s-1"));
        assert!(!client.session_has_pending_elicitation("s-2"));
        assert!(
            client.session_prompt("s-1", vec![json!({"type":"text","text":"blocked"})]).await.is_err(),
            "s-1 等待表单期间应拒绝 s-1 的普通 prompt"
        );
        // s-2 仍能正常发送 prompt
        client.session_prompt("s-2", vec![json!({"type":"text","text":"cancel_elicit"})]).await.unwrap();
        let cancel_req = tokio::time::timeout(Duration::from_secs(2), s1.channels.requests.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cancel_req.request.method, "$/cancel_request");
        assert_eq!(cancel_req.request.id, json!("elicit-s1"));
        assert!(
            s2.channels.requests.try_recv().is_err(),
            "属于 s-1 的 $/cancel_request 不得串发给 s-2"
        );

        let mut exited = client.exited_watch();
        client.close().await;
        assert!(*exited.borrow_and_update());
    }

    #[tokio::test]
    async fn multiplexed_cancel_cleans_pending_reply_respond_touches_activity_and_eviction_cleans_elicitation() {
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args([
                "-e",
                r#"
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let q; try { q = JSON.parse(line); } catch { return; }
  if (!q.method) return;
  if (q.method === 'fixture/hang') {
    // 故意不回复，测试外层 timeout 取消后 PendingReplyGuard 立即清理 pending 表
    return;
  }
  if (q.method === 'fixture/elicit') {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: q.params.rpcId,
      method: 'elicitation/create',
      params: { sessionId: q.params.sessionId, mode: 'form', message: 'q', requestedSchema: { type: 'object', properties: {} } }
    }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: {} }));
    return;
  }
  if (q.method === 'fixture/flood_early') {
    const sid = q.params.sessionId;
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: 'early-elicit',
      method: 'elicitation/create',
      params: { sessionId: sid, mode: 'form', message: 'q', requestedSchema: { type: 'object', properties: {} } }
    }));
    for (let i = 0; i < 320; i++) {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: String(i) } } }
      }));
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: {} }));
    return;
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: {} }));
});
"#,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let client = AcpClient::spawn_command_multiplexed(command).await.unwrap();
        let mut s1 = client.attach_session("s-1");

        // 1) 外层 timeout 取消在途 RPC 时，PendingReplyGuard 必须立即清理 pending 条目。
        let hang_res = tokio::time::timeout(
            Duration::from_millis(60),
            client.request_with_timeout("fixture/hang", json!({}), None),
        )
        .await;
        assert!(hang_res.is_err(), "挂起请求应触发外层超时");
        assert!(
            !client.has_in_flight_requests().await,
            "外层取消后 pending 表不得残留幽灵条目锁死宿主回收"
        );

        // 2) respond_result 必须刷新所属会话的 last_activity_ms 并清除待答表单。
        client
            .request_with_timeout(
                "fixture/elicit",
                json!({ "sessionId": "s-1", "rpcId": "e-1" }),
                Some(Duration::from_secs(2)),
            )
            .await
            .unwrap();
        let _req = tokio::time::timeout(Duration::from_secs(2), s1.channels.requests.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(client.session_has_pending_elicitation("s-1"));
        s1.last_activity_ms.store(1_000, Ordering::Release);
        client
            .respond_result(json!("e-1"), json!({ "action": "accept", "content": {} }))
            .await
            .unwrap();
        assert!(!client.session_has_pending_elicitation("s-1"));
        assert!(
            s1.last_activity_ms.load(Ordering::Acquire) > 1_000,
            "答复审批/表单后必须刷新会话活跃时间戳"
        );

        // 3) 未挂载会话早到帧被 EARLY_BUFFER_CAP 淘汰时，必须同步清理对应的 elicitation 状态。
        client
            .request_with_timeout(
                "fixture/flood_early",
                json!({ "sessionId": "s-orphan" }),
                Some(Duration::from_secs(2)),
            )
            .await
            .unwrap();
        // 同步发一条普通请求确保 stdout 已读完前面所有 flood 帧
        client
            .request_with_timeout("fixture/ping", json!({}), Some(Duration::from_secs(2)))
            .await
            .unwrap();
        assert!(
            !client.session_has_pending_elicitation("s-orphan"),
            "早到队列淘汰 elicitation 帧后必须同步清理 elicitations_by_session，不得永久锁死宿主回收"
        );

        // 4) 进程关闭后 router.closed == true，再调用 attach_session 不得往 by_session 插入孤儿通道。
        client.close().await;
        assert!(client.has_exited());
        let _late = client.attach_session("s-after-close");
        assert!(
            !client
                .router
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .by_session
                .contains_key("s-after-close"),
            "reader 退出后 attach_session 不得向已关闭路由器注册新通道"
        );
    }

    #[tokio::test]
    async fn multiplexed_concurrent_write_frame_serializes_via_write_gate_without_false_503() {
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args([
                "-e",
                r#"
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let q; try { q = JSON.parse(line); } catch { return; }
  if (q.id === undefined) return;
  if (q.method === 'session/prompt') {
    const sid = q.params.sessionId;
    const text = q.params.prompt[0].text;
    setTimeout(() => {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: sid + ':' + text } } }
      }));
      console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: { stopReason: 'end_turn', echo: sid + ':' + text } }));
    }, 5);
    return;
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: {} }));
});
"#,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let client = AcpClient::spawn_command_multiplexed(command).await.unwrap();
        let sessions: Vec<_> = (0..4)
            .map(|i| {
                let sid = format!("s-conc-{i}");
                let attached = client.attach_session(&sid);
                (sid, attached)
            })
            .collect();

        // 同时向共享 ACP 进程发起 16 个并发写入（远超底层 channel(1) 槽位）：
        // `write_gate` 必须串行化写入，绝不因 try_send 撞满而返回假性 503 `写入队列不可用`。
        let barrier = Arc::new(tokio::sync::Barrier::new(16));
        let mut handles = Vec::with_capacity(16);
        for i in 0..16usize {
            let c = client.clone();
            let b = barrier.clone();
            let sid = format!("s-conc-{}", i % 4);
            let msg = format!("m-{i}");
            handles.push(tokio::spawn(async move {
                b.wait().await;
                c.session_prompt(&sid, vec![json!({ "type": "text", "text": msg })])
                    .await
            }));
        }
        for (i, h) in handles.into_iter().enumerate() {
            let res = h
                .await
                .unwrap()
                .unwrap_or_else(|e| panic!("并发请求 #{i} 不得因写入队列竞争失败：{e:#}"));
            assert_eq!(res["stopReason"], "end_turn");
            assert_eq!(res["echo"], format!("s-conc-{}:m-{i}", i % 4));
        }

        drop(sessions);
        client.close().await;
    }

    #[tokio::test]
    async fn writer_broken_marks_client_unhealthy_and_pool_evicts_poisoned_host() {
        let spawn_live_client = || async {
            let mut command = crate::process::hidden_tokio_command("node");
            command
                .args([
                    "-e",
                    r#"
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let q; try { q = JSON.parse(line); } catch { return; }
  if (q.id === undefined) return;
  console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: { ok: true } }));
});
"#,
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            AcpClient::spawn_command_multiplexed(command).await.unwrap()
        };

        let notify = Arc::new(tokio::sync::Notify::new());
        let pool = super::super::acp_pool::AcpPool::new(notify);
        let key = super::super::acp_pool::HostKey {
            instance_id: "antigravity:local".into(),
            executable: "agy".into(),
            cwd_key: "e:/poison-host-test".into(),
            app_data_dir: None,
            dangerously_skip_permissions: false,
            auto_compact_override: None,
        };

        let c1 = spawn_live_client().await;
        let (res1, cold1) = pool
            .acquire_or_spawn_for_session(key.clone(), None, None, None, || {
                let k = key.clone();
                let c = c1.clone();
                async move {
                    Ok(super::super::acp_pool::ReadyHostBundle {
                        key: k,
                        client: c,
                        init: json!({}),
                        auth: json!({}),
                        gemini_root: None,
                        account: None,
                    })
                }
            })
            .await
            .unwrap();
        assert!(cold1);
        let host1 = res1.host().clone();
        drop(res1);
        assert!(c1.is_live());
        assert!(c1.is_healthy_for_pool());

        // 模拟写入任务异常退出但 stdout 仍保持打开（is_live == true, is_writer_broken == true）：
        // 1) write_frame 必须快速失败并返回 DispatchFailure { dispatched: false }；
        // 2) AcpPool::acquire_or_spawn_for_session 必须立即驱逐坏宿主并冷启动健康新宿主，绝不毒化 HostKey。
        c1.mark_writer_broken();
        assert!(c1.is_live(), "stdout 未断时 is_live 仍为 true");
        assert!(c1.is_writer_broken());
        assert!(!c1.is_healthy_for_pool());

        let resume_err = c1
            .session_resume("s-broken", ".", None)
            .await
            .unwrap_err();
        let dispatch_failure = resume_err
            .downcast_ref::<crate::service_transport::DispatchFailure>()
            .expect("坏写入器在 session_resume 快速失败必须返回原始 DispatchFailure");
        assert!(
            !dispatch_failure.dispatched,
            "未写出管道前快速失败必须标记 dispatched = false"
        );

        let prompt_err = c1
            .session_prompt("s-broken", vec![json!({ "type": "text", "text": "hi" })])
            .await
            .unwrap_err();
        let api_err = prompt_err
            .downcast_ref::<ApiError>()
            .expect("session_prompt 应经 map_mutating_rpc_error 将写前 DispatchFailure 映射为 ApiError");
        assert_eq!(api_err.code, 503);
        assert!(
            !api_err.outcome_unknown,
            "坏写入器写前快速失败必须保持 outcome_unknown = false，不阻断可靠重试"
        );

        let (res2, cold_start) = pool
            .acquire_or_spawn_for_session(key.clone(), None, None, None, || {
                let k = key.clone();
                async move {
                    let c2 = spawn_live_client().await;
                    Ok(super::super::acp_pool::ReadyHostBundle {
                        key: k,
                        client: c2,
                        init: json!({}),
                        auth: json!({}),
                        gemini_root: None,
                        account: None,
                    })
                }
            })
            .await
            .unwrap();
        assert!(cold_start, "遇到坏宿主时必须冷启动全新健康宿主而非复用坏宿主");
        let host2 = res2.host().clone();
        assert_ne!(host2.id, host1.id);
        assert!(host2.client.is_healthy_for_pool());
        assert_ne!(
            host1.state(),
            super::super::acp_pool::HostState::Active,
            "被驱逐的坏宿主不得继续停留在 Active 状态"
        );

        // 空置的坏宿主应被异步关闭退出，释放进程资源。
        let deadline = std::time::Instant::now() + Duration::from_secs(4);
        while host1.client.is_live() {
            assert!(
                std::time::Instant::now() < deadline,
                "被驱逐的空坏宿主必须在短时间内退出"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // 验证持槽位期间写入器损坏时，HostSlotReservation::drop 同样自动将宿主标为非 Active 并触发关闭。
        host2.client.mark_writer_broken();
        drop(res2);
        assert_ne!(
            host2.state(),
            super::super::acp_pool::HostState::Active,
            "预占槽位释放时若写入器已损坏，必须立即退出 Active 并安排关闭"
        );
        let deadline = std::time::Instant::now() + Duration::from_secs(4);
        while host2.client.is_live() {
            assert!(
                std::time::Instant::now() < deadline,
                "reservation drop 触发的坏宿主关闭必须及时退出"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    async fn cancelled_write_frame_does_not_poison_healthy_shared_host() {
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args([
                "-e",
                r#"
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let q; try { q = JSON.parse(line); } catch { return; }
  if (q.id === undefined) return;
  console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: { ok: true, m: q.method } }));
});
"#,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let client = AcpClient::spawn_command_multiplexed(command).await.unwrap();

        // 连续发起大量在极短窗口内被取消的并发写入与正常请求，验证 `writer.reserve()` 保证取消不会导致
        // 后续 `try_send` 撞满 `channel(1)` 而错误置位 `writer_broken` 毒死健康共享宿主。
        let large_text = "x".repeat(64 * 1024);
        for round in 0..20usize {
            let c1 = client.clone();
            let payload = large_text.clone();
            let cancelled = tokio::spawn(async move {
                let _ = tokio::time::timeout(
                    Duration::from_micros(50),
                    c1.notify("session/cancel", json!({ "sessionId": format!("c-{round}"), "pad": payload })),
                )
                .await;
            });
            let c2 = client.clone();
            let survivor = tokio::spawn(async move {
                c2.request_with_timeout("fixture/ping", json!({ "round": round }), Some(Duration::from_secs(5)))
                    .await
            });
            let _ = cancelled.await;
            let res = survivor
                .await
                .unwrap()
                .unwrap_or_else(|e| panic!("第 {round} 轮取消竞态后健康宿主写入失败：{e:#}"));
            assert_eq!(res["ok"], true);
            assert!(
                client.is_healthy_for_pool(),
                "第 {round} 轮写取消不得误把健康共享宿主标为 writer_broken"
            );
        }

        client.close().await;
    }
}
