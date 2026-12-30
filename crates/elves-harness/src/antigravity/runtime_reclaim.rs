//! 空闲 `agy acp` 会话与共享宿主两级回收。
//!
//! 用户决定（2026-12-07 共享 `agy acp` 进程池方案）：
//! - **阶段 1（会话级分离）**：每 30 秒扫描一次活跃挂载会话，距最近一次收发属于该会话的帧超过
//!   5 分钟（`idle_after`）或同实例活跃会话数超出上限（`max_per_instance = 8`）时，仅对该会话
//!   执行 `session/close` + `acp_pool.detach_session`，绝不打断同共享宿主上正在执行的其他会话；
//! - **阶段 2（宿主级回收）**：`Draining` 宿主在活跃会话与预占位归零后立即优雅退出整棵进程树
//!   （释放 Windows `.db` 句柄、唤醒路线 2 延迟补删与 `agy_update` 空闲计数）；`Active` 宿主在活跃
//!   归零后热待机 5 分钟（`idle_after`），期满仍空则优雅退出，衔接 `agy_update` 的 10 分钟空闲更新窗口。
//!
//! 为什么回收是安全的：会话正文和历史都在盘上，下一次发送时 `ensure_runtime` 会自动复用同组存活宿主
//! 或拉起新宿主并执行 `session/resume`，不丢失任何对话历史。
//!
//! 绝不回收的情形（都按“仍在忙”处理，只会让会话或宿主多活一会儿，不会破坏会话）：
//! - 会话正在执行、被动唤醒中、压缩中，或有待处理的审批/问答；
//! - 该会话还有已发出未回执的请求，或正持有会话锁的操作；
//! - 本会话有已登记的后台命令、定时器或待回信子代理：官方 ACP 没有查询后台任务是否存活的接口
//!   （见 product-behavior 的后台任务边界），回收会连同用户让 agy 在后台跑的命令一起结束，
//!   所以保护它（最多保护 `background_pin_max` = 4 小时），同时将该会话所在共享 `Active` 宿主标为
//!   `Draining`，避免后续新会话继续粘连在受长时保护的宿主上。
//!
//! 回收走优雅关闭（先 `session/close`，宿主退出时再关闭 stdin 等原生 CLI 自行落盘退出，超时才强杀整棵进程树），
//! 因为直接强杀会留下过期的 RUNNING 摘要。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::json;

use super::{ActiveRuntime, Antigravity};

/// 回收参数。生产环境用 `Default`；测试传入更小的数值，不依赖真实等待。
#[derive(Clone, Copy, Debug)]
pub(super) struct ReclaimPolicy {
    /// 距最近一次收发帧超过多久视为空闲（用户确认的默认值 5 分钟）。
    pub idle_after: Duration,
    /// 仅由 `warmSession` 预热拉起且尚未挂载过任何会话的空宿主回收上限（跨后端统一 120 秒，见 `session_warm::WARM_IDLE_RECLAIM`）。
    pub warm_idle_after: Duration,
    /// 同一实例最多保留的会话进程数（用户确认的默认值 8）。
    pub max_per_instance: usize,
    /// 因数量超限被关闭的进程至少要安静多久，避免刚收尾的会话被立刻关掉。
    pub cap_min_idle: Duration,
    /// 有未结算后台命令的会话最多被保护多久（参照 T3 Code 的 4 小时上限）。
    pub background_pin_max: Duration,
    /// 优雅关闭最多等多久，超时强杀整棵进程树。
    pub graceful_wait: Duration,
}

