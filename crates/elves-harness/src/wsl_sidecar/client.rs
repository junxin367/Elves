//! `WslSidecar` Rust 侧多路复用连接管理器、双时钟 `60s` Scale-to-Zero 与订阅句柄实现（OPT-046 阶段 2 / 组 a）。
//!
//! 用户拍板与架构核心契约：
//! 1. 单 `(distro_lower, user)` 最多 `1` 个 `Ready` Sidecar，单飞 `Starting`，底层统一经 `wsl_gateway`
//!    （去垫片、`WakePolicy`、`SupervisedWslChild` 4 阶段优雅关闭）；
//! 2. 双时钟 `60s` Scale-to-Zero：`PassivePiggyback` 在 `Cold` 态返 `ColdPassiveSkipped` 绝不冷启，
//!    在 `Ready` 态搭便车绝不刷新 `last_foreground_active_at` 或 `wsl_gateway` 前台时钟；
//!    当 `active_watches == 0 && in_flight_rpcs == 0 && active_cross_step_txns == 0` 且空闲满 `idle_ttl` 时，
//!    切 `Draining`（新前台请求排队等新实例，已在途跨步事务与 `InFlightRpc` 放行闭环），发 `Shutdown` 帧退出至 `0` 进程；
//! 3. 意外崩溃在 `60s` 内最多指数退避重连 `3` 次并按 `(last_committed_offset, last_inode)` 自动重挂 `WatchSession`；
//! 4. `SidecarWatchHandle::Drop` 无阻塞触发 `UnwatchSession` 清理，无 Tokio Runtime 时安全兜底绝不 panic。

use std::collections::{HashMap, HashSet, VecDeque};
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{Notify, mpsc, oneshot};

use crate::wsl_gateway::{WakePolicy, check_wsl_wake};

#[cfg(test)]
use super::protocol::SidecarStats;
use super::protocol::{
    AtomicWriteTextFileRequest, AtomicWriteTextFileResult, ExecIsolatedRequest, ExecIsolatedResult,
    LeaseKind, ReadTextFileRequest, ReadTextFileResult, SIDECAR_MAX_FRAME_BYTES,
    SIDECAR_PROTOCOL_VERSION, SidecarError, SidecarInboundFrame, SidecarKey, SidecarOp,
    SidecarPushFrame, SidecarRequestFrame, SidecarResponseFrame, SidecarState, WatchSessionSpec,
    is_cross_step_txn_end, is_cross_step_txn_start, session_control_lease_kind,
};
use super::sidecar::{SidecarSpawner, SidecarTransportHandle, WslSidecarSpawner};

const READY_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_RPC_TIMEOUT: Duration = Duration::from_millis(1500);
const DRAIN_GRACE_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_CONTROL_TIMEOUT: Duration = Duration::from_secs(15);
const WATCH_EVENT_CHANNEL_CAPACITY: usize = 256;
const WRITER_QUEUE_CAPACITY: usize = 256;
const CRASH_RECONNECT_WINDOW: Duration = Duration::from_secs(60);
const MAX_CRASH_RECONNECTS_IN_WINDOW: usize = 3;

fn lock_sync<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn saturating_sub_atomic(counter: &AtomicUsize, delta: usize) -> usize {
    let mut current = counter.load(Ordering::Acquire);
    loop {
        let next = current.saturating_sub(delta);
        match counter.compare_exchange_weak(current, next, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => return next,
            Err(observed) => current = observed,
        }
    }
}

fn serialize_request_line(frame: &SidecarRequestFrame) -> Result<Vec<u8>, SidecarError> {
    let mut bytes = serde_json::to_vec(frame).map_err(|ser| io::Error::other(ser.to_string()))?;
    if bytes.len() + 1 > SIDECAR_MAX_FRAME_BYTES {
        return Err(SidecarError::PayloadTooLarge {
            code: "ETOOLARGE".to_owned(),
            message: "Sidecar 请求帧超过 32 MiB 上限".to_owned(),
        });
    }
    bytes.push(b'\n');
    Ok(bytes)
}

async fn read_bounded_line<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    max_bytes: usize,
) -> io::Result<Option<Vec<u8>>> {
    let mut out = Vec::new();
    loop {
        let buf = reader.fill_buf().await?;
        if buf.is_empty() {
            if out.is_empty() {
                return Ok(None);
            }
            return Ok(Some(out));
        }
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if out.len().saturating_add(take) > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Sidecar 入站帧超过 32 MiB 安全上限",
                ));
            }
            out.extend_from_slice(&buf[..pos]);
            reader.consume(take);
            if out.last() == Some(&b'\r') {
                out.pop();
            }
            return Ok(Some(out));
        }
        let len = buf.len();
        if out.len().saturating_add(len) > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Sidecar 入站帧超过 32 MiB 安全上限",
            ));
        }
        out.extend_from_slice(buf);
        reader.consume(len);
    }
}

struct SubscriptionRecord {
    local_sub_id: String,
    /// `(conn.generation, remote_sub_id)` 原子绑定，防止崩溃换代后把旧连接 `sub-1` 误发往新 Sidecar 其他会话。
    remote_binding: Mutex<(u64, String)>,
    spec: WatchSessionSpec,
    committed_offset: AtomicU64,
    committed_inode: AtomicU64,
    last_init_action: Mutex<Option<Value>>,
    events_tx: Mutex<Option<mpsc::Sender<SidecarPushFrame>>>,
    active_txn_count: AtomicUsize,
    unwatched: AtomicBool,
}

impl SubscriptionRecord {
    fn update_init_cache_from_push(&self, frame: &SidecarPushFrame) {
        let mut guard = lock_sync(&self.last_init_action);
        let Some(init_obj) = guard.as_mut().and_then(Value::as_object_mut) else {
            return;
        };
        let src = if frame.event_type == "shared_delta" {
            &frame.payload["tail_meta"]
        } else {
            &frame.payload
        };
        for field in ["clients", "pending", "native_control"] {
            if !src[field].is_null() {
                init_obj.insert(field.to_owned(), src[field].clone());
            }
        }
    }

    fn try_send_push(&self, push: SidecarPushFrame) {
        let sender = lock_sync(&self.events_tx).clone();
        let Some(tx) = sender else {
            return;
        };
        if let Err(tokio::sync::mpsc::error::TrySendError::Full(dropped)) = tx.try_send(push) {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "wsl_sidecar.events_tx_full",
                serde_json::json!({
                    "sessionId": self.spec.session_id,
                    "eventType": dropped.event_type,
                    "offset": dropped.offset,
                }),
            );
        }
    }

    fn close_events_channel(&self) {
        lock_sync(&self.events_tx).take();
    }
}

struct SubRoutingState {
    remote_to_local: HashMap<String, String>,
    early_events: HashMap<String, VecDeque<SidecarPushFrame>>,
}

struct SidecarConn {
    generation: u64,
    pid: u32,
    zygote_pid: u32,
    writer_tx: mpsc::Sender<Vec<u8>>,
    next_req_id: AtomicU64,
    pending_rpcs: Mutex<HashMap<u64, oneshot::Sender<Result<SidecarResponseFrame, SidecarError>>>>,
    sub_routing: Mutex<SubRoutingState>,
    known_shas: Mutex<HashSet<String>>,
    in_flight_rpcs: AtomicUsize,
    alive: AtomicBool,
    draining: AtomicBool,
    shutdown_sent: AtomicBool,
    shutdown_requested: Arc<AtomicBool>,
    drain_notify: Notify,
    reaper_notify: Arc<Notify>,
    handle: tokio::sync::Mutex<Option<Box<dyn SidecarTransportHandle>>>,
    writer_task: tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
    reader_task: tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl SidecarConn {
    fn register_subscription(&self, remote_sub_id: String, record: &SubscriptionRecord) {
        let early = {
            let mut routing = lock_sync(&self.sub_routing);
            routing
                .remote_to_local
                .insert(remote_sub_id.clone(), record.local_sub_id.clone());
            routing.early_events.remove(&remote_sub_id)
        };
        if let Some(queue) = early {
            for mut push in queue {
                push.sub_id = record.local_sub_id.clone();
                record.update_init_cache_from_push(&push);
                record.try_send_push(push);
            }
        }
    }

    fn unregister_subscription(&self, remote_sub_id: &str) {
        let mut routing = lock_sync(&self.sub_routing);
        routing.remote_to_local.remove(remote_sub_id);
        routing.early_events.remove(remote_sub_id);
    }

    fn next_id(&self) -> u64 {
        self.next_req_id
            .fetch_add(1, Ordering::AcqRel)
            .wrapping_add(1)
            .max(1)
    }

    fn fail_all_pending(&self, reason: &str) {
        let waiters: Vec<_> = lock_sync(&self.pending_rpcs)
            .drain()
            .map(|(_, tx)| tx)
            .collect();
        // OPT-046（MUST-2）：已在 pending_rpcs 等待回执的请求视为已入线派发，断连时返回
        // AfterDispatchDisconnected（结果未知），严禁上层 wsl_worker 盲目回退 oneshot 双执行非幂等写脚本。
        for tx in waiters {
            let _ = tx.send(Err(SidecarError::AfterDispatchDisconnected {
                reason: reason.to_owned(),
            }));
        }
    }

    async fn send_rpc(
        self: &Arc<Self>,
        lease: LeaseKind,
        op: SidecarOp,
        timeout: Duration,
    ) -> Result<SidecarResponseFrame, SidecarError> {
        let _in_flight = InFlightRpcGuard::new(Arc::clone(self));
        if !self.alive.load(Ordering::Acquire) {
            return Err(if self.shutdown_requested.load(Ordering::Acquire) {
                SidecarError::ShuttingDown {
                    reason: "WSL Sidecar 正在关闭".to_owned(),
                }
            } else {
                SidecarError::PreDispatchDisconnected {
                    reason: "WSL Sidecar 连接已关闭".to_owned(),
                }
            });
        }
        let req_id = self.next_id();
        let frame = SidecarRequestFrame {
            id: req_id,
            lease,
            op,
        };
        let encoded = serialize_request_line(&frame)?;
        let (tx, rx) = oneshot::channel();
        lock_sync(&self.pending_rpcs).insert(req_id, tx);

        if self.writer_tx.send(encoded).await.is_err() {
            lock_sync(&self.pending_rpcs).remove(&req_id);
            return Err(if self.shutdown_requested.load(Ordering::Acquire) {
                SidecarError::ShuttingDown {
                    reason: "WSL Sidecar 写通道已随关停关闭".to_owned(),
                }
            } else {
                SidecarError::PreDispatchDisconnected {
                    reason: "WSL Sidecar 写通道已关闭（请求未入线）".to_owned(),
                }
            });
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(SidecarError::AfterDispatchDisconnected {
                reason: "WSL Sidecar 在等待响应期间关闭".to_owned(),
            }),
            Err(_) => {
                lock_sync(&self.pending_rpcs).remove(&req_id);
                Err(SidecarError::Timeout(timeout))
            }
        }
    }

    fn try_send_unwatch_nonblocking(&self, remote_sub_id: &str, session_id: &str) {
        if remote_sub_id.is_empty() || !self.alive.load(Ordering::Acquire) {
            return;
        }
        self.unregister_subscription(remote_sub_id);
        let frame = SidecarRequestFrame {
            id: self.next_id(),
            lease: LeaseKind::InFlightRpc,
            op: SidecarOp::UnwatchSession {
                sub_id: remote_sub_id.to_owned(),
                session_id: Some(session_id.to_owned()),
            },
        };
        if let Ok(encoded) = serialize_request_line(&frame) {
            let _ = self.writer_tx.try_send(encoded);
        }
    }
}

struct InFlightRpcGuard {
    conn: Arc<SidecarConn>,
}

impl InFlightRpcGuard {
    fn new(conn: Arc<SidecarConn>) -> Self {
        conn.in_flight_rpcs.fetch_add(1, Ordering::AcqRel);
        Self { conn }
    }
}

impl Drop for InFlightRpcGuard {
    fn drop(&mut self) {
        let prev = self.conn.in_flight_rpcs.fetch_sub(1, Ordering::AcqRel);
        if prev == 1 {
            self.conn.drain_notify.notify_waiters();
            self.conn.reaper_notify.notify_one();
        }
    }
}

/// 带原子预占 `InFlightRpcGuard` 租约的连接句柄（OPT-046 Neon `N-04` 根治）：
/// 在 `slot.lifecycle` 锁内命中 `Ready`/`Draining` 或刚安装 `Ready` 时即递增 `conn.in_flight_rpcs`，
/// 彻底封堵 `acquire_connection` 放锁后至 `send_rpc`/`watch_session` 入表前被 `run_slot_idle_reaper`
/// 切入 `Draining -> Shutdown` 的 TOCTOU 竞态。
struct AcquiredConn {
    conn: Arc<SidecarConn>,
    _lease_guard: InFlightRpcGuard,
}

impl std::ops::Deref for AcquiredConn {
    type Target = Arc<SidecarConn>;

    fn deref(&self) -> &Self::Target {
        &self.conn
    }
}

enum SlotLifecycle {
    Cold,
    Starting { generation: u64 },
    Ready { conn: Arc<SidecarConn> },
    Draining { conn: Arc<SidecarConn> },
}

impl SlotLifecycle {
    fn as_state(&self) -> SidecarState {
        match self {
            Self::Cold => SidecarState::Cold,
            Self::Starting { .. } => SidecarState::Starting,
            Self::Ready { .. } => SidecarState::Ready,
            Self::Draining { .. } => SidecarState::Draining,
        }
    }
}

struct SidecarSlot {
    key: SidecarKey,
    manager: Weak<SidecarManagerInner>,
    lifecycle: Mutex<SlotLifecycle>,
    state_notify: Notify,
    subscriptions: Mutex<HashMap<String, Arc<SubscriptionRecord>>>,
    crash_timestamps: Mutex<VecDeque<Instant>>,
    active_cross_step_txns: AtomicUsize,
    last_foreground_active_at: Mutex<Instant>,
    reaper_running: AtomicBool,
    reaper_notify: Arc<Notify>,
    reconnecting: AtomicBool,
    next_local_sub_id: AtomicU64,
}

impl SidecarSlot {
    fn new(key: SidecarKey, manager: Weak<SidecarManagerInner>) -> Arc<Self> {
        Arc::new(Self {
            key,
            manager,
            lifecycle: Mutex::new(SlotLifecycle::Cold),
            state_notify: Notify::new(),
            subscriptions: Mutex::new(HashMap::new()),
            crash_timestamps: Mutex::new(VecDeque::new()),
            active_cross_step_txns: AtomicUsize::new(0),
            last_foreground_active_at: Mutex::new(Instant::now()),
            reaper_running: AtomicBool::new(false),
            reaper_notify: Arc::new(Notify::new()),
            reconnecting: AtomicBool::new(false),
            next_local_sub_id: AtomicU64::new(1),
        })
    }

    fn touch_slot_activity(&self, record_gateway_foreground: bool) {
        *lock_sync(&self.last_foreground_active_at) = Instant::now();
        if record_gateway_foreground {
            crate::wsl_gateway::record_foreground_activity(&self.key.distro_lower);
        }
    }

    fn active_conn(&self) -> Option<Arc<SidecarConn>> {
        match &*lock_sync(&self.lifecycle) {
            SlotLifecycle::Ready { conn } | SlotLifecycle::Draining { conn } => {
                Some(Arc::clone(conn))
            }
            SlotLifecycle::Cold | SlotLifecycle::Starting { .. } => None,
        }
    }

    #[cfg(test)]
    fn ready_conn(&self) -> Option<Arc<SidecarConn>> {
        match &*lock_sync(&self.lifecycle) {
            SlotLifecycle::Ready { conn } if conn.alive.load(Ordering::Acquire) => {
                Some(Arc::clone(conn))
            }
            _ => None,
        }
    }

    fn notify_txn_or_watch_released(&self) {
        if let Some(conn) = self.active_conn() {
            conn.drain_notify.notify_waiters();
        }
        self.reaper_notify.notify_one();
    }
}

struct StartingResetGuard {
    slot: Arc<SidecarSlot>,
    generation: u64,
    armed: bool,
}

impl StartingResetGuard {
    fn new(slot: Arc<SidecarSlot>, generation: u64) -> Self {
        Self {
            slot,
            generation,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for StartingResetGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut guard = lock_sync(&self.slot.lifecycle);
        if matches!(&*guard, SlotLifecycle::Starting { generation } if *generation == self.generation)
        {
            *guard = SlotLifecycle::Cold;
            drop(guard);
            self.slot.state_notify.notify_waiters();
        }
    }
}

struct ReconnectingResetGuard {
    slot: Arc<SidecarSlot>,
    armed: bool,
}

impl ReconnectingResetGuard {
    fn new(slot: Arc<SidecarSlot>) -> Self {
        Self { slot, armed: true }
    }

    fn release_now(&mut self) {
        if self.armed {
            self.armed = false;
            self.slot.reconnecting.store(false, Ordering::Release);
            // OPT-046（Helium N-04 / Neon N-05）：任何重连早退或结束路径都必须立刻唤醒等待重挂的 control()，避免空等满 2s。
            self.slot.state_notify.notify_waiters();
        }
    }

    fn rearm(&mut self) {
        self.armed = true;
    }
}

impl Drop for ReconnectingResetGuard {
    fn drop(&mut self) {
        self.release_now();
    }
}

pub(crate) struct WatchHandleInner {
    local_sub_id: String,
    slot: Arc<SidecarSlot>,
    record: Arc<SubscriptionRecord>,
    events_rx: Option<mpsc::Receiver<SidecarPushFrame>>,
}

impl WatchHandleInner {
    #[cfg(test)]
    pub(crate) async fn recv_event(&mut self) -> Option<SidecarPushFrame> {
        match self.events_rx.as_mut() {
            Some(rx) => rx.recv().await,
            None => None,
        }
    }

    pub(crate) fn take_events_rx(&mut self) -> Option<mpsc::Receiver<SidecarPushFrame>> {
        self.events_rx.take()
    }

    pub(crate) async fn control(
        &self,
        action: Value,
        timeout: Duration,
    ) -> Result<Value, SidecarError> {
        let Some(manager) = self.slot.manager.upgrade() else {
            return Err(SidecarError::Io(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "WslSidecarManager 已释放",
            )));
        };
        let lease = session_control_lease_kind(&action);
        let starts_txn = is_cross_step_txn_start(&action);
        let ends_txn = is_cross_step_txn_end(&action);
        let is_init = action["subtype"].as_str() == Some("initialize");
        if is_init {
            *lock_sync(&self.record.last_init_action) = Some(action.clone());
        }

