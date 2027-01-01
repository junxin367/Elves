//! Claude Virtual Actor 生命周期状态机、6 类 `HardPin` 保护、Level-Based 启动对账与空闲钝化回收（OPT-046 决策 2A）。
//!
//! 用户拍板要求（2026-12-28 OPT-046 决策 2A）：
//! - 有存活 CLI 的空闲会话统一满 5 分钟（300s）钝化，单实例空闲热待机上限 8（超限时对安静 >= 30s 的非 HardPin 会话按 LRU 钝化）；
//! - 无存活 CLI 的纯读取连接空闲 0~30s 快速钝化；
//! - 持有任一 6 类 HardPin（轮次执行/在途控制帧、待答审批/提问、队列待发/在途/pending_steerings、
//!   压缩/native_control/compaction_model_restore 未完成/待生效权限、存活 < 4h 后台任务、持会话锁/编辑 flock/TurnSlot.dirty）期间禁止钝化；
//! - 钝化 `Draining` 全程持有会话级互斥锁：离线结清已完成压缩的模型恢复与待生效权限，关闭控制信道写端并等待读泵自然读完尾帧 EOF
//!   （保障 `retired_usage` 不丢）及底层 `SupervisedWslChild` 优雅退出，再从 `self.processes` 摘除并回落 `Passivated`。

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::Semaphore;

use super::{
    Claude, Conversation, Process, WslConfig, diagnose_event, remote_queue::ClaudeCliState,
};
use crate::wsl_gateway::{WakePolicy, WakeReason, record_foreground_activity};
use elves_core::now_ms;

/// 2026-12-28 OPT-046 决策 2A：有存活 CLI 的 Claude 会话空闲热待机钝化阈值（5 分钟）。
pub(super) const CLAUDE_IDLE_PASSIVATE_TTL: Duration = Duration::from_secs(5 * 60);

/// 2026-12-28 OPT-046 决策 2A：单实例允许保留的空闲热待机活跃会话上限（8）。
pub(super) const CLAUDE_MAX_HOT_STANDBY_PER_INSTANCE: usize = 8;

/// 无存活 CLI 的纯读取连接快速钝化阈值（30 秒）。
pub(super) const CLAUDE_READER_ONLY_IDLE_TTL: Duration = Duration::from_secs(30);

/// 单实例超上限触发 LRU 钝化时，要求目标会话至少安静的最小保护窗（30 秒）。
pub(super) const CLAUDE_LRU_MIN_QUIET: Duration = Duration::from_secs(30);

/// 后台任务 HardPin 最长保护上限（4 小时）。
pub(super) const CLAUDE_BACKGROUND_TASK_PIN_MAX: Duration = Duration::from_secs(4 * 3600);

/// Claude Virtual Actor 后台巡检间隔（30 秒）。
pub(super) const CLAUDE_RECLAIM_TICK_INTERVAL: Duration = Duration::from_secs(30);

/// 启动 Level-Based 对账时，单个 Running 实例内允许并发 `attach_only` 探测的上限。
const STARTUP_RECONCILE_CONCURRENCY_PER_INSTANCE: usize = 2;

/// 钝化排空时等待控制信道读泵消费尾帧自然 EOF 的有界超时。
const PASSIVATE_READER_EOF_TIMEOUT: Duration = Duration::from_secs(5);

/// Claude 会话 Virtual Actor 状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum ClaudeActorState {
    /// 已钝化：0 常驻进程、0 `SdkReader`，按需单飞激活或直读 SQLite 缓存。
    #[default]
    Passivated,
    /// 正在按需激活建立连接。
    Activating,
    /// 活跃态：持有进程/读取器连接，受空闲 TTL 与单实例上限约束。
    Active,
    /// 排空态：全程持会话锁离线结清状态、关闭写端等尾帧 EOF 后摘表回落 `Passivated`。
    Draining,
}

/// 阻止 Claude 会话被空闲钝化的 6 类 `HardPin` 原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum HardPinReason {
    /// ① 轮次正在执行或存在在途控制帧。
    ActiveTurnOrControl,
    /// ② 存在待答复审批或交互式提问。
    PendingApprovalOrQuestion,
    /// ③ 远程队列存在待发/在途消息或未核销 `pending_steerings`。
    PendingQueueOrSteering,
    /// ④ 压缩进行中、`native_control` 未结清、`compaction_model_restore` 未完成或存在待生效权限。
    PendingCompactionOrSettings,
    /// ⑤ 存在存活时长 `< 4h` 的后台任务。
    ActiveBackgroundTask,
    /// ⑥ 持有会话锁、编辑 `flock` 或未刷盘 `TurnSlot.dirty`。
    SessionLockOrDirtyState,
}

/// 触发会话钝化的来源分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PassivationReason {
    /// 无存活 CLI 的纯读取连接空闲达到 30s。
    ReaderOnlyIdle,
    /// 有存活 CLI 的热待机会话空闲达到 5 分钟（决策 2A）。
    HotStandbyTtl,
    /// 单实例空闲热待机超过 8 个，按 LRU 淘汰安静 >= 30s 的会话（决策 2A）。
    InstanceHotCapLru,
    /// 启动对账 `attach_only` 确认 `HostExited`，尾同步与恢复结算后立即归零。
    StartupHostExited,
    /// 用户确认终端接手释放占用后，同步停 `SdkReader` 并摘表解除实例级回收反向锁死。
    TerminalRelease,
}

impl PassivationReason {
    pub(super) const fn as_str(self) -> &'static str {
        match self {
            Self::ReaderOnlyIdle => "reader_only_idle",
            Self::HotStandbyTtl => "hot_standby_ttl",
            Self::InstanceHotCapLru => "instance_hot_cap_lru",
            Self::StartupHostExited => "startup_host_exited",
            Self::TerminalRelease => "terminal_release",
        }
    }
}

/// 每会话运行时 Virtual Actor 状态记录（存放于轻量叶子锁内，绝不跨 `.await` 持有）。
#[derive(Debug, Clone)]
pub(super) struct ClaudeActorEntry {
    pub state: ClaudeActorState,
    pub instance_id: String,
    pub last_activity_at: Instant,
    pub cli_alive: bool,
    pub inflight_controls: usize,
    pub holding_edit_lock: bool,
}

