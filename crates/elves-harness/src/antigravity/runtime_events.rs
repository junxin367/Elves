//! Antigravity ACP 通知与反向请求泵、会话更新投影、被动唤醒收敛与审批取消。

use elves_protocol_types::{ItemRef, TurnMut, TurnRef};

use super::*;
use crate::queue_input::publish_queue_changed;

/// AGY-016：常规托管轮次执行期有界节流检查点最小落盘间隔（4 秒，避免逐 token 刷写 SQLite WAL）。
const STREAM_CHECKPOINT_INTERVAL_MS: u64 = 4_000;
/// AGY-016：自上次检查点以来公开 `agentMessage` 累计新增达 1024 字节视为实质步骤进展。
const STREAM_CHECKPOINT_AGENT_BYTES: usize = 1024;

/// AGY-016：在投影工具更新前只读查询对应工具条目的原状态，避免提前触发 `TurnList` COW 标脏。
fn tool_status_before_update(turn: &Value, update: &Value) -> Option<Option<String>> {
    if !matches!(
        update["sessionUpdate"].as_str(),
        Some("tool_call" | "tool_call_update")
    ) {
        return None;
    }
    let call_id = update["toolCallId"].as_str().filter(|s| !s.is_empty())?;
    let target_id = format!("agy-tool-{call_id}");
    Some(
        turn["items"]
            .as_array()
            .and_then(|items| items.iter().find(|it| it["id"] == target_id))
            .and_then(|it| it["status"].as_str())
            .map(str::to_owned),
    )
}

/// AGY-016：判定活跃托管轮次流式更新是否构成实质步骤进展并满足 4 秒有界节流落盘条件：
/// 1) 新增工具调用或工具进入终态；
/// 2) 思考块结束（`closed_items` 含 `reasoning` 或非分片完整 `agent_thought`）；
/// 3) 公开 `agentMessage` 自上次检查点累计新增达 1024 字节。
fn should_checkpoint_active_stream(
    c: &mut Conversation,
    update: &Value,
    prev_tool_status: Option<Option<String>>,
    closed_items: &[Value],
    changed_items: &[Value],
    now: u64,
) -> bool {
    if c.compacting()
        || (c.active_turn_id.is_none() && !c.passive_wakeup.is_active())
        || (closed_items.is_empty() && changed_items.is_empty())
    {
        return false;
    }
    let kind = update["sessionUpdate"].as_str().unwrap_or("");
    let tool_progressed = matches!(kind, "tool_call" | "tool_call_update")
        && prev_tool_status.is_some_and(|before| {
            changed_items.iter().any(|item| {
                let status = item["status"].as_str();
                let entered_terminal =
                    matches!(status, Some("completed" | "failed" | "interrupted"))
                        && before.as_deref() != status;
                before.is_none() || entered_terminal
            })
        });
    let thought_closed = closed_items.iter().any(|item| item["type"] == "reasoning")
        || (kind == "agent_thought"
            && changed_items.iter().any(|item| item["type"] == "reasoning"));
    if matches!(kind, "agent_message_chunk" | "agent_message")
        && changed_items
            .iter()
            .any(|item| item["type"] == "agentMessage")
    {
        let added = projection::extract_content_text(&update["content"]).len();
        c.stream_checkpoint_agent_bytes = c.stream_checkpoint_agent_bytes.saturating_add(added);
    }
    if tool_progressed || thought_closed {
        c.stream_checkpoint_agent_bytes = c
            .stream_checkpoint_agent_bytes
            .max(STREAM_CHECKPOINT_AGENT_BYTES);
    }
    c.stream_checkpoint_agent_bytes >= STREAM_CHECKPOINT_AGENT_BYTES
        && now.saturating_sub(c.last_stream_checkpoint_at_ms) >= STREAM_CHECKPOINT_INTERVAL_MS
}

fn record_usage_update(turn: &mut Value, update: &Value, model: &str, active: bool, now: u64) {
    let tr = TurnRef::new(turn);
    let previous = tr.acp_usage().unwrap_or(&Value::Null);
    let nested = &update["_meta"]["antigravity"]["turnUsage"];
    let mut actual = if nested.is_object() {
        // OPT-033：turnUsage 是当前 prompt 的快照，不逐帧相加。回放、被动唤醒、
        // 多个 prompt 共享轮次时没有唯一归属，只采用原生逐调用账本。
        if !active
            || turn["status"] != "inProgress"
            || is_inherited_turn(turn)
            || is_manual_compact_turn(turn)
            || tr.pending_prompts_opt().unwrap_or(1) != 1
            || tr.agy_prompt_usage_responses().unwrap_or(0) > 0
            || !(single_prompt_input(turn) || tr.has_pending_user_item())
        {
            return;
        }
        let Some(mut snapshot) = transcript_metrics::turn_usage_snapshot(nested) else {
            return;
        };
        let previous_snapshot = tr
            .pending_user_item()
            .map(|item| &item["turnUsage"])
            .unwrap_or(previous);
        if previous_snapshot["source"] == "turn-usage"
            && previous_snapshot["totalTokens"].as_u64() >= snapshot["totalTokens"].as_u64()
        {
            return;
        }
        snapshot["source"] = json!("turn-usage");
        snapshot["turnId"] = turn["id"].clone();
        snapshot["promptScope"] = json!("single");
        snapshot
    } else if (update["inputTokens"].is_u64() || update["outputTokens"].is_u64())
        && !matches!(previous["source"].as_str(), Some("prompt" | "turn-usage"))
    {
        // 旧版顶层明细仅代表单步，纯 used / size 通知不改本轮用量。
        let mut step = update.clone();
        step["source"] = json!("usage-update");
        step
    } else {
        return;
    };
    actual["lastObservedAtMs"] = json!(now);
    actual["model"] = json!(model);
    let mut tm = TurnMut::new(turn);
    // 未确认前跟随内部待发条目暂存，不进入统计或正文；拒绝时由原有清理路径一起丢弃。
    if actual["source"] == "turn-usage"
        && let Some(mut item) = tm.clear_pending_user_item()
    {
        item["turnUsage"] = actual;
        tm.set_pending_user_item(item);
    } else {
        tm.set_acp_usage(actual);
    }
}

struct SubagentCardMutation<R> {
    changed: bool,
    emit_positions: Vec<(usize, usize)>,
    output: R,
}

/// 分发单条 ACP 通知帧：校验服务与当前 runtime 所有权后处理 `session/update` 或放行 `order_barrier`。
/// 返回 `false` 表示服务已释放或当前 runtime 已失主，由外层调用方决定 `return`（跳过尾段清理）或 `break`（走尾段清理）。
pub(super) async fn dispatch_runtime_update_frame(
    weak_updates: &Weak<Antigravity>,
    tid_updates: &str,
    update_runtime: &Arc<ActiveRuntime>,
    frame: Value,
) -> bool {
    let Some(service) = weak_updates.upgrade() else {
        return false;
    };
    let current = service.runtimes.lock().await.get(tid_updates).cloned();
    if !current.is_some_and(|rt| Arc::ptr_eq(&rt, update_runtime)) {
        return false;
    }
    if frame["method"] == "session/update" {
        let update = &frame["params"]["update"];
        service
            .handle_session_update_for_runtime(tid_updates, Some(update_runtime), update)
            .await;
    } else if let Some(barrier_id) = order_barrier::barrier_id(&frame) {
        update_runtime.order.release(barrier_id);
    }
    true
}

/// 将空闲会话切入新一波被动唤醒活跃态，按需失效目标轮次的 `_generationTiming` 并构造 `thread/status/changed` 事件。
/// 调用方保留各自的冷却前置判断、落盘顺序、`bump_passive_settle_gen` 时机与事件发布时机。
pub(super) fn enter_passive_active_wave(
    c: &mut Conversation,
    thread_id: &str,
    tid_str: &str,
    now: u64,
    turn_idx: Option<usize>,
) -> Value {
    // 已终态轮次被被动唤醒继续追加输出时，旧主轮 _generationTiming 不再覆盖后续新增的 outputTokens，
    // 必须显式失效并同步落盘（每波仅触发一次），防止关停或崩溃重启后旧计时复活导致速度虚高。
    if let Some(turn) = turn_idx.and_then(|idx| c.turns.get_mut(idx)) {
        crate::generation_metrics::update_turn(turn, |timing| timing.invalidate());
    }
    // 进入被动续跑活跃态时与 start_turn 对齐清除旧未读位（收敛回 idle 时由 settle_passive_active 重新置位），
    // 确保后端详情与侧边列表绝不在活跃执行期间同时暴露未读蓝点。
    c.unread = false;
    c.passive_wakeup.on_enter_passive_wave();
    c.passive_wakeup.turn_id = Some(tid_str.to_owned());
    c.passive_wakeup.started_at_ms = Some(now);
    c.passive_wakeup.stop_requested = false;
    c.passive_wakeup.stop_deadline_ms = None;
    c.passive_wakeup.recent_stopped_at_ms = None;
    // 若内存尚未捕获 last_known_tail 且未经历未同步的新受管轮次/回退，
    // 则以同源规范水位 `(local_transcript_mtime_ms, local_transcript_len)` 作为回退基线，兼顾 WSL 跨时钟场景。
    c.passive_wakeup.baseline_tail = c
        .passive_wakeup
        .effective_baseline(c.local_transcript_mtime_ms, c.local_transcript_len);
    json!({
        "method": "thread/status/changed",
        "params": {
            "threadId": thread_id,
            "status": { "type": "active" },
            "passiveActiveTurnId": tid_str,
            "passiveStartedAtMs": now,
        }
    })
}

fn seal_prior_completed_wave_before_passive_update(
    c: &mut Conversation,
    idx: usize,
    in_cooldown: bool,
) -> Option<Value> {
    if c.active_turn_id.is_some() || c.compacting() || c.passive_wakeup.is_active() || in_cooldown {
        return None;
    }
    let turn = c.turns.get_mut(idx)?;
    if turn["status"] != "completed" || !turn["error"].is_null() {
        return None;
    }
    let started = turn["turnStartedAtMs"].as_u64();
    let completed = turn["turnCompletedAtMs"].as_u64();
    projection::mark_settled_wave_terminal_reply(turn, started, completed)
}

impl Antigravity {
    #[cfg(test)]
    pub(super) fn spawn_runtime_pumps(
        self: &Arc<Self>,
        thread_id: String,
        runtime: Arc<ActiveRuntime>,
        channels: AcpChannels,
    ) {
        self.spawn_runtime_pumps_with_buffered(thread_id, runtime, channels, Vec::new());
    }