        let conn = manager
            .acquire_connection(&self.slot, lease, WakePolicy::RequireRunning)
            .await?;
        // OPT-046（D-03）：崩溃重连换代期间等待当前订阅完成向新连接的重绑定；
        // 严禁携带旧连接代次的 sub_id 发往新 Sidecar 造成跨会话污染。
        let deadline = Instant::now() + Duration::from_secs(2);
        let remote_sub_id = loop {
            let notified = self.slot.state_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let (bound_gen, sub_id) = lock_sync(&self.record.remote_binding).clone();
            if bound_gen == conn.generation && !sub_id.is_empty() {
                break sub_id;
            }
            if self.record.unwatched.load(Ordering::Acquire)
                || !conn.alive.load(Ordering::Acquire)
                || !self.slot.reconnecting.load(Ordering::Acquire)
            {
                return Err(SidecarError::Io(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "WSL Sidecar 订阅连接已换代且尚未重挂",
                )));
            }
            let remain = deadline.saturating_duration_since(Instant::now());
            if remain.is_zero() {
                return Err(SidecarError::Io(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "等待 WSL Sidecar 订阅重挂超时",
                )));
            }
            let _ = tokio::time::timeout(remain, notified).await;
        };
        let resp = conn
            .send_rpc(
                lease,
                SidecarOp::SessionControl {
                    sub_id: remote_sub_id,
                    session_id: self.record.spec.session_id.clone(),
                    action,
                },
                timeout,
            )
            .await;

        match resp {
            Ok(frame) if frame.ok => {
                if starts_txn {
                    // OPT-046（Helium F-05）：在 slot.subscriptions 锁内校验 conn.alive 与 bound_gen 后再递增跨步事务计数，
                    // 与 run_reader_loop 崩溃清零互斥，杜绝旧连接死亡后将幽灵事务加进新连接阻滞 Scale-to-Zero。
                    let subs = lock_sync(&self.slot.subscriptions);
                    if conn.alive.load(Ordering::Acquire)
                        && !self.record.unwatched.load(Ordering::Acquire)
                        && subs.contains_key(&self.local_sub_id)
                        && lock_sync(&self.record.remote_binding).0 == conn.generation
                    {
                        self.record.active_txn_count.fetch_add(1, Ordering::AcqRel);
                        self.slot
                            .active_cross_step_txns
                            .fetch_add(1, Ordering::AcqRel);
                    }
                } else if ends_txn {
                    self.release_cross_step_txn(conn.generation, true);
                }
                Ok(frame.result)
            }
            Ok(frame) => {
                if ends_txn {
                    self.release_cross_step_txn(conn.generation, false);
                }
                Err(SidecarError::from_wire_error(
                    frame.error.unwrap_or_default(),
                    0,
                ))
            }
            Err(rpc_err) => {
                if ends_txn {
                    self.release_cross_step_txn(conn.generation, false);
                }
                Err(rpc_err)
            }
        }
    }

    fn release_cross_step_txn(&self, conn_gen: u64, always_notify: bool) {
        // OPT-046（Helium NEW-S4）：在 slot.subscriptions -> remote_binding 统一锁序内校验代次，
        // 避免旧连接滞后返回 BrokenPipe 时误扣新连接已开启的跨步事务计数。
        let decremented = {
            let _subs = lock_sync(&self.slot.subscriptions);
            let same_gen = lock_sync(&self.record.remote_binding).0 == conn_gen;
            if same_gen && self.record.active_txn_count.load(Ordering::Acquire) > 0 {
                saturating_sub_atomic(&self.record.active_txn_count, 1);
                saturating_sub_atomic(&self.slot.active_cross_step_txns, 1);
                true
            } else {
                false
            }
        };
        if always_notify || decremented {
            self.slot.notify_txn_or_watch_released();
        }
    }

    pub(crate) fn update_committed_progress(&self, offset: u64, inode: u64) {
        self.record
            .committed_offset
            .store(offset, Ordering::Release);
        self.record.committed_inode.store(inode, Ordering::Release);
    }

    fn detach_subscription_local(
        &self,
        expected_conn: Option<&Arc<SidecarConn>>,
        touch_slot: bool,
    ) -> (Option<Arc<SidecarConn>>, u64, String) {
        lock_sync(&self.slot.subscriptions).remove(&self.local_sub_id);
        let residual = self.record.active_txn_count.swap(0, Ordering::AcqRel);
        if residual > 0 {
            saturating_sub_atomic(&self.slot.active_cross_step_txns, residual);
        }
        let (bound_gen, remote_sub_id) = lock_sync(&self.record.remote_binding).clone();
        let conn = expected_conn.cloned().or_else(|| self.slot.active_conn());
        if let Some(ref active) = conn
            && active.generation == bound_gen
            && !remote_sub_id.is_empty()
        {
            active.unregister_subscription(&remote_sub_id);
        }
        self.record.close_events_channel();
        if touch_slot {
            self.slot.touch_slot_activity(false);
        }
        self.slot.notify_txn_or_watch_released();
        (conn, bound_gen, remote_sub_id)
    }

    pub(crate) async fn unwatch(self) {
        if self.record.unwatched.load(Ordering::Acquire) {
            return;
        }
        // OPT-046（D-08 / R-06 / Helium N-03）：
        // 1) 先保留本地订阅路由并发出 UnwatchSession RPC 等待 Sidecar 刷出尾行（如 retired_usage）进 events_tx；
        // 2) 严禁在 `.await` 前把 `unwatched` 置 `true`——若期间 future 被取消丢弃，`Drop::drop` 仍见 `unwatched==false`
        //    并执行 `detach_subscription_local` 清理订阅与跨步事务，100% 取消安全、零泄漏阻滞 Scale-to-Zero。
        let (bound_gen, remote_sub_id) = lock_sync(&self.record.remote_binding).clone();
        let conn = self.slot.active_conn();
        if let Some(ref active) = conn
            && active.generation == bound_gen
            && !remote_sub_id.is_empty()
            && active.alive.load(Ordering::Acquire)
        {
            let _ = active
                .send_rpc(
                    LeaseKind::InFlightRpc,
                    SidecarOp::UnwatchSession {
                        sub_id: remote_sub_id,
                        session_id: Some(self.record.spec.session_id.clone()),
                    },
                    Duration::from_secs(3),
                )
                .await;
        }
        if !self.record.unwatched.swap(true, Ordering::AcqRel) {
            let shutting_down = self
                .slot
                .manager
                .upgrade()
                .is_some_and(|mgr| mgr.shutdown_requested.load(Ordering::Acquire));
            self.detach_subscription_local(conn.as_ref(), !shutting_down);
        }
    }
}

impl Drop for WatchHandleInner {
    fn drop(&mut self) {
        if self.record.unwatched.swap(true, Ordering::AcqRel) {
            return;
        }
        let (conn, bound_gen, remote_sub_id) = self.detach_subscription_local(None, false);
        let Some(conn) = conn else {
            return;
        };
        if conn.generation != bound_gen
            || remote_sub_id.is_empty()
            || !conn.alive.load(Ordering::Acquire)
        {
            return;
        }
        let session_id = self.record.spec.session_id.clone();
        // OPT-046（2-a5）：有活跃 Tokio Runtime 时异步派发 UnwatchSession RPC；
        // 无 Runtime（同步线程或关闭期）时走非阻塞 try_send 兜底，确保绝不阻塞、绝不 panic。
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = conn
                    .send_rpc(
                        LeaseKind::InFlightRpc,
                        SidecarOp::UnwatchSession {
                            sub_id: remote_sub_id,
                            session_id: Some(session_id),
                        },
                        Duration::from_secs(2),
                    )
                    .await;
            });
        } else {
            conn.try_send_unwatch_nonblocking(&remote_sub_id, &session_id);
        }
    }
}

pub(crate) struct SidecarManagerInner {
    idle_ttl: Duration,
    spawner: Arc<dyn SidecarSpawner>,
    slots: tokio::sync::Mutex<HashMap<SidecarKey, Arc<SidecarSlot>>>,
    shutdown_requested: Arc<AtomicBool>,
    next_generation: AtomicU64,
}

impl SidecarManagerInner {
    pub(crate) fn new(idle_ttl: Duration) -> Arc<Self> {
        Self::with_spawner(idle_ttl, Arc::new(WslSidecarSpawner))
    }

    fn with_spawner(idle_ttl: Duration, spawner: Arc<dyn SidecarSpawner>) -> Arc<Self> {
        Arc::new(Self {
            idle_ttl,
            spawner,
            slots: tokio::sync::Mutex::new(HashMap::new()),
            shutdown_requested: Arc::new(AtomicBool::new(false)),
            next_generation: AtomicU64::new(1),
        })
    }

    pub(crate) fn is_shutting_down(&self) -> bool {
        self.shutdown_requested.load(Ordering::Acquire)
    }

    #[cfg(test)]
    pub(crate) fn new_with_spawner_for_test(
        idle_ttl: Duration,
        spawner: Arc<dyn SidecarSpawner>,
    ) -> Arc<Self> {
        Self::with_spawner(idle_ttl, spawner)
    }

    async fn get_or_create_slot(self: &Arc<Self>, key: &SidecarKey) -> Arc<SidecarSlot> {
        let mut slots = self.slots.lock().await;
        if let Some(existing) = slots.get(key) {
            return Arc::clone(existing);
        }
        let slot = SidecarSlot::new(key.clone(), Arc::downgrade(self));
        slots.insert(key.clone(), Arc::clone(&slot));
        slot
    }

    async fn get_existing_slot(&self, key: &SidecarKey) -> Option<Arc<SidecarSlot>> {
        self.slots.lock().await.get(key).cloned()
    }

    async fn acquire_connection(
        self: &Arc<Self>,
        slot: &Arc<SidecarSlot>,
        lease: LeaseKind,
        policy: WakePolicy,
    ) -> Result<AcquiredConn, SidecarError> {
        // OPT-046（MUST-2）：全局关停期非 InFlightRpc 直接返回 ShuttingDown，避免多余 wsl --list --running 或误报 WslStopped。
        if self.shutdown_requested.load(Ordering::Acquire)
            && !matches!(lease, LeaseKind::InFlightRpc)
        {
            return Err(SidecarError::ShuttingDown {
                reason: "WslSidecarManager 正在关闭".to_owned(),
            });
        }
        if matches!(policy, WakePolicy::RequireRunning) {
            check_wsl_wake(&slot.key.distro_lower, WakePolicy::RequireRunning).await?;
        }
        loop {
            let shutting_down = self.shutdown_requested.load(Ordering::Acquire);
            if shutting_down && !matches!(lease, LeaseKind::InFlightRpc) {
                return Err(SidecarError::ShuttingDown {
                    reason: "WslSidecarManager 正在关闭".to_owned(),
                });
            }

            let notified = slot.state_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            enum Action {
                Use(AcquiredConn),
                Wait,
                Start(u64),
                SkipColdPassive,
                RejectColdInFlight,
                RejectShuttingDown,
            }

            let action = {
                let mut guard = lock_sync(&slot.lifecycle);
                let shutting_down_locked = self.shutdown_requested.load(Ordering::Acquire);
                match &*guard {
                    SlotLifecycle::Ready { conn } if conn.alive.load(Ordering::Acquire) => {
                        if shutting_down_locked && !matches!(lease, LeaseKind::InFlightRpc) {
                            Action::RejectShuttingDown
                        } else {
                            let leased = Arc::clone(conn);
                            let lease_guard = InFlightRpcGuard::new(Arc::clone(&leased));
                            if matches!(lease, LeaseKind::ActiveForeground)
                                && matches!(policy, WakePolicy::AllowWake(_))
                            {
                                *lock_sync(&slot.last_foreground_active_at) = Instant::now();
                            }
                            Action::Use(AcquiredConn {
                                conn: leased,
                                _lease_guard: lease_guard,
                            })
                        }
                    }
                    SlotLifecycle::Cold => {
                        // OPT-046（MUST-2 / MUST-6）：Cold 态与关停期严禁 InFlightRpc 触发冷启新 Sidecar；
                        // 原 Sidecar 进程状态与 flock 已消亡，必须直接返回确定性非回退错误。
                        if shutting_down_locked {
                            Action::RejectShuttingDown
                        } else if matches!(lease, LeaseKind::PassivePiggyback) {
                            Action::SkipColdPassive
                        } else if matches!(lease, LeaseKind::InFlightRpc) {
                            Action::RejectColdInFlight
                        } else {
                            let gen_id = self.next_generation.fetch_add(1, Ordering::AcqRel);
                            *guard = SlotLifecycle::Starting { generation: gen_id };
                            Action::Start(gen_id)
                        }
                    }
                    SlotLifecycle::Draining { conn } => match lease {
                        LeaseKind::InFlightRpc
                            if conn.alive.load(Ordering::Acquire)
                                && !conn.shutdown_sent.load(Ordering::Acquire) =>
                        {
                            let leased = Arc::clone(conn);
                            let lease_guard = InFlightRpcGuard::new(Arc::clone(&leased));
                            Action::Use(AcquiredConn {
                                conn: leased,
                                _lease_guard: lease_guard,
                            })
                        }
                        LeaseKind::InFlightRpc => {
                            if shutting_down_locked {
                                Action::RejectShuttingDown
                            } else {
                                Action::RejectColdInFlight
                            }
                        }
                        LeaseKind::PassivePiggyback => Action::SkipColdPassive,
                        _ => {
                            if shutting_down_locked {
                                Action::RejectShuttingDown
                            } else {
                                Action::Wait
                            }
                        }
                    },
                    // OPT-046（MUST-5 / Neon MUST-FIX-R2-1）：非存活 Ready 正由 run_reader_loop 认领迁入 Draining 并回收，
                    // 与 Starting 同属过渡态：严禁在此覆写 *guard 跳过 teardown/事务清零/重连，前台等待状态迁移完成。
                    SlotLifecycle::Ready { .. } | SlotLifecycle::Starting { .. } => {
                        if shutting_down_locked {
                            Action::RejectShuttingDown
                        } else if matches!(lease, LeaseKind::PassivePiggyback) {
                            Action::SkipColdPassive
                        } else if matches!(lease, LeaseKind::InFlightRpc) {
                            Action::RejectColdInFlight
                        } else {
                            Action::Wait
                        }
                    }
                }
            };

            match action {
                Action::Use(acquired) => {
                    // 用户拍板（OPT-046 阶段 2 / D-01）：PassivePiggyback 与 RequireRunning 只读请求绝不刷新
                    // 60s Sidecar 空闲时钟或 5 分钟 wsl_gateway 保眠时钟；仅显式前台 AllowWake 刷新双时钟。
                    if matches!(lease, LeaseKind::ActiveForeground)
                        && matches!(policy, WakePolicy::AllowWake(_))
                    {
                        crate::wsl_gateway::record_foreground_activity(&slot.key.distro_lower);
                    }
                    return Ok(acquired);
                }
                Action::SkipColdPassive => {
                    return Err(SidecarError::ColdPassiveSkipped {
                        distro: slot.key.distro_lower.clone(),
                    });
                }
                Action::RejectColdInFlight => {
                    return Err(SidecarError::SlotColdForInFlight {
                        distro: slot.key.distro_lower.clone(),
                    });
                }
                Action::RejectShuttingDown => {
                    return Err(SidecarError::ShuttingDown {
                        reason: "WslSidecarManager 正在关闭".to_owned(),
                    });
                }
                Action::Wait => {
                    notified.await;
                }
                Action::Start(generation) => {
                    let acquired = self
                        .spawn_and_install_conn(slot, generation, policy)
                        .await?;
                    return Ok(acquired);
                }
            }
        }
    }

