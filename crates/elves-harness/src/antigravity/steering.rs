//! 引导送达与执行完成分开确认；支持原生转录落盘直认与前序 prompt 让位秒级接单（双层状态模型），不把管道写入当成送达。
use elves_protocol_types::{TurnMut, TurnRef};

use super::*;

/// 前序 `session/prompt` 正常让位返回 `end_turn` 后的防误判稳定观察窗（25ms）：
/// 正常 `FinishSteer` 时本条引导已写入上游并阻塞等待整轮；若恰逢旧轮自然结束且本条引导被原生立即拒绝，
/// 外层 `biased select!` 会在该窗口内优先捕获 `prompt` 错误，绝不误判为接单。
pub(super) const STEERING_SUPERSEDED_SETTLE_DELAY: Duration = Duration::from_millis(25);
/// 后台持续转录晋升观察器的轮询间隔（收到 `usage_update` 边界或新步骤首帧时会同步即时扫盘）。
const STEERING_PROMOTION_POLL_INTERVAL: Duration = Duration::from_millis(350);
/// 流式通知前同步扫盘晋升的常规节流间隔（避免逐 token 重复 stat）；`usage_update` 后置位 `urgent_sync` 跳过节流。
const STEERING_SYNC_PROBE_THROTTLE_MS: u64 = 50;
/// `usage_update` 边界同步扫盘超时上限（防慢 WSL 磁盘阻塞通知泵）。
const STEERING_SYNC_USAGE_TIMEOUT: Duration = Duration::from_millis(80);
/// 新步骤流式首帧同步扫盘超时上限。
const STEERING_SYNC_STREAM_TIMEOUT: Duration = Duration::from_millis(40);

pub(super) struct SteeringReceiptPrep {
    /// 严格核对凭据（仅用于 `EarlySteeringAck::Transcript` 提前直认，绝不放松校验标准）。
    pub verify_proof: Option<(input_receipt::Cursor, input_receipt::ExpectedInput)>,
    /// 派发前拍下的转录基线游标（即使本条消息为纯图片/斜杠命令/同文重复无法走直认，也可用于 `prompt_superseded` 后的后台晋升定位）。
    pub promotion_cursor: Option<input_receipt::Cursor>,
    /// `prompt_superseded` 接单后的后台落盘晋升匹配器。
    pub promotion_matcher: input_receipt::PromotionMatcher,
}

#[derive(Clone)]
pub(super) struct TurnSteeringPromoter {
    thread_id: String,
    native_id: String,
    runtime: Arc<ActiveRuntime>,
    wake: Arc<tokio::sync::Notify>,
    targets: Arc<std::sync::Mutex<Vec<input_receipt::PendingSteeringTarget>>>,
    last_sync_probe_ms: Arc<AtomicU64>,
    urgent_sync: Arc<AtomicBool>,
    /// 单一执行者同步屏障协议：调用方递增 `scan_req_seq` 并唤醒唯一后台任务，仅等待 `scan_done_tx` 追平，
    /// 超时只结束等待而绝不取消后台扫盘、游标推进或晋升落盘，保证 100% Tokio cancel-safety。
    scan_req_seq: Arc<AtomicU64>,
    scan_done_tx: tokio::sync::watch::Sender<u64>,
}

