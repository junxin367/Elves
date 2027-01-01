//! Antigravity 共享 `agy acp` 进程池与代际（`Active` / `Draining` / `Closing`）管理。
//!
//! 用户要求（2026-12-07 确认实施方案）：
//! - 将 Antigravity 运行时由“一会话一进程”重构为按 `(instanceId, effectiveCwd, dangerouslySkipPermissions,
//!   appDataDir, autoCompactOverride)` 分组复用的共享 `agy acp` 进程池，以消除同项目后续建会/恢复时的
//!   ~3.3s `initialize + authenticate`（拉起整套 MCP 进程树）冷启动开销，并将多会话内存占用从 ~10 GB 压缩至 ~1.5 GB；
//! - 严格不跨项目目录复用（实测 `spawn` 目录会保留在 `Active Workspaces` 并注入 `AGENTS.md`）；
//! - 严格控制单宿主并发与句柄上限：每组最多 1 个 `Active` 宿主，单宿主最多同时挂载 8 个活跃会话、累计加载 16 个
//!   历史会话后自动转 `Draining` 换代，防止 Windows 残留 `.db` 句柄无限累积；
//! - 遇到 `/rewind`、外部转录续聊、路线 2 延迟删除、未结算后台命令（4h 保护）或实例配置变更时，仅将旧宿主降级为
//!   `Draining`（绝不打断同宿主正在执行的其他会话），待活跃归零即优雅退出释放全部 `.db` 句柄并回调触发延迟补删。

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::{Notify, watch};

use super::acp::{AcpClient, EnvConfig};
use super::quota_identity;

/// 单共享 `Active` 宿主同时挂载的活跃会话上限；超过时新建同组并列进程接管新请求。
pub(super) const MAX_SESSIONS_PER_HOST: usize = 8;
/// 单实例常态空闲热待机 `Active` 宿主上限（用户确认，2026-12-28 OPT-046 决策 3B）。
/// - 与 `runtime_reclaim::ReclaimPolicy::max_per_instance`（会话级默认上限 8）区分：同项目仍可在单宿主内
///   复用挂载至多 8 个活跃会话，但跨多项目（多 `HostKey`）常态空闲热待机宿主数收紧为每实例最多 4 个；
/// - 获取同实例第 5+ 个不同 `HostKey` 宿主前或周期回收超限时，优先同步关闭同实例 `0` 会话空宿主，其次解绑
///   “全部挂载会话均非 `busy`、非 `pinned` 且安静满 30s”的最久空闲热待机宿主并关闭；
/// - 硬不变量：若现有 `>= 4` 个宿主均含 `busy`、`< 30s` 刚激活或 `pinned` 会话（含 `AGY-018` 独立附属分叉宿主），
///   必须直接放行新建宿主，严禁返回 `503` 或任何上限拒绝错误阻断真实多项目并发；待轮次结束空闲满 30s 后由
///   `runtime_reclaim` 自动收敛回 `<= 4` 个宿主，满 5 分钟后继续收敛至 `0` 个宿主。
pub(super) const MAX_IDLE_STANDBY_HOSTS_PER_INSTANCE: usize = 4;
/// 单共享宿主累计加载过的历史原生会话上限（含已 `session/close`）；达到后自动转 `Draining` 换代释放残留 `.db` 句柄。
pub(super) const MAX_LOADED_HISTORY_PER_HOST: usize = 16;
/// 宿主整树优雅退出的默认等待时长（超时强杀 `ProcessTree`）。
pub(super) const HOST_GRACEFUL_CLOSE_WAIT: Duration = Duration::from_secs(5);

/// 共享 `agy acp` 进程分组键：进程启动期写死的 6 个参数必须完全一致才允许复用同一宿主。
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct HostKey {
    pub instance_id: String,
    /// 归一化后的 CLI 可执行文件路径（避免同实例切换自定义 `agy` 路径时误复用旧进程）。
    pub executable: String,
    /// 归一化后的项目目录键（Windows 本机小写化防盘符/大小写分裂；WSL 保持原样）。
    pub cwd_key: String,
    pub dangerously_skip_permissions: bool,
    pub app_data_dir: Option<&'static str>,
    pub auto_compact_override: Option<String>,
}

impl HostKey {
    pub(super) fn new(
        config: &EnvConfig,
        effective_cwd: &str,
        dangerously_skip_permissions: bool,
        app_data_dir: Option<&'static str>,
        auto_compact_override: Option<String>,
    ) -> Self {
        let executable = if config.is_local() && cfg!(windows) {
            config.executable.trim().to_ascii_lowercase()
        } else {
            config.executable.trim().to_owned()
        };
        let cwd_key = if config.is_local() && cfg!(windows) {
            effective_cwd.trim().to_ascii_lowercase()
        } else {
            effective_cwd.trim().to_owned()
        };
        Self {
            instance_id: config.instance_id(),
            executable,
            cwd_key,
            dangerously_skip_permissions,
            app_data_dir: match app_data_dir {
                Some("antigravity-cli") | None => None,
                other => other,
            },
            auto_compact_override,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum HostState {
    /// 当前分组接收新会话与恢复会话的主宿主。
    Active,
    /// 已退场：不再接收新会话，待现有活跃会话与预占位归零后立即优雅退出。
    Draining,
    /// 正在执行优雅关闭或已退出。
    Closing,
}

#[derive(Debug)]
struct AcpHostInner {
    state: HostState,
    /// 当前挂载活跃会话：`native_session_id -> (thread_id, attach_token)`（附着代次令牌防 ABA 错杀）
    attached: HashMap<String, (String, u64)>,
    /// 正在该宿主上执行 `session/new | resume | load | fork` 的预占位计数，防止建连窗口被误回收。
    pending_slots: usize,
    /// 本宿主生命周期内曾加载过的所有 `native_session_id`（含已 `session/close`）。
    /// 用于：1) Windows/WSL 残留 `.db` 句柄归属反查；2) `/rewind` 与外部续聊防脏缓存；3) 满 16 个自动换代。
    loaded_history: HashSet<String>,
    /// 活跃会话与预占位同时归零的时刻；有任一活跃会话或预占位时为 `None`。
    empty_since: Option<Instant>,
    /// 本宿主仅由 `warmSession` 预热拉起且尚未挂载/加载过任何会话：
    /// 空置回收采用 `session_warm::WARM_IDLE_RECLAIM`（120 秒），一旦挂载会话即转 `false` 恢复正常 5 分钟待机。
    warm_only: bool,
    /// 本宿主冷启动时刻捕获的 Skills + MCP 目录轻量指纹（`None` 表示未登记或测试夹具未启用指纹校验）。
    skills_mcp_fingerprint: Option<String>,
    /// 本宿主处于 `Draining` 时，挂载其上的空闲会话下次发送前是否需要平滑迁移至新一代 `Active` 宿主：
    /// - 常规 `Active` 宿主因配置变更、换代或断链被降级为 `Draining` 时为 `true`；
    /// - AGY-018 独立附属分叉宿主初始即为 `Draining` 且 `migrate_on_idle = false`：不接纳其他普通新会话、
    ///   解绑后立即优雅退出，但分叉/侧边会话在其上直接发消息时无需无故拆链迁移回父宿主；
    ///   若后续因配置/指纹/认证变更被显式 `drain_host`，再转为 `true`。
    migrate_on_idle: bool,
}

/// 进程池中托管的单个共享 `agy acp` 进程宿主。
pub(super) struct AcpHost {
    pub id: u64,
    pub key: HostKey,
    pub client: Arc<AcpClient>,
    pub init: Value,
    pub auth: Value,
    pub gemini_root: Option<PathBuf>,
    pub account: Option<quota_identity::Identity>,
    /// 用于在宿主最后一次 `pending_slots` / `attached` 归零时触发自动退场关闭。
    pool: std::sync::Weak<AcpPool>,
    inner: Mutex<AcpHostInner>,
}

impl AcpHost {
    pub(super) fn state(&self) -> HostState {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).state
    }

    /// 判断挂在本宿主上的空闲会话在下次发消息前是否需要平滑迁移到新一代 `Active` 宿主。
    pub(super) fn requires_idle_migration(&self) -> bool {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.state == HostState::Closing || (g.state == HostState::Draining && g.migrate_on_idle)
    }

    pub(super) fn active_session_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .attached
            .len()
    }

    pub(super) fn is_empty(&self) -> bool {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.attached.is_empty() && g.pending_slots == 0
    }

    pub(super) fn pending_slots(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending_slots
    }

    /// 返回当前挂载在本宿主上的全部活跃会话条目 `(native_session_id, thread_id, attach_token)` 快照。
    pub(super) fn attached_entries(&self) -> Vec<(String, String, u64)> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .attached
            .iter()
            .map(|(nid, (tid, tok))| (nid.clone(), tid.clone(), *tok))
            .collect()
    }

    #[cfg(test)]
    pub(super) fn backdate_empty_since_for_test(&self, age: Duration) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.attached.is_empty() && g.pending_slots == 0 {
            g.empty_since = Some(Instant::now().checked_sub(age).unwrap_or_else(Instant::now));
        }
    }

    pub(super) fn empty_for(&self) -> Option<Duration> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.attached.is_empty() && g.pending_slots == 0 {
            g.empty_since.map(|at| at.elapsed())
        } else {
            None
        }
    }

    pub(super) fn is_warm_only(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .warm_only
    }

    pub(super) fn loaded_history_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .loaded_history
            .len()
    }

    pub(super) fn has_loaded_native(&self, native_id: &str) -> bool {
        !native_id.is_empty()
            && self
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .loaded_history
                .contains(native_id)
    }

    /// 首次登记本宿主冷启动时的 Skills + MCP 目录轻量指纹（仅在尚未登记且指纹非空时写入）。
    pub(super) fn init_skills_mcp_fingerprint_if_unset(&self, fingerprint: String) {
        if fingerprint.is_empty() {
            return;
        }
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.skills_mcp_fingerprint.is_none() {
            g.skills_mcp_fingerprint = Some(fingerprint);
        }
    }

    #[cfg(test)]
    pub(super) fn skills_mcp_fingerprint(&self) -> Option<String> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .skills_mcp_fingerprint
            .clone()
    }

    /// 核对目标 `(native_session_id, attach_token)` 是否仍为本宿主当前活跃挂载（防滞后关闭/清理 ABA 误伤重连新会话）。
    pub(super) fn has_attached_token(&self, native_session_id: &str, token: u64) -> bool {
        !native_session_id.is_empty()
            && self
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .attached
                .get(native_session_id)
                .is_some_and(|(_, cur)| *cur == token)
    }

    /// 核对指定 `native_session_id` 当前是否已在本宿主活跃挂载（不区分代次，供 fork 冲突分支避免误关同宿主活跃会话）。
    pub(super) fn has_any_attached(&self, native_session_id: &str) -> bool {
        !native_session_id.is_empty()
            && self
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .attached
                .contains_key(native_session_id)
    }

    /// 供 `PreAttachGuard` 在取消/504 清理路径于 `HostSlotReservation` 释放前原子登记临时附着槽位：
    /// 若该 `native_session_id` 尚无其他活跃挂载，写入 `(thread_id, attach_token)` 与 `loaded_history` 并清空 `empty_since`，
    /// 防止后台 `session/close` 完成前宿主提前变空或并发重试重入同宿主碰撞。
    pub(super) fn register_closing_attach(
        &self,
        native_session_id: &str,
        thread_id: &str,
        attach_token: u64,
    ) -> bool {
        if native_session_id.is_empty() {
            return false;
        }
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.attached.contains_key(native_session_id) {
            return false;
        }
        g.attached.insert(
            native_session_id.to_owned(),
            (thread_id.to_owned(), attach_token),
        );
        g.loaded_history.insert(native_session_id.to_owned());
        g.empty_since = None;
        g.warm_only = false;
        if g.state == HostState::Active && g.loaded_history.len() >= MAX_LOADED_HISTORY_PER_HOST {
            g.state = HostState::Draining;
            g.migrate_on_idle = true;
        }
        true
    }

    /// 目标 `native_id` 曾由本宿主加载、当前已不在活跃挂载表中且底层 OS 进程尚未退出（含 `Closing` 退出窗口内的残留 `.db` 句柄）。
    pub(super) fn holds_idle_native_handle(&self, native_id: &str) -> bool {
        if native_id.is_empty() || self.client.has_exited() {
            return false;
        }
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.loaded_history.contains(native_id) && !g.attached.contains_key(native_id)
    }

    /// 记录目标 `native_id` 已被本宿主触碰过（即使 `session/resume` 中途失败也可能已打开 `.db` 句柄）。
    pub(super) fn record_loaded_native(&self, native_id: &str) {
        if native_id.is_empty() {
            return;
        }
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.loaded_history.insert(native_id.to_owned());
        g.warm_only = false;
        if g.state == HostState::Active && g.loaded_history.len() >= MAX_LOADED_HISTORY_PER_HOST {
            g.state = HostState::Draining;
            g.migrate_on_idle = true;
        }
    }
}

/// 共享宿主预占位 RAII 守卫：在获得宿主至调用 `commit` 挂载会话期间持有 `pending_slots += 1`，
/// 防止建连窗口内宿主被空闲回收或 `Draining` 提前关停；若中途失败或任务取消，Drop 自动归还占位。
pub(super) struct HostSlotReservation {
    host: Arc<AcpHost>,
    committed: bool,
}