    async fn spawn_and_install_conn(
        self: &Arc<Self>,
        slot: &Arc<SidecarSlot>,
        generation: u64,
        policy: WakePolicy,
    ) -> Result<AcquiredConn, SidecarError> {
        let mut reset_guard = StartingResetGuard::new(Arc::clone(slot), generation);
        let spawned = match self.spawner.spawn(&slot.key, policy).await {
            Ok(io) => io,
            Err(err) => {
                if self.shutdown_requested.load(Ordering::Acquire) {
                    return Err(SidecarError::ShuttingDown {
                        reason: "WslSidecarManager 正在关闭".to_owned(),
                    });
                }
                return Err(err);
            }
        };
        let mut buf_reader = BufReader::new(spawned.reader);

        let ready_line = tokio::time::timeout(
            READY_HANDSHAKE_TIMEOUT,
            read_bounded_line(&mut buf_reader, SIDECAR_MAX_FRAME_BYTES),
        )
        .await;

        let handshake: Result<(u32, u32), SidecarError> = match ready_line {
            Ok(Ok(Some(raw))) => match serde_json::from_slice::<SidecarInboundFrame>(&raw) {
                Ok(SidecarInboundFrame::Ready {
                    version,
                    pid,
                    zygote_pid,
                }) if version == SIDECAR_PROTOCOL_VERSION => Ok((pid, zygote_pid)),
                Ok(SidecarInboundFrame::Ready { version, .. }) => {
                    Err(SidecarError::PreDispatchDisconnected {
                        reason: format!("Sidecar 协议版本不匹配：{version}"),
                    })
                }
                Ok(_) => Err(SidecarError::PreDispatchDisconnected {
                    reason: "Sidecar 首帧不是 Ready 握手帧".to_owned(),
                }),
                Err(parse) => Err(SidecarError::PreDispatchDisconnected {
                    reason: format!("Sidecar Ready 帧解析失败：{parse}"),
                }),
            },
            Ok(Ok(None)) => Err(SidecarError::PreDispatchDisconnected {
                reason: "Sidecar 在 Ready 握手前退出".to_owned(),
            }),
            Ok(Err(io_err)) => Err(SidecarError::PreDispatchDisconnected {
                reason: io_err.to_string(),
            }),
            Err(_) => Err(SidecarError::Timeout(READY_HANDSHAKE_TIMEOUT)),
        };
        let (pid, zygote_pid) = match handshake {
            Ok(ids) => ids,
            Err(err) => {
                drop(spawned.writer);
                drop(buf_reader);
                spawned.handle.graceful_shutdown().await;
                if self.shutdown_requested.load(Ordering::Acquire) {
                    return Err(SidecarError::ShuttingDown {
                        reason: "WslSidecarManager 正在关闭".to_owned(),
                    });
                }
                return Err(err);
            }
        };

        let (writer_tx, writer_rx) = mpsc::channel::<Vec<u8>>(WRITER_QUEUE_CAPACITY);
        let conn = Arc::new(SidecarConn {
            generation,
            pid,
            zygote_pid,
            writer_tx,
            next_req_id: AtomicU64::new(0),
            pending_rpcs: Mutex::new(HashMap::new()),
            sub_routing: Mutex::new(SubRoutingState {
                remote_to_local: HashMap::new(),
                early_events: HashMap::new(),
            }),
            known_shas: Mutex::new(HashSet::new()),
            in_flight_rpcs: AtomicUsize::new(0),
            alive: AtomicBool::new(true),
            draining: AtomicBool::new(false),
            shutdown_sent: AtomicBool::new(false),
            shutdown_requested: Arc::clone(&self.shutdown_requested),
            drain_notify: Notify::new(),
            reaper_notify: Arc::clone(&slot.reaper_notify),
            handle: tokio::sync::Mutex::new(Some(spawned.handle)),
            writer_task: tokio::sync::Mutex::new(None),
            reader_task: tokio::sync::Mutex::new(None),
        });

        let w_task = tokio::spawn(run_writer_loop(spawned.writer, writer_rx));
        *conn.writer_task.lock().await = Some(w_task);

        let r_conn = Arc::clone(&conn);
        let r_slot = Arc::clone(slot);
        let r_mgr = Arc::clone(self);
        let r_task = tokio::spawn(run_reader_loop(buf_reader, r_conn, r_slot, r_mgr));
        *conn.reader_task.lock().await = Some(r_task);

        let installed = {
            let mut guard = lock_sync(&slot.lifecycle);
            let shutting_down = self.shutdown_requested.load(Ordering::Acquire);
            if shutting_down || !conn.alive.load(Ordering::Acquire) {
                // OPT-046（Neon S-01 / S2-02 / Helium NEW-S2 / NEW2-S3 / R2 #4）：全局关停并发或安装前已 EOF 时绝不安装
                // 新的/已死 Ready 连接，保持 Starting 直至 teardown_conn_transport 完成再复位 Cold 并唤醒等待者。
                Err(shutting_down)
            } else {
                *guard = SlotLifecycle::Ready {
                    conn: Arc::clone(&conn),
                };
                let need = !slot.reaper_running.swap(true, Ordering::AcqRel);
                let lg = InFlightRpcGuard::new(Arc::clone(&conn));
                Ok((need, lg))
            }
        };
        let (need_spawn_reaper, lease_guard) = match installed {
            Ok(v) => v,
            Err(shutting_down) => {
                teardown_conn_transport(&conn, true).await;
                {
                    let mut guard = lock_sync(&slot.lifecycle);
                    if matches!(&*guard, SlotLifecycle::Starting { generation: g } if *g == generation)
                    {
                        *guard = SlotLifecycle::Cold;
                    }
                }
                reset_guard.disarm();
                slot.state_notify.notify_waiters();
                return Err(if shutting_down {
                    SidecarError::ShuttingDown {
                        reason: "WslSidecarManager 正在关闭".to_owned(),
                    }
                } else {
                    SidecarError::PreDispatchDisconnected {
                        reason: "WslSidecar 安装前连接已意外断开".to_owned(),
                    }
                });
            }
        };
        reset_guard.disarm();
        let _ = elves_core::diagnostic_log::append_diagnostic_log(
            "wsl_sidecar.started",
            serde_json::json!({
                "distro": slot.key.distro_lower,
                "user": slot.key.user,
                "generation": conn.generation,
                "pid": conn.pid,
                "zygotePid": conn.zygote_pid,
            }),
        );
        // OPT-046（D-01）：仅 AllowWake 刷新 wsl_gateway 5 分钟保眠时钟；RequireRunning 冷启仅初始化本 slot 计时。
        slot.touch_slot_activity(matches!(policy, WakePolicy::AllowWake(_)));
        slot.state_notify.notify_waiters();
        if need_spawn_reaper {
            let mgr = Arc::clone(self);
            let slot_clone = Arc::clone(slot);
            tokio::spawn(run_slot_idle_reaper(mgr, slot_clone));
        } else {
            slot.reaper_notify.notify_one();
        }
        Ok(AcquiredConn {
            conn,
            _lease_guard: lease_guard,
        })
    }

    async fn drain_slot_conn(
        slot: &Arc<SidecarSlot>,
        conn: Arc<SidecarConn>,
        drain_grace: Duration,
    ) {
        conn.draining.store(true, Ordering::Release);
        let deadline = Instant::now() + drain_grace;
        loop {
            let notified = conn.drain_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let in_flight = conn.in_flight_rpcs.load(Ordering::Acquire);
            let active_txns = slot.active_cross_step_txns.load(Ordering::Acquire);
            if !conn.alive.load(Ordering::Acquire) || (in_flight == 0 && active_txns == 0) {
                break;
            }
            let remain = deadline.saturating_duration_since(Instant::now());
            if remain.is_zero() {
                break;
            }
            let _ = tokio::time::timeout(remain, notified).await;
        }

        conn.shutdown_sent.store(true, Ordering::Release);
        if conn.alive.load(Ordering::Acquire) {
            let _ = conn
                .send_rpc(
                    LeaseKind::InFlightRpc,
                    SidecarOp::Shutdown,
                    SHUTDOWN_RPC_TIMEOUT,
                )
                .await;
        }
        teardown_conn_transport(&conn, true).await;
        finish_slot_drain_to_cold(slot, conn.generation);
    }

    fn begin_slot_drain(slot: &SidecarSlot, include_draining: bool) -> Option<Arc<SidecarConn>> {
        let mut guard = lock_sync(&slot.lifecycle);
        let ready_conn = match &*guard {
            SlotLifecycle::Ready { conn } => Some(Arc::clone(conn)),
            SlotLifecycle::Draining { conn } if include_draining => return Some(Arc::clone(conn)),
            _ => None,
        };
        ready_conn.map(|conn| mark_slot_draining_locked(&mut guard, &conn))
    }

    #[cfg(test)]
    pub(crate) async fn trigger_drain_for_test(
        self: &Arc<Self>,
        key: &SidecarKey,
        drain_grace: Duration,
    ) -> Option<tokio::task::JoinHandle<()>> {
        let slot = self.get_existing_slot(key).await?;
        let conn = Self::begin_slot_drain(&slot, false)?;
        slot.state_notify.notify_waiters();
        Some(tokio::spawn(async move {
            Self::drain_slot_conn(&slot, conn, drain_grace).await;
        }))
    }

    pub(crate) async fn exec_isolated(
        self: &Arc<Self>,
        key: &SidecarKey,
        req: ExecIsolatedRequest<'_>,
        lease: LeaseKind,
        policy: WakePolicy,
    ) -> Result<ExecIsolatedResult, SidecarError> {
        let slot = self.get_or_create_slot(key).await;
        let conn = self.acquire_connection(&slot, lease, policy).await?;
        let stdin_b64 = STANDARD.encode(req.stdin_bytes);
        let args: Vec<String> = req.args.iter().map(|a| (*a).to_owned()).collect();
        let initially_known = lock_sync(&conn.known_shas).contains(req.sha);
        let rpc_timeout = req.timeout + Duration::from_secs(5);

        let build_op = |include_script: bool| SidecarOp::ExecIsolated {
            label: req.label.to_owned(),
            sha: req.sha.to_owned(),
            script: include_script.then(|| req.script_source.to_owned()),
            args: args.clone(),
            stdin_b64: stdin_b64.clone(),
            cwd: req.cwd.map(str::to_owned),
            use_login_env: req.use_login_env,
            timeout_ms: req.timeout.as_millis().clamp(1, u64::MAX as u128) as u64,
            max_stdout_bytes: req.max_stdout_bytes,
            max_stderr_bytes: req.max_stderr_bytes,
        };

        let mut resp = conn
            .send_rpc(lease, build_op(!initially_known), rpc_timeout)
            .await?;
        if !resp.ok && resp.error.as_ref().is_some_and(|w| w.need_code) {
            lock_sync(&conn.known_shas).remove(req.sha);
            resp = conn.send_rpc(lease, build_op(true), rpc_timeout).await?;
        }
        if !resp.ok {
            let wire = resp.error.unwrap_or_default();
            if wire.code == "ETIMEDOUT" {
                return Err(SidecarError::Timeout(req.timeout));
            }
            return Err(SidecarError::from_wire_error(wire, req.max_stdout_bytes));
        }
        lock_sync(&conn.known_shas).insert(req.sha.to_owned());

        let exit_code = resp.result["exitCode"].as_i64().unwrap_or(0) as i32;
        let out_b64 = resp.result["stdoutB64"].as_str().unwrap_or("");
        let err_b64 = resp.result["stderrB64"].as_str().unwrap_or("");
        let stdout = STANDARD
            .decode(out_b64.as_bytes())
            .map_err(|dec| io::Error::new(io::ErrorKind::InvalidData, dec.to_string()))?;
        if stdout.len() > req.max_stdout_bytes {
            return Err(SidecarError::StdoutLimitExceeded {
                limit: req.max_stdout_bytes,
            });
        }
        let stderr = STANDARD.decode(err_b64.as_bytes()).unwrap_or_default();
        Ok(ExecIsolatedResult {
            exit_code,
            stdout,
            stderr,
        })
    }

    pub(crate) async fn claude_op(
        self: &Arc<Self>,
        key: &SidecarKey,
        discover: bool,
        cli: &str,
        request: Value,
        lease: LeaseKind,
        policy: WakePolicy,
        timeout: Duration,
    ) -> Result<Value, SidecarError> {
        let op = if discover {
            SidecarOp::ClaudeDiscover {
                cli: cli.to_owned(),
                request,
            }
        } else {
            SidecarOp::ClaudeReadFast {
                cli: cli.to_owned(),
                request,
            }
        };
        self.send_json_op(key, op, lease, policy, timeout, 0).await
    }

    async fn send_json_op(
        self: &Arc<Self>,
        key: &SidecarKey,
        op: SidecarOp,
        lease: LeaseKind,
        policy: WakePolicy,
        timeout: Duration,
        max_stdout_bytes: usize,
    ) -> Result<Value, SidecarError> {
        let slot = self.get_or_create_slot(key).await;
        let conn = self.acquire_connection(&slot, lease, policy).await?;
        let resp = conn.send_rpc(lease, op, timeout).await?;
        if resp.ok {
            Ok(resp.result)
        } else {
            Err(SidecarError::from_wire_error(
                resp.error.unwrap_or_default(),
                max_stdout_bytes,
            ))
        }
    }

    pub(crate) async fn watch_session(
        self: &Arc<Self>,
        key: &SidecarKey,
        spec: WatchSessionSpec,
        policy: WakePolicy,
    ) -> Result<WatchHandleInner, SidecarError> {
        let slot = self.get_or_create_slot(key).await;
        let conn = self
            .acquire_connection(&slot, LeaseKind::ActiveForeground, policy)
            .await?;
        let op = SidecarOp::WatchSession {
            session_id: spec.session_id.clone(),
            native_id: spec.native_id.clone(),
            cli: spec.cli.clone(),
            transcript_path: spec.transcript_path.clone(),
            last_committed_offset: spec.last_committed_offset,
            last_inode: spec.last_inode,
        };
        let resp = conn
            .send_rpc(LeaseKind::ActiveForeground, op, DEFAULT_CONTROL_TIMEOUT)
            .await?;
        if !resp.ok {
            return Err(SidecarError::from_wire_error(
                resp.error.unwrap_or_default(),
                0,
            ));
        }
        let remote_sub_id = resp.result["subId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SidecarError::Io(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "WatchSession 响应缺少 subId",
                ))
            })?
            .to_owned();

        if !conn.alive.load(Ordering::Acquire) || conn.draining.load(Ordering::Acquire) {
            let _ = conn
                .send_rpc(
                    LeaseKind::InFlightRpc,
                    SidecarOp::UnwatchSession {
                        sub_id: remote_sub_id,
                        session_id: Some(spec.session_id),
                    },
                    Duration::from_secs(2),
                )
                .await;
            return Err(SidecarError::Io(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "Sidecar 在订阅登记前已进入排空或断开状态",
            )));
        }
        let seq = slot.next_local_sub_id.fetch_add(1, Ordering::AcqRel);
        let local_sub_id = format!("local-sub-{seq}");
        let (events_tx, events_rx) = mpsc::channel(WATCH_EVENT_CHANNEL_CAPACITY);
        let record = Arc::new(SubscriptionRecord {
            local_sub_id: local_sub_id.clone(),
            remote_binding: Mutex::new((conn.generation, remote_sub_id.clone())),
            committed_offset: AtomicU64::new(spec.last_committed_offset),
            committed_inode: AtomicU64::new(spec.last_inode),
            spec,
            last_init_action: Mutex::new(None),
            events_tx: Mutex::new(Some(events_tx)),
            active_txn_count: AtomicUsize::new(0),
            unwatched: AtomicBool::new(false),
        });
        lock_sync(&slot.subscriptions).insert(local_sub_id.clone(), Arc::clone(&record));
        conn.register_subscription(remote_sub_id, &record);
        slot.touch_slot_activity(matches!(policy, WakePolicy::AllowWake(_)));

        Ok(WatchHandleInner {
            local_sub_id,
            slot,
            record,
            events_rx: Some(events_rx),
        })
    }

    pub(crate) async fn read_text_file(
        self: &Arc<Self>,
        key: &SidecarKey,
        req: ReadTextFileRequest<'_>,
        lease: LeaseKind,
        policy: WakePolicy,
    ) -> Result<ReadTextFileResult, SidecarError> {
        let result = self
            .send_json_op(
                key,
                SidecarOp::ReadTextFile {
                    path: req.path.to_owned(),
                    max_bytes: req.max_bytes,
                    reject_symlink: req.reject_symlink,
                },
                lease,
                policy,
                req.timeout,
                req.max_bytes,
            )
            .await?;
        serde_json::from_value(result)
            .map_err(|parse| SidecarError::Io(io::Error::new(io::ErrorKind::InvalidData, parse)))
    }

    pub(crate) async fn atomic_write_text_file(
        self: &Arc<Self>,
        key: &SidecarKey,
        req: AtomicWriteTextFileRequest,
        policy: WakePolicy,
        timeout: Duration,
    ) -> Result<AtomicWriteTextFileResult, SidecarError> {
        let result = self
            .send_json_op(
                key,
                SidecarOp::AtomicWriteTextFile {
                    path: req.path,
                    content: req.content,
                    expected_revision: req.expected_revision,
                    create_parents: req.create_parents,
                    default_mode: req.default_mode,
                    reject_symlink: req.reject_symlink,
                },
                LeaseKind::ActiveForeground,
                policy,
                timeout,
                0,
            )
            .await?;
        serde_json::from_value(result)
            .map_err(|parse| SidecarError::Io(io::Error::new(io::ErrorKind::InvalidData, parse)))
    }

    #[cfg(test)]
    pub(crate) async fn stats(
        &self,
        key: &SidecarKey,
    ) -> Result<Option<SidecarStats>, SidecarError> {
        let Some(slot) = self.get_existing_slot(key).await else {
            return Ok(None);
        };
        let Some(conn) = slot.ready_conn() else {
            return Ok(None);
        };
        let resp = conn
            .send_rpc(
                LeaseKind::PassivePiggyback,
                SidecarOp::Stats,
                Duration::from_secs(5),
            )
            .await?;
        if !resp.ok {
            return Err(SidecarError::from_wire_error(
                resp.error.unwrap_or_default(),
                0,
            ));
        }
        let mut parsed: SidecarStats = serde_json::from_value(resp.result)
            .map_err(|parse| SidecarError::Io(io::Error::new(io::ErrorKind::InvalidData, parse)))?;
        if parsed.pid == 0 {
            parsed.pid = conn.pid;
        }
        if parsed.zygote_pid == 0 {
            parsed.zygote_pid = conn.zygote_pid;
        }
        Ok(Some(parsed))
    }

    pub(crate) async fn state_of(&self, key: &SidecarKey) -> SidecarState {
        let Some(slot) = self.get_existing_slot(key).await else {
            return SidecarState::Cold;
        };
        lock_sync(&slot.lifecycle).as_state()
    }

    #[cfg(test)]
    pub(crate) async fn active_sidecar_count(&self) -> usize {
        let slots: Vec<Arc<SidecarSlot>> = self.slots.lock().await.values().cloned().collect();
        slots
            .iter()
            .filter(|slot| lock_sync(&slot.lifecycle).as_state() != SidecarState::Cold)
            .count()
    }

    pub(crate) async fn shutdown_all(&self) {
        self.shutdown_requested.store(true, Ordering::Release);
        let slots: Vec<Arc<SidecarSlot>> = self.slots.lock().await.values().cloned().collect();
        let mut set = tokio::task::JoinSet::new();
        for slot in slots {
            let conn = Self::begin_slot_drain(&slot, false);
            slot.state_notify.notify_waiters();
            slot.reaper_notify.notify_one();
            if let Some(conn) = conn {
                set.spawn(async move {
                    Self::drain_slot_conn(&slot, conn, DRAIN_GRACE_TIMEOUT).await;
                });
            } else {
                // OPT-046（Neon S-02）：若 reaper 已在排空该槽位，等待其完成 graceful_shutdown 落回 Cold，避免提前返回。
                set.spawn(async move {
                    let deadline = Instant::now()
                        + DRAIN_GRACE_TIMEOUT
                        + SHUTDOWN_RPC_TIMEOUT
                        + Duration::from_secs(2);
                    loop {
                        let notified = slot.state_notify.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        if lock_sync(&slot.lifecycle).as_state() == SidecarState::Cold {
                            break;
                        }
                        let remain = deadline.saturating_duration_since(Instant::now());
                        if remain.is_zero() {
                            break;
                        }
                        let _ = tokio::time::timeout(remain, notified).await;
                    }
                });
            }
        }
        while set.join_next().await.is_some() {}
    }
}

async fn run_writer_loop(
    mut writer: Box<dyn AsyncWrite + Send + Unpin>,
    mut rx: mpsc::Receiver<Vec<u8>>,
) {
    while let Some(frame_bytes) = rx.recv().await {
        if writer.write_all(&frame_bytes).await.is_err() {
            break;
        }
        if writer.flush().await.is_err() {
            break;
        }
    }
    drop(writer);
}