    pub(super) fn spawn_runtime_pumps_with_buffered(
        self: &Arc<Self>,
        thread_id: String,
        runtime: Arc<ActiveRuntime>,
        mut channels: AcpChannels,
        buffered_updates: Vec<Value>,
    ) {
        let weak_updates = Arc::downgrade(self);
        let tid_updates = thread_id.clone();
        let update_runtime = runtime.clone();
        // 用户要求（AGY-009）：同一条原生回复不得被拆成两条消息，审批/问答卡也不能早于所属工具卡出现。
        // 共享宿主下每个会话持有独立的 `runtime.order`，慢会话的通知泵绝不阻塞同进程其他会话；
        // 守卫随泵任务释放，泵退出时放行所有等待。通知泵自己从不等待回执或请求（见 order_barrier.rs）。
        let pump_guard = runtime.order.attach();
        tokio::spawn(async move {
            let _pump_guard = pump_guard;
            for frame in buffered_updates {
                if !dispatch_runtime_update_frame(
                    &weak_updates,
                    &tid_updates,
                    &update_runtime,
                    frame,
                )
                .await
                {
                    return;
                }
            }
            while let Some(frame) = channels.updates.recv().await {
                if !dispatch_runtime_update_frame(
                    &weak_updates,
                    &tid_updates,
                    &update_runtime,
                    frame,
                )
                .await
                {
                    break;
                }
            }
            if let Some(service) = weak_updates.upgrade() {
                let mut detached_dead_host: Option<(Arc<acp_pool::AcpHost>, String, u64)> = None;
                let mut removed_dead_native: Option<String> = None;
                let is_still_owner = {
                    let mut runtimes = service.runtimes.lock().await;
                    match runtimes.get(&tid_updates) {
                        Some(cur) if Arc::ptr_eq(cur, &update_runtime) => {
                            if !update_runtime.client.is_live() {
                                runtimes.remove(&tid_updates);
                                removed_dead_native =
                                    Some(update_runtime.native_session_id.clone());
                                if let Some(host) = &update_runtime.host {
                                    detached_dead_host = Some((
                                        host.clone(),
                                        update_runtime.native_session_id.clone(),
                                        update_runtime.attach_token,
                                    ));
                                }
                            }
                            true
                        }
                        None => true,
                        Some(_) => false,
                    }
                };
                let removed_dead = removed_dead_native.is_some();
                if let Some(dead_sid) = removed_dead_native {
                    let inst_id = service
                        .saved
                        .read_snapshot()
                        .conversations
                        .get(&tid_updates)
                        .map(|c| c.config.instance_id());
                    if let Some(inst_id) = inst_id {
                        service.invalidate_read_occupancy_cache(&inst_id, &dead_sid);
                    }
                }
                if let Some((host, sid, token)) = detached_dead_host {
                    service
                        .acp_pool
                        .detach_session_with_token(&host, &sid, Some(token), true);
                }
                if removed_dead {
                    service
                        .notify_permission_settled_on_runtime_detached(
                            &tid_updates,
                            update_runtime.dangerously_skip_permissions,
                        )
                        .await;
                }
                if is_still_owner {
                    service
                        .clear_live_background_tasks_and_notify(&tid_updates)
                        .await;
                    let abnormal = service.is_accepting();
                    service
                        .settle_passive_active(&tid_updates, None, true, None, abnormal)
                        .await;
                }
            }
        });

        let weak_reqs = Arc::downgrade(self);
        let tid_reqs = thread_id;
        tokio::spawn(async move {
            while let Some(OrderedRequest { request, order }) = channels.requests.recv().await {
                // 先等通知泵处理完排在本请求之前的通知（例如它所属的工具调用卡），再登记审批/问答。
                // 等待期间不持有服务引用或任何锁，也不影响通知泵继续处理后续通知；通知泵退出会放行等待，
                // 泵异常卡住时最多等到 5 秒超时，之后仍按原行为登记，不让审批永久挂起。
                if let Some(order) = order {
                    order.wait("request").await;
                }
                let Some(service) = weak_reqs.upgrade() else {
                    break;
                };
                let current = service.runtimes.lock().await.get(&tid_reqs).cloned();
                if !current.is_some_and(|rt| Arc::ptr_eq(&rt, &runtime)) {
                    break;
                }
                service
                    .handle_incoming_request(&tid_reqs, &runtime, request)
                    .await;
            }
            if let Some(service) = weak_reqs.upgrade() {
                // `update_tx` 与 `request_tx` 由同一 stdout 读取任务在退出时一并 drop；
                // 仅由 `updates` 泵排空全部缓冲 `session/update` 后执行 `settle_passive_active`，
                // 防止 `requests` 泵抢跑提前结算导致死连接复活被动活跃态与消息撕裂。
                service.expire_runtime_requests(&tid_reqs, &runtime).await;
            }
        });
    }

    /// 记录 ACP `available_commands_update` 结果到当前会话与 `(instance_id, cwd)` 命令缓存；
    /// 空命令列表同样覆盖旧缓存，原生 `/goal` 能力变化时通知前端刷新菜单。
    pub(super) async fn record_available_commands(
        &self,
        thread_id: &str,
        commands: Vec<Value>,
        supports_goal: bool,
    ) {
        self.record_available_commands_for_runtime(thread_id, None, commands, supports_goal)
            .await;
    }

    /// 供 `PendingRuntimeMount::install` 在入表前登记挂载期初始命令：
    /// 校验该宿主未进入退场/关闭态且自挂载启动以来未发生命令失效，再同步写入可信 `CommandCatalogMeta`。
    pub(super) async fn record_available_commands_for_mount(
        &self,
        thread_id: &str,
        runtime: &Arc<ActiveRuntime>,
        mount_command_epoch: u64,
        commands: Vec<Value>,
        supports_goal: bool,
    ) {
        let Some(inst_id) = self
            .saved
            .read_snapshot()
            .conversations
            .get(thread_id)
            .filter(|c| c.can_accept_runtime_write())
            .map(|c| c.config.instance_id())
        else {
            return;
        };
        let Some(effective_epoch) = self.resolve_effective_command_epoch_for_host(
            &inst_id,
            runtime.host.as_deref(),
            runtime,
            mount_command_epoch,
        ) else {
            return;
        };
        self.apply_available_commands_write(
            thread_id,
            effective_epoch,
            runtime.agent_version(),
            commands,
            supports_goal,
        )
        .await;
    }

    /// 供运行期通知泵与单测共用：核对来源运行时仍为当前绑定活跃运行时、未处于退场 `Draining`/`Closing` 态
    /// 且未被失效代次淘汰，再以宿主真实 `agent_version` 与当前代次原子写入 `command_catalogs` + `command_catalog_meta`。
    async fn record_available_commands_for_runtime(
        &self,
        thread_id: &str,
        source_runtime: Option<&Arc<ActiveRuntime>>,
        commands: Vec<Value>,
        supports_goal: bool,
    ) {
        let bound_rt = self.runtimes.lock().await.get(thread_id).cloned();
        let effective_rt = match source_runtime {
            Some(src_rt) => {
                if !bound_rt
                    .as_ref()
                    .is_some_and(|cur| Arc::ptr_eq(cur, src_rt))
                {
                    return;
                }
                if src_rt.is_host_draining_or_closing() {
                    return;
                }
                Some(src_rt.clone())
            }
            None => {
                if bound_rt
                    .as_ref()
                    .is_some_and(|rt| rt.is_host_draining_or_closing())
                {
                    return;
                }
                bound_rt
            }
        };
        let Some(inst_id) = self
            .saved
            .read_snapshot()
            .conversations
            .get(thread_id)
            .filter(|c| c.can_accept_runtime_write())
            .map(|c| c.config.instance_id())
        else {
            return;
        };
        let min_valid_epoch = self.current_command_epoch(&inst_id);
        let write_epoch = if let Some(rt) = &effective_rt {
            let rt_epoch = self.runtime_command_epoch_for(thread_id, rt, &inst_id);
            let Some(effective_epoch) = self.resolve_effective_command_epoch_for_host(
                &inst_id,
                rt.host.as_deref(),
                rt,
                rt_epoch,
            ) else {
                return;
            };
            effective_epoch
        } else {
            min_valid_epoch
        };
        let runtime_version = effective_rt.as_ref().and_then(|rt| rt.agent_version());
        self.apply_available_commands_write(
            thread_id,
            write_epoch,
            runtime_version,
            commands,
            supports_goal,
        )
        .await;
    }

    async fn apply_available_commands_write(
        &self,
        thread_id: &str,
        command_epoch: u64,
        runtime_version: Option<String>,
        commands: Vec<Value>,
        supports_goal: bool,
    ) {
        let updated = {
            let mut saved = self.saved.lock().await;
            if let Some(c) = saved
                .conversations
                .get_mut(thread_id)
                .filter(|c| c.can_accept_runtime_write())
            {
                let inst_id = c.config.instance_id();
                if self.current_command_epoch(&inst_id) != command_epoch {
                    return;
                }
                let is_ephemeral_side = c.side_ephemeral() == Some(true);
                let effective_goal = if is_ephemeral_side {
                    false
                } else {
                    supports_goal
                };
                let changed = !is_ephemeral_side && c.supports_native_goal != Some(effective_goal);
                // 底层始终记录真实探测到的原生 /goal 能力（临时侧边对外视图由 decorate_side_view 统一压为 false 且不发开启广播），
                // 确保临时侧边后续转为持久侧边并重启服务（内存 command_catalogs 清空）后，冷态首屏仍保留真实目标能力。
                c.supports_native_goal = Some(supports_goal);
                Some((c.config.clone(), c.cwd.clone(), changed, effective_goal))
            } else {
                None
            }
        };
        if let Some((config, cwd, changed, effective_goal)) = updated {
            let _ = self
                .record_workspace_command_catalog(
                    &config,
                    &cwd,
                    command_epoch,
                    runtime_version,
                    commands,
                    supports_goal,
                )
                .await;
            if changed {
                self.publish(json!({
                    "method": "thread/settings/updated",
                    "params": {
                        "threadId": thread_id,
                        "nativeCapabilities": {
                            "goal": effective_goal,
                            "compact": true,
                        }
                    }
                }));
            }
        }
    }