#[derive(Debug, PartialEq, Eq)]
enum PromotionStepOutcome {
    Pending,
    MatchedContinue,
    Done,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SteeringConfirmMode {
    /// 转录已观察到完整 `USER_INPUT` 落盘（或原 RPC 已结束）：直接进入正式时间线。
    Direct {
        require_active: bool,
        confirm_by: &'static str,
    },
    /// 前序 `session/prompt` 已因 `FinishSteer` 正常让位返回：进入底部待生效引导层（`pendingSteering: true`），
    /// 立即移除队列并在正文底部承接，后台持续观察转录并在慢步骤落盘后原地晋升。
    PendingSuperseded,
    /// 本条引导自身的 `session/prompt` 在早期确认前即返回 `Ok(value)`：
    /// 持 `saved` 写锁原子核对本轮是否仍有其他在途 prompt（`_pendingPrompts > 1`，说明本条被紧随引导 `FinishSteer` 顶替返回而非轮次完结）；
    /// 若仍活跃且未被取消/报错，原子落为 `pendingSteering: true` 并交由后台晋升器继续跟踪，避免插错位置或阻断后续引导晋升。
    PromptComplete { allow_pending_if_superseded: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EarlySteeringAck {
    Transcript,
    Superseded,
    None,
}

async fn wait_prompt_superseded(rx: &mut tokio::sync::watch::Receiver<u64>, baseline: u64) -> bool {
    if *rx.borrow_and_update() > baseline {
        return true;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow_and_update() > baseline {
            return true;
        }
    }
    false
}

#[derive(Debug, PartialEq, Eq)]
enum SteeringSettleRace<T, E> {
    PromptFinished(Result<T, E>),
    EarlyAck(EarlySteeringAck),
}

async fn wait_superseded_after_settle<F, Fut>(
    superseded_rx: &mut tokio::sync::watch::Receiver<u64>,
    superseded_before: u64,
    settle_delay: Duration,
    validate: F,
) -> bool
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    if !wait_prompt_superseded(superseded_rx, superseded_before).await {
        return false;
    }
    // 防误判微窗：若旧轮恰逢自然结束且本条引导被原生立即拒绝，外层 biased select 会先捕获 prompt 报错。
    tokio::time::sleep(settle_delay).await;
    validate().await
}

async fn race_prompt_against_early_ack<T, E, P, A>(
    prompt: &mut std::pin::Pin<&mut P>,
    early_ack: &mut std::pin::Pin<&mut A>,
) -> SteeringSettleRace<T, E>
where
    P: std::future::Future<Output = Result<T, E>>,
    A: std::future::Future<Output = EarlySteeringAck>,
{
    tokio::select! {
        biased;
        reply = prompt.as_mut() => SteeringSettleRace::PromptFinished(reply),
        ack = early_ack.as_mut() => SteeringSettleRace::EarlyAck(ack),
    }
}

impl Antigravity {
    pub(super) fn steering_superseded_settle_delay(&self) -> Duration {
        Duration::from_millis(
            self.steering_superseded_settle_delay_ms
                .load(Ordering::Acquire),
        )
    }

    pub(super) fn set_steering_superseded_settle_delay(&self, delay: Duration) {
        let millis = u64::try_from(delay.as_millis()).unwrap_or(u64::MAX);
        self.steering_superseded_settle_delay_ms
            .store(millis, Ordering::Release);
    }

    pub(super) fn subscribe_turn_superseded(
        &self,
        turn_id: &str,
    ) -> (tokio::sync::watch::Receiver<u64>, u64) {
        let mut map = self
            .turn_superseded_prompts
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let tx = map
            .entry(turn_id.to_owned())
            .or_insert_with(|| tokio::sync::watch::channel(0).0);
        let rx = tx.subscribe();
        let baseline = *rx.borrow();
        (rx, baseline)
    }

    pub(super) fn notify_turn_prompt_superseded(&self, turn_id: &str) {
        let map = self
            .turn_superseded_prompts
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = map.get(turn_id) {
            tx.send_modify(|seq| *seq = seq.saturating_add(1));
        }
    }

    pub(super) fn wake_turn_steering_promoter(&self, turn_id: &str) {
        let promoter = self
            .turn_steering_promoters
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(turn_id)
            .cloned();
        if let Some(promoter) = promoter {
            promoter.urgent_sync.store(true, Ordering::Release);
            promoter.wake.notify_waiters();
        }
    }

    pub(super) fn clear_turn_steering_signals(&self, turn_id: &str) {
        self.turn_superseded_prompts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(turn_id);
        let removed = self
            .turn_steering_promoters
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(turn_id);
        if let Some(promoter) = removed {
            promoter.scan_done_tx.send_modify(|done| *done = u64::MAX);
            promoter.wake.notify_waiters();
        }
    }

    /// 在 `handle_session_update` 进入 `saved` 写锁投影新内容之前执行可安全取消的有界同步晋升屏障：
    /// 只唤醒并有界等待唯一后台 promoter 任务完成最新一轮扫盘与晋升提交；
    /// 若超过短超时上限仅提前返回不阻塞通知泵，后台任务的游标更新与晋升落盘绝不被 `timeout` 取消。
    pub(super) async fn sync_steering_promotion_before_update(
        &self,
        thread_id: &str,
        update_kind: &str,
    ) {
        let is_usage = update_kind == "usage_update";
        let is_stream = matches!(
            update_kind,
            "agent_thought_chunk"
                | "agent_thought"
                | "agent_message_chunk"
                | "agent_message"
                | "tool_call"
        );
        if !is_usage && !is_stream {
            return;
        }
        let Some(promoter) = ({
            let map = self
                .turn_steering_promoters
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if map.is_empty() {
                None
            } else {
                map.values().find(|p| p.thread_id == thread_id).cloned()
            }
        }) else {
            return;
        };
        let now = now_ms();
        if is_usage {
            promoter.urgent_sync.store(true, Ordering::Release);
        } else {
            let urgent = promoter.urgent_sync.load(Ordering::Acquire);
            let last = promoter.last_sync_probe_ms.load(Ordering::Acquire);
            if !urgent && now.saturating_sub(last) < STEERING_SYNC_PROBE_THROTTLE_MS {
                return;
            }
        }
        promoter.last_sync_probe_ms.store(now, Ordering::Release);
        let budget = if is_usage {
            STEERING_SYNC_USAGE_TIMEOUT
        } else {
            STEERING_SYNC_STREAM_TIMEOUT
        };
        let target_req = promoter.scan_req_seq.fetch_add(1, Ordering::AcqRel) + 1;
        let mut done_rx = promoter.scan_done_tx.subscribe();
        promoter.wake.notify_waiters();
        let completed = tokio::time::timeout(budget, async {
            while *done_rx.borrow_and_update() < target_req {
                if done_rx.changed().await.is_err() {
                    break;
                }
            }
        })
        .await
        .is_ok();
        // `usage_update` 即使本次扫盘仍为 Pending 也保留 urgent_sync=true，
        // 确保紧接着抵达的新步骤首帧仍做一次无节流同步核对；首帧核对完成后再清零恢复常规节流。
        if completed && !is_usage {
            promoter.urgent_sync.store(false, Ordering::Release);
        }
    }

    pub(super) async fn steering_receipt(
        &self,
        c: &Conversation,
        runtime: &ActiveRuntime,
        blocks: &[Value],
        message_id: &str,
    ) -> SteeringReceiptPrep {
        let exact_expected = runtime
            .receipt_source
            .as_ref()
            .filter(|_| c.native_id == runtime.native_session_id)
            .and_then(|_| input_receipt::matchable_input(blocks, &c.turns))
            .filter(|expected| {
                !c.remote_queue.messages.iter().any(|m| {
                    m.id != message_id
                        && matches!(m.state.as_str(), "sending" | "unknown")
                        && super::queue_payload_matches_expected_prompt(&m.payload, &expected.text)
                })
            });
        let promotion_matcher =
            input_receipt::promotion_matcher_for_blocks(blocks, exact_expected.as_ref());
        // 由 Conversation::transcript_origin_for_steering 单一真源决定转录基线来源：
        // 首轮尚未建盘时允许拿 offset=0 游标供后台晋升，但空游标绝不参与直认 `verify_proof`。
        let origin = c.transcript_origin_for_steering();
        let mut cursor = match runtime
            .receipt_source
            .clone()
            .filter(|_| c.native_id == runtime.native_session_id)
        {
            Some(source) => source.baseline(origin).await,
            None => None,
        };
        if let Some(cur) = cursor.as_mut()
            && cur.is_uninitialized_empty()
        {
            let initial_input = c
                .active_turn_id
                .as_deref()
                .and_then(|tid| c.turns.iter().find(|t| t["id"].as_str() == Some(tid)))
                .and_then(|turn| {
                    turn["items"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .chain(TurnRef::new(turn).pending_user_item())
                        .find(|item| item["type"] == "userMessage")
                })
                .and_then(|item| item["content"].as_array())
                .map(|parts| {
                    let text = parts
                        .iter()
                        .find(|p| p["type"] == "text")
                        .and_then(|p| p["text"].as_str())
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    let media_count = parts
                        .iter()
                        .filter(|p| {
                            matches!(p["type"].as_str(), Some("image" | "localImage"))
                                || (p["type"] == "mention"
                                    && (p["acpMedia"] == true || p["externalAcpMedia"] == true))
                        })
                        .count();
                    input_receipt::InitialTurnInput {
                        text,
                        media_count,
                        strip_side_boundary: c.is_side(),
                    }
                });
            cur.allow_skip_initial_turn_user_once(initial_input);
        }
        let verify_proof = match (&cursor, exact_expected) {
            (Some(c), Some(expected)) if !c.is_uninitialized_empty() => Some((c.clone(), expected)),
            _ => None,
        };
        SteeringReceiptPrep {
            verify_proof,
            promotion_cursor: cursor,
            promotion_matcher,
        }
    }

    async fn is_valid_superseded_steering_target(
        &self,
        id: &str,
        runtime: &Arc<ActiveRuntime>,
        turn_id: &str,
    ) -> bool {
        if !runtime.client.is_live() {
            return false;
        }
        let same_runtime = self
            .runtimes
            .lock()
            .await
            .get(id)
            .is_some_and(|current| Arc::ptr_eq(current, runtime));
        if !same_runtime {
            return false;
        }
        let saved = self.saved.read_snapshot();
        saved
            .conversations
            .get(id)
            .filter(|c| {
                c.can_accept_runtime_write()
                    && c.native_id == runtime.native_session_id
                    && c.active_turn_id.as_deref() == Some(turn_id)
            })
            .and_then(|c| c.turns.iter().find(|t| t["id"] == turn_id))
            .is_some_and(|turn| {
                let tr = TurnRef::new(turn);
                !tr.stop_requested()
                    && !tr.prompt_error().is_some_and(Value::is_object)
                    && tr.pending_prompts() > 0
            })
    }

    /// 统一采用固定锁序 `turn_steering_promoters -> current.targets` 原子判断是否清空退出，
    /// 彻底消除后台晋升器退出与 `register_steering_promotion` 并发写入新引导之间的 TOCTOU 竞态。
    fn try_finish_promoter_if_empty(&self, turn_id: &str, wake: &Arc<tokio::sync::Notify>) -> bool {
        let mut map = self
            .turn_steering_promoters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(current) = map.get(turn_id) else {
            return true;
        };
        if !Arc::ptr_eq(&current.wake, wake) {
            return true;
        }
        let is_empty = current
            .targets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty();
        if is_empty {
            map.remove(turn_id);
            true
        } else {
            false
        }
    }

    fn remove_promoter_if_same(&self, turn_id: &str, wake: &Arc<tokio::sync::Notify>) {
        let mut map = self
            .turn_steering_promoters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if map
            .get(turn_id)
            .is_some_and(|current| Arc::ptr_eq(&current.wake, wake))
        {
            map.remove(turn_id);
        }
    }

    async fn run_steering_promotion_step(
        &self,
        turn_id: &str,
        promoter: &TurnSteeringPromoter,
        cursor: &mut input_receipt::Cursor,
    ) -> PromotionStepOutcome {
        let runtime_alive = promoter.runtime.client.is_live()
            && self
                .runtimes
                .lock()
                .await
                .get(&promoter.thread_id)
                .is_some_and(|current| Arc::ptr_eq(current, &promoter.runtime));
        if !runtime_alive {
            self.remove_promoter_if_same(turn_id, &promoter.wake);
            return PromotionStepOutcome::Done;
        }
        // 统一在持有 turn_steering_promoters 锁内读取 published 快照并原子剪枝：
        // confirm_steering_message 严格先于 register_steering_promotion 发布快照，
        // 锁内读取快照可保证任何已入表的新引导必然可见于 live_pending_ids，杜绝误剪并发新注册目标。
        let snapshot_targets = {
            let mut map = self
                .turn_steering_promoters
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(current) = map.get(turn_id) else {
                return PromotionStepOutcome::Done;
            };
            if !Arc::ptr_eq(&current.wake, &promoter.wake) {
                return PromotionStepOutcome::Done;
            }
            let live_pending_ids: Option<HashSet<String>> = {
                let saved = self.saved.read_snapshot();
                saved
                    .conversations
                    .get(&promoter.thread_id)
                    .filter(|c| {
                        c.can_accept_runtime_write()
                            && c.native_id == promoter.native_id
                            && c.active_turn_id.as_deref() == Some(turn_id)
                    })
                    .and_then(|c| c.turns.iter().find(|t| t["id"] == turn_id))
                    .map(|turn| {
                        turn["items"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|item| {
                                item["type"] == "userMessage" && item["pendingSteering"] == true
                            })
                            .filter_map(|item| item["id"].as_str().map(str::to_owned))
                            .collect()
                    })
            };
            let Some(live_pending_ids) = live_pending_ids else {
                map.remove(turn_id);
                return PromotionStepOutcome::Done;
            };
            let mut guard = current.targets.lock().unwrap_or_else(|e| e.into_inner());
            guard.retain(|t| live_pending_ids.contains(&t.item_id));
            if guard.is_empty() {
                drop(guard);
                map.remove(turn_id);
                return PromotionStepOutcome::Done;
            }
            guard.clone()
        };
        let mut local_cursor = cursor.clone();
        let Ok((next_cursor, scan)) = tokio::task::spawn_blocking(move || {
            let result = local_cursor.inspect_steering_promotion(&snapshot_targets);
            (local_cursor, result)
        })
        .await
        else {
            self.remove_promoter_if_same(turn_id, &promoter.wake);
            return PromotionStepOutcome::Done;
        };
        *cursor = next_cursor;
        match scan {
            input_receipt::PromotionScan::Matched(matched_ids) => {
                self.promote_pending_steering_items(
                    &promoter.thread_id,
                    turn_id,
                    &promoter.native_id,
                    &matched_ids,
                )
                .await;
                let mut map = self
                    .turn_steering_promoters
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let Some(current) = map.get(turn_id) else {
                    return PromotionStepOutcome::Done;
                };
                if !Arc::ptr_eq(&current.wake, &promoter.wake) {
                    return PromotionStepOutcome::Done;
                }
                let empty_after = {
                    let mut guard = current.targets.lock().unwrap_or_else(|e| e.into_inner());
                    guard.retain(|t| !matched_ids.iter().any(|id| id == &t.item_id));
                    guard.is_empty()
                };
                if empty_after {
                    map.remove(turn_id);
                    PromotionStepOutcome::Done
                } else {
                    PromotionStepOutcome::MatchedContinue
                }
            }
            input_receipt::PromotionScan::Pending => PromotionStepOutcome::Pending,
            input_receipt::PromotionScan::Stop => {
                self.remove_promoter_if_same(turn_id, &promoter.wake);
                PromotionStepOutcome::Done
            }
        }
    }

    fn collect_unregistered_earlier_pending_targets(
        &self,
        thread_id: &str,
        turn_id: &str,
        current_item_id: &str,
        existing_targets: &[input_receipt::PendingSteeringTarget],
    ) -> Vec<input_receipt::PendingSteeringTarget> {
        let saved = self.saved.read_snapshot();
        let Some(turn) = saved
            .conversations
            .get(thread_id)
            .and_then(|c| c.turns.iter().find(|t| t["id"] == turn_id))
        else {
            return Vec::new();
        };
        let Some(items) = turn["items"].as_array() else {
            return Vec::new();
        };
        let mut earlier = Vec::new();
        for item in items {
            let Some(item_id) = item["id"].as_str() else {
                continue;
            };
            if item_id == current_item_id {
                break;
            }
            if item["pendingSteering"] != true || item["type"] != "userMessage" {
                continue;
            }
            if existing_targets.iter().any(|t| t.item_id == item_id) {
                continue;
            }
            let dispatched_at = item["sentAtMs"].as_u64().unwrap_or_else(now_ms);
            earlier.push(input_receipt::PendingSteeringTarget {
                item_id: item_id.to_owned(),
                matcher: input_receipt::fallback_promotion_matcher_for_item(item),
                dispatched_at,
            });
        }
        earlier
    }

    fn register_steering_promotion(
        self: &Arc<Self>,
        thread_id: &str,
        turn_id: &str,
        runtime: &Arc<ActiveRuntime>,
        cursor: Option<input_receipt::Cursor>,
        target: input_receipt::PendingSteeringTarget,
    ) {
        // 在持有 turn_steering_promoters 锁内结合无锁只读快照收集尚未注册的前序待生效引导，
        // 避免无锁空窗中把刚由前序 promoter 晋升完毕的条目当作幽灵 Fallback 重新加入。
        let mut map = self
            .turn_steering_promoters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get(turn_id) {
            let mut targets = existing.targets.lock().unwrap_or_else(|e| e.into_inner());
            let earlier_fallback = self.collect_unregistered_earlier_pending_targets(
                thread_id,
                turn_id,
                &target.item_id,
                &targets,
            );
            for prior in earlier_fallback {
                if !targets.iter().any(|t| t.item_id == prior.item_id) {
                    targets.push(prior);
                }
            }
            if !targets.iter().any(|t| t.item_id == target.item_id) {
                targets.push(target);
            }
            existing.wake.notify_waiters();
            return;
        }
        let Some(mut cursor) = cursor else {
            return;
        };
        let mut initial_targets = self.collect_unregistered_earlier_pending_targets(
            thread_id,
            turn_id,
            &target.item_id,
            &[],
        );
        if !initial_targets.iter().any(|t| t.item_id == target.item_id) {
            initial_targets.push(target);
        }
        let wake = Arc::new(tokio::sync::Notify::new());
        let (scan_done_tx, _scan_done_rx) = tokio::sync::watch::channel(0u64);
        let promoter = TurnSteeringPromoter {
            thread_id: thread_id.to_owned(),
            native_id: runtime.native_session_id.clone(),
            runtime: runtime.clone(),
            wake: wake.clone(),
            targets: Arc::new(std::sync::Mutex::new(initial_targets)),
            last_sync_probe_ms: Arc::new(AtomicU64::new(0)),
            urgent_sync: Arc::new(AtomicBool::new(false)),
            scan_req_seq: Arc::new(AtomicU64::new(0)),
            scan_done_tx,
        };
        map.insert(turn_id.to_owned(), promoter.clone());
        drop(map);

        let service = self.clone();
        let active_turn_id = turn_id.to_owned();
        tokio::spawn(async move {
            loop {
                // 在扫盘前预先注册通知句柄并记录当前同步屏障请求号，既防唤醒丢失，
                // 又确保本轮扫盘结束后才推进 scan_done_tx 放行通知泵。
                let notified = promoter.wake.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let req_at_start = promoter.scan_req_seq.load(Ordering::Acquire);

                match service
                    .run_steering_promotion_step(&active_turn_id, &promoter, &mut cursor)
                    .await
                {
                    PromotionStepOutcome::Done => {
                        if service.try_finish_promoter_if_empty(&active_turn_id, &promoter.wake) {
                            promoter.scan_done_tx.send_modify(|done| *done = u64::MAX);
                            break;
                        }
                        // 并发进来了新引导：先放行当前屏障号后立即进入下轮扫盘。
                        promoter.scan_done_tx.send_modify(|done| {
                            if *done < req_at_start {
                                *done = req_at_start;
                            }
                        });
                    }
                    PromotionStepOutcome::MatchedContinue => {
                        // 仍有后续待晋升的连续引导：不提前放行屏障也不 sleep，立刻继续扫完同批落盘行。
                        continue;
                    }
                    PromotionStepOutcome::Pending => {
                        promoter.scan_done_tx.send_modify(|done| {
                            if *done < req_at_start {
                                *done = req_at_start;
                            }
                        });
                        // 若扫盘期间又收到新的同步屏障请求，立刻再扫一轮新盘面而不进入休眠。
                        if promoter.scan_req_seq.load(Ordering::Acquire) > req_at_start {
                            continue;
                        }
                        tokio::select! {
                            _ = &mut notified => {}
                            _ = tokio::time::sleep(STEERING_PROMOTION_POLL_INTERVAL) => {}
                        }
                    }
                }
            }
        });
    }

    async fn promote_pending_steering_items(
        &self,
        thread_id: &str,
        turn_id: &str,
        native_id: &str,
        item_ids: &[String],
    ) {
        if item_ids.is_empty() || self.deletions.confirmed_thread(thread_id) {
            return;
        }
        let mut saved = self.saved.lock().await;
        let Some(c) = saved.conversations.get_mut(thread_id).filter(|c| {
            c.can_accept_runtime_write()
                && c.native_id == native_id
                && c.active_turn_id.as_deref() == Some(turn_id)
        }) else {
            return;
        };
        let Some(turn) = c.turns.find_mut(|t| t["id"] == turn_id) else {
            return;
        };
        let Some(items) = turn["items"].as_array_mut() else {
            return;
        };
        let has_matching_pending = item_ids.iter().any(|target_id| {
            items
                .iter()
                .any(|item| item["id"] == target_id.as_str() && item["pendingSteering"] == true)
        });
        if !has_matching_pending {
            return;
        }
        // 先收尾前序慢步骤仍在 inProgress 的正文/思考项，确保新步骤后续输出严格切分在已晋升的引导气泡下方。
        let timeline_end = projection::timeline_end(items);
        let mut emitted: Vec<Value> =
            projection::close_in_progress_text_items(&mut items[..timeline_end]);
        for target_id in item_ids {
            let Some(pos) = items.iter().position(|item| {
                item["id"] == target_id.as_str() && item["pendingSteering"] == true
            }) else {
                continue;
            };
            let mut promoted = items.remove(pos);
            if let Some(obj) = promoted.as_object_mut() {
                obj.remove("pendingSteering");
            }
            let insert_at = projection::timeline_end(items);
            items.insert(insert_at, promoted.clone());
            emitted.push(promoted);
        }
        if emitted.is_empty() {
            return;
        }
        let native_snapshot = c.native_id.clone();
        let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
        saved.publish_now();
        for item in emitted {
            let clean = decorate_emitted_item(thread_id, &native_snapshot, item);
            self.publish(json!({
                "method": "item/updated",
                "params": { "threadId": thread_id, "turnId": turn_id, "item": clean }
            }));
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn remove_promoted_targets_from_promoter(&self, turn_id: &str, promoted_ids: &[String]) {
        if promoted_ids.is_empty() {
            return;
        }
        let mut map = self
            .turn_steering_promoters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let should_remove = if let Some(promoter) = map.get(turn_id) {
            let mut targets = promoter.targets.lock().unwrap_or_else(|e| e.into_inner());
            targets.retain(|t| !promoted_ids.iter().any(|id| id == &t.item_id));
            let empty = targets.is_empty();
            if empty {
                promoter.wake.notify_waiters();
            }
            empty
        } else {
            false
        };
        if should_remove {
            map.remove(turn_id);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn deliver_steering(
        self: &Arc<Self>,
        id: String,
        runtime: Arc<ActiveRuntime>,
        message: queue::QueuedMessage,
        turn_id: String,
        blocks: Vec<Value>,
        acp_text: Option<String>,
        inline_files: Vec<Value>,
        receipt_prep: SteeringReceiptPrep,
        mut superseded_rx: tokio::sync::watch::Receiver<u64>,
        superseded_before: u64,
        injected_side_boundary: bool,
    ) -> anyhow::Result<Value> {
        let (sender, received) = oneshot::channel();
        let service = self.clone();
        let recovery_id = id.clone();
        let recovery_message = message.id.clone();
        // 用户要求（2026-12-07）ACP 内采用双层状态模型 + 秒级接单（不强杀慢步骤）：
        // 独立任务持有原 RPC，调用方取消等待也不取消原请求或丢失结果；
        // 优先凭转录落盘直认或前序 prompt 正常让位信号秒级确认，避免慢步骤阻塞 15s~10min。
        // 此处到 spawn 之间不得加入 await；该写操作的通道也不能被后台命名的只读查询覆盖。
        crate::execution::transport("antigravity-acp-stdio", "steerQueued", true);
        let timing = crate::send_timing::current();
        tokio::spawn(crate::send_timing::optional_scope(timing, async move {
            let (written, write_observed) = oneshot::channel();
            let dispatched_at = now_ms();
            let prompt = runtime.client.session_prompt_observing_write(
                &runtime.native_session_id,
                blocks,
                Some(written),
            );
            tokio::pin!(prompt);
            let SteeringReceiptPrep {
                verify_proof,
                promotion_cursor,
                promotion_matcher,
            } = receipt_prep;
            let mut promotion_cursor = promotion_cursor;
            let mut promotion_matcher = Some(promotion_matcher);
            let early_ack = async {
                if write_observed.await.is_err() {
                    crate::send_timing::checkpoint(
                        "agy_transcript_rejected",
                        json!({"reason":"write_not_observed"}),
                    );
                    return EarlySteeringAck::None;
                }
                let verify_fut = async {
                    let matched =
                        input_receipt::verify_after_write(verify_proof, dispatched_at, true).await;
                    matched
                        && runtime.client.is_live()
                        && service
                            .runtimes
                            .lock()
                            .await
                            .get(&id)
                            .is_some_and(|current| Arc::ptr_eq(current, &runtime))
                };
                let settle_delay = service.steering_superseded_settle_delay();
                let superseded_fut = wait_superseded_after_settle(
                    &mut superseded_rx,
                    superseded_before,
                    settle_delay,
                    || service.is_valid_superseded_steering_target(&id, &runtime, &turn_id),
                );
                tokio::pin!(verify_fut);
                tokio::pin!(superseded_fut);
                let mut verify_done = false;
                let mut superseded_done = false;
                while !verify_done || !superseded_done {
                    tokio::select! {
                        biased;
                        matched = &mut verify_fut, if !verify_done => {
                            verify_done = true;
                            if matched {
                                return EarlySteeringAck::Transcript;
                            }
                        }
                        superseded = &mut superseded_fut, if !superseded_done => {
                            superseded_done = true;
                            if superseded {
                                return EarlySteeringAck::Superseded;
                            }
                        }
                    }
                }
                EarlySteeringAck::None
            };
            tokio::pin!(early_ack);
            let mut sender = Some(sender);
            let mut accepted = false;
            let reply = match race_prompt_against_early_ack(&mut prompt, &mut early_ack).await {
                SteeringSettleRace::PromptFinished(reply) => reply,
                SteeringSettleRace::EarlyAck(ack) => {
                    match ack {
                        EarlySteeringAck::Transcript => {
                            accepted = true;
                            let result = service
                                .confirm_steering_message_with_boundary(
                                    &id,
                                    &runtime.native_session_id,
                                    &turn_id,
                                    &message,
                                    acp_text.as_deref(),
                                    &inline_files,
                                    SteeringConfirmMode::Direct {
                                        require_active: true,
                                        confirm_by: "transcript_receipt",
                                    },
                                    injected_side_boundary,
                                )
                                .await;
                            if let Err(failure) = &result {
                                service
                                    .steering_delivery_failed(&id, &message.id, failure)
                                    .await;
                            }
                            let _ = sender.take().unwrap().send(result);
                        }
                        EarlySteeringAck::Superseded => {
                            accepted = true;
                            let result = service
                                .confirm_steering_message_with_boundary(
                                    &id,
                                    &runtime.native_session_id,
                                    &turn_id,
                                    &message,
                                    acp_text.as_deref(),
                                    &inline_files,
                                    SteeringConfirmMode::PendingSuperseded,
                                    injected_side_boundary,
                                )
                                .await;
                            match &result {
                                Ok(_) => {
                                    let item_id = format!("{turn_id}-steer-{}", message.id);
                                    if let Some(matcher) = promotion_matcher.take() {
                                        service.register_steering_promotion(
                                            &id,
                                            &turn_id,
                                            &runtime,
                                            promotion_cursor.take(),
                                            input_receipt::PendingSteeringTarget {
                                                item_id,
                                                matcher,
                                                dispatched_at,
                                            },
                                        );
                                    }
                                }
                                Err(failure) => {
                                    service
                                        .steering_delivery_failed(&id, &message.id, failure)
                                        .await;
                                }
                            }
                            let _ = sender.take().unwrap().send(result);
                        }
                        EarlySteeringAck::None => {}
                    }
                    prompt.await
                }
            };
            let steering_session_missing = reply
                .as_ref()
                .err()
                .is_some_and(super::acp::is_session_not_found);
            let finish = if !accepted {
                let (result, finish) = match reply {
                    Ok(value) => {
                        let allow_pending_if_superseded = !value["stopReason"]
                            .as_str()
                            .is_some_and(|s| s.eq_ignore_ascii_case("cancelled"));
                        let res = service
                            .confirm_steering_message_with_boundary(
                                &id,
                                &runtime.native_session_id,
                                &turn_id,
                                &message,
                                acp_text.as_deref(),
                                &inline_files,
                                SteeringConfirmMode::PromptComplete {
                                    allow_pending_if_superseded,
                                },
                                injected_side_boundary,
                            )
                            .await;
                        if res
                            .as_ref()
                            .is_ok_and(|body| body["pendingSteering"] == true)
                            && let Some(matcher) = promotion_matcher.take()
                        {
                            let item_id = format!("{turn_id}-steer-{}", message.id);
                            service.register_steering_promotion(
                                &id,
                                &turn_id,
                                &runtime,
                                promotion_cursor.take(),
                                input_receipt::PendingSteeringTarget {
                                    item_id,
                                    matcher,
                                    dispatched_at,
                                },
                            );
                        }
                        (res, Ok(value))
                    }
                    Err(failure) => (Err(failure), Ok(json!({}))),
                };
                if let Err(failure) = &result {
                    service
                        .steering_delivery_failed(&id, &message.id, failure)
                        .await;
                }
                let _ = sender.take().unwrap().send(result);
                finish
            } else {
                reply
            };
            // 已接收后的原生失败属于执行失败，保留已展示输入并交给原轮次汇总；
            // 尚未接收就被拒绝时，只处理本条引导，不能把仍在执行的原任务标为失败。
            // 若主 prompt 或本条引导任一命中 -32002 且本调用为最后一笔收尾，则在轮次空闲后摘除失效运行时。
            let should_evict = service
                .finish_turn_checking_missing_session(
                    &id,
                    &turn_id,
                    finish,
                    steering_session_missing,
                )
                .await;
            if should_evict {
                service
                    .evict_stale_runtime_on_missing_session(&id, &runtime)
                    .await;
            }
        }));
        let result = match {
            let _stage = crate::send_timing::stage("agyWaitConfirmationMs");
            received.await
        } {
            Ok(result) => result,
            Err(_) => {
                let mut failure = ApiError::new(503, "引导请求结果待核对，未自动重发");
                failure.outcome_unknown = true;
                let failure = anyhow::Error::from(failure);
                self.steering_delivery_failed(&recovery_id, &recovery_message, &failure)
                    .await;
                Err(failure)
            }
        };
        crate::execution::transport("antigravity-acp-stdio", "steerQueued", true);
        result
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) async fn confirm_steering_message(
        &self,
        id: &str,
        native_id: &str,
        turn_id: &str,
        message: &queue::QueuedMessage,
        mode: SteeringConfirmMode,
    ) -> anyhow::Result<Value> {
        let prompt = message.payload["prompt"].as_str();
        self.confirm_steering_message_with_boundary(
            id,
            native_id,
            turn_id,
            message,
            prompt,
            &[],
            mode,
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn confirm_steering_message_with_boundary(
        &self,
        id: &str,
        native_id: &str,
        turn_id: &str,
        message: &queue::QueuedMessage,
        acp_text: Option<&str>,
        inline_files: &[Value],
        mode: SteeringConfirmMode,
        injected_side_boundary: bool,
    ) -> anyhow::Result<Value> {
        let require_active = match mode {
            SteeringConfirmMode::Direct { require_active, .. } => require_active,
            SteeringConfirmMode::PendingSuperseded => true,
            SteeringConfirmMode::PromptComplete { .. } => false,
        };
        let failure = |text: &str| {
            let mut error = ApiError::new(503, text);
            error.outcome_unknown = true;
            anyhow::Error::from(error)
        };
        let content =
            projection::build_user_message_content(acp_text, &message.payload, inline_files);
        let item_id = format!("{turn_id}-steer-{}", message.id);
        let mut item = json!({"id":item_id,"clientId":message.id,"type":"userMessage",
            "content":content,"sentAtMs":message.created_at,
            // 引导消息不属于单条原始用户末轮，保持不可编辑（仅空闲末轮原始用户消息允许经 `/rewind` 编辑）。
            "messageMetadata":{"turnId":turn_id,"messageId":item_id,"editable":false}});
        let (inserted, pending_steering, confirm_by, extra_emitted, promoted_ids, native_snapshot) = {
            let mut saved = {
                let _stage = crate::send_timing::stage("agyConfirmationLockWaitMs");
                self.saved.lock().await
            };
            let c = saved
                .conversations
                .get_mut(id)
                .filter(|c| c.can_accept_runtime_write() && c.native_id == native_id)
                .ok_or_else(|| failure("引导所属原生会话已变化，送达结果待核对"))?;
            if require_active && c.active_turn_id.as_deref() != Some(turn_id) {
                return Err(failure("引导所属轮次已变化，送达结果待核对"));
            }
            let turn_is_active = c.active_turn_id.as_deref() == Some(turn_id);
            let turn = c
                .turns
                .find_mut(|turn| turn["id"] == turn_id)
                .ok_or_else(|| failure("引导所属轮次已不存在，送达结果待核对"))?;
            let pending_steering = match mode {
                SteeringConfirmMode::Direct { .. } => false,
                SteeringConfirmMode::PendingSuperseded => true,
                SteeringConfirmMode::PromptComplete {
                    allow_pending_if_superseded,
                } => {
                    let tr = TurnRef::new(turn);
                    allow_pending_if_superseded
                        && turn_is_active
                        && !tr.stop_requested()
                        && !tr.prompt_error().is_some_and(Value::is_object)
                        && tr.pending_prompts() > 1
                }
            };
            let confirm_by = match mode {
                SteeringConfirmMode::Direct { confirm_by, .. } => confirm_by,
                SteeringConfirmMode::PendingSuperseded => "prompt_superseded",
                SteeringConfirmMode::PromptComplete { .. } => {
                    if pending_steering {
                        "prompt_superseded"
                    } else {
                        "prompt_complete"
                    }
                }
            };
            crate::send_timing::set_confirm_by(confirm_by);
            crate::send_timing::checkpoint(
                "agy_confirmation_evidence",
                json!({"confirmBy":confirm_by,"pendingSteering":pending_steering}),
            );
            if pending_steering {
                // 用户要求（2026-12-07）：双层状态模型下，已由 agy 接单但当前慢步骤尚未结束的引导消息
                // 以 pendingSteering: true 置于正文底部待生效层，不打断慢步骤，待原生转录落盘后原地晋升。
                item["pendingSteering"] = json!(true);
            }
            let items = turn["items"]
                .as_array_mut()
                .ok_or_else(|| failure("引导正文状态无效，送达结果待核对"))?;
            let inserted = !items
                .iter()
                .any(|item| item["id"] == item_id && item["clientId"] == message.id);
            let mut extra_emitted: Vec<Value> = Vec::new();
            let mut promoted_ids: Vec<String> = Vec::new();
            if inserted {
                if pending_steering {
                    items.push(item.clone());
                } else {
                    // 彻底废除派发时刻静态 `position` 下标：统一在确认时刻按实时时间线尾部落位。
                    // 先收尾前序进行中正文/思考项，并按 FIFO 顺序将更早尚未晋升的 `pendingSteering` 条目一并转正，
                    // 既保住 `pendingSteering` 仅存于尾部的双层时间线不变量，也杜绝后续引导倒序插在前序引导之前。
                    let timeline_end = projection::timeline_end(items);
                    extra_emitted.extend(projection::close_in_progress_text_items(
                        &mut items[..timeline_end],
                    ));
                    for existing in &mut items[timeline_end..] {
                        if existing["pendingSteering"] == true {
                            if let Some(obj) = existing.as_object_mut() {
                                obj.remove("pendingSteering");
                            }
                            if let Some(eid) = existing["id"].as_str() {
                                promoted_ids.push(eid.to_owned());
                            }
                            extra_emitted.push(existing.clone());
                        }
                    }
                    items.push(item.clone());
                }
            }
            if TurnRef::new(turn).side_boundary_steering_id() == Some(message.id.as_str()) {
                TurnMut::new(turn).clear_side_boundary_steering_id();
            }
            c.remote_queue.confirm_sent(&message.id);
            if injected_side_boundary && let Some(side) = c.side.as_mut() {
                side.boundary_injected = true;
            }
            let native_snapshot = c.native_id.clone();
            {
                let _stage = crate::send_timing::stage("agyConfirmationPersistMs");
                let persisted = self.persist_locked(&mut saved, Some(id)).await;
                crate::send_timing::checkpoint(
                    "agy_confirmation_saved",
                    json!({"ok":persisted.is_ok()}),
                );
                persisted.map_err(|err| failure(&format!("引导已接收，但回执保存失败：{err}")))?;
            }
            saved.publish_now();
            (
                inserted,
                pending_steering,
                confirm_by,
                extra_emitted,
                promoted_ids,
                native_snapshot,
            )
        };
        if !promoted_ids.is_empty() {
            self.remove_promoted_targets_from_promoter(turn_id, &promoted_ids);
        }
        for updated_item in extra_emitted {
            let clean = decorate_emitted_item(id, &native_snapshot, updated_item);
            self.publish(json!({"method":"item/updated","params":{"threadId":id,"turnId":turn_id,"item":clean}}));
        }
        if inserted {
            let clean = super::turn_sync::sanitize_emitted_item(item);
            self.publish(json!({"method":"item/updated","params":{"threadId":id,"turnId":turn_id,"item":clean}}));
            if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
                controller.engines.conversation_naming().accepted_existing(id, &message.payload,
                    &json!({"ok":true,"threadId":id,"clientUserMessageId":message.id,"confirmed":true,"deliveryState":"accepted"}));
            }
        }
        self.queue_changed(id).await;
        crate::send_timing::checkpoint("agy_delivery_confirmed", json!({"confirmBy":confirm_by}));
        let mut response = json!({
            "ok": true,
            "threadId": id,
            "turnId": turn_id,
            "steered": true,
            "messageId": message.id,
            "clientUserMessageId": message.id,
            "confirmed": true,
            "deliveryState": "accepted",
            "executionTransport": "antigravity-acp-stdio"
        });
        if pending_steering {
            response["pendingSteering"] = json!(true);
        }
        Ok(response)
    }

    pub(super) async fn steering_delivery_failed(
        &self,
        id: &str,
        message_id: &str,
        failure: &anyhow::Error,
    ) {
        let unknown = failure
            .downcast_ref::<ApiError>()
            .is_some_and(|error| error.outcome_unknown);
        let mut saved = self.saved.lock().await;
        let updated = if let Some(c) = saved
            .conversations
            .get_mut(id)
            .filter(|c| c.can_accept_runtime_write())
        {
            c.remote_queue
                .delivery_failed(message_id, unknown, &failure.to_string());
            let mut released_boundary = false;
            if !unknown {
                // 明确送达失败（原生未受理）：释放该引导持有的在途分界占位，允许重试或后续消息补发分界；
                // outcome_unknown 时可能已被原生落盘，保留占位防止重发双分界。
                for turn in &mut c.turns {
                    if TurnRef::new(turn).side_boundary_steering_id() == Some(message_id) {
                        TurnMut::new(turn).clear_side_boundary_steering_id();
                        released_boundary = true;
                    }
                }
            }
            let _ = self
                .persist_locked(&mut saved, released_boundary.then_some(id))
                .await;
            true
        } else {
            false
        };
        drop(saved);
        if updated {
            self.queue_changed(id).await;
        }
    }
}

#[cfg(test)]
mod tests;