async fn teardown_conn_transport(conn: &Arc<SidecarConn>, abort_reader: bool) {
    conn.alive.store(false, Ordering::Release);
    conn.fail_all_pending("WSL Sidecar 正在关闭");
    {
        let mut writer_guard = conn.writer_task.lock().await;
        if let Some(w_task) = writer_guard.take() {
            w_task.abort();
            let _ = tokio::time::timeout(Duration::from_millis(200), w_task).await;
        }
    }
    // OPT-046（MUST-5）：持有 conn.handle 锁执行完整 graceful_shutdown().await，保证并发进入
    // teardown_conn_transport 的排空/关停方严格等待子进程彻底回收完毕后才可能切回 Cold（Cold == 0 进程）。
    {
        let mut handle_guard = conn.handle.lock().await;
        if let Some(handle) = handle_guard.take() {
            handle.graceful_shutdown().await;
        }
    }
    if abort_reader && let Some(r_task) = conn.reader_task.lock().await.take() {
        r_task.abort();
    }
}

async fn run_reader_loop<R: AsyncRead + Unpin + Send + 'static>(
    mut reader: BufReader<R>,
    conn: Arc<SidecarConn>,
    slot: Arc<SidecarSlot>,
    manager: Arc<SidecarManagerInner>,
) {
    loop {
        let line = match read_bounded_line(&mut reader, SIDECAR_MAX_FRAME_BYTES).await {
            Ok(Some(raw)) if !raw.is_empty() => raw,
            Ok(Some(_)) => continue,
            Ok(None) | Err(_) => break,
        };
        let Ok(inbound) = serde_json::from_slice::<SidecarInboundFrame>(&line) else {
            continue;
        };
        match inbound {
            SidecarInboundFrame::Ready { .. } => {}
            SidecarInboundFrame::Response(resp) => {
                if let Some(tx) = lock_sync(&conn.pending_rpcs).remove(&resp.id) {
                    let _ = tx.send(Ok(resp));
                }
            }
            SidecarInboundFrame::Event(push) => {
                let resolved = {
                    let mut routing = lock_sync(&conn.sub_routing);
                    if let Some(lid) = routing.remote_to_local.get(&push.sub_id).cloned() {
                        Some((lid, push))
                    } else {
                        // 紧随 WatchSession 响应先到达的推送帧暂存至早到队列，待注册后按 FIFO 补发，消除竞态丢帧。
                        if routing.early_events.len() < 32
                            || routing.early_events.contains_key(&push.sub_id)
                        {
                            let queue =
                                routing.early_events.entry(push.sub_id.clone()).or_default();
                            if queue.len() < 64 {
                                queue.push_back(push);
                            }
                        }
                        None
                    }
                };
                if let Some((lid, mut push)) = resolved
                    && let Some(record) = lock_sync(&slot.subscriptions).get(&lid).cloned()
                {
                    push.sub_id = record.local_sub_id.clone();
                    record.update_init_cache_from_push(&push);
                    record.try_send_push(push);
                }
            }
        }
    }

    // OPT-046（MUST-5 / Neon MUST-FIX-3 / MUST-FIX-R2-1 / Helium M3）：在 slot.lifecycle 锁内原子置
    // conn.alive=false 并判定回收归属，彻底消除锁外置 alive=false 被 acquire_connection 观察到死 Ready 的窗口；
    // 若已被 begin_slot_drain / try_claim_idle_drain_locked 抢先迁入 Draining，直接退出绝不抢 conn.handle 或误重连；
    // 若由读循环认领崩溃回收，则锁内迁入 Draining 并同步 teardown_conn_transport 完成再迁回 Cold，守住 Cold == 0 进程。
    let claimed_crash_teardown = {
        let mut guard = lock_sync(&slot.lifecycle);
        conn.alive.store(false, Ordering::Release);
        if !conn.draining.load(Ordering::Acquire)
            && matches!(&*guard, SlotLifecycle::Ready { conn: cur } if cur.generation == conn.generation)
        {
            mark_slot_draining_locked(&mut guard, &conn);
            true
        } else {
            false
        }
    };
    conn.fail_all_pending("WSL Sidecar 连接意外断开");
    conn.drain_notify.notify_waiters();
    if !claimed_crash_teardown {
        return;
    }
    slot.state_notify.notify_waiters();

    // OPT-046（R-05 / S-01 / Helium F-05）：旧 Sidecar 崩溃后，其进程内存跨步事务与 flock 均已随进程消亡；
    // 在 slot.subscriptions 锁内按代次清零残留事务计数（与 control() 递增互斥），防止永久阻滞后续 Scale-to-Zero。
    {
        let subs = lock_sync(&slot.subscriptions);
        for record in subs.values() {
            if lock_sync(&record.remote_binding).0 <= conn.generation {
                let residual = record.active_txn_count.swap(0, Ordering::AcqRel);
                if residual > 0 {
                    saturating_sub_atomic(&slot.active_cross_step_txns, residual);
                }
            }
        }
    }

    // 同步执行 4 阶段优雅回收（不 abort 自身 reader_task），回收完成后再归 Cold，杜绝 shutdown_all 提前返回或新旧进程并存。
    teardown_conn_transport(&conn, false).await;
    finish_slot_drain_to_cold(&slot, conn.generation);

    let has_watches = !lock_sync(&slot.subscriptions).is_empty();
    if has_watches
        && !manager.shutdown_requested.load(Ordering::Acquire)
        && !slot.reconnecting.swap(true, Ordering::AcqRel)
    {
        tokio::spawn(reconnect_slot_after_crash(manager, slot));
    }
}

async fn send_unwatch_rpc(conn: &Arc<SidecarConn>, sub_id: String, session_id: &str) {
    let _ = conn
        .send_rpc(
            LeaseKind::InFlightRpc,
            SidecarOp::UnwatchSession {
                sub_id,
                session_id: Some(session_id.to_owned()),
            },
            Duration::from_secs(2),
        )
        .await;
}

fn close_all_slot_subscriptions(slot: &SidecarSlot) {
    let drained: Vec<Arc<SubscriptionRecord>> = lock_sync(&slot.subscriptions)
        .drain()
        .map(|(_, record)| record)
        .collect();
    for record in drained {
        record.active_txn_count.store(0, Ordering::Release);
        record.close_events_channel();
    }
    slot.active_cross_step_txns.store(0, Ordering::Release);
    slot.state_notify.notify_waiters();
}

fn reconnect_slot_after_crash(
    manager: Arc<SidecarManagerInner>,
    slot: Arc<SidecarSlot>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move {
        let mut guard = ReconnectingResetGuard::new(Arc::clone(&slot));
        // OPT-046（Helium F-04）：循环重连直至新连接稳定完成全部 WatchSession+initialize，或 60s 内满 3 次退避耗尽关闭全部订阅，
        // 杜绝重连期间新连接二次崩溃时因 reconnecting==true 漏派重连而残留终态失联僵尸订阅。
        loop {
            let attempt = {
                let now = Instant::now();
                let mut crashes = lock_sync(&slot.crash_timestamps);
                while crashes
                    .front()
                    .is_some_and(|at| now.saturating_duration_since(*at) >= CRASH_RECONNECT_WINDOW)
                {
                    crashes.pop_front();
                }
                if crashes.len() >= MAX_CRASH_RECONNECTS_IN_WINDOW {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "wsl_sidecar.reconnect_exhausted",
                        json!({
                            "distro": slot.key.distro_lower,
                            "user": slot.key.user,
                            "windowSecs": CRASH_RECONNECT_WINDOW.as_secs(),
                        }),
                    );
                    close_all_slot_subscriptions(&slot);
                    return;
                }
                crashes.push_back(now);
                crashes.len()
            };

            let backoff_ms = match attempt {
                1 => 100u64,
                2 => 300u64,
                _ => 900u64,
            };
            tokio::time::sleep(Duration::from_millis(backoff_ms)).await;

            if manager.shutdown_requested.load(Ordering::Acquire)
                || lock_sync(&slot.subscriptions).is_empty()
            {
                return;
            }

            // 崩溃重连严守 RequireRunning，绝不在用户手动关停 WSL 后偷唤醒发行版。
            let Ok(new_conn) = manager
                .acquire_connection(
                    &slot,
                    LeaseKind::ActiveForeground,
                    WakePolicy::RequireRunning,
                )
                .await
            else {
                close_all_slot_subscriptions(&slot);
                return;
            };

            let records: Vec<Arc<SubscriptionRecord>> =
                lock_sync(&slot.subscriptions).values().cloned().collect();
            let mut conn_died = false;
            for record in records {
                if record.unwatched.load(Ordering::Acquire) {
                    continue;
                }
                if !new_conn.alive.load(Ordering::Acquire) {
                    conn_died = true;
                    break;
                }
                let op = SidecarOp::WatchSession {
                    session_id: record.spec.session_id.clone(),
                    native_id: record.spec.native_id.clone(),
                    cli: record.spec.cli.clone(),
                    transcript_path: record.spec.transcript_path.clone(),
                    last_committed_offset: record.committed_offset.load(Ordering::Acquire),
                    last_inode: record.committed_inode.load(Ordering::Acquire),
                };
                let reattach_sub = match new_conn
                    .send_rpc(LeaseKind::ActiveForeground, op, DEFAULT_CONTROL_TIMEOUT)
                    .await
                {
                    Ok(resp) if resp.ok => resp.result["subId"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned),
                    _ => None,
                };
                let Some(new_remote_sub) = reattach_sub else {
                    if !new_conn.alive.load(Ordering::Acquire) {
                        conn_died = true;
                        break;
                    }
                    // OPT-046（Helium N-04 / S-05）：连接仍活但单条重挂失败，立即摘表、清事务、置 unwatched 并闭通道。
                    {
                        let mut subs = lock_sync(&slot.subscriptions);
                        subs.remove(&record.local_sub_id);
                        let residual = record.active_txn_count.swap(0, Ordering::AcqRel);
                        if residual > 0 {
                            saturating_sub_atomic(&slot.active_cross_step_txns, residual);
                        }
                    }
                    record.unwatched.store(true, Ordering::Release);
                    record.close_events_channel();
                    slot.state_notify.notify_waiters();
                    slot.reaper_notify.notify_one();
                    continue;
                };
                if record.unwatched.load(Ordering::Acquire) {
                    // OPT-046（Neon N-05）：退订恰在重挂 RPC 飞行期间完成，补发 UnwatchSession 避免新 Sidecar 留孤儿 watch。
                    send_unwatch_rpc(&new_conn.conn, new_remote_sub, &record.spec.session_id).await;
                    continue;
                }
                *lock_sync(&record.remote_binding) = (new_conn.generation, new_remote_sub.clone());
                new_conn.register_subscription(new_remote_sub.clone(), &record);
                // OPT-046（Neon S-01）：写入 remote_binding 后二次复核 unwatched，封堵极窄退订并发窗口。
                if record.unwatched.load(Ordering::Acquire) {
                    new_conn.unregister_subscription(&new_remote_sub);
                    send_unwatch_rpc(&new_conn.conn, new_remote_sub, &record.spec.session_id).await;
                    continue;
                }
                slot.state_notify.notify_waiters();

                let init_action = lock_sync(&record.last_init_action).clone();
                if let Some(action) = init_action {
                    let init_res = new_conn
                        .send_rpc(
                            LeaseKind::ActiveForeground,
                            SidecarOp::SessionControl {
                                sub_id: new_remote_sub,
                                session_id: record.spec.session_id.clone(),
                                action,
                            },
                            DEFAULT_CONTROL_TIMEOUT,
                        )
                        .await;
                    if init_res.is_err() && !new_conn.alive.load(Ordering::Acquire) {
                        conn_died = true;
                        break;
                    }
                }
            }

            let conn_ref = Arc::clone(&new_conn.conn);
            drop(new_conn);

            if conn_died || !conn_ref.alive.load(Ordering::Acquire) {
                if manager.shutdown_requested.load(Ordering::Acquire)
                    || lock_sync(&slot.subscriptions).is_empty()
                {
                    return;
                }
                continue;
            }

            // 先释放 reconnecting，再复核 conn_ref.alive，封堵退出前瞬间崩溃漏派窗口。
            guard.release_now();
            if !conn_ref.alive.load(Ordering::Acquire)
                && !manager.shutdown_requested.load(Ordering::Acquire)
                && !lock_sync(&slot.subscriptions).is_empty()
                && !slot.reconnecting.swap(true, Ordering::AcqRel)
            {
                guard.rearm();
                continue;
            }
            return;
        }
    })
}

/// OPT-046（MUST-5）：`Ready -> Draining` 唯一原子迁移入口，必须在 `slot.lifecycle` 锁内同步置位
/// `conn.draining = true`，杜绝解锁至 `drain_slot_conn` 窗口内进程退出被 `run_reader_loop` 抢走 `handle`。
fn finish_slot_drain_to_cold(slot: &SidecarSlot, generation: u64) {
    {
        let mut guard = lock_sync(&slot.lifecycle);
        let matches_gen = match &*guard {
            SlotLifecycle::Draining { conn: cur } | SlotLifecycle::Ready { conn: cur } => {
                cur.generation == generation
            }
            _ => false,
        };
        if matches_gen {
            *guard = SlotLifecycle::Cold;
        }
    }
    slot.state_notify.notify_waiters();
}

fn mark_slot_draining_locked(
    guard: &mut SlotLifecycle,
    conn: &Arc<SidecarConn>,
) -> Arc<SidecarConn> {
    let cloned = Arc::clone(conn);
    cloned.draining.store(true, Ordering::Release);
    *guard = SlotLifecycle::Draining {
        conn: Arc::clone(&cloned),
    };
    cloned
}

enum IdleDrainDecision {
    Drain(Arc<SidecarConn>),
    Wait(Duration),
    Exit,
}

fn try_claim_idle_drain_locked(slot: &SidecarSlot, idle_ttl: Duration) -> IdleDrainDecision {
    let mut guard = lock_sync(&slot.lifecycle);
    match &*guard {
        SlotLifecycle::Ready { conn } if conn.alive.load(Ordering::Acquire) => {
            let watches = lock_sync(&slot.subscriptions).len();
            let in_flight = conn.in_flight_rpcs.load(Ordering::Acquire);
            let txns = slot.active_cross_step_txns.load(Ordering::Acquire);
            let slot_idle = lock_sync(&slot.last_foreground_active_at).elapsed();
            let gw_idle = crate::wsl_gateway::idle_duration(&slot.key.distro_lower);
            let effective_idle = slot_idle.min(gw_idle);

            if watches == 0 && in_flight == 0 && txns == 0 && effective_idle >= idle_ttl {
                let conn = Arc::clone(conn);
                IdleDrainDecision::Drain(mark_slot_draining_locked(&mut guard, &conn))
            } else {
                let remain = if effective_idle >= idle_ttl {
                    // 空闲阈值已满足、仅等在途 RPC 或订阅清零：短兜底配合 reaper_notify 瞬时唤醒。
                    Duration::from_millis(50)
                } else if watches > 0 || txns > 0 {
                    idle_ttl.min(Duration::from_secs(1))
                } else {
                    idle_ttl
                        .saturating_sub(effective_idle)
                        .min(Duration::from_secs(1))
                        + Duration::from_millis(15)
                };
                IdleDrainDecision::Wait(remain)
            }
        }
        SlotLifecycle::Starting { .. } => IdleDrainDecision::Wait(Duration::from_millis(50)),
        _ => {
            slot.reaper_running.store(false, Ordering::Release);
            IdleDrainDecision::Exit
        }
    }
}

