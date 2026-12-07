//! 空闲 `agy acp` 进程回收。
//!
//! 用户决定（2026-12-05，“方案 a”）：继续每个会话一个 `agy acp` 进程，但不让它们无限常驻——
//! 空闲 5 分钟回收；同一实例最多同时保留 8 个会话进程，超出时先关空闲最久的。
//!
//! 为什么回收是安全的：会话正文和历史都在盘上，下一次发送时 `ensure_runtime` 会重新拉起进程并
//! `session/resume`，与“设置变更后重启空闲进程”（`on_context_settings_changed`）走同一条路径，
//! 代价只是该会话的下一条消息多一次冷启动。
//!
//! 绝不回收的情形（都按“仍在忙”处理，只会让进程多活一会儿，不会破坏会话）：
//! - 会话正在执行、被动唤醒中、压缩中，或有待处理的审批/问答；
//! - 进程里还有已发出未回执的请求，或正持有会话锁的操作；
//! - 本会话有“已启动、未收到结束回执”的后台命令：官方 ACP 没有查询后台任务是否存活的接口
//!   （见 product-behavior 的后台任务边界），回收会连同用户让 agy 在后台跑的命令一起结束，
//!   所以保护它，但最多保护 `background_pin_max`（4 小时）空闲时间，避免历史上永远没有结算的记录让进程永久常驻。
//!
//! 回收走优雅关闭（`session/close` 后关闭 stdin 等原生 CLI 自行落盘退出，超时才强杀整棵进程树），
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
}

impl ReclaimReason {
    fn label(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::OverLimit => "overLimit",
            Self::BackgroundPinExpired => "backgroundPinExpired",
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
    /// 扫描一遍活跃的会话进程并回收该回收的，返回本轮关闭的数量。
    pub(super) async fn reclaim_runtimes(self: &Arc<Self>, policy: &ReclaimPolicy) -> usize {
        let snapshot: Vec<(String, Arc<ActiveRuntime>)> = self
            .runtimes
            .lock()
            .await
            .iter()
            .map(|(id, runtime)| (id.clone(), runtime.clone()))
            .collect();
        if snapshot.is_empty() {
            return 0;
        }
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
                (
                    id.clone(),
                    SessionState {
                        instance_id: c.config.instance_id(),
                        busy: c.deleted || c.active() || c.compacting() || waiting.contains(id),
                        pinned,
                    },
                )
            })
            .collect();

        let mut by_instance: HashMap<String, Vec<Candidate>> = HashMap::new();
        for (thread_id, runtime) in snapshot {
            // 已退出的进程不占资源，清理由下次使用时的重连流程负责，这里既不计数也不处理。
            if !runtime.client.is_live() {
                continue;
            }
            let Some(state) = states.get(&thread_id) else {
                continue;
            };
            let busy = state.busy
                || runtime.client.has_pending_elicitation().await
                || runtime.client.has_in_flight_requests().await;
            by_instance
                .entry(state.instance_id.clone())
                .or_default()
                .push(Candidate {
                    idle: runtime.client.idle_for(),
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
                // 数量超限：只在没有执行、没有后台命令、且已安静一小会的会话里，从空闲最久的开始关。
                kept.retain(|c| !c.busy && !c.pinned && c.idle >= policy.cap_min_idle);
                kept.sort_by(|a, b| b.idle.cmp(&a.idle));
                chosen.extend(
                    kept.into_iter()
                        .take(excess)
                        .map(|c| (c, ReclaimReason::OverLimit)),
                );
            }
        }

        let mut reclaimed = 0;
        for (candidate, reason) in chosen {
            if !self.is_accepting() {
                break;
            }
            if self.reclaim_one(&candidate, reason, policy).await {
                reclaimed += 1;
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
        let removed = {
            let saved = self.saved.lock().await;
            let idle = saved
                .conversations
                .get(id)
                .is_some_and(|c| !c.deleted && !c.active() && !c.compacting());
            let has_request = self
                .requests
                .lock()
                .await
                .get(id)
                .is_some_and(|map| !map.is_empty());
            // 复核时间戳：从挑选到拿到锁之间进程可能又有了动静（例如被动唤醒推来的帧）。
            let min_idle = match reason {
                ReclaimReason::Idle => policy.idle_after,
                ReclaimReason::OverLimit => policy.cap_min_idle,
                ReclaimReason::BackgroundPinExpired => policy.background_pin_max,
            };
            let quiet = candidate.runtime.client.idle_for() >= min_idle
                && !candidate.runtime.client.has_pending_elicitation().await
                && !candidate.runtime.client.has_in_flight_requests().await;
            if !idle || has_request || !quiet {
                None
            } else {
                let instance_id = saved
                    .conversations
                    .get(id)
                    .map(|c| c.config.instance_id())
                    .unwrap_or_default();
                let mut runtimes = self.runtimes.lock().await;
                self.remove_runtime_with_closing_lease(
                    &mut runtimes,
                    id,
                    &instance_id,
                    Some(&candidate.runtime),
                    "idle_reclaim",
                )
            }
        };
        let Some((runtime, closing_lease)) = removed else {
            return false;
        };
        // 在不可取消后台任务中持有关闭租约完成优雅退出：并发发送排队等待，并发侧栏/详情读请求按自身关闭期豁免，绝不误判为外部占用。
        let _ = super::spawn_close_runtime_with_lease(
            runtime,
            closing_lease,
            super::CloseRuntimeMode::SessionCloseThenGraceful(policy.graceful_wait),
        )
        .await;
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "harness.antigravity_runtime_reclaim",
            json!({
                "threadId": id,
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
        let runtime = Arc::new(ActiveRuntime {
            client,
            native_session_id: id.into(),
            receipt_source: None::<input_receipt::Source>,
            initialize_result: json!(null),
            supports_image: false,
            supports_steering: false,
            dangerously_skip_permissions: false,
        });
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
        #[cfg(windows)]
        {
            let deadline = std::time::Instant::now() + Duration::from_secs(3);
            while !super::super::local_store::is_local_session_occupied(&gemini_root, native_id) {
                assert!(std::time::Instant::now() < deadline, "测试子进程应打开 .db 句柄");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
        let runtime = Arc::new(ActiveRuntime {
            client,
            native_session_id: native_id.into(),
            receipt_source: None::<input_receipt::Source>,
            initialize_result: json!(null),
            supports_image: false,
            supports_steering: false,
            dangerously_skip_permissions: false,
        });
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
        let runtime = Arc::new(ActiveRuntime {
            client,
            native_session_id: native_id.into(),
            receipt_source: None::<input_receipt::Source>,
            initialize_result: json!(null),
            supports_image: false,
            supports_steering: false,
            dangerously_skip_permissions: false,
        });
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
        let handle = super::super::spawn_close_runtime_with_lease(
            rt,
            lease,
            super::super::CloseRuntimeMode::SessionCloseThenGraceful(Duration::from_secs(3)),
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
        drop(handle);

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
}
