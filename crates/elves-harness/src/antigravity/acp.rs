//! Antigravity 官方 CLI 的 ACP（Agent Client Protocol）stdio JSON-RPC 2.0 传输层。
//!
//! 严格遵循 AGENTS.md 约定：所有与 Antigravity 的交互、状态读取、会话管理及能力探测
//! 均只通过官方 `agy acp` 提供的标准 ACP 协议进行，不绕过 CLI 读写内部状态文件或提取凭据。

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdout, Command};
use tokio::sync::{Mutex, mpsc, oneshot, watch};

use super::super::ApiError;
use super::order_barrier::{OrderBarriers, OrderWait};
use crate::service_transport::{WriteFrame, guarded_write, spawn_writer};

const WRITE_TIMEOUT: Duration = Duration::from_secs(15);
/// 多模态大帧（最高 30 MiB 原始媒体 → ~40 MiB Base64 JSON）经本机/WSL stdio 管道写入的动态超时封顶。
const MAX_WRITE_TIMEOUT: Duration = Duration::from_secs(60);
const RPC_TIMEOUT: Duration = Duration::from_secs(60);
/// 用户要求（2026-12-10）：冷启动握手阶段（`initialize` / `session/list` / `authenticate`）单独收紧超时，
/// 避免 `agy acp` 首次请求 Google 上游 `loadCodeAssist` 单次网络或代理挂起时干等 60 秒才报错；
/// 正常冷启动实测 3~5 秒（WSL 偶发 10~12 秒），18 秒留足正常余量，且配合 `runtime_host.rs` 的 1 次静默重建重试，
/// 即使连续失败也可在 40 秒 `response_pending` 窗口内结束，恢复成功时约 22~25 秒内自动建会。
pub(super) const HANDSHAKE_RPC_TIMEOUT: Duration = Duration::from_secs(18);
/// 放宽单帧读取上限至 48 MiB，兼容 `session/load` 回放包含最大 30 MiB 原始媒体的单条 Base64 JSON 帧。
const MAX_FRAME_BYTES: usize = 48 * 1024 * 1024;
const STDERR_TAIL_LIMIT: usize = 8192;
const NON_JSON_STDOUT_LIMIT: usize = 4096;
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

crate::instances::impl_known_instance_config_source!(EnvConfig);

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
fn enqueue_order_marker(
    order: &OrderBarriers,
    updates: &mpsc::UnboundedSender<Value>,
) -> Option<OrderWait> {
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
            .filter(|(_, (created, _))| {
                now.saturating_duration_since(*created) >= EARLY_SESSION_TTL
            })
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
        let now_ms = elves_core::now_ms();
        let removed_legacy = self.legacy_elicitations.remove(id_key);
        if removed_legacy && let Some(route) = &self.legacy {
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
            guard.touch_session(&session_id, elves_core::now_ms());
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
        guard.touch_session(&self.session_id, elves_core::now_ms());
    }
}

/// 整棵 `agy acp` 进程树的终止句柄。
/// 只杀根进程会留下 agy 自己拉起的子进程（实测：非读 stdin 的 MCP 子进程在根进程被强杀或 stdin 关闭后仍然存活），
/// 它们会长期占用内存、端口和文件。Windows 上把根进程放进带 `KILL_ON_JOB_CLOSE` 的作业对象，
/// 终止或丢弃句柄时整棵树一起结束；其他平台暂沿用只结束根进程的原行为（未实现进程组，见 product-behavior 的进程回收条目）。
#[derive(Default)]
struct ProcessTree {
    #[cfg(windows)]
    job: Option<elves_core::windows_integration::ProcessJob>,
}