async fn run_slot_idle_reaper(manager: Arc<SidecarManagerInner>, slot: Arc<SidecarSlot>) {
    loop {
        if manager.shutdown_requested.load(Ordering::Acquire) {
            let _guard = lock_sync(&slot.lifecycle);
            slot.reaper_running.store(false, Ordering::Release);
            return;
        }

        let notified = slot.reaper_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        let (conn_to_drain, next_wait) = match try_claim_idle_drain_locked(&slot, manager.idle_ttl)
        {
            IdleDrainDecision::Drain(conn) => (Some(conn), None),
            IdleDrainDecision::Wait(wait) => (None, Some(wait)),
            IdleDrainDecision::Exit => return,
        };

        if let Some(conn) = conn_to_drain {
            slot.state_notify.notify_waiters();
            SidecarManagerInner::drain_slot_conn(&slot, conn, DRAIN_GRACE_TIMEOUT).await;
            // OPT-046（D-05）：排空归零后必须在 lifecycle 锁内复核状态——若排队的前台请求已抢先拉起
            // 新 Starting/Ready 实例，当前 reaper 必须留任继续托管，严禁清零 reaper_running 退出导致失管。
            let should_exit = {
                let guard = lock_sync(&slot.lifecycle);
                if manager.shutdown_requested.load(Ordering::Acquire)
                    || matches!(&*guard, SlotLifecycle::Cold)
                {
                    slot.reaper_running.store(false, Ordering::Release);
                    true
                } else {
                    false
                }
            };
            if should_exit {
                return;
            }
            continue;
        }

        if let Some(wait) = next_wait {
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = notified => {}
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::wsl_gateway::WakeReason;
    use crate::wsl_gateway::wake_policy::override_wsl_running_for_test;
    use std::pin::Pin;

    struct MockHandle {
        shutdown_calls: Arc<AtomicUsize>,
        shutdown_completed: Arc<AtomicUsize>,
        shutdown_delay: Duration,
    }

    impl SidecarTransportHandle for MockHandle {
        fn graceful_shutdown(
            self: Box<Self>,
        ) -> Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
            let calls = Arc::clone(&self.shutdown_calls);
            let completed = Arc::clone(&self.shutdown_completed);
            let delay = self.shutdown_delay;
            Box::pin(async move {
                calls.fetch_add(1, Ordering::AcqRel);
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                completed.fetch_add(1, Ordering::AcqRel);
            })
        }
    }

    #[derive(Clone)]
    pub(crate) struct MockServerControl {
        pub(crate) spawn_count: Arc<AtomicUsize>,
        pub(crate) shutdown_calls: Arc<AtomicUsize>,
        pub(crate) shutdown_completed: Arc<AtomicUsize>,
        pub(crate) shutdown_delay: Duration,
        pub(crate) watch_requests: Arc<Mutex<Vec<Value>>>,
        pub(crate) unwatch_requests: Arc<Mutex<Vec<String>>>,
        pub(crate) script_cache_misses: Arc<AtomicUsize>,
        pub(crate) exec_received_count: Arc<AtomicUsize>,
        pub(crate) crash_on_exec_label: Arc<Mutex<Option<String>>>,
        pub(crate) fail_spawn_reason: Arc<Mutex<Option<String>>>,
        pub(crate) spawn_delay: Duration,
        crash_triggers: Arc<Mutex<Vec<oneshot::Sender<()>>>>,
    }

    impl MockServerControl {
        pub(crate) fn new(spawn_delay: Duration) -> Self {
            Self {
                spawn_count: Arc::new(AtomicUsize::new(0)),
                shutdown_calls: Arc::new(AtomicUsize::new(0)),
                shutdown_completed: Arc::new(AtomicUsize::new(0)),
                shutdown_delay: Duration::ZERO,
                watch_requests: Arc::new(Mutex::new(Vec::new())),
                unwatch_requests: Arc::new(Mutex::new(Vec::new())),
                script_cache_misses: Arc::new(AtomicUsize::new(0)),
                exec_received_count: Arc::new(AtomicUsize::new(0)),
                crash_on_exec_label: Arc::new(Mutex::new(None)),
                fail_spawn_reason: Arc::new(Mutex::new(None)),
                spawn_delay,
                crash_triggers: Arc::new(Mutex::new(Vec::new())),
            }
        }

        fn crash_latest(&self) {
            if let Some(tx) = lock_sync(&self.crash_triggers).pop() {
                let _ = tx.send(());
            }
        }
    }

    struct MockSidecarSpawner {
        ctrl: MockServerControl,
    }

    impl SidecarSpawner for MockSidecarSpawner {
        fn spawn<'a>(
            &'a self,
            key: &'a SidecarKey,
            policy: WakePolicy,
        ) -> Pin<
            Box<
                dyn std::future::Future<
                        Output = Result<super::super::sidecar::SpawnedSidecarIo, SidecarError>,
                    > + Send
                    + 'a,
            >,
        > {
            let ctrl = self.ctrl.clone();
            Box::pin(async move {
                check_wsl_wake(&key.distro_lower, policy).await?;
                if let Some(reason) = lock_sync(&ctrl.fail_spawn_reason).clone() {
                    return Err(SidecarError::PreDispatchDisconnected { reason });
                }
                if !ctrl.spawn_delay.is_zero() {
                    tokio::time::sleep(ctrl.spawn_delay).await;
                }
                let idx = ctrl.spawn_count.fetch_add(1, Ordering::AcqRel) + 1;
                let (client_w, server_r) = tokio::io::duplex(256 * 1024);
                let (server_w, client_r) = tokio::io::duplex(256 * 1024);
                let (crash_tx, crash_rx) = oneshot::channel();
                lock_sync(&ctrl.crash_triggers).push(crash_tx);

                let server_ctrl = ctrl.clone();
                tokio::spawn(run_mock_sidecar_server(
                    idx as u32,
                    server_r,
                    server_w,
                    server_ctrl,
                    crash_rx,
                ));

                Ok(super::super::sidecar::SpawnedSidecarIo {
                    writer: Box::new(client_w),
                    reader: Box::new(client_r),
                    handle: Box::new(MockHandle {
                        shutdown_calls: Arc::clone(&ctrl.shutdown_calls),
                        shutdown_completed: Arc::clone(&ctrl.shutdown_completed),
                        shutdown_delay: ctrl.shutdown_delay,
                    }),
                })
            })
        }
    }

    async fn write_json_frame(w: &mut tokio::io::DuplexStream, value: &Value) -> io::Result<()> {
        let mut raw = serde_json::to_vec(value).map_err(io::Error::other)?;
        raw.push(b'\n');
        w.write_all(&raw).await?;
        w.flush().await
    }

    async fn run_mock_sidecar_server(
        instance_idx: u32,
        server_r: tokio::io::DuplexStream,
        mut server_w: tokio::io::DuplexStream,
        ctrl: MockServerControl,
        mut crash_rx: oneshot::Receiver<()>,
    ) {
        let ready = json!({
            "frame": "ready",
            "version": SIDECAR_PROTOCOL_VERSION,
            "pid": 10000 + instance_idx,
            "zygote_pid": 20000 + instance_idx,
        });
        if write_json_frame(&mut server_w, &ready).await.is_err() {
            return;
        }
        let mut reader = BufReader::new(server_r);
        let mut known_shas: HashSet<String> = HashSet::new();
        let mut sub_seq = 0u64;

        loop {
            let line = tokio::select! {
                _ = &mut crash_rx => {
                    return;
                }
                res = read_bounded_line(&mut reader, SIDECAR_MAX_FRAME_BYTES) => {
                    match res {
                        Ok(Some(raw)) if !raw.is_empty() => raw,
                        Ok(Some(_)) => continue,
                        _ => return,
                    }
                }
            };
            let Ok(req) = serde_json::from_slice::<Value>(&line) else {
                continue;
            };
            let req_id = req["id"].as_u64().unwrap_or(0);
            let op = req["op"].as_str().unwrap_or("");
            match op {
                "ping" => {
                    let _ = write_json_frame(
                        &mut server_w,
                        &json!({"frame":"response","id":req_id,"ok":true,"result":{"instance":instance_idx}}),
                    )
                    .await;
                }
                "stats" => {
                    let _ = write_json_frame(
                        &mut server_w,
                        &json!({
                            "frame":"response","id":req_id,"ok":true,
                            "result":{
                                "pid": 10000 + instance_idx,
                                "zygotePid": 20000 + instance_idx,
                                "inotifyFdCount": 1,
                                "activeWatches": 0,
                                "controlBlockCount": 0,
                                "cacheEntries": 0,
                                "cacheEstimatedBytes": 0,
                                "vmRssBytes": 16 * 1024 * 1024
                            }
                        }),
                    )
                    .await;
                }
                "shutdown" => {
                    let _ = write_json_frame(
                        &mut server_w,
                        &json!({"frame":"response","id":req_id,"ok":true,"result":{"shuttingDown":true}}),
                    )
                    .await;
                    return;
                }
                "exec_isolated" => {
                    ctrl.exec_received_count.fetch_add(1, Ordering::AcqRel);
                    let label = req["label"].as_str().unwrap_or("");
                    if lock_sync(&ctrl.crash_on_exec_label).as_deref() == Some(label) {
                        // 模拟脚本已送达 Sidecar 后断连（验证 MUST-2 禁止重放）
                        break;
                    }
                    if label == "must1-oversized-resp" {
                        let _ = write_json_frame(
                            &mut server_w,
                            &json!({"frame":"response","id":req_id,"ok":false,"error":{"code":"ETOOLARGE","message":"exceeds 32 MiB","http_status":413}}),
                        )
                        .await;
                        continue;
                    }
                    let sha = req["sha"].as_str().unwrap_or("").to_owned();
                    let script = req["script"].as_str();
                    if let Some(src) = script {
                        if src == "OVERFLOW" {
                            let _ = write_json_frame(
                                &mut server_w,
                                &json!({"frame":"response","id":req_id,"ok":false,"error":{"code":"EOVERFLOW","message":"overflow","overflow":true}}),
                            )
                            .await;
                            continue;
                        }
                        if sha != "sha-evict-once" {
                            known_shas.insert(sha.clone());
                        }
                    } else if !known_shas.contains(&sha) {
                        ctrl.script_cache_misses.fetch_add(1, Ordering::AcqRel);
                        let _ = write_json_frame(
                            &mut server_w,
                            &json!({"frame":"response","id":req_id,"ok":false,"error":{"code":"ENEEDCODE","message":"need code","need_code":true}}),
                        )
                        .await;
                        continue;
                    }
                    let out_b64 = STANDARD.encode(format!("inst={instance_idx};sha={sha}"));
                    let _ = write_json_frame(
                        &mut server_w,
                        &json!({"frame":"response","id":req_id,"ok":true,"result":{"exitCode":0,"stdoutB64":out_b64,"stderrB64":""}}),
                    )
                    .await;
                }
                "claude_discover" | "claude_read_fast" => {
                    let _ = write_json_frame(
                        &mut server_w,
                        &json!({"frame":"response","id":req_id,"ok":true,"result":{"instance":instance_idx,"op":op}}),
                    )
                    .await;
                }
                "watch_session" => {
                    sub_seq += 1;
                    let sub_id = format!("rsub-{instance_idx}-{sub_seq}");
                    lock_sync(&ctrl.watch_requests).push(req.clone());
                    let _ = write_json_frame(
                        &mut server_w,
                        &json!({"frame":"response","id":req_id,"ok":true,"result":{"subId":sub_id}}),
                    )
                    .await;
                    let offset = req["last_committed_offset"].as_u64().unwrap_or(0);
                    let inode = req["last_inode"].as_u64().unwrap_or(0);
                    let ev = json!({
                        "frame": "event",
                        "sub_id": sub_id,
                        "session_id": req["session_id"],
                        "event_type": if offset > 0 { "shared_delta" } else { "shared_snapshot" },
                        "offset": offset + 64,
                        "inode": if inode > 0 { inode } else { 777 },
                        "payload": {"instance": instance_idx, "resumedFrom": offset}
                    });
                    let _ = write_json_frame(&mut server_w, &ev).await;
                }
                "unwatch_session" => {
                    if let Some(sid) = req["sub_id"].as_str() {
                        lock_sync(&ctrl.unwatch_requests).push(sid.to_owned());
                        // OPT-046（D-08）：在返回 unwatch_session 响应前先发送一帧尾帧（含 retired_usage），
                        // 验证 Rust 端先等待 UnwatchSession 响应再摘除本地路由能无损收到尾帧。
                        if req["session_id"].as_str() == Some("s-tail-flush") {
                            let tail = json!({
                                "frame": "event",
                                "sub_id": sid,
                                "session_id": "s-tail-flush",
                                "event_type": "shared_delta",
                                "offset": 999,
                                "inode": 777,
                                "payload": {
                                    "tail_meta": {"retired_usage": [{"uuid": "retired-1"}]}
                                }
                            });
                            let _ = write_json_frame(&mut server_w, &tail).await;
                        }
                    }
                    let _ = write_json_frame(
                        &mut server_w,
                        &json!({"frame":"response","id":req_id,"ok":true,"result":{"unwatched":true}}),
                    )
                    .await;
                }
                "session_control" => {
                    let subtype = req["action"]["subtype"].as_str().unwrap_or("");
                    if let Some((ev_type, offset, ev_payload, resp_res)) = match subtype {
                        "must1_trigger_oversized_event" => Some((
                            "shared_frame_too_large",
                            128u64,
                            json!({"type": "shared_frame_too_large", "code": "ETOOLARGE", "http_status": 413, "frame_bytes": 35_000_000}),
                            json!({"degraded": true}),
                        )),
                        "must1_emit_sibling_delta" => Some((
                            "shared_delta",
                            256u64,
                            json!({"instance": instance_idx, "healthy": true}),
                            json!({"ok": true}),
                        )),
                        _ => None,
                    } {
                        let ev = json!({
                            "frame": "event",
                            "sub_id": req["sub_id"].as_str().unwrap_or(""),
                            "session_id": req["session_id"].as_str().unwrap_or(""),
                            "event_type": ev_type,
                            "offset": offset,
                            "inode": 777,
                            "payload": ev_payload
                        });
                        let _ = write_json_frame(&mut server_w, &ev).await;
                        let _ = write_json_frame(
                            &mut server_w,
                            &json!({"frame":"response","id":req_id,"ok":true,"result":resp_res}),
                        )
                        .await;
                        continue;
                    }
                    if subtype == "initialize"
                        && instance_idx == 2
                        && req["action"]["crash_on_inst2"].as_bool() == Some(true)
                    {
                        // 模拟重连期间在 initialize 阶段二次崩溃（验证 Helium F-04）
                        break;
                    }
                    let crash_after_ok = subtype == "sdk_prepare"
                        && req["action"]["crash_after_ok"].as_bool() == Some(true);
                    let _ = write_json_frame(
                        &mut server_w,
                        &json!({"frame":"response","id":req_id,"ok":true,"result":{"instance":instance_idx,"subtype":subtype}}),
                    )
                    .await;
                    if crash_after_ok {
                        break;
                    }
                }
                "read_text_file" => {
                    let path = req["path"].as_str().unwrap_or("");
                    if path.ends_with("symlink.md") {
                        let _ = write_json_frame(
                            &mut server_w,
                            &json!({"frame":"response","id":req_id,"ok":false,"error":{"code":"ESYMLINK","message":"symlink","http_status":403}}),
                        )
                        .await;
                    } else if path.ends_with("bad_utf8.md") {
                        let _ = write_json_frame(
                            &mut server_w,
                            &json!({"frame":"response","id":req_id,"ok":false,"error":{"code":"EENCODING","message":"utf8","http_status":422}}),
                        )
                        .await;
                    } else {
                        let _ = write_json_frame(
                            &mut server_w,
                            &json!({"frame":"response","id":req_id,"ok":true,"result":{"exists":true,"content":"ok","revision":"rev1","mode":416,"uid":1000,"gid":1000,"readonly":false}}),
                        )
                        .await;
                    }
                }
                "atomic_write_text_file" => {
                    let exp = req["expected_revision"].as_str();
                    if exp == Some("stale") {
                        let _ = write_json_frame(
                            &mut server_w,
                            &json!({"frame":"response","id":req_id,"ok":false,"error":{"code":"ECONFLICT","message":"conflict","http_status":409}}),
                        )
                        .await;
                    } else {
                        let _ = write_json_frame(
                            &mut server_w,
                            &json!({"frame":"response","id":req_id,"ok":true,"result":{"revision":"rev2","mode":416,"uid":1000,"gid":1000}}),
                        )
                        .await;
                    }
                }
                _ => {
                    let _ = write_json_frame(
                        &mut server_w,
                        &json!({"frame":"response","id":req_id,"ok":false,"error":{"code":"EUNSUPPORTED","message":"unsupported"}}),
                    )
                    .await;
                }
            }
        }
    }

    pub(crate) fn make_mock_manager_fixture(
        distro: &str,
        idle_ttl: Duration,
    ) -> (
        crate::wsl_gateway::wake_policy::TestWslRunningOverride,
        MockServerControl,
        Arc<SidecarManagerInner>,
        SidecarKey,
    ) {
        let run_guard = override_wsl_running_for_test(distro, true);
        let ctrl = MockServerControl::new(Duration::ZERO);
        let mgr = SidecarManagerInner::new_with_spawner_for_test(
            idle_ttl,
            Arc::new(MockSidecarSpawner { ctrl: ctrl.clone() }),
        );
        let key = SidecarKey::new(distro, "elves-test");
        (run_guard, ctrl, mgr, key)
    }

    #[tokio::test]
    async fn cold_passive_piggyback_skips_without_waking_and_stopped_require_running_blocks() {
        let (_run_guard, ctrl, mgr, key) =
            make_mock_manager_fixture("opt046-sidecar-cold-passive", Duration::from_secs(60));

        let err = mgr
            .claude_op(
                &key,
                true,
                "claude",
                json!({"subtype": "discover"}),
                LeaseKind::PassivePiggyback,
                WakePolicy::RequireRunning,
                Duration::from_secs(5),
            )
            .await
            .expect_err("Cold 态 PassivePiggyback 必须返回 ColdPassiveSkipped 且不冷启");
        assert!(err.is_cold_passive_skipped());
        assert_eq!(ctrl.spawn_count.load(Ordering::Acquire), 0);
        assert_eq!(mgr.active_sidecar_count().await, 0);
        assert_eq!(mgr.state_of(&key).await, SidecarState::Cold);
        assert!(mgr.stats(&key).await.unwrap().is_none());

        // Stopped 发行版走 RequireRunning 必须零唤醒拦截
        let stopped_distro = "opt046-sidecar-stopped-block";
        let _stop_guard = override_wsl_running_for_test(stopped_distro, false);
        let stopped_key = SidecarKey::new(stopped_distro, "elves-test");
        let w0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(stopped_distro);
        let b0 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(
            stopped_distro,
        );
        let stopped_err = mgr
            .claude_op(
                &stopped_key,
                false,
                "claude",
                json!({"subtype": "read_history"}),
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
                Duration::from_secs(5),
            )
            .await
            .expect_err("Stopped WSL 必须拦截 RequireRunning");
        assert!(stopped_err.is_wsl_stopped());
        crate::wsl_gateway::wake_policy::assert_stopped_zero_wake_for_test(
            stopped_distro,
            w0,
            b0,
            1,
        );
        assert_eq!(ctrl.spawn_count.load(Ordering::Acquire), 0);
    }

    #[tokio::test]
    async fn singleflight_starting_spawns_only_one_sidecar_per_distro_user() {
        let distro = "opt046-sidecar-singleflight";
        let _run_guard = override_wsl_running_for_test(distro, true);
        let ctrl = MockServerControl::new(Duration::from_millis(80));
        let mgr = SidecarManagerInner::new_with_spawner_for_test(
            Duration::from_secs(60),
            Arc::new(MockSidecarSpawner { ctrl: ctrl.clone() }),
        );

        let mut tasks = tokio::task::JoinSet::new();
        for idx in 0..10 {
            let m = Arc::clone(&mgr);
            // 故意混用大小写 distro 名验证按 distro_lower 归一复用同一 Sidecar
            let d = if idx % 2 == 0 {
                distro.to_uppercase()
            } else {
                distro.to_owned()
            };
            tasks.spawn(async move {
                let key = SidecarKey::new(&d, "elves-test");
                m.claude_op(
                    &key,
                    false,
                    "claude",
                    json!({"subtype": "read_history", "idx": idx}),
                    LeaseKind::ActiveForeground,
                    WakePolicy::AllowWake(WakeReason::UserExplicitWorkspaceRead),
                    Duration::from_secs(5),
                )
                .await
            });
        }
        while let Some(res) = tasks.join_next().await {
            let val = res.expect("join").expect("singleflight rpc ok");
            assert_eq!(val["instance"], 1);
        }
        assert_eq!(
            ctrl.spawn_count.load(Ordering::Acquire),
            1,
            "单 (distro_lower, user) 并发冷启必须严格单飞只启动 1 个 Sidecar"
        );
        assert_eq!(mgr.active_sidecar_count().await, 1);
        mgr.shutdown_all().await;
        assert_eq!(mgr.active_sidecar_count().await, 0);
    }

    #[tokio::test]
    async fn dual_clock_scale_to_zero_ignores_passive_piggyback_and_drains_to_zero() {
        let distro = "opt046-sidecar-s2z-passive";
        let _run_guard = override_wsl_running_for_test(distro, true);
        let ctrl = MockServerControl::new(Duration::ZERO);
        let mgr = SidecarManagerInner::new_with_spawner_for_test(
            Duration::from_millis(220),
            Arc::new(MockSidecarSpawner { ctrl: ctrl.clone() }),
        );
        let key = SidecarKey::new(distro, "elves-test");

        // 前台请求冷启 Sidecar
        let init = mgr
            .claude_op(
                &key,
                false,
                "claude",
                json!({"subtype": "read_history"}),
                LeaseKind::ActiveForeground,
                WakePolicy::AllowWake(WakeReason::UserExplicitWorkspaceRead),
                Duration::from_secs(5),
            )
            .await
            .expect("cold start ok");
        assert_eq!(init["instance"], 1);
        assert_eq!(mgr.state_of(&key).await, SidecarState::Ready);

        // 在整个 450ms 内高频每 35ms 发送 PassivePiggyback 搭便车，绝不能续命延长 220ms 空闲归零！
        let mut piggyback_hits = 0usize;
        let mut skipped_after_drain = 0usize;
        let start = Instant::now();
        while start.elapsed() < Duration::from_millis(550) {
            match mgr
                .claude_op(
                    &key,
                    true,
                    "claude",
                    json!({"subtype": "discover"}),
                    LeaseKind::PassivePiggyback,
                    WakePolicy::RequireRunning,
                    Duration::from_secs(2),
                )
                .await
            {
                Ok(v) => {
                    assert_eq!(v["instance"], 1);
                    piggyback_hits += 1;
                }
                Err(err) if err.is_cold_passive_skipped() => {
                    skipped_after_drain += 1;
                    if mgr.state_of(&key).await == SidecarState::Cold {
                        break;
                    }
                }
                Err(other) => panic!("意外错误：{other:?}"),
            }
            tokio::time::sleep(Duration::from_millis(35)).await;
        }

        assert!(
            piggyback_hits >= 1,
            "Ready 态必须允许 PassivePiggyback 搭便车命中"
        );
        assert!(
            skipped_after_drain >= 1 || mgr.state_of(&key).await == SidecarState::Cold,
            "持续 PassivePiggyback 绝不能阻止空闲归零"
        );
        assert_eq!(mgr.state_of(&key).await, SidecarState::Cold);
        assert_eq!(mgr.active_sidecar_count().await, 0);
        assert_eq!(ctrl.shutdown_calls.load(Ordering::Acquire), 1);
    }

    #[tokio::test]
    async fn draining_allows_inflight_cross_step_txn_and_queues_new_foreground_for_next_instance() {
        let (_run_guard, ctrl, mgr, key) =
            make_mock_manager_fixture("opt046-sidecar-draining-txn", Duration::from_secs(60));

        let handle = mgr
            .watch_session(
                &key,
                WatchSessionSpec {
                    session_id: "s-txn".to_owned(),
                    native_id: "11111111-1111-4111-8111-111111111111".to_owned(),
                    cli: "claude".to_owned(),
                    transcript_path: Some("/tmp/s.jsonl".to_owned()),
                    last_committed_offset: 0,
                    last_inode: 0,
                },
                WakePolicy::AllowWake(WakeReason::UserSendOrCreate),
            )
            .await
            .expect("watch_session ok");

        // 开启跨步事务 sdk_prepare（归属实例 1）
        let prep = handle
            .control(
                json!({"subtype": "sdk_prepare", "uuid": "u1"}),
                Duration::from_secs(3),
            )
            .await
            .expect("sdk_prepare ok");
        assert_eq!(prep["instance"], 1);

        // 触发 Draining：因存在未闭环跨步事务，实例 1 保持 Draining 等待闭环
        let drain_task = mgr
            .trigger_drain_for_test(&key, Duration::from_secs(5))
            .await
            .expect("trigger drain");
        assert_eq!(mgr.state_of(&key).await, SidecarState::Draining);

        // Draining 期间新到达的 ActiveForeground 请求必须排队等待新实例（实例 2）
        let fg_mgr = Arc::clone(&mgr);
        let fg_key = key.clone();
        let fg_task = tokio::spawn(async move {
            fg_mgr
                .claude_op(
                    &fg_key,
                    false,
                    "claude",
                    json!({"subtype": "read_history"}),
                    LeaseKind::ActiveForeground,
                    WakePolicy::AllowWake(WakeReason::UserExplicitWorkspaceRead),
                    Duration::from_secs(5),
                )
                .await
        });

        // Draining 期间 PassivePiggyback 直接跳过不阻塞
        let passive_err = mgr
            .claude_op(
                &key,
                true,
                "claude",
                json!({"subtype": "discover"}),
                LeaseKind::PassivePiggyback,
                WakePolicy::RequireRunning,
                Duration::from_secs(2),
            )
            .await
            .expect_err("Draining 期 PassivePiggyback 必须跳过");
        assert!(passive_err.is_cold_passive_skipped());

        // 给新前台请求 40ms 确认其确实排队未抢跑
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(
            !fg_task.is_finished(),
            "新前台请求在 Draining 完成前不得抢跑"
        );

        // 放行在途跨步事务收尾 sdk_delivered（必须仍在实例 1 上完成闭环！）
        let deliv = handle
            .control(
                json!({"subtype": "sdk_delivered", "uuid": "u1"}),
                Duration::from_secs(3),
            )
            .await
            .expect("Draining 期 sdk_delivered 必须放行闭环");
        assert_eq!(deliv["instance"], 1);

        // 事务闭环后 Draining 立即完成，排队的前台请求拉起实例 2 成功返回！
        drain_task.await.expect("drain finished");
        let fg_val = fg_task
            .await
            .expect("fg join")
            .expect("queued foreground ok");
        assert_eq!(fg_val["instance"], 2);
        assert_eq!(ctrl.spawn_count.load(Ordering::Acquire), 2);
        handle.unwatch().await;
        mgr.shutdown_all().await;
    }

    #[tokio::test]
    async fn crash_reconnects_with_backoff_and_reattaches_watch_at_committed_offset() {
        let (_run_guard, ctrl, mgr, key) =
            make_mock_manager_fixture("opt046-sidecar-crash-reconnect", Duration::from_secs(60));

        let mut handle = mgr
            .watch_session(
                &key,
                WatchSessionSpec {
                    session_id: "s-crash".to_owned(),
                    native_id: "22222222-2222-4222-8222-222222222222".to_owned(),
                    cli: "claude".to_owned(),
                    transcript_path: Some("/tmp/crash.jsonl".to_owned()),
                    last_committed_offset: 0,
                    last_inode: 0,
                },
                WakePolicy::AllowWake(WakeReason::UserSendOrCreate),
            )
            .await
            .expect("initial watch ok");

        let first_ev = tokio::time::timeout(Duration::from_secs(2), handle.recv_event())
            .await
            .expect("first ev timeout")
            .expect("first ev some");
        assert_eq!(first_ev.event_type, "shared_snapshot");
        assert_eq!(first_ev.payload["instance"], 1);
        handle.update_committed_progress(512, 9988);

        // 注入 Sidecar 意外崩溃：自动退避重连实例 2 并以 (offset=512, inode=9988) 重挂 WatchSession！
        ctrl.crash_latest();
        let resumed_ev = tokio::time::timeout(Duration::from_secs(3), handle.recv_event())
            .await
            .expect("resumed ev timeout")
            .expect("resumed ev some");
        assert_eq!(resumed_ev.event_type, "shared_delta");
        assert_eq!(resumed_ev.payload["instance"], 2);
        assert_eq!(resumed_ev.payload["resumedFrom"], 512);

        let watch_reqs = lock_sync(&ctrl.watch_requests).clone();
        assert_eq!(watch_reqs.len(), 2);
        assert_eq!(watch_reqs[1]["last_committed_offset"], 512);
        assert_eq!(watch_reqs[1]["last_inode"], 9988);

        // 验证 60s 内最多重连 3 次（第 2、3 次崩溃重连，第 4 次触及上限停止重连）
        ctrl.crash_latest();
        let ev3 = tokio::time::timeout(Duration::from_secs(3), handle.recv_event())
            .await
            .expect("ev3 timeout")
            .expect("ev3 some");
        assert_eq!(ev3.payload["instance"], 3);

        ctrl.crash_latest();
        let ev4 = tokio::time::timeout(Duration::from_secs(3), handle.recv_event())
            .await
            .expect("ev4 timeout")
            .expect("ev4 some");
        assert_eq!(ev4.payload["instance"], 4);

        // 第 4 次崩溃（60s 窗口内已满 3 次重连上限）不再自动重连
        ctrl.crash_latest();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(ctrl.spawn_count.load(Ordering::Acquire), 4);

        handle.unwatch().await;
        mgr.shutdown_all().await;
    }

    #[tokio::test]
    async fn watch_handle_drop_cleans_up_with_and_without_tokio_runtime() {
        let (_run_guard, ctrl, mgr, key) =
            make_mock_manager_fixture("opt046-sidecar-drop-safety", Duration::from_secs(60));

        // 1) 在 Tokio Runtime 内直接 Drop 句柄
        let h1 = mgr
            .watch_session(
                &key,
                WatchSessionSpec {
                    session_id: "s-drop-rt".to_owned(),
                    native_id: "33333333-3333-4333-8333-333333333333".to_owned(),
                    cli: "claude".to_owned(),
                    transcript_path: None,
                    last_committed_offset: 0,
                    last_inode: 0,
                },
                WakePolicy::AllowWake(WakeReason::UserSendOrCreate),
            )
            .await
            .expect("watch h1");
        drop(h1);

        // 2) 在完全没有 Tokio Runtime 的独立 OS 线程上 Drop 句柄（绝不 panic 且发送 UnwatchSession）
        let h2 = mgr
            .watch_session(
                &key,
                WatchSessionSpec {
                    session_id: "s-drop-nort".to_owned(),
                    native_id: "44444444-4444-4444-8444-444444444444".to_owned(),
                    cli: "claude".to_owned(),
                    transcript_path: None,
                    last_committed_offset: 0,
                    last_inode: 0,
                },
                WakePolicy::AllowWake(WakeReason::UserSendOrCreate),
            )
            .await
            .expect("watch h2");
        std::thread::spawn(move || {
            drop(h2);
        })
        .join()
        .expect("无 Tokio Runtime 线程 Drop 句柄绝不能 panic");

        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && lock_sync(&ctrl.unwatch_requests).len() < 2 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            lock_sync(&ctrl.unwatch_requests).len(),
            2,
            "有/无 Tokio Runtime 两种 Drop 路径都必须送达 UnwatchSession"
        );
        mgr.shutdown_all().await;
    }

    #[tokio::test]
    async fn exec_isolated_sha_cache_and_structured_file_error_mapping() {
        let (_run_guard, ctrl, mgr, key) =
            make_mock_manager_fixture("opt046-sidecar-exec-errors", Duration::from_secs(60));

        let req = ExecIsolatedRequest {
            label: "demo.py",
            sha: "sha-demo-1",
            script_source: "print('hi')",
            args: &["a"],
            stdin_bytes: b"{}",
            cwd: None,
            use_login_env: true,
            timeout: Duration::from_secs(5),
            max_stdout_bytes: 1024,
            max_stderr_bytes: 1024,
        };
        let r1 = mgr
            .exec_isolated(
                &key,
                req,
                LeaseKind::ActiveForeground,
                WakePolicy::AllowWake(WakeReason::UserExplicitWorkspaceRead),
            )
            .await
            .expect("first exec");
        assert_eq!(r1.exit_code, 0);
        assert_eq!(r1.stdout, b"inst=1;sha=sha-demo-1");

        // 热调用命中 SHA 缓存，不再重传源码
        let r2 = mgr
            .exec_isolated(
                &key,
                req,
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
            )
            .await
            .expect("hot exec");
        assert_eq!(r2.stdout, b"inst=1;sha=sha-demo-1");
        assert_eq!(ctrl.script_cache_misses.load(Ordering::Acquire), 0);

        // 溢出返回结构化 StdoutLimitExceeded
        let over_err = mgr
            .exec_isolated(
                &key,
                ExecIsolatedRequest {
                    sha: "sha-over",
                    script_source: "OVERFLOW",
                    ..req
                },
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
            )
            .await
            .expect_err("overflow must fail");
        assert!(matches!(
            over_err,
            SidecarError::StdoutLimitExceeded { limit: 1024 }
        ));

        // 文本文件结构化错误映射（403 ESYMLINK / 422 EENCODING / 409 ECONFLICT）
        let sym_err = mgr
            .read_text_file(
                &key,
                ReadTextFileRequest {
                    path: "/home/test/symlink.md",
                    max_bytes: 4096,
                    reject_symlink: true,
                    timeout: Duration::from_secs(3),
                },
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
            )
            .await
            .expect_err("symlink 403");
        assert!(matches!(
            sym_err,
            SidecarError::Forbidden { ref code, .. } if code == "ESYMLINK"
        ));

        let enc_err = mgr
            .read_text_file(
                &key,
                ReadTextFileRequest {
                    path: "/home/test/bad_utf8.md",
                    max_bytes: 4096,
                    reject_symlink: true,
                    timeout: Duration::from_secs(3),
                },
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
            )
            .await
            .expect_err("encoding 422");
        assert!(matches!(
            enc_err,
            SidecarError::InvalidEncoding { ref code, .. } if code == "EENCODING"
        ));

        let conflict_err = mgr
            .atomic_write_text_file(
                &key,
                AtomicWriteTextFileRequest {
                    path: "/home/test/CLAUDE.md".to_owned(),
                    content: "new".to_owned(),
                    expected_revision: Some("stale".to_owned()),
                    create_parents: false,
                    default_mode: 0o640,
                    reject_symlink: true,
                },
                WakePolicy::RequireRunning,
                Duration::from_secs(3),
            )
            .await
            .expect_err("conflict 409");
        assert!(matches!(
            conflict_err,
            SidecarError::Conflict { ref code, .. } if code == "ECONFLICT"
        ));

        let ok_write = mgr
            .atomic_write_text_file(
                &key,
                AtomicWriteTextFileRequest {
                    path: "/home/test/CLAUDE.md".to_owned(),
                    content: "new".to_owned(),
                    expected_revision: Some("rev1".to_owned()),
                    create_parents: false,
                    default_mode: 0o640,
                    reject_symlink: true,
                },
                WakePolicy::RequireRunning,
                Duration::from_secs(3),
            )
            .await
            .expect("write ok");
        assert_eq!(ok_write.mode, 0o640);
        assert_eq!(ok_write.revision, "rev2");

        // 模拟远端缓存驱逐返回 need_code=true 时自动补传源码成功
        let evict_req = ExecIsolatedRequest {
            sha: "sha-evict-once",
            ..req
        };
        let e1 = mgr
            .exec_isolated(
                &key,
                evict_req,
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
            )
            .await
            .expect("first evict exec");
        assert_eq!(e1.stdout, b"inst=1;sha=sha-evict-once");
        let e2 = mgr
            .exec_isolated(
                &key,
                evict_req,
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
            )
            .await
            .expect("need_code resend must succeed");
        assert_eq!(e2.stdout, b"inst=1;sha=sha-evict-once");
        assert_eq!(ctrl.script_cache_misses.load(Ordering::Acquire), 1);

        mgr.shutdown_all().await;
    }

    #[tokio::test]
    async fn manager_public_facade_blocks_stopped_and_cold_passive_without_wake() {
        let distro = "opt046-sidecar-facade-stopped";
        let _stop_guard = override_wsl_running_for_test(distro, false);
        let manager = super::super::WslSidecarManager::new_for_test(Duration::from_secs(60));
        let key = SidecarKey::new(distro, "elves-test");
        assert_eq!(manager.state_of(&key).await, SidecarState::Cold);
        assert_eq!(manager.active_sidecar_count().await, 0);
        assert!(manager.stats(&key).await.unwrap().is_none());

        let err = manager
            .read_text_file(
                &key,
                ReadTextFileRequest {
                    path: "/home/elves-test/.claude/CLAUDE.md",
                    max_bytes: 131_072,
                    reject_symlink: true,
                    timeout: Duration::from_secs(3),
                },
                LeaseKind::PassivePiggyback,
                WakePolicy::RequireRunning,
            )
            .await
            .expect_err("Stopped WSL 必须拦截");
        assert!(err.is_wsl_stopped());
        manager.shutdown_all().await;
    }

    /// 实机集成探针：经真实 `wsl-elves-us`（`elves-test`）验证 `WslSidecarManager` 完整端到端往返、
    /// `0o640` 权限保真、软链 `403`、单 `inotify` fd 及优雅退出 `stage4_forced_kills == 0`。
    #[ignore = "实机 wsl-elves-us 端到端 WslSidecar 集成探针，显式通过 -- --ignored 运行"]
    #[tokio::test]
    async fn opt046_live_wsl_sidecar_end_to_end_probe() {
        let _metrics_guard = crate::wsl_gateway::stage_metrics_test_lock().lock().await;
        let before = crate::wsl_gateway::metrics_snapshot();
        let manager = super::super::WslSidecarManager::new_for_test(Duration::from_secs(30));
        let key = SidecarKey::new("wsl-elves-us", "elves-test");

        let exec_res = manager
            .exec_isolated(
                &key,
                ExecIsolatedRequest {
                    label: "live_probe.py",
                    sha: "live-probe-sha-1",
                    script_source: "import os, sys; print(os.getuid(), sys.stdin.read().strip())",
                    args: &[],
                    stdin_bytes: b"ok-live",
                    cwd: None,
                    use_login_env: true,
                    timeout: Duration::from_secs(10),
                    max_stdout_bytes: 4096,
                    max_stderr_bytes: 4096,
                },
                LeaseKind::ActiveForeground,
                WakePolicy::AllowWake(WakeReason::UserExplicitWorkspaceRead),
            )
            .await
            .expect("live exec_isolated 失败");
        assert_eq!(exec_res.exit_code, 0);
        let out_str = String::from_utf8(exec_res.stdout).expect("utf8");
        assert!(out_str.trim().ends_with("ok-live"));

        let stats = manager
            .stats(&key)
            .await
            .expect("stats ok")
            .expect("sidecar must be ready");
        assert_eq!(stats.inotify_fd_count, 1);
        assert!(stats.pid > 1);
        assert!(stats.zygote_pid > 1);
        assert_ne!(stats.pid, stats.zygote_pid);

        // 在 /tmp 下验证原生文件 0o640 权限保真并清理
        let test_path = format!(
            "/tmp/elves-opt046-live-{}.md",
            uuid::Uuid::new_v4().simple()
        );
        let r0 = manager
            .read_text_file(
                &key,
                ReadTextFileRequest {
                    path: &test_path,
                    max_bytes: 131_072,
                    reject_symlink: true,
                    timeout: Duration::from_secs(5),
                },
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
            )
            .await
            .expect("read nonexistent");
        assert!(!r0.exists);

        let w1 = manager
            .atomic_write_text_file(
                &key,
                AtomicWriteTextFileRequest {
                    path: test_path.clone(),
                    content: "# live-v1\n".to_owned(),
                    expected_revision: Some(r0.revision),
                    create_parents: false,
                    default_mode: 0o640,
                    reject_symlink: true,
                },
                WakePolicy::RequireRunning,
                Duration::from_secs(5),
            )
            .await
            .expect("write v1");
        assert_eq!(w1.mode, 0o640);

        let w2 = manager
            .atomic_write_text_file(
                &key,
                AtomicWriteTextFileRequest {
                    path: test_path.clone(),
                    content: "# live-v2\n".to_owned(),
                    expected_revision: Some(w1.revision),
                    create_parents: false,
                    default_mode: 0o644,
                    reject_symlink: true,
                },
                WakePolicy::RequireRunning,
                Duration::from_secs(5),
            )
            .await
            .expect("write v2");
        assert_eq!(w2.mode, 0o640);
        assert_eq!((w2.uid, w2.gid), (w1.uid, w1.gid));

        // 清理 /tmp 临时测试文件
        let _ = manager
            .exec_isolated(
                &key,
                ExecIsolatedRequest {
                    label: "cleanup.py",
                    sha: "live-cleanup-sha",
                    script_source: "import os, sys\ntry:\n    os.unlink(sys.argv[1])\nexcept FileNotFoundError:\n    pass\n",
                    args: &[&test_path],
                    stdin_bytes: b"",
                    cwd: None,
                    use_login_env: false,
                    timeout: Duration::from_secs(5),
                    max_stdout_bytes: 1024,
                    max_stderr_bytes: 1024,
                },
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
            )
            .await;

        manager.shutdown_all().await;
        assert_eq!(manager.active_sidecar_count().await, 0);
        assert_eq!(manager.state_of(&key).await, SidecarState::Cold);

        let after = crate::wsl_gateway::metrics_snapshot();
        assert_eq!(
            after.stage4_forced_kills, before.stage4_forced_kills,
            "真实 WSL Sidecar 优雅退出后 stage4_forced_kills 必须恒为 0"
        );
    }

    /// 实机验收探针（A2-3 / A2-5 / A2-6 / A2-8）：
    /// 1) 并发跑发现 + 3 订阅 + ExecIsolated + ReadTextFile：断言单 `(wsl-elves-us, elves-test)` 恒为 1 Sidecar、
    ///    `inotify_fd_count == 1`、`VmRSS < 96 MiB`；
    /// 2) 取消订阅后在短 `idle_ttl` 窗口内持续发 `PassivePiggyback`，断言绝不续命并自然排空至 `Cold`（0 进程）；
    /// 3) 50 轮受管 WSL Sidecar / 子进程 + 并发 `spawn_hidden_detached(breakaway)` 优雅退出压测，
    ///    断言 `stage4_forced_kills == 0` 且 Stage 1 EOF 中位耗时 `< 200ms`。
    #[ignore = "实机 wsl-elves-us 阶段 2 多路复用/归零/50轮零孤儿压测探针，显式运行"]
    #[tokio::test]
    async fn opt046_live_stage2_multiplex_and_50_round_zero_orphan_probe() {
        let _metrics_guard = crate::wsl_gateway::stage_metrics_test_lock().lock().await;
        let before = crate::wsl_gateway::metrics_snapshot();
        let key = SidecarKey::new("wsl-elves-us", "elves-test");

        // 1) 多路复用 + 单 inotify fd + Scale-to-Zero（idle_ttl = 1.5s）
        let mgr = super::super::WslSidecarManager::new_for_test(Duration::from_millis(1500));
        let mk_watch = |n: u8| WatchSessionSpec {
            session_id: format!("live-m{n}"),
            native_id: format!("11111111-1111-4111-8111-11111111100{n}"),
            cli: "claude".into(),
            transcript_path: None,
            last_committed_offset: 0,
            last_inode: 0,
        };
        let (w1, w2, w3, exec_out, read_out) = tokio::join!(
            mgr.watch_session(&key, mk_watch(1), WakePolicy::RequireRunning),
            mgr.watch_session(&key, mk_watch(2), WakePolicy::RequireRunning),
            mgr.watch_session(&key, mk_watch(3), WakePolicy::RequireRunning),
            mgr.exec_isolated(
                &key,
                ExecIsolatedRequest {
                    label: "multiplex_echo.py",
                    sha: "multiplex-echo-sha",
                    script_source: "print('multiplex-ok')",
                    args: &[],
                    stdin_bytes: b"",
                    cwd: None,
                    use_login_env: false,
                    timeout: Duration::from_secs(10),
                    max_stdout_bytes: 1024,
                    max_stderr_bytes: 1024,
                },
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
            ),
            mgr.read_text_file(
                &key,
                ReadTextFileRequest {
                    path: "/tmp/elves-opt046-nonexistent-probe.md",
                    max_bytes: 4096,
                    reject_symlink: true,
                    timeout: Duration::from_secs(5),
                },
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
            ),
        );
        let h1 = w1.expect("watch 1");
        let h2 = w2.expect("watch 2");
        let h3 = w3.expect("watch 3");
        assert_eq!(exec_out.expect("exec").exit_code, 0);
        assert!(!read_out.expect("read").exists);
        assert_eq!(mgr.active_sidecar_count().await, 1);

        let stats = mgr.stats(&key).await.expect("stats").expect("ready");
        assert_eq!(
            stats.inotify_fd_count, 1,
            "单 Sidecar inotify fd 必须恒为 1"
        );
        assert_eq!(stats.active_watches, 3);
        assert!(
            stats.vm_rss_bytes < 96 * 1024 * 1024,
            "VmRSS 应低于 96 MiB，实得 {} B",
            stats.vm_rss_bytes
        );
        eprintln!(
            "LIVE_MULTIPLEX pid={} zygote_pid={} inotify_fd={} watches={} vm_rss_mib={:.2}",
            stats.pid,
            stats.zygote_pid,
            stats.inotify_fd_count,
            stats.active_watches,
            stats.vm_rss_bytes as f64 / (1024.0 * 1024.0)
        );

        h1.unwatch().await;
        h2.unwatch().await;
        h3.unwatch().await;

        // 在 idle_ttl(1.5s) 内持续发送 PassivePiggyback，验证不续命并自动排空至 Cold (0 进程)
        let wait_deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < wait_deadline && mgr.state_of(&key).await != SidecarState::Cold {
            let _ = mgr
                .read_text_file(
                    &key,
                    ReadTextFileRequest {
                        path: "/tmp/elves-opt046-nonexistent-probe.md",
                        max_bytes: 4096,
                        reject_symlink: true,
                        timeout: Duration::from_secs(2),
                    },
                    LeaseKind::PassivePiggyback,
                    WakePolicy::RequireRunning,
                )
                .await;
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        assert_eq!(
            mgr.state_of(&key).await,
            SidecarState::Cold,
            "持续 PassivePiggyback 不得阻止真实 Sidecar 排空归零"
        );
        assert_eq!(mgr.active_sidecar_count().await, 0);

        // 2) 50 轮受管 WSL 子进程 + 并发 breakaway 优雅退出压测（A2-6）
        let mut stage1_ms: Vec<u128> = Vec::with_capacity(50);
        let bootstrap = crate::wsl_python::build_stdin_bootstrap("opt046_50r_probe.py");
        let header = crate::wsl_python::encode_script_header(
            "import sys\nprint('OK', flush=True)\nsys.stdin.read()\n",
        );
        for round in 0..50usize {
            use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
            let mut sup = crate::wsl_gateway::SupervisedWslChild::spawn_wsl(
                key.to_wsl_target(),
                WakePolicy::RequireRunning,
                |cmd| {
                    cmd.args(["--exec", "python3", "-I", "-u", "-c", &bootstrap]);
                },
            )
            .await
            .unwrap_or_else(|e| panic!("round {round} spawn 失败: {e}"));
            let stdin = sup.stdin_mut().expect("stdin");
            stdin.write_all(&header).await.expect("write");
            stdin.flush().await.expect("flush");
            let stdout = sup.take_stdout().expect("stdout");
            let mut line = String::new();
            tokio::time::timeout(
                Duration::from_secs(10),
                tokio::io::BufReader::new(stdout).read_line(&mut line),
            )
            .await
            .expect("ready timeout")
            .expect("ready io");
            assert!(line.contains("OK"));

            // 每 5 轮并发创建一个 Windows breakaway 短子进程验证句柄不串扰 stdin EOF
            let detached_guard = if cfg!(windows) && round % 5 == 0 {
                let mut bg = elves_core::process::hidden_command("cmd.exe");
                bg.args(["/c", "exit", "0"]);
                elves_core::process::spawn_hidden_detached(
                    &bg,
                    elves_core::process::DetachedSpawnOptions {
                        stdin: elves_core::process::IsolatedStdio::Null,
                        stdout: elves_core::process::IsolatedStdio::Null,
                        stderr: elves_core::process::IsolatedStdio::Null,
                        breakaway: true,
                        kill_on_drop: false,
                    },
                )
                .ok()
            } else {
                None
            };

            let t0 = Instant::now();
            let stage = sup.graceful_shutdown().await;
            let elapsed = t0.elapsed();
            if let Some(mut det) = detached_guard {
                let _ = det.wait();
            }
            assert_eq!(
                stage,
                crate::wsl_gateway::ShutdownStage::Stage1Eof,
                "round {round} 必须经 Stage 1 EOF 优雅退出"
            );
            stage1_ms.push(elapsed.as_millis());
        }
        stage1_ms.sort_unstable();
        let median_ms = stage1_ms[stage1_ms.len() / 2];
        let max_ms = *stage1_ms.last().unwrap_or(&0);
        eprintln!("LIVE_50_ROUNDS median_ms={median_ms} max_ms={max_ms}");
        assert!(
            median_ms < 200,
            "50 轮 Stage 1 EOF 中位耗时应 < 200ms，实得 {median_ms}ms (max={max_ms}ms)"
        );

        let after = crate::wsl_gateway::metrics_snapshot();
        assert_eq!(
            after.stage4_forced_kills, before.stage4_forced_kills,
            "50 轮压测后 stage4_forced_kills 必须恒为 0"
        );
    }

    fn make_test_watch_spec(session_id: &str, native_id: &str, path: &str) -> WatchSessionSpec {
        WatchSessionSpec {
            session_id: session_id.to_owned(),
            native_id: native_id.to_owned(),
            cli: "claude".to_owned(),
            transcript_path: Some(path.to_owned()),
            last_committed_offset: 0,
            last_inode: 0,
        }
    }

    async fn mock_read_history_call(
        mgr: &Arc<SidecarManagerInner>,
        key: &SidecarKey,
        lease: LeaseKind,
        policy: WakePolicy,
    ) -> Result<Value, SidecarError> {
        mgr.claude_op(
            key,
            false,
            "claude",
            json!({"subtype": "read_history"}),
            lease,
            policy,
            Duration::from_secs(3),
        )
        .await
    }

    #[tokio::test]
    async fn opt046_d01_require_running_never_resets_gateway_or_slot_idle_clocks() {
        let distro = "opt046-sidecar-d01-clock-hygiene";
        let _run_guard = override_wsl_running_for_test(distro, true);
        let ctrl = MockServerControl::new(Duration::ZERO);
        let mgr = SidecarManagerInner::new_with_spawner_for_test(
            Duration::from_millis(180),
            Arc::new(MockSidecarSpawner { ctrl: ctrl.clone() }),
        );
        let key = SidecarKey::new(distro, "elves-test");

        crate::wsl_gateway::wake_policy::set_foreground_idle_for_test(
            distro,
            Duration::from_secs(360),
        );
        mock_read_history_call(
            &mgr,
            &key,
            LeaseKind::ActiveForeground,
            WakePolicy::RequireRunning,
        )
        .await
        .expect("Running WSL 下 RequireRunning 冷启应成功");
        assert!(
            crate::wsl_gateway::idle_duration(distro) >= Duration::from_secs(355),
            "D-01：RequireRunning 绝不得重置 wsl_gateway 5 分钟保眠空闲时钟"
        );

        let deadline = Instant::now() + Duration::from_millis(700);
        while Instant::now() < deadline && mgr.state_of(&key).await != SidecarState::Cold {
            let _ = mock_read_history_call(
                &mgr,
                &key,
                LeaseKind::PassivePiggyback,
                WakePolicy::RequireRunning,
            )
            .await;
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        assert_eq!(
            mgr.state_of(&key).await,
            SidecarState::Cold,
            "D-01：RequireRunning / PassivePiggyback 不得阻止 Sidecar 按期归零"
        );
        assert!(
            crate::wsl_gateway::idle_duration(distro) >= Duration::from_secs(355),
            "归零全过程 wsl_gateway 空闲时钟必须保持不受污染"
        );
        crate::wsl_gateway::wake_policy::clear_foreground_activity_for_test(distro);
    }

    #[tokio::test]
    async fn opt046_d05_reaper_stays_alive_when_new_foreground_races_drain_exit() {
        let (_run_guard, ctrl, mgr, key) =
            make_mock_manager_fixture("opt046-sidecar-d05-reaper", Duration::from_millis(160));
        let fg_policy = WakePolicy::AllowWake(WakeReason::UserExplicitWorkspaceRead);

        let r1 = mock_read_history_call(&mgr, &key, LeaseKind::ActiveForeground, fg_policy)
            .await
            .expect("instance 1 ok");
        assert_eq!(r1["instance"], 1);

        let drain_job = mgr
            .trigger_drain_for_test(&key, Duration::from_secs(2))
            .await
            .expect("drain started");
        let r2 = mock_read_history_call(&mgr, &key, LeaseKind::ActiveForeground, fg_policy)
            .await
            .expect("instance 2 ok");
        assert_eq!(r2["instance"], 2);
        drain_job.await.expect("drain join");

        let deadline = Instant::now() + Duration::from_millis(1200);
        while Instant::now() < deadline && mgr.state_of(&key).await != SidecarState::Cold {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(
            mgr.state_of(&key).await,
            SidecarState::Cold,
            "D-05：Draining 竞态拉起的实例 2 必须仍受 reaper 托管并按期归零"
        );
        assert_eq!(ctrl.spawn_count.load(Ordering::Acquire), 2);
    }

    #[tokio::test]
    async fn opt046_d03_r05_d08_crash_resets_txn_closes_on_exhaustion_and_unwatch_flushes_tail() {
        let (_g1, _ctrl1, mgr1, key1) =
            make_mock_manager_fixture("opt046-sidecar-d08-tail", Duration::from_secs(60));
        let mut h = mgr1
            .watch_session(
                &key1,
                make_test_watch_spec(
                    "s-tail-flush",
                    "22222222-2222-4222-8222-222222222222",
                    "/tmp/tail.jsonl",
                ),
                WakePolicy::AllowWake(WakeReason::UserSendOrCreate),
            )
            .await
            .expect("watch ok");
        let mut rx = h.take_events_rx().expect("rx");
        assert_eq!(
            rx.recv().await.expect("initial snapshot").event_type,
            "shared_snapshot"
        );

        h.unwatch().await;
        let tail = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("tail recv timeout")
            .expect("D-08：unwatch 响应前刷出的尾帧必须完整送达 events_rx");
        assert_eq!(tail.event_type, "shared_delta");
        assert_eq!(
            tail.payload["tail_meta"]["retired_usage"][0]["uuid"],
            "retired-1"
        );
        assert!(
            tokio::time::timeout(Duration::from_secs(1), rx.recv())
                .await
                .expect("close recv timeout")
                .is_none(),
            "尾帧消费完毕后 events_rx 必须闭合以通知读泵退出"
        );
        mgr1.shutdown_all().await;

        let (_g2, ctrl2, mgr2, key2) =
            make_mock_manager_fixture("opt046-sidecar-r05-exhaust", Duration::from_secs(60));
        let mut h2 = mgr2
            .watch_session(
                &key2,
                make_test_watch_spec(
                    "s-crash-txn",
                    "33333333-3333-4333-8333-333333333333",
                    "/tmp/crash.jsonl",
                ),
                WakePolicy::AllowWake(WakeReason::UserSendOrCreate),
            )
            .await
            .expect("watch2 ok");
        let mut rx2 = h2.take_events_rx().expect("rx2");
        let _ = rx2.recv().await.expect("snap2");
        let _ = h2
            .control(
                json!({"subtype": "sdk_prepare", "uuid": "u-crash"}),
                Duration::from_secs(3),
            )
            .await
            .expect("sdk_prepare ok");

        ctrl2.crash_latest();
        let reattached = tokio::time::timeout(Duration::from_secs(3), rx2.recv())
            .await
            .expect("reattach timeout")
            .expect("reattach event");
        assert_eq!(reattached.payload["instance"], 2);
        let slot = mgr2.get_existing_slot(&key2).await.expect("slot");
        assert_eq!(
            slot.active_cross_step_txns.load(Ordering::Acquire),
            0,
            "R-05：旧 Sidecar 崩溃后必须立即清零残留的 active_cross_step_txns"
        );

        for expected_inst in [3u64, 4u64] {
            ctrl2.crash_latest();
            let ev = tokio::time::timeout(Duration::from_secs(4), rx2.recv())
                .await
                .expect("reconnect recv timeout")
                .expect("reconnect event");
            assert_eq!(ev.payload["instance"], expected_inst);
        }
        ctrl2.crash_latest();
        let closed = tokio::time::timeout(Duration::from_secs(4), rx2.recv())
            .await
            .expect("exhausted close timeout");
        assert!(
            closed.is_none(),
            "D-03：60s 内 3 次重连耗尽后必须关闭 events_tx 通知上层清理失效订阅"
        );
        mgr2.shutdown_all().await;

        // 3) Helium N-03：unwatch() future 在等待 UnwatchSession RPC 期间被取消/丢弃，
        //    Drop 仍必须执行 detach_subscription_local 彻底清理 slot.subscriptions 不阻滞归零。
        let (_g3, _ctrl3, mgr3, key3) =
            make_mock_manager_fixture("opt046-sidecar-n03-cancel", Duration::from_millis(160));
        let h3 = mgr3
            .watch_session(
                &key3,
                make_test_watch_spec(
                    "s-cancel-unwatch",
                    "44444444-4444-4444-8444-444444444444",
                    "/tmp/cancel.jsonl",
                ),
                WakePolicy::AllowWake(WakeReason::UserSendOrCreate),
            )
            .await
            .expect("watch3 ok");
        {
            // 构造 unwatch future 后未 poll 完成即丢弃（模拟 tokio::select! / timeout 取消）
            let _cancelled = Box::pin(h3.unwatch());
        }
        let slot3 = mgr3.get_existing_slot(&key3).await.expect("slot3");
        assert!(
            lock_sync(&slot3.subscriptions).is_empty(),
            "Helium N-03：unwatch future 被取消后 Drop 必须清理 slot.subscriptions"
        );
        mgr3.shutdown_all().await;

        // 4) Helium F-04：重连期间新连接（instance=2）在 initialize 阶段二次崩溃，
        //    必须自动续接下一轮重连至 instance=3 而绝不滞留 Cold 僵尸订阅。
        let (_g4, ctrl4, mgr4, key4) =
            make_mock_manager_fixture("opt046-sidecar-f04-mid-crash", Duration::from_secs(60));
        let mut h4 = mgr4
            .watch_session(
                &key4,
                make_test_watch_spec(
                    "s-f04-mid-crash",
                    "55555555-5555-4555-8555-555555555555",
                    "/tmp/f04.jsonl",
                ),
                WakePolicy::AllowWake(WakeReason::UserSendOrCreate),
            )
            .await
            .expect("watch4 ok");
        let mut rx4 = h4.take_events_rx().expect("rx4");
        let _ = rx4.recv().await.expect("snap4");
        let _ = h4
            .control(
                json!({"subtype": "initialize", "crash_on_inst2": true}),
                Duration::from_secs(3),
            )
            .await
            .expect("init4 ok");
        ctrl4.crash_latest();
        let mut got_inst3 = false;
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok(Some(ev)) = tokio::time::timeout(Duration::from_secs(2), rx4.recv()).await
                && ev.payload["instance"] == 3
            {
                got_inst3 = true;
                break;
            }
        }
        assert!(
            got_inst3,
            "Helium F-04：重连中途 instance=2 崩溃必须继续重连恢复到 instance=3，绝不能残留僵尸订阅"
        );
        assert_eq!(mgr4.state_of(&key4).await, SidecarState::Ready);

        // 5) Helium F-05：sdk_prepare 返回 Ok 瞬间旧连接崩溃，不得将死连接幽灵计数累加到新连接阻滞归零。
        let _ = h4
            .control(
                json!({"subtype": "sdk_prepare", "uuid": "u-f05", "crash_after_ok": true}),
                Duration::from_secs(3),
            )
            .await;
        let ev4 = tokio::time::timeout(Duration::from_secs(4), rx4.recv())
            .await
            .expect("f05 reattach timeout")
            .expect("f05 reattach event");
        assert_eq!(ev4.payload["instance"], 4);
        let slot4 = mgr4.get_existing_slot(&key4).await.expect("slot4");
        assert_eq!(
            slot4.active_cross_step_txns.load(Ordering::Acquire),
            0,
            "Helium F-05：sdk_prepare 响应瞬间崩溃后，新连接 active_cross_step_txns 必须为 0"
        );
        h4.unwatch().await;
        mgr4.shutdown_all().await;
    }

    #[tokio::test]
    async fn opt046_must1_oversized_frame_isolated_keeps_shared_conn_and_siblings_alive() {
        let (_g, ctrl, mgr, key) =
            make_mock_manager_fixture("opt046-must1-frame-isolate", Duration::from_secs(60));
        let mut h_giant = mgr
            .watch_session(
                &key,
                make_test_watch_spec(
                    "s-must1-giant",
                    "88888888-8888-4888-8888-888888888881",
                    "/tmp/giant.jsonl",
                ),
                WakePolicy::AllowWake(WakeReason::UserSendOrCreate),
            )
            .await
            .expect("watch giant ok");
        let mut rx_giant = h_giant.take_events_rx().expect("rx giant");
        let _ = rx_giant.recv().await.expect("giant snap");

        let mut h_sib = mgr
            .watch_session(
                &key,
                make_test_watch_spec(
                    "s-must1-sib",
                    "88888888-8888-4888-8888-888888888882",
                    "/tmp/sib.jsonl",
                ),
                WakePolicy::AllowWake(WakeReason::UserSendOrCreate),
            )
            .await
            .expect("watch sib ok");
        let mut rx_sib = h_sib.take_events_rx().expect("rx sib");
        let _ = rx_sib.recv().await.expect("sib snap");
        assert_eq!(ctrl.spawn_count.load(Ordering::Acquire), 1);

        // 1) 超限响应映射为确定 PayloadTooLarge，绝不冲断共享连接
        let oversized_err = mgr
            .exec_isolated(
                &key,
                ExecIsolatedRequest {
                    label: "must1-oversized-resp",
                    sha: "sha-big",
                    script_source: "print('x')",
                    args: &[],
                    stdin_bytes: b"",
                    cwd: None,
                    use_login_env: false,
                    timeout: Duration::from_secs(3),
                    max_stdout_bytes: 1024,
                    max_stderr_bytes: 1024,
                },
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
            )
            .await
            .expect_err("超限响应必须返回 PayloadTooLarge");
        assert!(matches!(
            oversized_err,
            SidecarError::PayloadTooLarge { ref code, .. } if code == "ETOOLARGE"
        ));

        // 2) 单超大会话触发 shared_frame_too_large 隔离事件后，健康兄弟会话与并发 RPC 在同一 Sidecar 实例上继续存活
        let _ = h_giant
            .control(
                json!({"subtype": "must1_trigger_oversized_event"}),
                Duration::from_secs(3),
            )
            .await
            .expect("trigger oversized event ok");
        let giant_ev = tokio::time::timeout(Duration::from_secs(3), rx_giant.recv())
            .await
            .expect("giant recv")
            .expect("giant ev");
        assert_eq!(giant_ev.event_type, "shared_frame_too_large");

        let _ = h_sib
            .control(
                json!({"subtype": "must1_emit_sibling_delta"}),
                Duration::from_secs(3),
            )
            .await
            .expect("sibling control ok");
        let sib_ev = tokio::time::timeout(Duration::from_secs(3), rx_sib.recv())
            .await
            .expect("sib recv")
            .expect("sib ev");
        assert_eq!(sib_ev.event_type, "shared_delta");
        assert_eq!(sib_ev.payload["instance"], 1);
        assert_eq!(
            ctrl.spawn_count.load(Ordering::Acquire),
            1,
            "MUST-1：超限隔离期间共享 Sidecar 绝不重连换代"
        );

        h_giant.unwatch().await;
        h_sib.unwatch().await;
        mgr.shutdown_all().await;
    }

    #[tokio::test]
    async fn opt046_must5_idle_reaper_sets_draining_atomically_before_unlock() {
        let distro = "opt046-must5-reaper-draining";
        let _guard = override_wsl_running_for_test(distro, true);
        crate::wsl_gateway::wake_policy::set_foreground_idle_for_test(
            distro,
            Duration::from_secs(120),
        );
        let mut ctrl = MockServerControl::new(Duration::ZERO);
        ctrl.shutdown_delay = Duration::from_millis(200);
        // 设较长 idle_ttl=60s 使后台 reaper 不自动触发，由测试确定性驱动 try_claim_idle_drain_locked
        // 并在进入 drain_slot_conn 之前精确注入管道退出，100% 消除调度时序偶然性！
        let mgr = SidecarManagerInner::new_with_spawner_for_test(
            Duration::from_secs(60),
            Arc::new(MockSidecarSpawner { ctrl: ctrl.clone() }),
        );
        let key = SidecarKey::new(distro, "elves-test");
        let _ = mgr
            .claude_op(
                &key,
                false,
                "claude",
                json!({"subtype": "read_history"}),
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
                Duration::from_secs(3),
            )
            .await
            .expect("spawn ready");
        let slot = mgr.get_existing_slot(&key).await.expect("slot");
        *lock_sync(&slot.last_foreground_active_at) = Instant::now() - Duration::from_secs(120);

        let draining_conn = match try_claim_idle_drain_locked(&slot, Duration::from_secs(60)) {
            IdleDrainDecision::Drain(conn) => conn,
            _ => panic!("空闲满 120s 的槽位必须立即进入 Draining"),
        };
        assert!(
            draining_conn.draining.load(Ordering::Acquire),
            "MUST-5：try_claim_idle_drain_locked 必须在释放 lifecycle 锁前原子置位 conn.draining=true"
        );
        // 在 drain_slot_conn 尚未启动的精确窗口内让 Sidecar 管道退出，验证 run_reader_loop 见 was_draining==true
        // 绝不抢走 conn.handle，也不提前将槽位切回 Cold！
        ctrl.crash_latest();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            draining_conn.handle.lock().await.is_some(),
            "MUST-5：run_reader_loop 读到 was_draining==true 时不得抢走 conn.handle"
        );
        assert_eq!(ctrl.shutdown_calls.load(Ordering::Acquire), 0);

        let drain_slot = Arc::clone(&slot);
        let drain_task = tokio::spawn(async move {
            SidecarManagerInner::drain_slot_conn(&drain_slot, draining_conn, DRAIN_GRACE_TIMEOUT)
                .await;
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            ctrl.shutdown_completed.load(Ordering::Acquire),
            0,
            "200ms 延迟关停此时应仍在执行中"
        );
        assert_eq!(
            mgr.state_of(&key).await,
            SidecarState::Draining,
            "MUST-5：graceful_shutdown 完成前绝不可提前切回 Cold"
        );
        drain_task.await.expect("drain task");
        assert_eq!(mgr.state_of(&key).await, SidecarState::Cold);
        assert_eq!(ctrl.shutdown_completed.load(Ordering::Acquire), 1);

        // Part B（Neon MUST-FIX-3 / Helium M3）：普通崩溃 EOF 必须同步经过 Draining -> graceful_shutdown -> Cold，
        // 期间并发 shutdown_all() 严格在 conn.handle 锁上等待 graceful_shutdown 完成，绝不提前返回或破坏 Cold == 0 进程。
        let _ = mgr
            .claude_op(
                &key,
                false,
                "claude",
                json!({"subtype": "read_history"}),
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
                Duration::from_secs(3),
            )
            .await
            .expect("respawn ready");
        ctrl.crash_latest();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(
            mgr.state_of(&key).await,
            SidecarState::Draining,
            "崩溃 EOF 回收 graceful_shutdown(200ms) 未完成前绝不可提前切 Cold"
        );
        mgr.shutdown_all().await;
        assert_eq!(mgr.state_of(&key).await, SidecarState::Cold);
        assert_eq!(
            ctrl.shutdown_completed.load(Ordering::Acquire),
            2,
            "shutdown_all() 返回时崩溃实例的 graceful_shutdown 必须已 100% 完成"
        );

        // Part C（Neon MUST-FIX-R2-1）：若槽位短暂处于死 Ready（!conn.alive），acquire_connection 严禁覆写 *guard，
        // PassivePiggyback/InFlightRpc 直接拒绝且保留原 Ready 给 run_reader_loop 认领回收。
        let (_gc, _ctrlc, mgrc, keyc) = make_mock_manager_fixture(
            "opt046-must5-dead-ready-no-overwrite",
            Duration::from_secs(60),
        );
        let _ = mgrc
            .claude_op(
                &keyc,
                false,
                "claude",
                json!({"subtype": "read_history"}),
                LeaseKind::ActiveForeground,
                WakePolicy::RequireRunning,
                Duration::from_secs(3),
            )
            .await
            .expect("spawn ready c");
        let slotc = mgrc.get_existing_slot(&keyc).await.expect("slotc");
        let dead_conn = match &*lock_sync(&slotc.lifecycle) {
            SlotLifecycle::Ready { conn } => Arc::clone(conn),
            _ => panic!("expect Ready"),
        };
        dead_conn.alive.store(false, Ordering::Release);
        let passive_err = mgrc
            .acquire_connection(
                &slotc,
                LeaseKind::PassivePiggyback,
                WakePolicy::RequireRunning,
            )
            .await
            .err()
            .expect("dead ready passive must skip");
        assert!(matches!(
            passive_err,
            SidecarError::ColdPassiveSkipped { .. }
        ));
        assert!(
            matches!(&*lock_sync(&slotc.lifecycle), SlotLifecycle::Ready { conn } if conn.generation == dead_conn.generation),
            "MUST-5 / MUST-FIX-R2-1：acquire_connection 遇到死 Ready 严禁覆写 *guard 夺走 run_reader_loop 回收归属"
        );
        dead_conn.alive.store(true, Ordering::Release);
        mgrc.shutdown_all().await;
        crate::wsl_gateway::wake_policy::clear_foreground_activity_for_test(distro);
    }

    #[tokio::test]
    async fn opt046_must6_inflight_rpc_never_cold_starts_on_cold_or_after_shutdown() {
        // 1) 非关停 Cold 态（崩溃耗尽归 Cold 后）：迟到的 InFlightRpc（sdk_delivered/sdk_abandon/sdk_edit_lock_release）
        //    绝不可冷启新 Sidecar 进程！
        let (_g1, ctrl1, mgr1, key1) =
            make_mock_manager_fixture("opt046-must6-cold-inflight", Duration::from_secs(60));
        let mut h1 = mgr1
            .watch_session(
                &key1,
                make_test_watch_spec(
                    "s-must6-cold",
                    "66666666-6666-4666-8666-666666666666",
                    "/tmp/must6-cold.jsonl",
                ),
                WakePolicy::AllowWake(WakeReason::UserSendOrCreate),
            )
            .await
            .expect("watch1 ok");
        let mut rx1 = h1.take_events_rx().expect("rx1");
        let _ = rx1.recv().await.expect("snap1");
        for _ in 0..3 {
            ctrl1.crash_latest();
            let _ = tokio::time::timeout(Duration::from_secs(4), rx1.recv())
                .await
                .expect("reattach")
                .expect("event");
        }
        ctrl1.crash_latest();
        let closed = tokio::time::timeout(Duration::from_secs(4), rx1.recv())
            .await
            .expect("close wait");
        assert!(closed.is_none());
        let deadline = Instant::now() + Duration::from_secs(2);
        while mgr1.state_of(&key1).await != SidecarState::Cold && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(mgr1.state_of(&key1).await, SidecarState::Cold);
        let spawns_before_cold_inflight = ctrl1.spawn_count.load(Ordering::Acquire);

        for subtype in ["sdk_delivered", "sdk_abandon", "sdk_edit_lock_release"] {
            let err = h1
                .control(
                    json!({"subtype": subtype, "uuid": "u-late"}),
                    Duration::from_secs(2),
                )
                .await
                .expect_err("Cold 态 InFlightRpc 必须直接失败");
            assert!(
                matches!(err, SidecarError::SlotColdForInFlight { .. }),
                "Cold 态 InFlightRpc 应返回确定性 SlotColdForInFlight，实得: {err:?}"
            );
        }
        assert_eq!(
            ctrl1.spawn_count.load(Ordering::Acquire),
            spawns_before_cold_inflight,
            "MUST-6：非关停 Cold 态收到 InFlightRpc 必须 0 进程冷启"
        );
        assert_eq!(mgr1.state_of(&key1).await, SidecarState::Cold);

        // 1b) 非关停 Starting 态：迟到的 InFlightRpc 同样不等待、不冷启，直接返 SlotColdForInFlight
        let slot1 = mgr1.get_existing_slot(&key1).await.expect("slot1");
        *lock_sync(&slot1.lifecycle) = SlotLifecycle::Starting { generation: 999 };
        let err_starting = h1
            .control(
                json!({"subtype": "sdk_edit_lock_release", "rewound": false}),
                Duration::from_secs(2),
            )
            .await
            .expect_err("Starting 态 InFlightRpc 必须直接失败");
        assert!(
            matches!(err_starting, SidecarError::SlotColdForInFlight { .. }),
            "Starting 态 InFlightRpc 应返 SlotColdForInFlight，实得: {err_starting:?}"
        );
        *lock_sync(&slot1.lifecycle) = SlotLifecycle::Cold;
        mgr1.shutdown_all().await;

        // 2) shutdown_all() 归 Cold 后：迟到的 InFlightRpc 同样必须 0 进程冷启且返回 ShuttingDown！
        let (_g2, ctrl2, mgr2, key2) =
            make_mock_manager_fixture("opt046-must6-shutdown-inflight", Duration::from_secs(60));
        let h2 = mgr2
            .watch_session(
                &key2,
                make_test_watch_spec(
                    "s-must6-shut",
                    "77777777-7777-4777-8777-777777777777",
                    "/tmp/must6-shut.jsonl",
                ),
                WakePolicy::AllowWake(WakeReason::UserSendOrCreate),
            )
            .await
            .expect("watch2 ok");
        mgr2.shutdown_all().await;
        let spawns_after_shutdown = ctrl2.spawn_count.load(Ordering::Acquire);
        let err_shut = h2
            .control(
                json!({"subtype": "sdk_edit_lock_release", "rewound": false}),
                Duration::from_secs(2),
            )
            .await
            .expect_err("shutdown_all 后 InFlightRpc 必须直接失败");
        assert!(
            matches!(err_shut, SidecarError::ShuttingDown { .. }),
            "shutdown_all 后 InFlightRpc 应返 ShuttingDown，实得: {err_shut:?}"
        );
        assert_eq!(
            ctrl2.spawn_count.load(Ordering::Acquire),
            spawns_after_shutdown,
            "MUST-6：shutdown_all() 后收到 InFlightRpc 绝不可冷启新 Sidecar"
        );
        assert_eq!(mgr2.state_of(&key2).await, SidecarState::Cold);
    }
}
