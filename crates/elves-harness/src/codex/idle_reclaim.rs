//! Codex 两级空闲回收（阶段 1：主会话空闲退订；阶段 2：私有 `codex app-server` 全空闲整树换代）。
//!
//! 用户确认方案（2026-12-09）：
//! - 不修改用户任何 MCP 配置；针对上游 Codex CLI 在 Windows 下每 ~30 分钟重启 stdio MCP 时未能连根终止
//!   `npx`/`uvx`/`uv run` 多层包装器进程树导致的进程与 `conhost.exe` 持续累积问题，采用参考 Antigravity
//!   两级回收结构、复用 Codex 现有安全判定与整树清理能力的兜底方案：
//!   1. **阶段 1（主会话空闲退订，默认 20 分钟）**：对安全空闲（无活跃轮次/压缩/审批/活跃目标/排队/编辑/
//!      待删/运行中后台终端/在途会话锁）的非侧边主会话发 `thread/unsubscribe`，释放锁并推动
//!      `thread/loaded/list` 归零；与侧边会话既有的 3 小时/10 条策略（`side_idle.rs`）互不干扰；
//!   2. **阶段 2（私有服务全空闲整树换代，默认 10 分钟）**：当私有 `codex app-server` 的 `thread/loaded/list`
//!      归零、全安全空闲且检测到 `codex.exe` 下仍挂有非 `conhost.exe` 后代进程（MCP/泄漏子进程）并持续满
//!      10 分钟后，持有 `Runtime.connection` 锁原子断连并经 `codex_server::stop()` 整树清理旧进程树，
//!      随即无感重连至全新 0-MCP 私有服务；干净的 0-MCP 服务绝不空转重启。

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::{Mutex, OwnedMutexGuard};

use super::side_idle::safe_status;
use super::{CodexHarness, error};
use crate::codex_service::{ServiceDispatchGuard, ServiceDispatchPermit};

/// 用户确认的默认空闲阈值：主会话 20 分钟无活动自动退订；私有服务全空闲且有残留子进程时热待机 10 分钟换代。
pub(super) const MAIN_THREAD_IDLE_TIMEOUT: Duration = Duration::from_secs(20 * 60);
pub(super) const PRIVATE_SERVER_IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const RECLAIM_RPC_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug)]
pub(super) struct IdleReclaimPolicy {
    pub main_thread_idle_after: Duration,
    pub server_idle_after: Duration,
    pub rpc_timeout: Duration,
}

impl Default for IdleReclaimPolicy {
    fn default() -> Self {
        Self {
            main_thread_idle_after: MAIN_THREAD_IDLE_TIMEOUT,
            server_idle_after: PRIVATE_SERVER_IDLE_TIMEOUT,
            rpc_timeout: RECLAIM_RPC_TIMEOUT,
        }
    }
}

#[derive(Clone, Debug)]
struct TrackedMainThread {
    generation: String,
    last_activity: Instant,
    /// 重启/交接后从私有服务 `thread/loaded/list` 继承的未登记空闲线程（不在 `CodexHarness::loaded` 中）。
    inherited: bool,
    /// 若一次 `thread/unsubscribe` 已派发但回执未知，本代次不再盲目重放，直到原生明确卸载或换代重连。
    failed: bool,
}

#[derive(Default)]
pub(super) struct IdleReclaimState {
    generation: String,
    generation_index: u64,
    main_threads: HashMap<String, TrackedMainThread>,
    /// 私有服务连续满足“内存全空闲 + 存在非 conhost 后代进程”的起始时刻，绑定 `(server_generation, since)`。
    server_idle_since: Option<(String, Instant)>,
}

impl IdleReclaimState {
    pub fn connected(&mut self, generation: &str, index: u64) {
        if index <= self.generation_index {
            return;
        }
        self.generation = generation.to_owned();
        self.generation_index = index;
        self.main_threads
            .retain(|_, entry| entry.generation == generation);
        self.server_idle_since = None;
    }

    pub fn clear(&mut self) {
        self.main_threads.clear();
        self.server_idle_since = None;
    }

    pub fn reset_server_idle(&mut self) {
        self.server_idle_since = None;
    }

