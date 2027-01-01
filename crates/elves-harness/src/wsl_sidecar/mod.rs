//! 单 `(distro_lower, user)` 多路复用 `WslSidecar` 辅助控制与数据平面（OPT-046 阶段 2）。
//!
//! 职责边界（严禁将真实执行平面 Claude `host.py --serve` + `claude` CLI、AGY `agy acp`、
//! 本机 `codex app-server` 塞入 Sidecar）：
//! - 收编同 `(distro_lower, user)` 下的 5 路辅助通道：`wsl_worker` 隔离脚本、Claude `discovery`、
//!   Claude `fast_readers`、会话级 `SdkReader` 订阅、WSL 扩展与 `CLAUDE.md`/`GEMINI.md` 属主保真读写；
//! - `sidecar.py` 经 `CachedScript` stdin 引导，起线程前完成 `dup2(0->3, 1->4)` 帧通道隔离、
//!   单次登录环境捕获与预 fork 单线程 `Zygote`，内建 3 舱壁 + 单进程唯一 `inotify` fd +
//!   双层分离有界工作集（不可驱逐 `SessionControlBlock` + `8 会话 / 32 MiB` `ParsedTranscriptCache`）；
//! - 双时钟 `60s` Scale-to-Zero：`PassivePiggyback` 不冷启、不刷新空闲时钟，`Draining` 期放行在途跨步事务闭环。

pub(crate) mod client;
pub(crate) mod protocol;
pub(crate) mod sidecar;

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::mpsc;

use crate::wsl_gateway::WakePolicy;

#[cfg(test)]
pub(crate) use protocol::SidecarStats;
pub(crate) use protocol::{
    AtomicWriteTextFileRequest, AtomicWriteTextFileResult, ExecIsolatedRequest, ExecIsolatedResult,
    LeaseKind, ReadTextFileRequest, ReadTextFileResult, SIDECAR_IDLE_SHUTDOWN_TTL, SidecarError,
    SidecarKey, SidecarPushFrame, SidecarState, WatchSessionSpec,
};

/// 单会话转录订阅句柄：负责接收 `shared_delta` / `shared_snapshot` 推送帧、发送 `SessionControl`、
/// 追踪已提交 `(offset, inode)` 水位，并在显式退订或 `Drop` 时自动解除 Sidecar 订阅与跨步事务。
pub(crate) struct SidecarWatchHandle {
    inner: client::WatchHandleInner,
}

impl SidecarWatchHandle {
    pub(crate) fn take_events_rx(&mut self) -> Option<mpsc::Receiver<SidecarPushFrame>> {
        self.inner.take_events_rx()
    }

    /// 向本订阅会话发送 `SessionControl` 动作（自动按动作语义附加 `InFlightRpc` / `ActiveForeground` 与跨步事务计数）。
    pub(crate) async fn control(
        &self,
        action: Value,
        timeout: Duration,
    ) -> Result<Value, SidecarError> {
        self.inner.control(action, timeout).await
    }

    /// 上层确认已应用推送增量后推进水位，供 Sidecar 崩溃重连自动按 `(offset, inode)` 无损续订。
    pub(crate) fn update_committed_progress(&self, offset: u64, inode: u64) {
        self.inner.update_committed_progress(offset, inode);
    }

    /// 显式退订会话并释放 Sidecar 侧 `SessionControlBlock`（含可能残余的编辑锁）。
    pub(crate) async fn unwatch(self) {
        self.inner.unwatch().await;
    }
}

/// 进程级多路复用 `WslSidecar` 管理器（单 `(distro_lower, user)` 最多 1 个 `Ready` 实例）。
pub(crate) struct WslSidecarManager {
    inner: Arc<client::SidecarManagerInner>,
}