    /// 处理 ACP `current_mode_update` 权限模式变更（严格遵守全局锁序 `saved -> runtimes`）。
    async fn handle_current_mode_update_for_runtime(
        &self,
        thread_id: &str,
        source_runtime: Option<&Arc<ActiveRuntime>>,
        update: &Value,
    ) {
        let mode = update["currentModeId"]
            .as_str()
            .or_else(|| update["modeId"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(mode) = mode else {
            return;
        };
        // 严格遵守全局锁序 `saved -> runtimes`；不依赖已有轮次，确保 0 轮新会话同样正确处理权限更新与保护。
        let mut saved = self.saved.lock().await;
        let rt_opt = match source_runtime {
            Some(rt) => Some(rt.clone()),
            None => self.runtimes.lock().await.get(thread_id).cloned(),
        };
        let prev_rt_mode = rt_opt.as_ref().map(|rt| rt.effective_permission_mode());
        if let Some(rt) = &rt_opt {
            rt.set_active_acp_mode(mode);
        }
        let next_rt_mode = rt_opt.as_ref().map(|rt| rt.effective_permission_mode());
        let Some(c) = saved
            .conversations
            .get_mut(thread_id)
            .filter(|c| c.can_accept_runtime_write())
        else {
            return;
        };
        let runtime_skip = rt_opt
            .as_ref()
            .is_some_and(|rt| rt.dangerously_skip_permissions);
        // 用户要求（P0-4）：`agy acp --dangerously-skip-permissions` 在 ACP modes 中没有 bypassPermissions ID，
        // 上报 `current_mode_update` 时会报常规模式（如 default/auto）；凡侧边会话、已选无限制会话或无限制运行时，
        // 严禁覆写 `c.permission_mode`。仅普通模式真实变化时同步更新、递增 `permission_revision` 并广播设置变更。
        if !c.is_side()
            && !runtime_skip
            && c.permission_mode.as_deref() != Some("bypassPermissions")
            && matches!(mode, "default" | "accept-edits" | "auto")
            && c.permission_mode.as_deref() != Some(mode)
        {
            c.permission_mode = Some(mode.to_owned());
            c.permission_revision += 1;
            let rev = c.permission_revision;
            let instance_id = c.config.instance_id();
            let (native_settings, _, _) =
                build_antigravity_native_permission_settings(Some(mode), rt_opt.as_deref());
            if self.is_accepting()
                && let Ok(_gate) = self.lifecycle_gate.try_read()
            {
                let _ = self.persist_locked(&mut saved, None).await;
            }
            saved.publish_now();
            self.publish(json!({
                "method": "thread/settings/updated",
                "params": {
                    "threadId": thread_id,
                    "instanceId": instance_id,
                    "permissionMode": mode,
                    "permissionRevision": rev,
                    "appliesTo": "immediate",
                    "permissionPending": false,
                    "nativeSettings": native_settings,
                }
            }));
        } else if !c.is_side()
            && !runtime_skip
            && c.permission_mode.as_deref() == Some("bypassPermissions")
            && prev_rt_mode != next_rt_mode
        {
            // 待切入无限制（pending）期间若底层旧普通宿主在当轮内主动变更了常规模式，
            // 保持会话目标权限与 revision 不变，同步刷新待生效原因与挂起审批的顶部同行提示。
            let rev = c.permission_revision;
            let instance_id = c.config.instance_id();
            let (native_settings, is_pending, pending_reason) =
                build_antigravity_native_permission_settings(
                    Some("bypassPermissions"),
                    rt_opt.as_deref(),
                );
            drop(saved);
            let mut pending_requests_updated = false;
            if let Some(rt) = &rt_opt {
                let eff = rt.effective_permission_mode();
                let mut requests = self.requests.lock().await;
                if let Some(map) = requests.get_mut(thread_id) {
                    for pending in map.values_mut() {
                        if let PendingRequestKind::Permission(mapped) = &mut pending.kind
                            && !mapped.is_user_input
                            && mapped.refresh_approval_header_hint(
                                projection::AgyPermissionRequestContext {
                                    requested_mode: Some("bypassPermissions"),
                                    runtime_skip_permissions: false,
                                    runtime_effective_mode: Some(eff.as_str()),
                                },
                            )
                        {
                            pending_requests_updated = true;
                        }
                    }
                }
            }
            if pending_requests_updated {
                self.requests_changed(thread_id).await;
            }
            self.publish(json!({
                "method": "thread/settings/updated",
                "params": {
                    "threadId": thread_id,
                    "instanceId": instance_id,
                    "permissionMode": "bypassPermissions",
                    "permissionRevision": rev,
                    "appliesTo": if is_pending { "nextTurn" } else { "immediate" },
                    "permissionPending": is_pending,
                    "pendingReason": pending_reason,
                    "nativeSettings": native_settings,
                }
            }));
        }
    }

    #[cfg(test)]
    pub(super) async fn handle_session_update(&self, thread_id: &str, update: &Value) {
        self.handle_session_update_for_runtime(thread_id, None, update)
            .await;
    }

    pub(super) async fn handle_session_update_for_runtime(
        &self,
        thread_id: &str,
        source_runtime: Option<&Arc<ActiveRuntime>>,
        update: &Value,
    ) {
        if self.deletions.confirmed_thread(thread_id) {
            return;
        }
        // 在投影新流式内容或用量边界前，若本轮存在待生效引导则同步执行一次有界扫盘晋升，
        // 确保慢步骤刚落盘的 USER_INPUT 严格早于新步骤首帧完成原地转正与旧气泡收口，避免跨步骤粘连或倒序。
        if let Some(kind) = update["sessionUpdate"].as_str() {
            self.sync_steering_promotion_before_update(thread_id, kind)
                .await;
        }
        // ACP 没有独立接收回执；空闲发送只有当前原生执行的输出/工具证据或最终成功才能进入正文。
        if matches!(
            update["sessionUpdate"].as_str(),
            Some(
                "agent_message_chunk"
                    | "agent_message"
                    | "agent_thought_chunk"
                    | "agent_thought"
                    | "tool_call"
            )
        ) {
            self.confirm_active_turn_message(thread_id, "first_event")
                .await;
        }
        let now = now_ms();
        let mut events = Vec::new();
        let mut related_threads_changed = false;
        let mut usage_context: Option<(String, String, Value)> = None;
        let mut needs_live_subagent_bind = false;
        let mut passive_settle: Option<(u64, PassiveSettleMode)> = None;
        let mut passive_settle_mode: Option<PassiveSettleMode> = None;
        let mut late_tail_diag: Option<Value> = None;
        let mut wake_steering_turn_id: Option<String> = None;
        let mut persist_rolled_back = false;
        if update["sessionUpdate"] == "available_commands_update"
            && let Some(list) = update["availableCommands"].as_array()
        {
            let supports_goal = projection::has_native_goal_command(list);
            let normalized = projection::normalize_available_commands(list);
            self.record_available_commands_for_runtime(
                thread_id,
                source_runtime,
                normalized,
                supports_goal,
            )
            .await;
            return;
        }
        if update["sessionUpdate"] == "current_mode_update" {
            self.handle_current_mode_update_for_runtime(thread_id, source_runtime, update)
                .await;
            return;
        }
        {
            let mut saved = self.saved.lock().await;
            let Some(c) = saved
                .conversations
                .get_mut(thread_id)
                .filter(|c| c.can_accept_runtime_write())
            else {
                return;
            };
            let prev_passive_wakeup = c.passive_wakeup.clone();
            let turn_idx = c
                .effective_active_turn_id()
                .and_then(|aid| c.turns.iter().position(|t| t["id"] == aid))
                .or_else(|| c.turns.len().checked_sub(1));
            let Some(idx) = turn_idx else {
                return;
            };
            let turn_id = c.turns[idx]["id"].clone();
            let in_cooldown = c.active_turn_id.is_none()
                && !c.compacting()
                && !c.passive_wakeup.is_active()
                && c.passive_wakeup.in_post_stop_cooldown(now);
            // 用户要求（AGY-009）保留取证线索：连接层已保证“回执之前入队的通知先于轮次收尾处理”，
            // 因此轮次自然完成后才出现的文字帧，只可能是 CLI 在回执之后才发出（或屏障等待超时，另有诊断）。
            // 仅在它会接在已完成助手消息之后新建一条消息时记录一次，只含标识、时间差和字数，不含正文。
            if c.active_turn_id.is_none()
                && !c.compacting()
                && !c.passive_wakeup.is_active()
                && matches!(
                    update["sessionUpdate"].as_str(),
                    Some("agent_message_chunk" | "agent_message")
                )
                && c.turns[idx]["status"] == "completed"
                && c.turns[idx]["items"]
                    .as_array()
                    .and_then(|items| items.last())
                    .is_some_and(|item| {
                        item["type"] == "agentMessage" && item["status"] == "completed"
                    })
                && let Some(since_ms) = c.turns[idx]["turnCompletedAtMs"]
                    .as_u64()
                    .map(|done| now.saturating_sub(done))
                    .filter(|since| *since <= LATE_TAIL_DIAGNOSTIC_WINDOW_MS)
            {
                late_tail_diag = Some(json!({
                    "threadId": thread_id,
                    "turnId": turn_id,
                    "sinceTurnCompletedMs": since_ms,
                    "textChars": projection::extract_content_text(&update["content"]).chars().count(),
                }));
            }
            let prev_tool_status = tool_status_before_update(&c.turns[idx], update);
            let sealed_prior_wave =
                seal_prior_completed_wave_before_passive_update(c, idx, in_cooldown);
            let mut effect = if in_cooldown {
                projection::apply_session_update_in_cooldown(&mut c.turns[idx], update, now)
            } else {
                projection::apply_session_update(&mut c.turns[idx], update, now)
            };
            if let Some(sealed_item) = sealed_prior_wave {
                effect.closed_items.insert(0, sealed_item);
            }
            c.updated_at = now;
            let mut passive_generation_invalidated = false;
            if c.active_turn_id.is_none() && !c.compacting() {
                let has_error_chunk = effect
                    .changed_items
                    .iter()
                    .any(|item| item["type"] == "error");
                let is_active_passive_update = match update["sessionUpdate"].as_str() {
                    Some(
                        "agent_message_chunk"
                        | "agent_message"
                        | "agent_thought_chunk"
                        | "agent_thought",
                    ) => effect
                        .changed_items
                        .iter()
                        .any(|item| item["type"] != "error"),
                    Some("tool_call" | "tool_call_update") => {
                        effect.changed_items.iter().any(|item| {
                            item["type"] != "collabAgentToolCall"
                                && !task_notices::background_handoff(item, &c.native_id)
                                && matches!(
                                    item["status"].as_str(),
                                    Some("inProgress" | "running" | "pending")
                                )
                        })
                    }
                    _ => false,
                };
                if !c.passive_wakeup.is_active() {
                    // 用户要求最小化兼容 Antigravity 原生异步唤醒（后台任务/子代理回信在主 session/prompt 返回后继续推送）：
                    // 仅在空闲态收到真实执行流（非空思考/正文或进行中非子代理工具）且未处于手动停止后的残余尾帧冷却期时，
                    // 才进入被动活跃态并广播 active；冷却期内的残余尾帧就地合并定稿，绝不复活被动活跃态或遗留 inProgress 项。
                    if is_active_passive_update {
                        if in_cooldown {
                            // 停止冷却期内若原生仍输出新内容，同样使旧主轮 _generationTiming 失效，防止与迟到 transcript 用量错配虚高速度。
                            crate::generation_metrics::update_turn(&mut c.turns[idx], |timing| {
                                timing.invalidate()
                            });
                            for finalized in finalize_lingering_passive_items(
                                &mut c.turns[idx],
                                now,
                                &c.native_id,
                            ) {
                                if let Some(slot) = effect
                                    .changed_items
                                    .iter_mut()
                                    .find(|it| it["id"] == finalized["id"])
                                {
                                    *slot = finalized;
                                } else {
                                    effect.changed_items.push(finalized);
                                }
                            }
                        } else if let Some(tid_str) = turn_id.as_str().filter(|s| !s.is_empty()) {
                            let ev =
                                enter_passive_active_wave(c, thread_id, tid_str, now, Some(idx));
                            passive_generation_invalidated = true;
                            passive_settle_mode = Some(PassiveSettleMode::ActivityWatchdog);
                            events.push(ev);
                        }
                    }
                } else if c.passive_wakeup.stop_requested {
                    // 被动唤醒期间点击停止后，原生取消回推的残余帧不得作废 AfterStop 退化回 60 秒看门狗；
                    // 仅在绝对截止上限内做短静默防抖，到达截止上限后不再递增代次，确保立即收敛并收尾残留工具。
                    if effect.token_usage.is_some()
                        || is_active_passive_update
                        || has_error_chunk
                        || matches!(
                            update["sessionUpdate"].as_str(),
                            Some("tool_call" | "tool_call_update" | "plan" | "plan_update")
                        )
                    {
                        let remaining_ms = c
                            .passive_wakeup
                            .stop_deadline_ms
                            .map(|deadline| deadline.saturating_sub(now))
                            .unwrap_or(0);
                        if remaining_ms > 0 {
                            let delay =
                                Duration::from_millis(remaining_ms).min(PASSIVE_STOP_SETTLE_DELAY);
                            passive_settle_mode = Some(PassiveSettleMode::AfterStop(delay));
                        }
                    }
                } else if effect.token_usage.is_some() {
                    passive_settle_mode = Some(PassiveSettleMode::UsageBoundary);
                } else if is_active_passive_update
                    || has_error_chunk
                    || matches!(
                        update["sessionUpdate"].as_str(),
                        Some("tool_call" | "tool_call_update" | "plan" | "plan_update")
                    )
                {
                    passive_settle_mode = Some(PassiveSettleMode::ActivityWatchdog);
                }
            }
            // ACP 空闲后送来的用量边界仅触发现有的历史刷新，不能用它伪造续跑。只核对本会话仍待收尾的后台命令。
            if effect.token_usage.is_some() && !c.active() && c.has_pending_native_wait() {
                if !c.passive_wakeup.dirty_since_sync && c.local_transcript_mtime_ms > 0 {
                    c.passive_wakeup.last_canonical_watermark =
                        Some((c.local_transcript_mtime_ms, c.local_transcript_len));
                }
                c.local_transcript_mtime_ms = 0;
                c.local_transcript_len = 0;
                events.push(json!({"method":"remote/resync","params":{"threadId":thread_id}}));
            }
            if let Some(title) = effect.title_updated
                && !c.is_side()
                && (c.title.is_empty() || c.title == "Antigravity 会话" || c.title == "新会话")
            {
                c.title = title.clone();
                events.push(json!({
                    "method": "thread/name/updated",
                    "params": { "threadId": thread_id, "name": title, "title": title }
                }));
            }
            // `current_mode_update` 已在上方独立分支按 P0-4 规则处理（含无限制保护与 `permission_revision` 递增）。
            let _ = effect.mode_updated;
            if update["sessionUpdate"] == "usage_update" && !c.compacting() {
                let active = c.active_turn_id.as_deref() == turn_id.as_str() && turn_id.is_string();
                record_usage_update(&mut c.turns[idx], update, &c.model, active, now);
            }
            if let Some(usage) = effect.token_usage {
                // `usage_update` 标志着前序模型步骤刚结算、原生即将写出最新转录；
                // 立即唤醒该轮待生效引导的后台晋升观察器，抢在下一步首包到达前原地转正引导消息。
                if c.active_turn_id.as_deref() == turn_id.as_str()
                    && let Some(tid) = turn_id.as_str().filter(|s| !s.is_empty())
                {
                    wake_steering_turn_id = Some(tid.to_owned());
                }
                if c.compacting() {
                    // 手动 `/compact` 期间 `agy acp` 发出的 `usage_update` 属于摘要生成调用或压缩前占用：
                    // 仅合并非独立压缩模型的窗口容量，不写入 `_acpUsageObservations`，且仅在窗口容量展示变化时广播，
                    // 失败时仍完整保留压缩前原占用。
                    let before_usage = c.token_usage.clone();
                    projection::merge_compaction_window(
                        &mut c.token_usage,
                        update,
                        &c.model,
                        c.compaction_model_restore.is_some(),
                    );
                    if projection::context_usage_display_changed(&before_usage, &c.token_usage) {
                        usage_context = Some((
                            c.model.clone(),
                            c.config.instance_id(),
                            c.token_usage.clone(),
                        ));
                    }
                } else {
                    c.token_usage = projection::merge_token_usage(&c.token_usage, &usage, &c.model);
                    if update["used"].is_u64() {
                        c.context_updated_at_ms = now;
                    }
                    if let Some(used) = update["used"].as_u64() {
                        let turn = &mut c.turns[idx];
                        let mut turn_mut = TurnMut::new(turn);
                        if let Some(observations) = turn_mut.ensure_acp_usage_observations_mut()
                            && observations
                                .last()
                                .is_none_or(|previous| previous["tokens"] != used)
                        {
                            // 每轮只保留最近 64 次原生上下文通知，用于匹配末次模型调用的实测完成时间。
                            if observations.len() == 64 {
                                observations.remove(0);
                            }
                            observations.push(json!({"tokens":used,"atMs":now}));
                        }
                    }
                    usage_context = Some((
                        c.model.clone(),
                        c.config.instance_id(),
                        c.token_usage.clone(),
                    ));
                }
            }
            let should_persist_idle_turn = c.active_turn_id.is_none()
                && !c.passive_wakeup.is_active()
                && !c.compacting()
                && (!effect.closed_items.is_empty() || !effect.changed_items.is_empty());
            // AGY-016：常规托管轮次执行期有界节流检查点落盘（每 4 秒至多 1 次，仅在实质步骤进展时触发），
            // 避免长轮次运行数十分钟仅在内存中积累、服务崩溃重启后退化为 1 条 userMessage 空壳。
            let should_persist_stream_checkpoint = !should_persist_idle_turn
                && should_checkpoint_active_stream(
                    c,
                    update,
                    prev_tool_status,
                    &effect.closed_items,
                    &effect.changed_items,
                    now,
                );
            for item in effect.closed_items.into_iter().chain(effect.changed_items) {
                let item_ref = ItemRef::new(&item);
                if item_ref.is_type("collabAgentToolCall")
                    && item_ref.source() == Some("antigravity")
                    && item_ref.agy_subagent_native_id().is_none()
                    && item_ref.display_status() == Some("active")
                    && (item_ref.agy_spawn_accepted() || item_ref.completed_at_ms().is_some())
                {
                    needs_live_subagent_bind = true;
                }
                let clean = decorate_emitted_item(thread_id, &c.native_id, item);
                events.push(json!({
                    "method": "item/updated",
                    "params": { "threadId": thread_id, "turnId": turn_id, "item": clean }
                }));
            }
            if effect.related_threads_changed {
                related_threads_changed = true;
            }
            if let Some(plan) = effect.plan_changed {
                events.push(json!({
                    "method": "turn/plan/updated",
                    "params": { "threadId": thread_id, "turnId": turn_id, "plan": plan }
                }));
            }
            // 空闲态收到的孤立错误帧、迟到工具完成更新、停止冷却期残余条目、被动唤醒首波失效标记，
            // 或 AGY-016 执行期满 4s 节流窗的实质步骤检查点，经 TurnDirtyLog 单轮增量落盘 SQLite WAL，
            // 确保跨服务关停/重启不丢失已产出步骤与生成计时失效标记；
            // 存储已处于熔断态（storage_failed）时跳过检查点落盘以保持在途实时 SSE 流正常广播，
            // 若本次写盘/物化真正失败回滚（persist_rolled_back），跳过本帧快照、事件广播及锁外副作用。
            if (should_persist_idle_turn
                || passive_generation_invalidated
                || should_persist_stream_checkpoint)
                && self.is_accepting()
                && !self.is_storage_failed()
                && let Ok(_gate) = self.lifecycle_gate.try_read()
                && self
                    .persist_locked(&mut saved, Some(thread_id))
                    .await
                    .is_err()
            {
                persist_rolled_back = true;
            }
            if persist_rolled_back {
                // 回滚时绝不提前 bump passive_settle_gen（保住原有在途看门狗）；同步将本帧对 passive_wakeup
                // 的未提交修改恢复为原值并发布，避免已发布快照滞留无看门狗的假 active。
                if let Some(c) = saved.conversations.get_mut(thread_id) {
                    c.passive_wakeup = prev_passive_wakeup;
                    saved.publish_now();
                }
            } else {
                if let Some(mode) = passive_settle_mode {
                    let settle_gen = self.bump_passive_settle_gen(thread_id);
                    passive_settle = Some((settle_gen, mode));
                }
                // 在释放 saved 写锁前同步发布快照与状态/条目 SSE 事件，保证与 settle_passive_active / dispatch_turn_releasing 严格按提交序串行。
                saved.publish_now();
                for event in events {
                    self.publish(event);
                }
            }
        }
        if persist_rolled_back {
            return;
        }
        if let Some(wake_turn_id) = wake_steering_turn_id {
            self.wake_turn_steering_promoter(&wake_turn_id);
        }
        if related_threads_changed {
            // 先在释放 saved 锁后清空子代理发现缓存再发通知，避免前端立即重查 /api/read/relatedThreads 时命中旧空缓存。
            self.subagent_discovery_cache.lock().await.remove(thread_id);
            self.publish(json!({
                "method": "remote/relatedThreadsChanged",
                "params": { "threadId": thread_id }
            }));
        }
        if let Some(detail) = late_tail_diag {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "harness.antigravity_late_text_after_turn",
                detail,
            );
        }
        if let Some((model, inst_id, merged)) = usage_context {
            let configured_window = self.configured_context_window(&inst_id);
            let effective =
                projection::apply_configured_context_window(&merged, &model, configured_window);
            self.publish(json!({
                "method": "thread/tokenUsage/updated",
                "params": { "threadId": thread_id, "tokenUsage": effective }
            }));
        }
        if let Some((settle_gen, mode)) = passive_settle {
            self.spawn_passive_settle(thread_id, settle_gen, mode);
        }
        if needs_live_subagent_bind {
            self.spawn_live_subagent_bind(thread_id);
        }
        match update["sessionUpdate"].as_str() {
            Some("usage_update") => {
                self.sync_live_background_tasks_on_usage_boundary(thread_id)
                    .await;
            }
            Some("tool_call" | "tool_call_update") => {
                let _ = self.sync_live_background_tasks(thread_id, true).await;
            }
            _ => {}
        }
    }

    pub(super) fn bump_passive_settle_gen(&self, thread_id: &str) -> u64 {
        let mut gens = self
            .passive_settle_gen
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let next = gens
            .get(thread_id)
            .copied()
            .unwrap_or(0)
            .wrapping_add(1)
            .max(1);
        gens.insert(thread_id.to_owned(), next);
        next
    }

    pub(super) fn current_passive_settle_gen(&self, thread_id: &str) -> u64 {
        self.passive_settle_gen
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(thread_id)
            .copied()
            .unwrap_or(0)
    }

    pub(super) fn passive_settle_gen_matches(&self, thread_id: &str, expected: u64) -> bool {
        self.passive_settle_gen
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(thread_id)
            .copied()
            == Some(expected)
    }

    pub(super) async fn probe_passive_transcript_tail(
        &self,
        thread_id: &str,
    ) -> local_store::TranscriptTailSnapshot {
        let Ok(c) = self.conversation(thread_id).await else {
            return local_store::TranscriptTailSnapshot::unknown();
        };
        if !local_store::valid_native_id(&c.native_id) {
            return local_store::TranscriptTailSnapshot::unknown();
        }
        let Some(root) = self.resolve_gemini_root(&c.config).await else {
            return local_store::TranscriptTailSnapshot::unknown();
        };
        let native_id = c.native_id.clone();
        let rewound_len = c.rewound_transcript_len;
        let snap = tokio::task::spawn_blocking(move || {
            // 多轮 `/rewind` 原位回退按 `find_metrics_transcript_file`（优先 `transcript_full.jsonl` 且无 32 MiB 截断）
            // 同源核对是否严格越过旧水位，既避免拿紧凑版长度误拦，也避免文件越过 32 MiB 后永久返回 Unknown。
            if let Some(rewound) = rewound_len {
                let Some((_path, _mtime, canonical_len)) =
                    local_store::find_metrics_transcript_file(&root, &native_id)
                else {
                    return local_store::TranscriptTailSnapshot::unknown();
                };
                if canonical_len <= rewound {
                    return local_store::TranscriptTailSnapshot::unknown();
                }
            }
            local_store::read_local_transcript_tail_snapshot(&root, &native_id)
        })
        .await
        .unwrap_or_else(|_| local_store::TranscriptTailSnapshot::unknown());
        snap
    }

    pub(super) async fn probe_advanced_idle_tail(
        &self,
        thread_id: &str,
    ) -> Option<local_store::TranscriptTailCursor> {
        let (baseline, local_started_at_ms) = {
            let snap = self.saved.read_snapshot();
            let c = snap.conversations.get(thread_id)?;
            if !c.passive_wakeup.is_active() {
                return None;
            }
            // 一旦处于脏态且缺少 `baseline_tail`，本机实例同样必须 Fail-Closed 禁传 `local_started_at_ms`，
            // 防止上一轮/上一波延迟落盘的旧 DONE 命中 50ms 容忍窗将当前被动唤醒提前结算为空闲。
            let local_started = (c.config.is_local() && !c.passive_wakeup.dirty_since_sync)
                .then_some(c.passive_wakeup.started_at_ms)
                .flatten();
            (c.passive_wakeup.baseline_tail, local_started)
        };
        let tail = self.probe_passive_transcript_tail(thread_id).await;
        tail.is_advanced_past(baseline, local_started_at_ms)
            .then_some(tail.cursor())
    }

    /// 受管轮次或手动压缩结束后异步记录当前本地原生转录的 `IdleYielded` 尾游标：
    /// - 仅采纳严格推进于本轮启动前 `pre_dirty_baseline` 的 `IdleYielded`（新会话首轮或已越过 `/rewind` 水位除外），
    ///   遇异步刷盘滞后时短等重试一次，仍未推进则保持 Fail-Closed（`dirty_since_sync = true`），绝不回填旧轮 DONE；
    /// - 写回前严格核对 `native_id` / `edit_history_head` / `rewound_transcript_len` / `pre_dirty_baseline`，防并发污染。
    pub(super) fn spawn_capture_idle_transcript_tail(&self, thread_id: &str) {
        let Some(service) = self.weak.upgrade() else {
            return;
        };
        // 派发前同步抓取 `passive_settle_gen`，防止后台重试期间并发发生被动唤醒激活/收敛导致旧尾游标反向清脏。
        let expected_settle_gen = self.current_passive_settle_gen(thread_id);
        let tid = thread_id.to_owned();
        tokio::spawn(async move {
            let expected = {
                let snap = service.saved.read_snapshot();
                snap.conversations
                    .get(&tid)
                    .filter(|c| c.can_accept_runtime_write() && !c.active() && !c.compacting())
                    .map(|c| {
                        (
                            c.native_id.clone(),
                            c.edit_history_head.clone(),
                            c.rewound_transcript_len,
                            c.local_transcript_mtime_ms,
                            c.local_transcript_len,
                            c.passive_wakeup.pre_dirty_baseline,
                            c.passive_wakeup.allow_unbaselined_idle_capture,
                        )
                    })
            };
            let Some((
                expected_native_id,
                expected_edit_head,
                expected_rewound_len,
                expected_local_mtime,
                expected_local_len,
                pre_dirty_baseline,
                allow_initial_capture,
            )) = expected
            else {
                return;
            };
            // WSL2 跨 9P（\\wsl.localhost）在高负载并发执行时 JSONL 异步刷盘与元数据可见常滞后数百毫秒至 2 秒；
            // 采用有界递增退避捕获本轮落盘的新 IdleYielded，避免过早放弃导致后续被动唤醒丢失基线退化为 60 秒看门狗。
            #[cfg(not(test))]
            const RETRY_DELAYS: &[Duration] = &[
                Duration::from_millis(180),
                Duration::from_millis(360),
                Duration::from_millis(720),
                Duration::from_millis(1400),
            ];
            #[cfg(test)]
            const RETRY_DELAYS: &[Duration] = &[Duration::from_millis(20)];
            let mut captured = None;
            for attempt in 0..=RETRY_DELAYS.len() {
                if let Some(delay) = attempt.checked_sub(1).and_then(|idx| RETRY_DELAYS.get(idx)) {
                    tokio::time::sleep(*delay).await;
                }
                if service.current_passive_settle_gen(&tid) != expected_settle_gen {
                    return;
                }
                let snap = service.probe_passive_transcript_tail(&tid).await;
                if snap.state == local_store::TranscriptTailState::IdleYielded && snap.file_len > 0
                {
                    let progressed = match pre_dirty_baseline {
                        Some(prev) => snap.is_advanced_past(Some(prev), None),
                        None => allow_initial_capture,
                    };
                    if progressed {
                        captured = Some(snap);
                        break;
                    }
                    // 磁盘尚未将刚结束轮次的新 DONE 刷盘（仍停留在旧轮 DONE），在退避预算内继续重试；仍未推进则保持 dirty_since_sync。
                    continue;
                }
                if !matches!(
                    snap.state,
                    local_store::TranscriptTailState::ActiveOrPending
                        | local_store::TranscriptTailState::Unknown
                ) {
                    break;
                }
            }
            let Some(snap) = captured else {
                return;
            };
            let mut saved = service.saved.lock().await;
            if let Some(c) = saved.conversations.get_mut(&tid).filter(|c| {
                c.can_accept_runtime_write()
                    && !c.active()
                    && !c.compacting()
                    && c.native_id == expected_native_id
                    && c.edit_history_head == expected_edit_head
                    && c.rewound_transcript_len == expected_rewound_len
                    && c.local_transcript_mtime_ms == expected_local_mtime
                    && c.local_transcript_len == expected_local_len
                    && c.passive_wakeup.pre_dirty_baseline == pre_dirty_baseline
                    && service.current_passive_settle_gen(&tid) == expected_settle_gen
                    && c.passive_wakeup.can_capture_idle_tail(&snap)
            }) {
                c.passive_wakeup.settle_tail_cursor(snap.cursor());
            }
        });
    }

    /// 调度 Antigravity 被动唤醒态的收敛检查：
    /// - `UsageBoundary`：每次模型步骤结束的 `usage_update` 触发短防抖，在确认无待审批/提问、无进行中非子代理工具且
    ///   本地原生转录尾行严格推进至 `PLANNER_RESPONSE(DONE, tool_calls=[])` 后立即退出；若处于重试/未推进则交看门狗兜底。
    /// - `AfterStop`：用户对被动活跃会话下发 `session/cancel` 后经短静默（受绝对截止上限约束）即退出并收尾残留进行中条目。
    /// - `ActivityWatchdog`：无本地转录或异常中断时的防卡死兜底；若存在待审批/提问或活跃非子代理工具且转录未推进至交回控制权则顺延。
    pub(super) fn passive_watchdog_timeout(&self) -> Duration {
        #[cfg(test)]
        if let Some(timeout) = *self
            .test_passive_watchdog_override
            .lock()
            .unwrap_or_else(|e| e.into_inner())
        {
            return timeout;
        }
        PASSIVE_WATCHDOG_IDLE_TIMEOUT
    }

    async fn try_settle_passive_on_advanced_tail(&self, tid: &str, settle_gen: u64) -> bool {
        if self
            .requests
            .lock()
            .await
            .get(tid)
            .is_some_and(|m| !m.is_empty())
        {
            return false;
        }
        let has_running_tool = self
            .saved
            .read_snapshot()
            .conversations
            .get(tid)
            .is_some_and(Conversation::has_active_passive_tool);
        if has_running_tool {
            return false;
        }
        let Some(cursor) = self.probe_advanced_idle_tail(tid).await else {
            return false;
        };
        self.settle_passive_active(tid, Some(settle_gen), false, Some(cursor), false)
            .await;
        true
    }

    pub(super) fn spawn_passive_settle(
        &self,
        thread_id: &str,
        settle_gen: u64,
        mode: PassiveSettleMode,
    ) {
        let Some(service) = self.weak.upgrade() else {
            return;
        };
        let watchdog_timeout = self.passive_watchdog_timeout();
        let tid = thread_id.to_owned();
        tokio::spawn(async move {
            match mode {
                PassiveSettleMode::UsageBoundary => {
                    for delay in [PASSIVE_USAGE_SETTLE_DELAY, PASSIVE_USAGE_RECHECK_DELAY] {
                        tokio::time::sleep(delay).await;
                        if !service.passive_settle_gen_matches(&tid, settle_gen) {
                            return;
                        }
                        if service
                            .try_settle_passive_on_advanced_tail(&tid, settle_gen)
                            .await
                        {
                            return;
                        }
                    }
                    let initial_wait = watchdog_timeout
                        .saturating_sub(PASSIVE_USAGE_SETTLE_DELAY + PASSIVE_USAGE_RECHECK_DELAY);
                    service
                        .run_passive_watchdog_loop(&tid, settle_gen, initial_wait, watchdog_timeout)
                        .await;
                }
                PassiveSettleMode::AfterStop(delay) => {
                    tokio::time::sleep(delay).await;
                    if !service.passive_settle_gen_matches(&tid, settle_gen) {
                        return;
                    }
                    service
                        .settle_passive_active(&tid, Some(settle_gen), true, None, false)
                        .await;
                }
                PassiveSettleMode::ActivityWatchdog => {
                    // 当迟到尾帧在 usage_update 之后到达（或共享宿主高负载下屏障超时后尾帧补达）且后续无新 usage_update 时，
                    // 若静默满一轮防抖窗且原生转录尾行已严格推进至新的 PLANNER_RESPONSE(DONE, tool_calls=[])，
                    // 立即按 Fail-Closed 推进证据提前收敛，避免已完成的回复白等 60 秒看门狗；未满足推进证据则补足剩余看门狗时长。
                    let early_probe_delay =
                        PASSIVE_USAGE_SETTLE_DELAY + PASSIVE_USAGE_RECHECK_DELAY;
                    let remaining_wait = if watchdog_timeout > early_probe_delay {
                        tokio::time::sleep(early_probe_delay).await;
                        if !service.passive_settle_gen_matches(&tid, settle_gen) {
                            return;
                        }
                        if service
                            .try_settle_passive_on_advanced_tail(&tid, settle_gen)
                            .await
                        {
                            return;
                        }
                        watchdog_timeout.saturating_sub(early_probe_delay)
                    } else {
                        watchdog_timeout
                    };
                    service
                        .run_passive_watchdog_loop(
                            &tid,
                            settle_gen,
                            remaining_wait,
                            watchdog_timeout,
                        )
                        .await;
                }
            }
        });
    }

    pub(super) async fn run_passive_watchdog_loop(
        &self,
        tid: &str,
        settle_gen: u64,
        initial_wait: Duration,
        watchdog_timeout: Duration,
    ) {
        let mut wait = initial_wait;
        let mut tool_silent_rounds: u32 = 0;
        loop {
            tokio::time::sleep(wait).await;
            wait = watchdog_timeout;
            if !self.passive_settle_gen_matches(tid, settle_gen) {
                return;
            }
            if self
                .requests
                .lock()
                .await
                .get(tid)
                .is_some_and(|m| !m.is_empty())
            {
                continue;
            }
            let (has_running_tool, has_error_tail) = {
                let snap = self.saved.read_snapshot();
                snap.conversations
                    .get(tid)
                    .map(|c| {
                        let error_tail = c
                            .passive_wakeup
                            .turn_id()
                            .and_then(|pt| {
                                c.turns
                                    .iter()
                                    .enumerate()
                                    .rev()
                                    .find(|(_, t)| t["id"].as_str() == Some(pt))
                            })
                            .is_some_and(|(idx, t)| {
                                turn_ended_with_acp_error_key(t, idx).is_some()
                            });
                        (c.has_active_passive_tool(), error_tail)
                    })
                    .unwrap_or((false, false))
            };
            let advanced_cursor = self.probe_advanced_idle_tail(tid).await;
            if has_running_tool
                && advanced_cursor.is_none()
                && !has_error_tail
                && tool_silent_rounds < PASSIVE_TOOL_WATCHDOG_MAX_EXTENSIONS
            {
                tool_silent_rounds += 1;
                continue;
            }
            self.settle_passive_active(tid, Some(settle_gen), true, advanced_cursor, false)
                .await;
            return;
        }
    }

    pub(super) async fn settle_passive_active(
        &self,
        thread_id: &str,
        expected_gen: Option<u64>,
        allow_with_running_tools: bool,
        settled_tail: Option<local_store::TranscriptTailCursor>,
        abnormal_disconnect: bool,
    ) {
        if self.deletions.confirmed_thread(thread_id) {
            return;
        }
        let now = now_ms();
        let (settled, cancel_stopped_turn_id) = {
            let mut saved = self.saved.lock().await;
            if let Some(settle_gen) = expected_gen
                && !self.passive_settle_gen_matches(thread_id, settle_gen)
            {
                return;
            }
            let Some(c) = saved
                .conversations
                .get_mut(thread_id)
                .filter(|c| c.can_accept_runtime_write())
            else {
                return;
            };
            if c.active_turn_id.is_some() {
                c.passive_wakeup.clear_active();
                return;
            }
            if !c.passive_wakeup.is_active() {
                return;
            }
            // 在 saved 锁内做最终 TOCTOU 防护：非停止/断连路径若刚到达待审批/提问或工具调用，立即放弃收敛。
            if expected_gen.is_some() && !c.passive_wakeup.stop_requested {
                if self
                    .requests
                    .lock()
                    .await
                    .get(thread_id)
                    .is_some_and(|m| !m.is_empty())
                {
                    return;
                }
                if !allow_with_running_tools && c.has_active_passive_tool() {
                    return;
                }
            }
            let was_stop_requested = c.passive_wakeup.stop_requested;
            let turn_id = c.passive_wakeup.turn_id.clone().unwrap();
            if let Some(cursor) = settled_tail {
                c.passive_wakeup.settle_tail_cursor(cursor);
            } else {
                // 无新游标收敛（AfterStop/看门狗/断连）时，先将进入本波前的未消费基线保留到 pre_dirty_baseline，
                // 若上一脏态工作单元已消费过旧基线/一次性许可则同步撤销并置脏，确保后续同步拒绝回填更早轮次旧 DONE。
                let was_consumed_dirty = c.passive_wakeup.dirty_since_sync
                    && c.passive_wakeup.dirty_authorization_consumed;
                // 与 `effective_baseline()` 保持同一不变式：仅在非脏态允许参考 `local_transcript_mtime_ms/len`，
                // 防止脏态经 `on_enter_passive_wave()` 撤销授权后在 `settle_passive_active(None)` 复活旧水位。
                let canonical = (!c.passive_wakeup.dirty_since_sync)
                    .then(|| {
                        c.passive_wakeup.effective_canonical_watermark(
                            c.local_transcript_mtime_ms,
                            c.local_transcript_len,
                        )
                    })
                    .flatten();
                let preserved_prev = if was_consumed_dirty {
                    None
                } else {
                    c.passive_wakeup
                        .baseline_tail
                        .or(c.passive_wakeup.last_known_tail)
                        .or(c.passive_wakeup.pre_dirty_baseline)
                        .or_else(|| {
                            canonical.map(|(mtime_ms, file_len)| {
                                local_store::TranscriptTailCursor::from_canonical_watermark(
                                    mtime_ms, file_len,
                                )
                            })
                        })
                };
                let allow_unbaselined = !was_consumed_dirty
                    && preserved_prev.is_none()
                    && (c.passive_wakeup.confirmed_no_transcript_on_disk
                        || c.passive_wakeup.allow_unbaselined_idle_capture);
                c.passive_wakeup.last_known_tail = None;
                c.passive_wakeup.dirty_since_sync = true;
                c.passive_wakeup.pre_dirty_baseline = preserved_prev;
                c.passive_wakeup.allow_unbaselined_idle_capture = allow_unbaselined;
                // 所有经 settle_passive_active(None) 透传给事后同步的脏态授权（含 pre_dirty_baseline 与 allow_unbaselined）
                // 均为一次性：若事后同步清脏前再次进入新一波被动唤醒或新受管轮次，立即撤销回退 Fail-Closed。
                c.passive_wakeup.dirty_authorization_consumed =
                    preserved_prev.is_some() || allow_unbaselined;
                c.passive_wakeup.confirmed_no_transcript_on_disk = false;
                c.passive_wakeup.last_canonical_watermark = canonical;
            }
            let passive_started_at_ms = c.passive_wakeup.started_at_ms;
            c.passive_wakeup.clear_active();
            if was_stop_requested {
                c.passive_wakeup.recent_stopped_at_ms = Some(now);
            }
            let _ = self.bump_passive_settle_gen(thread_id);
            let mut events = Vec::new();
            let target_idx = c
                .turns
                .iter()
                .rposition(|t| t["id"].as_str() == Some(turn_id.as_str()))
                .or_else(|| c.turns.len().checked_sub(1));
            let mut paused_for_error = false;
            let goal_objective = c.goal["objective"].as_str().map(str::to_owned);
            let passive_goal_cleared = if !c.goal.is_null() {
                c.goal = Value::Null;
                true
            } else {
                false
            };
            if let Some(idx) = target_idx
                && let Some(turn) = c.turns.get_mut(idx)
            {
                let actual_turn_id = turn["id"].clone();
                let actual_turn_id_str = actual_turn_id.as_str().unwrap_or("passive").to_owned();
                let mut interrupted_item_id: Option<String> = None;
                // 先定稿残留进行中条目（但不急着广播原始含哨兵正文），再统一剥离目标哨兵并推送干净条目与 goalCompleted。
                let mut finalized_items = finalize_lingering_passive_items(turn, now, &c.native_id);
                let goal_proj = turn_sync::project_turn_goal_completion(
                    turn,
                    goal_objective.as_deref(),
                    Some(now),
                    "observed",
                );
                for item in &finalized_items {
                    if item["status"] == "interrupted" && interrupted_item_id.is_none() {
                        interrupted_item_id = item["id"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
                    }
                }
                let acp_error_key = turn_ended_with_acp_error_key(turn, idx);
                let sealed_passive_wave = (!was_stop_requested
                    && interrupted_item_id.is_none()
                    && !abnormal_disconnect
                    && acp_error_key.is_none())
                .then(|| {
                    projection::mark_settled_wave_terminal_reply(
                        turn,
                        passive_started_at_ms,
                        Some(now),
                    )
                })
                .flatten();
                let mut emitted_ids = std::collections::HashSet::new();
                for item in finalized_items.drain(..) {
                    let item_id = item["id"].as_str().unwrap_or_default().to_owned();
                    let replacement = sealed_passive_wave
                        .iter()
                        .chain(goal_proj.updated_items.iter())
                        .chain(goal_proj.removed_items.iter())
                        .find(|cand| cand["id"].as_str() == Some(item_id.as_str()))
                        .cloned()
                        .unwrap_or(item);
                    if !item_id.is_empty() {
                        emitted_ids.insert(item_id);
                    }
                    let clean = decorate_emitted_item(thread_id, &c.native_id, replacement);
                    events.push(json!({
                        "method": "item/updated",
                        "params": { "threadId": thread_id, "turnId": actual_turn_id, "item": clean }
                    }));
                }
                // 补发已定稿但本次被剥离/清空哨兵或补标波次终态的助手消息，防止前端残留原始注释或丢失波次边界。
                for item in goal_proj
                    .updated_items
                    .into_iter()
                    .chain(goal_proj.removed_items.into_iter())
                    .chain(sealed_passive_wave.into_iter())
                {
                    let item_id = item["id"].as_str().unwrap_or_default().to_owned();
                    if !item_id.is_empty() && !emitted_ids.insert(item_id) {
                        continue;
                    }
                    let clean = decorate_emitted_item(thread_id, &c.native_id, item);
                    events.push(json!({
                        "method": "item/updated",
                        "params": { "threadId": thread_id, "turnId": actual_turn_id, "item": clean }
                    }));
                }
                if let Some(goal_item) = goal_proj.goal_item {
                    events.push(json!({
                        "method": "item/completed",
                        "params": { "threadId": thread_id, "turnId": actual_turn_id, "item": goal_item }
                    }));
                }
                // 被动唤醒以实时 ACP 错误项、被强行中断的运行中工具或意外断连异常收尾时，
                // 暂停后续排队消息并等待人工核对；若旧错误键已去重返回 false，不得吞掉本波新发生的断连或工具中断。
                if let Some(error_key) = acp_error_key {
                    paused_for_error = c.remote_queue.pause_for_error(
                        &error_key,
                        "上一轮执行出错或未正常完成，队列已暂停；请核对后手动重试",
                    );
                }
                if !paused_for_error && !was_stop_requested && !c.remote_queue.messages.is_empty() {
                    if let Some(item_id) = interrupted_item_id {
                        let pause_key =
                            format!("{actual_turn_id_str}:passive-interrupted:{item_id}");
                        paused_for_error = c.remote_queue.pause_for_error(
                            &pause_key,
                            "被动续跑中的工具调用未正常结束，队列已暂停；请核对后手动重试",
                        );
                    } else if abnormal_disconnect {
                        let pause_key = format!("{actual_turn_id_str}:passive-disconnect:{now}");
                        paused_for_error = c.remote_queue.pause_for_error(
                            &pause_key,
                            "Antigravity 连接在被动续跑期间意外断开，队列已暂停；请核对后手动重试",
                        );
                    }
                }
            }
            let _ = paused_for_error;
            // 清零本地转录水位，使前端收到 idle 后的 scheduleReload 自动回填最新统计、后台命令回执与子代理身份。
            c.local_transcript_mtime_ms = 0;
            c.local_transcript_len = 0;
            c.updated_at = now;
            c.unread = true;
            if self.is_accepting()
                && let Ok(_gate) = self.lifecycle_gate.try_read()
            {
                let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
            }
            if passive_goal_cleared {
                events.push(json!({
                    "method": "thread/goal/cleared",
                    "params": { "threadId": thread_id }
                }));
            }
            events.push(json!({
                "method": "thread/status/changed",
                "params": {
                    "threadId": thread_id,
                    "status": { "type": "idle" },
                    "passiveActiveTurnId": Value::Null,
                    "passiveStartedAtMs": Value::Null,
                    "passiveSettled": true,
                }
            }));
            // 在释放 saved 锁（及跨异步 cancel_turn_requests().await）前立即发布快照与 SSE，防止与后续新轮次或新一波唤醒事件倒挂。
            saved.publish_now();
            for event in events {
                self.publish(event);
            }
            (true, was_stop_requested.then_some(turn_id))
        };
        if settled {
            if let Some(stopped_turn_id) = cancel_stopped_turn_id {
                let current_rt = self.runtimes.lock().await.get(thread_id).cloned();
                if let Some(rt) = current_rt.filter(|rt| rt.client.is_live()) {
                    let _ = self
                        .cancel_turn_requests(thread_id, &rt, Some(stopped_turn_id.as_str()))
                        .await;
                }
            }
            self.settle_pending_permission_runtime_if_idle(thread_id)
                .await;
            self.refresh_waits_after_yield(thread_id);
            publish_queue_changed(self.queue(thread_id), |event| self.publish(event)).await;
        }
    }

    /// 等待身份由服务自己核对，不依赖菜单、网页轮询或伪造一条用户消息。磁盘同步在前台交回控制权之后进行。
    pub(super) fn refresh_waits_after_yield(&self, thread_id: &str) {
        let Some(service) = self.weak.upgrade() else {
            return;
        };
        if !self
            .saved
            .read_snapshot()
            .conversations
            .get(thread_id)
            .is_some_and(|c| c.needs_wait_receipt_refresh(true))
        {
            return;
        }
        let id = thread_id.to_owned();
        tokio::spawn(async move {
            service.sync_local_transcript_if_available(&id).await;
            // 当本地转录核销掉最后一条后台命令、定时器或子代理等待回执后，若存在暂缓切换的旧权限组宿主，立即自动分离并转正。
            service.settle_pending_permission_runtime_if_idle(&id).await;
        });
    }

    /// 用户要求 AGY 会话正文子代理卡片实时可点击：当 `agy acp` 的 `invoke_subagent` 完成更新未携带
    /// `rawOutput`/`content` 时，异步只读本机/WSL 同源 `transcript.jsonl` 将 `conversationId` 回填到托管卡片；
    /// 遵循 `/rewind` 水位保护与 `(native_id, mtime_ms, file_len, unbound_sig)` 扫描缓存，避免回退误绑或重复全量读盘。
    pub(super) async fn backfill_unbound_subagents_from_transcript(
        &self,
        thread_id: &str,
        gemini_root_override: Option<PathBuf>,
        emit_item_updates: bool,
        emit_related_changed: bool,
    ) -> usize {
        if self.deletions.confirmed_thread(thread_id) {
            return 0;
        }
        let Ok(c) = self.conversation(thread_id).await else {
            return 0;
        };
        if !c.can_accept_runtime_write()
            || !local_store::valid_native_id(&c.native_id)
            || !subagents::turns_have_unbound_subagent_cards(&c.turns, c.effective_active_turn_id())
        {
            return 0;
        }
        let use_scan_cache = gemini_root_override.is_none();
        let gemini_root = match gemini_root_override {
            Some(root) => Some(root),
            None => self.resolve_gemini_root(&c.config).await,
        };
        let Some(root) = gemini_root else {
            return 0;
        };
        let native_id = c.native_id.clone();
        let probe_root = root.clone();
        let probe_native = native_id.clone();
        let probed = tokio::task::spawn_blocking(move || {
            match local_store::probe_local_transcript_file(&probe_root, &probe_native) {
                local_store::TranscriptProbe::Found(_, mtime_ms, file_len) => {
                    let metrics_len =
                        local_store::find_metrics_transcript_file(&probe_root, &probe_native)
                            .map(|(_, _, len)| len);
                    Some((mtime_ms, file_len, metrics_len))
                }
                _ => None,
            }
        })
        .await
        .ok()
        .flatten();
        let Some((mtime_ms, file_len, metrics_len)) = probed else {
            return 0;
        };
        // 与 sync_local_transcript_from_root 对齐：/rewind 原位回退后按无上限同源文件核对是否已越过旧水位，
        // 避免 transcript_full.jsonl 越过 32 MiB 降级读紧凑版时误拦实时子代理绑定。
        if c.rewound_transcript_len
            .is_some_and(|rewound_len| metrics_len.unwrap_or(file_len) <= rewound_len)
        {
            return 0;
        }
        let unbound_sig =
            subagents::unbound_subagent_cards_signature(&c.turns, c.effective_active_turn_id());
        let scan_key = (native_id.clone(), mtime_ms, file_len, unbound_sig);
        if use_scan_cache
            && self
                .subagent_bind_scans
                .lock()
                .unwrap()
                .get(thread_id)
                .is_some_and(|prev| *prev == scan_key)
        {
            return 0;
        }
        let scan_native = native_id.clone();
        let candidates = tokio::task::spawn_blocking(move || {
            subagents::scan_transcript_spawn_candidates(&root, &scan_native)
        })
        .await
        .unwrap_or_default();
        if candidates.is_empty() {
            if use_scan_cache {
                let mut cache = self.subagent_bind_scans.lock().unwrap();
                if cache.len() >= 64 && !cache.contains_key(thread_id) {
                    cache.clear();
                }
                cache.insert(thread_id.to_owned(), scan_key);
            }
            return 0;
        }
        let Some(service) = self.weak.upgrade() else {
            return 0;
        };
        let thread_id_owned = thread_id.to_owned();
        let expected_native_id = c.native_id.clone();
        let expected_edit_head = c.edit_history_head.clone();
        let expected_rewound_len = c.rewound_transcript_len;
        // 只读回填可能受 rpcCancel 中止：将持锁落盘段连同扫描缓存更新与 item/updated 广播放入同一不可取消任务，
        // 避免落盘完成后外层取消导致子代理卡片事件永久丢失。
        tokio::spawn(async move {
            let (mut events, result) = service
                .apply_subagent_card_updates_and_persist(
                    &thread_id_owned,
                    &expected_native_id,
                    &expected_edit_head,
                    emit_item_updates,
                    |conv| conv.rewound_transcript_len == expected_rewound_len,
                    |conv| {
                        let active_turn_id = conv.effective_active_turn_id().map(str::to_owned);
                        let bound = subagents::bind_managed_turn_subagents(
                            &conv.native_id,
                            conv.turns.tracked_arcs_mut(),
                            &candidates,
                            active_turn_id.as_deref(),
                        );
                        let next_sig = subagents::unbound_subagent_cards_signature(
                            &conv.turns,
                            conv.effective_active_turn_id(),
                        );
                        let bound_len = bound.len();
                        SubagentCardMutation {
                            changed: bound_len > 0,
                            emit_positions: bound,
                            output: (bound_len, next_sig),
                        }
                    },
                )
                .await;
            let (bound_count, next_unbound_sig, matched) = match result {
                Some((bound_len, next_sig)) => (bound_len, next_sig, true),
                None => (0, unbound_sig, false),
            };
            // 仅在会话通过 TOCTOU 校验且实际完成绑定扫描时才写入负缓存，防止并发修改跳过绑定却固化负缓存。
            if use_scan_cache && matched {
                let mut cache = service.subagent_bind_scans.lock().unwrap();
                if cache.len() >= 64 && !cache.contains_key(&thread_id_owned) {
                    cache.clear();
                }
                cache.insert(
                    thread_id_owned.clone(),
                    (native_id, mtime_ms, file_len, next_unbound_sig),
                );
            }
            if bound_count > 0 {
                service
                    .subagent_discovery_cache
                    .lock()
                    .await
                    .remove(&thread_id_owned);
                if emit_related_changed {
                    events.push(json!({
                        "method": "remote/relatedThreadsChanged",
                        "params": { "threadId": thread_id_owned }
                    }));
                }
                for event in events {
                    service.publish(event);
                }
            }
            bound_count
        })
        .await
        .unwrap_or(0)
    }

    /// 持 `saved` 写锁校验会话版本后执行子代理卡片更新、按需构造 `item/updated` 广播事件，
    /// 并在会话非活跃且通过生命周期门控时落盘；前置额外校验与具体更新逻辑由调用方闭包注入。
    #[allow(clippy::too_many_arguments)]
    async fn apply_subagent_card_updates_and_persist<R>(
        &self,
        thread_id: &str,
        expected_native_id: &str,
        expected_edit_head: &str,
        emit_item_updates: bool,
        extra_guard: impl FnOnce(&Conversation) -> bool,
        apply_updates: impl FnOnce(&mut Conversation) -> SubagentCardMutation<R>,
    ) -> (Vec<Value>, Option<R>) {
        let mut events = Vec::new();
        let mut saved = self.saved.lock().await;
        let Some(conv) = saved.conversations.get_mut(thread_id).filter(|conv| {
            conv.can_accept_runtime_write()
                && conv.native_id == expected_native_id
                && conv.edit_history_head == expected_edit_head
                && extra_guard(conv)
        }) else {
            return (events, None);
        };
        let mutation = apply_updates(conv);
        if mutation.changed && emit_item_updates {
            for (t_idx, i_idx) in mutation.emit_positions {
                if let Some(turn) = conv.turns.get(t_idx)
                    && let Some(item) = turn["items"].as_array().and_then(|arr| arr.get(i_idx))
                {
                    let clean = decorate_emitted_item(thread_id, &conv.native_id, item.clone());
                    events.push(json!({
                        "method": "item/updated",
                        "params": { "threadId": thread_id, "turnId": turn["id"], "item": clean }
                    }));
                }
            }
        }
        if mutation.changed
            && !conv.active()
            && self.is_accepting()
            && let Ok(_gate) = self.lifecycle_gate.try_read()
        {
            let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
        }
        (events, Some(mutation.output))
    }

    /// 将完整核对后的子代理真实状态（已完成/失败/已中断/执行中）同步写回托管轮次卡片并推送 `item/updated`，
    /// 校验会话身份、历史头、子代理签名与活跃态防 TOCTOU，并同步刷新发现缓存签名避免缓存击穿。
    pub(super) async fn sync_live_subagent_card_statuses(
        &self,
        thread_id: &str,
        expected_native_id: &str,
        expected_edit_head: &str,
        expected_sig: u64,
        expected_active: bool,
        resolved: &[subagents::ResolvedSubagent],
    ) {
        if resolved.is_empty() || self.deletions.confirmed_thread(thread_id) {
            return;
        }
        let Some(service) = self.weak.upgrade() else {
            return;
        };
        let thread_id_owned = thread_id.to_owned();
        let expected_native_owned = expected_native_id.to_owned();
        let expected_head_owned = expected_edit_head.to_owned();
        let resolved_owned = resolved.to_vec();
        // 只读子代理状态回填可能受 rpcCancel 中止：把持锁落盘段连同发现缓存签名更新与 item/updated 广播
        // 放入同一独立不可取消任务中原子收尾，防止取消后其他端卡片永久卡在旧状态。
        let _ = tokio::spawn(async move {
            let (events, updated_sig) = service
                .apply_subagent_card_updates_and_persist(
                    &thread_id_owned,
                    &expected_native_owned,
                    &expected_head_owned,
                    true,
                    |conv| {
                        conv.active() == expected_active
                            && subagents::turns_subagent_signature(&conv.turns) == expected_sig
                    },
                    |conv| {
                        let outcome = subagents::reconcile_turn_subagent_cards_with_changes(
                            conv.turns.tracked_arcs_mut(),
                            &resolved_owned,
                        );
                        let next_sig = outcome
                            .persisted_any
                            .then(|| subagents::turns_subagent_signature(&conv.turns));
                        SubagentCardMutation {
                            changed: outcome.persisted_any,
                            emit_positions: outcome.visible_changes,
                            output: next_sig,
                        }
                    },
                )
                .await;
            let updated_sig = updated_sig.flatten();
            if let Some(next_sig) = updated_sig {
                if let Some(entry) = service
                    .subagent_discovery_cache
                    .lock()
                    .await
                    .get_mut(&thread_id_owned)
                    && entry.parent_native_id == expected_native_owned
                    && entry.memory_subagents_sig == expected_sig
                {
                    entry.memory_subagents_sig = next_sig;
                }
            }
            for event in events {
                service.publish(event);
            }
        })
        .await;
    }

    /// 按会话合并去重的实时子代理卡片回填任务：入口同步登记去重并配 RAII Drop 清理，
    /// 容忍 ACP 完成事件与原生 `transcript.jsonl` 落盘间的短暂毫秒差；文件未增长时由扫描缓存 O(1) 跳过。
    pub(super) fn spawn_live_subagent_bind(&self, thread_id: &str) {
        if !self.is_accepting() || self.deletions.confirmed_thread(thread_id) {
            return;
        }
        let Some(service) = self.weak.upgrade() else {
            return;
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let tid = thread_id.to_owned();
        {
            let mut binds = service.live_subagent_binds.lock().unwrap();
            if let Some(rerun) = binds.get_mut(&tid) {
                *rerun = true;
                return;
            }
            binds.insert(tid.clone(), false);
        }
        struct LiveBindGuard {
            service: Arc<Antigravity>,
            tid: String,
        }
        impl Drop for LiveBindGuard {
            fn drop(&mut self) {
                if let Ok(mut binds) = self.service.live_subagent_binds.lock() {
                    binds.remove(&self.tid);
                }
            }
        }
        handle.spawn(async move {
            let guard = LiveBindGuard {
                service: service.clone(),
                tid: tid.clone(),
            };
            const RETRY_DELAYS_MS: [u64; 4] = [0, 150, 450, 1000];
            loop {
                for &delay_ms in &RETRY_DELAYS_MS {
                    if !service.is_accepting() || service.deletions.confirmed_thread(&tid) {
                        break;
                    }
                    let has_pending = service.conversation(&tid).await.ok().is_some_and(|c| {
                        subagents::turns_have_unbound_subagent_cards(
                            &c.turns,
                            c.effective_active_turn_id(),
                        )
                    });
                    if !has_pending {
                        break;
                    }
                    if delay_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    }
                    let _ = service
                        .backfill_unbound_subagents_from_transcript(&tid, None, true, true)
                        .await;
                    let still_pending = service.conversation(&tid).await.ok().is_some_and(|c| {
                        subagents::turns_have_unbound_subagent_cards(
                            &c.turns,
                            c.effective_active_turn_id(),
                        )
                    });
                    if !still_pending {
                        break;
                    }
                }
                let should_rerun = {
                    let mut binds = service.live_subagent_binds.lock().unwrap();
                    if binds.get(&tid).copied() == Some(true)
                        && service.is_accepting()
                        && !service.deletions.confirmed_thread(&tid)
                    {
                        binds.insert(tid.clone(), false);
                        true
                    } else {
                        false
                    }
                };
                if !should_rerun {
                    break;
                }
            }
            drop(guard);
        });
    }

    pub(super) async fn handle_incoming_request(
        &self,
        thread_id: &str,
        runtime: &Arc<ActiveRuntime>,
        req: AcpIncomingRequest,
    ) {
        if req.method == "$/cancel_request" {
            let pending = self
                .requests
                .lock()
                .await
                .get(thread_id)
                .and_then(|requests| {
                    requests
                        .iter()
                        .find(|(_, pending)| {
                            pending.rpc_id == req.id && Arc::ptr_eq(&pending.runtime, runtime)
                        })
                        .map(|(id, pending)| (id.clone(), pending.clone()))
                });
            if let Some((id, pending)) = pending {
                let _ = self.cancel_pending_request(thread_id, &id, &pending).await;
            }
            return;
        }
        if !matches!(
            req.method.as_str(),
            "session/request_permission" | "elicitation/create"
        ) {
            let _ = runtime
                .client
                .respond(
                    req.id,
                    Err((
                        -32601,
                        &format!("Elves ACP client does not support {}", req.method),
                    )),
                )
                .await;
            return;
        }
        let request_id = format!("agy-req-{}", uuid::Uuid::new_v4());
        let kind = if req.method == "elicitation/create" {
            match elicitation::Form::parse(
                thread_id,
                &request_id,
                &runtime.native_session_id,
                &req.params,
            ) {
                Ok(form) => PendingRequestKind::Form(form),
                Err(failure) => {
                    let _ = runtime
                        .client
                        .respond(req.id, Err((-32602, &failure.message)))
                        .await;
                    return;
                }
            }
        } else {
            // 用户定稿（P2）：投影审批卡时携带当前会话目标权限与存活运行时生效模式，
            // 用于在顶部身份行内联展示无限制强制询问或待生效原因（`approvalHeaderHint`）。
            let requested_mode = self
                .conversation(thread_id)
                .await
                .ok()
                .and_then(|c| c.permission_mode);
            let runtime_effective_mode = runtime.effective_permission_mode();
            PendingRequestKind::Permission(projection::map_permission_request_with_context(
                thread_id,
                &request_id,
                &req.params,
                projection::AgyPermissionRequestContext {
                    requested_mode: requested_mode.as_deref(),
                    runtime_skip_permissions: runtime.dangerously_skip_permissions,
                    runtime_effective_mode: Some(runtime_effective_mode.as_str()),
                },
            ))
        };
        // 同一原生连接重放同一 RPC 时复用已有表单，不能清空草稿或重复答复。
        if self
            .requests
            .lock()
            .await
            .get(thread_id)
            .is_some_and(|requests| {
                requests.values().any(|pending| {
                    pending.rpc_id == req.id && Arc::ptr_eq(&pending.runtime, runtime)
                })
            })
        {
            return;
        }
        let turn_id = self.conversation(thread_id).await.ok().and_then(|c| {
            c.effective_active_turn_id().map(str::to_owned).or_else(|| {
                c.turns
                    .last()
                    .and_then(|turn| turn["id"].as_str())
                    .map(str::to_owned)
            })
        });
        if let Some(turn_id) = &turn_id {
            self.confirm_matching_turn_message(
                thread_id,
                turn_id,
                Some(&runtime.native_session_id),
                "approval_or_form",
            )
            .await;
        }
        let request_id_key = request_id.clone();
        // 严格遵守全局锁序 `saved -> runtimes / requests`：在登记待答审批前原子校验会话仍可写且 runtime 归属有效，
        // 杜绝已关闭临时侧边在关闭空窗期被迟到审批请求重新写入 `self.requests` 并阻塞父会话删除。
        let inserted_request = {
            let mut saved = self.saved.lock().await;
            let can_accept = saved
                .conversations
                .get(thread_id)
                .is_some_and(|c| c.can_accept_runtime_write())
                && self
                    .runtimes
                    .lock()
                    .await
                    .get(thread_id)
                    .is_some_and(|cur| Arc::ptr_eq(cur, runtime));
            if can_accept {
                // 审批/提问请求到达在用户等待之前：若当前受管轮有尚未封口的模型输出段，
                // 先按到达时刻封口，补回生成工具/提问参数耗时且绝不混入后续用户审批等待。
                if let Some(c) = saved.conversations.get_mut(thread_id)
                    && c.active_turn_id.is_some()
                    && let Some(tid) = turn_id.as_deref()
                    && let Some(turn) = c.turns.rfind_mut(|t| t["id"].as_str() == Some(tid))
                {
                    let dispatch_now = now_ms();
                    if dispatch_now > 0 {
                        crate::generation_metrics::update_turn(turn, |timing| {
                            timing.end_at_tool_dispatch(dispatch_now)
                        });
                    }
                }
                self.requests
                    .lock()
                    .await
                    .entry(thread_id.to_owned())
                    .or_default()
                    .insert(
                        request_id,
                        PendingRequest {
                            rpc_id: req.id,
                            runtime: runtime.clone(),
                            turn_id: turn_id.clone(),
                            response_gate: Arc::new(Mutex::new(())),
                            kind,
                        },
                    );
                true
            } else {
                false
            }
        };
        if !inserted_request {
            return;
        }
        // 用户要求停止以原生结果为准；取消通知之后迟到的审批也须答复取消，不能让原生轮次继续等用户。
        // 受管轮次仍在途时按原轮次 `_stopRequested`/终态判定；非受管状态下，已进入被动唤醒只看独立 `stop_requested`，
        // 尚未收到 updates 激活帧时仅在手动停止后的短冷却窗内取消，绝不因历史 400 failed 末轮误取消新一轮 Reactive Wakeup 审批。
        let now = now_ms();
        let should_cancel = |c: &Conversation| {
            if c.active_turn_id.is_some() {
                return c.turns.iter().any(|turn| {
                    turn_id.as_deref().is_some_and(|id| turn["id"] == id)
                        && (TurnRef::new(turn).stop_requested()
                            || matches!(turn["status"].as_str(), Some("interrupted" | "failed")))
                });
            }
            if c.passive_wakeup.is_active() {
                return c.passive_wakeup.stop_requested;
            }
            c.passive_wakeup.in_post_stop_cooldown(now)
        };
        let mut cancelled_incoming = false;
        if self
            .conversation(thread_id)
            .await
            .is_ok_and(|c| should_cancel(&c))
        {
            let lock = self.lock(thread_id).await;
            let _guard = lock.lock().await;
            let current = self.runtimes.lock().await.get(thread_id).cloned();
            if current.is_some_and(|rt| Arc::ptr_eq(&rt, runtime))
                && self
                    .conversation(thread_id)
                    .await
                    .is_ok_and(|c| should_cancel(&c))
            {
                cancelled_incoming = true;
                if let Err(failure) = self
                    .cancel_turn_requests(thread_id, runtime, turn_id.as_deref())
                    .await
                {
                    // 写入失败保留审批和执行状态；现有等待提示仍可操作，不伪造取消完成。
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "harness.antigravity_cancel_permission_failed",
                        json!({"threadId":thread_id,"error":failure.to_string()}),
                    );
                }
            }
        }
        if !cancelled_incoming {
            // 若存活 ACP 在空闲态抢先经 requests 通道发来合法审批/提问（早于 updates 通道的 tool_call），
            // 在 saved 锁内二次核对连接仍存活且仍为当前连接、本请求未被并发 stop/cancel 移除且未落入最新停止冷却窗，
            // 再拉起被动活跃态或刷新看门狗，彻底杜绝已停/死连接幽灵复活 60s。
            let passive_gen = {
                let mut saved = self.saved.lock().await;
                let fresh_now = now_ms();
                let still_valid_live = runtime.client.is_live()
                    && self
                        .runtimes
                        .lock()
                        .await
                        .get(thread_id)
                        .is_some_and(|cur| Arc::ptr_eq(cur, runtime))
                    && self
                        .requests
                        .lock()
                        .await
                        .get(thread_id)
                        .is_some_and(|map| map.contains_key(&request_id_key));
                if still_valid_live
                    && let Some(c) = saved
                        .conversations
                        .get_mut(thread_id)
                        .filter(|c| c.can_accept_runtime_write())
                    && c.active_turn_id.is_none()
                    && !c.compacting()
                {
                    if !c.passive_wakeup.is_active() {
                        if !c.passive_wakeup.in_post_stop_cooldown(fresh_now)
                            && let Some(tid_str) = turn_id.as_deref().filter(|s| !s.is_empty())
                        {
                            let turn_idx = c
                                .turns
                                .iter()
                                .rposition(|t| t["id"].as_str() == Some(tid_str));
                            let ev = enter_passive_active_wave(
                                c, thread_id, tid_str, fresh_now, turn_idx,
                            );
                            if self.is_accepting()
                                && let Ok(_gate) = self.lifecycle_gate.try_read()
                            {
                                let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
                            }
                            let settle_gen = self.bump_passive_settle_gen(thread_id);
                            saved.publish_now();
                            self.publish(ev);
                            Some(settle_gen)
                        } else {
                            None
                        }
                    } else if !c.passive_wakeup.stop_requested {
                        Some(self.bump_passive_settle_gen(thread_id))
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(settle_gen) = passive_gen {
                self.spawn_passive_settle(
                    thread_id,
                    settle_gen,
                    PassiveSettleMode::ActivityWatchdog,
                );
            }
        }
        if self
            .saved
            .read_snapshot()
            .conversations
            .get(thread_id)
            .is_some_and(|c| c.can_accept_runtime_write())
        {
            self.requests_changed(thread_id).await;
        }
    }

    pub(super) async fn has_pending_form(&self, thread_id: &str) -> bool {
        if self
            .requests
            .lock()
            .await
            .get(thread_id)
            .is_some_and(|requests| requests.values().any(PendingRequest::is_form))
        {
            return true;
        }
        // 原生请求可能已收帧、业务登记仍在等待落盘；此时同样禁止派发普通消息（按会话隔离，不误伤同宿主兄弟会话）。
        let runtime = self.runtimes.lock().await.get(thread_id).cloned();
        if let Some(runtime) = runtime {
            runtime.client.is_live() && runtime.has_pending_elicitation()
        } else {
            false
        }
    }

    pub(super) async fn pending_request_exists(
        &self,
        thread_id: &str,
        id: &str,
        pending: &PendingRequest,
    ) -> bool {
        self.requests
            .lock()
            .await
            .get(thread_id)
            .and_then(|requests| requests.get(id))
            .is_some_and(|current| {
                current.rpc_id == pending.rpc_id && Arc::ptr_eq(&current.runtime, &pending.runtime)
            })
    }

    pub(super) async fn cancel_pending_request(
        &self,
        thread_id: &str,
        id: &str,
        pending: &PendingRequest,
    ) -> anyhow::Result<()> {
        let _response = pending.response_gate.lock().await;
        if !self.pending_request_exists(thread_id, id, pending).await {
            return Ok(());
        }
        pending
            .runtime
            .client
            .respond(pending.rpc_id.clone(), Ok(pending.cancelled_response()))
            .await?;
        // 严格遵守全局锁序 `saved -> requests / passive_settle_gen`：
        // 若 Agent 经 `$/cancel_request` 主动取消被动唤醒中的待处理请求（非用户手动停止），
        // 在移除请求前先原子递增 passive_settle_gen 并重挂看门狗，防止旧周期看门狗趁 requests 变空瞬间误判空闲。
        self.remove_pending_request_and_rearm_passive_watchdog(thread_id, id)
            .await;
        self.publish(json!({"method":"serverRequest/resolved","params":{"threadId":thread_id,"requestId":id}}));
        self.requests_changed(thread_id).await;
        self.settle_pending_permission_runtime_if_idle(thread_id)
            .await;
        Ok(())
    }

    /// 严格遵守全局锁序 `saved -> requests / passive_settle_gen`：
    /// 在移除待处理审批/问答请求之前先原子递增未停止被动唤醒的 `passive_settle_gen`，
    /// 释放锁后再重挂看门狗，防止旧周期看门狗趁 `requests` 变空误判空闲。
    pub(super) async fn remove_pending_request_and_rearm_passive_watchdog(
        &self,
        thread_id: &str,
        request_id: &str,
    ) {
        let passive_gen = {
            let saved = self.saved.lock().await;
            let next_gen = saved.conversations.get(thread_id).and_then(|conv| {
                (conv.active_turn_id.is_none()
                    && conv.passive_wakeup.is_active()
                    && !conv.passive_wakeup.stop_requested)
                    .then(|| self.bump_passive_settle_gen(thread_id))
            });
            if let Some(requests) = self.requests.lock().await.get_mut(thread_id) {
                requests.remove(request_id);
            }
            next_gen
        };
        if let Some(settle_gen) = passive_gen {
            self.spawn_passive_settle(thread_id, settle_gen, PassiveSettleMode::ActivityWatchdog);
        }
    }

    pub(super) async fn expire_runtime_requests(
        &self,
        thread_id: &str,
        runtime: &Arc<ActiveRuntime>,
    ) {
        // 断开的旧连接只撤销自己的表单，不能删除重连后新建的问题，也不能把旧答复交给新进程。
        let changed = {
            let mut requests = self.requests.lock().await;
            if let Some(requests) = requests.get_mut(thread_id) {
                let before = requests.len();
                requests.retain(|_, pending| !Arc::ptr_eq(&pending.runtime, runtime));
                before != requests.len()
            } else {
                false
            }
        };
        if changed {
            self.requests_changed(thread_id).await;
        }
    }

    pub(super) async fn cancel_pending_permissions(
        &self,
        thread_id: &str,
        runtime: &Arc<ActiveRuntime>,
    ) -> anyhow::Result<()> {
        // 调用方持有会话操作锁，与用户答复、停止及迟到审批串行，避免同一 RPC 被重复答复。
        let pending = self
            .requests
            .lock()
            .await
            .get(thread_id)
            .cloned()
            .unwrap_or_default();
        for (request_id, request) in pending {
            if !Arc::ptr_eq(&request.runtime, runtime) {
                continue;
            }
            self.cancel_pending_request(thread_id, &request_id, &request)
                .await
                .map_err(|failure| {
                    let mut error = ApiError::new(
                        503,
                        format!("Antigravity 取消审批失败，停止结果待确认：{failure}"),
                    );
                    error.outcome_unknown = true;
                    error
                })?;
        }
        self.requests_changed(thread_id).await;
        Ok(())
    }

    pub(super) async fn cancel_turn_requests(
        &self,
        thread_id: &str,
        runtime: &Arc<ActiveRuntime>,
        turn_id: Option<&str>,
    ) -> anyhow::Result<()> {
        let pending = self
            .requests
            .lock()
            .await
            .get(thread_id)
            .cloned()
            .unwrap_or_default();
        for (id, request) in pending {
            if Arc::ptr_eq(&request.runtime, runtime) && request.turn_id.as_deref() == turn_id {
                self.cancel_pending_request(thread_id, &id, &request)
                    .await?;
            }
        }
        Ok(())
    }

    pub(super) async fn requests_changed(&self, thread_id: &str) {
        let rev = self.request_revision.fetch_add(1, Ordering::AcqRel) + 1;
        let list: Vec<Value> = self
            .requests
            .lock()
            .await
            .get(thread_id)
            .map(|map| {
                map.values()
                    .map(|p| {
                        let mut req = p.view().clone();
                        crate::public_sanitize::sanitize_public_request(&mut req);
                        req
                    })
                    .collect()
            })
            .unwrap_or_default();
        self.publish(json!({
            "method": "remote/requestsChanged",
            "params": {
                "threadId": thread_id,
                "requests": list,
                "requestsEpoch": self.epoch,
                "requestsRevision": rev,
            }
        }));
    }
}