impl Default for ReclaimPolicy {
    fn default() -> Self {
        Self {
            idle_after: Duration::from_secs(5 * 60),
            warm_idle_after: crate::session_warm::WARM_IDLE_RECLAIM,
            max_per_instance: 8,
            cap_min_idle: Duration::from_secs(30),
            background_pin_max: Duration::from_secs(4 * 60 * 60),
            graceful_wait: Duration::from_secs(5),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ReclaimReason {
    Idle,
    OverLimit,
    BackgroundPinExpired,
    WriterBroken,
}

impl ReclaimReason {
    fn label(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::OverLimit => "overLimit",
            Self::BackgroundPinExpired => "backgroundPinExpired",
            Self::WriterBroken => "writerBroken",
        }
    }
}

struct Candidate {
    thread_id: String,
    runtime: Arc<ActiveRuntime>,
    idle: Duration,
    busy: bool,
    pinned: bool,
}

/// 会话维度的忙闲快照（来自已发布的存档，不持有写锁）。
struct SessionState {
    instance_id: String,
    busy: bool,
    pinned: bool,
}

impl Antigravity {
    /// 扫描一遍活跃会话与共享宿主池并执行两级回收，返回本轮回收的会话与宿主总数。
    pub(super) async fn reclaim_runtimes(self: &Arc<Self>, policy: &ReclaimPolicy) -> usize {
        let mut reclaimed = 0usize;

        // 阶段 1：会话级分离（共享宿主只 session/close + detach，不杀同进程其他活跃会话）。
        let snapshot: Vec<(String, Arc<ActiveRuntime>)> = self
            .runtimes
            .lock()
            .await
            .iter()
            .map(|(id, runtime)| (id.clone(), runtime.clone()))
            .collect();
        if !snapshot.is_empty() {
            // 后台结束不一定产生新一轮或通知网页；仅给已有等待的空闲挂载核对磁盘水位，
            // 文件未变复用已发布快照。绝不在持有 saved/requests/runtimes 锁时等待文件读取。
            let pinned_ids: Vec<_> = {
                let saved = self.saved.read_snapshot();
                snapshot
                    .iter()
                    .filter(|(id, rt)| {
                        rt.client.is_live()
                            && saved
                                .conversations
                                .get(id)
                                .is_some_and(|c| !c.active() && c.has_pending_native_wait())
                    })
                    .map(|(id, _)| id.clone())
                    .collect()
            };
            futures_util::stream::iter(pinned_ids)
                .for_each_concurrent(4, |id| async move {
                    self.sync_local_transcript_if_available(&id).await;
                })
                .await;
            let waiting = self.waiting_request_thread_ids().await;
            let states: HashMap<String, SessionState> =
                self.saved
                    .read_snapshot()
                    .conversations
                    .iter()
                    .filter(|(id, _)| snapshot.iter().any(|(thread_id, _)| thread_id == *id))
                    .map(|(id, c)| {
                        let pinned = c.has_pending_native_wait();
                        let is_side = c.is_side();
                        let side_busy = is_side
                            && (self.is_side_viewed(id)
                                || !c.remote_queue.messages.is_empty()
                                || c.remote_queue.edits.values().any(|e| {
                                    !matches!(e.state.as_str(), "committed" | "canceled")
                                }));
                        (
                            id.clone(),
                            SessionState {
                                instance_id: c.config.instance_id(),
                                busy: c.deleted
                                    || c.active()
                                    || c.compacting()
                                    || waiting.contains(id)
                                    || side_busy,
                                pinned,
                            },
                        )
                    })
                    .collect();

            let mut by_instance: HashMap<String, Vec<Candidate>> = HashMap::new();
            for (thread_id, runtime) in snapshot {
                // 已退出的进程不占资源，但顺手移除仍留在 self.runtimes 中的死连接引用，避免长期占用内存与持有 ProcessTree 句柄。
                if !runtime.client.is_live() {
                    let mut detached_dead_host: Option<(
                        Arc<super::acp_pool::AcpHost>,
                        String,
                        u64,
                    )> = None;
                    let mut removed_dead_native: Option<String> = None;
                    {
                        let mut runtimes = self.runtimes.lock().await;
                        if runtimes
                            .get(&thread_id)
                            .is_some_and(|cur| Arc::ptr_eq(cur, &runtime))
                        {
                            runtimes.remove(&thread_id);
                            removed_dead_native = Some(runtime.native_session_id.clone());
                            if let Some(host) = &runtime.host {
                                detached_dead_host = Some((
                                    host.clone(),
                                    runtime.native_session_id.clone(),
                                    runtime.attach_token,
                                ));
                            }
                        }
                    }
                    let removed_dead = removed_dead_native.is_some();
                    if let Some(dead_sid) = removed_dead_native
                        && let Some(inst_id) = self
                            .saved
                            .read_snapshot()
                            .conversations
                            .get(&thread_id)
                            .map(|c| c.config.instance_id())
                    {
                        self.invalidate_read_occupancy_cache(&inst_id, &dead_sid);
                    }
                    if let Some((host, sid, token)) = detached_dead_host {
                        self.acp_pool
                            .detach_session_with_token(&host, &sid, Some(token), true);
                    }
                    if removed_dead {
                        self.notify_permission_settled_on_runtime_detached(
                            &thread_id,
                            runtime.dangerously_skip_permissions,
                        )
                        .await;
                    }
                    continue;
                }
                let Some(state) = states.get(&thread_id) else {
                    continue;
                };
                // 若该共享宿主写入器已断链，或存在未结算后台命令（需保护至多 4 小时）的会话挂在 Active 共享宿主上时，
                // 主动把该宿主降级为 Draining，让新会话路由到全新宿主，避免坏宿主或长时保护污染同组新会话。
                if !runtime.client.is_healthy_for_pool()
                    && let Some(host) = &runtime.host
                    && host.state() == super::acp_pool::HostState::Active
                {
                    self.acp_pool.drain_host(host, "writer_broken");
                } else if state.pinned
                    && let Some(host) = &runtime.host
                    && host.state() == super::acp_pool::HostState::Active
                {
                    self.acp_pool.drain_host(host, "background_command_pinned");
                }
                let busy = state.busy
                    || runtime.has_pending_elicitation()
                    || runtime.has_in_flight_requests().await;
                by_instance
                    .entry(state.instance_id.clone())
                    .or_default()
                    .push(Candidate {
                        idle: runtime.idle_for(),
                        thread_id,
                        runtime,
                        busy,
                        pinned: state.pinned,
                    });
            }

            let mut chosen: Vec<(Candidate, ReclaimReason)> = Vec::new();
            for (_, list) in by_instance {
                let total = list.len();
                let mut kept: Vec<Candidate> = Vec::new();
                let mut closing = 0usize;
                for candidate in list {
                    if candidate.busy {
                        kept.push(candidate);
                    } else if !candidate.pinned && !candidate.runtime.client.is_healthy_for_pool() {
                        closing += 1;
                        chosen.push((candidate, ReclaimReason::WriterBroken));
                    } else if !candidate.pinned && candidate.idle >= policy.idle_after {
                        closing += 1;
                        chosen.push((candidate, ReclaimReason::Idle));
                    } else if candidate.pinned && candidate.idle >= policy.background_pin_max {
                        closing += 1;
                        chosen.push((candidate, ReclaimReason::BackgroundPinExpired));
                    } else {
                        kept.push(candidate);
                    }
                }
                let excess = (total - closing).saturating_sub(policy.max_per_instance);
                if excess > 0 {
                    // 数量超限：只在没有执行、没有后台命令、且已安静一小会的会话里，从空闲最久的开始分离。
                    kept.retain(|c| !c.busy && !c.pinned && c.idle >= policy.cap_min_idle);
                    kept.sort_by(|a, b| b.idle.cmp(&a.idle));
                    chosen.extend(
                        kept.into_iter()
                            .take(excess)
                            .map(|c| (c, ReclaimReason::OverLimit)),
                    );
                }
            }

            for (candidate, reason) in chosen {
                if !self.is_accepting() {
                    return reclaimed;
                }
                if self.reclaim_one(&candidate, reason, policy).await {
                    reclaimed += 1;
                }
            }
        }

        // 阶段 2：宿主级回收（即使 self.runtimes 为空也必须执行，用于回收热待机期满的 Active 宿主与已空的 Draining 宿主）。
        if !self.is_accepting() {
            return reclaimed;
        }
        reclaimed += self.reclaim_idle_hosts(policy).await;
        reclaimed
    }

    /// 扫描共享宿主池：
    /// 1) `Draining` 且活跃归零的宿主立即优雅退出（释放 Windows `.db` 句柄并触发延迟补删）；
    /// 2) `Active` 且空置时长达到 `policy.idle_after`（默认 5 分钟）的宿主优雅退出（衔接 `agy_update` 空闲窗口）；
    /// 3) 同实例存活宿主总数超 `policy.max_per_instance` 时，按空置最久优先关闭已安静至少 `cap_min_idle` 的空 `Active` 宿主。
    async fn reclaim_idle_hosts(&self, policy: &ReclaimPolicy) -> usize {
        use super::acp_pool::HostState;

        let live_hosts = self.acp_pool.snapshot_live_hosts();
        if live_hosts.is_empty() {
            return 0;
        }

        let mut reclaimed = 0usize;
        let mut remaining_by_instance: HashMap<String, Vec<Arc<super::acp_pool::AcpHost>>> =
            HashMap::new();

        for host in live_hosts {
            if !self.is_accepting() {
                return reclaimed;
            }
            if !host.client.is_healthy_for_pool() && host.state() == HostState::Active {
                self.acp_pool.drain_host(&host, "writer_broken");
            }
            let state = host.state();
            if state == HostState::Draining && host.is_empty() {
                let empty_ms = host.empty_for().map(|d| d.as_millis() as u64).unwrap_or(0);
                if self
                    .acp_pool
                    .try_close_host_if_empty(
                        host.clone(),
                        policy.graceful_wait,
                        true,
                        Duration::ZERO,
                    )
                    .await
                {
                    reclaimed += 1;
                    let _ = self.diagnostic_logger.append(
                        "harness.antigravity_runtime_reclaim",
                        json!({
                            "scope": "host",
                            "hostId": host.id,
                            "instanceId": host.key.instance_id,
                            "reason": "drainingEmpty",
                            "idleMs": empty_ms,
                        }),
                    );
                    continue;
                }
            } else if state == HostState::Active
                && let Some(empty_for) = host.empty_for()
            {
                let precheck_limit = if host.is_warm_only() {
                    policy.warm_idle_after.min(policy.idle_after)
                } else {
                    policy.idle_after
                };
                if empty_for >= precheck_limit
                    && let Some(reason) = self
                        .acp_pool
                        .try_close_idle_active_host(
                            host.clone(),
                            policy.graceful_wait,
                            policy.idle_after,
                            policy.warm_idle_after,
                        )
                        .await
                {
                    reclaimed += 1;
                    let _ = self.diagnostic_logger.append(
                        "harness.antigravity_runtime_reclaim",
                        json!({
                            "scope": "host",
                            "hostId": host.id,
                            "instanceId": host.key.instance_id,
                            "reason": reason,
                            "idleMs": empty_for.as_millis() as u64,
                        }),
                    );
                    continue;
                }
            }
            remaining_by_instance
                .entry(host.key.instance_id.clone())
                .or_default()
                .push(host);
        }

        for (_, hosts) in remaining_by_instance {
            let excess = hosts.len().saturating_sub(policy.max_per_instance);
            if excess == 0 {
                continue;
            }
            let mut empty_candidates: Vec<(Arc<super::acp_pool::AcpHost>, Duration)> = hosts
                .into_iter()
                .filter(|h| h.state() == HostState::Active)
                .filter_map(|h| {
                    let dur = h.empty_for()?;
                    (dur >= policy.cap_min_idle).then_some((h, dur))
                })
                .collect();
            empty_candidates.sort_by_key(|(_, d)| std::cmp::Reverse(*d));
            for (host, empty_for) in empty_candidates.into_iter().take(excess) {
                if !self.is_accepting() {
                    return reclaimed;
                }
                if self
                    .acp_pool
                    .try_close_host_if_empty(
                        host.clone(),
                        policy.graceful_wait,
                        false,
                        policy.cap_min_idle,
                    )
                    .await
                {
                    reclaimed += 1;
                    let _ = self.diagnostic_logger.append(
                        "harness.antigravity_runtime_reclaim",
                        json!({
                            "scope": "host",
                            "hostId": host.id,
                            "instanceId": host.key.instance_id,
                            "reason": "hostOverLimit",
                            "idleMs": empty_for.as_millis() as u64,
                        }),
                    );
                }
            }
        }
        reclaimed
    }

    /// AGY-016：主动回收解绑空闲 ACP 会话/宿主前，若目标会话存在尚未镜像至 SQLite 的脏轮次，
    /// 执行一次增量 `persist_locked` 刷清残留尾帧，防止解绑退出后丢失内存尾帧。
    /// 调用方须已持有 `lifecycle_gate` 读锁与目标会话锁。
    async fn flush_unmirrored_dirty_turns_locked(&self, id: &str) {
        if !self.is_accepting() {
            return;
        }
        let has_dirty = self
            .saved
            .read_snapshot()
            .conversations
            .get(id)
            .is_some_and(|c| c.turns.has_unmirrored_dirty());
        if !has_dirty {
            return;
        }
        let mut saved = self.saved.lock().await;
        if saved.conversations.get(id).is_some_and(|c| {
            c.can_accept_runtime_write()
                && !c.active()
                && !c.compacting()
                && c.turns.has_unmirrored_dirty()
        }) {
            let _ = self.persist_locked(&mut saved, Some(id)).await;
        }
    }

    /// 在会话锁与存档锁内复核仍然空闲后摘除并关闭；任何一项复核不通过都放弃本次回收。
    /// 锁序遵循 `lifecycle_gate -> thread_lock -> saved -> requests / runtimes`。
    async fn reclaim_one(
        &self,
        candidate: &Candidate,
        reason: ReclaimReason,
        policy: &ReclaimPolicy,
    ) -> bool {
        let id = candidate.thread_id.as_str();
        // 写盘可能晚于 prompt 回执；即使没有网页打开，分离前也要用此会话的转录再核对一次。
        // 同文件水位复用已有同步缓存；读盘在 saved/会话锁以外，随后仍在锁内复核代次、活动与等待。
        if !matches!(reason, ReclaimReason::BackgroundPinExpired)
            && self
                .saved
                .read_snapshot()
                .conversations
                .get(id)
                .is_some_and(|c| c.needs_wait_receipt_refresh(false))
        {
            self.sync_local_transcript_if_available(id).await;
        }
        let Ok(_lifecycle) = self.lifecycle_gate.try_read() else {
            return false;
        };
        let lock = self.lock(id).await;
        // 会话正被发送、切换模式等操作占用时不回收；这些操作结束后下一轮再看。
        let Ok(_guard) = lock.try_lock() else {
            return false;
        };
        self.flush_unmirrored_dirty_turns_locked(id).await;
        // 复核时间戳：从挑选到拿到锁之间进程可能又有了动静（例如被动唤醒推来的帧）。
        let min_idle = match reason {
            ReclaimReason::Idle => policy.idle_after,
            ReclaimReason::OverLimit => policy.cap_min_idle,
            ReclaimReason::BackgroundPinExpired => policy.background_pin_max,
            ReclaimReason::WriterBroken => Duration::ZERO,
        };
        let super::IdleDetachOutcome::Detached {
            runtime,
            closing_lease,
            persistent_side,
        } = self
            .try_detach_idle_runtime(
                id,
                super::IdleDetachSpec {
                    expected_runtime: Some(&candidate.runtime),
                    protect_unsettled_command: matches!(
                        reason,
                        ReclaimReason::Idle
                            | ReclaimReason::OverLimit
                            | ReclaimReason::WriterBroken
                    ),
                    lease_reason: if reason == ReclaimReason::WriterBroken {
                        "writer_broken_reclaim"
                    } else {
                        "idle_reclaim"
                    },
                },
                |c| {
                    !(c.is_side()
                        && (self.is_side_viewed(id)
                            || !c.remote_queue.messages.is_empty()
                            || c.remote_queue
                                .edits
                                .values()
                                .any(|e| !matches!(e.state.as_str(), "committed" | "canceled"))))
                },
                |rt| {
                    rt.idle_for() >= min_idle
                        && (reason != ReclaimReason::WriterBroken
                            || !rt.client.is_healthy_for_pool())
                },
            )
            .await
        else {
            return false;
        };
        // 在不可取消后台任务中持有关闭租约完成会话分离（或独立夹具的优雅退出）：并发发送排队等待，并发侧栏/详情读请求按自身关闭期豁免，绝不误判为外部占用。
        let detached_skip = runtime.dangerously_skip_permissions;
        let host_id = runtime.host.as_ref().map(|h| h.id);
        let _ = super::spawn_close_runtime_with_lease(
            self.acp_pool.clone(),
            runtime,
            closing_lease,
            super::CloseRuntimeMode::SessionCloseThenGraceful(policy.graceful_wait),
        )
        .await;
        self.notify_permission_settled_on_runtime_detached(id, detached_skip)
            .await;
        if persistent_side {
            // 持久侧边进程闲置回收后保留历史与父关联，广播事件同步前端生命周期态，下次发送自动重连。
            self.publish(json!({
                "method": "remote/sideIdleReleased",
                "params": { "threadId": id, "ephemeral": false },
            }));
        }
        let _ = self.diagnostic_logger.append(
            "harness.antigravity_runtime_reclaim",
            json!({
                "scope": "session",
                "threadId": id,
                "hostId": host_id,
                "reason": reason.label(),
                "idleMs": candidate.idle.as_millis() as u64,
            }),
        );
        true
    }
}

#[cfg(test)]
mod tests;