    /// 登记或刷新主会话活动时刻（加载、续跑、发消息、收到实时帧时调用）。
    pub fn touch_main(&mut self, id: &str, generation: &str, inherited: bool, now: Instant) {
        if id.is_empty() || generation.is_empty() {
            return;
        }
        self.server_idle_since = None;
        if let Some(existing) = self.main_threads.get_mut(id)
            && existing.generation == generation
        {
            existing.last_activity = now;
            if !inherited {
                existing.inherited = false;
                existing.failed = false;
            }
            return;
        }
        self.main_threads.insert(
            id.to_owned(),
            TrackedMainThread {
                generation: generation.to_owned(),
                last_activity: now,
                inherited,
                failed: false,
            },
        );
    }

    /// 若尚未登记该线程则以当前时刻开始追踪（用于重启继承或 `thread/loaded/list` 补登空闲线程）。
    pub fn track_if_absent(&mut self, id: &str, generation: &str, inherited: bool, now: Instant) {
        if id.is_empty() || generation.is_empty() {
            return;
        }
        if self
            .main_threads
            .get(id)
            .is_some_and(|entry| entry.generation == generation)
        {
            return;
        }
        self.main_threads.insert(
            id.to_owned(),
            TrackedMainThread {
                generation: generation.to_owned(),
                last_activity: now,
                inherited,
                failed: false,
            },
        );
    }

    pub fn remove_main(&mut self, id: &str) {
        self.main_threads.remove(id);
    }

    pub fn observe(&mut self, frame: &Value) {
        let method = frame["method"].as_str().unwrap_or("");
        match method {
            "harness/connected" => {
                self.connected(
                    frame[elves_protocol_types::internal_keys::KEY_GENERATION]
                        .as_str()
                        .unwrap_or(""),
                    frame[elves_protocol_types::internal_keys::KEY_GENERATION_INDEX]
                        .as_u64()
                        .unwrap_or(0),
                );
            }
            "harness/disconnected" => {
                let generation = frame[elves_protocol_types::internal_keys::KEY_GENERATION]
                    .as_str()
                    .unwrap_or("");
                self.main_threads
                    .retain(|_, entry| entry.generation != generation);
                self.server_idle_since = None;
            }
            "thread/closed" | "thread/unloaded" | "thread/deleted" => {
                if let Some(id) = frame["params"]["threadId"].as_str() {
                    self.main_threads.remove(id);
                }
            }
            "thread/status/changed" if frame["params"]["status"]["type"] == "notLoaded" => {
                if let Some(id) = frame["params"]["threadId"].as_str() {
                    self.main_threads.remove(id);
                }
            }
            _ => {
                if let Some(id) = frame["params"]["threadId"]
                    .as_str()
                    .or_else(|| frame["params"]["thread"]["id"].as_str())
                    .filter(|id| !id.is_empty())
                {
                    let now = Instant::now();
                    if let Some(entry) = self.main_threads.get_mut(id) {
                        entry.last_activity = now;
                    }
                    // 只要收到真实会话活动事件即重置私有服务全空闲计时。
                    if method.starts_with("turn/")
                        || method.starts_with("item/")
                        || method == "thread/started"
                        || method == "thread/status/changed"
                    {
                        self.server_idle_since = None;
                    }
                }
            }
        }
    }
}

struct MainIdleDispatch {
    state: Arc<Mutex<IdleReclaimState>>,
    id: String,
    generation: String,
    expected_activity: Instant,
}

struct MainIdlePermit(OwnedMutexGuard<IdleReclaimState>);

#[async_trait::async_trait]
impl ServiceDispatchGuard for MainIdleDispatch {
    async fn prepare_dispatch(&self) -> anyhow::Result<Box<dyn ServiceDispatchPermit>> {
        let state = self.state.clone().lock_owned().await;
        if state.main_threads.get(&self.id).is_none_or(|entry| {
            entry.generation != self.generation
                || entry.last_activity != self.expected_activity
                || entry.failed
        }) {
            return Err(error(409, "主会话已有新活动或状态已变化，空闲退订已取消"));
        }
        Ok(Box::new(MainIdlePermit(state)))
    }
}

impl ServiceDispatchPermit for MainIdlePermit {
    fn commit(
        self: Box<Self>,
        dispatch: Box<dyn FnOnce() -> anyhow::Result<()> + Send>,
    ) -> anyhow::Result<()> {
        let _state = &self.0;
        dispatch()
    }
}