impl ClaudeActorEntry {
    fn new(instance_id: String, state: ClaudeActorState, cli_alive: bool) -> Self {
        Self {
            state,
            instance_id,
            last_activity_at: Instant::now(),
            cli_alive,
            inflight_controls: 0,
            holding_edit_lock: false,
        }
    }
}

/// 评估单会话 6 类 `HardPin` 所需的不可变输入。
pub(super) struct HardPinInput<'a> {
    pub conversation: &'a Conversation,
    pub now_ms: u64,
    pub inflight_controls: usize,
    pub has_pending_requests: bool,
    pub holding_session_lock: bool,
    pub holding_edit_lock: bool,
}

/// 单会话钝化巡检候选项（纯数据，便于脱离真实时钟与 IO 单独验证）。
#[derive(Debug, Clone)]
pub(super) struct PassivationCandidate {
    pub thread_id: String,
    pub instance_id: String,
    pub cli_alive: bool,
    pub idle_for: Duration,
    pub hard_pins: Vec<HardPinReason>,
}

/// Level-Based 启动对账准入判据（OPT-046 1-b1）：
/// 彻底废除 `!c.discovered` 全量重连判据，仅对存在真实未决运行态的共享已恢复会话执行启动对账，
/// 其余全部历史已完成会话保持 `Passivated`（0 进程、0 `SdkReader`、0 `shared_sync`、0 `TurnSlot` 加载）。
pub(super) fn needs_startup_reconciliation(c: &Conversation) -> bool {
    if !c.shared || c.deleted || !c.resumed {
        return false;
    }
    let has_running_state = c.active()
        || matches!(
            c.native_status["tempo"].as_str(),
            Some("active" | "blocked")
        )
        || matches!(
            c.native_status["sessionStatus"].as_str(),
            Some("active" | "busy" | "waiting")
        )
        || c.last_turn_status == "inProgress";
    let has_queue_or_steering = c.remote_queue.has_pending_steerings()
        || c.remote_queue.has_messages()
        || !c.queued_messages.is_empty();
    let has_background_task = has_any_background_task_marker(&c.native_status);
    let has_pending_control_or_restore = c.compaction_model_restore.is_some()
        || c.is_compacting()
        || Claude::has_pending_native_control(c);
    has_running_state
        || has_queue_or_steering
        || has_background_task
        || has_pending_control_or_restore
}

fn has_any_background_task_marker(status: &Value) -> bool {
    status["background"]
        .as_str()
        .is_some_and(|text| !text.trim().is_empty())
        || status["backgroundTaskItems"]
            .as_array()
            .is_some_and(|items| !items.is_empty())
}

/// 判定会话是否存在存活时长严格 `< 4h` 的后台任务（HardPin ⑤）。
/// 超过 4 小时的僵死后台任务不再无限钉死会话进程。
pub(super) fn has_active_background_task_within_pin_window(status: &Value, now_ms: u64) -> bool {
    if status["sessionAlive"] != true {
        return false;
    }
    let limit_ms = CLAUDE_BACKGROUND_TASK_PIN_MAX.as_millis() as u64;
    if let Some(items) = status["backgroundTaskItems"].as_array() {
        if items.is_empty() {
            return false;
        }
        return items.iter().any(|item| {
            let elapsed = item["startedAtMs"]
                .as_u64()
                .map(|start| now_ms.saturating_sub(start))
                .or_else(|| {
                    let base = item["elapsedMs"].as_u64()?;
                    let sampled = item["sampledAtMs"].as_u64()?;
                    Some(base.saturating_add(now_ms.saturating_sub(sampled)))
                });
            // 未带起始时间的活跃任务按保护窗内处理；已满 4h 的超时任务放行钝化。
            elapsed.is_none_or(|ms| ms < limit_ms)
        });
    }
    status["background"]
        .as_str()
        .is_some_and(|summary| !summary.trim().is_empty())
}

/// 判定共享会话 `TurnSlot` 或轮次列表是否存在尚未落盘的脏数据（HardPin ⑥ 组成）。
pub(super) fn conversation_turns_dirty(c: &Conversation) -> bool {
    c.turns.has_unmirrored_dirty()
        || (c.turns.has_slot() && c.turns.has_staged())
        || (c.turns.policy().apart
            && (c.turns.policy().flushed != Some(c.turns.policy().rev)
                || c.turns.needs_corrupt_flush()))
}

/// 评估单会话当前持有的全部 `HardPinReason`（返回空表示允许进入空闲钝化流程）。
pub(super) fn evaluate_hard_pins(input: &HardPinInput<'_>) -> Vec<HardPinReason> {
    let c = input.conversation;
    let mut pins = Vec::new();

    // ① 轮次执行 / 在途控制帧
    if c.active()
        || c.running_for_send()
        || c.last_turn_status == "inProgress"
        || input.inflight_controls > 0
    {
        pins.push(HardPinReason::ActiveTurnOrControl);
    }

    // ② 待答审批 / 提问
    if input.has_pending_requests
        || c.is_waiting_interaction()
        || (c.shared && c.native_status["sessionStatus"] == "waiting")
    {
        pins.push(HardPinReason::PendingApprovalOrQuestion);
    }

    // ③ 队列待发 / 在途 / pending_steerings
    if c.has_queued_work() {
        pins.push(HardPinReason::PendingQueueOrSteering);
    }

    // ④ 压缩 / native_control / compaction_model_restore 未完成 / 待生效权限
    if c.is_compacting()
        || Claude::has_pending_native_control(c)
        || c.compaction_model_restore.is_some()
        || c.native_control["settings"]["changes"]["permissionMode"]["state"].as_str()
            == Some("pending")
        || c.has_idle_permission_sync_hint()
    {
        pins.push(HardPinReason::PendingCompactionOrSettings);
    }

    // ⑤ 存活 < 4h 后台任务
    if has_active_background_task_within_pin_window(&c.native_status, input.now_ms) {
        pins.push(HardPinReason::ActiveBackgroundTask);
    }

    // ⑥ 持会话锁 / 编辑 flock / TurnSlot.dirty
    if input.holding_session_lock || input.holding_edit_lock || conversation_turns_dirty(c) {
        pins.push(HardPinReason::SessionLockOrDirtyState);
    }

    pins
}