impl WslSidecarManager {
    pub(crate) fn global() -> &'static Arc<Self> {
        static GLOBAL: OnceLock<Arc<WslSidecarManager>> = OnceLock::new();
        GLOBAL.get_or_init(|| {
            Arc::new(Self {
                inner: client::SidecarManagerInner::new(SIDECAR_IDLE_SHUTDOWN_TTL),
            })
        })
    }

    #[cfg(test)]
    pub(crate) fn new_for_test(idle_ttl: Duration) -> Arc<Self> {
        Arc::new(Self {
            inner: client::SidecarManagerInner::new(idle_ttl),
        })
    }

    #[cfg(test)]
    pub(crate) fn from_inner_for_test(inner: Arc<client::SidecarManagerInner>) -> Arc<Self> {
        Arc::new(Self { inner })
    }

    pub(crate) fn is_shutting_down(&self) -> bool {
        self.inner.is_shutting_down()
    }

    /// 经目标 `(distro, user)` Sidecar 的单线程 `Zygote` 沙箱执行隔离脚本。
    pub(crate) async fn exec_isolated(
        &self,
        key: &SidecarKey,
        req: ExecIsolatedRequest<'_>,
        lease: LeaseKind,
        policy: WakePolicy,
    ) -> Result<ExecIsolatedResult, SidecarError> {
        self.inner.exec_isolated(key, req, lease, policy).await
    }

    /// 经目标 `(distro, user)` Sidecar 执行 Claude 原生会话发现（慢通道隔离执行）。
    pub(crate) async fn claude_discover(
        &self,
        key: &SidecarKey,
        cli: &str,
        request: Value,
        lease: LeaseKind,
        policy: WakePolicy,
        timeout: Duration,
    ) -> Result<Value, SidecarError> {
        self.inner
            .claude_op(key, true, cli, request, lease, policy, timeout)
            .await
    }

    /// 经目标 `(distro, user)` Sidecar 执行 Claude 快通道读取/持有者核对操作。
    pub(crate) async fn claude_read_fast(
        &self,
        key: &SidecarKey,
        cli: &str,
        request: Value,
        lease: LeaseKind,
        policy: WakePolicy,
        timeout: Duration,
    ) -> Result<Value, SidecarError> {
        self.inner
            .claude_op(key, false, cli, request, lease, policy, timeout)
            .await
    }

    /// 订阅指定会话的原生 JSONL 增量变更（`ActiveForeground` 租约，支持崩溃自动按偏移重挂）。
    pub(crate) async fn watch_session(
        &self,
        key: &SidecarKey,
        spec: WatchSessionSpec,
        policy: WakePolicy,
    ) -> Result<SidecarWatchHandle, SidecarError> {
        let inner = self.inner.watch_session(key, spec, policy).await?;
        Ok(SidecarWatchHandle { inner })
    }

    /// 以目标 Linux 用户身份只读文本文件（`reject_symlink = true` 时按 `lstat` 拒绝软链返回 `403`）。
    pub(crate) async fn read_text_file(
        &self,
        key: &SidecarKey,
        req: ReadTextFileRequest<'_>,
        lease: LeaseKind,
        policy: WakePolicy,
    ) -> Result<ReadTextFileResult, SidecarError> {
        self.inner.read_text_file(key, req, lease, policy).await
    }

    /// 以目标 Linux 用户身份原子保存文本文件（保真 `uid:gid` 与 `mode`，拒绝软链返回 `403`）。
    pub(crate) async fn atomic_write_text_file(
        &self,
        key: &SidecarKey,
        req: AtomicWriteTextFileRequest,
        policy: WakePolicy,
        timeout: Duration,
    ) -> Result<AtomicWriteTextFileResult, SidecarError> {
        self.inner
            .atomic_write_text_file(key, req, policy, timeout)
            .await
    }

    /// 查询指定 `(distro, user)` Sidecar 的诊断指标（`Cold` 态返回 `Ok(None)`，绝不冷启）。
    #[cfg(test)]
    pub(crate) async fn stats(
        &self,
        key: &SidecarKey,
    ) -> Result<Option<SidecarStats>, SidecarError> {
        self.inner.stats(key).await
    }

    /// 返回指定 `(distro, user)` Sidecar 当前状态机状态（无副作用）。
    pub(crate) async fn state_of(&self, key: &SidecarKey) -> SidecarState {
        self.inner.state_of(key).await
    }

    /// 返回当前非 `Cold` 态 Sidecar 实例总数（用于 `A2-3`/`A2-5` 断言）。
    #[cfg(test)]
    pub(crate) async fn active_sidecar_count(&self) -> usize {
        self.inner.active_sidecar_count().await
    }

    /// 优雅排空并关闭全部 Sidecar 实例。
    pub(crate) async fn shutdown_all(&self) {
        self.inner.shutdown_all().await;
    }
}

/// 服务受控关停时并行优雅排空全局全部 `WslSidecar` 实例。
pub(crate) async fn shutdown_all_sidecars() {
    WslSidecarManager::global().shutdown_all().await;
}