fn is_method_not_found(err: &anyhow::Error) -> bool {
    err.downcast_ref::<super::runtime::UnsupportedMethod>()
        .is_some()
        || err
            .downcast_ref::<super::super::ApiError>()
            .is_some_and(|api| {
                api.error_kind() == elves_protocol_types::ElvesErrorKind::MethodNotSupported
            })
        || elves_protocol_types::classify_codex_rpc_error(None, None, &format!("{err:#}"))
            == elves_protocol_types::ElvesErrorKind::MethodNotSupported
}

impl CodexHarness {
    pub(super) async fn touch_main_thread_loaded(&self, id: &str, generation: &str) {
        self.idle_reclaim
            .lock()
            .await
            .touch_main(id, generation, false, Instant::now());
    }

    pub(super) async fn track_inherited_main_thread(&self, id: &str, generation: &str) {
        self.idle_reclaim
            .lock()
            .await
            .track_if_absent(id, generation, true, Instant::now());
    }

    pub(super) async fn is_known_side_thread(&self, id: &str) -> bool {
        {
            let projection = self.projection.read().await;
            if projection.sides.threads.contains_key(id)
                || projection.persistent_sides.contains_key(id)
            {
                return true;
            }
        }
        self.store_read().0.persistent_sides.contains_key(id)
    }

    /// 核对指定主会话在 Elves 内存投影、持久化存储与开放命令表中是否完全安全空闲。
    async fn main_thread_safe_to_unload(&self, id: &str) -> bool {
        {
            let projection = self.projection.read().await;
            // 侧边会话交由 `side_idle` 专管（保留其 3 小时 / 10 条策略），此处严禁越界处理。
            if projection.sides.threads.contains_key(id)
                || projection.persistent_sides.contains_key(id)
                || projection.is_deleted(id)
                || projection.active.contains_key(id)
                || projection.compactions.contains_key(id)
                || projection.pending_compaction_models.contains_key(id)
                || !projection.requests_for(id).is_empty()
                || projection
                    .threads
                    .get(id)
                    .is_some_and(|thread| thread["goal"]["status"] == "active")
            {
                return false;
            }
        }
        {
            let open_commands = self.open_commands.lock().await;
            if open_commands.values().any(|cmd| cmd.thread_id == id) {
                return false;
            }
        }
        let store = self.store.lock().await;
        if store.data.persistent_sides.contains_key(id)
            || store.data.deletions.contains_key(id)
            || store.data.compaction_model_restores.contains_key(id)
            || store.data.queues.get(id).is_some_and(|q| !q.is_empty())
            || store.data.edits.values().any(|edit| {
                edit.thread_id == id && !matches!(edit.state.as_str(), "committed" | "canceled")
            })
        {
            return false;
        }
        true
    }