/// 按 2026-12-28 OPT-046 决策 2A 规划本轮应钝化的会话列表：
/// 1. 任何持有 6 类 `HardPin` 的会话绝不纳入；
/// 2. 无存活 CLI 的纯读取连接空闲 >= 30s 立即钝化；
/// 3. 有存活 CLI 的热待机会话空闲 >= 5 分钟（300s）立即钝化；
/// 4. 其余同实例空闲热待机总数 > 8 时，对安静 >= 30s 的会话按 LRU（最久未活跃优先）钝化至 <= 8。
pub(super) fn plan_passivations(
    candidates: &[PassivationCandidate],
) -> Vec<(String, PassivationReason)> {
    let mut selected = Vec::new();
    let mut hot_by_instance: BTreeMap<&str, Vec<&PassivationCandidate>> = BTreeMap::new();

    for cand in candidates {
        if !cand.hard_pins.is_empty() {
            continue;
        }
        if !cand.cli_alive {
            if cand.idle_for >= CLAUDE_READER_ONLY_IDLE_TTL {
                selected.push((cand.thread_id.clone(), PassivationReason::ReaderOnlyIdle));
            }
            continue;
        }
        if cand.idle_for >= CLAUDE_IDLE_PASSIVATE_TTL {
            selected.push((cand.thread_id.clone(), PassivationReason::HotStandbyTtl));
            continue;
        }
        hot_by_instance
            .entry(cand.instance_id.as_str())
            .or_default()
            .push(cand);
    }

    for (_instance, mut group) in hot_by_instance {
        if group.len() <= CLAUDE_MAX_HOT_STANDBY_PER_INSTANCE {
            continue;
        }
        let excess = group.len() - CLAUDE_MAX_HOT_STANDBY_PER_INSTANCE;
        // 最久未活跃优先（idle_for 降序），平局按 thread_id 字典序保证确定性。
        group.sort_by(|a, b| {
            b.idle_for
                .cmp(&a.idle_for)
                .then_with(|| a.thread_id.cmp(&b.thread_id))
        });
        let mut evicted = 0usize;
        for cand in group {
            if evicted >= excess {
                break;
            }
            if cand.idle_for >= CLAUDE_LRU_MIN_QUIET {
                selected.push((cand.thread_id.clone(), PassivationReason::InstanceHotCapLru));
                evicted += 1;
            }
        }
    }

    selected
}

/// 在途控制帧 RAII 守卫：持有期间 `inflight_controls > 0` 触发 HardPin ①，防止并发操作中途被钝化。
pub(super) struct InflightControlGuard {
    service: Arc<Claude>,
    thread_id: String,
}

impl Drop for InflightControlGuard {
    fn drop(&mut self) {
        let mut map = self
            .service
            .actor_states
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = map.get_mut(&self.thread_id) {
            entry.inflight_controls = entry.inflight_controls.saturating_sub(1);
            entry.last_activity_at = Instant::now();
        }
    }
}

/// 历史消息编辑 `flock` RAII 守卫：持有期间触发 HardPin ⑥。
pub(super) struct EditLockGuard {
    service: Arc<Claude>,
    thread_id: String,
}

impl Drop for EditLockGuard {
    fn drop(&mut self) {
        let mut map = self
            .service
            .actor_states
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = map.get_mut(&self.thread_id) {
            entry.holding_edit_lock = false;
            entry.last_activity_at = Instant::now();
        }
    }
}

impl Claude {
    pub(super) fn actor_state(&self, id: &str) -> ClaudeActorState {
        self.actor_states
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .map_or(ClaudeActorState::Passivated, |entry| entry.state)
    }

    pub(super) fn set_actor_state(
        &self,
        id: &str,
        instance_id: &str,
        state: ClaudeActorState,
        cli_alive: Option<bool>,
    ) {
        let mut map = self.actor_states.lock().unwrap_or_else(|e| e.into_inner());
        let entry = map.entry(id.to_owned()).or_insert_with(|| {
            ClaudeActorEntry::new(instance_id.to_owned(), state, cli_alive.unwrap_or(false))
        });
        entry.state = state;
        if !instance_id.is_empty() {
            entry.instance_id = instance_id.to_owned();
        }
        if let Some(alive) = cli_alive {
            entry.cli_alive = alive;
        }
        if state == ClaudeActorState::Active {
            entry.last_activity_at = Instant::now();
        }
    }

    pub(super) fn touch_actor_activity(&self, id: &str, instance_id: &str) {
        let mut map = self.actor_states.lock().unwrap_or_else(|e| e.into_inner());
        let entry = map.entry(id.to_owned()).or_insert_with(|| {
            ClaudeActorEntry::new(instance_id.to_owned(), ClaudeActorState::Active, false)
        });
        entry.last_activity_at = Instant::now();
        if !instance_id.is_empty() {
            entry.instance_id = instance_id.to_owned();
        }
    }

    pub(super) fn update_actor_cli_alive(
        &self,
        id: &str,
        instance_id: &str,
        cli_alive: bool,
        refresh_activity: bool,
    ) {
        let mut map = self.actor_states.lock().unwrap_or_else(|e| e.into_inner());
        let entry = map.entry(id.to_owned()).or_insert_with(|| {
            ClaudeActorEntry::new(instance_id.to_owned(), ClaudeActorState::Active, cli_alive)
        });
        entry.cli_alive = cli_alive;
        if !instance_id.is_empty() {
            entry.instance_id = instance_id.to_owned();
        }
        if refresh_activity {
            entry.last_activity_at = Instant::now();
        }
    }

    pub(super) fn begin_inflight_control(
        self: &Arc<Self>,
        id: &str,
        instance_id: &str,
    ) -> InflightControlGuard {
        {
            let mut map = self.actor_states.lock().unwrap_or_else(|e| e.into_inner());
            let entry = map.entry(id.to_owned()).or_insert_with(|| {
                ClaudeActorEntry::new(instance_id.to_owned(), ClaudeActorState::Active, false)
            });
            entry.inflight_controls = entry.inflight_controls.saturating_add(1);
            entry.last_activity_at = Instant::now();
        }
        InflightControlGuard {
            service: Arc::clone(self),
            thread_id: id.to_owned(),
        }
    }

