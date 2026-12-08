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
//! - 本会话有“已启动、未收到结束回执”的后台命令：官方 ACP 没有查询后台任务是否存活的接口
//!   （见 product-behavior 的后台任务边界），回收会连同用户让 agy 在后台跑的命令一起结束，
//!   所以保护它（最多保护 `background_pin_max` = 4 小时），同时将该会话所在共享 `Active` 宿主标为
//!   `Draining`，避免后续新会话继续粘连在受长时保护的宿主上。
//!
//! 回收走优雅关闭（先 `session/close`，宿主退出时再关闭 stdin 等原生 CLI 自行落盘退出，超时才强杀整棵进程树），
//! 因为直接强杀会留下过期的 RUNNING 摘要。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;

use super::{ActiveRuntime, Antigravity, task_notices};

/// 回收参数。生产环境用 `Default`；测试传入更小的数值，不依赖真实等待。
#[derive(Clone, Copy, Debug)]
pub(super) struct ReclaimPolicy {
    /// 距最近一次收发帧超过多久视为空闲（用户确认的默认值 5 分钟）。
    pub idle_after: Duration,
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
            let waiting: HashSet<String> = self
                .requests
                .lock()
                .await
                .iter()
                .filter(|(_, map)| !map.is_empty())
                .map(|(id, _)| id.clone())
                .collect();
            let states: HashMap<String, SessionState> = self
                .saved
                .read_snapshot()
                .conversations
                .iter()
                .filter(|(id, _)| snapshot.iter().any(|(thread_id, _)| thread_id == *id))
                .map(|(id, c)| {
                    let pinned = !c.native_id.is_empty()
                        && c.turns
                            .iter()
                            .any(|turn| task_notices::has_unsettled_command(turn, &c.native_id));
                    let is_side = c.is_side();
                    let side_busy = is_side
                        && (self.is_side_viewed(id)
                            || !c.remote_queue.messages.is_empty()
                            || c.remote_queue
                                .edits
                                .values()
                                .any(|e| !matches!(e.state.as_str(), "committed" | "canceled")));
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
                    .try_close_host_if_empty(host.clone(), policy.graceful_wait, true, Duration::ZERO)
                    .await
                {
                    reclaimed += 1;
                    let _ = crate::diagnostic_log::append_diagnostic_log(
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
                && empty_for >= policy.idle_after
                && self
                    .acp_pool
                    .try_close_host_if_empty(
                        host.clone(),
                        policy.graceful_wait,
                        false,
                        policy.idle_after,
                    )
                    .await
            {
                reclaimed += 1;
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "harness.antigravity_runtime_reclaim",
                    json!({
                        "scope": "host",
                        "hostId": host.id,
                        "instanceId": host.key.instance_id,
                        "reason": "hostIdle",
                        "idleMs": empty_for.as_millis() as u64,
                    }),
                );
                continue;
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
                    let _ = crate::diagnostic_log::append_diagnostic_log(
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

    /// 在会话锁与存档锁内复核仍然空闲后摘除并关闭；任何一项复核不通过都放弃本次回收。
    /// 锁序遵循 `lifecycle_gate -> thread_lock -> saved -> requests / runtimes`。
    async fn reclaim_one(
        &self,
        candidate: &Candidate,
        reason: ReclaimReason,
        policy: &ReclaimPolicy,
    ) -> bool {
        let id = candidate.thread_id.as_str();
        let Ok(_lifecycle) = self.lifecycle_gate.try_read() else {
            return false;
        };
        let lock = self.lock(id).await;
        // 会话正被发送、切换模式等操作占用时不回收；这些操作结束后下一轮再看。
        let Ok(_guard) = lock.try_lock() else {
            return false;
        };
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
                        ReclaimReason::Idle | ReclaimReason::OverLimit | ReclaimReason::WriterBroken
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
        let host_id = runtime.host.as_ref().map(|h| h.id);
        let _ = super::spawn_close_runtime_with_lease(
            self.acp_pool.clone(),
            runtime,
            closing_lease,
            super::CloseRuntimeMode::SessionCloseThenGraceful(policy.graceful_wait),
        )
        .await;
        if persistent_side {
            // 持久侧边进程闲置回收后保留历史与父关联，广播事件同步前端生命周期态，下次发送自动重连。
            self.publish(json!({
                "method": "remote/sideIdleReleased",
                "params": { "threadId": id, "ephemeral": false },
            }));
        }
        let _ = crate::diagnostic_log::append_diagnostic_log(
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
mod tests {
    use std::time::Duration;

    use serde_json::json;

    use super::super::acp::AcpClient;
    use super::super::tests::audit_fixture;
    use super::super::{PendingRequest, PendingRequestKind, input_receipt, projection};
    use super::*;

    /// 在已有服务上追加一个空闲会话（独立的假 agy 进程），默认与审计会话属于同一实例。
    async fn add_session(
        service: &Arc<Antigravity>,
        id: &str,
        distribution: Option<&str>,
    ) -> Arc<ActiveRuntime> {
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args(["-e", "process.stdin.resume();"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let (client, _channels) = AcpClient::spawn_command(command).await.unwrap();
        let runtime = Arc::new(ActiveRuntime::standalone(
            client,
            id.into(),
            None::<input_receipt::Source>,
            json!(null),
            false,
            false,
            false,
        ));
        let mut conversation =
            service.saved.read_snapshot().conversations["antigravity-audit"].clone();
        conversation.id = id.into();
        conversation.native_id = id.into();
        if let Some(distribution) = distribution {
            conversation.config.distribution = distribution.into();
            conversation.config.user = "tester".into();
        }
        service
            .saved
            .lock()
            .await
            .conversations
            .insert(id.into(), conversation);
        service
            .runtimes
            .lock()
            .await
            .insert(id.into(), runtime.clone());
        runtime
    }

    /// 把空闲判定降到 0，让测试不必真的等 5 分钟。
    fn immediately() -> ReclaimPolicy {
        ReclaimPolicy {
            idle_after: Duration::ZERO,
            cap_min_idle: Duration::ZERO,
            background_pin_max: Duration::from_secs(4 * 60 * 60),
            ..ReclaimPolicy::default()
        }
    }

    const QUIET_FIXTURE: &str =
        r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result:{}}));"#;

    #[tokio::test]
    async fn idle_runtime_is_removed_from_the_map_and_its_process_closed() {
        let (_dir, service, _auth, runtime) = audit_fixture(QUIET_FIXTURE, false, false).await;
        assert!(
            service
                .runtimes
                .lock()
                .await
                .contains_key("antigravity-audit")
        );
        let reclaimed = service.reclaim_runtimes(&immediately()).await;
        assert_eq!(reclaimed, 1);
        assert!(
            !service
                .runtimes
                .lock()
                .await
                .contains_key("antigravity-audit"),
            "空闲会话的进程应被摘除"
        );
        assert!(!runtime.client.is_live(), "被回收的进程必须已关闭");
    }

    #[tokio::test]
    async fn runtime_that_is_not_idle_long_enough_is_kept() {
        let (_dir, service, _auth, runtime) = audit_fixture(QUIET_FIXTURE, false, false).await;
        // 默认策略要求空闲 5 分钟，刚收发过帧的进程不能被回收。
        assert_eq!(service.reclaim_runtimes(&ReclaimPolicy::default()).await, 0);
        assert!(runtime.client.is_live());
        assert!(
            service
                .runtimes
                .lock()
                .await
                .contains_key("antigravity-audit")
        );
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn running_turn_and_pending_approval_are_never_reclaimed() {
        let (_dir, service, _auth, runtime) = audit_fixture(QUIET_FIXTURE, true, false).await;
        assert_eq!(
            service.reclaim_runtimes(&immediately()).await,
            0,
            "执行中的会话不能回收"
        );
        assert!(runtime.client.is_live());

        // 轮次结束但还有待处理审批：同样不能回收。
        {
            let mut saved = service.saved.lock().await;
            let conversation = saved.conversations.get_mut("antigravity-audit").unwrap();
            conversation.active_turn_id = None;
            conversation.turns.clear();
        }
        service.requests.lock().await.insert(
            "antigravity-audit".into(),
            std::iter::once((
                "req-1".to_owned(),
                PendingRequest {
                    rpc_id: json!(7),
                    runtime: runtime.clone(),
                    turn_id: None,
                    response_gate: Arc::new(tokio::sync::Mutex::new(())),
                    kind: PendingRequestKind::Permission(projection::map_permission_request(
                        "antigravity-audit",
                        "req-1",
                        &json!({}),
                    )),
                },
            ))
            .collect(),
        );
        assert_eq!(
            service.reclaim_runtimes(&immediately()).await,
            0,
            "有待处理审批的会话不能回收"
        );
        assert!(runtime.client.is_live());
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn unsettled_background_command_pins_the_runtime_until_the_pin_expires() {
        let (_dir, service, _auth, runtime) = audit_fixture(QUIET_FIXTURE, false, false).await;
        {
            let mut saved = service.saved.lock().await;
            let conversation = saved.conversations.get_mut("antigravity-audit").unwrap();
            // 与 task_notices 的结算规则一致：已启动、状态未结算的后台命令，任务编号带本会话原生 ID 前缀。
            conversation.turns = vec![json!({
                "id": "turn-1", "status": "completed",
                "items": [{
                    "type": "commandExecution",
                    "backgroundTaskId": "audit/task-3",
                    "backgroundStatus": "unknown",
                }],
            })]
            .into();
        }
        assert_eq!(
            service.reclaim_runtimes(&immediately()).await,
            0,
            "后台命令未结算时不能回收，否则会连同用户的后台命令一起结束"
        );
        assert!(runtime.client.is_live());

        // 保护只有上限：超过上限仍无结算记录，说明记录已过期，不能让进程永久常驻。
        let expired = ReclaimPolicy {
            background_pin_max: Duration::ZERO,
            ..immediately()
        };
        assert_eq!(service.reclaim_runtimes(&expired).await, 1);
        assert!(!runtime.client.is_live());
    }

    #[tokio::test]
    async fn session_lock_held_by_another_operation_skips_reclaim() {
        let (_dir, service, _auth, runtime) = audit_fixture(QUIET_FIXTURE, false, false).await;
        let lock = service.lock("antigravity-audit").await;
        let guard = lock.lock().await;
        assert_eq!(service.reclaim_runtimes(&immediately()).await, 0);
        assert!(runtime.client.is_live());
        drop(guard);
        assert_eq!(service.reclaim_runtimes(&immediately()).await, 1);
    }

    #[tokio::test]
    async fn over_limit_closes_the_longest_idle_but_never_a_busy_session() {
        let (_dir, service, _auth, a) = audit_fixture(QUIET_FIXTURE, false, false).await;
        // 依次创建，保证空闲时长 a > b > c > d（每个进程的最后活动时间即创建时间）。
        tokio::time::sleep(Duration::from_millis(100)).await;
        let b = add_session(&service, "session-b", None).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        let c = add_session(&service, "session-c", None).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        let d = add_session(&service, "session-d", None).await;
        // b 正在执行：即使它比 c、d 更久没动静，也不能因为数量超限被关。
        {
            let mut saved = service.saved.lock().await;
            let conversation = saved.conversations.get_mut("session-b").unwrap();
            conversation.active_turn_id = Some("turn-b".into());
            conversation.turns =
                vec![json!({"id": "turn-b", "status": "inProgress", "items": []})].into();
        }
        let policy = ReclaimPolicy {
            idle_after: Duration::from_secs(3600),
            max_per_instance: 2,
            cap_min_idle: Duration::ZERO,
            ..ReclaimPolicy::default()
        };
        assert_eq!(service.reclaim_runtimes(&policy).await, 2);
        // 4 个进程、上限 2：从非忙的会话里按空闲最久的顺序关 a 和 c，保留忙的 b 和最新的 d。
        assert!(!a.client.is_live(), "空闲最久的 a 应被关闭");
        assert!(b.client.is_live(), "执行中的 b 不能被关闭");
        assert!(!c.client.is_live(), "其次空闲的 c 应被关闭");
        assert!(d.client.is_live(), "最新的 d 应保留");
        b.client.close().await;
        d.client.close().await;
    }

    #[tokio::test]
    async fn limit_is_counted_per_instance() {
        let (_dir, service, _auth, a) = audit_fixture(QUIET_FIXTURE, false, false).await;
        let other = add_session(&service, "session-other", Some("other-distro")).await;
        let policy = ReclaimPolicy {
            idle_after: Duration::from_secs(3600),
            max_per_instance: 1,
            cap_min_idle: Duration::ZERO,
            ..ReclaimPolicy::default()
        };
        // 两个会话分属不同实例，各自没有超过上限 1。
        assert_eq!(service.reclaim_runtimes(&policy).await, 0);
        assert!(a.client.is_live() && other.client.is_live());
        a.client.close().await;
        other.client.close().await;
    }

    #[tokio::test]
    async fn over_limit_waits_until_the_session_has_been_quiet_for_a_moment() {
        let (_dir, service, _auth, a) = audit_fixture(QUIET_FIXTURE, false, false).await;
        let b = add_session(&service, "session-b", None).await;
        let policy = ReclaimPolicy {
            idle_after: Duration::from_secs(3600),
            max_per_instance: 1,
            // 刚收发过帧（不足 1 分钟）的会话不因数量超限被关，避免刚收尾的会话被立刻关掉。
            cap_min_idle: Duration::from_secs(60),
            ..ReclaimPolicy::default()
        };
        assert_eq!(service.reclaim_runtimes(&policy).await, 0);
        assert!(a.client.is_live() && b.client.is_live());
        a.client.close().await;
        b.client.close().await;
    }

    #[test]
    fn default_policy_matches_the_confirmed_parameters() {
        // 用户确认的默认值（2026-12-05）：空闲 5 分钟、每实例最多 8 个会话进程；后台命令保护上限 4 小时。
        let policy = ReclaimPolicy::default();
        assert_eq!(policy.idle_after, Duration::from_secs(300));
        assert_eq!(policy.max_per_instance, 8);
        assert_eq!(policy.background_pin_max, Duration::from_secs(4 * 60 * 60));
    }

    #[tokio::test]
    async fn reclaim_closing_window_never_reports_external_occupancy_and_detects_real_external_after_exit() {
        let (_dir, service, _auth, initial_rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
        initial_rt.client.close().await;
        service.runtimes.lock().await.clear();

        let gemini_dir = tempfile::tempdir().unwrap();
        let gemini_root = gemini_dir.path().join(".gemini");
        let presence_dir = gemini_root.join("antigravity-cli").join("presence");
        let convs_dir = gemini_root.join("antigravity-cli").join("conversations");
        std::fs::create_dir_all(&presence_dir).unwrap();
        std::fs::create_dir_all(&convs_dir).unwrap();
        *service.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

        let native_id = "reclaim-window-native";
        let thread_id = format!("antigravity-{native_id}");
        let lock_path = presence_dir.join(format!("{native_id}.lock"));
        let db_path = convs_dir.join(format!("{native_id}.db"));
        std::fs::write(&lock_path, b"").unwrap();
        std::fs::write(&db_path, b"sqlite-placeholder").unwrap();

        // 模拟真实 agy acp：持有 conversations/<id>.db 句柄，收到 stdin EOF 后延迟 220ms 才落盘退出。
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args([
                "-e",
                "const fs=require('fs'); const fd=fs.openSync(process.argv[1],'r+'); console.log(JSON.stringify({ready:true})); process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => { fs.closeSync(fd); process.exit(0); }, 220));",
                db_path.to_str().unwrap(),
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let (client, _channels) = AcpClient::spawn_command(command).await.unwrap();
        // 等待子进程完成打开 .db 句柄
        #[cfg(windows)]
        {
            let deadline = std::time::Instant::now() + Duration::from_secs(3);
            while !super::super::local_store::is_local_session_occupied(&gemini_root, native_id) {
                assert!(std::time::Instant::now() < deadline, "测试子进程应打开 .db 句柄");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
        let runtime = Arc::new(ActiveRuntime::standalone(
            client,
            native_id.into(),
            None::<input_receipt::Source>,
            json!(null),
            false,
            false,
            false,
        ));
        let mut conv = service.saved.read_snapshot().conversations["antigravity-audit"].clone();
        conv.id = thread_id.clone();
        conv.native_id = native_id.into();
        conv.config.distribution.clear();
        conv.config.user.clear();
        let inst_id = conv.config.instance_id();
        service
            .saved
            .lock()
            .await
            .conversations
            .insert(thread_id.clone(), conv.clone());
        service
            .runtimes
            .lock()
            .await
            .insert(thread_id.clone(), runtime.clone());

        let policy = ReclaimPolicy {
            idle_after: Duration::ZERO,
            graceful_wait: Duration::from_secs(3),
            ..ReclaimPolicy::default()
        };
        let reclaim_service = service.clone();
        let reclaim_task = tokio::spawn(async move { reclaim_service.reclaim_runtimes(&policy).await });

        // 在整个关闭窗口内高频并发查询 detail / sidebar / external_occupancy_for：
        // 即使 runtimes 已摘除且 client.is_live() 已变为 false，自身关闭租约仍须保证绝不误报 externalWriter=true；
        // 同时无豁免的维护核对（exempt_thread_id = None）仍须保持 Occupied（Fail-Closed）。
        let mut saw_detached_closing_window = false;
        while !reclaim_task.is_finished() {
            let detached = !service.runtimes.lock().await.contains_key(&thread_id);
            if detached {
                saw_detached_closing_window = true;
                assert_eq!(
                    service
                        .external_occupancy_for(None, &conv.config, native_id)
                        .await,
                    super::super::ExternalOccupancy::Occupied,
                    "关闭窗口内无豁免的维护核对仍须 Fail-Closed 视为占用"
                );
            }
            let detail = service.detail_authorized(&thread_id, None).await.unwrap();
            assert_eq!(
                detail["thread"]["externalWriter"], false,
                "空闲回收关闭窗口内 detail_authorized 不得把自身退出中的 agy 误判为外部占用"
            );
            let mut sidebar = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
            service
                .merge_sidebar_instances(&mut sidebar, Some(&[inst_id.clone()]))
                .await;
            let row = sidebar["recent"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["id"] == thread_id)
                .unwrap();
            assert_eq!(
                row["externalWriter"], false,
                "空闲回收关闭窗口内 merge_sidebar_instances 不得把自身退出中的 agy 误判为外部占用"
            );
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert_eq!(reclaim_task.await.unwrap(), 1);
        assert!(
            saw_detached_closing_window,
            "测试应实际观测到已从 runtimes 摘除但子进程尚未退出的关闭窗口"
        );

        // 回收彻底退出后：无外部占用时为 false；一旦外部真实锁住 presence/<id>.lock，立刻检出 true 并写诊断日志。
        let log_dir = tempfile::tempdir().unwrap();
        let log_path = log_dir.path().join("occupancy.jsonl");
        let _log_guard = crate::diagnostic_log::test_log_guard(log_path.clone());
        let free_detail = service.detail_authorized(&thread_id, None).await.unwrap();
        assert_eq!(free_detail["thread"]["externalWriter"], false);

        let ext_lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&lock_path)
            .unwrap();
        ext_lock.lock().unwrap();
        let occupied_detail = service.detail_authorized(&thread_id, None).await.unwrap();
        assert_eq!(occupied_detail["thread"]["externalWriter"], true);
        let mut occupied_sidebar = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
        service
            .merge_sidebar_instances(&mut occupied_sidebar, Some(&[inst_id.clone()]))
            .await;
        let occupied_row = occupied_sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == thread_id)
            .unwrap();
        assert_eq!(occupied_row["externalWriter"], true);
        let log_text = std::fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            log_text.contains("harness.antigravity_external_occupancy")
                && log_text.contains("\"hitKind\":\"presence_lock\""),
            "真实外部占用命中时应写入结构化诊断日志，实际日志：{log_text}"
        );
        ext_lock.unlock().unwrap();
        drop(ext_lock);

        let recovered_detail = service.detail_authorized(&thread_id, None).await.unwrap();
        assert_eq!(recovered_detail["thread"]["externalWriter"], false);
    }

    #[tokio::test]
    async fn owned_session_lease_exempts_self_blocks_others_and_invalidates_read_cache() {
        let (_dir, service, _auth, initial_rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
        initial_rt.client.close().await;
        service.runtimes.lock().await.clear();

        let gemini_dir = tempfile::tempdir().unwrap();
        let gemini_root = gemini_dir.path().join(".gemini");
        let presence_dir = gemini_root.join("antigravity-cli").join("presence");
        std::fs::create_dir_all(&presence_dir).unwrap();
        *service.test_gemini_root.lock().unwrap() = Some(gemini_root);

        let native_id = "sync-lease-native";
        let thread_id = format!("antigravity-{native_id}");
        let lock_path = presence_dir.join(format!("{native_id}.lock"));
        std::fs::write(&lock_path, b"").unwrap();
        let lock_file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&lock_path)
            .unwrap();
        lock_file.lock().unwrap();

        let mut conv = service.saved.read_snapshot().conversations["antigravity-audit"].clone();
        conv.id = thread_id.clone();
        conv.native_id = native_id.into();
        conv.config.distribution.clear();
        conv.config.user.clear();
        let inst_id = conv.config.instance_id();
        service
            .saved
            .lock()
            .await
            .conversations
            .insert(thread_id.clone(), conv.clone());

        // 预置一条过期的只读缓存项，验证登记与释放租约都会立刻失效缓存。
        service
            .read_occupancy_cache
            .lock()
            .unwrap()
            .insert((inst_id.clone(), native_id.into()), (std::time::Instant::now(), true));

        let lease = service
            .acquire_owned_session_lease(&inst_id, native_id, Some(&thread_id), "sync_discovered")
            .unwrap();
        assert!(
            !service
                .read_occupancy_cache
                .lock()
                .unwrap()
                .contains_key(&(inst_id.clone(), native_id.into())),
            "登记托管租约时须立即失效旧只读占用缓存"
        );
        // 本会话在持有过渡租约期间，即便磁盘锁被持有，详情与侧栏均须返回 externalWriter=false。
        assert_eq!(
            service
                .detail_authorized(&thread_id, None)
                .await
                .unwrap()["thread"]["externalWriter"],
            false
        );
        let mut sidebar = json!({ "recent": [], "pinnedThreads": [], "projects": [] });
        service
            .merge_sidebar_instances(&mut sidebar, Some(&[inst_id.clone()]))
            .await;
        let row = sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == thread_id)
            .unwrap();
        assert_eq!(row["externalWriter"], false);

        // 其他会话或无豁免调用仍严格判定为 Occupied。
        assert_eq!(
            service
                .external_occupancy_for(Some("antigravity-other"), &conv.config, native_id)
                .await,
            super::super::ExternalOccupancy::Occupied
        );
        assert_eq!(
            service
                .external_occupancy_for(None, &conv.config, native_id)
                .await,
            super::super::ExternalOccupancy::Occupied
        );

        // 释放租约后若磁盘锁仍被外部持有，立刻恢复检出 externalWriter=true。
        service
            .read_occupancy_cache
            .lock()
            .unwrap()
            .insert((inst_id.clone(), native_id.into()), (std::time::Instant::now(), false));
        drop(lease);
        assert!(
            !service
                .read_occupancy_cache
                .lock()
                .unwrap()
                .contains_key(&(inst_id.clone(), native_id.into())),
            "释放托管租约时须立即失效只读占用缓存"
        );
        assert_eq!(
            service
                .detail_authorized(&thread_id, None)
                .await
                .unwrap()["thread"]["externalWriter"],
            true
        );

        lock_file.unlock().unwrap();
    }

    #[tokio::test]
    async fn wsl_read_occupancy_cache_never_overrides_live_runtime_or_cross_contaminates_threads() {
        let (_dir, service, _auth, rt_a) = audit_fixture(QUIET_FIXTURE, false, false).await;
        // 构造两条同 WSL 实例、指向相同 native_id 的会话，验证：
        // 1) 即使 read_occupancy_cache 中存在脏的 true，活着的 thread A 仍直接经 check_self_managed_occupancy 返回 false；
        // 2) thread B 查询返回 Occupied(other_runtime) 时绝不污染共享 read_occupancy_cache。
        let mut conv_a = service.conversation("antigravity-audit").await.unwrap();
        conv_a.config.distribution = "Ubuntu".into();
        conv_a.config.user = "tester".into();
        let inst_id = conv_a.config.instance_id();
        assert!(!conv_a.config.is_local(), "测试会话须为 WSL 实例以覆盖 WSL 缓存路径");
        let mut conv_b = conv_a.clone();
        conv_b.id = "antigravity-audit-dup".into();
        {
            let mut saved = service.saved.lock().await;
            saved.conversations.insert(conv_a.id.clone(), conv_a.clone());
            saved.conversations.insert(conv_b.id.clone(), conv_b.clone());
        }

        service.read_occupancy_cache.lock().unwrap().insert(
            (inst_id.clone(), conv_a.native_id.clone()),
            (std::time::Instant::now(), true),
        );
        assert!(
            !service.is_externally_occupied_for_read(&conv_a, "detail").await,
            "实时活跃 runtime 必须优先于 WSL 只读缓存，不得把自身活跃会话标为占用"
        );
        // 清空缓存后，用 thread B 查询：应识别为 other_runtime 返回 true，但不得写入共享缓存污染 thread A。
        service.read_occupancy_cache.lock().unwrap().clear();
        assert!(
            service.is_externally_occupied_for_read(&conv_b, "detail").await,
            "同实例另一会话持有相同 native_id 时必须判定为 Occupied"
        );
        assert!(
            !service
                .read_occupancy_cache
                .lock()
                .unwrap()
                .contains_key(&(inst_id.clone(), conv_a.native_id.clone())),
            "other_runtime 命中不得写入共享 read_occupancy_cache"
        );

        // 验证代次递增：acquire / drop / invalidate 均推进 read_occupancy_cache_epoch。
        let epoch0 = service
            .read_occupancy_cache_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        let lease = service
            .acquire_owned_session_lease(&inst_id, &conv_a.native_id, Some(&conv_a.id), "test")
            .unwrap();
        let epoch1 = service
            .read_occupancy_cache_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        assert!(epoch1 > epoch0, "登记租约必须推进缓存代次");
        drop(lease);
        let epoch2 = service
            .read_occupancy_cache_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        assert!(epoch2 > epoch1, "释放租约必须推进缓存代次");

        rt_a.client.close().await;
    }

    #[tokio::test]
    async fn priority_clear_rows_projects_requested_threads_and_side_attention_without_occupancy() {
        use crate::antigravity::{SideConversationState, acp};
        let (_dir, service, _auth, initial_rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
        initial_rt.client.close().await;
        service.runtimes.lock().await.clear();

        let (main_id, inst_id) = {
            let mut saved = service.saved.lock().await;
            let main = saved.conversations.values_mut().next().unwrap();
            main.unread = false;
            main.config = acp::EnvConfig {
                distribution: "NonExistentWslDistro".into(),
                user: "tester".into(),
                executable: "/usr/bin/agy".into(),
            };
            let inst = main.config.instance_id();
            let main_id = main.id.clone();
            let mut side = main.clone();
            side.id = "antigravity-side-unread".into();
            side.unread = true;
            side.side = Some(SideConversationState {
                parent_id: main_id.clone(),
                ephemeral: false,
                anchor_user_turns: None,
                fork_parent_latest_turn_ms: None,
                forked_at_ms: 1,
                closed: false,
                expired: false,
                idle_released: false,
                idle_release_unknown: false,
                native_cleaned: false,
                initial_title_applied: false,
                default_title_fallback: None,
            });
            saved.conversations.insert(side.id.clone(), side);
            saved.publish_now();
            (main_id, inst)
        };

        let requested = std::collections::HashSet::from([main_id.as_str()]);
        // 实例已启用时返回目标主会话及其未读侧边的 sideThreadAttention（即使配置为不可达 WSL，也不触发 WSL 占用探测）。
        let rows = service
            .priority_clear_rows(Some(&[inst_id.clone()]), &requested)
            .await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], main_id);
        assert_eq!(rows[0]["hasUnreadTurn"], false);
        assert_eq!(rows[0]["sideThreadAttention"]["unread"], true);

        // 实例未启用时不返回该会话，与 merge_sidebar_instances 过滤口径一致。
        let filtered = service
            .priority_clear_rows(Some(&["antigravity:local".into()]), &requested)
            .await;
        assert!(filtered.is_empty());
    }

    #[tokio::test]
    async fn sidebar_wsl_occupancy_cache_serves_fresh_entry_and_invalidates_on_epoch_bump() {
        use crate::antigravity::{SidebarWslOccupancyCacheEntry, acp};
        use std::collections::HashMap;
        use std::time::Instant;
        let (_dir, service, _auth, initial_rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
        initial_rt.client.close().await;
        service.runtimes.lock().await.clear();

        let wsl_cfg = acp::EnvConfig {
            distribution: "FakeWslDistroForCache".into(),
            user: "tester".into(),
            executable: "/usr/bin/agy".into(),
        };
        let inst_id = wsl_cfg.instance_id();
        let native_id = "12345678-1234-4123-8123-123456789abc".to_string();
        let epoch0 = service
            .read_occupancy_cache_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        service.sidebar_wsl_occupancy_cache.lock().unwrap().insert(
            inst_id.clone(),
            SidebarWslOccupancyCacheEntry {
                checked_at: Instant::now(),
                epoch: epoch0,
                states: HashMap::from([(native_id.clone(), Some("wsl_proc_fd"))]),
            },
        );

        let hit = service
            .sidebar_wsl_occupancy_for_instance(&inst_id, &wsl_cfg, &[native_id.clone()], epoch0)
            .await;
        assert_eq!(
            hit.get(&native_id).copied().flatten(),
            Some("wsl_proc_fd"),
            "新鲜且代次一致的侧栏 WSL 占用缓存必须直接命中，不重新冷启 wsl.exe"
        );

        // 调用 invalidate_read_occupancy_cache 必须同时清除侧栏 WSL 缓存并推进代次。
        service.invalidate_read_occupancy_cache(&inst_id, &native_id);
        assert!(
            !service
                .sidebar_wsl_occupancy_cache
                .lock()
                .unwrap()
                .contains_key(&inst_id),
            "失效读缓存时必须同步清除同实例侧栏 WSL 占用缓存"
        );
        let epoch1 = service
            .read_occupancy_cache_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        assert!(epoch1 > epoch0);
    }

    #[tokio::test]
    async fn cancelling_close_future_keeps_closing_lease_until_child_exits() {
        let (_dir, service, _auth, initial_rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
        initial_rt.client.close().await;
        service.runtimes.lock().await.clear();

        let gemini_dir = tempfile::tempdir().unwrap();
        let gemini_root = gemini_dir.path().join(".gemini");
        let convs_dir = gemini_root.join("antigravity-cli").join("conversations");
        std::fs::create_dir_all(&convs_dir).unwrap();
        *service.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());

        let native_id = "cancel-close-native";
        let thread_id = format!("antigravity-{native_id}");
        let db_path = convs_dir.join(format!("{native_id}.db"));
        std::fs::write(&db_path, b"sqlite-placeholder").unwrap();

        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args([
                "-e",
                "const fs=require('fs'), rl=require('readline'); const fd=fs.openSync(process.argv[1],'r+'); console.log(JSON.stringify({ready:true})); rl.createInterface({input:process.stdin}).on('line',l=>{try{const q=JSON.parse(l); if(q.id!=null) console.log(JSON.stringify({id:q.id,result:{}}));}catch{}}); process.stdin.on('end', () => setTimeout(() => { fs.closeSync(fd); process.exit(0); }, 200));",
                db_path.to_str().unwrap(),
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let (client, _channels) = AcpClient::spawn_command(command).await.unwrap();
        #[cfg(windows)]
        {
            let deadline = std::time::Instant::now() + Duration::from_secs(3);
            while !super::super::local_store::is_local_session_occupied(&gemini_root, native_id) {
                assert!(std::time::Instant::now() < deadline);
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
        let runtime = Arc::new(ActiveRuntime::standalone(
            client,
            native_id.into(),
            None::<input_receipt::Source>,
            json!(null),
            false,
            false,
            false,
        ));
        let mut conv = service.saved.read_snapshot().conversations["antigravity-audit"].clone();
        conv.id = thread_id.clone();
        conv.native_id = native_id.into();
        conv.config.distribution.clear();
        conv.config.user.clear();
        let inst_id = conv.config.instance_id();
        service
            .saved
            .lock()
            .await
            .conversations
            .insert(thread_id.clone(), conv.clone());
        service
            .runtimes
            .lock()
            .await
            .insert(thread_id.clone(), runtime.clone());

        let (rt, lease) = {
            let mut runtimes = service.runtimes.lock().await;
            service
                .remove_runtime_with_closing_lease(
                    &mut runtimes,
                    &thread_id,
                    &inst_id,
                    Some(&runtime),
                    "cancel_test",
                )
                .unwrap()
        };
        // 启动不可取消关闭任务，并在 10ms 后故意丢弃外层 JoinHandle（模拟 HTTP 断连取消 Future）
        let handle = super::super::spawn_close_runtime_with_lease(
            service.acp_pool.clone(),
            rt,
            lease,
            super::super::CloseRuntimeMode::SessionCloseThenGraceful(Duration::from_secs(3)),
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
        drop(handle);

        // 外层 Future 已取消：在子进程尚未退完的窗口内仍须持续豁免，且后台任务最终必完成退出并释放租约与文件句柄。
        let deadline = std::time::Instant::now() + Duration::from_secs(4);
        loop {
            assert_eq!(
                service
                    .detail_authorized(&thread_id, None)
                    .await
                    .unwrap()["thread"]["externalWriter"],
                false,
                "外层关闭 Future 被取消后，后台关闭任务仍须持租约豁免直到子进程退出"
            );
            let unowned = service
                .owned_sessions
                .check(Some(&thread_id), &inst_id, native_id)
                == super::super::OwnedSessionCheck::Unowned;
            let disk_free = !super::super::local_store::is_local_session_occupied(&gemini_root, native_id);
            if unowned && disk_free {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "取消外层 Future 后后台关闭任务未按期退出子进程并释放租约"
            );
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    }

    /// 启动一个支持响应 `session/close` 且在 stdin 关闭后正常退出的共享多路复用测试宿主，
    /// 并将其与指定会话列表挂载进 `service.acp_pool` 和 `service.runtimes`。
    async fn spawn_shared_host_with_sessions(
        service: &Arc<Antigravity>,
        cwd: &str,
        sessions: &[(&str, bool)],
    ) -> (
        Arc<super::super::acp_pool::AcpHost>,
        Vec<(String, Arc<ActiveRuntime>)>,
    ) {
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args([
                "-e",
                "const rl=require('readline'); rl.createInterface({input:process.stdin}).on('line',l=>{try{const q=JSON.parse(l); if(q.id!=null) console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{}}));}catch{}}); process.stdin.on('end', () => process.exit(0));",
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let client = AcpClient::spawn_command_multiplexed(command).await.unwrap();
        let base_conv = service.saved.read_snapshot().conversations["antigravity-audit"].clone();
        let host_key = super::super::acp_pool::HostKey::new(&base_conv.config, cwd, false, None, None);
        let bundle = super::super::acp_pool::ReadyHostBundle {
            key: host_key.clone(),
            client,
            init: json!(null),
            auth: json!(null),
            gemini_root: None,
            account: None,
        };
        let mut out = Vec::new();
        let mut host_ref: Option<Arc<super::super::acp_pool::AcpHost>> = None;
        let mut pending_bundle = Some(bundle);
        for &(sid, active) in sessions {
            let tid = format!("antigravity-{sid}");
            let (res, _) = service
                .acp_pool
                .acquire_or_spawn(host_key.clone(), None, pending_bundle.take(), || async {
                    unreachable!("共享宿主已就绪不应再次 spawn")
                })
                .await
                .unwrap();
            let attached = res.host().client.attach_session(sid);
            let host = res.commit_with_token(sid, &tid, attached.attach_token);
            host_ref = Some(host.clone());
            let rt = Arc::new(ActiveRuntime {
                client: host.client.clone(),
                host: Some(host.clone()),
                attach_token: attached.attach_token,
                order: attached.order,
                last_activity_ms: attached.last_activity_ms,
                native_session_id: sid.into(),
                receipt_source: None,
                initialize_result: json!(null),
                supports_image: false,
                supports_steering: false,
                dangerously_skip_permissions: false,
            });
            let mut conv = base_conv.clone();
            conv.id = tid.clone();
            conv.native_id = sid.into();
            conv.cwd = cwd.into();
            if active {
                conv.active_turn_id = Some(format!("turn-{sid}"));
                conv.turns =
                    vec![json!({"id": format!("turn-{sid}"), "status": "inProgress", "items": []})]
                        .into();
            } else {
                conv.active_turn_id = None;
                conv.turns.clear();
            }
            service
                .saved
                .lock()
                .await
                .conversations
                .insert(tid.clone(), conv);
            service
                .runtimes
                .lock()
                .await
                .insert(tid.clone(), rt.clone());
            out.push((tid, rt));
        }
        (host_ref.unwrap(), out)
    }

    #[tokio::test]
    async fn shared_host_two_stage_reclaim_detaches_idle_session_without_killing_busy_sibling_and_closes_empty_host() {
        let (_dir, service, _auth, initial_rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
        initial_rt.client.close().await;
        service.runtimes.lock().await.clear();

        let (host, rts) = spawn_shared_host_with_sessions(
            &service,
            "e:\\shared-reclaim-proj",
            &[("shared-idle-a", false), ("shared-busy-b", true)],
        )
        .await;
        let (tid_a, rt_a) = &rts[0];
        let (tid_b, rt_b) = &rts[1];
        // 将 A 的会话级活动时间拨早，确保满足 60ms 空闲窗口；B 正在执行中。
        // 设为 10 分钟前：超过 5 分钟常规空闲阈值，但远小于 4 小时后台命令保护上限。
        rt_a.last_activity_ms.store(
            crate::now_ms().saturating_sub(10 * 60 * 1000),
            std::sync::atomic::Ordering::Relaxed,
        );

        let policy = ReclaimPolicy {
            idle_after: Duration::from_millis(60),
            cap_min_idle: Duration::ZERO,
            graceful_wait: Duration::from_secs(3),
            ..ReclaimPolicy::default()
        };

        // 1) 阶段 1 只分离空闲会话 A，绝不能关闭仍在跑 B 的共享宿主。
        let reclaimed_1 = service.reclaim_runtimes(&policy).await;
        assert_eq!(reclaimed_1, 1);
        assert!(!service.runtimes.lock().await.contains_key(tid_a));
        assert!(service.runtimes.lock().await.contains_key(tid_b));
        assert!(host.client.is_live(), "同宿主有忙会话 B 时宿主进程必须保持存活");
        assert_eq!(host.active_session_count(), 1);
        assert!(host.holds_idle_native_handle("shared-idle-a"));

        // 2) B 结束执行并变为空闲满 60ms：先执行阶段 1 分离 B，宿主刚归零尚未满 60ms 热待机窗口，因此仍存活。
        {
            let mut saved = service.saved.lock().await;
            let conv_b = saved.conversations.get_mut(tid_b).unwrap();
            conv_b.active_turn_id = None;
            conv_b.turns.clear();
        }
        rt_b.last_activity_ms
            .store(0, std::sync::atomic::Ordering::Relaxed);
        let reclaimed_2 = service.reclaim_runtimes(&policy).await;
        assert_eq!(reclaimed_2, 1, "本轮应只分离 B，宿主刚空置尚未满热待机期");
        assert!(service.runtimes.lock().await.is_empty());
        assert!(host.is_empty());
        assert!(host.client.is_live(), "Active 宿主刚归零应先保留热待机窗口");

        // 3) 热待机期满（即使 self.runtimes 为空），阶段 2 仍须扫描并优雅退出整棵宿主进程树。
        tokio::time::sleep(Duration::from_millis(80)).await;
        let reclaimed_3 = service.reclaim_runtimes(&policy).await;
        assert_eq!(reclaimed_3, 1, "热待机期满后阶段 2 应关闭空置 Active 宿主");
        assert!(!host.client.is_live(), "空置期满的 Active 宿主必须已优雅退出");
    }

    #[tokio::test]
    async fn shared_host_pinned_background_command_drains_host_and_draining_empty_closes_immediately() {
        let (_dir, service, _auth, initial_rt) = audit_fixture(QUIET_FIXTURE, false, false).await;
        initial_rt.client.close().await;
        service.runtimes.lock().await.clear();

        let (host, rts) = spawn_shared_host_with_sessions(
            &service,
            "e:\\shared-pinned-proj",
            &[("shared-pin-a", false)],
        )
        .await;
        let (tid_a, rt_a) = &rts[0];
        {
            let mut saved = service.saved.lock().await;
            let conv = saved.conversations.get_mut(tid_a).unwrap();
            conv.turns = vec![json!({
                "id": "turn-pin",
                "status": "completed",
                "items": [{
                    "type": "commandExecution",
                    "backgroundTaskId": "shared-pin-a/task-1",
                    "backgroundStatus": "unknown",
                }],
            })]
            .into();
        }
        // 设为 10 分钟前：超过 5 分钟常规空闲阈值，但远小于 4 小时后台命令保护上限。
        rt_a.last_activity_ms.store(
            crate::now_ms().saturating_sub(10 * 60 * 1000),
            std::sync::atomic::Ordering::Relaxed,
        );

        // 1) 未结算后台命令受保护不被分离，同时将所在 Active 共享宿主标为 Draining 避免新会话粘连。
        let policy = ReclaimPolicy {
            idle_after: Duration::from_secs(600),
            background_pin_max: Duration::from_secs(4 * 60 * 60),
            graceful_wait: Duration::from_secs(3),
            ..ReclaimPolicy::default()
        };
        assert_eq!(service.reclaim_runtimes(&policy).await, 0);
        assert!(host.client.is_live());
        assert_eq!(
            host.state(),
            super::super::acp_pool::HostState::Draining,
            "带未结算后台命令的会话必须触发其 Active 共享宿主转 Draining"
        );

        // 2) 保护期满后分离会话，Draining 宿主归零无需等 600s 热待机窗口，立刻优雅退出。
        let expired = ReclaimPolicy {
            background_pin_max: Duration::ZERO,
            ..policy
        };
        let _ = service.reclaim_runtimes(&expired).await;
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while host.client.is_live() {
            assert!(
                std::time::Instant::now() < deadline,
                "Draining 宿主活跃归零后应立即退出，不得等待 600s 热待机"
            );
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    }
}