    /// 阶段 1：扫描并优雅退订连续安全空闲满 `policy.main_thread_idle_after`（默认 20 分钟）的 Codex 主会话。
    /// 不干扰侧边会话；未达阈值时不发起任何原生 RPC。
    pub(super) async fn reclaim_idle_main_threads(&self, policy: &IdleReclaimPolicy) -> usize {
        if !self.enabled.load(Ordering::Acquire) {
            return 0;
        }
        let now = Instant::now();
        let candidates: Vec<(String, String, Instant, bool)> = {
            let state = self.idle_reclaim.lock().await;
            state
                .main_threads
                .iter()
                .filter(|(_, entry)| {
                    !entry.failed
                        && now.saturating_duration_since(entry.last_activity)
                            >= policy.main_thread_idle_after
                })
                .map(|(id, entry)| {
                    (
                        id.clone(),
                        entry.generation.clone(),
                        entry.last_activity,
                        entry.inherited,
                    )
                })
                .collect()
        };
        if candidates.is_empty() {
            return 0;
        }
        let mut unsubscribed = 0usize;
        for (id, generation, last_activity, inherited) in candidates {
            if !self.enabled.load(Ordering::Acquire) {
                break;
            }
            if !self.main_thread_safe_to_unload(&id).await {
                if let Some(entry) = self.idle_reclaim.lock().await.main_threads.get_mut(&id)
                    && entry.generation == generation
                {
                    entry.last_activity = Instant::now();
                }
                continue;
            }
            let lock = self.thread_lock(&id).await;
            let Ok(_serial) = lock.try_lock() else {
                continue;
            };
            if !self.main_thread_safe_to_unload(&id).await {
                continue;
            }
            if !inherited && self.loaded.lock().await.get(&id) != Some(&generation) {
                self.idle_reclaim.lock().await.remove_main(&id);
                continue;
            }
            // 1) 精确核对原生后台终端：仅当明确为空时放行，查询失败或非空均保守保留。
            if self
                .existing_thread_has_background_terminals(&id, &generation, policy.rpc_timeout)
                .await
                != Some(false)
            {
                if let Some(entry) = self.idle_reclaim.lock().await.main_threads.get_mut(&id)
                    && entry.generation == generation
                {
                    entry.last_activity = Instant::now();
                }
                continue;
            }
            // 2) 原生 `thread/read` 二次核对：确认非侧边、非临时、且状态为安全空闲。
            let identity = match tokio::time::timeout(
                policy.rpc_timeout,
                self.runtime.idle_side_request(&generation, &id, None),
            )
            .await
            {
                Ok(Ok(Some(identity))) => identity,
                _ => continue,
            };
            let raw = &identity["thread"];
            if raw["id"] != id
                || raw["ephemeral"] == true
                || crate::codex_service::attached_parent_id(raw).is_some()
                || !safe_status(&raw["status"])
            {
                if raw["ephemeral"] == true
                    || crate::codex_service::attached_parent_id(raw).is_some()
                {
                    self.idle_reclaim.lock().await.remove_main(&id);
                } else if let Some(entry) = self.idle_reclaim.lock().await.main_threads.get_mut(&id)
                    && entry.generation == generation
                {
                    entry.last_activity = Instant::now();
                }
                continue;
            }
            // 若该线程是某主会话派生的子智能体且父会话当前仍在加载中（含重启继承的主会话），不单独提前退订子智能体。
            if let Some(parent_id) = raw
                .pointer("/source/subagent/thread_spawn/parent_thread_id")
                .or_else(|| raw.pointer("/source/subAgent/threadSpawn/parentThreadId"))
                .and_then(Value::as_str)
            {
                let parent_loaded = self.loaded.lock().await.get(parent_id) == Some(&generation)
                    || self
                        .idle_reclaim
                        .lock()
                        .await
                        .main_threads
                        .get(parent_id)
                        .is_some_and(|entry| entry.generation == generation);
                if parent_loaded {
                    continue;
                }
            }
            // 3) 原生 `thread/goal/get` 核对：存在 active 目标时绝不退订。
            match tokio::time::timeout(
                policy.rpc_timeout,
                self.runtime.idle_side_goal(&generation, &id),
            )
            .await
            {
                Ok(Ok(Some(goal)))
                    if goal.get("goal") == Some(&Value::Null)
                        || matches!(
                            goal["goal"]["status"].as_str(),
                            Some("paused" | "complete" | "blocked")
                        ) => {}
                Ok(Err(err)) if is_method_not_found(&err) => {}
                _ => {
                    if let Some(entry) = self.idle_reclaim.lock().await.main_threads.get_mut(&id)
                        && entry.generation == generation
                    {
                        entry.last_activity = Instant::now();
                    }
                    continue;
                }
            }
            if !self.main_thread_safe_to_unload(&id).await || !self.enabled.load(Ordering::Acquire)
            {
                continue;
            }
            // 4) 经 `MainIdleDispatch` 守卫在写入管道最后一刻原子复核活动时间未变后派发 `thread/unsubscribe`。
            let guard = MainIdleDispatch {
                state: self.idle_reclaim.clone(),
                id: id.clone(),
                generation: generation.clone(),
                expected_activity: last_activity,
            };
            let result = tokio::time::timeout(
                policy.rpc_timeout,
                self.runtime
                    .idle_side_request(&generation, &id, Some(&guard)),
            )
            .await;
            let result = match result {
                Ok(res) => res,
                Err(_) => Err(error(504, "主会话空闲退订超时")),
            };
            let canceled = result.as_ref().err().is_some_and(|failure| {
                failure
                    .downcast_ref::<crate::service_transport::DispatchFailure>()
                    .is_some_and(|failure| !failure.dispatched)
            });
            let confirmed = matches!(&result, Ok(Some(response)) if matches!(
                response["status"].as_str(),
                Some("unsubscribed" | "notLoaded" | "notSubscribed")
            ));
            {
                let mut state = self.idle_reclaim.lock().await;
                if confirmed {
                    state.main_threads.remove(&id);
                } else if !canceled
                    && let Some(entry) = state.main_threads.get_mut(&id)
                    && entry.generation == generation
                {
                    entry.failed = true;
                }
            }
            if canceled {
                continue;
            }
            if !confirmed {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "remote_access.codex_main_idle_unsubscribe_failed",
                    json!({"threadId": id, "error": format!("{result:?}")}),
                );
                continue;
            }
            {
                let mut loaded = self.loaded.lock().await;
                if loaded.get(&id) == Some(&generation) {
                    loaded.remove(&id);
                }
            }
            self.runtime.invalidate_read(&id).await;
            self.runtime.invalidate_read("thread/loaded/list").await;
            {
                let mut projection = self.projection.write().await;
                if projection.generation == generation
                    && let Some(thread) = projection.threads.get_mut(&id)
                {
                    thread["status"] = json!({"type": "notLoaded"});
                }
            }
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "remote_access.codex_main_idle_unsubscribed",
                json!({
                    "threadId": id,
                    "inherited": inherited,
                    "idleMs": now.saturating_duration_since(last_activity).as_millis() as u64,
                }),
            );
            unsubscribed += 1;
        }
        unsubscribed
    }

    async fn private_server_memory_idle(&self) -> bool {
        if !self.loaded.lock().await.is_empty() || !self.open_commands.lock().await.is_empty() {
            return false;
        }
        if !self.store.lock().await.data.release_blockers().is_empty() {
            return false;
        }
        {
            let projection = self.projection.read().await;
            if !projection.active.is_empty()
                || !projection.compactions.is_empty()
                || !projection.pending_compaction_models.is_empty()
                || !projection.requests.is_empty()
                || projection
                    .sides
                    .threads
                    .values()
                    .any(|side| !side.closed && !side.expired)
            {
                return false;
            }
        }
        self.runtime.pending_methods().await.is_empty()
    }

    async fn measure_server_descendants(
        &self,
        server: crate::codex_server::PrivateServer,
    ) -> usize {
        #[cfg(test)]
        if let Some(count) = *self
            .test_server_descendant_count
            .lock()
            .unwrap_or_else(|e| e.into_inner())
        {
            return count;
        }
        tokio::task::spawn_blocking(move || {
            crate::codex_server::non_conhost_descendant_count_for_server(&server)
        })
        .await
        .unwrap_or(0)
    }

    /// 阶段 2：当私有 `codex app-server` 持续全空闲满 `policy.server_idle_after`（默认 10 分钟），
    /// 且存在非 `conhost.exe` 残留子进程（MCP/包装器）时，整树停止旧服务清理全部泄漏进程并无感重建干净服务。
    pub(super) async fn recycle_idle_private_server(&self, policy: &IdleReclaimPolicy) -> bool {
        if !self.enabled.load(Ordering::Acquire)
            || crate::instance_settings::runtime::is_upgrading("codex:local")
        {
            self.idle_reclaim.lock().await.server_idle_since = None;
            return false;
        }
        if self.active_calls.load(Ordering::Acquire) > 0 {
            return false;
        }
        let Some(connection) = self.runtime.existing_task_connection().await else {
            self.idle_reclaim.lock().await.server_idle_since = None;
            return false;
        };
        let Some(server) = connection.server.clone() else {
            // stdio 模式由 Harness 自身 Job Object 管理，不涉及跨天私有服务换代。
            self.idle_reclaim.lock().await.server_idle_since = None;
            return false;
        };
        let generation = connection.generation.clone();
        drop(connection);
        if !self.private_server_memory_idle().await {
            self.idle_reclaim.lock().await.server_idle_since = None;
            return false;
        }
        let descendant_count = self.measure_server_descendants(server.clone()).await;
        if descendant_count == 0 {
            // 干净的 0-MCP 服务没有任何待清理后代进程，绝不空转反复重启。
            self.idle_reclaim.lock().await.server_idle_since = None;
            return false;
        }
        let now = Instant::now();
        let idle_elapsed = {
            let mut state = self.idle_reclaim.lock().await;
            let started = match &state.server_idle_since {
                Some((saved_gen, since)) if saved_gen == &server.generation => *since,
                _ => {
                    state.server_idle_since = Some((server.generation.clone(), now));
                    now
                }
            };
            now.saturating_duration_since(started)
        };
        if idle_elapsed < policy.server_idle_after {
            return false;
        }

        // 期满后执行原生严格核对：
        // 1) 确认私有服务 `thread/loaded/list` 为空；若仍存在未登记的历史/继承线程，先纳入阶段 1 追踪，不强行换代。
        let loaded_ids = match self
            .runtime
            .existing_loaded_list(&generation, policy.rpc_timeout)
            .await
        {
            Ok(Some(ids)) => ids,
            _ => return false,
        };
        if !loaded_ids.is_empty() {
            for id in loaded_ids {
                if !self.is_known_side_thread(&id).await {
                    self.track_inherited_main_thread(&id, &generation).await;
                }
            }
            self.idle_reclaim.lock().await.server_idle_since = None;
            return false;
        }
        // 2) 复用关停最高级别阻塞检查，确保无在途 RPC、无遗留队列/编辑/删除、无运行中任务。
        if !self
            .release_blockers(Duration::from_millis(200))
            .await
            .is_empty()
        {
            self.idle_reclaim.lock().await.server_idle_since = None;
            return false;
        }
        if self.active_calls.load(Ordering::Acquire) > 0 {
            return false;
        }

        // 3) 持有 `Runtime.connection` 锁原子断连 + 整树停止旧私有服务，阻断并发 `poll_health()` 抢连旧 socket。
        #[cfg(test)]
        let recycled = {
            let counter = self.test_recycle_stop_count.clone();
            self.runtime
                .recycle_private_server(&generation, &server.generation, move |_| {
                    counter.fetch_add(1, Ordering::AcqRel);
                    Ok(())
                })
                .await
        };
        #[cfg(not(test))]
        let recycled = self
            .runtime
            .recycle_private_server(&generation, &server.generation, crate::codex_server::stop)
            .await;

        let Ok(true) = recycled else {
            if let Err(err) = recycled {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "remote_access.codex_server.idle_recycle_failed",
                    json!({"processId": server.process_id, "error": format!("{err:#}")}),
                );
            }
            return false;
        };

        self.loaded.lock().await.clear();
        self.side_idle.lock().await.clear_loaded();
        self.open_commands.lock().await.clear();
        self.idle_reclaim.lock().await.clear();
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "remote_access.codex_server.idle_recycled",
            json!({
                "oldProcessId": server.process_id,
                "descendantCount": descendant_count,
                "idleMs": idle_elapsed.as_millis() as u64,
            }),
        );
        // 换代后立即静默预热重连至全新 0-MCP 私有服务，避免前端或 `poll_health()` 看到短暂断连闪烁。
        #[cfg(not(test))]
        if let Ok(connection) = self.runtime.connection().await {
            self.side_idle
                .lock()
                .await
                .connected(&connection.generation, connection.generation_index);
            self.idle_reclaim
                .lock()
                .await
                .connected(&connection.generation, connection.generation_index);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codex_service::{RunningService, ServiceTransport};

    const MOCK_IDLE_ENGINE_SCRIPT: &str = r#"
const readline = require("readline");
const state = {
  loaded: [],
  threads: {},
  backgroundTerminals: {},
  goals: {},
  unsubscribed: [],
};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const id = req.id;
  if (id === undefined || id === null) return;
  const method = req.method || "";
  const params = req.params || {};
  const reply = (result) => process.stdout.write(JSON.stringify({ id, result }) + "\n");
  if (method === "initialize") {
    return reply({ userAgent: "codex-idle-reclaim-test" });
  }
  if (method === "test/configure") {
    if (Array.isArray(params.loaded)) state.loaded = params.loaded.slice();
    if (params.threads) state.threads = params.threads;
    if (params.backgroundTerminals) state.backgroundTerminals = params.backgroundTerminals;
    if (params.goals) state.goals = params.goals;
    if (params.resetUnsubscribed) state.unsubscribed = [];
    return reply({ ok: true });
  }
  if (method === "test/unsubscribed") {
    return reply({ items: state.unsubscribed });
  }
  if (method === "thread/loaded/list") {
    return reply({ data: state.loaded, nextCursor: null });
  }
  if (method === "thread/read") {
    const tid = params.threadId;
    const raw = state.threads[tid] || { id: tid, status: { type: "idle" }, ephemeral: false };
    return reply({ thread: raw });
  }
  if (method === "thread/backgroundTerminals/list") {
    const tid = params.threadId;
    return reply({ data: state.backgroundTerminals[tid] || [], nextCursor: null });
  }
  if (method === "thread/goal/get") {
    const tid = params.threadId;
    return reply({ goal: Object.prototype.hasOwnProperty.call(state.goals, tid) ? state.goals[tid] : null });
  }
  if (method === "thread/unsubscribe") {
    const tid = params.threadId;
    state.unsubscribed.push(tid);
    state.loaded = state.loaded.filter((x) => x !== tid);
    return reply({ status: "unsubscribed" });
  }
  return reply({});
});
"#;

    async fn mock_private_harness() -> (tempfile::TempDir, Arc<CodexHarness>, String) {
        let dir = tempfile::tempdir().expect("创建临时测试目录失败");
        let service = CodexHarness::new(dir.path()).expect("创建 CodexHarness 失败");
        service.enabled.store(true, Ordering::Release);
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args(["-e", MOCK_IDLE_ENGINE_SCRIPT])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        let mut process = RunningService::for_test_with_transport(
            command.spawn().expect("启动隔离测试引擎失败"),
            ServiceTransport::PrivateServer,
        )
        .expect("构造私有测试服务失败");
        process.server = Some(crate::codex_server::PrivateServer {
            generation: "srv-idle-test-1".into(),
            process_id: 424_242,
            process_created: 1,
            socket: dir.path().join("app-server.sock"),
            cli_path: dir.path().join("codex.exe"),
            cli_version: "0.174.0".into(),
            codex_home: dir.path().to_path_buf(),
            started_at_ms: 1,
        });
        service.install_test_process(process).await;
        service.prepare().await.expect("隔离测试引擎连接失败");
        let generation = service
            .runtime
            .existing_task_connection()
            .await
            .expect("测试连接缺失")
            .generation
            .clone();
        // 等待初始 harness/connected 与空的 reattach-running 结束，避免干扰后续断言。
        tokio::time::sleep(Duration::from_millis(40)).await;
        (dir, service, generation)
    }

    #[test]
    fn idle_reclaim_state_ignores_stale_generation_and_resets_server_idle_on_activity() {
        let mut state = IdleReclaimState::default();
        let now = Instant::now();
        state.connected("gen-2", 2);
        state.touch_main("main-1", "gen-2", false, now);
        state.server_idle_since = Some(("srv-1".into(), now));

        // 迟到的旧连接事件不能清掉新代次的主会话追踪。
        state.observe(
            &json!({"method": "harness/connected", "_generation": "gen-1", "_generationIndex": 1}),
        );
        state.observe(&json!({"method": "harness/disconnected", "_generation": "gen-1"}));
        assert!(state.main_threads.contains_key("main-1"));

        // 收到 turn/started 实时活动事件必须刷新 last_activity 并清零私有服务全空闲计时。
        state.observe(&json!({
            "method": "turn/started",
            "params": {"threadId": "main-1"}
        }));
        assert!(state.server_idle_since.is_none());

        // 原生卸载事件自动移除对应主会话追踪。
        state.observe(&json!({
            "method": "thread/status/changed",
            "params": {"threadId": "main-1", "status": {"type": "notLoaded"}}
        }));
        assert!(!state.main_threads.contains_key("main-1"));
    }

    #[tokio::test]
    async fn reclaim_idle_main_threads_unsubscribes_safe_idle_and_protects_busy_or_background_or_goal_or_side()
     {
        let (_dir, service, generation) = mock_private_harness().await;
        let ids = [
            "main-idle",
            "main-bg",
            "main-goal",
            "main-running",
            "side-persistent",
        ];
        service
            .runtime
            .request(
                "test/configure",
                json!({
                    "loaded": ids,
                    "threads": {
                        "main-idle": {"id": "main-idle", "status": {"type": "idle"}, "ephemeral": false},
                        "main-bg": {"id": "main-bg", "status": {"type": "idle"}, "ephemeral": false},
                        "main-goal": {"id": "main-goal", "status": {"type": "idle"}, "ephemeral": false},
                        "main-running": {"id": "main-running", "status": {"type": "active"}, "ephemeral": false},
                        "side-persistent": {"id": "side-persistent", "status": {"type": "idle"}, "ephemeral": false}
                    },
                    "backgroundTerminals": {
                        "main-bg": [{"itemId": "cmd-1", "processId": "p-1"}]
                    },
                    "goals": {
                        "main-goal": {"status": "active"}
                    }
                }),
                None,
            )
            .await
            .unwrap();

        {
            let mut loaded = service.loaded.lock().await;
            for id in ids {
                loaded.insert(id.to_owned(), generation.clone());
            }
        }
        service
            .projection
            .write()
            .await
            .persistent_sides
            .insert("side-persistent".to_owned(), "parent-1".to_owned());
        {
            let stale = Instant::now() - Duration::from_secs(120);
            let mut state = service.idle_reclaim.lock().await;
            for id in ids {
                state.touch_main(id, &generation, false, stale);
            }
        }

        let policy = IdleReclaimPolicy {
            main_thread_idle_after: Duration::from_secs(60),
            server_idle_after: Duration::from_secs(60),
            rpc_timeout: Duration::from_secs(5),
        };
        let count = service.reclaim_idle_main_threads(&policy).await;
        assert_eq!(count, 1, "只有完全安全空闲的主会话允许被自动退订");

        let unsubscribed = service
            .runtime
            .request("test/unsubscribed", json!({}), None)
            .await
            .unwrap();
        assert_eq!(unsubscribed["items"], json!(["main-idle"]));

        let loaded = service.loaded.lock().await;
        assert!(!loaded.contains_key("main-idle"));
        for protected in ["main-bg", "main-goal", "main-running", "side-persistent"] {
            assert!(
                loaded.contains_key(protected),
                "受保护会话 {protected} 不应被阶段 1 空闲退订"
            );
        }
        drop(loaded);

        service.enabled.store(false, Ordering::Release);
        service.runtime.shutdown().await;
    }

    #[tokio::test]
    async fn recycle_idle_private_server_respects_descendants_loaded_threads_and_idle_window() {
        let (_dir, service, _generation) = mock_private_harness().await;
        let policy = IdleReclaimPolicy {
            main_thread_idle_after: Duration::from_secs(60),
            server_idle_after: Duration::from_secs(30),
            rpc_timeout: Duration::from_secs(5),
        };

        // 1) 干净的 0-MCP 服务（无非 conhost 后代进程）绝不空转换代。
        *service.test_server_descendant_count.lock().unwrap() = Some(0);
        assert!(!service.recycle_idle_private_server(&policy).await);
        assert_eq!(service.test_recycle_stop_count.load(Ordering::Acquire), 0);
        assert!(
            service
                .idle_reclaim
                .lock()
                .await
                .server_idle_since
                .is_none()
        );

        // 2) 存在残留后代进程但私有服务内仍有未登记的继承线程时：期满核对后拒绝换代，并把线程纳入阶段 1 追踪。
        *service.test_server_descendant_count.lock().unwrap() = Some(4);
        service
            .runtime
            .request("test/configure", json!({"loaded": ["inherited-1"]}), None)
            .await
            .unwrap();
        assert!(!service.recycle_idle_private_server(&policy).await);
        service.idle_reclaim.lock().await.server_idle_since = Some((
            "srv-idle-test-1".into(),
            Instant::now() - Duration::from_secs(60),
        ));
        assert!(!service.recycle_idle_private_server(&policy).await);
        assert_eq!(service.test_recycle_stop_count.load(Ordering::Acquire), 0);
        assert!(
            service
                .idle_reclaim
                .lock()
                .await
                .main_threads
                .get("inherited-1")
                .is_some_and(|entry| entry.inherited),
            "未登记的已加载线程必须转交阶段 1 追踪，而不是强行换代"
        );

        // 3) 私有服务已加载线程归零 + 持续空闲满阈值 + 存在残留后代进程：原子断连并整树回收旧私有服务。
        service
            .runtime
            .request("test/configure", json!({"loaded": []}), None)
            .await
            .unwrap();
        assert!(!service.recycle_idle_private_server(&policy).await);
        service.idle_reclaim.lock().await.server_idle_since = Some((
            "srv-idle-test-1".into(),
            Instant::now() - Duration::from_secs(60),
        ));
        assert!(service.recycle_idle_private_server(&policy).await);
        assert_eq!(service.test_recycle_stop_count.load(Ordering::Acquire), 1);
        assert!(
            !service.runtime.has_live_connection().await,
            "换代停止旧服务后旧连接必须已经断开"
        );

        service.enabled.store(false, Ordering::Release);
        service.runtime.shutdown().await;
    }
}