impl HostSlotReservation {
    pub(super) fn host(&self) -> &Arc<AcpHost> {
        &self.host
    }

    /// 原子提交：释放预占位并将 `(native_session_id, thread_id, attach_token)` 登记为本宿主活跃会话与历史加载集合。
    #[cfg(test)]
    pub(super) fn commit(self, native_session_id: &str, thread_id: &str) -> Arc<AcpHost> {
        self.commit_with_token(native_session_id, thread_id, 0)
    }

    pub(super) fn commit_with_token(
        mut self,
        native_session_id: &str,
        thread_id: &str,
        attach_token: u64,
    ) -> Arc<AcpHost> {
        self.committed = true;
        {
            let mut g = self.host.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.pending_slots = g.pending_slots.saturating_sub(1);
            if !native_session_id.is_empty() {
                g.attached.insert(
                    native_session_id.to_owned(),
                    (thread_id.to_owned(), attach_token),
                );
                g.loaded_history.insert(native_session_id.to_owned());
            }
            g.warm_only = false;
            g.empty_since = if g.attached.is_empty() && g.pending_slots == 0 {
                Some(Instant::now())
            } else {
                None
            };
            if g.state == HostState::Active && g.loaded_history.len() >= MAX_LOADED_HISTORY_PER_HOST
            {
                g.state = HostState::Draining;
                g.migrate_on_idle = true;
            }
        }
        self.host.clone()
    }

    /// 原子提交并返回 RAII `CommittedSessionGuard`（一并接管过渡期 `OwnedSessionLease`）：
    /// 在成功入表 `self.runtimes`（或显式移交关闭任务）前，若当前异步任务因断连/超时被取消，
    /// 守卫 Drop 会在持租约状态下按 `attach_token` 发起 `session/close` + `detach_session`，防止槽位泄漏、假 409 与 ABA 误伤。
    pub(super) fn commit_guarded(
        self,
        pool: &Arc<AcpPool>,
        native_session_id: &str,
        thread_id: &str,
        attach_token: u64,
        lease: Option<super::OwnedSessionLease>,
    ) -> (Arc<AcpHost>, CommittedSessionGuard) {
        let host = self.commit_with_token(native_session_id, thread_id, attach_token);
        let guard = CommittedSessionGuard {
            pool: pool.clone(),
            host: host.clone(),
            native_session_id: native_session_id.to_owned(),
            attach_token,
            lease,
            disarmed: false,
        };
        (host, guard)
    }
}

/// 已提交会话挂载的 RAII 清理守卫：在写入 `self.runtimes` 前接管 `OwnedSessionLease` 并兜底应对异步任务取消。
pub(super) struct CommittedSessionGuard {
    pool: Arc<AcpPool>,
    host: Arc<AcpHost>,
    native_session_id: String,
    attach_token: u64,
    lease: Option<super::OwnedSessionLease>,
    disarmed: bool,
}

impl CommittedSessionGuard {
    /// 解除取消自动回滚并交还过渡期 `OwnedSessionLease`（供调用方继续持有至 `runtimes.insert` 完成或移交关闭任务）。
    pub(super) fn disarm(&mut self) -> Option<super::OwnedSessionLease> {
        self.disarmed = true;
        self.lease.take()
    }
}

impl Drop for CommittedSessionGuard {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        self.pool.spawn_close_and_detach_session(
            self.host.clone(),
            self.native_session_id.clone(),
            self.attach_token,
            self.lease.take(),
        );
    }
}

impl Drop for HostSlotReservation {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        let unhealthy = !self.host.client.is_healthy_for_pool();
        let should_close = {
            let mut g = self.host.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.pending_slots = g.pending_slots.saturating_sub(1);
            // 若写通道已损坏或进程已断开，不再保留为 `Active` 或反复刷新 `empty_since`，
            // 直接降级 `Draining` 并在空置时立刻驱逐关闭，杜绝毒化同项目 `HostKey`。
            if unhealthy && g.state == HostState::Active {
                g.state = HostState::Draining;
                g.migrate_on_idle = true;
            } else if unhealthy {
                g.migrate_on_idle = true;
            }
            if g.attached.is_empty() && g.pending_slots == 0 {
                if !unhealthy || g.empty_since.is_none() {
                    g.empty_since = Some(Instant::now());
                }
                g.state == HostState::Draining
            } else {
                false
            }
        };
        if should_close && let Some(pool) = self.host.pool.upgrade() {
            pool.spawn_close_host_if_empty(
                self.host.clone(),
                HOST_GRACEFUL_CLOSE_WAIT,
                if unhealthy {
                    "unhealthy_reservation_drop"
                } else {
                    "reservation_drop"
                },
            );
        }
    }
}

/// 已经完成 `spawn_multiplexed + initialize + authenticate` 的待接纳新宿主物料（供 `/rewind` 并行预热直接接棒）。
pub(super) struct ReadyHostBundle {
    pub key: HostKey,
    pub client: Arc<AcpClient>,
    pub init: Value,
    pub auth: Value,
    pub gemini_root: Option<PathBuf>,
    pub account: Option<quota_identity::Identity>,
}

/// 删除预检时检查所有握有目标 `native_ids` 句柄的宿主状态结果。
pub(super) enum DeletionHostDisposition {
    /// 无存活宿主握有句柄，或握有句柄的宿主全部已空闲并完成优雅退出释放 `.db` 句柄，可直接走同步删盘。
    ReadyForSyncDelete,
    /// 至少存在 1 个握有目标 `.db` 句柄的宿主仍有其他活跃会话运行中（Windows 下无法直接 `unlink`），需结合 PID 判定走路线 2。
    HeldByBusyHosts(Vec<Arc<AcpHost>>),
}

struct StartingEntry {
    /// 使用带状态的 `watch::Receiver<bool>` 替代 `Notify::notify_waiters()`，
    /// 彻底杜绝 leader 在 waiter 释放 `starting` 锁与 poll 之间的唤醒丢失永久死锁。
    done_rx: watch::Receiver<bool>,
    #[cfg(test)]
    waiters_tx: watch::Sender<usize>,
}

/// 同 `HostKey` 冷启动 singleflight 的 RAII leader 守卫，供会话挂载与宿主预热共用。
struct StartingGuard {
    pool: Arc<AcpPool>,
    key: HostKey,
    done_tx: watch::Sender<bool>,
}

impl Drop for StartingGuard {
    fn drop(&mut self) {
        self.pool
            .starting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.key);
        let _ = self.done_tx.send(true);
    }
}

/// `AcpPool::warm_host_if_absent` 返回的宿主预热结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WarmHostResult {
    /// 本次预热新冷启并注册了一个 `warm_only` 共享宿主。
    Warmed,
    /// 同分组已存在健康可复用宿主（空置时已刷新 `empty_since` 续期）。
    AlreadyWarm,
}

/// 全局 Antigravity 共享 `agy acp` 进程池。
pub(super) struct AcpPool {
    next_host_id: AtomicU64,
    hosts: Mutex<Vec<Arc<AcpHost>>>,
    /// 按 `HostKey` 做并发冷启动 singleflight，避免同项目连续点击两次建会同时拉起两棵 1.3 GB 进程树。
    starting: Mutex<HashMap<HostKey, StartingEntry>>,
    /// 任一共享宿主进程真正退出（释放 OS 文件句柄与更新租约）后立即唤醒订阅者（驱动路线 2 延迟补删）。
    on_host_exited: Arc<Notify>,
}

impl AcpPool {
    pub(super) fn new(on_host_exited: Arc<Notify>) -> Arc<Self> {
        Arc::new(Self {
            next_host_id: AtomicU64::new(1),
            hosts: Mutex::new(Vec::new()),
            starting: Mutex::new(HashMap::new()),
            on_host_exited,
        })
    }

    fn cleanup_dead_hosts_locked(hosts: &mut Vec<Arc<AcpHost>>) {
        // 仅在底层 OS 进程真正退出（`has_exited() == true`，OS 文件句柄已释放）后才从池中移除，
        // 保证 `Closing` 退出窗口内 PID/环境变量豁免、删除与 `/rewind` 等待逻辑仍能精确观测到该宿主。
        hosts.retain(|h| !h.client.has_exited());
    }

    fn build_host_entry(
        self: &Arc<Self>,
        bundle: ReadyHostBundle,
        reserve_slot: bool,
        warm_only: bool,
        skills_mcp_fingerprint: Option<String>,
    ) -> Arc<AcpHost> {
        self.build_host_entry_with_state(
            bundle,
            reserve_slot,
            warm_only,
            skills_mcp_fingerprint,
            HostState::Active,
        )
    }

    fn build_host_entry_with_state(
        self: &Arc<Self>,
        bundle: ReadyHostBundle,
        reserve_slot: bool,
        warm_only: bool,
        skills_mcp_fingerprint: Option<String>,
        initial_state: HostState,
    ) -> Arc<AcpHost> {
        let host_id = self.next_host_id.fetch_add(1, Ordering::Relaxed) + 1;
        Arc::new(AcpHost {
            id: host_id,
            key: bundle.key.clone(),
            client: bundle.client.clone(),
            init: bundle.init,
            auth: bundle.auth,
            gemini_root: bundle.gemini_root,
            account: bundle.account,
            pool: Arc::downgrade(self),
            inner: Mutex::new(AcpHostInner {
                state: initial_state,
                attached: HashMap::new(),
                pending_slots: if reserve_slot { 1 } else { 0 },
                loaded_history: HashSet::new(),
                empty_since: if reserve_slot {
                    None
                } else {
                    Some(Instant::now())
                },
                warm_only: warm_only && !reserve_slot,
                skills_mcp_fingerprint: skills_mcp_fingerprint.filter(|fp| !fp.is_empty()),
                migrate_on_idle: false,
            }),
        })
    }

    /// 用户要求（AGY-018）：为活跃或持有挂起后台任务的源会话开辟独立附属分叉宿主：
    /// - 绕过池复用与普通同 `HostKey` 冷启动 singleflight，直接冷启独立 `agy acp` 进程；
    /// - 初始即标为专用 `HostState::Draining`（`migrate_on_idle = false`），不接纳其他普通新会话；
    /// - 严禁替换或降级同 `HostKey` 下父会话正在运行的原 `Active` 宿主；
    /// - 分叉会话解绑（`session/close` + `detach`）或预占位释放后立即优雅退出整棵进程树。
    pub(super) async fn spawn_isolated_auxiliary_host<F, Fut>(
        self: &Arc<Self>,
        spawner: F,
    ) -> anyhow::Result<(HostSlotReservation, bool)>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = anyhow::Result<ReadyHostBundle>>,
    {
        let bundle = spawner().await?;
        let host = self.build_host_entry_with_state(bundle, true, false, None, HostState::Draining);
        {
            let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
            Self::cleanup_dead_hosts_locked(&mut hosts);
            hosts.push(host.clone());
        }
        self.spawn_host_exit_watcher(&host);
        Ok((
            HostSlotReservation {
                host,
                committed: false,
            },
            true,
        ))
    }

    fn spawn_host_exit_watcher(self: &Arc<Self>, host: &Arc<AcpHost>) {
        // 监听宿主底层进程退出：退出后自动从池表摘除并立即唤醒延迟删盘补删任务。
        let mut exited = host.client.exited_watch();
        let weak_pool = Arc::downgrade(self);
        let watched_id = host.id;
        tokio::spawn(async move {
            let _ = exited.wait_for(|done| *done).await;
            if let Some(pool) = weak_pool.upgrade() {
                {
                    let mut hosts = pool.hosts.lock().unwrap_or_else(|e| e.into_inner());
                    hosts.retain(|h| h.id != watched_id);
                }
                pool.on_host_exited.notify_one();
            }
        });
    }

    fn enter_starting_singleflight(
        &self,
        key: &HostKey,
    ) -> Result<watch::Sender<bool>, watch::Receiver<bool>> {
        let mut starting = self.starting.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = starting.get(key) {
            #[cfg(test)]
            entry.waiters_tx.send_modify(|n| *n += 1);
            Err(entry.done_rx.clone())
        } else {
            let (done_tx, done_rx) = watch::channel(false);
            starting.insert(
                key.clone(),
                StartingEntry {
                    done_rx,
                    #[cfg(test)]
                    waiters_tx: watch::channel(0usize).0,
                },
            );
            Ok(done_tx)
        }
    }