    pub(super) fn begin_edit_lock(self: &Arc<Self>, id: &str, instance_id: &str) -> EditLockGuard {
        {
            let mut map = self.actor_states.lock().unwrap_or_else(|e| e.into_inner());
            let entry = map.entry(id.to_owned()).or_insert_with(|| {
                ClaudeActorEntry::new(instance_id.to_owned(), ClaudeActorState::Active, false)
            });
            entry.holding_edit_lock = true;
            entry.last_activity_at = Instant::now();
        }
        EditLockGuard {
            service: Arc::clone(self),
            thread_id: id.to_owned(),
        }
    }

    #[cfg(test)]
    pub(super) fn set_actor_idle_for_test(
        &self,
        id: &str,
        instance_id: &str,
        cli_alive: bool,
        idle_for: Duration,
    ) {
        let mut map = self.actor_states.lock().unwrap_or_else(|e| e.into_inner());
        let entry = map.entry(id.to_owned()).or_insert_with(|| {
            ClaudeActorEntry::new(instance_id.to_owned(), ClaudeActorState::Active, cli_alive)
        });
        entry.state = ClaudeActorState::Active;
        entry.instance_id = instance_id.to_owned();
        entry.cli_alive = cli_alive;
        entry.last_activity_at = Instant::now()
            .checked_sub(idle_for)
            .unwrap_or_else(Instant::now);
    }

    /// 离线结清单个非活跃会话的未完成状态（`compaction_model_restore`、待生效权限、遗留活跃 `native_status`），
    /// 绝不调用 `c.turns` 击穿冷会话 `TurnSlot`；返回是否实际落盘修改了元数据。
    pub(super) async fn settle_offline_conversation_state(
        self: &Arc<Self>,
        id: &str,
        clear_stale_running: bool,
        mark_transcript_dirty: bool,
    ) -> anyhow::Result<bool> {
        let (_, changed) = self
            .change_if_changed(|saved| {
                let Some(c) = saved.conversations.get_mut_silent(id) else {
                    return Ok(((), false));
                };
                if c.deleted {
                    return Ok(((), false));
                }
                let mut mutated = false;
                if clear_stale_running {
                    let stale_running = c.active()
                        || matches!(
                            c.native_status["tempo"].as_str(),
                            Some("active" | "blocked")
                        )
                        || matches!(
                            c.native_status["sessionStatus"].as_str(),
                            Some("active" | "busy" | "waiting")
                        )
                        || c.native_status["sessionAlive"] == true;
                    if stale_running {
                        c.native_status =
                            json!({"tempo": "idle", "sessionStatus": "idle", "sessionAlive": false});
                        mutated = true;
                    }
                    if c.last_turn_status == "inProgress" {
                        c.last_turn_status.clear();
                        mutated = true;
                    }
                }
                if mark_transcript_dirty && !c.external_transcript_dirty {
                    c.external_transcript_dirty = true;
                    mutated = true;
                }
                // 仅当已非活跃且非压缩进行中时，离线结清 `compaction_model_restore` 回原模型与思考深度，
                // 避免重激活后卡在手动压缩临时模型。
                if !c.active()
                    && !c.is_compacting()
                    && !c.remote_queue.is_awaiting_compaction()
                    && let Some(restore) = c.compaction_model_restore.take()
                {
                    if !restore.original_model.is_empty() {
                        c.model = restore.original_model;
                    }
                    c.effort = restore.original_effort;
                    mutated = true;
                }
                if c.settle_pending_permission_when_inactive() {
                    mutated = true;
                }
                if mutated {
                    // 仅真有字段修改时才正式记入事务变更与撤销快照。
                    saved.conversations.touch();
                }
                Ok(((), mutated))
            })
            .await?;
        Ok(changed)
    }

    /// 会话锁内单飞激活（OPT-046 1-b4）：
    /// 调用方已持有 `self.locks[id]`，因此若此前正处于 `Draining`，必然等其完整排空、摘表并置 `Passivated`
    /// 后才会进入此处，彻底杜绝向半关闭旧连接写入。
    pub(super) async fn ensure_active_process_locked(
        self: &Arc<Self>,
        id: &str,
        c: &Conversation,
        wake_reason: WakeReason,
    ) -> anyhow::Result<(Arc<Process>, bool)> {
        let inst_id = c.config.instance_id();
        if let Some(existing) = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|p| p.channel.live.load(Ordering::Acquire) && self.has_open_process_writer(p))
            .cloned()
        {
            self.touch_actor_activity(id, &inst_id);
            if !c.config.is_local() && wake_reason.refreshes_foreground_activity() {
                record_foreground_activity(&c.config.distribution);
            }
            return Ok((existing, false));
        }

