//! 引导送达与执行完成分开确认；支持原生转录落盘直认与前序 prompt 让位秒级接单（双层状态模型），不把管道写入当成送达。
use super::*;

/// 前序 `session/prompt` 正常让位返回 `end_turn` 后的防误判稳定观察窗（25ms）：
/// 正常 `FinishSteer` 时本条引导已写入上游并阻塞等待整轮；若恰逢旧轮自然结束且本条引导被原生立即拒绝，
/// 外层 `biased select!` 会在该窗口内优先捕获 `prompt` 错误，绝不误判为接单。
const STEERING_SUPERSEDED_SETTLE_DELAY: Duration = Duration::from_millis(25);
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
    PromptComplete {
        allow_pending_if_superseded: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EarlySteeringAck {
    Transcript,
    Superseded,
    None,
}

async fn wait_prompt_superseded(
    rx: &mut tokio::sync::watch::Receiver<u64>,
    baseline: u64,
) -> bool {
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

impl Antigravity {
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
                        .chain(turn.get("_pendingUserItem"))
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
                    let image_count = parts
                        .iter()
                        .filter(|p| matches!(p["type"].as_str(), Some("image" | "localImage")))
                        .count();
                    input_receipt::InitialTurnInput { text, image_count }
                });
            cur.allow_skip_initial_turn_user_once(initial_input);
        }
        let verify_proof = match (&cursor, exact_expected) {
            (Some(c), Some(expected)) if !c.is_uninitialized_empty() => {
                Some((c.clone(), expected))
            }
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
                turn["_stopRequested"] != true
                    && !turn["_promptError"].is_object()
                    && turn["_pendingPrompts"].as_u64().unwrap_or(0) > 0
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
        let Some(turn) = c.turns.iter_mut().find(|t| t["id"] == turn_id) else {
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
        let mut emitted: Vec<Value> = projection::close_in_progress_text_items(&mut items[..timeline_end]);
        for target_id in item_ids {
            let Some(pos) = items
                .iter()
                .position(|item| item["id"] == target_id.as_str() && item["pendingSteering"] == true)
            else {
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

    pub(super) async fn deliver_steering(
        self: &Arc<Self>,
        id: String,
        runtime: Arc<ActiveRuntime>,
        message: queue::QueuedMessage,
        turn_id: String,
        blocks: Vec<Value>,
        receipt_prep: SteeringReceiptPrep,
        mut superseded_rx: tokio::sync::watch::Receiver<u64>,
        superseded_before: u64,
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
                        input_receipt::verify_after_write(verify_proof, dispatched_at, true)
                            .await;
                    matched
                        && runtime.client.is_live()
                        && service
                            .runtimes
                            .lock()
                            .await
                            .get(&id)
                            .is_some_and(|current| Arc::ptr_eq(current, &runtime))
                };
                let superseded_fut = async {
                    if !wait_prompt_superseded(&mut superseded_rx, superseded_before).await {
                        return false;
                    }
                    // 防误判微窗：若旧轮恰逢自然结束且本条引导被原生立即拒绝，外层 biased select 会先捕获 prompt 报错。
                    tokio::time::sleep(STEERING_SUPERSEDED_SETTLE_DELAY).await;
                    service
                        .is_valid_superseded_steering_target(&id, &runtime, &turn_id)
                        .await
                };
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
            let reply = tokio::select! {
                biased;
                reply = &mut prompt => reply,
                ack = &mut early_ack => {
                    match ack {
                        EarlySteeringAck::Transcript => {
                            accepted = true;
                            let result = service
                                .confirm_steering_message(
                                    &id,
                                    &runtime.native_session_id,
                                    &turn_id,
                                    &message,
                                    SteeringConfirmMode::Direct {
                                        require_active: true,
                                        confirm_by: "transcript_receipt",
                                    },
                                )
                                .await;
                            if let Err(failure) = &result {
                                service.steering_delivery_failed(&id, &message.id, failure).await;
                            }
                            let _ = sender.take().unwrap().send(result);
                        }
                        EarlySteeringAck::Superseded => {
                            accepted = true;
                            let result = service
                                .confirm_steering_message(
                                    &id,
                                    &runtime.native_session_id,
                                    &turn_id,
                                    &message,
                                    SteeringConfirmMode::PendingSuperseded,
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
                                    service.steering_delivery_failed(&id, &message.id, failure).await;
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
                            .confirm_steering_message(
                                &id,
                                &runtime.native_session_id,
                                &turn_id,
                                &message,
                                SteeringConfirmMode::PromptComplete {
                                    allow_pending_if_superseded,
                                },
                            )
                            .await;
                        if res.as_ref().is_ok_and(|body| body["pendingSteering"] == true)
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
                .finish_turn_checking_missing_session(&id, &turn_id, finish, steering_session_missing)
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

    pub(super) async fn confirm_steering_message(
        &self,
        id: &str,
        native_id: &str,
        turn_id: &str,
        message: &queue::QueuedMessage,
        mode: SteeringConfirmMode,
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
        let mut content = Vec::new();
        if let Some(text) = message.payload["prompt"].as_str() {
            content.push(json!({"type":"text","text":text}));
        }
        for image in message.payload["images"].as_array().into_iter().flatten() {
            if let Some(path) = image["localPath"].as_str() {
                content.push(json!({"type":"localImage","path":path}));
            } else if let Some(url) = image["dataUrl"].as_str() {
                content.push(json!({"type":"image","url":url}));
            }
        }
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
                .iter_mut()
                .find(|turn| turn["id"] == turn_id)
                .ok_or_else(|| failure("引导所属轮次已不存在，送达结果待核对"))?;
            let pending_steering = match mode {
                SteeringConfirmMode::Direct { .. } => false,
                SteeringConfirmMode::PendingSuperseded => true,
                SteeringConfirmMode::PromptComplete {
                    allow_pending_if_superseded,
                } => {
                    allow_pending_if_superseded
                        && turn_is_active
                        && turn["_stopRequested"] != true
                        && !turn["_promptError"].is_object()
                        && turn["_pendingPrompts"].as_u64().unwrap_or(0) > 1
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
            c.remote_queue.confirm_sent(&message.id);
            let native_snapshot = c.native_id.clone();
            {
                let _stage = crate::send_timing::stage("agyConfirmationPersistMs");
                let persisted = self.persist_locked(&mut saved, Some(id)).await;
                crate::send_timing::checkpoint("agy_confirmation_saved", json!({"ok":persisted.is_ok()}));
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
            self.publish(json!({"method":"item/updated","params":{"threadId":id,"turnId":turn_id,"item":item}}));
            if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
                controller.conversation_naming.accepted_existing(id, &message.payload,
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

    pub(super) async fn steering_delivery_failed(&self, id: &str, message_id: &str, failure: &anyhow::Error) {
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
            let _ = self.persist_locked(&mut saved, None).await;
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
mod tests {
    use super::super::tests::{AUDIT_ACTION_TIMEOUT, audit_fixture};
    use super::*;

    fn diagnostic_scope() -> (tempfile::TempDir, crate::diagnostic_log::TestDiagnosticLogGuard) {
        let directory = tempfile::tempdir().unwrap();
        // 本组非日志断言用例同样会产生日志，全部持同一守卫，避免并发写入其他测试的全局落点。
        let guard = crate::diagnostic_log::test_log_guard(directory.path().join("steering.jsonl"));
        (directory, guard)
    }

    const SCRIPT: &str = r#"
        function receive(p) {
            const model={step_index:++globalThis.step,source:'MODEL',type:'GENERIC',status:'DONE'};
            const user={step_index:++globalThis.step,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',
                created_at:new Date().toISOString(),content:'<USER_REQUEST>\n'+p.params.prompt[0].text+'\n</USER_REQUEST>'};
            require('fs').appendFileSync(globalThis.receiptPath,JSON.stringify(model)+'\n'+JSON.stringify(user)+'\n');
        }
        if(q.method==='fixture/path') {
            globalThis.receiptPath=q.params.path;globalThis.automatic=q.params.automatic;
            globalThis.step=5;globalThis.prompts=[];
        }
        if(q.method==='session/prompt') {
            globalThis.prompts.push(q);
            if(globalThis.finishNext) {
                globalThis.finishNext=false;
                console.log(JSON.stringify({id:q.id,result:{stopReason:'end_turn'}}));
                return;
            }
            if(globalThis.automatic)receive(q);
            return;
        }
        if(q.method==='fixture/finishNext')globalThis.finishNext=true;
        if(q.method==='fixture/accept')receive(globalThis.prompts[0]);
        if(q.method==='fixture/output')console.log(JSON.stringify({method:'session/update',params:{sessionId:'audit',
            update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'原任务输出'}}}}));
        if(q.method==='fixture/finish') {
            const p=globalThis.prompts.shift();
            console.log(JSON.stringify(q.params.failure?{id:p.id,error:{code:-32603,message:'late native failure'}}
                :{id:p.id,result:{stopReason:'end_turn'}}));
        }
        console.log(JSON.stringify({id:q.id,result:{pending:(globalThis.prompts||[]).length}}));
    "#;

    async fn fixture(
        automatic: bool,
    ) -> (
        tempfile::TempDir,
        Arc<Antigravity>,
        HarnessAuthorization,
        Arc<ActiveRuntime>,
        PathBuf,
    ) {
        let (dir, service, auth, runtime) = audit_fixture(SCRIPT, true, true).await;
        let path = dir
            .path()
            .join("antigravity-cli/brain/audit/.system_generated/logs/transcript_full.jsonl");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n").unwrap();
        runtime
            .client
            .request_with_timeout(
                "fixture/path",
                json!({"path":path,"automatic":automatic}),
                Some(AUDIT_ACTION_TIMEOUT),
            )
            .await
            .unwrap();
        service
            .saved
            .lock()
            .await
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .remote_queue
            .enqueue(
                json!({"clientUserMessageId":"queued-1","prompt":"引导内容"}),
                now_ms(),
            );
        (dir, service, auth, runtime, path)
    }

    async fn pending(runtime: &ActiveRuntime) {
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                let result = runtime
                    .client
                    .request_with_timeout("fixture/status", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                    .await
                    .unwrap();
                if result["pending"] == 1 {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    fn send(
        service: &Arc<Antigravity>,
        auth: &HarnessAuthorization,
    ) -> tokio::task::JoinHandle<anyhow::Result<Value>> {
        let service = service.clone();
        let auth = auth.clone();
        let timing = crate::send_timing::current();
        tokio::spawn(crate::send_timing::optional_scope(timing, async move {
            service
                .command(
                    "steerQueued",
                    &json!({"threadId":"antigravity-audit","messageId":"queued-1"}),
                    &auth,
                )
                .await
        }))
    }

    async fn finish(service: &Antigravity, runtime: &ActiveRuntime, failure: bool) {
        service
            .finish_turn(
                "antigravity-audit",
                "turn-1",
                Ok(json!({"stopReason":"end_turn"})),
            )
            .await;
        assert!(
            service
                .conversation("antigravity-audit")
                .await
                .unwrap()
                .active(),
            "原 prompt 返回后，引导的执行尚未结束，不能提前清空执行状态"
        );
        runtime
            .client
            .request_with_timeout(
                "fixture/finish",
                json!({"failure":failure}),
                Some(AUDIT_ACTION_TIMEOUT),
            )
            .await
            .unwrap();
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while service
                .conversation("antigravity-audit")
                .await
                .unwrap()
                .active()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn steering_ack_returns_on_native_input_and_preserves_later_execution_outcome() {
        let (_logs, mut log_guard) = diagnostic_scope();
        for failed in [false, true] {
            let (dir, service, auth, runtime, _) = fixture(true).await;
            let log_path = dir.path().join("steering-timing.jsonl");
            log_guard.set_path(log_path.clone());
            let timing = crate::send_timing::Collector::new(
                "req-steering-timing".into(), "steerQueued".into(), "test-device".into(), true,
                &json!({"threadId":"antigravity-audit","messageId":"queued-1"}), Instant::now());
            let result = crate::send_timing::scope(timing.clone(), async {
                tokio::time::timeout(AUDIT_ACTION_TIMEOUT, send(&service, &auth)).await
            })
                .await
                .expect("原生已接收，引导不应等整轮结束")
                .unwrap()
                .unwrap();
            timing.absorb_response("completed", Some(&result), None);
            timing.emit();
            let before_finish = std::fs::read_to_string(&log_path).unwrap();
            assert!(before_finish.contains("agy_prompt_written"));
            assert!(before_finish.contains("agy_transcript_changed"));
            assert!(before_finish.contains("agy_transcript_matched"));
            assert!(before_finish.contains("agy_confirmation_saved"));
            assert!(!before_finish.contains("agy_prompt_completed"), "收到引导不等于原 RPC 结束");
            assert!(!before_finish.contains("引导内容"), "诊断不得包含消息正文");
            assert_eq!(result["deliveryState"], "accepted");
            assert_eq!(result["executionTransport"], "antigravity-acp-stdio");
            let current = service.conversation("antigravity-audit").await.unwrap();
            assert!(current.active());
            assert_eq!(current.turns[0]["_pendingPrompts"], 2);
            assert!(current.remote_queue.messages.is_empty());
            assert_eq!(current.turns[0]["items"].as_array().unwrap().len(), 1);
            let restored = Antigravity::new(dir.path()).unwrap();
            let state = restored
                .queue_send_state(
                    &json!({"threadId":"antigravity-audit","clientUserMessageId":"queued-1"}),
                )
                .await
                .unwrap();
            assert_eq!(state["deliveryState"], "accepted", "接收确认须能跨重启恢复");
            finish(&service, &runtime, failed).await;
            let after_finish = std::fs::read_to_string(&log_path).unwrap();
            let records: Vec<Value> = after_finish.lines().filter_map(|line| serde_json::from_str(line).ok()).collect();
            let complete = records.iter().find(|row| row["event"] == "send_timing.checkpoint"
                && row["detail"]["phase"] == "agy_prompt_completed").expect("原 RPC 结束仍保留原请求关联");
            assert_eq!(complete["detail"]["requestId"], "req-steering-timing");
            assert_eq!(complete["detail"]["ok"], !failed);
            let backend = records.iter().find(|row| row["event"] == "send_timing.backend").unwrap();
            assert_eq!(backend["detail"]["confirmBy"], "transcript_receipt");
            assert_eq!(backend["detail"]["messageId"], "queued-1");
            assert!(backend["detail"]["stages"]["agyTranscriptReadMs"].is_u64());
            let current = service.conversation("antigravity-audit").await.unwrap();
            assert_eq!(
                current.turns[0]["status"],
                if failed { "failed" } else { "completed" }
            );
            if failed {
                assert_eq!(
                    current.turns[0]["error"]["nativeMessage"],
                    "late native failure"
                );
            }
            assert_eq!(current.turns[0]["items"].as_array().unwrap().len(), 1);
            assert!(
                current.remote_queue.messages.is_empty(),
                "执行失败不能把已接收引导重新排队"
            );
            runtime.client.close().await;
        }
    }

    #[tokio::test]
    async fn steering_ack_does_not_use_original_output_repeated_text_or_another_user_input() {
        use std::io::Write;
        let (_logs, _log_guard) = diagnostic_scope();
        for case in ["no-record", "repeated", "other-input"] {
            let (_dir, service, auth, runtime, path) = fixture(false).await;
            if case == "repeated" {
                service
                    .saved
                    .lock()
                    .await
                    .conversations
                    .get_mut("antigravity-audit")
                    .unwrap()
                    .turns[0]["items"] = json!([{"id":"old","clientId":"old","type":"userMessage","content":[{"type":"text","text":"引导内容"}]}]);
            }
            let mut sending = send(&service, &auth);
            pending(&runtime).await;
            runtime
                .client
                .request_with_timeout("fixture/output", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                .await
                .unwrap();
            if case == "other-input" {
                let mut file = std::fs::OpenOptions::new()
                    .append(true)
                    .open(&path)
                    .unwrap();
                writeln!(file, "{}", json!({"step_index":6,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE",
                    "created_at":chrono::Utc::now().to_rfc3339(),"content":"<USER_REQUEST>\n另一条输入\n</USER_REQUEST>"})).unwrap();
            }
            if case != "no-record" {
                runtime
                    .client
                    .request_with_timeout("fixture/accept", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                    .await
                    .unwrap();
            }
            assert!(
                tokio::time::timeout(Duration::from_millis(350), &mut sending)
                    .await
                    .is_err(),
                "{case}"
            );
            let current = service.conversation("antigravity-audit").await.unwrap();
            assert_eq!(current.remote_queue.messages[0].state, "sending");
            assert!(
                !current.turns[0]["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|item| item["clientId"] == "queued-1")
            );
            finish(&service, &runtime, false).await;
            assert_eq!(sending.await.unwrap().unwrap()["deliveryState"], "accepted");
            runtime.client.close().await;
        }
    }

    #[tokio::test]
    async fn steering_ack_survives_cancelled_waiter_without_repeating_the_prompt() {
        let (_logs, _log_guard) = diagnostic_scope();
        let (_dir, service, auth, runtime, _) = fixture(false).await;
        let sending = send(&service, &auth);
        pending(&runtime).await;
        sending.abort();
        let _ = sending.await;
        runtime
            .client
            .request_with_timeout("fixture/accept", json!({}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while !service
                .conversation("antigravity-audit")
                .await
                .unwrap()
                .remote_queue
                .messages
                .is_empty()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let state = service
            .queue_send_state(
                &json!({"threadId":"antigravity-audit","clientUserMessageId":"queued-1"}),
            )
            .await
            .unwrap();
        assert_eq!(state["deliveryState"], "accepted");
        assert_eq!(
            runtime
                .client
                .request_with_timeout("fixture/status", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                .await
                .unwrap()["pending"],
            1
        );
        finish(&service, &runtime, false).await;
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn steering_ack_rejects_a_changed_native_session() {
        let (_logs, _log_guard) = diagnostic_scope();
        let (_dir, service, auth, runtime, _) = fixture(false).await;
        let sending = send(&service, &auth);
        pending(&runtime).await;
        service
            .saved
            .lock()
            .await
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .native_id = "different-native".into();
        runtime
            .client
            .request_with_timeout("fixture/accept", json!({}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        let failure = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, sending)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
        let current = service.conversation("antigravity-audit").await.unwrap();
        assert_eq!(current.remote_queue.messages[0].state, "unknown");
        assert!(current.turns[0]["items"].as_array().unwrap().is_empty());
        finish(&service, &runtime, false).await;
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn steering_ack_idle_fallback_applies_queued_options_without_reopening_the_old_turn() {
        let (_logs, _log_guard) = diagnostic_scope();
        let (_dir, service, _auth, runtime, _) = fixture(false).await;
        let lifecycle = service.lifecycle_gate.read().await;
        let guard = service.lock("antigravity-audit").await.lock_owned().await;
        service
            .finish_turn(
                "antigravity-audit",
                "turn-1",
                Ok(json!({"stopReason":"end_turn"})),
            )
            .await;
        let message = {
            let mut saved = service.saved.lock().await;
            let message = &mut saved
                .conversations
                .get_mut("antigravity-audit")
                .unwrap()
                .remote_queue
                .messages[0];
            message.payload["model"] = json!("new-model");
            message.payload["reasoningEffort"] = json!("low");
            message.payload["permissionMode"] = json!("auto");
            message.clone()
        };
        runtime
            .client
            .request_with_timeout("fixture/finishNext", json!({}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        let result = tokio::time::timeout(
            AUDIT_ACTION_TIMEOUT,
            service.deliver_queued("antigravity-audit", message, true, guard, lifecycle),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(result["deliveryState"], "accepted");
        assert_ne!(result["turnId"], "turn-1");
        assert!(result["steered"].is_null());
        let current = service.conversation("antigravity-audit").await.unwrap();
        assert_eq!(current.model, "new-model");
        assert_eq!(current.effort, "low");
        assert_eq!(current.permission_mode.as_deref(), Some("auto"));
        assert_eq!(current.turns[0]["status"], "completed");
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn steering_ack_storage_failure_keeps_the_queue_protected() {
        let (_logs, _log_guard) = diagnostic_scope();
        let (dir, service, auth, runtime, _) = fixture(false).await;
        let sending = send(&service, &auth);
        pending(&runtime).await;
        let blocked =
            crate::storage::block_domain_for_tests(dir.path(), crate::storage::Domain::Antigravity);
        runtime
            .client
            .request_with_timeout("fixture/accept", json!({}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        let failure = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, sending)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
        assert!(service.storage_failed.load(Ordering::Acquire));
        assert_eq!(
            service
                .conversation("antigravity-audit")
                .await
                .unwrap()
                .remote_queue
                .messages[0]
                .id,
            "queued-1"
        );
        drop(blocked);
        finish(&service, &runtime, false).await;
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn steering_ack_returns_immediately_on_superseded_prompt_and_promotes_when_transcript_flushes() {
        use std::io::Write;
        let (_logs, mut log_guard) = diagnostic_scope();
        let (dir, service, auth, runtime, path) = fixture(false).await;
        let log_path = dir.path().join("superseded-steering.jsonl");
        log_guard.set_path(log_path.clone());

        // 预置慢步骤进行中的思考条目，还原真实慢步骤场景。
        service
            .handle_session_update(
                "antigravity-audit",
                &json!({
                    "sessionUpdate": "agent_thought_chunk",
                    "content": { "type": "text", "text": "慢步骤推理中..." }
                }),
            )
            .await;

        let timing = crate::send_timing::Collector::new(
            "req-steering-superseded".into(),
            "steerQueued".into(),
            "test-device".into(),
            true,
            &json!({"threadId":"antigravity-audit","messageId":"queued-1"}),
            Instant::now(),
        );
        let sending = crate::send_timing::scope(timing.clone(), async { send(&service, &auth) }).await;
        pending(&runtime).await;

        // 模拟官方 agy acp 的 FinishSteer：收到引导 prompt 后，前序 prompt 立即以干净 end_turn 返回，
        // 此时慢步骤尚未结束，transcript_full.jsonl 仍 0 字节增长。
        service
            .finish_turn(
                "antigravity-audit",
                "turn-1",
                Ok(json!({ "stopReason": "end_turn" })),
            )
            .await;

        let result = tokio::time::timeout(Duration::from_secs(2), sending)
            .await
            .expect("前序 prompt 正常让位后应在毫秒级返回，不等待慢步骤 15s/66s")
            .unwrap()
            .unwrap();
        timing.absorb_response("completed", Some(&result), None);
        timing.emit();

        assert_eq!(result["deliveryState"], "accepted");
        assert_eq!(result["pendingSteering"], true);
        let diag = std::fs::read_to_string(&log_path).unwrap();
        assert!(diag.contains("\"confirmBy\":\"prompt_superseded\""));

        let after_ack = service.conversation("antigravity-audit").await.unwrap();
        assert!(after_ack.active());
        assert!(after_ack.remote_queue.messages.is_empty(), "接单后队列必须立刻清空");
        let items = after_ack.turns[0]["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["type"], "reasoning");
        assert_eq!(items[1]["id"], "turn-1-steer-queued-1");
        assert_eq!(items[1]["pendingSteering"], true);

        // 慢步骤继续在引导之后流式吐出长正文与工具调用：必须全部插在 pendingSteering 之前。
        service
            .handle_session_update(
                "antigravity-audit",
                &json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "慢步骤迟到的回复第一段" }
                }),
            )
            .await;
        service
            .handle_session_update(
                "antigravity-audit",
                &json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "，第二段" }
                }),
            )
            .await;
        let mid = service.conversation("antigravity-audit").await.unwrap();
        let mid_items = mid.turns[0]["items"].as_array().unwrap();
        assert_eq!(mid_items.len(), 3);
        assert_eq!(mid_items[0]["type"], "reasoning");
        assert_eq!(mid_items[0]["status"], "completed");
        assert_eq!(mid_items[1]["type"], "agentMessage");
        assert_eq!(mid_items[1]["text"], "慢步骤迟到的回复第一段，第二段");
        assert_eq!(mid_items[1]["status"], "inProgress");
        assert_eq!(mid_items[2]["id"], "turn-1-steer-queued-1");
        assert_eq!(mid_items[2]["pendingSteering"], true);

        // 模拟慢步骤结束落盘（含 >256KB 大 MODEL 记录 + 引导 USER_INPUT）并推送 usage_update 立即唤醒晋升器。
        {
            let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
            let large_model = json!({
                "step_index": 6,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "content": "M".repeat(300 * 1024),
            });
            let user_row = json!({
                "step_index": 7,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": chrono::Utc::now().to_rfc3339(),
                "content": "<USER_REQUEST>\n引导内容\n</USER_REQUEST>",
            });
            writeln!(file, "{large_model}").unwrap();
            writeln!(file, "{user_row}").unwrap();
        }
        service
            .handle_session_update(
                "antigravity-audit",
                &json!({
                    "sessionUpdate": "usage_update",
                    "used": 12000,
                    "size": 1000000,
                    "inputTokens": 10000,
                    "outputTokens": 2000
                }),
            )
            .await;

        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                let c = service.conversation("antigravity-audit").await.unwrap();
                let steer = c.turns[0]["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|i| i["id"] == "turn-1-steer-queued-1")
                    .unwrap();
                if steer.get("pendingSteering").is_none() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .expect("usage_update 唤醒后应在极短时间内原地晋升待生效引导");

        // 晋升时前序慢步骤正文已收尾，随后新步骤的回复必须新建条目并排在引导气泡下方。
        let promoted = service.conversation("antigravity-audit").await.unwrap();
        let promoted_items = promoted.turns[0]["items"].as_array().unwrap();
        assert_eq!(promoted_items[1]["status"], "completed", "晋升前必须先收口前序进行中正文");
        assert_eq!(promoted_items[2]["id"], "turn-1-steer-queued-1");
        assert!(promoted_items[2].get("pendingSteering").is_none());

        service
            .handle_session_update(
                "antigravity-audit",
                &json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "针对引导的新回答" }
                }),
            )
            .await;

        runtime
            .client
            .request_with_timeout("fixture/finish", json!({"failure":false}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while service.conversation("antigravity-audit").await.unwrap().active() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let done = service.conversation("antigravity-audit").await.unwrap();
        assert_eq!(done.turns[0]["status"], "completed");
        let final_items = done.turns[0]["items"].as_array().unwrap();
        assert_eq!(final_items.len(), 4);
        assert_eq!(final_items[0]["type"], "reasoning");
        assert_eq!(final_items[1]["text"], "慢步骤迟到的回复第一段，第二段");
        assert_eq!(final_items[2]["id"], "turn-1-steer-queued-1");
        assert!(final_items[2].get("pendingSteering").is_none());
        assert_eq!(final_items[3]["text"], "针对引导的新回答");
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn steering_superseded_signal_ignores_cancelled_stopped_or_immediate_native_rejection() {
        let (_logs, _log_guard) = diagnostic_scope();

        // 1) 前序返回 cancelled 时不得误判为引导已接单。
        {
            let (_dir, service, auth, runtime, _) = fixture(false).await;
            let mut sending = send(&service, &auth);
            pending(&runtime).await;
            service
                .finish_turn(
                    "antigravity-audit",
                    "turn-1",
                    Ok(json!({ "stopReason": "cancelled" })),
                )
                .await;
            assert!(
                tokio::time::timeout(Duration::from_millis(180), &mut sending)
                    .await
                    .is_err(),
                "前序 cancelled 不得触发 prompt_superseded 秒级确认"
            );
            let current = service.conversation("antigravity-audit").await.unwrap();
            assert_eq!(current.remote_queue.messages[0].state, "sending");
            runtime
                .client
                .request_with_timeout("fixture/finish", json!({"failure":false}), Some(AUDIT_ACTION_TIMEOUT))
                .await
                .unwrap();
            let _ = sending.await;
            runtime.client.close().await;
        }

        // 2) 本轮已标记 _stopRequested 时，即便前序返回 end_turn 也不得误判。
        {
            let (_dir, service, auth, runtime, _) = fixture(false).await;
            let mut sending = send(&service, &auth);
            pending(&runtime).await;
            {
                let mut saved = service.saved.lock().await;
                saved.conversations.get_mut("antigravity-audit").unwrap().turns[0]["_stopRequested"] =
                    json!(true);
            }
            service
                .finish_turn(
                    "antigravity-audit",
                    "turn-1",
                    Ok(json!({ "stopReason": "end_turn" })),
                )
                .await;
            assert!(
                tokio::time::timeout(Duration::from_millis(180), &mut sending)
                    .await
                    .is_err(),
                "已请求停止的轮次不得触发 prompt_superseded"
            );
            runtime
                .client
                .request_with_timeout("fixture/finish", json!({"failure":false}), Some(AUDIT_ACTION_TIMEOUT))
                .await
                .unwrap();
            let _ = sending.await;
            runtime.client.close().await;
        }

        // 3) 25ms 防误判微窗内本条引导被原生拒绝：必须走失败分支而非误判接单。
        {
            let (_dir, service, auth, runtime, _) = fixture(false).await;
            let sending = send(&service, &auth);
            pending(&runtime).await;
            service
                .finish_turn(
                    "antigravity-audit",
                    "turn-1",
                    Ok(json!({ "stopReason": "end_turn" })),
                )
                .await;
            // 紧接着在 25ms 微窗内令本条引导 RPC 返回原生错误。
            runtime
                .client
                .request_with_timeout("fixture/finish", json!({"failure":true}), Some(AUDIT_ACTION_TIMEOUT))
                .await
                .unwrap();
            let outcome = tokio::time::timeout(AUDIT_ACTION_TIMEOUT, sending)
                .await
                .unwrap()
                .unwrap();
            assert!(outcome.is_err(), "微窗内原生拒绝必须准确返回错误而非假成功");
            let current = service.conversation("antigravity-audit").await.unwrap();
            assert_eq!(current.remote_queue.messages.len(), 1, "被拒引导须保留在队列中");
            assert!(
                current.turns[0]["items"].as_array().unwrap().is_empty(),
                "被拒引导不得插入正文"
            );
            runtime.client.close().await;
        }
    }

    #[tokio::test]
    async fn steering_consecutive_pending_steers_stay_deferred_and_promote_in_order() {
        use std::io::Write;
        let (_logs, _log_guard) = diagnostic_scope();
        let (_dir, service, auth, runtime, path) = fixture(false).await;
        // 再排队第二条引导。
        service
            .saved
            .lock()
            .await
            .conversations
            .get_mut("antigravity-audit")
            .unwrap()
            .remote_queue
            .enqueue(
                json!({"clientUserMessageId":"queued-2","prompt":"第二条引导"}),
                now_ms(),
            );

        // 第 1 条引导：主 prompt 让位返回 -> 进入 pendingSteering。
        let sending1 = send(&service, &auth);
        pending(&runtime).await;
        service
            .finish_turn(
                "antigravity-audit",
                "turn-1",
                Ok(json!({ "stopReason": "end_turn" })),
            )
            .await;
        let res1 = tokio::time::timeout(Duration::from_secs(2), sending1)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(res1["pendingSteering"], true);

        // 第 2 条引导：模拟 FinishSteer 顶替第 1 条引导的 prompt 返回 end_turn。
        let service2 = service.clone();
        let auth2 = auth.clone();
        let sending2 = tokio::spawn(async move {
            service2
                .command(
                    "steerQueued",
                    &json!({"threadId":"antigravity-audit","messageId":"queued-2"}),
                    &auth2,
                )
                .await
        });
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                let st = runtime
                    .client
                    .request_with_timeout("fixture/status", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                    .await
                    .unwrap();
                if st["pending"] == 2 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        // 让第 1 条引导的 prompt 返回 end_turn（被第 2 条顶替），第 2 条 prompt 继续在途。
        runtime
            .client
            .request_with_timeout("fixture/finish", json!({"failure":false}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        let res2 = tokio::time::timeout(Duration::from_secs(2), sending2)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(res2["pendingSteering"], true);

        // 此时慢步骤仍未落盘：两条引导都必须保持 pendingSteering: true 且位于慢步骤输出之后。
        service
            .handle_session_update(
                "antigravity-audit",
                &json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "旧慢步骤输出" }
                }),
            )
            .await;
        let mid = service.conversation("antigravity-audit").await.unwrap();
        let mid_items = mid.turns[0]["items"].as_array().unwrap();
        assert_eq!(mid_items.len(), 3);
        assert_eq!(mid_items[0]["text"], "旧慢步骤输出");
        assert_eq!(mid_items[1]["id"], "turn-1-steer-queued-1");
        assert_eq!(mid_items[1]["pendingSteering"], true);
        assert_eq!(mid_items[2]["id"], "turn-1-steer-queued-2");
        assert_eq!(mid_items[2]["pendingSteering"], true);

        // 慢步骤落盘两条引导，后台晋升器按序原地晋升。
        {
            let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(
                file,
                "{}",
                json!({
                    "step_index": 6,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": chrono::Utc::now().to_rfc3339(),
                    "content": "<USER_REQUEST>\n引导内容\n</USER_REQUEST>",
                })
            )
            .unwrap();
            writeln!(
                file,
                "{}",
                json!({
                    "step_index": 7,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": chrono::Utc::now().to_rfc3339(),
                    "content": "<USER_REQUEST>\n第二条引导\n</USER_REQUEST>",
                })
            )
            .unwrap();
        }
        service
            .handle_session_update(
                "antigravity-audit",
                &json!({ "sessionUpdate": "usage_update", "used": 8000, "size": 1000000 }),
            )
            .await;

        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                let c = service.conversation("antigravity-audit").await.unwrap();
                let pending_count = c.turns[0]["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|i| i["pendingSteering"] == true)
                    .count();
                if pending_count == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .expect("连续两条引导应均在落盘后按序原地晋升");

        // 结束第 2 条 prompt 收尾整轮。
        runtime
            .client
            .request_with_timeout("fixture/finish", json!({"failure":false}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while service.conversation("antigravity-audit").await.unwrap().active() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let done = service.conversation("antigravity-audit").await.unwrap();
        let final_items = done.turns[0]["items"].as_array().unwrap();
        assert_eq!(final_items[0]["text"], "旧慢步骤输出");
        assert_eq!(final_items[1]["id"], "turn-1-steer-queued-1");
        assert_eq!(final_items[2]["id"], "turn-1-steer-queued-2");
        assert!(final_items.iter().all(|i| i.get("pendingSteering").is_none()));
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn steering_unmatchable_first_steer_does_not_block_subsequent_steer_and_syncs_before_next_stream() {
        use std::io::Write;
        let (_logs, _log_guard) = diagnostic_scope();
        let (_dir, service, auth, runtime, path) = fixture(false).await;
        // 预置原轮次同文用户消息与慢步骤进行中正文，使第 1 条引导触发 ambiguous_input（verify_proof=None），
        // 再排队第 2 条普通引导，验证前序无严格凭据的引导不会阻断后续引导，且同步晋升屏障严格早于新步骤首帧执行。
        {
            let mut saved = service.saved.lock().await;
            let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
            conv.turns[0]["items"] = json!([
                {"id":"turn-1-user","clientId":"u0","type":"userMessage","content":[{"type":"text","text":"引导内容"}]},
                {"id":"agy-msg-2","type":"agentMessage","status":"inProgress","text":"慢步骤旧回复"}
            ]);
            conv.remote_queue.enqueue(
                json!({"clientUserMessageId":"queued-2","prompt":"第二条精准引导"}),
                now_ms(),
            );
        }

        // 第 1 条引导（与原轮次同文，verify_proof=None，靠 Fallback 晋升）
        let sending1 = send(&service, &auth);
        pending(&runtime).await;
        service
            .finish_turn(
                "antigravity-audit",
                "turn-1",
                Ok(json!({ "stopReason": "end_turn" })),
            )
            .await;
        let res1 = tokio::time::timeout(Duration::from_secs(2), sending1)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(res1["pendingSteering"], true);

        // 第 2 条引导（普通文本，verify_proof=Some）
        let service2 = service.clone();
        let auth2 = auth.clone();
        let sending2 = tokio::spawn(async move {
            service2
                .command(
                    "steerQueued",
                    &json!({"threadId":"antigravity-audit","messageId":"queued-2"}),
                    &auth2,
                )
                .await
        });
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                let st = runtime
                    .client
                    .request_with_timeout("fixture/status", json!({}), Some(AUDIT_ACTION_TIMEOUT))
                    .await
                    .unwrap();
                if st["pending"] == 2 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        runtime
            .client
            .request_with_timeout("fixture/finish", json!({"failure":false}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        let res2 = tokio::time::timeout(Duration::from_secs(2), sending2)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(res2["pendingSteering"], true);

        // 慢步骤落盘 q1（同文 Fallback）与 q2（Exact），不 sleep 直接连发 usage_update 与新步骤首帧正文。
        {
            let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(
                file,
                "{}",
                json!({
                    "step_index": 6,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": chrono::Utc::now().to_rfc3339(),
                    "content": "<USER_REQUEST>\n引导内容\n</USER_REQUEST>",
                })
            )
            .unwrap();
            writeln!(
                file,
                "{}",
                json!({
                    "step_index": 7,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": chrono::Utc::now().to_rfc3339(),
                    "content": "<USER_REQUEST>\n第二条精准引导\n</USER_REQUEST>",
                })
            )
            .unwrap();
        }
        // 直接紧接着发新步骤首帧正文（甚至无需等后台 350ms 轮询），验证同步晋升屏障抢先转正并收口旧正文。
        service
            .handle_session_update(
                "antigravity-audit",
                &json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "紧随落盘的新回复" }
                }),
            )
            .await;

        let after_stream = service.conversation("antigravity-audit").await.unwrap();
        let items = after_stream.turns[0]["items"].as_array().unwrap();
        assert_eq!(items.len(), 5, "items={items:?}");
        assert_eq!(items[1]["text"], "慢步骤旧回复", "新回复不得粘连进旧慢步骤气泡");
        assert_eq!(items[1]["status"], "completed", "同步晋升前应先收口旧慢步骤进行中正文");
        assert_eq!(items[2]["id"], "turn-1-steer-queued-1");
        assert!(items[2].get("pendingSteering").is_none());
        assert_eq!(items[3]["id"], "turn-1-steer-queued-2");
        assert!(items[3].get("pendingSteering").is_none());
        assert_eq!(items[4]["text"], "紧随落盘的新回复", "新回复必须排在两条已转正引导下方");

        runtime
            .client
            .request_with_timeout("fixture/finish", json!({"failure":false}), Some(AUDIT_ACTION_TIMEOUT))
            .await
            .unwrap();
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            while service.conversation("antigravity-audit").await.unwrap().active() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn steering_persist_failure_rolls_back_pending_prompts_and_avoids_signal_leak() {
        let (_logs, _log_guard) = diagnostic_scope();
        let (dir, service, auth, runtime, _) = fixture(false).await;
        let blocked =
            crate::storage::block_domain_for_tests(dir.path(), crate::storage::Domain::Antigravity);
        let outcome = service
            .command(
                "steerQueued",
                &json!({"threadId":"antigravity-audit","messageId":"queued-1"}),
                &auth,
            )
            .await;
        assert!(outcome.is_err(), "预提交持久化失败必须返回错误");
        let current = service.conversation("antigravity-audit").await.unwrap();
        assert_eq!(
            current.turns[0]["_pendingPrompts"], 1,
            "落盘失败必须回滚未实际派发的 _pendingPrompts，避免原轮次卡死在 inProgress"
        );
        assert!(
            service
                .turn_superseded_prompts
                .lock()
                .unwrap()
                .get("turn-1")
                .is_none(),
            "落盘失败不得向 turn_superseded_prompts 泄漏孤儿条目"
        );
        drop(blocked);
        runtime.client.close().await;
    }

    #[tokio::test]
    async fn steering_confirm_preserves_fifo_order_over_earlier_pending_and_dedup_dual_goal_forms() {
        let (_logs, _log_guard) = diagnostic_scope();
        let (_dir, service, _auth, runtime, _) = fixture(false).await;
        // 1) 队列同文去重兼容原串与去除前导空格的 `/goal` 双口径。
        let spaced_goal = json!({ "prompt": "  /goal 修复构建" });
        assert!(super::queue_payload_matches_expected_prompt(
            &spaced_goal,
            "  /goal 修复构建"
        ));
        assert!(super::queue_payload_matches_expected_prompt(
            &spaced_goal,
            "/goal 修复构建"
        ));
        assert!(!super::queue_payload_matches_expected_prompt(
            &json!({ "prompt": "  普通文本" }),
            "普通文本"
        ));

        // 2) `TranscriptOrigin` 单一真源校验：fork 会话在 `ClearedToNewSession`（superseded 非空）后回到 FreshNew。
        {
            let mut conv = service.conversation("antigravity-audit").await.unwrap();
            conv.turns.clear();
            conv.rewound_transcript_len = None;
            conv.forked_from = Some(json!({ "threadId": "parent-1" }));
            conv.superseded_native_ids.clear();
            assert_eq!(
                conv.transcript_origin_for_dispatch(),
                input_receipt::TranscriptOrigin::ForkedFromParent
            );
            assert_eq!(
                conv.transcript_origin_for_steering(),
                input_receipt::TranscriptOrigin::ForkedFromParent
            );
            conv.superseded_native_ids.push("old-native".into());
            assert_eq!(
                conv.transcript_origin_for_dispatch(),
                input_receipt::TranscriptOrigin::FreshNew
            );
            assert_eq!(
                conv.transcript_origin_for_steering(),
                input_receipt::TranscriptOrigin::FreshNew
            );
            conv.rewound_transcript_len = Some(128);
            assert_eq!(
                conv.transcript_origin_for_dispatch(),
                input_receipt::TranscriptOrigin::RewoundInPlace
            );
        }

        // 3) 前序引导处于 `pendingSteering: true` 时，后续引导走 Direct / 终态 PromptComplete 不得倒序插到前序之前，
        // 应先收尾前序进行中文本并按 FIFO 转正前序 pendingSteering，再把本条追加到末尾。
        {
            let mut saved = service.saved.lock().await;
            let conv = saved.conversations.get_mut("antigravity-audit").unwrap();
            conv.turns[0]["items"] = json!([
                { "id": "msg-1", "type": "agentMessage", "status": "inProgress", "text": "旧步骤输出" },
                {
                    "id": "turn-1-steer-q1",
                    "clientId": "q1",
                    "type": "userMessage",
                    "pendingSteering": true,
                    "content": [{ "type": "text", "text": "引导 1" }]
                }
            ]);
            conv.turns[0]["_pendingPrompts"] = json!(1);
            conv.remote_queue.enqueue(
                json!({ "clientUserMessageId": "q2", "prompt": "引导 2" }),
                now_ms(),
            );
        }
        let q2_msg = service
            .conversation("antigravity-audit")
            .await
            .unwrap()
            .remote_queue
            .messages
            .iter()
            .find(|m| m.id == "q2")
            .unwrap()
            .clone();
        let res = service
            .confirm_steering_message(
                "antigravity-audit",
                "audit",
                "turn-1",
                &q2_msg,
                SteeringConfirmMode::Direct {
                    require_active: true,
                    confirm_by: "transcript_receipt",
                },
            )
            .await
            .unwrap();
        assert_eq!(res["deliveryState"], "accepted");
        assert!(res.get("pendingSteering").is_none());
        let after = service.conversation("antigravity-audit").await.unwrap();
        let items = after.turns[0]["items"].as_array().unwrap();
        let ids: Vec<&str> = items.iter().filter_map(|i| i["id"].as_str()).collect();
        assert_eq!(
            ids,
            vec!["msg-1", "turn-1-steer-q1", "turn-1-steer-q2"],
            "后续引导确认绝不能倒插在前序 pendingSteering 之前"
        );
        assert_eq!(items[0]["status"], "completed", "前序进行中正文应先收尾");
        assert!(
            items[1].get("pendingSteering").is_none(),
            "前序 pendingSteering 应一并转正以守住尾部不变量"
        );
        runtime.client.close().await;
    }
}