    fn register_host(
        self: &Arc<Self>,
        bundle: ReadyHostBundle,
        reserve_slot: bool,
        warm_only: bool,
        skills_mcp_fingerprint: Option<String>,
    ) -> (Arc<AcpHost>, Option<HostSlotReservation>) {
        let host = self.build_host_entry(bundle, reserve_slot, warm_only, skills_mcp_fingerprint);
        let mut drained_empty: Vec<Arc<AcpHost>> = Vec::new();
        let mut drained_logged: Vec<(u64, String, usize, usize)> = Vec::new();
        {
            let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
            Self::cleanup_dead_hosts_locked(&mut hosts);
            // 每个 HostKey 仅保持 1 个 Active 宿主：若存在同 Key 旧 Active，降级为 Draining；已空则立刻触发关闭。
            for existing in hosts.iter() {
                if existing.key == host.key {
                    let mut g = existing.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if g.state == HostState::Active {
                        g.state = HostState::Draining;
                        g.migrate_on_idle = true;
                        let empty = g.attached.is_empty() && g.pending_slots == 0;
                        if empty && g.empty_since.is_none() {
                            g.empty_since = Some(Instant::now());
                        }
                        drained_logged.push((
                            existing.id,
                            existing.key.instance_id.clone(),
                            g.attached.len(),
                            g.loaded_history.len(),
                        ));
                        if empty {
                            drained_empty.push(existing.clone());
                        }
                    }
                }
            }
            hosts.push(host.clone());
        }
        for (old_id, inst_id, active_sessions, loaded_history) in drained_logged {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "harness.antigravity_host_draining",
                json!({
                    "hostId": old_id,
                    "instanceId": inst_id,
                    "reason": "superseded_by_new_host",
                    "activeSessions": active_sessions,
                    "loadedHistory": loaded_history,
                }),
            );
        }
        for old in drained_empty {
            self.spawn_close_host_if_empty(old, HOST_GRACEFUL_CLOSE_WAIT, "superseded_by_new_host");
        }
        self.spawn_host_exit_watcher(&host);
        let reservation = reserve_slot.then(|| HostSlotReservation {
            host: host.clone(),
            committed: false,
        });
        (host, reservation)
    }

    /// 持 `self.hosts` 锁查找匹配 `key` 的健康可用 `Active` 宿主：
    /// - `reserve_slot == true` 时原子预占 1 个槽位并返回 `Some(HostSlotReservation)`；
    /// - `reserve_slot == false` 时仅刷新空置宿主的 `empty_since` 续期并返回 `hit = true`；
    /// - `drain_dirty == true` 时将曾加载过 `exclude_native_dirty` 的旧宿主降级为 `Draining`（用于正式 `/rewind` 后接管）；
    ///   `drain_dirty == false` 时仅跳过旧宿主、绝不提前降级（用于编辑框预热，取消编辑时旧宿主可继续正常服务）；
    /// - 途中发现不健康或超累计历史上限的旧 `Active` 宿主一并降级 `Draining`，空置者返回待后台关闭。
    fn scan_matching_active_host_locked(
        hosts: &mut Vec<Arc<AcpHost>>,
        key: &HostKey,
        exclude_native_dirty: Option<&str>,
        target_native: Option<&str>,
        reserve_slot: bool,
        drain_dirty: bool,
    ) -> (Option<HostSlotReservation>, bool, Vec<Arc<AcpHost>>) {
        Self::cleanup_dead_hosts_locked(hosts);
        let mut to_close: Vec<Arc<AcpHost>> = Vec::new();
        let mut chosen: Option<HostSlotReservation> = None;
        let mut hit = false;

        for host in hosts.iter() {
            if host.key != *key {
                continue;
            }
            if !host.client.is_healthy_for_pool() {
                let mut g = host.inner.lock().unwrap_or_else(|e| e.into_inner());
                if g.state == HostState::Active {
                    g.state = HostState::Draining;
                    g.migrate_on_idle = true;
                    if g.attached.is_empty() && g.pending_slots == 0 {
                        if g.empty_since.is_none() {
                            g.empty_since = Some(Instant::now());
                        }
                        to_close.push(host.clone());
                    }
                }
                continue;
            }
            let mut g = host.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.state != HostState::Active {
                continue;
            }
            // 若该会话即将或刚经历 /rewind 或外部终端改写，绝不能回到曾加载过它的旧宿主，避免读到内存脏缓存。
            if let Some(dirty_nid) = exclude_native_dirty
                && !dirty_nid.is_empty()
                && g.loaded_history.contains(dirty_nid)
            {
                if drain_dirty {
                    g.state = HostState::Draining;
                    g.migrate_on_idle = true;
                    if g.attached.is_empty() && g.pending_slots == 0 {
                        to_close.push(host.clone());
                    }
                }
                continue;
            }
            // 若目标会话当前仍有旧挂载尚未完成解绑（如取消后的异步 `session/close` 仍在途），避免重入同宿主碰撞。
            if let Some(target_nid) = target_native
                && !target_nid.is_empty()
                && g.attached.contains_key(target_nid)
            {
                continue;
            }
            // 已达累计历史句柄轮换阈值：降级为 Draining 并让调用方拉起新一代宿主。
            if g.loaded_history.len() >= MAX_LOADED_HISTORY_PER_HOST {
                g.state = HostState::Draining;
                g.migrate_on_idle = true;
                if g.attached.is_empty() && g.pending_slots == 0 {
                    to_close.push(host.clone());
                }
                continue;
            }
            // 已达并发活跃会话上限：保持现有会话运行，新会话走新并列宿主。
            if g.attached.len() + g.pending_slots >= MAX_SESSIONS_PER_HOST {
                continue;
            }
            if reserve_slot {
                g.pending_slots += 1;
                g.empty_since = None;
                chosen = Some(HostSlotReservation {
                    host: host.clone(),
                    committed: false,
                });
            } else if g.attached.is_empty() && g.pending_slots == 0 {
                g.empty_since = Some(Instant::now());
            }
            hit = true;
            break;
        }
        (chosen, hit, to_close)
    }

    /// 尝试从池中原子复用同 `HostKey` 的可用 `Active` 宿主并直接预占 1 个槽位。
    /// 若目标会话 `target_native` 当前仍在某宿主 `attached` 集合中（例如上一次异步 `session/close` 仍在途），
    /// 跳过该宿主避免在同一 `agy acp` 进程上与在途关闭产生同会话碰撞。
    fn try_reserve_existing(
        self: &Arc<Self>,
        key: &HostKey,
        exclude_native_dirty: Option<&str>,
        target_native: Option<&str>,
    ) -> Option<HostSlotReservation> {
        let (chosen, _, to_close) = {
            let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
            Self::scan_matching_active_host_locked(
                &mut hosts,
                key,
                exclude_native_dirty,
                target_native,
                true,
                true,
            )
        };
        for host in to_close {
            self.spawn_close_host_if_empty(host, HOST_GRACEFUL_CLOSE_WAIT, "dirty_or_rotated");
        }
        chosen
    }

    /// 获取或创建匹配的共享宿主并预占 1 个槽位，返回 `(HostSlotReservation, cold_start)`。
    #[cfg(test)]
    pub(super) async fn acquire_or_spawn<F, Fut>(
        self: &Arc<Self>,
        key: HostKey,
        exclude_native_dirty: Option<&str>,
        prewarmed: Option<ReadyHostBundle>,
        spawner: F,
    ) -> anyhow::Result<(HostSlotReservation, bool)>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = anyhow::Result<ReadyHostBundle>>,
    {
        self.acquire_or_spawn_for_session(key, exclude_native_dirty, None, prewarmed, spawner)
            .await
    }

    /// 只读检查池中是否已存在可直接复用的同 `HostKey` 健康 `Active` 宿主（用于获取前判断是否会新增宿主）。
    pub(super) fn has_reusable_active_host(
        &self,
        key: &HostKey,
        exclude_native_dirty: Option<&str>,
        target_native: Option<&str>,
    ) -> bool {
        let hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
        hosts.iter().any(|host| {
            if host.key != *key || !host.client.is_healthy_for_pool() {
                return false;
            }
            let g = host.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.state != HostState::Active {
                return false;
            }
            if let Some(dirty_nid) = exclude_native_dirty
                && !dirty_nid.is_empty()
                && g.loaded_history.contains(dirty_nid)
            {
                return false;
            }
            if let Some(target_nid) = target_native
                && !target_nid.is_empty()
                && g.attached.contains_key(target_nid)
            {
                return false;
            }
            g.loaded_history.len() < MAX_LOADED_HISTORY_PER_HOST
                && g.attached.len() + g.pending_slots < MAX_SESSIONS_PER_HOST
        })
    }

    /// 返回指定实例下全部尚未进入 `Closing` 的存活宿主。
    pub(super) fn instance_live_hosts(&self, instance_id: &str) -> Vec<Arc<AcpHost>> {
        let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
        Self::cleanup_dead_hosts_locked(&mut hosts);
        hosts
            .iter()
            .filter(|h| h.key.instance_id == instance_id && h.state() != HostState::Closing)
            .cloned()
            .collect()
    }

    /// 决策 3B（OPT-046）：为指定实例即将新建不同 `HostKey` 宿主预腾热待机配额时，
    /// 优先同步关闭同实例 `0` 会话且无预占位的空宿主（先关 `Draining` 空宿主，再按空置最久顺序关闭
    /// 异 `HostKey` 的空 `Active` 宿主），直到同实例存活宿主数 `< max_hosts` 或无空宿主可关；
    /// 绝不拒绝或返回 `503` 错误。返回实际关闭的空宿主数。
    pub(super) async fn evict_empty_standby_hosts_for_new_host(
        self: &Arc<Self>,
        instance_id: &str,
        exclude_key: Option<&HostKey>,
        max_hosts: usize,
        min_active_empty: Duration,
        wait: Duration,
    ) -> usize {
        let live = self.instance_live_hosts(instance_id);
        if live.len() < max_hosts {
            return 0;
        }
        let need = live.len() + 1 - max_hosts;
        let mut candidates: Vec<(Arc<AcpHost>, bool, Duration)> = live
            .into_iter()
            .filter_map(|h| {
                let state = h.state();
                if state == HostState::Closing {
                    return None;
                }
                if state == HostState::Active && exclude_key.is_some_and(|k| h.key == *k) {
                    return None;
                }
                let empty_for = h.empty_for()?;
                let is_draining = state == HostState::Draining;
                if !is_draining && empty_for < min_active_empty {
                    return None;
                }
                Some((h, is_draining, empty_for))
            })
            .collect();
        // 优先回收已退场 `Draining` 空宿主，再按空置最久顺序关闭异 `HostKey` 的 `0` 会话空 `Active` 宿主。
        candidates.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)));

        let mut closed = 0usize;
        for (host, is_draining, empty_for) in candidates {
            if closed >= need {
                break;
            }
            let min_empty = if is_draining {
                Duration::ZERO
            } else {
                min_active_empty
            };
            if self
                .try_close_host_if_empty(host.clone(), wait, is_draining, min_empty)
                .await
            {
                closed += 1;
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "harness.antigravity_runtime_reclaim",
                    json!({
                        "scope": "host",
                        "hostId": host.id,
                        "instanceId": host.key.instance_id,
                        "reason": "hostStandbyPreAcquire",
                        "idleMs": empty_for.as_millis() as u64,
                    }),
                );
            }
        }
        closed
    }

    /// 获取或创建匹配的共享宿主并预占 1 个槽位，同时避开仍在执行目标 `target_native` 滞后解绑的宿主。
    pub(super) async fn acquire_or_spawn_for_session<F, Fut>(
        self: &Arc<Self>,
        key: HostKey,
        exclude_native_dirty: Option<&str>,
        target_native: Option<&str>,
        mut prewarmed: Option<ReadyHostBundle>,
        spawner: F,
    ) -> anyhow::Result<(HostSlotReservation, bool)>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = anyhow::Result<ReadyHostBundle>>,
    {
        // 如果调用方自带兼容的预热宿主（例如 `/rewind` 刚并行预热完成的新进程），直接接棒成为新一代 Active 宿主。
        if let Some(bundle) = prewarmed.take() {
            if bundle.key == key && bundle.client.is_live() {
                if !self.has_reusable_active_host(&key, None, None) {
                    self.evict_empty_standby_hosts_for_new_host(
                        &key.instance_id,
                        Some(&key),
                        MAX_IDLE_STANDBY_HOSTS_PER_INSTANCE,
                        Duration::ZERO,
                        HOST_GRACEFUL_CLOSE_WAIT,
                    )
                    .await;
                }
                let (_, reservation) = self.register_host(bundle, true, false, None);
                return Ok((reservation.expect("reserve_slot=true"), true));
            }
            bundle.client.close().await;
        }

        loop {
            if let Some(reservation) =
                self.try_reserve_existing(&key, exclude_native_dirty, target_native)
            {
                return Ok((reservation, false));
            }

            // Singleflight：同 HostKey 若已有其他协程正在冷启动，则通过 watch::Receiver 等待完成，永不丢失唤醒。
            let done_tx = match self.enter_starting_singleflight(&key) {
                Err(mut done_rx) => {
                    let _ = done_rx.wait_for(|done| *done).await;
                    continue;
                }
                Ok(tx) => tx,
            };

            // 本协程作为 leader 负责拉起新一代宿主；用 RAII 守卫确保成功、失败或取消均移除条目并广播完成。
            let _guard = StartingGuard {
                pool: self.clone(),
                key: key.clone(),
                done_tx,
            };

            // 成为 leader 后再复查一次池，消除上一轮 try_reserve_existing 到抢占 starting 锁之间的二次冷启动 TOCTOU。
            if let Some(reservation) =
                self.try_reserve_existing(&key, exclude_native_dirty, target_native)
            {
                return Ok((reservation, false));
            }

            // 决策 3B（OPT-046）：冷启动新不同 HostKey 宿主前，若同实例已达常态热待机宿主上限（4），
            // 优先同步关闭 0 会话空宿主释放内存；无空宿主可关时直接放行新建（绝不返回 503）。
            self.evict_empty_standby_hosts_for_new_host(
                &key.instance_id,
                Some(&key),
                MAX_IDLE_STANDBY_HOSTS_PER_INSTANCE,
                Duration::ZERO,
                HOST_GRACEFUL_CLOSE_WAIT,
            )
            .await;

            let bundle = spawner().await?;
            let (_, reservation) = self.register_host(bundle, true, false, None);
            return Ok((reservation.expect("reserve_slot=true"), true));
        }
    }

    fn try_touch_existing_warm_host(
        self: &Arc<Self>,
        key: &HostKey,
        exclude_native_dirty: Option<&str>,
    ) -> bool {
        let (_, hit, to_close) = {
            let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
            Self::scan_matching_active_host_locked(
                &mut hosts,
                key,
                exclude_native_dirty,
                None,
                false,
                false,
            )
        };
        for host in to_close {
            self.spawn_close_host_if_empty(host, HOST_GRACEFUL_CLOSE_WAIT, "unhealthy_or_rotated");
        }
        hit
    }

    /// 供 `cmd_edit_message` 在拉起 `/rewind` 并行 `prewarm_acp_client` 前判定池中是否已有可直接接棒的干净宿主
    /// （未加载过 `exclude_native_dirty` 的健康 `Active` 宿主，或同 `key` 正在 singleflight 启动中的全新宿主）；
    /// 命中现有空宿主时同步刷新 `empty_since` 续期，防止其在 `/rewind` 期间触发 120 秒短回收。
    pub(super) fn touch_or_has_clean_active_or_starting_host(
        self: &Arc<Self>,
        key: &HostKey,
        exclude_native_dirty: Option<&str>,
    ) -> bool {
        if self.try_touch_existing_warm_host(key, exclude_native_dirty) {
            return true;
        }
        let starting = self.starting.lock().unwrap_or_else(|e| e.into_inner());
        starting.contains_key(key)
    }

    /// 在同一把 `self.hosts` 锁内原子核查是否已有健康可复用同 Key `Active` 宿主：
    /// - 若期间已有其他路径（如 `/rewind` 并行预热）接棒注册了健康 `Active` 宿主，绝不降级它，
    ///   归还多余 `bundle` 交由调用方优雅关闭；
    /// - 否则将其以 `warm_only = true` 登记入池并监听退出事件。
    fn try_register_warm_host_if_absent(
        self: &Arc<Self>,
        bundle: ReadyHostBundle,
        exclude_native_dirty: Option<&str>,
        skills_mcp_fingerprint: Option<String>,
    ) -> Result<Arc<AcpHost>, ReadyHostBundle> {
        let (outcome, to_close) = {
            let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
            let (_, hit, to_close) = Self::scan_matching_active_host_locked(
                &mut hosts,
                &bundle.key,
                exclude_native_dirty,
                None,
                false,
                false,
            );
            if hit {
                (Err(bundle), to_close)
            } else {
                let host = self.build_host_entry(bundle, false, true, skills_mcp_fingerprint);
                hosts.push(host.clone());
                (Ok(host), to_close)
            }
        };
        for old in to_close {
            self.spawn_close_host_if_empty(old, HOST_GRACEFUL_CLOSE_WAIT, "unhealthy_or_rotated");
        }
        if let Ok(ref host) = outcome {
            self.spawn_host_exit_watcher(host);
        }
        outcome
    }

    /// 跨后端统一会话预热：若同 `HostKey` 尚无健康可复用 `Active` 宿主（当 `exclude_native_dirty` 非空时
    /// 排除曾加载过目标会话的旧宿主但不提前降级它），则经 singleflight 冷启并登记一个
    /// `warm_only = true` 的空闲共享宿主（不绑定会话、不触碰 `.db` 锁，120 秒未用自动回收）；
    /// 若已有健康宿主则不另起进程并在空置时刷新 `empty_since` 续期。
    pub(super) async fn warm_host_if_absent<F, Fut>(
        self: &Arc<Self>,
        key: HostKey,
        skills_mcp_fingerprint: &str,
        exclude_native_dirty: Option<&str>,
        spawner: F,
    ) -> anyhow::Result<WarmHostResult>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = anyhow::Result<ReadyHostBundle>>,
    {
        if self.try_touch_existing_warm_host(&key, exclude_native_dirty) {
            return Ok(WarmHostResult::AlreadyWarm);
        }

        let done_tx = match self.enter_starting_singleflight(&key) {
            Err(mut done_rx) => {
                let _ = done_rx.wait_for(|done| *done).await;
                return if self.try_touch_existing_warm_host(&key, exclude_native_dirty) {
                    Ok(WarmHostResult::AlreadyWarm)
                } else {
                    anyhow::bail!("同分组并发冷启动未产出可用宿主")
                };
            }
            Ok(tx) => tx,
        };

        let _guard = StartingGuard {
            pool: self.clone(),
            key: key.clone(),
            done_tx,
        };

        if self.try_touch_existing_warm_host(&key, exclude_native_dirty) {
            return Ok(WarmHostResult::AlreadyWarm);
        }

        // 决策 3B（OPT-046）：预热新不同 HostKey 宿主前先同步关闭同实例 0 会话空宿主，
        // 避免连续切项目浏览预热时堆积超过 4 个空置宿主。
        self.evict_empty_standby_hosts_for_new_host(
            &key.instance_id,
            Some(&key),
            MAX_IDLE_STANDBY_HOSTS_PER_INSTANCE,
            Duration::ZERO,
            HOST_GRACEFUL_CLOSE_WAIT,
        )
        .await;

        let bundle = spawner().await?;
        let fp = (!skills_mcp_fingerprint.is_empty()).then(|| skills_mcp_fingerprint.to_owned());
        match self.try_register_warm_host_if_absent(bundle, exclude_native_dirty, fp) {
            Ok(_) => Ok(WarmHostResult::Warmed),
            Err(redundant) => {
                redundant
                    .client
                    .close_gracefully(HOST_GRACEFUL_CLOSE_WAIT)
                    .await;
                Ok(WarmHostResult::AlreadyWarm)
            }
        }
    }

    /// 解绑单个会话（不关闭仍服务其他会话的共享进程）；若宿主已处于 `Draining` 且活跃归零，立即优雅关闭。
    #[cfg(test)]
    pub(super) fn detach_session(self: &Arc<Self>, host: &Arc<AcpHost>, native_session_id: &str) {
        self.detach_session_with_token(host, native_session_id, None, true);
    }

    /// 在会话守卫（`CommittedSessionGuard` / `PreAttachGuard`）Drop 回滚时，
    /// 若处于 Tokio 运行时内则在不可取消后台任务中持过渡租约按 3s 超时发起 `session/close`，
    /// 随后一律按附着代次令牌解绑会话；无 Tokio 运行时时同步回落直接解绑。
    pub(super) fn spawn_close_and_detach_session(
        self: &Arc<Self>,
        host: Arc<AcpHost>,
        native_session_id: String,
        attach_token: u64,
        lease: Option<super::OwnedSessionLease>,
    ) {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let pool = self.clone();
            handle.spawn(async move {
                let _lease = lease;
                if !native_session_id.is_empty()
                    && host.client.is_live()
                    && host.has_attached_token(&native_session_id, attach_token)
                {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(3),
                        host.client.session_close(&native_session_id),
                    )
                    .await;
                }
                pool.detach_session_with_token(&host, &native_session_id, Some(attach_token), true);
            });
        } else {
            self.detach_session_with_token(&host, &native_session_id, Some(attach_token), true);
        }
    }

    /// 按附着代次令牌解绑单个会话：
    /// - 当 `expected_token == Some(tok)` 且当前宿主挂载已更新为新代次时直接无操作返回，彻底杜绝 ABA 错杀；
    /// - 当 `auto_close_draining == false` 时，不抢先启动 5s 后台关闭，把关闭控制权留给紧随的 `close_hosts_for_native_if_idle`。
    pub(super) fn detach_session_with_token(
        self: &Arc<Self>,
        host: &Arc<AcpHost>,
        native_session_id: &str,
        expected_token: Option<u64>,
        auto_close_draining: bool,
    ) {
        let (matched, should_close) = {
            let mut g = host.inner.lock().unwrap_or_else(|e| e.into_inner());
            if !native_session_id.is_empty() {
                if let Some(expected) = expected_token
                    && !g
                        .attached
                        .get(native_session_id)
                        .is_some_and(|(_, cur)| *cur == expected)
                {
                    (false, false)
                } else {
                    g.attached.remove(native_session_id);
                    let close = if g.attached.is_empty() && g.pending_slots == 0 {
                        g.empty_since = Some(Instant::now());
                        auto_close_draining && g.state == HostState::Draining
                    } else {
                        false
                    };
                    (true, close)
                }
            } else {
                let close = if g.attached.is_empty() && g.pending_slots == 0 {
                    g.empty_since = Some(Instant::now());
                    auto_close_draining && g.state == HostState::Draining
                } else {
                    false
                };
                (true, close)
            }
        };
        if !matched {
            return;
        }
        if !native_session_id.is_empty() {
            host.client
                .detach_session_if_token(native_session_id, expected_token);
        }
        if should_close {
            self.spawn_close_host_if_empty(
                host.clone(),
                HOST_GRACEFUL_CLOSE_WAIT,
                "draining_empty",
            );
        }
    }

    fn emit_host_draining_log(host: &AcpHost, reason: &str) {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "harness.antigravity_host_draining",
            json!({
                "hostId": host.id,
                "instanceId": host.key.instance_id,
                "reason": reason,
                "activeSessions": host.active_session_count(),
                "loadedHistory": host.loaded_history_count(),
            }),
        );
    }

    fn drain_matching_hosts(
        self: &Arc<Self>,
        reason: &'static str,
        predicate: impl Fn(&Arc<AcpHost>) -> bool,
    ) -> Vec<Arc<AcpHost>> {
        let matched: Vec<Arc<AcpHost>> = {
            let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
            Self::cleanup_dead_hosts_locked(&mut hosts);
            hosts.iter().filter(|h| predicate(h)).cloned().collect()
        };
        for host in &matched {
            self.drain_host(host, reason);
        }
        matched
    }

    /// 将指定宿主标为 `Draining`（已处于 `Closing` 不变）；若当前已无活跃会话与预占位，立即异步优雅退出。
    pub(super) fn drain_host(self: &Arc<Self>, host: &Arc<AcpHost>, reason: &'static str) -> bool {
        let (changed, should_close) = {
            let mut g = host.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.state == HostState::Closing {
                (false, false)
            } else {
                let was_active = g.state == HostState::Active;
                g.state = HostState::Draining;
                g.migrate_on_idle = true;
                let empty = g.attached.is_empty() && g.pending_slots == 0;
                if empty && g.empty_since.is_none() {
                    g.empty_since = Some(Instant::now());
                }
                (was_active, empty)
            }
        };
        if changed {
            Self::emit_host_draining_log(host, reason);
        }
        if should_close {
            self.spawn_close_host_if_empty(host.clone(), HOST_GRACEFUL_CLOSE_WAIT, reason);
        }
        changed
    }

    /// 将所有曾加载过指定 `native_id` 的存活宿主标为 `Draining`（供 `/rewind`、外部续聊防脏缓存、延迟删除调用）。
    pub(super) fn drain_hosts_holding_native(
        self: &Arc<Self>,
        instance_id: &str,
        native_id: &str,
        reason: &'static str,
    ) -> Vec<Arc<AcpHost>> {
        if native_id.is_empty() {
            return Vec::new();
        }
        let matched = self.live_hosts_holding_any_native(instance_id, &[native_id]);
        for host in &matched {
            self.drain_host(host, reason);
        }
        matched
    }

    /// 将指定实例的全部宿主（或压缩阈值与新值不一致的宿主）标为 `Draining`；已为空的宿主会立即启动优雅关闭。
    pub(super) fn drain_hosts_by_instance(
        self: &Arc<Self>,
        instance_id: &str,
        keep_auto_compact: Option<Option<&str>>,
        reason: &'static str,
    ) -> Vec<Arc<AcpHost>> {
        self.drain_matching_hosts(reason, |h| {
            h.key.instance_id == instance_id
                && match keep_auto_compact {
                    Some(target) => h.key.auto_compact_override.as_deref() != target,
                    None => true,
                }
        })
    }

    /// 用户要求（2026-12-08，方案 A）：新建/恢复/分叉前若检测到同 `HostKey` 现有 `Active` 宿主的
    /// Skills/MCP 目录指纹已过旧，将其温和标为 `Draining`（正在执行的父会话不受打断，空置后自动退出），
    /// 随后由调用方冷启动携带最新 Skills/MCP 的新宿主。
    pub(super) fn drain_stale_fingerprint_hosts(
        self: &Arc<Self>,
        key: &HostKey,
        expected_fingerprint: &str,
        reason: &'static str,
    ) -> Vec<Arc<AcpHost>> {
        if expected_fingerprint.is_empty() {
            return Vec::new();
        }
        self.drain_matching_hosts(reason, |h| {
            if h.key != *key {
                return false;
            }
            let g = h.inner.lock().unwrap_or_else(|e| e.into_inner());
            (g.state == HostState::Active || (g.state == HostState::Draining && !g.migrate_on_idle))
                && g.skills_mcp_fingerprint
                    .as_deref()
                    .is_some_and(|fp| !fp.is_empty() && fp != expected_fingerprint)
        })
    }

    /// 将所有实例的现有 `Active` 宿主温和标为 `Draining`（用于设置页全局 Skills / MCP 变更后平滑换代）。
    pub(super) fn drain_all_hosts(self: &Arc<Self>, reason: &'static str) -> Vec<Arc<AcpHost>> {
        self.drain_matching_hosts(reason, |h| !h.requires_idle_migration())
    }

    /// 返回所有“曾加载过 `native_id`、当前已不在 `attached` 活跃集合中且仍存活”的本机共享宿主 OS PID。
    /// 用于本机 Windows `RmGetList` 精确豁免自家残留 `.db` 句柄。
    pub(super) fn local_pids_holding_idle_native(
        &self,
        instance_id: &str,
        native_id: &str,
    ) -> Vec<u32> {
        if native_id.is_empty() {
            return Vec::new();
        }
        let hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
        let mut pids = Vec::new();
        for host in hosts.iter() {
            if host.key.instance_id == instance_id
                && host.holds_idle_native_handle(native_id)
                && let Some(pid) = host.client.os_pid()
                && !pids.contains(&pid)
            {
                pids.push(pid);
            }
        }
        pids
    }

    /// 批量返回指定 `native_ids` 对应的本机空闲共享宿主 OS PID 映射（供侧栏/详情批量占用探测使用）。
    pub(super) fn local_pids_holding_idle_natives(
        &self,
        instance_id: &str,
        native_ids: &[String],
    ) -> HashMap<String, Vec<u32>> {
        let hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
        let mut map: HashMap<String, Vec<u32>> = HashMap::new();
        for host in hosts.iter() {
            if host.key.instance_id != instance_id || host.client.has_exited() {
                continue;
            }
            let Some(pid) = host.client.os_pid() else {
                continue;
            };
            let g = host.inner.lock().unwrap_or_else(|e| e.into_inner());
            for nid in native_ids {
                if g.loaded_history.contains(nid) && !g.attached.contains_key(nid) {
                    let list = map.entry(nid.clone()).or_default();
                    if !list.contains(&pid) {
                        list.push(pid);
                    }
                }
            }
        }
        map
    }

    /// 返回指定 `native_ids` 对应的 WSL 空闲共享宿主 `ELVES_ACP_CONN_ID` 映射。
    pub(super) fn wsl_host_ids_holding_idle_natives(
        &self,
        instance_id: &str,
        native_ids: &[String],
    ) -> HashMap<String, Vec<String>> {
        let hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
        let mut map: HashMap<String, Vec<String>> = HashMap::new();
        for host in hosts.iter() {
            if host.key.instance_id != instance_id || host.client.has_exited() {
                continue;
            }
            let cid = host.client.host_id();
            if cid.is_empty() {
                continue;
            }
            let g = host.inner.lock().unwrap_or_else(|e| e.into_inner());
            for nid in native_ids {
                if g.loaded_history.contains(nid) && !g.attached.contains_key(nid) {
                    let list = map.entry(nid.clone()).or_default();
                    if !list.iter().any(|existing| existing == cid) {
                        list.push(cid.to_owned());
                    }
                }
            }
        }
        map
    }

    /// 查询所有仍存活且 `loaded_history` 包含任一目标 `native_id` 的宿主（供延迟删盘定时扫盘与 `drain_hosts_holding_native` 共用）。
    pub(super) fn live_hosts_holding_any_native(
        &self,
        instance_id: &str,
        native_ids: &[impl AsRef<str>],
    ) -> Vec<Arc<AcpHost>> {
        let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
        Self::cleanup_dead_hosts_locked(&mut hosts);
        hosts
            .iter()
            .filter(|h| {
                h.key.instance_id == instance_id
                    && native_ids
                        .iter()
                        .any(|nid| h.has_loaded_native(nid.as_ref()))
            })
            .cloned()
            .collect()
    }

    /// 永久删除与 `/rewind` 维护前处理持有目标 `native_ids` 句柄的宿主：
    /// - 严格遵循“先等已在 `Closing` 中的宿主，再按个标 `Closing` 并立即派发不可取消后台关闭任务”，
    ///   任何提前报错或外层请求取消都不会留下卡死在 `HostState::Closing` 的僵尸宿主；
    /// - 若所有命中宿主均已无其他活跃会话 → 同步优雅关闭全部命中宿主以彻底释放 `.db` 句柄，返回 `ReadyForSyncDelete`；
    /// - 若至少 1 个命中宿主仍有其他活跃会话 → 顺手关完已空宿主并返回 `HeldByBusyHosts(busy)`。
    pub(super) async fn close_hosts_for_native_if_idle(
        self: &Arc<Self>,
        instance_id: &str,
        native_ids: &[String],
        for_deletion: bool,
    ) -> anyhow::Result<DeletionHostDisposition> {
        self.close_hosts_for_native_if_idle_and_drain_busy(
            instance_id,
            native_ids,
            for_deletion,
            None,
        )
        .await
    }

    /// 与 `close_hosts_for_native_if_idle` 相同，并在 `drain_busy_reason` 非空时于同一把 `host.inner` 锁内
    /// 将忙宿主原子置为 `Draining`，消除等待其他空闲宿主退出期间新会话抢占脏宿主或忙宿主变空后漏等退出的窗口。
    pub(super) async fn close_hosts_for_native_if_idle_and_drain_busy(
        self: &Arc<Self>,
        instance_id: &str,
        native_ids: &[String],
        for_deletion: bool,
        drain_busy_reason: Option<&'static str>,
    ) -> anyhow::Result<DeletionHostDisposition> {
        // 阶段 1：先等待已在 Closing 中的旧宿主彻底 OS 退出（此阶段尚未把任何空闲宿主改写为 Closing，可安全早退）。
        let initial_closing: Vec<Arc<AcpHost>> = self
            .live_hosts_holding_any_native(instance_id, native_ids)
            .into_iter()
            .filter(|h| h.state() == HostState::Closing)
            .collect();
        for host in initial_closing {
            let mut exited = host.client.exited_watch();
            let waited =
                tokio::time::timeout(Duration::from_secs(10), exited.wait_for(|done| *done)).await;
            if waited.is_err() && for_deletion {
                anyhow::bail!("关闭中的共享宿主未在超时内退出，本次未删除");
            }
        }

        // 阶段 2：重新扫描仍存活命中宿主；对每个刚标记 `Closing` 的空闲宿主立刻派发不可取消后台关闭任务，
        // 保证无论后续等待是否出错或外层取消，每个被标 `Closing` 的宿主必定完成退出与摘池。
        let matched = self.live_hosts_holding_any_native(instance_id, native_ids);
        if matched.is_empty() {
            return Ok(DeletionHostDisposition::ReadyForSyncDelete);
        }
        let mut busy = Vec::new();
        let mut drained_busy_log: Vec<(Arc<AcpHost>, &'static str)> = Vec::new();
        let mut newly_closing = Vec::new();
        let mut marked_idle = Vec::new();
        for host in matched {
            let (action, log_reason) = {
                let mut g = host.inner.lock().unwrap_or_else(|e| e.into_inner());
                if g.state == HostState::Closing {
                    (0u8, None)
                } else if g.attached.is_empty() && g.pending_slots == 0 {
                    g.state = HostState::Closing;
                    (1u8, None)
                } else {
                    let log_reason = if let Some(reason) = drain_busy_reason {
                        let was_active = g.state == HostState::Active;
                        g.state = HostState::Draining;
                        g.migrate_on_idle = true;
                        was_active.then_some(reason)
                    } else {
                        None
                    };
                    (2u8, log_reason)
                }
            };
            if let Some(reason) = log_reason {
                drained_busy_log.push((host.clone(), reason));
            }
            match action {
                0 => newly_closing.push(host),
                1 => marked_idle.push(host),
                _ => busy.push(host),
            }
        }
        for (host, reason) in drained_busy_log {
            Self::emit_host_draining_log(&host, reason);
        }

        let use_deletion_close = for_deletion && busy.is_empty();
        let mut close_handles: Vec<tokio::task::JoinHandle<anyhow::Result<()>>> =
            Vec::with_capacity(marked_idle.len());
        for host in marked_idle {
            if use_deletion_close {
                close_handles.push(self.spawn_close_marked_host(host, |client| async move {
                    let res = client.close_idle_for_deletion().await;
                    if res.is_err() {
                        client.close().await;
                    }
                    res
                }));
            } else {
                close_handles.push(self.spawn_close_marked_host(host, |client| async move {
                    client.close_gracefully(HOST_GRACEFUL_CLOSE_WAIT).await;
                    Ok(())
                }));
            }
        }

        let mut first_err: Option<anyhow::Error> = None;
        for host in newly_closing {
            let mut exited = host.client.exited_watch();
            let waited =
                tokio::time::timeout(Duration::from_secs(10), exited.wait_for(|done| *done)).await;
            if waited.is_err() && for_deletion && first_err.is_none() {
                first_err = Some(anyhow::anyhow!(
                    "关闭中的共享宿主未在超时内退出，本次未删除"
                ));
            }
        }
        for handle in close_handles {
            match handle.await {
                Ok(Ok(())) => {}
                Ok(Err(err)) => {
                    if first_err.is_none() {
                        first_err = Some(err);
                    }
                }
                Err(err) => {
                    if first_err.is_none() {
                        first_err = Some(anyhow::anyhow!("关闭共享宿主后台任务异常中断：{err}"));
                    }
                }
            }
        }
        if let Some(err) = first_err {
            return Err(err);
        }
        if !busy.is_empty() {
            return Ok(DeletionHostDisposition::HeldByBusyHosts(busy));
        }
        Ok(DeletionHostDisposition::ReadyForSyncDelete)
    }

    /// 供 `runtime_reclaim` 阶段 2 扫描池中尚未进入 `Closing` 的存活宿主。
    pub(super) fn snapshot_live_hosts(&self) -> Vec<Arc<AcpHost>> {
        let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
        Self::cleanup_dead_hosts_locked(&mut hosts);
        hosts
            .iter()
            .filter(|h| h.state() != HostState::Closing)
            .cloned()
            .collect()
    }

    /// 供 `prepare_manual_upgrade` 扫描池中全部尚未完成 OS 退出的宿主（含 `Closing` 退出窗口）。
    pub(super) fn snapshot_non_exited_hosts(&self) -> Vec<Arc<AcpHost>> {
        let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
        Self::cleanup_dead_hosts_locked(&mut hosts);
        hosts.clone()
    }

    async fn try_close_host_matching<R, F>(
        self: &Arc<Self>,
        host: Arc<AcpHost>,
        wait: Duration,
        decide: F,
    ) -> Option<R>
    where
        F: FnOnce(&AcpHostInner) -> Option<R>,
    {
        // 若写通道已彻底损坏（`is_writer_broken()`），任何在途/表单均不可能再收到响应，允许空宿主立即退场回收。
        if !host.client.is_writer_broken()
            && (host.client.has_in_flight_requests().await
                || host.client.has_pending_elicitation().await)
        {
            return None;
        }
        let decided = {
            let mut g = host.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.state == HostState::Closing || !g.attached.is_empty() || g.pending_slots > 0 {
                None
            } else {
                let out = decide(&g)?;
                g.state = HostState::Closing;
                Some(out)
            }
        }?;
        let _ = self
            .spawn_close_marked_host(host, move |client| async move {
                client.close_gracefully(wait).await;
            })
            .await;
        Some(decided)
    }

    /// 原子检查空置的 `Active` 宿主是否达到空闲回收上限（在锁内按 `g.warm_only` 动态选取 `warm_idle` 或 `normal_idle`，
    /// 彻底消除锁外读 `is_warm_only()` 与锁内关停之间的 TOCTOU 竞态），关闭成功时返回对应诊断原因标签。
    pub(super) async fn try_close_idle_active_host(
        self: &Arc<Self>,
        host: Arc<AcpHost>,
        wait: Duration,
        normal_idle: Duration,
        warm_idle: Duration,
    ) -> Option<&'static str> {
        self.try_close_host_matching(host, wait, |g| {
            if g.state != HostState::Active {
                return None;
            }
            let limit = if g.warm_only {
                warm_idle.min(normal_idle)
            } else {
                normal_idle
            };
            g.empty_since
                .is_some_and(|at| at.elapsed() >= limit)
                .then_some(if g.warm_only {
                    "hostWarmIdle"
                } else {
                    "hostIdle"
                })
        })
        .await
    }

    /// 原子检查宿主是否仍为空且不在途，若是则标为 `Closing` 并同步优雅关闭整棵进程树；返回是否实际执行了关闭。
    pub(super) async fn try_close_host_if_empty(
        self: &Arc<Self>,
        host: Arc<AcpHost>,
        wait: Duration,
        require_draining: bool,
        min_empty: Duration,
    ) -> bool {
        self.try_close_host_matching(host, wait, |g| {
            let blocked = (require_draining && g.state != HostState::Draining)
                || (g.state == HostState::Active
                    && g.empty_since.is_none_or(|at| at.elapsed() < min_empty));
            (!blocked).then_some(())
        })
        .await
        .is_some()
    }

    fn spawn_close_host_if_empty(
        self: &Arc<Self>,
        host: Arc<AcpHost>,
        wait: Duration,
        reason: &'static str,
    ) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let pool = self.clone();
        handle.spawn(async move {
            let closed = pool
                .try_close_host_if_empty(host.clone(), wait, true, Duration::ZERO)
                .await;
            if closed {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "harness.antigravity_runtime_reclaim",
                    json!({
                        "scope": "host",
                        "hostId": host.id,
                        "instanceId": host.key.instance_id,
                        "reason": reason,
                    }),
                );
            }
        });
    }

    /// 在不可取消独立后台任务中关闭已标记 `HostState::Closing` 的宿主，确保即使外层 HTTP 请求被取消，
    /// 进程退出、`exited_tx = true`、池表摘除与延迟补删唤醒仍必定完成（杜绝永久僵尸 `Closing` 宿主）。
    /// 具体关闭策略与返回值由 `close_client` 决定，保证进程退出后再摘除 `self.hosts` 并唤醒等待者。
    fn spawn_close_marked_host<T, F, Fut>(
        self: &Arc<Self>,
        host: Arc<AcpHost>,
        close_client: F,
    ) -> tokio::task::JoinHandle<T>
    where
        T: Send + 'static,
        F: FnOnce(Arc<AcpClient>) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = T> + Send,
    {
        let pool = self.clone();
        tokio::spawn(async move {
            // 先等底层进程与进程树彻底退出释放全部 OS 句柄，再从 `self.hosts` 摘除并广播退出通知，
            // 避免关闭窗口期（200ms~5s）内 PID/WSL 豁免、删除与 `/rewind` 漏掉尚未退出的宿主。
            let result = close_client(Arc::clone(&host.client)).await;
            {
                let mut hosts = pool.hosts.lock().unwrap_or_else(|e| e.into_inner());
                hosts.retain(|h| h.id != host.id);
            }
            pool.on_host_exited.notify_one();
            result
        })
    }

    /// 关停所有共享宿主（服务退出时调用）：对全部活跃会话尝试 `session/close` 后优雅关闭整棵进程树。
    pub(super) async fn shutdown_all(self: &Arc<Self>, wait: Duration) {
        let all: Vec<Arc<AcpHost>> = {
            let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *hosts)
        };
        for host in all {
            let nids = {
                let mut g = host.inner.lock().unwrap_or_else(|e| e.into_inner());
                g.state = HostState::Closing;
                g.attached.keys().cloned().collect::<Vec<_>>()
            };
            if host.client.is_live() {
                for nid in nids {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(2),
                        host.client.session_close(&nid),
                    )
                    .await;
                    host.client.detach_session(&nid);
                }
            }
            host.client.close_gracefully(wait).await;
        }
        self.on_host_exited.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;
    use std::sync::atomic::AtomicUsize;

    fn mock_host_client() -> Arc<AcpClient> {
        AcpClient::test_closed_writer()
    }

    fn new_pool() -> Arc<AcpPool> {
        AcpPool::new(Arc::new(Notify::new()))
    }

    fn key(inst: &str, cwd: &str, skip: bool) -> HostKey {
        HostKey {
            instance_id: inst.into(),
            executable: "agy".into(),
            cwd_key: cwd.into(),
            dangerously_skip_permissions: skip,
            app_data_dir: None,
            auto_compact_override: None,
        }
    }

    fn mock_bundle(key: HostKey, client: Arc<AcpClient>) -> ReadyHostBundle {
        ReadyHostBundle {
            key,
            client,
            init: Value::Null,
            auth: Value::Null,
            gemini_root: None,
            account: None,
        }
    }

    async fn acquire_mock(
        pool: &Arc<AcpPool>,
        host_key: &HostKey,
        exclude_dirty: Option<&str>,
        spawns: Option<&Arc<AtomicUsize>>,
    ) -> (HostSlotReservation, bool) {
        acquire_mock_for_session_inner(pool, host_key, exclude_dirty, None, spawns).await
    }

    async fn acquire_mock_for_session(
        pool: &Arc<AcpPool>,
        host_key: &HostKey,
        target_native: Option<&str>,
        spawns: Option<&Arc<AtomicUsize>>,
    ) -> (HostSlotReservation, bool) {
        acquire_mock_for_session_inner(pool, host_key, None, target_native, spawns).await
    }

    async fn acquire_mock_for_session_inner(
        pool: &Arc<AcpPool>,
        host_key: &HostKey,
        exclude_dirty: Option<&str>,
        target_native: Option<&str>,
        spawns: Option<&Arc<AtomicUsize>>,
    ) -> (HostSlotReservation, bool) {
        pool.acquire_or_spawn_for_session(
            host_key.clone(),
            exclude_dirty,
            target_native,
            None,
            || {
                let counter = spawns.cloned();
                let k = host_key.clone();
                async move {
                    if let Some(s) = counter {
                        s.fetch_add(1, Ordering::Relaxed);
                    }
                    Ok(mock_bundle(k, mock_host_client()))
                }
            },
        )
        .await
        .unwrap()
    }

    fn spawn_concurrent_acquire(
        pool: &Arc<AcpPool>,
        host_key: &HostKey,
        spawns: Option<&Arc<AtomicUsize>>,
        gate: Option<(Arc<Notify>, Arc<Notify>)>,
    ) -> tokio::task::JoinHandle<anyhow::Result<(HostSlotReservation, bool)>> {
        let p = pool.clone();
        let k = host_key.clone();
        let counter = spawns.cloned();
        tokio::spawn(async move {
            p.acquire_or_spawn(k.clone(), None, None, || {
                let s = counter.clone();
                let k_inner = k.clone();
                let g = gate.clone();
                async move {
                    if let Some(c) = s {
                        c.fetch_add(1, Ordering::Relaxed);
                    }
                    if let Some((entered, release)) = g {
                        entered.notify_one();
                        release.notified().await;
                    }
                    Ok(mock_bundle(k_inner, mock_host_client()))
                }
            })
            .await
        })
    }

    async fn wait_for_singleflight_waiters(pool: &Arc<AcpPool>, key: &HostKey, expected: usize) {
        let mut rx = {
            let starting = pool.starting.lock().unwrap_or_else(|e| e.into_inner());
            starting
                .get(key)
                .expect("singleflight leader 必须已登记在 starting 表中")
                .waiters_tx
                .subscribe()
        };
        tokio::time::timeout(Duration::from_secs(5), rx.wait_for(|&n| n >= expected))
            .await
            .expect("并发 waiter 应在超时前进入 singleflight 等待")
            .expect("singleflight entry 不应在等待期间被提前销毁");
    }

    async fn spawn_delayed_exit_bundle(host_key: HostKey, delay_ms: u64) -> ReadyHostBundle {
        let script = format!(
            "process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => process.exit(0), {delay_ms}));"
        );
        let mut cmd = crate::process::hidden_tokio_command("node");
        cmd.args(["-e", &script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let client = AcpClient::spawn_command_multiplexed(cmd).await.unwrap();
        mock_bundle(host_key, client)
    }

    async fn register_prewarmed_bundle(
        pool: &Arc<AcpPool>,
        bundle: ReadyHostBundle,
    ) -> HostSlotReservation {
        let (res, _) = pool
            .acquire_or_spawn(bundle.key.clone(), None, Some(bundle), || async {
                unreachable!()
            })
            .await
            .unwrap();
        res
    }

    #[tokio::test]
    async fn pool_reuses_same_key_isolates_different_keys_and_rotates_on_dirty_or_history_limit() {
        let pool = new_pool();
        let spawns = Arc::new(AtomicUsize::new(0));

        let k1 = key("antigravity:local", "e:\\proj-a", true);
        let k2 = key("antigravity:local", "e:\\proj-b", true);
        let k3 = key("antigravity:local", "e:\\proj-a", false);

        // 1) 同 Key 两次获取复用同一宿主
        let (r1, cold1) = acquire_mock(&pool, &k1, None, Some(&spawns)).await;
        assert!(cold1);
        let h1 = r1.commit("nid-1", "t-1");

        let (r2, cold2) = pool
            .acquire_or_spawn(k1.clone(), None, None, || async {
                unreachable!("同 Key 未满额应直接复用，不应重新 spawn")
            })
            .await
            .unwrap();
        assert!(!cold2);
        let h2 = r2.commit("nid-2", "t-2");
        assert_eq!(h1.id, h2.id);
        assert_eq!(spawns.load(Ordering::Relaxed), 1);

        // 2) 不同 cwd 或权限模式必须分宿主
        let (rb, coldb) = acquire_mock(&pool, &k2, None, Some(&spawns)).await;
        assert!(coldb);
        let hb = rb.commit("nid-b", "t-b");
        assert_ne!(hb.id, h1.id);

        let (rp, coldp) = acquire_mock(&pool, &k3, None, Some(&spawns)).await;
        assert!(coldp);
        let hp = rp.commit("nid-p", "t-p");
        assert_ne!(hp.id, h1.id);

        // 3) 模拟 nid-1 发生 /rewind 或外部续聊：exclude_native_dirty 强制将旧宿主标 Draining 并启新宿主，
        //    同时旧宿主上仍在运行的 nid-2 毫发无损。
        pool.detach_session(&h1, "nid-1");
        assert!(h1.holds_idle_native_handle("nid-1"));
        assert!(!h1.holds_idle_native_handle("nid-2"));

        let (r_fresh, cold_fresh) = acquire_mock(&pool, &k1, Some("nid-1"), Some(&spawns)).await;
        assert!(cold_fresh);
        let h_new = r_fresh.commit("nid-1", "t-1");
        assert_ne!(h_new.id, h1.id);
        assert_eq!(h1.state(), HostState::Draining);
        assert_eq!(h1.active_session_count(), 1);
    }

    #[tokio::test]
    async fn pool_singleflight_merges_concurrent_cold_starts_for_same_key() {
        let pool = new_pool();
        let spawns = Arc::new(AtomicUsize::new(0));
        let k = key("antigravity:local", "e:\\sf", true);

        let leader_entered = Arc::new(Notify::new());
        let leader_release = Arc::new(Notify::new());
        let t1 = spawn_concurrent_acquire(
            &pool,
            &k,
            Some(&spawns),
            Some((leader_entered.clone(), leader_release.clone())),
        );
        tokio::time::timeout(Duration::from_secs(5), leader_entered.notified())
            .await
            .expect("t1 应成为 singleflight leader 并进入冷启动");
        let t2 = spawn_concurrent_acquire(&pool, &k, Some(&spawns), None);
        wait_for_singleflight_waiters(&pool, &k, 1).await;
        assert!(!t1.is_finished() && !t2.is_finished());
        leader_release.notify_one();

        let (res1, cold1) = tokio::time::timeout(Duration::from_secs(5), t1)
            .await
            .expect("放行 leader 后 t1 应完成")
            .unwrap()
            .unwrap();
        let (res2, cold2) = tokio::time::timeout(Duration::from_secs(5), t2)
            .await
            .expect("放行 leader 后 t2 应完成")
            .unwrap()
            .unwrap();
        assert_eq!(
            spawns.load(Ordering::Relaxed),
            1,
            "并发同 Key 冷启动应合并为 1 次"
        );
        assert!(cold1 && !cold2);
        let h1 = res1.commit("nid-a", "t-a");
        let h2 = res2.commit("nid-b", "t-b");
        assert_eq!(h1.id, h2.id);
    }

    #[tokio::test]
    async fn pool_rotates_host_after_loaded_history_reaches_limit() {
        let pool = new_pool();
        let k = key("antigravity:local", "e:\\rot", true);
        let (res, _) = acquire_mock(&pool, &k, None, None).await;
        let h1 = res.commit("nid-0", "t-0");
        for i in 1..MAX_LOADED_HISTORY_PER_HOST {
            h1.record_loaded_native(&format!("nid-{i}"));
        }
        assert_eq!(
            h1.state(),
            HostState::Draining,
            "累计加载会话达到 MAX_LOADED_HISTORY_PER_HOST 应自动转 Draining"
        );
    }

    #[tokio::test]
    async fn pool_closing_host_stays_visible_for_exempt_and_deletion_waits_for_exit() {
        let pool = new_pool();
        let k = key("antigravity:local", "e:\\closing-win", false);

        // 构造一个收到 stdin EOF 后延迟 300ms 才真正退出的真实子进程，精确覆盖 `Closing` 退出窗口。
        let bundle = spawn_delayed_exit_bundle(k, 300).await;
        let pid = bundle.client.os_pid().expect("node 子进程应有 OS PID");
        let res = register_prewarmed_bundle(&pool, bundle).await;
        let host = res.commit("nid-closing", "t-closing");

        // 标为 Draining 再分离会话 -> 后台立即进入 `Closing` 并开始等待 300ms 退出。
        pool.drain_host(&host, "test_closing_window");
        pool.detach_session(&host, "nid-closing");

        let deadline = Instant::now() + Duration::from_secs(2);
        while host.state() != HostState::Closing {
            assert!(
                Instant::now() < deadline,
                "Draining 空宿主应迅速转入 Closing"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(
            !host.client.has_exited(),
            "300ms 退出窗口内 OS 进程应仍在退出中"
        );
        assert!(
            pool.local_pids_holding_idle_native("antigravity:local", "nid-closing")
                .contains(&pid),
            "Closing 退出窗口内的宿主必须继续保留在 PID 豁免表中"
        );
        assert!(
            pool.snapshot_live_hosts().iter().all(|h| h.id != host.id),
            "snapshot_live_hosts 应跳过已进入 Closing 的宿主"
        );
        assert!(
            pool.snapshot_non_exited_hosts()
                .iter()
                .any(|h| h.id == host.id),
            "snapshot_non_exited_hosts 必须仍能观测到未完成 OS 退出的 Closing 宿主"
        );

        // close_hosts_for_native_if_idle 必须等待 `Closing` 宿主彻底 OS 退出后再返回 ReadyForSyncDelete。
        let disp = pool
            .close_hosts_for_native_if_idle("antigravity:local", &["nid-closing".into()], true)
            .await
            .unwrap();
        assert!(matches!(disp, DeletionHostDisposition::ReadyForSyncDelete));
        assert!(
            host.client.has_exited(),
            "返回 ReadyForSyncDelete 时 Closing 宿主必须已彻底完成 OS 退出"
        );
    }

    #[tokio::test]
    async fn pool_committed_guard_detaches_on_drop_and_singleflight_cancel_wakes_waiters() {
        let pool = new_pool();
        let k_guard = key("antigravity:local", "e:\\guard", true);
        let (res, _) = acquire_mock(&pool, &k_guard, None, None).await;
        let (host, guard) = res.commit_guarded(&pool, "nid-drop", "t-drop", 1, None);
        assert_eq!(host.active_session_count(), 1);
        // 模拟未入表即发生异步取消：Drop guard 必须自动解绑槽位。
        drop(guard);
        let deadline = Instant::now() + Duration::from_secs(2);
        while host.active_session_count() > 0 {
            assert!(
                Instant::now() < deadline,
                "CommittedSessionGuard Drop 应自动解绑会话槽位"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Singleflight leader 被取消后，所有 waiter 必须通过 watch 立即被唤醒并成功选出新 leader（不死锁）。
        let k_sf = key("antigravity:local", "e:\\sf-cancel", true);
        let spawns = Arc::new(AtomicUsize::new(0));
        let leader_entered = Arc::new(Notify::new());
        let leader_release = Arc::new(Notify::new());
        let leader = spawn_concurrent_acquire(
            &pool,
            &k_sf,
            None,
            Some((leader_entered.clone(), leader_release)),
        );
        tokio::time::timeout(Duration::from_secs(5), leader_entered.notified())
            .await
            .expect("leader 应先占位进入 singleflight 冷启动");

        let takeover_entered = Arc::new(Notify::new());
        let takeover_release = Arc::new(Notify::new());
        let w1 = spawn_concurrent_acquire(
            &pool,
            &k_sf,
            Some(&spawns),
            Some((takeover_entered.clone(), takeover_release.clone())),
        );
        let w2 = spawn_concurrent_acquire(
            &pool,
            &k_sf,
            Some(&spawns),
            Some((takeover_entered.clone(), takeover_release.clone())),
        );
        wait_for_singleflight_waiters(&pool, &k_sf, 2).await;
        leader.abort();
        let _ = leader.await;

        tokio::time::timeout(Duration::from_secs(5), takeover_entered.notified())
            .await
            .expect("leader 取消后必须唤醒并选出新 leader 接棒");
        wait_for_singleflight_waiters(&pool, &k_sf, 1).await;
        takeover_release.notify_one();

        let (r1, cold1) = tokio::time::timeout(Duration::from_secs(2), w1)
            .await
            .expect("leader 取消后 waiter1 不得死锁")
            .unwrap()
            .unwrap();
        let (r2, cold2) = tokio::time::timeout(Duration::from_secs(2), w2)
            .await
            .expect("leader 取消后 waiter2 不得死锁")
            .unwrap()
            .unwrap();
        assert_eq!(
            spawns.load(Ordering::Relaxed),
            1,
            "接棒后仍应 singleflight 合并为 1 次冷启动"
        );
        assert_ne!(cold1, cold2, "接棒后应恰好一方冷启动、另一方复用");
        assert_eq!(r1.host().id, r2.host().id);
    }

    #[tokio::test]
    async fn pool_cancelling_close_hosts_still_exits_and_never_strands_closing_host() {
        let pool = new_pool();
        let b1 =
            spawn_delayed_exit_bundle(key("antigravity:local", "e:\\cancel-close-1", false), 300)
                .await;
        let b2 =
            spawn_delayed_exit_bundle(key("antigravity:local", "e:\\cancel-close-2", false), 300)
                .await;
        let h1 = register_prewarmed_bundle(&pool, b1)
            .await
            .commit("nid-shared-cancel", "t-1");
        pool.detach_session(&h1, "nid-shared-cancel");
        let h2 = register_prewarmed_bundle(&pool, b2)
            .await
            .commit("nid-shared-cancel", "t-2");
        pool.detach_session(&h2, "nid-shared-cancel");

        // 取消外层 close_hosts_for_native_if_idle Future 后，两个已标 Closing 的宿主必须在不可取消后台任务中完成退出与摘池。
        let pool_c = pool.clone();
        let outer = tokio::spawn(async move {
            let _ = pool_c
                .close_hosts_for_native_if_idle(
                    "antigravity:local",
                    &["nid-shared-cancel".into()],
                    true,
                )
                .await;
        });
        let wait_closing = Instant::now() + Duration::from_secs(2);
        while h1.state() != HostState::Closing || h2.state() != HostState::Closing {
            assert!(Instant::now() < wait_closing);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        outer.abort();

        let deadline = Instant::now() + Duration::from_secs(3);
        while !h1.client.has_exited()
            || !h2.client.has_exited()
            || !pool.snapshot_non_exited_hosts().is_empty()
        {
            assert!(
                Instant::now() < deadline,
                "外层请求取消后不可取消关闭任务仍须让全部 Closing 宿主彻底退出并摘池"
            );
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    }

    #[tokio::test]
    async fn pool_attach_token_prevents_aba_detach_of_reattached_session() {
        let pool = new_pool();
        let k = key("antigravity:local", "e:\\aba-tok", false);
        let (res1, _) = acquire_mock(&pool, &k, None, None).await;
        let a1 = res1.host().client.attach_session("nid-aba");
        let h = res1.commit_with_token("nid-aba", "t-aba", a1.attach_token);

        // 模拟同会话重连拿到新附着代次 token2，而旧的异步关闭任务仍持有 token1 滞后调用 detach_session_with_token。
        let a2 = h.client.attach_session("nid-aba");
        assert_ne!(a1.attach_token, a2.attach_token);
        {
            let mut g = h.inner.lock().unwrap();
            g.attached
                .insert("nid-aba".into(), ("t-aba".into(), a2.attach_token));
        }

        pool.detach_session_with_token(&h, "nid-aba", Some(a1.attach_token), true);
        assert!(
            h.has_attached_token("nid-aba", a2.attach_token),
            "旧 attach_token 的滞后 detach 绝不可 ABA 误拆新附着会话"
        );
        assert_eq!(h.active_session_count(), 1);

        pool.detach_session_with_token(&h, "nid-aba", Some(a2.attach_token), true);
        assert_eq!(h.active_session_count(), 0);
    }

    #[tokio::test]
    async fn pool_fork_reuses_active_host_and_register_closing_attach_guards_slot() {
        let pool = new_pool();
        let spawns = Arc::new(AtomicUsize::new(0));
        let k = key("antigravity:local", "e:\\fork-reuse", false);

        let (r_parent, cold_parent) =
            acquire_mock_for_session(&pool, &k, Some("nid-parent"), Some(&spawns)).await;
        assert!(cold_parent);
        let h_parent = r_parent.commit_with_token("nid-parent", "t-parent", 1);
        assert_eq!(h_parent.state(), HostState::Active);

        // 1) fork_thread / create_side_thread 传 target_native = None，必须直接复用父会话所在 Active 宿主且绝不降级父宿主。
        let (r_side, cold_side) = acquire_mock_for_session(&pool, &k, None, Some(&spawns)).await;
        assert!(
            !cold_side,
            "侧边/分支必须复用父会话所在共享宿主，不得冷启动"
        );
        assert_eq!(r_side.host().id, h_parent.id);
        assert_eq!(h_parent.state(), HostState::Active);
        assert_eq!(spawns.load(Ordering::Relaxed), 1);
        drop(r_side);

        // 2) register_closing_attach 不得覆写已有活跃挂载；对空槽登记后可经同代次 token 解绑。
        assert!(!h_parent.register_closing_attach("nid-parent", "t-other", 99));
        assert!(h_parent.has_attached_token("nid-parent", 1));
        assert!(h_parent.register_closing_attach("nid-cancelled", "t-cancelled", 42));
        assert!(h_parent.has_attached_token("nid-cancelled", 42));
        assert!(h_parent.has_any_attached("nid-cancelled"));
        pool.detach_session_with_token(&h_parent, "nid-cancelled", Some(42), true);
        assert!(!h_parent.has_any_attached("nid-cancelled"));
    }

    #[tokio::test]
    async fn skills_mcp_fingerprint_change_drains_old_host_without_disrupting_active_parent() {
        let pool = new_pool();
        let spawns = Arc::new(AtomicUsize::new(0));
        let k = key("antigravity:local", "e:\\fp-check", false);

        let (r1, cold1) =
            acquire_mock_for_session(&pool, &k, Some("nid-parent"), Some(&spawns)).await;
        assert!(cold1);
        r1.host()
            .init_skills_mcp_fingerprint_if_unset("fp-v1".into());
        assert_eq!(r1.host().skills_mcp_fingerprint().as_deref(), Some("fp-v1"));
        let h1 = r1.commit_with_token("nid-parent", "t-parent", 1);

        // 1) 指纹未变：不 drain，直接复用原 Active 宿主。
        let drained_same = pool.drain_stale_fingerprint_hosts(&k, "fp-v1", "skills_or_mcp_changed");
        assert!(drained_same.is_empty());
        assert_eq!(h1.state(), HostState::Active);

        // 2) 指纹变化（例如新装 ego-browser 或改了 mcp_config.json）：旧宿主温和标 Draining，父会话仍保持挂载不被强杀。
        let drained_changed =
            pool.drain_stale_fingerprint_hosts(&k, "fp-v2", "skills_or_mcp_changed");
        assert_eq!(drained_changed.len(), 1);
        assert_eq!(drained_changed[0].id, h1.id);
        assert_eq!(h1.state(), HostState::Draining);
        assert!(h1.has_attached_token("nid-parent", 1));

        // 3) 随后新建侧边/新会话拉起携带新指纹的 Active 宿主，不影响仍在旧宿主上运行的父会话。
        let (r2, cold2) = acquire_mock_for_session(&pool, &k, None, Some(&spawns)).await;
        assert!(cold2);
        assert_ne!(r2.host().id, h1.id);
        r2.host()
            .init_skills_mcp_fingerprint_if_unset("fp-v2".into());
        let h2 = r2.commit_with_token("nid-side", "t-side", 2);
        assert_eq!(h2.state(), HostState::Active);
        assert_eq!(spawns.load(Ordering::Relaxed), 2);

        // 4) 设置页全局 drain_all_hosts 仅温和将 Active 标 Draining。
        let drained_all = pool.drain_all_hosts("skills_changed");
        assert_eq!(drained_all.len(), 1);
        assert_eq!(drained_all[0].id, h2.id);
        assert_eq!(h2.state(), HostState::Draining);
    }

    async fn warm_mock_host(
        pool: &Arc<AcpPool>,
        k: &HostKey,
        fp: &str,
        exclude_native_dirty: Option<&str>,
        spawns: &Arc<AtomicUsize>,
    ) -> WarmHostResult {
        let s = spawns.clone();
        let k_inner = k.clone();
        pool.warm_host_if_absent(k.clone(), fp, exclude_native_dirty, move || async move {
            s.fetch_add(1, Ordering::Relaxed);
            Ok(mock_bundle(k_inner, mock_host_client()))
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn warm_host_if_absent_registers_warm_only_renews_existing_and_clears_on_session_commit()
    {
        let pool = new_pool();
        let spawns = Arc::new(AtomicUsize::new(0));
        let k = key("antigravity:local", "e:\\warm-proj", false);

        // 1) 首次预热：拉起 1 个 warm_only=true 的空闲 Active 宿主并记录指纹。
        let res1 = warm_mock_host(&pool, &k, "fp-warm-1", None, &spawns).await;
        assert_eq!(res1, WarmHostResult::Warmed);
        assert_eq!(spawns.load(Ordering::Relaxed), 1);

        let live = pool.snapshot_live_hosts();
        assert_eq!(live.len(), 1);
        let warmed_host = live[0].clone();
        assert!(warmed_host.is_warm_only());
        assert!(warmed_host.is_empty());
        assert_eq!(
            warmed_host.skills_mcp_fingerprint().as_deref(),
            Some("fp-warm-1")
        );

        // 2) 再次预热同分组：命中同一宿主、不另起进程、刷新 empty_since 续期并返回 AlreadyWarm。
        tokio::time::sleep(Duration::from_millis(25)).await;
        let before_empty = warmed_host.empty_for().unwrap();
        let res2 = warm_mock_host(&pool, &k, "fp-warm-1", None, &spawns).await;
        assert_eq!(res2, WarmHostResult::AlreadyWarm);
        assert_eq!(spawns.load(Ordering::Relaxed), 1);
        assert!(
            warmed_host.empty_for().unwrap() < before_empty,
            "重复预热必须刷新空置宿主的 empty_since 续期计时"
        );

        // 3) 真正发送消息挂载会话时直接复用该预热宿主，且 warm_only 自动清零恢复正常待机策略。
        let (reservation, cold_start) = acquire_mock(&pool, &k, None, Some(&spawns)).await;
        assert!(!cold_start, "正式会话必须复用预热宿主而非二次冷启动");
        assert_eq!(reservation.host().id, warmed_host.id);
        let host = reservation.commit_with_token("nid-after-warm", "t-after-warm", 1);
        assert!(!host.is_warm_only(), "挂载过会话后 warm_only 必须清零");
        assert_eq!(spawns.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn warm_host_singleflight_merges_concurrent_warm_and_acquire() {
        let pool = new_pool();
        let spawns = Arc::new(AtomicUsize::new(0));
        let k = key("antigravity:local", "e:\\warm-race", false);

        let warm_entered = Arc::new(Notify::new());
        let warm_release = Arc::new(Notify::new());
        let p_warm = pool.clone();
        let k_warm = k.clone();
        let s_warm = spawns.clone();
        let entered_c = warm_entered.clone();
        let release_c = warm_release.clone();
        let warm_task = tokio::spawn(async move {
            p_warm
                .warm_host_if_absent(k_warm.clone(), "fp-race", None, || async move {
                    s_warm.fetch_add(1, Ordering::Relaxed);
                    entered_c.notify_one();
                    release_c.notified().await;
                    Ok(mock_bundle(k_warm, mock_host_client()))
                })
                .await
        });

        tokio::time::timeout(Duration::from_secs(5), warm_entered.notified())
            .await
            .expect("warm_task 应先占位成为 singleflight leader");
        let acquire_task = spawn_concurrent_acquire(&pool, &k, Some(&spawns), None);
        wait_for_singleflight_waiters(&pool, &k, 1).await;
        assert!(!warm_task.is_finished() && !acquire_task.is_finished());
        warm_release.notify_one();

        let (warm_res, acquire_res) = tokio::join!(warm_task, acquire_task);
        assert_eq!(warm_res.unwrap().unwrap(), WarmHostResult::Warmed);
        let (reservation, cold_start) = acquire_res.unwrap().unwrap();
        assert!(
            !cold_start,
            "并发发送应直接复用同 singleflight 预热好的宿主"
        );
        assert_eq!(
            spawns.load(Ordering::Relaxed),
            1,
            "并发 warm 与 send 只能拉起 1 个进程"
        );
        drop(reservation);
    }

    #[tokio::test]
    async fn warm_host_if_absent_does_not_drain_concurrently_registered_active_host() {
        let pool = new_pool();
        let k = key("antigravity:local", "e:\\warm-rewind-race", false);

        // 模拟 warm_host_if_absent 正在冷启期间，并发 /rewind 经 prewarmed 直接接棒注册了 Active 宿主并挂载了会话。
        let p_mid = pool.clone();
        let k_mid = k.clone();
        let active_holder: Arc<Mutex<Option<Arc<AcpHost>>>> = Arc::new(Mutex::new(None));
        let holder_inner = active_holder.clone();

        let res = pool
            .warm_host_if_absent(k.clone(), "fp-1", None, move || async move {
                let rewind_bundle = mock_bundle(k_mid.clone(), mock_host_client());
                let (rewind_res, _) = p_mid
                    .acquire_or_spawn_for_session(
                        k_mid.clone(),
                        None,
                        None,
                        Some(rewind_bundle),
                        || async { unreachable!("prewarmed 应直接接棒") },
                    )
                    .await
                    .unwrap();
                let h = rewind_res.commit_with_token("nid-rewind", "t-rewind", 1);
                *holder_inner.lock().unwrap() = Some(h);
                Ok(mock_bundle(k_mid, mock_host_client()))
            })
            .await
            .unwrap();

        assert_eq!(
            res,
            WarmHostResult::AlreadyWarm,
            "并发已有健康 Active 宿主时预热必须丢弃冗余进程而非降级已有 Active 宿主"
        );
        let active = active_holder.lock().unwrap().clone().unwrap();
        assert_eq!(active.state(), HostState::Active);
        assert!(!active.is_warm_only());
        assert_eq!(pool.snapshot_live_hosts().len(), 1);
        assert_eq!(pool.snapshot_live_hosts()[0].id, active.id);
    }

    #[tokio::test]
    async fn warm_host_for_edit_skips_dirty_host_without_draining_and_enables_clean_reuse() {
        let pool = new_pool();
        let spawns = Arc::new(AtomicUsize::new(0));
        let k = key("antigravity:local", "e:\\edit-warm-proj", false);

        // 1) 原会话已挂过旧宿主：loaded_history 包含 nid-edit。
        let (res_old, _) = acquire_mock(&pool, &k, None, Some(&spawns)).await;
        let old_host = res_old.commit_with_token("nid-edit", "t-edit", 1);
        assert_eq!(old_host.state(), HostState::Active);
        assert!(
            !pool.touch_or_has_clean_active_or_starting_host(&k, Some("nid-edit")),
            "池里只有加载过 nid-edit 的旧宿主时，编辑提交前不得判定为已有干净宿主"
        );

        // 2) 编辑框打开触发编辑预热：跳过旧宿主但绝不提前 Draining 它，另起 1 个干净 warm_only 宿主。
        let edit_warm1 = warm_mock_host(&pool, &k, "fp-edit", Some("nid-edit"), &spawns).await;
        assert_eq!(edit_warm1, WarmHostResult::Warmed);
        assert_eq!(spawns.load(Ordering::Relaxed), 2);
        assert_eq!(
            old_host.state(),
            HostState::Active,
            "编辑预热绝不能提前降级仍在服务会话的旧宿主，避免取消编辑时误伤"
        );
        assert!(
            pool.touch_or_has_clean_active_or_starting_host(&k, Some("nid-edit")),
            "预热出干净宿主后，编辑提交前应直接命中并跳过重复 prewarm_acp_client"
        );

        // 3) 再次编辑预热应命中刚拉起的干净宿主并返回 AlreadyWarm，不再多起进程。
        let edit_warm2 = warm_mock_host(&pool, &k, "fp-edit", Some("nid-edit"), &spawns).await;
        assert_eq!(edit_warm2, WarmHostResult::AlreadyWarm);
        assert_eq!(spawns.load(Ordering::Relaxed), 2);

        // 4) 真正 /rewind 完成后以 exclude_native_dirty 接管：零冷启直接复用该干净 warm_only 宿主。
        let (res_new, cold_start) = acquire_mock(&pool, &k, Some("nid-edit"), Some(&spawns)).await;
        assert!(
            !cold_start,
            "/rewind 后应零毫秒直接复用编辑期预热好的干净宿主"
        );
        assert_ne!(res_new.host().id, old_host.id);
        let clean_host = res_new.commit_with_token("nid-edit", "t-edit", 2);
        assert!(!clean_host.is_warm_only());
        assert_eq!(old_host.state(), HostState::Draining);
        assert_eq!(spawns.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn isolated_auxiliary_host_preserves_active_host_rejects_reuse_and_exits_on_detach() {
        let pool = new_pool();
        let host_key = key("antigravity:local", "e:\\aux-fork-proj", false);

        // 1) 父会话已在同 HostKey 上挂载 Active 共享宿主。
        let (r_parent, cold_parent) =
            acquire_mock_for_session(&pool, &host_key, Some("nid-parent"), None).await;
        assert!(cold_parent);
        let h_parent = r_parent.commit_with_token("nid-parent", "t-parent", 1);
        assert_eq!(h_parent.state(), HostState::Active);
        assert!(!h_parent.requires_idle_migration());

        // 2) 为活跃/持后台任务父会话开辟独立附属分叉宿主（真实子进程以验证解绑后退出）。
        let k_aux = host_key.clone();
        let (r_aux, cold_aux) = pool
            .spawn_isolated_auxiliary_host(|| async move {
                Ok(spawn_delayed_exit_bundle(k_aux, 60).await)
            })
            .await
            .unwrap();
        assert!(cold_aux);
        let h_aux = r_aux.commit_with_token("nid-side", "t-side", 2);
        assert_ne!(h_aux.id, h_parent.id);
        assert_eq!(
            h_aux.state(),
            HostState::Draining,
            "独立附属分叉宿主初始即必须为专用 Draining，不接纳普通新会话"
        );
        assert!(
            !h_aux.requires_idle_migration(),
            "新开辟的健康独立附属分叉宿主在未被显式 drain 前不应触发发消息前无故迁移"
        );
        assert_eq!(
            h_parent.state(),
            HostState::Active,
            "注册独立附属分叉宿主绝不可替换或降级同 HostKey 下父会话的原 Active 宿主"
        );

        // 3) 同 HostKey 普通新会话仍复用原 Active 宿主，绝不落到附属宿主。
        let (r_normal, cold_normal) = acquire_mock_for_session(&pool, &host_key, None, None).await;
        assert!(!cold_normal);
        assert_eq!(r_normal.host().id, h_parent.id);
        drop(r_normal);

        // 4) 分叉会话解绑后，独立附属宿主立即转 Closing 并优雅退出整树，原 Active 宿主不受影响。
        pool.detach_session_with_token(&h_aux, "nid-side", Some(2), true);
        let deadline = Instant::now() + Duration::from_secs(3);
        while !h_aux.client.has_exited() {
            assert!(
                Instant::now() < deadline,
                "分叉会话解绑后独立附属分叉宿主必须立即优雅退出"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(h_parent.state(), HostState::Active);
        assert!(h_parent.has_attached_token("nid-parent", 1));
    }

    #[tokio::test]
    async fn standby_host_cap_constant_and_empty_eviction_before_fifth_key_allows_busy_overflow() {
        assert_eq!(
            MAX_IDLE_STANDBY_HOSTS_PER_INSTANCE, 4,
            "OPT-046 决策 3B：单实例常态热待机宿主上限必须为 4"
        );
        let pool = new_pool();
        let spawns = Arc::new(AtomicUsize::new(0));

        // 1) 同实例先建立 4 个不同项目的 0 会话空 Active 宿主，按空置时长排序：h1(90s) > h2(60s) > h3(40s) > h4(10s)。
        let mut empty_hosts = Vec::new();
        for (idx, age_secs) in [(1usize, 90u64), (2, 60), (3, 40), (4, 10)] {
            let k = key("antigravity:local", &format!("e:\\cap-empty-{idx}"), false);
            let (res, cold) = acquire_mock(&pool, &k, None, Some(&spawns)).await;
            assert!(cold);
            let host = res.host().clone();
            drop(res);
            host.backdate_empty_since_for_test(Duration::from_secs(age_secs));
            empty_hosts.push(host);
        }
        assert_eq!(pool.instance_live_hosts("antigravity:local").len(), 4);

        // 获取第 5 个不同 HostKey 宿主前，必须优先同步关闭空置最久的 h1（90s），新建后总存活宿主保持 == 4。
        let k5 = key("antigravity:local", "e:\\cap-empty-5", false);
        let (r5, cold5) = acquire_mock(&pool, &k5, None, Some(&spawns)).await;
        assert!(cold5);
        let h5 = r5.commit_with_token("nid-5", "t-5", 1);
        assert!(
            empty_hosts[0].client.has_exited(),
            "获取第 5 个宿主前应优先关闭空置最久的 0 会话空宿主 h1"
        );
        assert_eq!(pool.instance_live_hosts("antigravity:local").len(), 4);
        assert!(empty_hosts[1].client.is_live());
        assert!(empty_hosts[2].client.is_live());
        assert!(empty_hosts[3].client.is_live());

        // 2) 将剩余 3 个空宿主均挂载活跃会话（4 个宿主全部非空），再获取第 5、第 6 个不同 HostKey 宿主：
        //    必须全部直接放行（0 次 503/错误），绝不阻断真实多项目并发。
        for (i, idx) in [2usize, 3, 4].into_iter().enumerate() {
            let k = key("antigravity:local", &format!("e:\\cap-empty-{idx}"), false);
            let (r, cold) = acquire_mock(&pool, &k, None, Some(&spawns)).await;
            assert!(!cold, "应直接复用已有空 Active 宿主");
            let _ = r.commit_with_token(&format!("nid-live-{i}"), &format!("t-live-{i}"), 1);
        }
        assert!(h5.active_session_count() == 1);

        let k6 = key("antigravity:local", "e:\\cap-overflow-6", false);
        let (r6, cold6) = acquire_mock(&pool, &k6, None, Some(&spawns)).await;
        assert!(cold6);
        let h6 = r6.commit_with_token("nid-6", "t-6", 1);

        let k7 = key("antigravity:local", "e:\\cap-overflow-7", false);
        let (r7, cold7) = acquire_mock(&pool, &k7, None, Some(&spawns)).await;
        assert!(cold7);
        let h7 = r7.commit_with_token("nid-7", "t-7", 1);

        assert_eq!(
            pool.instance_live_hosts("antigravity:local").len(),
            6,
            "现有宿主全部非空时获取第 5、6 个不同项目宿主必须全部放行"
        );
        assert!(h6.client.is_live() && h7.client.is_live());
    }
}