impl ProcessTree {
    #[cfg(windows)]
    fn attach(child: &Child) -> Self {
        match child
            .raw_handle()
            .context("AGY 后台进程句柄不可用")
            .and_then(|handle| elves_core::windows_integration::ProcessJob::attach(handle, false))
        {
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

#[derive(Clone)]
struct WslHostIdentity {
    distribution: String,
    user: String,
    conn_id: String,
}

/// 单条活跃的 `agy acp` JSON-RPC 2.0 进程连接（同时支持单会话旧模式与按 `sessionId` 多路复用共享模式）。
pub(crate) struct AcpClient {
    host_id: String,
    os_pid: Option<u32>,
    wsl_identity: Option<WslHostIdentity>,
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
    /// 外部 `close*` 方法或 `Drop` 已接管进程退出等待，读帧任务不再抢先发出 `exited_tx = true`、重复触发 WSL 清理或误计发行版退避。
    closing_managed: Arc<AtomicBool>,
    exited_tx: Arc<watch::Sender<bool>>,
    exited_rx: watch::Receiver<bool>,
    /// 有界累积原始 stderr 字节（8 KiB 上限），保持 UTF-16LE 2 字节对齐并在读取处统一解码。
    stderr_raw: Arc<Mutex<Vec<u8>>>,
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
        // 与 close() / close_gracefully() / close_idle_for_deletion() 对齐：先置位关闭接管标记，
        // 避免直接 drop WSL AcpClient 时与 stdout 读帧任务并跑双次 wsl.exe 清理，并在冷启动 abort 时豁免误触发发行版退避。
        self.closing_managed.store(true, Ordering::Release);
        self.live.store(false, Ordering::Release);
        let writer_task = self
            .writer_task
            .lock()
            .ok()
            .and_then(|mut guard| guard.take());
        if let Some(ref task) = writer_task {
            task.abort();
        }
        // AGY-012：WSL 实例最后一份 Arc<AcpClient> 丢弃且处于 Tokio 运行时内时，无论 child 锁当前是否被竞争持有，
        // 一律将 writer_task、child、tree 与 WSL 身份移交后台任务异步优雅收尾（先等待关闭 stdin 发送 EOF、
        // 再持 child 锁按 ELVES_ACP_CONN_ID 在 Linux 侧发 POSIX TERM/KILL 并 wait()，最后才释放 tree），
        // 绝不在同步 Drop 中退回 self.tree.terminate() 硬杀 Windows ProcessJob。
        if let Some(wsl) = self.wsl_identity.clone()
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let child = self.child.clone();
            let tree = self.tree.clone();
            let exited_tx = self.exited_tx.clone();
            handle.spawn(async move {
                if let Some(task) = writer_task {
                    let _ = task.await;
                }
                close_wsl_child_process(&child, &tree, Duration::from_millis(800), false, || {
                    super::wsl_lifecycle::terminate_wsl_processes_by_env(
                        &wsl.distribution,
                        &wsl.user,
                        ELVES_ACP_CONN_ID_ENV,
                        &wsl.conn_id,
                    )
                })
                .await;
                drop(tree);
                let _ = exited_tx.send(true);
            });
            return;
        }
        // 本机实例（或无 Tokio 运行时兜底）：最后一份 Arc<AcpClient> 丢弃时立即终止整棵进程树与根进程，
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

/// 按需先等待 `graceful_wait` 优雅退出；无需等待或等待未获得退出状态时，触发 `on_force_kill`
/// （例如终止 `ProcessTree`）并执行 `start_kill` + `kill_wait` 回收，按需捕获强杀后的退出码。
async fn force_kill_and_wait_child(
    child: &mut Child,
    graceful_wait: Option<Duration>,
    kill_wait: Duration,
    capture_kill_exit_code: bool,
    on_force_kill: impl FnOnce(),
) -> Option<i32> {
    if let Some(wait) = graceful_wait
        && let Ok(Ok(status)) = tokio::time::timeout(wait, child.wait()).await
    {
        return status.code();
    }
    on_force_kill();
    let _ = child.start_kill();
    let kill_res = tokio::time::timeout(kill_wait, child.wait()).await;
    if capture_kill_exit_code && let Ok(Ok(status)) = kill_res {
        return status.code();
    }
    None
}

/// ACP 进程初始等待超时后的统一收尾：按需在 Linux 侧清理 WSL 进程，再等待 1500ms 复核，
/// 仍未退出时按需终止 `ProcessTree` 并执行 `start_kill` + 2s 等待。
async fn cleanup_and_force_kill_child<Fut>(
    child: &mut Child,
    tree: Option<&ProcessTree>,
    cleanup_wsl_host: Option<Fut>,
) where
    Fut: std::future::Future<Output = ()>,
{
    if let Some(cleanup) = cleanup_wsl_host {
        cleanup.await;
    }
    force_kill_and_wait_child(
        child,
        Some(Duration::from_millis(1500)),
        Duration::from_secs(2),
        false,
        || {
            if let Some(tree) = tree {
                tree.terminate();
            }
        },
    )
    .await;
}

/// AGY-012：WSL 实例禁止先硬杀 Windows ProcessJob，统一按以下顺序收尾：
/// 1. 持 `child` 锁先等待 `initial_wait`，让收到 stdin EOF 的 `agy acp` 优雅退出；
/// 2. 按 `ELVES_ACP_CONN_ID` 在 Linux 侧收敛全部子进程（`cleanup_when_empty == false` 且槽位已空时跳过）；
/// 3. 若根进程仍未退出，再等待 1500ms 复核，超时才由 `ProcessTree` 终止 + `start_kill` + 2s 等待兜底；
/// 4. 清空槽位。
async fn close_wsl_child_process<F, Fut>(
    child_slot: &Mutex<Option<Child>>,
    tree: &ProcessTree,
    initial_wait: Duration,
    cleanup_when_empty: bool,
    cleanup_wsl_host: F,
) where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let mut slot = child_slot.lock().await;
    let has_child = slot.is_some();
    let mut exited = false;
    if let Some(child) = slot.as_mut()
        && tokio::time::timeout(initial_wait, child.wait())
            .await
            .is_ok()
    {
        exited = true;
    }
    if !exited && let Some(child) = slot.as_mut() {
        cleanup_and_force_kill_child(child, Some(tree), Some(cleanup_wsl_host())).await;
    } else if has_child || cleanup_when_empty {
        cleanup_wsl_host().await;
    }
    slot.take();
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

/// 更新进行中替换 agy 的瞬间，可执行文件路径可能短暂不存在或被占用，启动会失败：
/// 只在更新进行中、且只对启动失败重试几次（每次 1 秒），不让用户因此看到一次失败的会话启动；没有更新时一次失败就如实返回。
async fn spawn_child_with_update_retry(
    command: &mut Command,
    lease: Option<&super::agy_update::AgyProcessLease>,
) -> anyhow::Result<Child> {
    let mut attempts = 0u8;
    loop {
        match command.spawn() {
            Ok(child) => return Ok(child),
            Err(_) if attempts < 3 && lease.is_some_and(|l| l.update_in_flight()) => {
                attempts += 1;
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            Err(error) => return Err(error).context("无法启动 Antigravity ACP CLI"),
        }
    }
}

fn build_initial_router(
    legacy_mode: bool,
    order: &Arc<OrderBarriers>,
    activity_ms: &Arc<AtomicU64>,
) -> (Arc<std::sync::Mutex<SessionRouter>>, Option<AcpChannels>) {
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
    (
        Arc::new(std::sync::Mutex::new(router_state)),
        legacy_channels,
    )
}

/// 按原始字节块连续读取并有界累积 8 KiB `stderr_raw`，杜绝 `read_until(b'\n')` 劈开 UTF-16LE 的 `\n\0` 字符导致乱码；
/// 超出 8 KiB 上限后仍持续排空管道直到 EOF，防止子进程因 stderr 缓冲区写满而阻塞。
fn spawn_stderr_reader(
    mut stderr: ChildStderr,
    stderr_raw_sink: Arc<Mutex<Vec<u8>>>,
    login_email: Arc<Mutex<Option<String>>>,
) {
    tokio::spawn(async move {
        let mut chunk = [0u8; 1024];
        let mut found_email = false;
        loop {
            let Ok(size) = stderr.read(&mut chunk).await else {
                break;
            };
            if size == 0 {
                break;
            }
            let snapshot = {
                let mut raw = stderr_raw_sink.lock().await;
                let room = STDERR_TAIL_LIMIT.saturating_sub(raw.len());
                if room > 0 {
                    raw.extend_from_slice(&chunk[..size.min(room)]);
                    (!found_email).then(|| raw.clone())
                } else {
                    None
                }
            };
            // 只取本连接官方 CLI 的成功登录展示行；基于完整累积的 `stderr_raw` 统一解码，不解析 Token、认证链接或完整日志。
            if let Some(raw_bytes) = snapshot {
                let decoded = super::wsl_lifecycle::decode_wsl_output(&raw_bytes);
                if let Some(email) = decoded
                    .lines()
                    .find_map(super::quota_identity::authenticated_email)
                {
                    *login_email.lock().await = Some(email);
                    found_email = true;
                }
            }
        }
    });
}

struct AcpReadLoopContext {
    activity_ms: Arc<AtomicU64>,
    pending: PendingReplies,
    live: Arc<AtomicBool>,
    closing_managed: Arc<AtomicBool>,
    stderr_raw: Arc<Mutex<Vec<u8>>>,
    wsl_identity: Option<WslHostIdentity>,
    router: Arc<std::sync::Mutex<SessionRouter>>,
    exited_tx: Arc<watch::Sender<bool>>,
    tree: Weak<ProcessTree>,
    child: Weak<Mutex<Option<Child>>>,
    lease: Option<super::agy_update::AgyProcessLease>,
}

struct DisconnectSummaryInput {
    reason: String,
    non_json_stdout_raw: Vec<u8>,
    received_json_frame: bool,
    exit_code: Option<i32>,
    managed_close: bool,
}

impl AcpReadLoopContext {
    async fn run(mut self, stdout: ChildStdout) {
        let lease_guard = self.lease.take();
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::new();
        // 有界累积非 JSON 的原始 stdout 字节：完整保留 UTF-16LE 的 2 字节对齐（避免 read_until(b'\n') 切开 `\n\0`），
        // 供进程异常退出时精准提取 `wsl.exe` 写往 stdout 的 `Wsl/Service/WSAENOBUFS` 等系统级报错（AGY-012）。
        let mut non_json_stdout_raw = Vec::<u8>::new();
        let mut received_json_frame = false;
        let mut wsl_success_recorded = false;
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
                break (String::from("Antigravity ACP 输出帧超过 48 MiB 上限"), true);
            }
            let text = String::from_utf8_lossy(&line);
            let trimmed = text.trim();
            if trimmed.is_empty() {
                if !received_json_frame {
                    append_non_json_stdout(&mut non_json_stdout_raw, &line);
                }
                continue;
            }
            let now_ms = elves_core::now_ms();
            self.activity_ms.store(now_ms, Ordering::Relaxed);
            if trimmed.starts_with(ANTIGRAVITY_AUTH_STDOUT_PREFIX) {
                self.fail_pending_auth_required();
                break (
                    String::from("Antigravity 实例尚未登录，已停止等待交互式 OAuth"),
                    true,
                );
            }
            let Ok(frame) = serde_json::from_str::<Value>(trimmed) else {
                append_non_json_stdout(&mut non_json_stdout_raw, &line);
                continue;
            };
            received_json_frame = true;
            if !wsl_success_recorded && let Some(ref wsl) = self.wsl_identity {
                super::wsl_lifecycle::record_wsl_success(&wsl.distribution);
                wsl_success_recorded = true;
            }
            self.dispatch_json_frame(frame, now_ms);
        };

        let managed_close = self.closing_managed.load(Ordering::Acquire);
        let exit_code = self
            .cleanup_child_after_loop(terminate_orphan, managed_close)
            .await;
        self.finalize_disconnect(DisconnectSummaryInput {
            reason,
            non_json_stdout_raw,
            received_json_frame,
            exit_code,
            managed_close,
        })
        .await;
        drop(lease_guard);
        // 若由外部 close_gracefully / close_idle_for_deletion 接管，则等其完成 child.wait() + tree.terminate()
        // 后再发 exited_tx = true，保证 `has_exited() == true` 严格代表 OS 句柄已 100% 释放。
        if !self.closing_managed.load(Ordering::Acquire) {
            let _ = self.exited_tx.send(true);
        }
    }

    fn fail_pending_auth_required(&self) {
        // 未登录环境下 agy acp 收到 authenticate 会打印 OAuth 链接并阻塞等待浏览器回调；
        // Elves 不在后台探测或普通请求中无限阻塞，立即按 424（backendAuthRequired）返回登录指引。
        let mut waiters = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let r = self.router.lock().unwrap_or_else(|e| e.into_inner());
        for (_, reply) in waiters.drain() {
            // 合成的失败回包同样要排在已入队的通知之后：此前读到的文字帧可能还在队列里，
            // 请求方若先收尾轮次，这些帧会落到已结束的轮次之后。
            let order = r.issue_barrier_for(reply.ordered_legacy, reply.ordered_session.as_deref());
            let _ = reply.tx.send((
                Err(ApiError::backend_auth_required(
                    "Antigravity 实例尚未登录，请先在目标环境执行 `agy` 或 `agy acp --login` 完成登录后重试",
                )
                .into()),
                order,
            ));
        }
    }

    fn dispatch_json_frame(&self, frame: Value, now_ms: u64) {
        let has_method = frame.get("method").and_then(Value::as_str).is_some();
        let has_id = frame.get("id").is_some_and(|id| !id.is_null());
        if frame["method"] == "$/cancel_request" {
            self.dispatch_cancel_request(&frame, now_ms);
        } else if has_method && has_id {
            self.dispatch_incoming_request(&frame, now_ms);
        } else if has_method {
            self.dispatch_notification(frame, now_ms);
        } else if has_id {
            self.dispatch_rpc_response(&frame, now_ms);
        }
    }

    fn dispatch_cancel_request(&self, frame: &Value, now_ms: u64) {
        let Some(id) = frame["params"].get("requestId").filter(|id| !id.is_null()) else {
            return;
        };
        let req = AcpIncomingRequest {
            id: id.clone(),
            method: "$/cancel_request".into(),
            params: frame["params"].clone(),
        };
        let id_key = id.to_string();
        let mut r = self.router.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(route) = &r.legacy {
            // 取消与请求走同一有序通道，不能先处理取消、再迟到登记已失效的表单。
            let _ = route.requests.send(OrderedRequest {
                request: req,
                order: None,
            });
            return;
        }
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

    fn dispatch_incoming_request(&self, frame: &Value, now_ms: u64) {
        let method = frame["method"].as_str().unwrap_or_default().to_owned();
        let params = frame.get("params").cloned().unwrap_or(Value::Null);
        let sid = params
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let id_key = frame["id"].to_string();
        let mut r = self.router.lock().unwrap_or_else(|e| e.into_inner());
        if method == "elicitation/create" && !r.record_elicitation(sid.as_deref(), id_key.clone()) {
            // 重放可能排在业务答复之后才被消费，收帧处就去重，避免已答问题再次登记。
            return;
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
    }

    fn dispatch_notification(&self, frame: Value, now_ms: u64) {
        // Agent 发来的同名帧不是屏障，丢弃，避免它按可猜的编号提前放行真正的屏障。
        if super::order_barrier::is_barrier_method(&frame) {
            return;
        }
        let mut r = self.router.lock().unwrap_or_else(|e| e.into_inner());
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

    fn dispatch_rpc_response(&self, frame: &Value, now_ms: u64) {
        let Some(id) = frame["id"].as_u64() else {
            return;
        };
        let Some(reply) = self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id)
        else {
            return;
        };
        // 用户要求（AGY-009）同一条原生回复不得被拆成两条消息：`session/prompt` 的回执与通知帧走不同通道，
        // 先在所属会话的通知队列里追加屏障帧，再把结果连同等待句柄交给请求方；请求方等通知泵追上后才返回，
        // 轮次收尾因此不会先于回执之前到达的最后几个文字片段。
        let order = {
            let r = self.router.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(sid) = reply.ordered_session.as_deref() {
                r.touch_session(sid, now_ms);
            }
            r.issue_barrier_for(reply.ordered_legacy, reply.ordered_session.as_deref())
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

    async fn terminate_wsl_host(&self) {
        if let Some(ref wsl) = self.wsl_identity {
            super::wsl_lifecycle::terminate_wsl_processes_by_env(
                &wsl.distribution,
                &wsl.user,
                ELVES_ACP_CONN_ID_ENV,
                &wsl.conn_id,
            )
            .await;
        }
    }

    async fn cleanup_orphan_child_slot(
        &self,
        graceful_wait: Option<Duration>,
        kill_wait: Duration,
        terminate_tree_on_timeout: bool,
        capture_kill_exit_code: bool,
    ) -> Option<i32> {
        let Some(child_lock) = self.child.upgrade() else {
            return None;
        };
        let mut slot = child_lock.lock().await;
        let exit_code = if let Some(c) = slot.as_mut() {
            force_kill_and_wait_child(c, graceful_wait, kill_wait, capture_kill_exit_code, || {
                if terminate_tree_on_timeout && let Some(tree) = self.tree.upgrade() {
                    tree.terminate();
                }
            })
            .await
        } else {
            None
        };
        slot.take();
        exit_code
    }

    async fn cleanup_child_after_loop(
        &self,
        terminate_orphan: bool,
        managed_close: bool,
    ) -> Option<i32> {
        let mut exit_code: Option<i32> = None;
        if terminate_orphan {
            // 超大帧、读错或未登录主动中断收帧时先持锁终止并等待原生子进程彻底退出，再将 live 置 false：
            // 既避免 is_live()==false 后活进程滞留自锁，也防止并发 close/close_gracefully 看到 None 提前释放关闭租约。
            // WSL 实例坚持先 Linux 优雅收敛、后 Windows ProcessTree 兜底（AGY-012）。
            if self.wsl_identity.is_some() {
                self.terminate_wsl_host().await;
                exit_code = self
                    .cleanup_orphan_child_slot(
                        Some(Duration::from_millis(1500)),
                        Duration::from_secs(2),
                        true,
                        true,
                    )
                    .await;
            } else {
                if let Some(tree) = self.tree.upgrade() {
                    tree.terminate();
                }
                exit_code = self
                    .cleanup_orphan_child_slot(None, Duration::from_secs(3), false, true)
                    .await;
            }
        } else if !managed_close {
            // 共享或独立进程意外崩溃（stdout EOF）且并非由外部 close_gracefully 接管：
            // 确认根进程退出并清理整棵 ProcessTree，WSL 实例在持 child 锁期间完成 Linux 侧收敛后再 `slot.take()`，
            // 避免并发 `AcpClient::drop` 见 `slot == None` 提前释放 ProcessTree。
            if let Some(child_lock) = self.child.upgrade() {
                let mut slot = child_lock.lock().await;
                let mut wsl_cleaned = false;
                if let Some(c) = slot.as_mut() {
                    match tokio::time::timeout(Duration::from_secs(2), c.wait()).await {
                        Ok(Ok(status)) => exit_code = status.code(),
                        _ => {
                            let cleanup = self
                                .wsl_identity
                                .is_some()
                                .then(|| self.terminate_wsl_host());
                            cleanup_and_force_kill_child(c, None, cleanup).await;
                            if self.wsl_identity.is_some() {
                                wsl_cleaned = true;
                            }
                        }
                    }
                }
                if !wsl_cleaned {
                    self.terminate_wsl_host().await;
                }
                slot.take();
            } else {
                self.terminate_wsl_host().await;
            }
            if self.wsl_identity.is_none()
                && let Some(tree) = self.tree.upgrade()
            {
                tree.terminate();
            }
        }
        exit_code
    }

    async fn finalize_disconnect(&self, input: DisconnectSummaryInput) {
        self.live.store(false, Ordering::Release);
        let stderr_bytes = self.stderr_raw.lock().await.clone();
        let tail = super::wsl_lifecycle::decode_wsl_output(&stderr_bytes);
        let wsl_sys_err = super::wsl_lifecycle::extract_wsl_system_error(
            &input.non_json_stdout_raw,
            &stderr_bytes,
        );
        // 仅在非主动管理关闭且进程属于异常退出（未收到 JSON 帧或非 0 退出码）时才记录 WSL 发行版退避，
        // 杜绝正常关闭会话或正常 0 退出时被普通 stderr 日志误打入 30s-300s 退避。
        let managed_close = input.managed_close || self.closing_managed.load(Ordering::Acquire);
        let abnormal_exit = !input.received_json_frame || input.exit_code != Some(0);
        if let Some(ref wsl) = self.wsl_identity
            && !managed_close
            && abnormal_exit
            && (wsl_sys_err.is_some()
                || (!input.received_json_frame
                    && super::wsl_lifecycle::is_wsl_service_resource_error(&tail, input.exit_code)))
        {
            let summary = wsl_sys_err
                .clone()
                .or_else(|| (!tail.is_empty()).then(|| tail.chars().take(240).collect()))
                .unwrap_or_else(|| format!("wsl.exe 异常退出（{:?}）", input.exit_code));
            super::wsl_lifecycle::record_wsl_system_failure(&wsl.distribution, &summary);
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "antigravity.acp_wsl_system_error",
                json!({
                    "distribution": wsl.distribution,
                    "exitCode": input.exit_code,
                    "error": summary,
                }),
            );
        }
        let detail = if let Some(wsl_err) = wsl_sys_err {
            format!("{}（{wsl_err}）", input.reason)
        } else if !tail.is_empty() {
            format!(
                "{}（{}）",
                input.reason,
                tail.chars().take(240).collect::<String>()
            )
        } else if !input.received_json_frame && !input.non_json_stdout_raw.is_empty() {
            let decoded = super::wsl_lifecycle::decode_wsl_output(&input.non_json_stdout_raw);
            if decoded.is_empty() {
                input.reason
            } else {
                format!(
                    "{}（{}）",
                    input.reason,
                    decoded.chars().take(240).collect::<String>()
                )
            }
        } else {
            input.reason
        };
        let mut waiters = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let mut r = self.router.lock().unwrap_or_else(|e| e.into_inner());
        for (_, reply) in waiters.drain() {
            // 断开前已读到的通知还在队列里，合成的 503 也要排在它们之后，否则轮次会先以错误收尾，
            // 随后才处理的文字帧落成已结束轮次之后的新消息。此处各路由发送端仍存活，屏障帧排在已入队帧之后。
            let order = r.issue_barrier_for(reply.ordered_legacy, reply.ordered_session.as_deref());
            let _ = reply
                .tx
                .send((Err(ApiError::new(503, detail.clone()).into()), order));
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
}

fn append_non_json_stdout(buf: &mut Vec<u8>, line: &[u8]) {
    if buf.len() < NON_JSON_STDOUT_LIMIT {
        let room = NON_JSON_STDOUT_LIMIT - buf.len();
        buf.extend_from_slice(&line[..line.len().min(room)]);
    }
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
        let wsl_identity = (!config.is_local()).then(|| WslHostIdentity {
            distribution: config.distribution.clone(),
            user: config.user.clone(),
            conn_id: host_id.clone(),
        });
        let (client, _) =
            Self::spawn_command_inner(command, Some(lease), host_id, wsl_identity, false).await?;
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
        let host_id = uuid::Uuid::new_v4().to_string();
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
        let wsl_identity = (!config.is_local()).then(|| WslHostIdentity {
            distribution: config.distribution.clone(),
            user: config.user.clone(),
            conn_id: host_id.clone(),
        });
        let (client, channels) =
            Self::spawn_command_inner(command, Some(lease), host_id, wsl_identity, true).await?;
        Ok((
            client,
            channels.expect("legacy spawn always returns channels"),
        ))
    }

    /// 构造 `agy acp` 启动命令（不含管道与 kill_on_drop）；独立成函数以便单元测试核对基础参数与环境变量。
    #[cfg(test)]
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
        let verified_data_dir =
            app_data_dir.filter(|dir| super::local_store::valid_app_data_dir(dir));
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
    pub(crate) async fn spawn_command(
        command: Command,
    ) -> anyhow::Result<(Arc<Self>, AcpChannels)> {
        Self::spawn_command_leased(command, None).await
    }

    /// 仅测试用：用夹具命令并附带指定更新租约启动旧单会话通道模式。
    #[cfg(test)]
    async fn spawn_command_leased(
        command: Command,
        lease: Option<super::agy_update::AgyProcessLease>,
    ) -> anyhow::Result<(Arc<Self>, AcpChannels)> {
        let host_id = uuid::Uuid::new_v4().to_string();
        let (client, channels) =
            Self::spawn_command_inner(command, lease, host_id, None, true).await?;
        Ok((
            client,
            channels.expect("legacy spawn always returns channels"),
        ))
    }

    /// 仅测试用：用夹具命令启动多路复用模式 `AcpClient`，不登记更新租约。
    #[cfg(test)]
    pub(crate) async fn spawn_command_multiplexed(command: Command) -> anyhow::Result<Arc<Self>> {
        let host_id = uuid::Uuid::new_v4().to_string();
        let (client, _) = Self::spawn_command_inner(command, None, host_id, None, false).await?;
        Ok(client)
    }

    async fn spawn_command_inner(
        mut command: Command,
        lease: Option<super::agy_update::AgyProcessLease>,
        host_id: String,
        wsl_identity: Option<WslHostIdentity>,
        legacy_mode: bool,
    ) -> anyhow::Result<(Arc<Self>, Option<AcpChannels>)> {
        let mut child = spawn_child_with_update_retry(&mut command, lease.as_ref()).await?;
        let os_pid = child.id();
        let tree = Arc::new(ProcessTree::attach(&child));
        let stdin = child.stdin.take().context("Antigravity ACP stdin 不可用")?;
        let stdout = child
            .stdout
            .take()
            .context("Antigravity ACP stdout 不可用")?;
        let stderr = child
            .stderr
            .take()
            .context("Antigravity ACP stderr 不可用")?;
        let child = Arc::new(Mutex::new(Some(child)));

        let (writer, writer_task) = spawn_writer(stdin, WRITE_TIMEOUT);
        let writer_broken = Arc::new(AtomicBool::new(false));
        let pending: PendingReplies = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let live = Arc::new(AtomicBool::new(true));
        let closing_managed = Arc::new(AtomicBool::new(false));
        let (exited_tx_raw, exited_rx) = watch::channel(false);
        let exited_tx = Arc::new(exited_tx_raw);
        let stderr_raw = Arc::new(Mutex::new(Vec::<u8>::new()));
        let activity_ms = Arc::new(AtomicU64::new(elves_core::now_ms()));
        let order = Arc::new(OrderBarriers::default());

        let (router, legacy_channels) = build_initial_router(legacy_mode, &order, &activity_ms);

        let login_email = Arc::new(Mutex::new(None));
        spawn_stderr_reader(stderr, stderr_raw.clone(), login_email.clone());

        // 使用 Weak 引用传入读帧任务，绝不延长 ProcessTree（Windows KILL_ON_JOB_CLOSE）与 Child（kill_on_drop）的生命周期，
        // 确保外层 AcpClient 在中止/取消路径被直接丢弃时仍能触发收尾。
        let read_ctx = AcpReadLoopContext {
            activity_ms: activity_ms.clone(),
            pending: pending.clone(),
            live: live.clone(),
            closing_managed: closing_managed.clone(),
            stderr_raw: stderr_raw.clone(),
            wsl_identity: wsl_identity.clone(),
            router: router.clone(),
            exited_tx: exited_tx.clone(),
            tree: Arc::downgrade(&tree),
            child: Arc::downgrade(&child),
            lease,
        };
        tokio::spawn(read_ctx.run(stdout));

        Ok((
            Arc::new(Self {
                host_id,
                os_pid,
                wsl_identity,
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
                stderr_raw,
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
        let last_activity_ms = Arc::new(AtomicU64::new(elves_core::now_ms()));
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
            elves_core::now_ms().saturating_sub(self.activity_ms.load(Ordering::Relaxed)),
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
            wsl_identity: None,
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
            stderr_raw: Arc::new(Mutex::new(Vec::new())),
            login_email: Arc::new(Mutex::new(None)),
            child: Arc::new(Mutex::new(None)),
            initialize_result: Mutex::new(Value::Null),
            order: Arc::new(OrderBarriers::default()),
            router: Arc::new(std::sync::Mutex::new(SessionRouter::default())),
            activity_ms: Arc::new(AtomicU64::new(elves_core::now_ms())),
            tree: Arc::new(ProcessTree::default()),
        })
    }

    /// 顺序屏障（兼容旧单会话入口与单元测试夹具；多路复用会话应使用 `AttachedSession::order`）。
    #[cfg(test)]
    pub(super) fn order(&self) -> &Arc<OrderBarriers> {
        &self.order
    }

    async fn abort_writer_task(&self) {
        let task = self
            .writer_task
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(task) = task {
            task.abort();
            let _ = task.await;
        }
    }

    async fn cleanup_wsl_host_processes(&self) {
        if let Some(ref wsl) = self.wsl_identity {
            super::wsl_lifecycle::terminate_wsl_processes_by_env(
                &wsl.distribution,
                &wsl.user,
                ELVES_ACP_CONN_ID_ENV,
                &wsl.conn_id,
            )
            .await;
        }
    }

    pub(crate) async fn close(&self) {
        self.closing_managed.store(true, Ordering::Release);
        self.live.store(false, Ordering::Release);
        if self.wsl_identity.is_some() {
            // AGY-012：WSL 实例禁止先硬杀 Windows ProcessJob，先关 stdin 让 agy acp 优雅退出，
            // 再按 ELVES_ACP_CONN_ID 在 Linux 侧收敛全部子进程，仅在仍未退出时才由 ProcessTree 兜底。
            self.abort_writer_task().await;
            close_wsl_child_process(
                &self.child,
                &self.tree,
                Duration::from_millis(1500),
                true,
                || self.cleanup_wsl_host_processes(),
            )
            .await;
            let _ = self.exited_tx.send(true);
            return;
        }
        // 本机实例：先结束整棵进程树，再持 child 锁收尾根进程，防止并发收尾提前返回。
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
    /// 等待至多 `wait`；超时则退回清理整棵进程树。WSL 实例始终坚持先 Linux 优雅收敛、再 Windows ProcessTree 兜底。
    pub(crate) async fn close_gracefully(&self, wait: Duration) {
        self.closing_managed.store(true, Ordering::Release);
        self.live.store(false, Ordering::Release);
        self.abort_writer_task().await;
        if self.wsl_identity.is_some() {
            close_wsl_child_process(&self.child, &self.tree, wait, true, || {
                self.cleanup_wsl_host_processes()
            })
            .await;
            let _ = self.exited_tx.send(true);
            return;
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
        self.abort_writer_task().await;
        let mut slot = self.child.lock().await;
        if let Some(child) = slot.as_mut() {
            // 退出码不是原生历史的完成证据；退出后仍必须严格核对落盘状态和全部文件占用。
            let _status = tokio::time::timeout(Duration::from_secs(10), child.wait())
                .await
                .context("原生空闲连接未确认退出，本次未删除")??;
        }
        slot.take();
        if self.wsl_identity.is_some() {
            // WSL 实例先在 Linux 侧优雅收敛遗留子进程，避免 Windows ProcessJob 强杀制造 Interop 孤儿。
            self.cleanup_wsl_host_processes().await;
        } else {
            // 根进程已按原生流程退出并落盘：再清理它遗留的子进程。
            self.tree.terminate();
        }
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
        match tokio::time::timeout(MAX_WRITE_TIMEOUT, self.writer.reserve()).await {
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
        self.activity_ms
            .store(elves_core::now_ms(), Ordering::Relaxed);
        let mut bytes = serde_json::to_vec(frame)?;
        bytes.push(b'\n');
        // 小帧维持 15s 写超时；多模态大帧每 MiB 额外给 1s（封顶 60s），避免 30 MiB 媒体经 WSL 管道写入被误判超时毒死共享宿主。
        let extra_secs = (bytes.len() / (1024 * 1024)) as u64;
        let write_timeout = WRITE_TIMEOUT
            .saturating_add(Duration::from_secs(extra_secs))
            .min(MAX_WRITE_TIMEOUT);
        let res = guarded_write(&self.writer, bytes, None, write_timeout).await;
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
        self.request_observing_write(method, params, timeout, None)
            .await
    }

    async fn request_observing_write(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
        written: Option<oneshot::Sender<()>>,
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
                return Err(ApiError::new(
                    409,
                    "Antigravity 正在等待问题答复，请先回答或取消当前表单",
                )
                .into());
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
                crate::send_timing::checkpoint(
                    "agy_prompt_written",
                    json!({"rpcId":id,"ok":false}),
                );
            }
            return Err(error);
        }
        if method == "session/prompt" {
            crate::send_timing::record_stage("agyPromptWriteMs", write_started.elapsed());
            // 用户要求发送耗时可归因：这只证明 stdin 写入成功，绝不称为 CLI 已接收或模型已采用。
            crate::send_timing::checkpoint("agy_prompt_written", json!({"rpcId":id,"ok":true}));
        }
        // 仅允许开始核对本次写入后的转录；写入本身不是接收回执。
        if let Some(written) = written {
            let _ = written.send(());
        }
        let reply = match timeout {
            Some(duration) => match tokio::time::timeout(duration, rx).await {
                Ok(received) => received,
                Err(_) => {
                    let stderr_bytes = self.stderr_raw.lock().await.clone();
                    let tail = super::wsl_lifecycle::decode_wsl_output(&stderr_bytes);
                    let extra = if tail.is_empty() {
                        String::new()
                    } else {
                        format!("（{}）", tail.chars().take(200).collect::<String>())
                    };
                    return Err(ApiError::new(
                        504,
                        format!("Antigravity ACP 请求 {method} 超时{extra}"),
                    )
                    .with_error_kind(elves_protocol_types::ElvesErrorKind::LocalRpcTimeout)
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
            Err(_) => {
                Err(ApiError::new(503, format!("Antigravity ACP 连接已中断（{method}）")).into())
            }
        }
    }

    pub(crate) async fn notify(&self, method: &str, params: Value) -> anyhow::Result<()> {
        if let Some(sid) = params.get("sessionId").and_then(Value::as_str) {
            let r = self.router.lock().unwrap_or_else(|e| e.into_inner());
            r.touch_session(sid, elves_core::now_ms());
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
        self.initialize_with_timeout(RPC_TIMEOUT).await
    }

    pub(crate) async fn initialize_with_timeout(&self, timeout: Duration) -> anyhow::Result<Value> {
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
                Some(timeout),
            )
            .await?;
        *self.initialize_result.lock().await = result.clone();
        Ok(result)
    }

    pub(crate) async fn authenticate(&self, method_id: &str) -> anyhow::Result<Value> {
        self.authenticate_with_timeout(method_id, RPC_TIMEOUT).await
    }

    pub(crate) async fn authenticate_with_timeout(
        &self,
        method_id: &str,
        timeout: Duration,
    ) -> anyhow::Result<Value> {
        self.request_with_timeout(
            "authenticate",
            json!({ "methodId": method_id }),
            Some(timeout),
        )
        .await
    }

    pub(crate) async fn session_list(&self) -> anyhow::Result<Vec<Value>> {
        self.session_list_with_timeout(RPC_TIMEOUT).await
    }

    pub(crate) async fn session_list_with_timeout(
        &self,
        timeout: Duration,
    ) -> anyhow::Result<Vec<Value>> {
        let result = self
            .request_with_timeout("session/list", json!({}), Some(timeout))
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
        if let Some(append) = system_prompt_append
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && let Some(params_obj) = params.as_object_mut()
        {
            // 官方 agy acp 1.5.25+ 仅在连接级 session/fork、session/resume、session/load 接受此扩展字段，
            // 且不落盘到 conversations/<id>.db；因此侧边会话每次创建与恢复都必须透传，维持任务边界约束。
            let meta = params_obj.entry("_meta").or_insert_with(|| json!({}));
            if !meta.is_object() {
                *meta = json!({});
            }
            meta["antigravity"] = json!({
                "systemPrompt": {
                    "append": append,
                }
            });
        }
    }

    fn attach_fork_point(params: &mut Value, fork_message_id: Option<&str>) {
        if let Some(message_id) = fork_message_id.map(str::trim).filter(|s| !s.is_empty())
            && let Some(params_obj) = params.as_object_mut()
        {
            // 官方 agy acp 1.5.28+ 在 session/fork 支持 `_meta.jetbrains.air.fork.messageId`（step-<N>），
            // 在包含该消息的轮次之后截断并分叉出独立新会话（不回滚工作区文件）。
            let meta = params_obj.entry("_meta").or_insert_with(|| json!({}));
            if !meta.is_object() {
                *meta = json!({});
            }
            meta["jetbrains"] = json!({
                "air": {
                    "fork": {
                        "messageId": message_id,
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

    /// 标准 ACP `session/fork`：从源会话当前最新进度（或 `1.5.28+` 指定历史轮次 `fork_message_id`）创建独立新会话（原会话与工作区文件不变）。
    /// 该请求会实际创建原生会话并落盘：写入后发生超时（504）或断连（503）必须标记 `outcome_unknown = true`，
    /// 防止可靠回执误判为“未发送失败”并放行前端重复创建分支；明确的 JSON-RPC 拒绝与写前失败保持 `outcome_unknown = false`。
    pub(crate) async fn session_fork(
        &self,
        session_id: &str,
        cwd: &str,
        system_prompt_append: Option<&str>,
        fork_message_id: Option<&str>,
    ) -> anyhow::Result<Value> {
        let mut params = json!({
            "sessionId": session_id,
            "cwd": cwd,
            "mcpServers": [],
        });
        Self::attach_system_prompt_append(&mut params, system_prompt_append);
        Self::attach_fork_point(&mut params, fork_message_id);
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
        self.session_prompt_observing_write(session_id, prompt, None)
            .await
    }

    pub(super) async fn session_prompt_observing_write(
        &self,
        session_id: &str,
        prompt: Vec<Value>,
        written: Option<oneshot::Sender<()>>,
    ) -> anyhow::Result<Value> {
        if let Some(timing) = crate::send_timing::current() {
            timing.set_native_session_id(session_id);
            timing.mark_dispatched();
            timing.checkpoint("agy_prompt_dispatched", json!({}));
        }
        let result = self
            .request_observing_write(
                "session/prompt",
                json!({
                    "sessionId": session_id,
                    "prompt": prompt,
                }),
                None,
                written,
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
        .filter(|e| matches!(e.status_code(), 503 | 504))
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
        if let Some(parsed) = data
            .pointer(pointer)
            .and_then(crate::service_history::parse_http_status_value)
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
            data.get("error")
                .and_then(|error| error.get("message"))
                .and_then(Value::as_str),
        ]
        .into_iter()
        .flatten()
        {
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
        let is_backend_auth =
            native.api.is_backend_auth_required() || native.upstream_status_code == Some(401);
        if is_backend_auth {
            value["backendAuthRequired"] = json!(true);
        }
        // 会话内报错渲染仍以 401 表达下游/上游认证失败（不经 HTTP 响应头传输，不会触发设备退出）。
        let display_status = if is_backend_auth {
            401
        } else {
            native.api.status_code()
        };
        value["statusCode"] = json!(display_status);
        // 区分上游真实 HTTP 状态码与本地 JSON-RPC 映射兜底（例如 -32603 映射的 503）；
        // 前端仅展示真实上游 HTTP 错误码，绝不将本地兜底 503 伪装为上游错误码前缀。
        if let Some(upstream_code) = native.upstream_status_code {
            value["upstreamStatusCode"] = json!(upstream_code);
            value["statusCodeSource"] = json!("upstream");
        } else {
            value["statusCodeSource"] = json!("localFallback");
        }
    } else if let Some(api) = failure.downcast_ref::<ApiError>() {
        // 仅将下游 BackendAuth 标为 backendAuthRequired，严禁把 Elves DeviceAuth(401) 误标为 AGY 未登录。
        let is_backend_auth = api.is_backend_auth_required();
        if is_backend_auth {
            value["backendAuthRequired"] = json!(true);
        }
        let display_status = if is_backend_auth {
            401
        } else {
            api.status_code()
        };
        value["statusCode"] = json!(display_status);
    }
    value
}

pub(super) fn needs_login(failure: &anyhow::Error) -> bool {
    failure
        .downcast_ref::<AcpRpcFailure>()
        .is_some_and(|e| e.api.is_backend_auth_required() || e.upstream_status_code == Some(401))
        || failure
            .downcast_ref::<ApiError>()
            .is_some_and(ApiError::is_backend_auth_required)
}

/// 识别本机 ACP RPC 超时（仅匹配 `request_with_timeout` 产生的本地 504，不误匹配上游 `AcpRpcFailure` 504），
/// 供 `runtime_host.rs` 在冷启动握手超时时触发杀旧进程并静默重建重试。
pub(super) fn is_rpc_timeout(failure: &anyhow::Error) -> bool {
    failure
        .downcast_ref::<ApiError>()
        .is_some_and(|e| e.error_kind() == elves_protocol_types::ElvesErrorKind::LocalRpcTimeout)
}

/// 识别官方 `agy acp` 返回的会话不存在错误（1.5.20/1.5.23 统一使用标准 JSON-RPC `-32002`，旧版可能返回 `trajectory not found`）。
/// 绝不将上游模型/资源 HTTP 404（如 `-32603` + `statusCode: 404`）或 401 未认证误判为会话不存在，避免误杀健康连接。
pub(super) fn is_session_not_found(failure: &anyhow::Error) -> bool {
    if let Some(e) = failure.downcast_ref::<AcpRpcFailure>() {
        return e.api.error_kind() == elves_protocol_types::ElvesErrorKind::SessionNotFound
            || elves_protocol_types::classify_antigravity_acp_error(
                e.api.status_code(),
                Some(e.code),
                &e.native_message,
            ) == elves_protocol_types::ElvesErrorKind::SessionNotFound;
    }
    failure.downcast_ref::<ApiError>().is_some_and(|e| {
        e.error_kind() == elves_protocol_types::ElvesErrorKind::SessionNotFound
            || elves_protocol_types::classify_antigravity_acp_error(
                e.status_code(),
                None,
                &e.message,
            ) == elves_protocol_types::ElvesErrorKind::SessionNotFound
    })
}

fn map_acp_api_error(code: i64, upstream_status_code: Option<u16>, message: &str) -> ApiError {
    let lower = message.to_ascii_lowercase();
    // 下游 agy 未登录或上游 HTTP 401 统一映射为 424（backendAuthRequired），严禁输出 401，
    // 防止远程/手机端/桌面端将其误判为 Elves 设备授权失效而退出登录；
    // 且 `upstream_status_code == Some(401)` 必须优先于 `code == -32002`，避免未登录被误映射为 404 会话不存在。
    if code == -32000
        || upstream_status_code == Some(401)
        || lower.contains("authentication required")
        || lower.contains("no browser is available here")
        || lower.contains("please sign in")
    {
        return ApiError::backend_auth_required(message);
    }
    if lower.contains("subscription_required") {
        return ApiError::new(403, message);
    }
    // agy 1.5.20/1.5.23 对未知 sessionId 及跨应用会话统一返回标准 JSON-RPC -32002（Resource Not Found），
    // 明确映射为 404 并标注 SessionNotFound，避免回落为模糊的本地 503 兜底或触发无效的 session/load 重试。
    if elves_protocol_types::classify_antigravity_acp_error(404, Some(code), message)
        == elves_protocol_types::ElvesErrorKind::SessionNotFound
    {
        return ApiError::new(404, message)
            .with_error_kind(elves_protocol_types::ElvesErrorKind::SessionNotFound);
    }
    if code == -32601 {
        return ApiError::new(501, message)
            .with_error_kind(elves_protocol_types::ElvesErrorKind::MethodNotSupported);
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
mod tests;

#[cfg(test)]
mod error_mapping_regression_tests {
    use super::*;

    #[test]
    fn upstream_401_takes_precedence_over_32002_and_does_not_trigger_session_not_found() {
        let err = map_acp_rpc_error(
            -32002,
            "Resource not found",
            Some(&json!({"statusCode": 401})),
        );
        let api = err
            .downcast_ref::<ApiError>()
            .or_else(|| err.downcast_ref::<AcpRpcFailure>().map(|f| &f.api))
            .expect("应产出 ApiError");
        assert_eq!(api.status_code(), 424);
        assert!(api.is_backend_auth_required());
        assert!(needs_login(&err));
        assert!(
            !is_session_not_found(&err),
            "upstream 401 即使伴随 -32002 也不得误判为 session_not_found"
        );
    }

    #[test]
    fn is_session_not_found_rejects_broad_conversation_resource_404_messages() {
        for benign_404 in [
            "file in conversation dir not found",
            "conversation attachment image.png not found",
            "model for conversation not found",
            "conversation \"has space\" not found",
        ] {
            let err = anyhow::Error::new(ApiError::new(404, benign_404));
            assert!(
                !is_session_not_found(&err),
                "普通资源 404 不得误判为会话不存在：{benign_404}"
            );
        }
        for real_session_404 in [
            "conversation not found",
            "conversation \"abc-123\" not found",
            "conversation 'abc_123' not found",
            "session not found",
            "trajectory not found",
        ] {
            let err = anyhow::Error::new(ApiError::new(404, real_session_404));
            assert!(
                is_session_not_found(&err),
                "真实会话缺失 404 应被识别：{real_session_404}"
            );
        }
    }

    #[tokio::test]
    async fn cleanup_and_force_kill_child_respects_tree_and_wsl_cleanup_options() {
        let cases = [
            (
                "quick_exit_with_wsl_cleanup_no_tree",
                false,
                true,
                false,
                1usize,
            ),
            (
                "quick_exit_no_wsl_cleanup_with_tree",
                false,
                false,
                true,
                0usize,
            ),
            (
                "hanging_with_tree_and_wsl_cleanup",
                true,
                true,
                true,
                1usize,
            ),
            ("hanging_no_tree_no_wsl_cleanup", true, false, false, 0usize),
        ];

        for (name, hanging, with_cleanup, with_tree, expected_cleanups) in cases {
            let mut cmd = crate::process::hidden_tokio_command("node");
            if hanging {
                cmd.args(["-e", "setInterval(()=>{}, 1000)"]);
            } else {
                cmd.args(["-e", "process.exit(0)"]);
            }
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            let mut child = cmd.spawn().expect("spawn test node child");
            let tree = ProcessTree::attach(&child);
            let cleanup_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let cleanup_fut = with_cleanup.then(|| {
                let counter = cleanup_calls.clone();
                async move {
                    counter.fetch_add(1, Ordering::SeqCst);
                }
            });
            let started = std::time::Instant::now();
            cleanup_and_force_kill_child(&mut child, with_tree.then_some(&tree), cleanup_fut).await;
            let elapsed = started.elapsed();

            assert_eq!(
                cleanup_calls.load(Ordering::SeqCst),
                expected_cleanups,
                "case={name}"
            );
            assert!(
                child.try_wait().expect("try_wait").is_some(),
                "case={name}: 子进程退出或强杀后应已终止"
            );
            if !hanging {
                assert!(
                    elapsed < Duration::from_millis(1200),
                    "case={name}: 已退出子进程不应拖满 1500ms 等待，实际 {elapsed:?}"
                );
            }
        }
    }

    #[tokio::test]
    async fn force_kill_and_wait_child_and_orphan_slot_respect_wait_and_exit_code_options() {
        struct Case {
            name: &'static str,
            hanging: bool,
            graceful_wait: Option<Duration>,
            kill_wait: Duration,
            terminate_tree_on_timeout: bool,
            capture_kill_exit_code: bool,
            expect_on_kill_called: bool,
            expect_some_code: bool,
        }

        let cases = [
            Case {
                name: "quick_exit_with_graceful_wait_skips_force_kill",
                hanging: false,
                graceful_wait: Some(Duration::from_secs(2)),
                kill_wait: Duration::from_secs(2),
                terminate_tree_on_timeout: true,
                capture_kill_exit_code: true,
                expect_on_kill_called: false,
                expect_some_code: true,
            },
            Case {
                name: "hanging_with_graceful_wait_timeout_triggers_kill_and_captures_code",
                hanging: true,
                graceful_wait: Some(Duration::from_millis(60)),
                kill_wait: Duration::from_secs(2),
                terminate_tree_on_timeout: true,
                capture_kill_exit_code: true,
                expect_on_kill_called: true,
                expect_some_code: cfg!(windows),
            },
            Case {
                name: "hanging_without_graceful_wait_immediate_kill_no_tree_capture",
                hanging: true,
                graceful_wait: None,
                kill_wait: Duration::from_secs(3),
                terminate_tree_on_timeout: false,
                capture_kill_exit_code: false,
                expect_on_kill_called: true,
                expect_some_code: false,
            },
        ];

        for case in cases {
            let mut cmd = crate::process::hidden_tokio_command("node");
            if case.hanging {
                cmd.args(["-e", "setInterval(()=>{}, 1000)"]);
            } else {
                cmd.args(["-e", "process.exit(0)"]);
            }
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            let mut child = cmd.spawn().expect("spawn test node child");
            let on_kill_called = Arc::new(AtomicBool::new(false));
            let flag = Arc::clone(&on_kill_called);
            let code = force_kill_and_wait_child(
                &mut child,
                case.graceful_wait,
                case.kill_wait,
                case.capture_kill_exit_code,
                || {
                    flag.store(true, Ordering::SeqCst);
                },
            )
            .await;

            assert_eq!(
                on_kill_called.load(Ordering::SeqCst),
                case.expect_on_kill_called,
                "case={}",
                case.name
            );
            assert_eq!(
                code.is_some(),
                case.expect_some_code,
                "case={}: code={code:?}",
                case.name
            );
            assert!(
                child.try_wait().expect("try_wait").is_some(),
                "case={}: 子进程应已终止",
                case.name
            );

            // 同步验证 AcpReadLoopContext::cleanup_orphan_child_slot 的 terminate_tree_on_timeout 与槽位清空
            let mut slot_cmd = crate::process::hidden_tokio_command("node");
            if case.hanging {
                slot_cmd.args(["-e", "setInterval(()=>{}, 1000)"]);
            } else {
                slot_cmd.args(["-e", "process.exit(0)"]);
            }
            slot_cmd
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            let slot_child = slot_cmd.spawn().expect("spawn slot node child");
            let tree = Arc::new(ProcessTree::attach(&slot_child));
            let child_slot = Arc::new(Mutex::new(Some(slot_child)));
            let (exited_tx, _exited_rx) = watch::channel(false);
            let ctx = AcpReadLoopContext {
                activity_ms: Arc::new(AtomicU64::new(0)),
                pending: Arc::new(std::sync::Mutex::new(HashMap::new())),
                live: Arc::new(AtomicBool::new(true)),
                closing_managed: Arc::new(AtomicBool::new(false)),
                stderr_raw: Arc::new(Mutex::new(Vec::new())),
                wsl_identity: None,
                router: Arc::new(std::sync::Mutex::new(SessionRouter::default())),
                exited_tx: Arc::new(exited_tx),
                tree: Arc::downgrade(&tree),
                child: Arc::downgrade(&child_slot),
                lease: None,
            };
            let slot_code = ctx
                .cleanup_orphan_child_slot(
                    case.graceful_wait,
                    case.kill_wait,
                    case.terminate_tree_on_timeout,
                    case.capture_kill_exit_code,
                )
                .await;
            assert_eq!(
                slot_code.is_some(),
                case.expect_some_code,
                "slot case={}: slot_code={slot_code:?}",
                case.name
            );
            assert!(
                child_slot.lock().await.is_none(),
                "slot case={}: 清理后必须清空槽位",
                case.name
            );
        }
    }
}