        if !c.config.is_local() {
            self.check_wsl_wake(&c.config, WakePolicy::AllowWake(wake_reason))
                .await
                .map_err(|e| super::error(503, e.to_string()))?;
        }
        self.set_actor_state(id, &inst_id, ClaudeActorState::Activating, None);
        let spawned = match self.spawn(c).await {
            Ok(process) => process,
            Err(err) => {
                self.set_actor_state(id, &inst_id, ClaudeActorState::Passivated, Some(false));
                return Err(err);
            }
        };
        if !self.accepting() {
            self.graceful_shutdown_process(&spawned, PASSIVATE_READER_EOF_TIMEOUT)
                .await;
            self.set_actor_state(id, &inst_id, ClaudeActorState::Passivated, Some(false));
            return Err(super::error(503, "远程服务正在关闭，Claude 操作尚未派发"));
        }
        self.processes
            .lock()
            .await
            .insert(id.to_owned(), spawned.clone());
        let cli_alive = c.native_status["sessionAlive"] == true;
        self.set_actor_state(id, &inst_id, ClaudeActorState::Active, Some(cli_alive));
        if c.external_transcript_dirty {
            // 仅在 shared_sync 明确返回 Ok 时才清零脏标，失败时保留以便下次激活或打开继续补偿同步。
            if spawned
                .control(json!({"subtype": "shared_sync"}), None)
                .await
                .is_ok()
            {
                let _ = self
                    .change_if_changed(|saved| {
                        let Some(cur) = saved.conversations.get_mut_silent(id) else {
                            return Ok(((), false));
                        };
                        if !cur.external_transcript_dirty {
                            return Ok(((), false));
                        }
                        cur.external_transcript_dirty = false;
                        saved.conversations.touch();
                        Ok(((), true))
                    })
                    .await;
            }
        }
        Ok((spawned, true))
    }

    /// 会话锁内执行 `Draining -> Passivated` 尾帧排空钝化（OPT-046 1-b4）：
    /// 全程由调用方持有 `self.locks[id]`，按序执行：
    /// 1. 置 `Draining`；
    /// 2. 若需优雅停 CLI（`stop_cli_first`），发 `shared_shutdown` 确认空闲可停（若变忙则中止回退 `Active`）；
    /// 3. 离线落盘结清已完成压缩的 `compaction_model_restore` 与待生效权限；
    /// 4. 关闭控制信道写端，等待读泵自然读完所有尾帧（确保 `retired_usage` 等尾帧不丢）及底层 `SupervisedWslChild` 优雅退出；
    /// 5. 再次复核离线结清与脏落盘，摘除 `self.processes` 并回落 `Passivated`。
    pub(super) async fn drain_and_passivate_locked(
        self: &Arc<Self>,
        id: &str,
        process: &Arc<Process>,
        reason: PassivationReason,
        stop_cli_first: bool,
    ) -> anyhow::Result<bool> {
        self.drain_and_passivate_with_options_locked(id, process, reason, stop_cli_first, false)
            .await
    }

    pub(super) async fn drain_and_passivate_with_options_locked(
        self: &Arc<Self>,
        id: &str,
        process: &Arc<Process>,
        reason: PassivationReason,
        stop_cli_first: bool,
        allow_stale_background: bool,
    ) -> anyhow::Result<bool> {
        let inst_id = self
            .saved
            .read_snapshot()
            .get(id)
            .map(|c| c.config.instance_id())
            .unwrap_or_default();
        self.set_actor_state(id, &inst_id, ClaudeActorState::Draining, None);

        if stop_cli_first && process.shared && process.channel.live.load(Ordering::Acquire) {
            match self
                .shutdown_process_with_options(process, allow_stale_background)
                .await
            {
                Ok(reply) if reply["stopped"] == true => {}
                _ => {
                    // 最后关头会话变忙或有保护窗内后台任务：中止钝化，绝不强杀活跃任务。
                    self.set_actor_state(id, &inst_id, ClaudeActorState::Active, Some(true));
                    return Ok(false);
                }
            }
        }

        // 先在离线前结清已完成压缩的模型恢复与待生效权限。
        let _ = self
            .settle_offline_conversation_state(id, false, false)
            .await;

        // 关闭写端 → 等待读泵自然读完管道内所有尾帧 EOF → 优雅关闭底层 SupervisedWslChild。
        self.graceful_shutdown_process(process, PASSIVATE_READER_EOF_TIMEOUT)
            .await;

        // 读泵消化尾帧后再次结清，防尾帧新带回待结清字段。
        let _ = self
            .settle_offline_conversation_state(id, false, false)
            .await;

        {
            let mut processes = self.processes.lock().await;
            if processes
                .get(id)
                .is_some_and(|cur| cur.channel.generation == process.channel.generation)
            {
                processes.remove(id);
            }
        }
        self.set_actor_state(id, &inst_id, ClaudeActorState::Passivated, Some(false));
        diagnose_event(
            "claude.actor.passivated",
            json!({
                "threadId": id,
                "reason": reason.as_str(),
            }),
        );
        Ok(true)
    }

    /// 尝试对单个候选会话执行空闲钝化（非阻塞 `try_lock` 会话锁，锁内二次复核全部 6 类 `HardPin`）。
    pub(super) async fn passivate_session_if_eligible(
        self: &Arc<Self>,
        id: &str,
        reason: PassivationReason,
    ) -> bool {
        let lock = crate::keyed_locks::keyed_lock(&self.locks, id).await;
        let Ok(_guard) = lock.try_lock() else {
            return false;
        };
        let Some(process) = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|p| p.channel.live.load(Ordering::Acquire))
            .cloned()
        else {
            return false;
        };
        let Ok(c) = self.conversation(id).await else {
            return false;
        };
        let has_pending_requests = self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|reqs| !reqs.is_empty());
        let (inflight_controls, holding_edit_lock, cli_alive) = {
            let map = self.actor_states.lock().unwrap_or_else(|e| e.into_inner());
            map.get(id).map_or(
                (0, false, c.native_status["sessionAlive"] == true),
                |entry| {
                    (
                        entry.inflight_controls,
                        entry.holding_edit_lock,
                        entry.cli_alive || c.native_status["sessionAlive"] == true,
                    )
                },
            )
        };
        let pins = evaluate_hard_pins(&HardPinInput {
            conversation: &c,
            now_ms: now_ms(),
            inflight_controls,
            has_pending_requests,
            // 当前会话锁正由本钝化任务自己持有，锁内复核只检查除本锁外的其余 HardPin 要素。
            holding_session_lock: false,
            holding_edit_lock,
        });
        if !pins.is_empty() {
            return false;
        }
        let stop_cli = cli_alive && !matches!(reason, PassivationReason::StartupHostExited);
        // 锁内 HardPin 已确认全部为空：若此时仍带后台任务标记，说明该任务均已超时 >= 4h 僵死，允许 shared_shutdown 放行钝化。
        let allow_stale_background = stop_cli && has_any_background_task_marker(&c.native_status);
        self.drain_and_passivate_with_options_locked(
            id,
            &process,
            reason,
            stop_cli,
            allow_stale_background,
        )
        .await
        .unwrap_or(false)
    }

    /// 执行一轮 Claude Virtual Actor 空闲钝化巡检（默认每 30 秒由后台任务调用，单测可直接调用）。
    pub(super) async fn reclaim_passivation_tick(self: &Arc<Self>) -> usize {
        if !self.accepting() {
            return 0;
        }
        let live_ids: Vec<String> = self
            .processes
            .lock()
            .await
            .iter()
            .filter(|(id, p)| !id.is_empty() && p.channel.live.load(Ordering::Acquire))
            .map(|(id, _)| id.clone())
            .collect();
        if live_ids.is_empty() {
            return 0;
        }
        let now = now_ms();
        let saved_snapshot = self.saved.read_snapshot();
        let pending_req_ids: std::collections::HashSet<String> = {
            let guard = self.requests.lock().await;
            guard
                .iter()
                .filter(|(_, map)| !map.is_empty())
                .map(|(id, _)| id.clone())
                .collect()
        };
        let locked_ids: std::collections::HashSet<String> = {
            let locks = self.locks.lock().await;
            locks
                .iter()
                .filter_map(|(k, m)| m.try_lock().is_err().then(|| k.clone()))
                .collect()
        };
        let actor_snapshot: HashMap<String, ClaudeActorEntry> = self
            .actor_states
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();

        let mut candidates = Vec::with_capacity(live_ids.len());
        for id in live_ids {
            let Some(c) = saved_snapshot.get(&id).filter(|c| !c.deleted) else {
                continue;
            };
            let entry = actor_snapshot.get(&id);
            if entry.is_some_and(|e| e.state == ClaudeActorState::Draining) {
                continue;
            }
            let cli_alive = entry.map(|e| e.cli_alive).unwrap_or(false)
                || c.native_status["sessionAlive"] == true;
            let idle_for = match entry {
                Some(e) => e.last_activity_at.elapsed(),
                None => {
                    // 防御性补登记：若历史路径或并发激活遗漏了 actor_states 记录，按 updated_at 估算空闲时长并补齐，避免永不淘汰。
                    self.set_actor_state(
                        &id,
                        &c.config.instance_id(),
                        ClaudeActorState::Active,
                        Some(cli_alive),
                    );
                    Duration::from_millis(now.saturating_sub(c.updated_at))
                }
            };
            let pins = evaluate_hard_pins(&HardPinInput {
                conversation: c,
                now_ms: now,
                inflight_controls: entry.map_or(0, |e| e.inflight_controls),
                has_pending_requests: pending_req_ids.contains(&id),
                holding_session_lock: locked_ids.contains(&id),
                holding_edit_lock: entry.is_some_and(|e| e.holding_edit_lock),
            });
            candidates.push(PassivationCandidate {
                thread_id: id,
                instance_id: c.config.instance_id(),
                cli_alive,
                idle_for,
                hard_pins: pins,
            });
        }

        let plan = plan_passivations(&candidates);
        let mut reclaimed = 0usize;
        for (id, reason) in plan {
            if !self.accepting() {
                break;
            }
            if self.passivate_session_if_eligible(&id, reason).await {
                reclaimed += 1;
            }
        }
        reclaimed
    }

    /// Level-Based 启动对账主入口（OPT-046 1-b1）：
    /// 1. 仅筛选 `needs_startup_reconciliation(c)` 的未决运行态会话，已完成历史会话 0 激活；
    /// 2. 按实例分组并前置 `WakePolicy::RequireRunning`：
    ///    - `Stopped` WSL 零唤醒，离线结算遗留活跃态并标 `external_transcript_dirty = true`；
    ///    - `Running` WSL / 本机以每实例 `Semaphore(2)` 并发 `attach_only` 探测宿主；
    ///      `HostExited` 会话完成尾同步与恢复结算后立即钝化关闭 `SdkReader` 归零。
    pub(super) async fn reconcile_startup_now(self: &Arc<Self>) {
        if !self.accepting() {
            return;
        }
        let mut by_instance: BTreeMap<String, (WslConfig, Vec<Conversation>)> = BTreeMap::new();
        {
            let snapshot = self.saved.read_snapshot();
            for c in snapshot
                .values()
                .filter(|c| needs_startup_reconciliation(c))
            {
                by_instance
                    .entry(c.config.instance_id())
                    .or_insert_with(|| (c.config.clone(), Vec::new()))
                    .1
                    .push(c.clone());
            }
        }
        if by_instance.is_empty() {
            return;
        }

        for (_inst_id, (config, conversations)) in by_instance {
            if !self.accepting() {
                break;
            }
            if !config.is_local()
                && self
                    .check_wsl_wake(&config, WakePolicy::RequireRunning)
                    .await
                    .is_err()
            {
                // Stopped WSL：零唤醒，离线结算遗留运行态并标记 external_transcript_dirty。
                for c in conversations {
                    if !self.accepting() {
                        break;
                    }
                    let _ = self
                        .settle_offline_conversation_state(&c.id, true, true)
                        .await;
                    self.set_actor_state(
                        &c.id,
                        &c.config.instance_id(),
                        ClaudeActorState::Passivated,
                        Some(false),
                    );
                }
                continue;
            }

            let sem = Arc::new(Semaphore::new(STARTUP_RECONCILE_CONCURRENCY_PER_INSTANCE));
            let mut tasks = Vec::with_capacity(conversations.len());
            for conversation in conversations {
                let service = Arc::clone(self);
                let sem = Arc::clone(&sem);
                tasks.push(tokio::spawn(async move {
                    let Ok(_permit) = sem.acquire_owned().await else {
                        return;
                    };
                    if !service.accepting() {
                        return;
                    }
                    service.reconcile_running_conversation(conversation).await;
                }));
            }
            for task in tasks {
                let _ = task.await;
            }
        }
    }

    async fn reconcile_running_conversation(self: &Arc<Self>, conversation: Conversation) {
        let id = conversation.id.clone();
        let inst_id = conversation.config.instance_id();
        let lock = crate::keyed_locks::keyed_lock(&self.locks, &id).await;
        let _guard = lock.lock().await;
        if !self.accepting() {
            return;
        }
        if self
            .processes
            .lock()
            .await
            .get(&id)
            .is_some_and(|p| p.channel.live.load(Ordering::Acquire))
        {
            if conversation.remote_queue.has_pending_steerings() {
                drop(_guard);
                self.spawn_verify_pending_steerings(id);
            }
            return;
        }

        let Ok(latest) = self.conversation(&id).await else {
            return;
        };
        if !needs_startup_reconciliation(&latest) {
            return;
        }

        self.set_actor_state(&id, &inst_id, ClaudeActorState::Activating, None);
        let Ok(process) = self.spawn_for_reconcile(&latest).await else {
            self.set_actor_state(&id, &inst_id, ClaudeActorState::Passivated, Some(false));
            return;
        };
        if !self.accepting() {
            self.graceful_shutdown_process(&process, PASSIVATE_READER_EOF_TIMEOUT)
                .await;
            self.set_actor_state(&id, &inst_id, ClaudeActorState::Passivated, Some(false));
            return;
        }
        self.processes
            .lock()
            .await
            .insert(id.clone(), process.clone());

        let (cli_state, _) = self.check_cli_state_locked(&id, false).await;
        // 尾同步：无论 Alive 还是 Exited，确保补齐原生历史与末帧 retired_usage。
        let _ = process
            .control(json!({"subtype": "shared_sync"}), None)
            .await;

        match cli_state {
            ClaudeCliState::Alive => {
                self.set_actor_state(&id, &inst_id, ClaudeActorState::Active, Some(true));
                if let Ok(cur) = self.conversation(&id).await
                    && cur
                        .remote_queue
                        .pending_steerings
                        .iter()
                        .any(|ps| ps.released || ps.cancel_requested)
                {
                    drop(_guard);
                    self.spawn_verify_pending_steerings(id);
                }
            }
            ClaudeCliState::Exited => {
                // HostExited：结清待生效引导与恢复项后，若无其他可立即派发工作，立即钝化关闭 SdkReader 归零。
                let mut pending_settled = true;
                if let Ok(cur) = self.conversation(&id).await
                    && cur.remote_queue.has_pending_steerings()
                {
                    let all_ids: Vec<String> = cur
                        .remote_queue
                        .pending_steerings
                        .iter()
                        .map(|ps| ps.id.clone())
                        .collect();
                    pending_settled = self
                        .reconcile_released_pending_steerings_locked(&id, &all_ids, Some(&process))
                        .await
                        .unwrap_or(false);
                }
                let _ = self
                    .settle_offline_conversation_state(&id, true, false)
                    .await;
                let keep_for_auto_send = self
                    .conversation(&id)
                    .await
                    .is_ok_and(|cur| cur.can_auto_send());
                if !keep_for_auto_send {
                    let _ = self
                        .drain_and_passivate_locked(
                            &id,
                            &process,
                            PassivationReason::StartupHostExited,
                            false,
                        )
                        .await;
                } else {
                    self.set_actor_state(&id, &inst_id, ClaudeActorState::Active, Some(false));
                }
                if !pending_settled {
                    drop(_guard);
                    self.spawn_verify_pending_steerings(id);
                }
            }
            ClaudeCliState::Unknown => {
                let has_pending = self
                    .conversation(&id)
                    .await
                    .is_ok_and(|cur| cur.remote_queue.has_pending_steerings());
                if has_pending {
                    self.set_actor_state(&id, &inst_id, ClaudeActorState::Active, Some(false));
                    drop(_guard);
                    self.spawn_verify_pending_steerings(id);
                } else {
                    let _ = self
                        .drain_and_passivate_locked(
                            &id,
                            &process,
                            PassivationReason::StartupHostExited,
                            false,
                        )
                        .await;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::claude::tests::fixture;

    #[test]
    fn needs_startup_reconciliation_ignores_discovered_and_checks_pending_runtime() {
        let (_dir, _svc, mut c) = fixture();
        c.shared = true;
        c.resumed = true;
        c.deleted = false;
        c.discovered = false;
        c.native_status = json!({"tempo": "idle", "sessionStatus": "idle", "sessionAlive": false});
        c.last_turn_status = "completed".into();
        c.turns.clear();

        assert!(
            !needs_startup_reconciliation(&c),
            "已完成托管历史会话（discovered=false）不得再进入启动对账"
        );

        let mut running = c.clone();
        running.native_status = json!({"tempo": "active", "sessionStatus": "busy"});
        assert!(needs_startup_reconciliation(&running));

        let mut bg = c.clone();
        bg.native_status = json!({"tempo": "idle", "background": "1 shell"});
        assert!(needs_startup_reconciliation(&bg));

        let mut restore = c.clone();
        restore.compaction_model_restore = Some(super::super::CompactionModelRestore {
            original_model: "opus".into(),
            original_effort: "high".into(),
            compaction_model: "haiku".into(),
            command_id: "cmd-1".into(),
        });
        assert!(needs_startup_reconciliation(&restore));
    }

    #[test]
    fn evaluate_hard_pins_covers_all_six_categories_and_background_4h_limit() {
        let (_dir, _svc, mut base) = fixture();
        base.shared = true;
        base.resumed = true;
        base.native_status =
            json!({"tempo": "idle", "sessionStatus": "idle", "sessionAlive": true});
        base.last_turn_status = "completed".into();
        base.turns.clear();
        let _ = base.turns.take_mirror_dirty();

        let now = 10_000_000_000u64;
        assert!(
            evaluate_hard_pins(&HardPinInput {
                conversation: &base,
                now_ms: now,
                inflight_controls: 0,
                has_pending_requests: false,
                holding_session_lock: false,
                holding_edit_lock: false,
            })
            .is_empty()
        );

        // ① 在途控制帧
        assert!(
            evaluate_hard_pins(&HardPinInput {
                conversation: &base,
                now_ms: now,
                inflight_controls: 1,
                has_pending_requests: false,
                holding_session_lock: false,
                holding_edit_lock: false,
            })
            .contains(&HardPinReason::ActiveTurnOrControl)
        );

        // ② 待答审批
        assert!(
            evaluate_hard_pins(&HardPinInput {
                conversation: &base,
                now_ms: now,
                inflight_controls: 0,
                has_pending_requests: true,
                holding_session_lock: false,
                holding_edit_lock: false,
            })
            .contains(&HardPinReason::PendingApprovalOrQuestion)
        );

        // ③ 排队消息
        let mut with_queue = base.clone();
        with_queue.queued_messages = vec![json!({"id": "q1"})];
        assert!(
            evaluate_hard_pins(&HardPinInput {
                conversation: &with_queue,
                now_ms: now,
                inflight_controls: 0,
                has_pending_requests: false,
                holding_session_lock: false,
                holding_edit_lock: false,
            })
            .contains(&HardPinReason::PendingQueueOrSteering)
        );

        // ④ 未完成压缩模型恢复
        let mut with_restore = base.clone();
        with_restore.compaction_model_restore = Some(super::super::CompactionModelRestore {
            original_model: "sonnet".into(),
            original_effort: "".into(),
            compaction_model: "haiku".into(),
            command_id: "c1".into(),
        });
        assert!(
            evaluate_hard_pins(&HardPinInput {
                conversation: &with_restore,
                now_ms: now,
                inflight_controls: 0,
                has_pending_requests: false,
                holding_session_lock: false,
                holding_edit_lock: false,
            })
            .contains(&HardPinReason::PendingCompactionOrSettings)
        );

        // ⑤ 后台任务 < 4h 保护，>= 4h 解除保护
        let mut bg_fresh = base.clone();
        bg_fresh.native_status = json!({
            "tempo": "idle",
            "sessionStatus": "idle",
            "sessionAlive": true,
            "backgroundTaskItems": [{"id": "t1", "startedAtMs": now - 60_000}]
        });
        assert!(
            evaluate_hard_pins(&HardPinInput {
                conversation: &bg_fresh,
                now_ms: now,
                inflight_controls: 0,
                has_pending_requests: false,
                holding_session_lock: false,
                holding_edit_lock: false,
            })
            .contains(&HardPinReason::ActiveBackgroundTask)
        );

        assert_eq!(CLAUDE_RECLAIM_TICK_INTERVAL, Duration::from_secs(30));
        let mut bg_expired = base.clone();
        bg_expired.native_status = json!({
            "tempo": "idle",
            "sessionStatus": "idle",
            "sessionAlive": true,
            "backgroundTaskItems": [{"id": "t1", "startedAtMs": now - (4 * 3600 * 1000 + 1000)}]
        });
        assert!(
            !evaluate_hard_pins(&HardPinInput {
                conversation: &bg_expired,
                now_ms: now,
                inflight_controls: 0,
                has_pending_requests: false,
                holding_session_lock: false,
                holding_edit_lock: false,
            })
            .contains(&HardPinReason::ActiveBackgroundTask)
        );

        // ⑥ 会话锁 / 编辑 flock / TurnSlot.dirty
        assert!(
            evaluate_hard_pins(&HardPinInput {
                conversation: &base,
                now_ms: now,
                inflight_controls: 0,
                has_pending_requests: false,
                holding_session_lock: true,
                holding_edit_lock: false,
            })
            .contains(&HardPinReason::SessionLockOrDirtyState)
        );

        assert!(
            evaluate_hard_pins(&HardPinInput {
                conversation: &base,
                now_ms: now,
                inflight_controls: 0,
                has_pending_requests: false,
                holding_session_lock: false,
                holding_edit_lock: true,
            })
            .contains(&HardPinReason::SessionLockOrDirtyState)
        );

        let mut dirty = base.clone();
        dirty.turns.push(json!({"id": "t-dirty"}));
        assert!(
            evaluate_hard_pins(&HardPinInput {
                conversation: &dirty,
                now_ms: now,
                inflight_controls: 0,
                has_pending_requests: false,
                holding_session_lock: false,
                holding_edit_lock: false,
            })
            .contains(&HardPinReason::SessionLockOrDirtyState)
        );
    }

    #[test]
    fn plan_passivations_enforces_decision_2a_ttl_and_per_instance_lru_cap() {
        let mut candidates = Vec::new();
        // 1) 无存活 CLI：29s 不钝化，30s 立即钝化
        candidates.push(PassivationCandidate {
            thread_id: "reader-young".into(),
            instance_id: "inst-a".into(),
            cli_alive: false,
            idle_for: Duration::from_secs(29),
            hard_pins: vec![],
        });
        candidates.push(PassivationCandidate {
            thread_id: "reader-old".into(),
            instance_id: "inst-a".into(),
            cli_alive: false,
            idle_for: Duration::from_secs(30),
            hard_pins: vec![],
        });
        // 2) 有存活 CLI 满 5 分钟立即钝化
        candidates.push(PassivationCandidate {
            thread_id: "hot-expired".into(),
            instance_id: "inst-a".into(),
            cli_alive: true,
            idle_for: Duration::from_secs(300),
            hard_pins: vec![],
        });
        // 3) 持有 HardPin 即使超 5 分钟也绝不钝化
        candidates.push(PassivationCandidate {
            thread_id: "pinned-old".into(),
            instance_id: "inst-a".into(),
            cli_alive: true,
            idle_for: Duration::from_secs(600),
            hard_pins: vec![HardPinReason::ActiveTurnOrControl],
        });
        // 4) 同实例 10 个未满 5min 的空闲热待机：超出 8 的 2 个按最久未活跃（>= 30s）LRU 钝化
        for i in 0..10u64 {
            candidates.push(PassivationCandidate {
                thread_id: format!("hot-{i:02}"),
                instance_id: "inst-b".into(),
                cli_alive: true,
                idle_for: Duration::from_secs(20 + i * 10),
                hard_pins: vec![],
            });
        }

        let plan = plan_passivations(&candidates);
        assert!(plan.contains(&("reader-old".into(), PassivationReason::ReaderOnlyIdle)));
        assert!(!plan.iter().any(|(id, _)| id == "reader-young"));
        assert!(plan.contains(&("hot-expired".into(), PassivationReason::HotStandbyTtl)));
        assert!(!plan.iter().any(|(id, _)| id == "pinned-old"));
        // inst-b 中最久未活跃的是 hot-09 (110s) 与 hot-08 (100s)
        assert!(plan.contains(&("hot-09".into(), PassivationReason::InstanceHotCapLru)));
        assert!(plan.contains(&("hot-08".into(), PassivationReason::InstanceHotCapLru)));
        assert_eq!(
            plan.iter()
                .filter(|(_, r)| *r == PassivationReason::InstanceHotCapLru)
                .count(),
            2
        );
    }
}
