//! 引导送达与执行完成分开确认；支持原生转录落盘直认与前序 prompt 让位秒级接单（双层状态模型），不把管道写入当成送达。
//!
//! 阶段 0.6-1 / 0.6-2 / 0.6-3 / 0.6-6：
//! - 发出前读基线失败或中途读盘失败不放弃确认，由后台唯一查找函数按 350ms -> 5s 退避持续确认到底；
//! - 轮次结束、停止、失败、CLI 退出与服务重启前，先按 2.1 核对原生记录两次（默认间隔 1 秒），
//!   已生效归位并记下 `step_index`，未生效按结束原因退回排队区原位标“已暂停”或退回队头自动续发，
//!   认不出（疑似匹配）留在排队区原位标“待核对”绝不自动重发；
//! - 推送先于 HTTP 回执发出，排队移除与正文写入零异步间隙同步广播，条目与回执统一调用协议字段辅助函数；
//! - `sentAtMs` 统一使用交给 CLI 的时刻而非排队时刻（解决 P9）。

use elves_protocol_types::{
    ItemMut, TurnMut, TurnRef, apply_pending_steering_item_fields, apply_steering_receipt_fields,
    clear_pending_steering_item_flag,
};

use super::*;
use crate::queue_input::{publish_queue_changed, queue_changed_event};

fn matches_writable_active_runtime(c: &Conversation, native_id: &str, turn_id: &str) -> bool {
    c.can_accept_runtime_write()
        && c.native_id == native_id
        && c.active_turn_id.as_deref() == Some(turn_id)
}

/// 前序 `session/prompt` 正常让位返回 `end_turn` 后的防误判稳定观察窗（25ms）：
/// 正常 `FinishSteer` 时本条引导已写入上游并阻塞等待整轮；若恰逢旧轮自然结束且本条引导被原生立即拒绝，
/// 外层 `biased select!` 会在该窗口内优先捕获 `prompt` 错误，绝不误判为接单。
pub(super) const STEERING_SUPERSEDED_SETTLE_DELAY: Duration = Duration::from_millis(25);
/// 阶段 0.6-2：停止/失败/CLI 退出/正常结束时两次核对原生记录的默认间隔（1 秒，测试可通过原子字段注入短间隔）。
pub(super) const STEERING_RECHECK_INTERVAL: Duration = Duration::from_secs(1);
/// 流式通知前同步扫盘晋升的常规节流间隔（避免逐 token 重复 stat）；`usage_update` 后置位 `urgent_sync` 跳过节流。
const STEERING_SYNC_PROBE_THROTTLE_MS: u64 = 50;
/// `usage_update` 边界同步扫盘超时上限（防慢 WSL 磁盘阻塞通知泵）。
const STEERING_SYNC_USAGE_TIMEOUT: Duration = Duration::from_millis(80);
/// 新步骤流式首帧同步扫盘超时上限。
const STEERING_SYNC_STREAM_TIMEOUT: Duration = Duration::from_millis(40);

const PAUSED_UNEFFECTIVE_REASON: &str = "已暂停：未生效的引导已退回排队区，未自动发送";
const NEEDS_CHECK_SUSPECTED_REASON: &str = "待核对：原生记录中存在相似输入或无法核实，未自动重发";

pub(super) struct DeliverSteeringRequest {
    pub id: String,
    pub runtime: Arc<ActiveRuntime>,
    pub message: queue::QueuedMessage,
    pub turn_id: String,
    pub blocks: Vec<Value>,
    pub acp_text: Option<String>,
    pub inline_files: Vec<Value>,
    pub receipt_prep: SteeringReceiptPrep,
    pub superseded_rx: tokio::sync::watch::Receiver<u64>,
    pub superseded_before: u64,
    pub injected_side_boundary: bool,
}

pub(super) struct ConfirmSteeringRequest<'a> {
    pub id: &'a str,
    pub native_id: &'a str,
    pub turn_id: &'a str,
    pub message: &'a queue::QueuedMessage,
    pub acp_text: Option<&'a str>,
    pub inline_files: &'a [Value],
    pub dispatched_blocks: &'a [Value],
    pub dispatched_at: u64,
    pub matched_step: Option<u64>,
    pub mode: SteeringConfirmMode,
    pub injected_side_boundary: bool,
}

struct ConfirmedSteeringCommit<'a> {
    id: &'a str,
    turn_id: &'a str,
    message: &'a queue::QueuedMessage,
    item: Value,
    effective_sent_at: u64,
    inserted: bool,
    pending_steering: bool,
    confirm_by: &'static str,
    extra_emitted: Vec<Value>,
    reordered_middle: bool,
    native_snapshot: String,
    queue_snapshot: Value,
}

struct CommitReconcileRequest<'a> {
    thread_id: &'a str,
    native_id: &'a str,
    entries: &'a [(
        String,
        PendingSteeringRecord,
        input_receipt::InputLookupTarget,
    )],
    verdicts: &'a HashMap<String, ReconcileVerdict>,
    alignment: Option<&'a [input_receipt::NativeAlignmentRow]>,
    is_abnormal_end: bool,
    split_and_always_snapshot: bool,
}

struct RegisterPromotionRequest<'a> {
    thread_id: &'a str,
    turn_id: &'a str,
    runtime: &'a Arc<ActiveRuntime>,
    cursor: Option<input_receipt::Cursor>,
    origin: input_receipt::TranscriptOrigin,
    initial_skip: Option<input_receipt::InitialTurnInput>,
    initial_user_item_id: Option<String>,
    initial_dispatched_at_ms: Option<u64>,
    initial_baseline_cursor: Option<input_receipt::Cursor>,
    skip_initial_even_nonempty: bool,
    target: input_receipt::InputLookupTarget,
}

struct UnacceptedSteeringContext<'a> {
    id: &'a str,
    runtime: &'a Arc<ActiveRuntime>,
    turn_id: &'a str,
    item_id: &'a str,
    message: &'a queue::QueuedMessage,
    acp_text: Option<&'a str>,
    inline_files: &'a [Value],
    blocks: &'a [Value],
    dispatched_at: u64,
    injected_side_boundary: bool,
}

struct UnacceptedSteeringReceipt {
    source: Option<input_receipt::Source>,
    cursor: Option<input_receipt::Cursor>,
    promotion_matcher: Option<input_receipt::InputMatcher>,
    origin: input_receipt::TranscriptOrigin,
    initial_skip: Option<input_receipt::InitialTurnInput>,
    initial_user_item_id: Option<String>,
    initial_dispatched_at_ms: Option<u64>,
    initial_baseline_cursor: Option<input_receipt::Cursor>,
    skip_initial_even_nonempty: bool,
    claimed_steps: HashSet<u64>,
}

pub(super) struct SteeringReceiptPrep {
    /// 原生转录源（无论发出前基线是否成功，只要会话支持本地转录均保留，供后台自动回扫补建起点）。
    pub source: Option<input_receipt::Source>,
    /// 派发前拍下的转录基线游标（超 1 秒或读取失败时为 `None`，绝不阻止后台继续确认）。
    pub cursor: Option<input_receipt::Cursor>,
    /// 仅用于 `EarlySteeringAck::Transcript` 提前直认的严格匹配目标。
    pub exact_expected: Option<input_receipt::ExpectedInput>,
    /// 后台落盘晋升与终态核对的统一匹配器。
    pub promotion_matcher: input_receipt::InputMatcher,
    /// 当前会话基线来源（控制新会话首行步号与回退规则）。
    pub origin: input_receipt::TranscriptOrigin,
    /// 首轮未建盘或首条受管消息尚在软确认未落盘时的首条初始输入跳过凭据。
    pub initial_skip: Option<input_receipt::InitialTurnInput>,
    /// 当前活跃轮次首条受管 `userMessage` 的 `item_id`，供后台晋升器核对是否已被认领并按需解除跳过凭据。
    pub initial_user_item_id: Option<String>,
    /// 首条软超时未绑步号前序消息的派发时刻（毫秒），游标重建时纳入回退锚点防跨 >60s 误吞引导。
    pub initial_dispatched_at_ms: Option<u64>,
    /// 首条软超时未绑步号前序消息派发前的精确转录基线游标。
    pub initial_baseline_cursor: Option<input_receipt::Cursor>,
    /// 同步核实首条初始 `userMessage` 确实尚未落盘时置位，放开非空历史游标的一次性初始跳过并禁用引导 `direct_target` 抢认。
    pub skip_initial_even_nonempty: bool,
    /// 当前已归属给其他消息的原生 `step_index` 集合快照。
    pub claimed_steps: HashSet<u64>,
}

#[derive(Clone)]
pub(super) struct TurnSteeringPromoter {
    thread_id: String,
    native_id: String,
    runtime: Arc<ActiveRuntime>,
    origin: input_receipt::TranscriptOrigin,
    initial_skip: Option<input_receipt::InitialTurnInput>,
    initial_user_item_id: Option<String>,
    initial_dispatched_at_ms: Option<u64>,
    initial_baseline_cursor: Option<input_receipt::Cursor>,
    skip_initial_even_nonempty: bool,
    wake: Arc<tokio::sync::Notify>,
    targets: Arc<std::sync::Mutex<Vec<input_receipt::InputLookupTarget>>>,
    last_sync_probe_ms: Arc<AtomicU64>,
    urgent_sync: Arc<AtomicBool>,
    /// 当发现更早的未登记待生效目标并追加进已有 promoter 时置位，驱动唯一后台任务重置游标并按最早目标回扫。
    reset_cursor: Arc<AtomicBool>,
    /// 单一执行者同步屏障协议：调用方递增 `scan_req_seq` 并唤醒唯一后台任务，仅等待 `scan_done_tx` 追平，
    /// 超时只结束等待而绝不取消后台扫盘、游标推进或晋升落盘，保证 100% Tokio cancel-safety。
    scan_req_seq: Arc<AtomicU64>,
    scan_done_tx: tokio::sync::watch::Sender<u64>,
}

#[derive(Debug, PartialEq, Eq)]
enum PromotionStepOutcome {
    Pending,
    IoErrorRetry,
    MatchedContinue,
    Done,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SteeringConfirmMode {
    /// 转录已观察到完整 `USER_INPUT` 落盘（或原 RPC 已正常结束）：直接进入正式时间线。
    Direct {
        require_active: bool,
        confirm_by: &'static str,
    },
    /// 前序 `session/prompt` 已因 `FinishSteer` 正常让位返回：进入底部待生效引导层（`pendingSteering: true`），
    /// 立即移除队列并在正文底部承接，后台持续观察转录并在慢步骤落盘后原地晋升。
    PendingSuperseded,
    /// 本条引导自身的 `session/prompt` 在早期确认前即返回 `Ok(value)`：
    /// 持 `saved` 写锁原子核对本轮是否仍有其他在途 prompt（`_pendingPrompts > 1`）；
    /// 若仍活跃且未被取消/报错，原子落为 `pendingSteering: true` 并交由后台晋升器继续跟踪。
    PromptComplete { allow_pending_if_superseded: bool },
    /// 阶段 0.6 返工（R5）：早认窗口内遇 cancelled/断连且转录文件暂缺或占锁（NeedsRetry）时，
    /// 先记入待生效层与 `pending_steering_records` 交由后台 350ms -> 5s 持续核对到底，绝不直接标 `unknown` 结束确认。
    PendingReconcileRetry,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum EarlySteeringAck {
    Transcript(input_receipt::MatchedInput),
    Superseded,
    None,
}

/// 2.1 两次终态核对对单条待生效引导的裁决结果。
#[derive(Clone, Debug, PartialEq, Eq)]
enum ReconcileVerdict {
    Effective(input_receipt::MatchedInput),
    Ineffective,
    Suspected,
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

/// 判断内存中的轮次条目是否与原生转录对齐行匹配（复用 `turn_sync` 的按文本顺序对齐思路）。
fn item_matches_alignment_row(item: &Value, row: &input_receipt::NativeAlignmentRow) -> bool {
    match (&row.kind, item["type"].as_str()) {
        (input_receipt::NativeAlignmentKind::AgentMessage { text }, Some("agentMessage")) => {
            item["text"].as_str().map(str::trim).is_some_and(|t| {
                !t.is_empty() && (t == text || text.starts_with(t) || t.starts_with(text))
            })
        }
        (input_receipt::NativeAlignmentKind::Reasoning { text }, Some("reasoning")) => item["text"]
            .as_str()
            .or_else(|| {
                item["summary"]
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(Value::as_str)
            })
            .map(str::trim)
            .is_some_and(|t| {
                !t.is_empty() && (t == text || text.starts_with(t) || t.starts_with(text))
            }),
        (
            input_receipt::NativeAlignmentKind::ToolCall { name },
            Some("dynamicToolCall" | "commandExecution" | "fileChange"),
        ) => item["tool"].as_str() == Some(name.as_str()),
        _ => false,
    }
}

/// 阶段 0.6-1：计算已确认原生步号为 `target_step` 的引导消息在 `items[..timeline_end]` 中的准确归位下标。
/// 归位时若后面已经有属于 `step > target_step` 的新内容，按原生记录对齐插入其前，避免倒序错位。
pub(super) fn find_aligned_insert_position(
    items: &[Value],
    target_step: u64,
    confirmed_steps: &BTreeMap<String, u64>,
    alignment_rows: Option<&[input_receipt::NativeAlignmentRow]>,
) -> usize {
    let end = projection::timeline_end(items);
    let mut earliest_after = end;
    for (idx, item) in items[..end].iter().enumerate() {
        if item["type"] == "userMessage"
            && let Some(item_id) = item["id"].as_str()
            && confirmed_steps
                .get(item_id)
                .is_some_and(|&step| step > target_step)
        {
            earliest_after = earliest_after.min(idx);
            break;
        }
    }
    let Some(rows) = alignment_rows else {
        return earliest_after;
    };
    let after_rows: Vec<&input_receipt::NativeAlignmentRow> = rows
        .iter()
        .filter(|r| {
            r.step_index > target_step
                && !matches!(r.kind, input_receipt::NativeAlignmentKind::UserInput { .. })
        })
        .collect();
    if after_rows.is_empty() {
        return earliest_after;
    }
    let before_rows: Vec<&input_receipt::NativeAlignmentRow> = rows
        .iter()
        .filter(|r| {
            r.step_index < target_step
                && !matches!(r.kind, input_receipt::NativeAlignmentKind::UserInput { .. })
        })
        .collect();
    let mut item_cursor = 0usize;
    for before in &before_rows {
        if let Some(rel) = items[item_cursor..end]
            .iter()
            .position(|it| item_matches_alignment_row(it, before))
        {
            item_cursor += rel + 1;
        }
    }
    for (idx, item) in items[item_cursor..end].iter().enumerate() {
        if after_rows
            .iter()
            .any(|after| item_matches_alignment_row(item, after))
        {
            earliest_after = earliest_after.min(item_cursor + idx);
            break;
        }
    }
    earliest_after
}

/// 在已确认列表里将一条 `pendingSteering` 项按 `step_index` 与原生记录对齐归位，返回 `(是否插到中间重排, 需推送的变更项)`。
fn apply_promoted_item_aligned(
    items: &mut Vec<Value>,
    target_id: &str,
    step_index: u64,
    confirmed_steps: &mut BTreeMap<String, u64>,
    alignment_rows: Option<&[input_receipt::NativeAlignmentRow]>,
) -> Option<(bool, Vec<Value>)> {
    let pos = items
        .iter()
        .position(|item| item["id"] == target_id && item["pendingSteering"] == true)?;
    let mut promoted = items.remove(pos);
    let _ = clear_pending_steering_item_flag(&mut promoted);
    confirmed_steps.insert(target_id.to_owned(), step_index);
    let timeline_end = projection::timeline_end(items);
    let insert_at =
        find_aligned_insert_position(items, step_index, confirmed_steps, alignment_rows);
    let reordered_middle = insert_at < timeline_end;
    let mut emitted = projection::close_in_progress_text_items(&mut items[..insert_at]);
    items.insert(insert_at, promoted.clone());
    emitted.push(promoted);
    Some((reordered_middle, emitted))
}

/// 阶段 0.6-1 / 0.6-2（M5）：单遍原生核对入参。
struct ScanTargetsPassRequest<'a> {
    source: &'a input_receipt::Source,
    targets: &'a [input_receipt::InputLookupTarget],
    claimed_steps: &'a HashSet<u64>,
    origin: input_receipt::TranscriptOrigin,
    expect_existing_transcript: bool,
    baseline_cursor: Option<&'a input_receipt::Cursor>,
    same_turn_prior_max_step: Option<u64>,
    max_attempts: usize,
    backoff_cap: Duration,
}

/// 阶段 0.6-1 / 0.6-2（M5）：单遍原生核对遇临时读盘失败（`io_error` / `PartialTail`）时按 350ms -> 5s 退避重试，
/// 严禁把单次读盘失败误判为“疑似相似输入”并提前结束确认。
/// 当传入 `baseline_cursor` 时严守增量扫描（`full_rescan_from_since: false`），物理隔离派发前 60s 内的外部同文历史消息；
/// 无内存游标回退全量扫描时传入 `same_turn_prior_max_step`，在未发生 `/rewind` 步号倒退时禁止倒退抢认同轮前序旧步号。
async fn scan_targets_pass_with_backoff(
    req: ScanTargetsPassRequest<'_>,
) -> Option<input_receipt::TranscriptLookupOutcome> {
    let ScanTargetsPassRequest {
        source,
        targets,
        claimed_steps,
        origin,
        expect_existing_transcript,
        baseline_cursor,
        same_turn_prior_max_step,
        max_attempts,
        backoff_cap,
    } = req;
    let mut backoff = Duration::from_millis(350).min(backoff_cap);
    for attempt in 0..max_attempts.max(1) {
        let src = source.clone();
        let pass_targets = targets.to_vec();
        let pass_claimed = claimed_steps.clone();
        let pass_cursor = baseline_cursor.cloned();
        let outcome = tokio::task::spawn_blocking(move || {
            let mut cursor = pass_cursor;
            let use_full_rescan = cursor.is_none();
            let opts = input_receipt::LookupOptions {
                claimed_steps: &pass_claimed,
                origin,
                initial_skip: None,
                full_rescan_from_since: use_full_rescan,
                expect_existing_transcript,
                timing: None,
            };
            if use_full_rescan {
                src.lookup_inputs_with_same_turn_floor(
                    &mut cursor,
                    &pass_targets,
                    opts,
                    same_turn_prior_max_step,
                )
            } else {
                src.lookup_inputs(&mut cursor, &pass_targets, opts)
            }
        })
        .await
        .unwrap_or(input_receipt::TranscriptLookupOutcome {
            io_error: true,
            read_complete: false,
            ..input_receipt::TranscriptLookupOutcome::default()
        });
        if !outcome.io_error && outcome.read_complete {
            return Some(outcome);
        }
        if attempt + 1 < max_attempts {
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(backoff_cap);
        }
    }
    None
}

pub(super) enum ReconcileOnceStatus {
    NoPending,
    Settled,
    RetryLater,
}

enum VerifyTwiceOutcome {
    Settled {
        verdicts: HashMap<String, ReconcileVerdict>,
        alignment: Option<Vec<input_receipt::NativeAlignmentRow>>,
    },
    /// 原生目录暂不可用或连续读盘失败：保留未完成目标待后台按 350ms -> 5s 退避继续确认到底，绝不谎报 Suspected。
    NeedsRetry {
        partial_effective: HashMap<String, ReconcileVerdict>,
        alignment: Option<Vec<input_receipt::NativeAlignmentRow>>,
    },
}

/// OPT-061（MUST-1）：终态与早认中断两遍核对前序未绑步号受管用户消息的预认领上下文，
/// 防止软超时未刷盘的前序消息 A 稍后落盘时被同文引导 B 抢认假转正。
struct PriorPreclaimContext {
    thread_id: String,
    native_id: String,
    turn_ids: Vec<String>,
    target_item_ids: HashSet<String>,
    min_target_dispatched_at: u64,
    fallback_soft_items: Vec<SoftConfirmedUnboundItem>,
}

struct VerifyReconcileEntriesRequest<'a> {
    thread_id: &'a str,
    native_id: &'a str,
    turn_filter: Option<&'a str>,
    source: Option<input_receipt::Source>,
    entries: &'a [(
        String,
        PendingSteeringRecord,
        input_receipt::InputLookupTarget,
    )],
    initial_claimed_steps: HashSet<u64>,
    origin: input_receipt::TranscriptOrigin,
    expect_existing_transcript: bool,
    already_did_pass1: bool,
    max_pass_attempts: usize,
}

struct VerifyTwiceRequest {
    source: Option<input_receipt::Source>,
    targets: Vec<input_receipt::InputLookupTarget>,
    claimed_steps: HashSet<u64>,
    origin: input_receipt::TranscriptOrigin,
    expect_existing_transcript: bool,
    recheck_interval: Duration,
    already_did_pass1: bool,
    max_pass_attempts: usize,
    turn_baseline_cursor: Option<input_receipt::Cursor>,
    prior_preclaim: Option<PriorPreclaimContext>,
}

/// 按 2.1 核对一组待确认目标两次（中间间隔 `recheck_interval`）：
/// - `already_did_pass1 == true` 时（如本机重启同步期已做完第 1 遍）直接做第 2 遍核对；
/// - 每一遍扫描待核对引导目标前，先预认领同轮早于待核对引导、已进正文但未绑定 `confirmed_input_steps` 的前序受管用户消息，
///   防止前序消息 A 刚刷盘被同文引导 B 抢认假转正；
/// - 读盘失败先按 `max_pass_attempts` 退避重试，仍失败则返回 `NeedsRetry` 交由后台按 350ms -> 5s 持续确认；
/// - 仅当两遍均完整读完（`read_complete && !io_error`）后，才按 2.1 给出 `Effective` / `Suspected` / `Ineffective`。
impl Antigravity {
    fn resolve_turn_baseline_cursor_for_reconcile(
        &self,
        turn_ids: &[String],
        fallback_soft_items: &[SoftConfirmedUnboundItem],
        fallback_cursor: Option<input_receipt::Cursor>,
    ) -> Option<input_receipt::Cursor> {
        if turn_ids.len() != 1 {
            return None;
        }
        // OPT-061（MUST-1 复验 F4）：优先取本轮持久留存的 `turn_baseline_cursors`，
        // 即使前序软超时消息 A 已被后台 `backfill` / 晋升器提前认领清出 `soft_confirmed_unbound_items`，
        // 仍保证终态核对物理隔离派发 A 前 60s 内的外部同文历史消息。
        if let Some(mut cur) = self.turn_baseline_cursor(&turn_ids[0]) {
            cur.clear_skip_initial_turn_user_once();
            return Some(cur);
        }
        let mut combined = self.soft_confirmed_unbound_items_for_turn(&turn_ids[0]);
        for fb in fallback_soft_items {
            if !combined.iter().any(|it| it.item_id == fb.item_id) {
                combined.push(fb.clone());
            }
        }
        let chosen = combined
            .into_iter()
            .min_by_key(|it| it.dispatched_at_ms)
            .and_then(|it| it.baseline_cursor)
            .or(fallback_cursor);
        chosen.map(|mut cur| {
            cur.clear_skip_initial_turn_user_once();
            cur
        })
    }

    /// 在两遍终态/早认中断核对的每一遍开始前，预认领本轮早于待核对引导、已进 `turn["items"]`
    /// （`pendingSteering != true`）但尚未绑定 `confirmed_input_steps` 的前序受管用户消息：
    /// - 持有 `SoftConfirmedUnboundItem.baseline_cursor` 时走 `full_rescan_from_since: false` 物理隔离前 60s 外部同文；
    /// - 跨重启无内存游标时按本轮先后顺序与 `sentAtMs` 先于待核对引导优先认领；
    /// - 命中立即写入 `c.confirmed_input_steps`、仅将精确认领的单个 `step_index` 并入 `claimed_steps` 并清理软确认记录；
    /// - 严禁向 `claimed_steps` 塞入伪造步号区间；改返回 `Some(same_turn_prior_max_step)`（本轮前序已绑最大步号，
    ///   供单轮无内存游标扫描在无 `/rewind` 步号倒退时使用），读盘失败返回 `None` 交由外层按 `NeedsRetry` 延后。
    async fn preclaim_unbound_prior_turn_user_messages(
        &self,
        ctx: &PriorPreclaimContext,
        source: &input_receipt::Source,
        origin: input_receipt::TranscriptOrigin,
        expect_existing_transcript: bool,
        max_pass_attempts: usize,
        backoff_cap: Duration,
        claimed_steps: &mut HashSet<u64>,
    ) -> Option<Option<u64>> {
        let mut same_turn_prior_max_step: Option<u64> = None;
        let single_turn_floor_enabled = ctx.turn_ids.len() == 1;
        let candidates: Vec<(
            String,
            input_receipt::InputLookupTarget,
            Option<input_receipt::Cursor>,
        )> = {
            let saved = self.saved.read_snapshot();
            let Some(c) = saved
                .conversations
                .get(&ctx.thread_id)
                .filter(|c| c.native_id == ctx.native_id)
            else {
                return Some(None);
            };
            claimed_steps.extend(c.claimed_input_steps());
            let mut out = Vec::new();
            let mut seen_ids = HashSet::new();
            for tid in &ctx.turn_ids {
                let Some(turn) = c
                    .turns
                    .iter()
                    .find(|t| t["id"] == tid.as_str() && !is_inherited_turn(t))
                else {
                    continue;
                };
                let mut soft_map: HashMap<String, SoftConfirmedUnboundItem> = ctx
                    .fallback_soft_items
                    .iter()
                    .map(|it| (it.item_id.clone(), it.clone()))
                    .collect();
                for rec in self.soft_confirmed_unbound_items_for_turn(tid) {
                    soft_map.insert(rec.item_id.clone(), rec);
                }
                let turn_started_ms = turn["turnStartedAtMs"]
                    .as_u64()
                    .filter(|&ms| ms > 0)
                    .or_else(|| turn["startedAt"].as_u64().filter(|&ms| ms > 0))
                    .unwrap_or(0);
                let items_slice = turn["items"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                let first_target_pos = items_slice.iter().position(|it| {
                    it["id"]
                        .as_str()
                        .is_some_and(|id| ctx.target_item_ids.contains(id))
                });
                let turn_items_iter = items_slice
                    .iter()
                    .enumerate()
                    .map(|(idx, it)| (Some(idx), it))
                    .chain(TurnRef::new(turn).pending_user_item().map(|it| (None, it)));
                for (item_pos, item) in turn_items_iter {
                    if item["type"] != "userMessage" || item["pendingSteering"] == true {
                        continue;
                    }
                    let Some(item_id) = item["id"].as_str().filter(|s| !s.is_empty()) else {
                        continue;
                    };
                    if ctx.target_item_ids.contains(item_id) {
                        continue;
                    }
                    let item_sent_at = item["sentAtMs"].as_u64().filter(|&ms| ms > 0);
                    // 复验 R-03：仅将排在首个待核对引导之前且发送不晚于最早待核对目标的前序受管用户消息纳入下界，
                    // 严禁把同轮后发乱序提前转正的引导计入 `same_turn_prior_max_step` 误杀前序引导。
                    let is_strictly_prior = match (item_pos, first_target_pos) {
                        (Some(pos), Some(target_pos)) if pos >= target_pos => false,
                        _ => item_sent_at.is_none_or(|ms| {
                            ctx.min_target_dispatched_at == 0 || ms <= ctx.min_target_dispatched_at
                        }),
                    };
                    // OPT-061（第 3 轮 MUST-4）：严禁向 `claimed_steps` 塞入伪造步号区间；
                    // 仅记入精确认领单点并统计本轮前序已绑最大步号 `same_turn_prior_max_step`（仅用于单轮无游标扫描且 `/rewind` 自动解除）。
                    if let Some(&bound_step) = c.confirmed_input_steps.get(item_id) {
                        claimed_steps.insert(bound_step);
                        if single_turn_floor_enabled && is_strictly_prior {
                            same_turn_prior_max_step = Some(
                                same_turn_prior_max_step.map_or(bound_step, |m| m.max(bound_step)),
                            );
                        }
                        continue;
                    }
                    if !seen_ids.insert(item_id.to_owned()) {
                        continue;
                    }
                    let (dispatched_at, cursor) = if let Some(soft_rec) = soft_map.get(item_id) {
                        let cur = soft_rec.baseline_cursor.clone().map(|mut cur| {
                            cur.clear_skip_initial_turn_user_once();
                            cur
                        });
                        (soft_rec.dispatched_at_ms, cur)
                    } else {
                        let sent_at = item["sentAtMs"]
                            .as_u64()
                            .filter(|&ms| ms > 0)
                            .or_else(|| (turn_started_ms > 0).then_some(turn_started_ms))
                            .unwrap_or(ctx.min_target_dispatched_at);
                        if ctx.min_target_dispatched_at > 0
                            && sent_at > ctx.min_target_dispatched_at
                        {
                            continue;
                        }
                        (sent_at, None)
                    };
                    out.push((
                        tid.clone(),
                        input_receipt::InputLookupTarget {
                            item_id: item_id.to_owned(),
                            matcher: input_receipt::fallback_matcher_for_item(item),
                            dispatched_at,
                        },
                        cursor,
                    ));
                }
            }
            out
        };
        if candidates.is_empty() {
            return Some(same_turn_prior_max_step);
        }
        let mut newly_bound: Vec<(String, String, u64)> = Vec::new();
        for (tid, target, cursor) in candidates {
            let Some(pass) = scan_targets_pass_with_backoff(ScanTargetsPassRequest {
                source,
                targets: std::slice::from_ref(&target),
                claimed_steps,
                origin,
                expect_existing_transcript,
                baseline_cursor: cursor.as_ref(),
                same_turn_prior_max_step: None,
                max_attempts: max_pass_attempts,
                backoff_cap,
            })
            .await
            else {
                return None;
            };
            for hit in pass.matched {
                claimed_steps.insert(hit.step_index);
                if single_turn_floor_enabled {
                    same_turn_prior_max_step = Some(
                        same_turn_prior_max_step.map_or(hit.step_index, |m| m.max(hit.step_index)),
                    );
                }
                newly_bound.push((tid.clone(), hit.item_id, hit.step_index));
            }
        }
        if !newly_bound.is_empty() {
            {
                let mut saved = self.saved.lock().await;
                if let Some(c) = saved
                    .conversations
                    .get_mut(&ctx.thread_id)
                    .filter(|c| c.can_accept_runtime_write() && c.native_id == ctx.native_id)
                {
                    let mut changed = false;
                    for (_, item_id, step_index) in &newly_bound {
                        if let std::collections::btree_map::Entry::Vacant(slot) =
                            c.confirmed_input_steps.entry(item_id.clone())
                        {
                            slot.insert(*step_index);
                            changed = true;
                        }
                    }
                    if changed {
                        let _ = self.persist_locked(&mut saved, None).await;
                    }
                }
            }
            for (tid, item_id, _) in &newly_bound {
                self.clear_soft_confirmed_unbound_item(Some(tid), item_id);
            }
        }
        Some(same_turn_prior_max_step)
    }

    async fn verify_targets_twice(&self, req: VerifyTwiceRequest) -> VerifyTwiceOutcome {
        let VerifyTwiceRequest {
            source,
            targets,
            mut claimed_steps,
            origin,
            expect_existing_transcript,
            recheck_interval,
            already_did_pass1,
            max_pass_attempts,
            turn_baseline_cursor,
            prior_preclaim,
        } = req;
        let mut verdicts: HashMap<String, ReconcileVerdict> = HashMap::new();
        if targets.is_empty() {
            return VerifyTwiceOutcome::Settled {
                verdicts,
                alignment: None,
            };
        }
        let Some(source) = source else {
            return VerifyTwiceOutcome::NeedsRetry {
                partial_effective: verdicts,
                alignment: None,
            };
        };
        let min_since = targets.iter().map(|t| t.dispatched_at).min().unwrap_or(0);
        let backoff_cap = recheck_interval.max(Duration::from_millis(5_000));
        let mut ever_suspected: HashSet<String> = HashSet::new();

        if !already_did_pass1 {
            let pass1_floor = if let Some(prior_ctx) = prior_preclaim.as_ref() {
                let Some(floor) = self
                    .preclaim_unbound_prior_turn_user_messages(
                        prior_ctx,
                        &source,
                        origin,
                        expect_existing_transcript,
                        max_pass_attempts,
                        backoff_cap,
                        &mut claimed_steps,
                    )
                    .await
                else {
                    return VerifyTwiceOutcome::NeedsRetry {
                        partial_effective: verdicts,
                        alignment: None,
                    };
                };
                floor
            } else {
                None
            };
            let Some(pass1) = scan_targets_pass_with_backoff(ScanTargetsPassRequest {
                source: &source,
                targets: &targets,
                claimed_steps: &claimed_steps,
                origin,
                expect_existing_transcript,
                baseline_cursor: turn_baseline_cursor.as_ref(),
                same_turn_prior_max_step: pass1_floor,
                max_attempts: max_pass_attempts,
                backoff_cap,
            })
            .await
            else {
                return VerifyTwiceOutcome::NeedsRetry {
                    partial_effective: verdicts,
                    alignment: None,
                };
            };
            for hit in pass1.matched {
                claimed_steps.insert(hit.step_index);
                verdicts.insert(hit.item_id.clone(), ReconcileVerdict::Effective(hit));
            }
            for (id, _) in pass1.suspected {
                ever_suspected.insert(id);
            }
        }

        let remaining: Vec<input_receipt::InputLookupTarget> = targets
            .iter()
            .filter(|t| !verdicts.contains_key(&t.item_id))
            .cloned()
            .collect();
        let mut read_failed_pass2 = false;
        if !remaining.is_empty() {
            if !already_did_pass1 {
                tokio::time::sleep(recheck_interval).await;
            }
            let pass2_floor_opt = if let Some(prior_ctx) = prior_preclaim.as_ref() {
                self.preclaim_unbound_prior_turn_user_messages(
                    prior_ctx,
                    &source,
                    origin,
                    expect_existing_transcript,
                    max_pass_attempts,
                    backoff_cap,
                    &mut claimed_steps,
                )
                .await
            } else {
                Some(None)
            };
            let Some(pass2_floor) = pass2_floor_opt else {
                let has_effective = verdicts
                    .values()
                    .any(|v| matches!(v, ReconcileVerdict::Effective(_)));
                let alignment = if has_effective {
                    let align_src = source.clone();
                    tokio::task::spawn_blocking(move || align_src.read_alignment_rows(min_since))
                        .await
                        .ok()
                        .flatten()
                } else {
                    None
                };
                return VerifyTwiceOutcome::NeedsRetry {
                    partial_effective: verdicts,
                    alignment,
                };
            };
            match scan_targets_pass_with_backoff(ScanTargetsPassRequest {
                source: &source,
                targets: &remaining,
                claimed_steps: &claimed_steps,
                origin,
                expect_existing_transcript,
                baseline_cursor: turn_baseline_cursor.as_ref(),
                same_turn_prior_max_step: pass2_floor,
                max_attempts: max_pass_attempts,
                backoff_cap,
            })
            .await
            {
                Some(pass2) => {
                    for hit in pass2.matched {
                        claimed_steps.insert(hit.step_index);
                        verdicts.insert(hit.item_id.clone(), ReconcileVerdict::Effective(hit));
                    }
                    for (id, _) in pass2.suspected {
                        ever_suspected.insert(id);
                    }
                    for target in remaining {
                        if verdicts.contains_key(&target.item_id) {
                            continue;
                        }
                        if ever_suspected.contains(&target.item_id) {
                            verdicts.insert(target.item_id, ReconcileVerdict::Suspected);
                        } else {
                            verdicts.insert(target.item_id, ReconcileVerdict::Ineffective);
                        }
                    }
                }
                None => {
                    read_failed_pass2 = true;
                }
            }
        }

        let has_effective = verdicts
            .values()
            .any(|v| matches!(v, ReconcileVerdict::Effective(_)));
        let alignment = if has_effective {
            let align_src = source.clone();
            tokio::task::spawn_blocking(move || align_src.read_alignment_rows(min_since))
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        if read_failed_pass2 {
            VerifyTwiceOutcome::NeedsRetry {
                partial_effective: verdicts,
                alignment,
            }
        } else {
            VerifyTwiceOutcome::Settled {
                verdicts,
                alignment,
            }
        }
    }
}

/// 在指定会话轮次内批量按原生对齐位置晋升 `pendingSteering` 条目并更新 `confirmed_input_steps`；
/// 返回 `(是否插到中间重排, 需推送的变更条目)`。
fn promote_hits_in_conv_turn(
    c: &mut Conversation,
    turn_id: &str,
    hits: &[input_receipt::MatchedInput],
    alignment: Option<&[input_receipt::NativeAlignmentRow]>,
) -> (bool, Vec<Value>) {
    let mut emitted = Vec::new();
    let mut reordered_middle = false;
    let turn_idx = c.turns.iter().position(|t| t["id"] == turn_id);
    if let Some(turn_idx) = turn_idx {
        let mut steps_snapshot = c.confirmed_input_steps.clone();
        if let Some(turn) = c.turns.get_mut(turn_idx)
            && let Some(items) = turn["items"].as_array_mut()
        {
            for hit in hits {
                if let Some((mid, changed)) = apply_promoted_item_aligned(
                    items,
                    &hit.item_id,
                    hit.step_index,
                    &mut steps_snapshot,
                    alignment,
                ) {
                    reordered_middle |= mid;
                    emitted.extend(changed);
                }
            }
        }
        c.confirmed_input_steps = steps_snapshot;
    }
    for hit in hits {
        c.pending_steering_records.remove(&hit.item_id);
    }
    (reordered_middle, emitted)
}

struct PendingReconcileSnapshot {
    config: EnvConfig,
    native_id: String,
    origin: input_receipt::TranscriptOrigin,
    expect_existing_transcript: bool,
    claimed_steps: HashSet<u64>,
    entries: Vec<(
        String,
        PendingSteeringRecord,
        input_receipt::InputLookupTarget,
    )>,
}

/// 收集指定会话（全部轮次或单个轮次，含其已拆分引导子轮次）内全部 `pendingSteering` 条目及核对快照，
/// 供重启二次复核与轮次结束/停止/CLI 退出核对共用。
fn collect_pending_reconcile_snapshot(
    c: &Conversation,
    turn_filter: Option<&str>,
) -> Option<PendingReconcileSnapshot> {
    let split_prefix = turn_filter.map(|want| format!("{want}-steer-turn-"));
    let mut entries = Vec::new();
    for turn in c.turns.iter() {
        let tid = turn["id"].as_str().unwrap_or_default();
        for item in turn["items"].as_array().into_iter().flatten() {
            if item["type"] == "userMessage"
                && item["pendingSteering"] == true
                && let Some(iid) = item["id"].as_str()
            {
                let turn_matches = match (turn_filter, split_prefix.as_deref()) {
                    (None, _) => true,
                    (Some(want), Some(prefix)) => {
                        tid == want
                            || tid.starts_with(prefix)
                            || item["turnId"].as_str() == Some(want)
                            || c.pending_steering_records
                                .get(iid)
                                .is_some_and(|r| r.turn_id == want)
                    }
                    _ => false,
                };
                if !turn_matches {
                    continue;
                }
                let rec = c
                    .pending_steering_records
                    .get(iid)
                    .cloned()
                    .unwrap_or_else(|| fallback_record_from_item(tid, item));
                let matcher = input_receipt::matcher_for_pending_record(&rec, Some(item));
                let dispatched_at = if rec.dispatched_at_ms > 0 {
                    rec.dispatched_at_ms
                } else {
                    item["sentAtMs"].as_u64().unwrap_or_else(now_ms)
                };
                entries.push((
                    tid.to_owned(),
                    rec,
                    input_receipt::InputLookupTarget {
                        item_id: iid.to_owned(),
                        matcher,
                        dispatched_at,
                    },
                ));
            }
        }
    }
    if entries.is_empty() {
        return None;
    }
    Some(PendingReconcileSnapshot {
        config: c.config.clone(),
        native_id: c.native_id.clone(),
        origin: c.transcript_origin(false, 1),
        expect_existing_transcript: c.expect_existing_transcript_for_turn(turn_filter),
        claimed_steps: c.claimed_input_steps(),
        entries,
    })
}

/// 阶段 0.6-1 / 0.6-2：将 2.1 核对裁决统一落地到 `Conversation`（归位并记下 `step_index` 或退回排队区），
/// 供轮次结束/停止/CLI 退出核对与重启二次复核共用，消除双处重复实现。
fn apply_reconcile_verdicts_to_conv(
    c: &mut Conversation,
    entries: &[(
        String,
        PendingSteeringRecord,
        input_receipt::InputLookupTarget,
    )],
    verdicts: &HashMap<String, ReconcileVerdict>,
    alignment: Option<&[input_receipt::NativeAlignmentRow]>,
    is_abnormal_end: bool,
) -> bool {
    let mut returned_any = false;
    let mut head_offset = 0usize;
    for (tid, record, target) in entries {
        let verdict = verdicts
            .get(&target.item_id)
            .cloned()
            .unwrap_or(ReconcileVerdict::Suspected);
        if let ReconcileVerdict::Effective(hit) = verdict {
            let _ = promote_hits_in_conv_turn(c, tid, std::slice::from_ref(&hit), alignment);
            continue;
        }
        if let Some(turn) = c.turns.find_mut(|t| t["id"] == *tid)
            && let Some(items) = turn["items"].as_array_mut()
        {
            items.retain(|it| it["id"] != target.item_id.as_str());
        }
        c.pending_steering_records.remove(&target.item_id);
        let mode = match verdict {
            ReconcileVerdict::Ineffective if is_abnormal_end => {
                queue::ReturnedSteeringQueueMode::PausedAtOriginal {
                    reason: PAUSED_UNEFFECTIVE_REASON.into(),
                }
            }
            ReconcileVerdict::Ineffective => {
                let offset = head_offset;
                head_offset += 1;
                queue::ReturnedSteeringQueueMode::QueuedAtHead {
                    head_offset: offset,
                }
            }
            ReconcileVerdict::Suspected | ReconcileVerdict::Effective(_) => {
                queue::ReturnedSteeringQueueMode::NeedsCheckAtOriginal {
                    reason: NEEDS_CHECK_SUSPECTED_REASON.into(),
                }
            }
        };
        c.remote_queue.restore_returned_steering(record, mode);
        returned_any = true;
    }
    returned_any
}

/// 构造重启或终态核对时用于单个会话的 `PendingSteeringRecord` 兜底（兼容旧存档中缺失 record 的残留条目）。
fn fallback_record_from_item(turn_id: &str, item: &Value) -> PendingSteeringRecord {
    let item_id = item["id"].as_str().unwrap_or_default().to_owned();
    let client_id = item["clientId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(&item_id)
        .to_owned();
    let text = item["content"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["type"] == "text")
        .and_then(|p| p["text"].as_str())
        .unwrap_or("")
        .to_owned();
    let dispatched_at = item["sentAtMs"].as_u64().unwrap_or_else(now_ms);
    PendingSteeringRecord {
        item_id,
        turn_id: turn_id.to_owned(),
        message_id: client_id.clone(),
        payload: json!({
            "clientUserMessageId": client_id,
            "prompt": text,
        }),
        compact: false,
        queued_created_at: dispatched_at,
        dispatched_at_ms: dispatched_at,
        before_ids: Vec::new(),
        after_ids: Vec::new(),
        direct: false,
        expected_text: (!text.is_empty()).then_some(text),
        media_count: 0,
        injected_side_boundary: false,
    }
}

pub(super) struct StartupPendingSteeringPass1 {
    pub(super) needs_recheck: bool,
    pub(super) pass1_completed: bool,
}

/// 阶段 0.6-1 / 0.6-2（R5 / C4 / M5）：启动/重启加载会话时同步执行第 1 遍原生核对。
/// - 对所有 `turns` 中的 `pendingSteering: true` 条目（含旧存档缺少 `pending_steering_records` 的情况）先补齐记录以防被启动清理抹掉；
/// - 本机可立即读盘且无 I/O 错误时完成第 1 遍核对；WSL 等尚未解析 root 或读盘失败时标 `pass1_completed = false`，
///   交由后台以完整 `steering_recheck_interval()`（1 秒）间隔做两遍核对并遇错 350ms -> 5s 退避重试。
pub(super) fn reconcile_pending_steerings_on_startup_pass1(
    conv: &mut Conversation,
    gemini_root: Option<&Path>,
) -> StartupPendingSteeringPass1 {
    let pending_items: Vec<(usize, String, String, Value)> = conv
        .turns
        .iter()
        .enumerate()
        .flat_map(|(t_idx, turn)| {
            let tid = turn["id"].as_str().unwrap_or_default().to_owned();
            turn["items"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|item| item["type"] == "userMessage" && item["pendingSteering"] == true)
                .filter_map(move |item| {
                    let iid = item["id"].as_str()?.to_owned();
                    Some((t_idx, tid.clone(), iid, item))
                })
        })
        .collect();
    if pending_items.is_empty() {
        conv.pending_steering_records.clear();
        return StartupPendingSteeringPass1 {
            needs_recheck: false,
            pass1_completed: true,
        };
    }
    // 无论本机还是 WSL，先为所有待生效条目补齐 pending_steering_records，防止 normalize_loaded_turns_preserving_pending 误删标记。
    for (_, tid, iid, item) in &pending_items {
        conv.pending_steering_records
            .entry(iid.clone())
            .or_insert_with(|| fallback_record_from_item(tid, item));
    }
    let source = gemini_root.and_then(|root| {
        // OPT-046（1-c4）：启动 pass1 9P 检查前置 RequireRunning，Stopped WSL 零触盘、零唤醒。
        if crate::wsl_gateway::guard_wsl_unc_path_sync(
            root,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .is_err()
        {
            return None;
        }
        input_receipt::Source::detect_from_root(root.to_path_buf(), &conv.native_id, true)
    });
    let Some(source) = source else {
        return StartupPendingSteeringPass1 {
            needs_recheck: true,
            pass1_completed: false,
        };
    };
    let mut claimed: HashSet<u64> = conv.claimed_input_steps();
    let expect_existing = conv.expect_existing_transcript_for_turn(None);
    let origin = conv.transcript_origin(false, 1);
    // OPT-061（第 3 轮 MUST-4）：启动 Pass 1 按 `turn_id` 分组核对并分别计算同轮前序已绑最大步号，
    // 既避免跨轮互相干扰（`turn-2` 的 `bound_step=50` 绝不影响 `turn-1`），又与后台两遍核对保持同口径下界防护。
    let mut grouped: Vec<(String, Vec<input_receipt::InputLookupTarget>)> = Vec::new();
    for (_, tid, iid, item) in &pending_items {
        let rec = conv
            .pending_steering_records
            .get(iid)
            .cloned()
            .unwrap_or_else(|| fallback_record_from_item(tid, item));
        let target = input_receipt::InputLookupTarget {
            item_id: iid.clone(),
            matcher: input_receipt::matcher_for_pending_record(&rec, Some(item)),
            dispatched_at: rec.dispatched_at_ms,
        };
        if let Some((_, list)) = grouped.iter_mut().find(|(g_tid, _)| g_tid == tid) {
            list.push(target);
        } else {
            grouped.push((tid.clone(), vec![target]));
        }
    }
    let mut matched_map: HashMap<String, u64> = HashMap::new();
    let mut min_since = u64::MAX;
    for (tid, group_targets) in &grouped {
        for t in group_targets {
            min_since = min_since.min(t.dispatched_at);
        }
        let target_ids: HashSet<&str> = group_targets.iter().map(|t| t.item_id.as_str()).collect();
        let group_min_dispatched = group_targets
            .iter()
            .map(|t| t.dispatched_at)
            .min()
            .unwrap_or(0);
        let same_turn_floor =
            conv.turns
                .iter()
                .find(|t| t["id"] == tid.as_str() && !is_inherited_turn(t))
                .and_then(|turn| {
                    let items_slice = turn["items"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                    let first_target_pos = items_slice
                        .iter()
                        .position(|it| it["id"].as_str().is_some_and(|id| target_ids.contains(id)));
                    items_slice
                        .iter()
                        .enumerate()
                        .map(|(idx, it)| (Some(idx), it))
                        .chain(TurnRef::new(turn).pending_user_item().map(|it| (None, it)))
                        .filter(|(pos, it)| {
                            it["type"] == "userMessage"
                                && it["pendingSteering"] != true
                                && match (pos, first_target_pos) {
                                    (Some(p), Some(tp)) if *p >= tp => false,
                                    _ => it["sentAtMs"].as_u64().filter(|&ms| ms > 0).is_none_or(
                                        |ms| {
                                            group_min_dispatched == 0 || ms <= group_min_dispatched
                                        },
                                    ),
                                }
                        })
                        .filter_map(|(_, it)| {
                            it["id"].as_str().filter(|id| !target_ids.contains(id))
                        })
                        .filter_map(|id| conv.confirmed_input_steps.get(id).copied())
                        .max()
                });
        let mut no_cursor = None;
        let outcome = source.lookup_inputs_with_same_turn_floor(
            &mut no_cursor,
            group_targets,
            input_receipt::LookupOptions {
                claimed_steps: &claimed,
                origin,
                initial_skip: None,
                full_rescan_from_since: true,
                expect_existing_transcript: expect_existing,
                timing: None,
            },
            same_turn_floor,
        );
        if outcome.io_error || !outcome.read_complete {
            return StartupPendingSteeringPass1 {
                needs_recheck: true,
                pass1_completed: false,
            };
        }
        for hit in outcome.matched {
            claimed.insert(hit.step_index);
            matched_map.insert(hit.item_id, hit.step_index);
        }
    }
    let alignment = if matched_map.is_empty() {
        None
    } else {
        source.read_alignment_rows(if min_since == u64::MAX { 0 } else { min_since })
    };
    for (t_idx, _, iid, _) in &pending_items {
        if let Some(&step) = matched_map.get(iid) {
            if let Some(turn) = conv.turns.get_mut(*t_idx)
                && let Some(items) = turn["items"].as_array_mut()
            {
                let _ = apply_promoted_item_aligned(
                    items,
                    iid,
                    step,
                    &mut conv.confirmed_input_steps,
                    alignment.as_deref(),
                );
            }
            conv.pending_steering_records.remove(iid);
        }
    }
    StartupPendingSteeringPass1 {
        needs_recheck: pending_items.len() > matched_map.len(),
        pass1_completed: true,
    }
}

/// 构造时机 A 信箱精准清理目标：提取未生效引导的归一化正文与派发时刻。
fn mailbox_cleanup_target_for_record(
    record: &PendingSteeringRecord,
    dispatched_at_ms: u64,
) -> Option<local_store::mailbox::MailboxCleanupTarget> {
    let raw_text = record
        .expected_text
        .as_deref()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            crate::queue_input::prompt(&record.payload)
                .as_str()
                .filter(|s| !s.is_empty())
        });
    let normalized_text = match raw_text {
        Some(text) => local_store::mailbox::normalize_mailbox_user_text(text),
        None if record.media_count > 0 => String::new(),
        None => return None,
    };
    Some(local_store::mailbox::MailboxCleanupTarget {
        normalized_text,
        dispatched_at_ms,
    })
}

impl Antigravity {
    /// 用户要求（AGY-017）：安全清理原生 `.system_generated/messages/` 中尚未进入有效转录的用户侧未投递消息。
    /// - 本机实例经 `safe_descendant_path_strict` 拒绝符号链接/Junction 后原子清理；
    /// - WSL 实例先经 `is_wsl_running` 门禁确认运行中（`Stopped` 绝不唤醒），再经 `wsl_worker::run_pooled_script`
    ///   以 `stdin` 管道执行 `wsl_mailbox.py`。
    pub(super) async fn cleanup_undelivered_mailbox_user_messages(
        &self,
        config: &EnvConfig,
        native_id: &str,
        mode: local_store::mailbox::MailboxCleanupMode,
        trigger: &'static str,
    ) -> Option<local_store::mailbox::MailboxCleanupReport> {
        if !local_store::valid_native_id(native_id) {
            return None;
        }
        let result = if config.is_local() {
            let root = self.resolve_gemini_root(config).await?;
            let nid = native_id.to_owned();
            match tokio::task::spawn_blocking(move || {
                local_store::mailbox::cleanup_local_undelivered_user_messages(
                    &root, None, &nid, &mode,
                )
            })
            .await
            {
                Ok(res) => res,
                Err(err) => Err(format!("信箱清理任务中断：{err}")),
            }
        } else {
            if !self.is_wsl_running(&config.distribution).await {
                return None;
            }
            local_store::mailbox::cleanup_wsl_undelivered_user_messages(
                &config.distribution,
                &config.user,
                None,
                native_id,
                &mode,
            )
            .await
        };
        match result {
            Ok(report) => {
                if !report.removed_ids.is_empty() {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "antigravity.mailbox_cleanup",
                        json!({
                            "trigger": trigger,
                            "instanceId": config.instance_id(),
                            "nativeSessionId": native_id,
                            "removedCount": report.removed_ids.len(),
                            "removedMarkers": report.removed_markers,
                            "removedMessages": report.removed_messages,
                            "skippedNonUser": report.skipped_non_user,
                            "skippedDelivered": report.skipped_delivered,
                            "skippedUnmatched": report.skipped_unmatched,
                        }),
                    );
                }
                Some(report)
            }
            Err(err) => {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.mailbox_cleanup_error",
                    json!({
                        "trigger": trigger,
                        "instanceId": config.instance_id(),
                        "nativeSessionId": native_id,
                        "error": err,
                    }),
                );
                None
            }
        }
    }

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

    pub(super) fn steering_recheck_interval(&self) -> Duration {
        Duration::from_millis(self.steering_recheck_interval_ms.load(Ordering::Acquire))
    }

    #[cfg(test)]
    pub(super) fn set_steering_recheck_interval(&self, interval: Duration) {
        let millis = u64::try_from(interval.as_millis()).unwrap_or(u64::MAX);
        self.steering_recheck_interval_ms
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

    /// 停止并清理本轮的让位订阅与后台引导晋升任务，但保留 `soft_confirmed_unbound_items[turn_id]`，
    /// 供紧随其后的终态两遍核对在结算前先预认领前序软超时消息。
    pub(super) fn stop_turn_steering_promoters(&self, turn_id: &str) {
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

    pub(super) fn clear_turn_steering_signals(&self, turn_id: &str) {
        self.clear_soft_confirmed_unbound_turn(turn_id);
        self.stop_turn_steering_promoters(turn_id);
    }

    /// 阶段 0.6-1 + OPT-061（复验 R-2）：对通过模型输出或软超时确认的用户消息，在后台使用唯一查找函数静默补记原生 `step_index`；
    /// 持有派发前精确 `baseline_cursor` 时严守增量扫描（`full_rescan_from_since: false`），彻底隔离派发前 60s 内的外部同文历史消息。
    pub(super) fn spawn_backfill_input_step_index(
        self: &Arc<Self>,
        thread_id: String,
        native_id: String,
        source: Option<input_receipt::Source>,
        baseline_cursor: Option<input_receipt::Cursor>,
        target: input_receipt::InputLookupTarget,
        origin: input_receipt::TranscriptOrigin,
    ) {
        let Some(source) = source else {
            return;
        };
        let service = self.clone();
        tokio::spawn(async move {
            let mut cursor: Option<input_receipt::Cursor> = baseline_cursor;
            let use_full_rescan = cursor.is_none();
            let mut failures = 0u32;
            for _ in 0..8 {
                let already_recorded = {
                    let saved = service.saved.read_snapshot();
                    saved.conversations.get(&thread_id).is_none_or(|c| {
                        c.native_id != native_id
                            || c.confirmed_input_steps.contains_key(&target.item_id)
                    })
                };
                if already_recorded {
                    service.clear_soft_confirmed_unbound_item(None, &target.item_id);
                    return;
                }
                let claimed: HashSet<u64> = service
                    .saved
                    .read_snapshot()
                    .conversations
                    .get(&thread_id)
                    .map(Conversation::claimed_input_steps)
                    .unwrap_or_default();
                let src = source.clone();
                let mut cur = cursor.take();
                let scan_targets = vec![target.clone()];
                let Ok((next_cur, outcome)) = tokio::task::spawn_blocking(move || {
                    let out = src.lookup_inputs(
                        &mut cur,
                        &scan_targets,
                        input_receipt::LookupOptions {
                            claimed_steps: &claimed,
                            origin,
                            initial_skip: None,
                            full_rescan_from_since: use_full_rescan,
                            expect_existing_transcript: true,
                            timing: None,
                        },
                    );
                    (cur, out)
                })
                .await
                else {
                    return;
                };
                cursor = next_cur;
                if let Some(hit) = outcome.matched.into_iter().next() {
                    let item_id_done = hit.item_id.clone();
                    let mut saved = service.saved.lock().await;
                    if let Some(c) = saved
                        .conversations
                        .get_mut(&thread_id)
                        .filter(|c| c.can_accept_runtime_write() && c.native_id == native_id)
                    {
                        c.confirmed_input_steps
                            .entry(hit.item_id)
                            .or_insert(hit.step_index);
                        let _ = service.persist_locked(&mut saved, None).await;
                    }
                    drop(saved);
                    service.clear_soft_confirmed_unbound_item(None, &item_id_done);
                    return;
                }
                failures = failures.saturating_add(1);
                tokio::time::sleep(input_receipt::next_lookup_backoff_delay(failures)).await;
            }
        });
    }

    /// 阶段 0.6-1：对旧版本留下的、尚未记录原生 `step_index` 的历史用户消息，使用唯一查找函数在后台补记并落盘。
    pub(super) fn maybe_spawn_backfill_legacy_input_steps(
        self: &Arc<Self>,
        thread_id: &str,
        source: Option<input_receipt::Source>,
    ) {
        let Some(source) = source else {
            return;
        };
        let snapshot = {
            let saved = self.saved.read_snapshot();
            let Some(c) = saved.conversations.get(thread_id) else {
                return;
            };
            let soft_unbound_ids: HashSet<String> = c
                .active_turn_id
                .as_deref()
                .map(|tid| {
                    self.soft_confirmed_unbound_items_for_turn(tid)
                        .into_iter()
                        .map(|it| it.item_id)
                        .collect()
                })
                .unwrap_or_default();
            let mut targets = Vec::new();
            for turn in c.turns.iter() {
                for item in turn["items"].as_array().into_iter().flatten() {
                    if item["type"] != "userMessage" || item["pendingSteering"] == true {
                        continue;
                    }
                    let Some(iid) = item["id"].as_str().filter(|s| !s.is_empty()) else {
                        continue;
                    };
                    // OPT-061（复验 R-2）：活跃轮次中刚经 `acp_pipe_written` 软超时释放、尚未落盘的受管消息
                    // 由自带派发前精确 `baseline_cursor` 的专用回填/晋升器追踪，严禁被旧历史全量回扫误绑前 60s 外部同文。
                    if c.confirmed_input_steps.contains_key(iid) || soft_unbound_ids.contains(iid) {
                        continue;
                    }
                    targets.push(input_receipt::InputLookupTarget {
                        item_id: iid.to_owned(),
                        matcher: input_receipt::fallback_matcher_for_item(item),
                        dispatched_at: item["sentAtMs"]
                            .as_u64()
                            .or_else(|| turn["turnStartedAtMs"].as_u64())
                            .unwrap_or(0),
                    });
                }
            }
            if targets.is_empty() {
                return;
            }
            let claimed: HashSet<u64> = c.claimed_input_steps();
            (
                c.native_id.clone(),
                c.transcript_origin(false, 1),
                claimed,
                targets,
            )
        };
        let first_attempt = self
            .legacy_step_backfilled
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(thread_id.to_owned());
        if !first_attempt {
            return;
        }
        let service = self.clone();
        let tid = thread_id.to_owned();
        let (native_id, origin, claimed, targets) = snapshot;
        tokio::spawn(async move {
            let Ok(outcome) = tokio::task::spawn_blocking(move || {
                let mut no_cursor = None;
                source.lookup_inputs(
                    &mut no_cursor,
                    &targets,
                    input_receipt::LookupOptions {
                        claimed_steps: &claimed,
                        origin,
                        initial_skip: None,
                        full_rescan_from_since: true,
                        expect_existing_transcript: true,
                        timing: None,
                    },
                )
            })
            .await
            else {
                return;
            };
            if outcome.matched.is_empty() {
                return;
            }
            let mut saved = service.saved.lock().await;
            if let Some(c) = saved
                .conversations
                .get_mut(&tid)
                .filter(|c| c.can_accept_runtime_write() && c.native_id == native_id)
            {
                let mut changed = false;
                for hit in outcome.matched {
                    if !c.confirmed_input_steps.contains_key(&hit.item_id) {
                        c.confirmed_input_steps.insert(hit.item_id, hit.step_index);
                        changed = true;
                    }
                }
                if changed {
                    let _ = service.persist_locked(&mut saved, None).await;
                }
            }
        });
    }

    /// 阶段 0.6-1 / 0.6-2（R5 / C4 / M5）：重启后对仍未命中的待生效引导在后台完成核对。
    /// - `pass1_completed == true`（本机已完成第 1 遍）：隔 `steering_recheck_interval()` 做第 2 遍；
    /// - `pass1_completed == false`（如 WSL 启动时尚未解析目录或读盘失败）：完整做两遍核对且严格间隔 `steering_recheck_interval()`。
    /// 任一遍遇读盘失败均按 350ms -> 5s 退避重试直到得出 2.1 结局。
    pub(super) fn spawn_restart_pending_steering_recheck(
        self: &Arc<Self>,
        items: Vec<(String, bool)>,
    ) {
        if items.is_empty() {
            return;
        }
        for (thread_id, pass1_completed) in items {
            let service = self.clone();
            tokio::spawn(async move {
                if pass1_completed {
                    tokio::time::sleep(service.steering_recheck_interval()).await;
                }
                service
                    .run_reconcile_until_settled(thread_id, None, true, true, pass1_completed)
                    .await;
            });
        }
    }

    /// 阶段 0.6-1（M5）：后台按 350ms -> 5s 退避持续重试终态/重启两遍核对，直至所有待生效项得出 2.1 结局或会话消失。
    async fn run_reconcile_until_settled(
        self: &Arc<Self>,
        thread_id: String,
        turn_id: Option<String>,
        is_abnormal_end: bool,
        split_and_always_snapshot: bool,
        mut already_did_pass1: bool,
    ) {
        let mut backoff = Duration::from_millis(350);
        let max_backoff = Duration::from_millis(5_000);
        loop {
            if !self.is_accepting() {
                break;
            }
            match self
                .reconcile_pending_steerings_once(
                    &thread_id,
                    turn_id.as_deref(),
                    is_abnormal_end,
                    split_and_always_snapshot,
                    already_did_pass1,
                    2,
                )
                .await
            {
                ReconcileOnceStatus::NoPending => break,
                ReconcileOnceStatus::Settled => {
                    if split_and_always_snapshot {
                        self.publish(json!({
                            "method": "remote/resync",
                            "params": { "threadId": thread_id, "reason": "antigravity_restart_steering_reconciled" }
                        }));
                    }
                    break;
                }
                ReconcileOnceStatus::RetryLater => {
                    already_did_pass1 = false;
                    let interval = self.steering_recheck_interval();
                    let delay = if interval < Duration::from_millis(350) {
                        interval.max(Duration::from_millis(20))
                    } else {
                        backoff
                    };
                    tokio::time::sleep(delay).await;
                    backoff = (backoff * 2).min(max_backoff);
                }
            }
        }
        if let Some(tid) = turn_id.as_deref() {
            self.clear_soft_confirmed_unbound_turn(tid);
        }
    }

    pub(super) async fn reconcile_pending_steerings_once(
        &self,
        thread_id: &str,
        turn_id: Option<&str>,
        is_abnormal_end: bool,
        split_and_always_snapshot: bool,
        already_did_pass1: bool,
        max_pass_attempts: usize,
    ) -> ReconcileOnceStatus {
        let Some(PendingReconcileSnapshot {
            config,
            native_id,
            origin,
            expect_existing_transcript,
            claimed_steps,
            entries,
        }) = self
            .saved
            .read_snapshot()
            .conversations
            .get(thread_id)
            .and_then(|c| collect_pending_reconcile_snapshot(c, turn_id))
        else {
            return ReconcileOnceStatus::NoPending;
        };
        let runtime_source = if turn_id.is_some() {
            self.runtimes
                .lock()
                .await
                .get(thread_id)
                .filter(|rt| rt.native_session_id == native_id)
                .and_then(|rt| rt.receipt_source.clone())
        } else {
            None
        };
        let source = match runtime_source {
            Some(src) => Some(src),
            None => {
                // OPT-046（1-c4）：重启/后台待生效引导核对在触碰 WSL 9P 前先经 RequireRunning 门控，
                // Stopped WSL 保持 pending 并延迟重试，绝不经 9P 唤醒停机发行版。
                if !config.is_local() && !self.is_wsl_running(&config.distribution).await {
                    return ReconcileOnceStatus::RetryLater;
                }
                match self.resolve_gemini_root(&config).await {
                    Some(root) => {
                        if crate::wsl_gateway::guard_wsl_unc_path(
                            &root,
                            crate::wsl_gateway::WakePolicy::RequireRunning,
                        )
                        .await
                        .is_err()
                        {
                            return ReconcileOnceStatus::RetryLater;
                        }
                        input_receipt::Source::detect_from_root(root, &native_id, true)
                    }
                    None => None,
                }
            }
        };
        let outcome = self
            .verify_reconcile_entries_by_turn(VerifyReconcileEntriesRequest {
                thread_id,
                native_id: &native_id,
                turn_filter: turn_id,
                source,
                entries: &entries,
                initial_claimed_steps: claimed_steps,
                origin,
                expect_existing_transcript,
                already_did_pass1,
                max_pass_attempts,
            })
            .await;
        match outcome {
            VerifyTwiceOutcome::Settled {
                verdicts,
                alignment,
            } => {
                let (committed, queue_snapshot) = self
                    .commit_reconcile_verdicts(CommitReconcileRequest {
                        thread_id,
                        native_id: &native_id,
                        entries: &entries,
                        verdicts: &verdicts,
                        alignment: alignment.as_deref(),
                        is_abnormal_end,
                        split_and_always_snapshot,
                    })
                    .await;
                if let Some(snap) = queue_snapshot {
                    self.publish(queue_changed_event(snap));
                }
                if committed {
                    // 用户要求（AGY-017 时机 A）：两遍转录核对确认引导为 `Ineffective` 退回排队区、
                    // 且确认宿主已不再执行该请求后，按归一化正文与派发时间窗口精准清理信箱中未投递用户消息。
                    let host_idle_for_request = self
                        .saved
                        .read_snapshot()
                        .conversations
                        .get(thread_id)
                        .is_some_and(|c| {
                            c.native_id == native_id
                                && c.active_turn_id.as_deref().is_none_or(|active_tid| {
                                    c.turns
                                        .iter()
                                        .find(|t| t["id"] == active_tid)
                                        .is_none_or(|t| TurnRef::new(t).pending_prompts() == 0)
                                })
                        });
                    if host_idle_for_request {
                        let ineffective_targets: Vec<local_store::mailbox::MailboxCleanupTarget> =
                            entries
                                .iter()
                                .filter(|(_, _, target)| {
                                    matches!(
                                        verdicts.get(&target.item_id),
                                        Some(ReconcileVerdict::Ineffective)
                                    )
                                })
                                .filter_map(|(_, record, target)| {
                                    mailbox_cleanup_target_for_record(record, target.dispatched_at)
                                })
                                .collect();
                        if !ineffective_targets.is_empty() {
                            self.cleanup_undelivered_mailbox_user_messages(
                                &config,
                                &native_id,
                                local_store::mailbox::MailboxCleanupMode::Targeted(
                                    ineffective_targets,
                                ),
                                "steering_ineffective",
                            )
                            .await;
                        }
                    }
                }
                ReconcileOnceStatus::Settled
            }
            VerifyTwiceOutcome::NeedsRetry {
                partial_effective,
                alignment,
            } => {
                if !partial_effective.is_empty() {
                    let matched_entries: Vec<_> = entries
                        .iter()
                        .filter(|(_, _, t)| partial_effective.contains_key(&t.item_id))
                        .cloned()
                        .collect();
                    let _ = self
                        .commit_reconcile_verdicts(CommitReconcileRequest {
                            thread_id,
                            native_id: &native_id,
                            entries: &matched_entries,
                            verdicts: &partial_effective,
                            alignment: alignment.as_deref(),
                            is_abnormal_end,
                            split_and_always_snapshot: false,
                        })
                        .await;
                }
                ReconcileOnceStatus::RetryLater
            }
        }
    }

    /// OPT-061（第 3 轮 MUST-4）：按 `turn_id` 分组独立执行两遍核对（`turn_id.is_none()` 跨轮重启恢复时
    /// 彻底隔离不同轮次的前序步号下界，确保 `turn-2` 的 `bound_step=50` 绝不误杀 `turn-1` 已落盘引导 `step=22`）。
    async fn verify_reconcile_entries_by_turn(
        &self,
        req: VerifyReconcileEntriesRequest<'_>,
    ) -> VerifyTwiceOutcome {
        let VerifyReconcileEntriesRequest {
            thread_id,
            native_id,
            turn_filter,
            source,
            entries,
            initial_claimed_steps,
            origin,
            expect_existing_transcript,
            already_did_pass1,
            max_pass_attempts,
        } = req;
        let mut groups: Vec<(String, Vec<input_receipt::InputLookupTarget>)> = Vec::new();
        if let Some(tid) = turn_filter {
            groups.push((
                tid.to_owned(),
                entries.iter().map(|(_, _, t)| t.clone()).collect(),
            ));
        } else {
            for (tid, _, target) in entries {
                if let Some((_, list)) = groups.iter_mut().find(|(g_tid, _)| g_tid == tid) {
                    list.push(target.clone());
                } else {
                    groups.push((tid.clone(), vec![target.clone()]));
                }
            }
        }
        if groups.len() <= 1 {
            let (group_tid, targets) = groups.into_iter().next().unwrap_or_default();
            let prior_turn_ids = (!group_tid.is_empty())
                .then_some(group_tid)
                .into_iter()
                .collect::<Vec<_>>();
            let target_item_ids: HashSet<String> =
                targets.iter().map(|t| t.item_id.clone()).collect();
            let min_target_dispatched_at =
                targets.iter().map(|t| t.dispatched_at).min().unwrap_or(0);
            let turn_baseline_cursor =
                self.resolve_turn_baseline_cursor_for_reconcile(&prior_turn_ids, &[], None);
            return self
                .verify_targets_twice(VerifyTwiceRequest {
                    source,
                    targets,
                    claimed_steps: initial_claimed_steps,
                    origin,
                    expect_existing_transcript,
                    recheck_interval: self.steering_recheck_interval(),
                    already_did_pass1,
                    max_pass_attempts,
                    turn_baseline_cursor,
                    prior_preclaim: Some(PriorPreclaimContext {
                        thread_id: thread_id.to_owned(),
                        native_id: native_id.to_owned(),
                        turn_ids: prior_turn_ids,
                        target_item_ids,
                        min_target_dispatched_at,
                        fallback_soft_items: Vec::new(),
                    }),
                })
                .await;
        }
        let mut running_claimed = initial_claimed_steps;
        let mut merged_verdicts: HashMap<String, ReconcileVerdict> = HashMap::new();
        let mut any_needs_retry = false;
        let min_since = entries
            .iter()
            .map(|(_, _, t)| t.dispatched_at)
            .min()
            .unwrap_or(0);
        for (group_tid, targets) in groups {
            let prior_turn_ids = vec![group_tid];
            let target_item_ids: HashSet<String> =
                targets.iter().map(|t| t.item_id.clone()).collect();
            let min_target_dispatched_at =
                targets.iter().map(|t| t.dispatched_at).min().unwrap_or(0);
            let turn_baseline_cursor =
                self.resolve_turn_baseline_cursor_for_reconcile(&prior_turn_ids, &[], None);
            let group_outcome = self
                .verify_targets_twice(VerifyTwiceRequest {
                    source: source.clone(),
                    targets,
                    claimed_steps: running_claimed.clone(),
                    origin,
                    expect_existing_transcript,
                    recheck_interval: self.steering_recheck_interval(),
                    already_did_pass1,
                    max_pass_attempts,
                    turn_baseline_cursor,
                    prior_preclaim: Some(PriorPreclaimContext {
                        thread_id: thread_id.to_owned(),
                        native_id: native_id.to_owned(),
                        turn_ids: prior_turn_ids,
                        target_item_ids,
                        min_target_dispatched_at,
                        fallback_soft_items: Vec::new(),
                    }),
                })
                .await;
            match group_outcome {
                VerifyTwiceOutcome::Settled { verdicts, .. } => {
                    for (id, verdict) in verdicts {
                        if let ReconcileVerdict::Effective(ref hit) = verdict {
                            running_claimed.insert(hit.step_index);
                        }
                        merged_verdicts.insert(id, verdict);
                    }
                }
                VerifyTwiceOutcome::NeedsRetry {
                    partial_effective, ..
                } => {
                    any_needs_retry = true;
                    for (id, verdict) in partial_effective {
                        if let ReconcileVerdict::Effective(ref hit) = verdict {
                            running_claimed.insert(hit.step_index);
                        }
                        merged_verdicts.insert(id, verdict);
                    }
                }
            }
        }
        let has_effective = merged_verdicts
            .values()
            .any(|v| matches!(v, ReconcileVerdict::Effective(_)));
        let alignment = if has_effective && let Some(align_src) = source {
            tokio::task::spawn_blocking(move || align_src.read_alignment_rows(min_since))
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        if any_needs_retry {
            merged_verdicts.retain(|_, v| matches!(v, ReconcileVerdict::Effective(_)));
            VerifyTwiceOutcome::NeedsRetry {
                partial_effective: merged_verdicts,
                alignment,
            }
        } else {
            VerifyTwiceOutcome::Settled {
                verdicts: merged_verdicts,
                alignment,
            }
        }
    }

    async fn commit_reconcile_verdicts(
        &self,
        req: CommitReconcileRequest<'_>,
    ) -> (bool, Option<Value>) {
        let CommitReconcileRequest {
            thread_id,
            native_id,
            entries,
            verdicts,
            alignment,
            is_abnormal_end,
            split_and_always_snapshot,
        } = req;
        let mut saved = self.saved.lock().await;
        let Some(c) = saved
            .conversations
            .get_mut(thread_id)
            .filter(|c| c.can_accept_runtime_write() && c.native_id == native_id)
        else {
            return (false, None);
        };
        let returned_any =
            apply_reconcile_verdicts_to_conv(c, entries, verdicts, alignment, is_abnormal_end);
        if split_and_always_snapshot {
            let _ = Conversation::split_steered_turns_in_shared(&mut c.turns);
        }
        let snap = (split_and_always_snapshot || returned_any)
            .then(|| c.remote_queue.snapshot(thread_id, &self.epoch));
        let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
        saved.publish_now();
        (true, snap)
    }

    /// 阶段 0.6-1 / 0.6-2：轮次结束、停止、失败或 CLI 退出时，先按 2.1 核对两次再归位或退回排队区；
    /// 若遇临时读盘失败无法立刻读完，保留待生效状态并交由后台按 350ms -> 5s 持续确认到底，绝不谎报疑似输入。
    pub(super) async fn reconcile_pending_steerings_at_turn_end(
        &self,
        thread_id: &str,
        turn_id: &str,
        is_abnormal_end: bool,
    ) {
        if matches!(
            self.reconcile_pending_steerings_once(
                thread_id,
                Some(turn_id),
                is_abnormal_end,
                false,
                false,
                2,
            )
            .await,
            ReconcileOnceStatus::RetryLater
        ) {
            if let Some(service) = self.weak.upgrade() {
                let tid = thread_id.to_owned();
                let turn = turn_id.to_owned();
                tokio::spawn(async move {
                    service
                        .run_reconcile_until_settled(tid, Some(turn), is_abnormal_end, true, false)
                        .await;
                });
                return;
            }
        }
        // OPT-061（MUST-1）：仅当终态两遍核对已结案（或无待核对引导、或服务不可升级后台任务）时，才清理本轮软确认未绑记录。
        self.clear_soft_confirmed_unbound_turn(turn_id);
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
        let source = runtime
            .receipt_source
            .clone()
            .filter(|_| c.native_id == runtime.native_session_id);
        let mut exact_expected = source
            .as_ref()
            .and_then(|_| input_receipt::matchable_input(blocks, &c.turns))
            .filter(|expected| {
                !c.remote_queue
                    .has_conflicting_in_flight_prompt(message_id, &expected.text)
            });
        let promotion_matcher =
            input_receipt::input_matcher_for_blocks(blocks, exact_expected.as_ref());
        let origin = c.transcript_origin(false, 1);
        let active_turn = c
            .active_turn_id
            .as_deref()
            .and_then(|tid| c.turns.iter().find(|t| t["id"].as_str() == Some(tid)));
        let active_turn_started_ms = active_turn
            .and_then(|turn| turn["turnStartedAtMs"].as_u64())
            .unwrap_or(0);
        let initial_user_item = active_turn.and_then(|turn| {
            turn["items"]
                .as_array()
                .into_iter()
                .flatten()
                .chain(TurnRef::new(turn).pending_user_item())
                .find(|item| item["type"] == "userMessage")
        });
        let initial_user_item_id = initial_user_item
            .and_then(|item| item["id"].as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let initial_skip = initial_user_item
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

        let mut claimed_steps = c.claimed_input_steps();
        // OPT-061（MUST-3 / 复验 R-2 / #3）：仅针对当前活跃轮次中真实经 `acp_pipe_written` 软超时释放且尚未绑定
        // `confirmed_input_steps` 的前序受管 `userMessage` 执行受控同步回扫；
        // 优先使用派发 A 前记录的精确 `baseline_cursor` 增量扫描（`full_rescan_from_since: false`），
        // 物理隔离前 60s 内未记录步号的外部 CLI 同文历史消息，并在 A 仍未落盘时零缝隙接力游标。
        let soft_unbound_list = c
            .active_turn_id
            .as_deref()
            .map(|tid| self.soft_confirmed_unbound_items_for_turn(tid))
            .unwrap_or_default();
        let soft_unbound_map: HashMap<&str, &SoftConfirmedUnboundItem> = soft_unbound_list
            .iter()
            .map(|it| (it.item_id.as_str(), it))
            .collect();
        let initial_soft_record = initial_user_item_id
            .as_deref()
            .and_then(|iid| soft_unbound_map.get(iid).copied())
            .cloned();
        let initial_dispatched_at_ms = initial_soft_record
            .as_ref()
            .map(|r| r.dispatched_at_ms)
            .or_else(|| (active_turn_started_ms > 0).then_some(active_turn_started_ms));
        let initial_baseline_cursor = initial_soft_record
            .as_ref()
            .and_then(|r| r.baseline_cursor.clone());
        let mut unbound_prior: Vec<(String, input_receipt::InputLookupTarget, Option<String>)> =
            if soft_unbound_map.is_empty() {
                Vec::new()
            } else {
                active_turn
                    .into_iter()
                    .flat_map(|turn| {
                        turn["items"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .chain(TurnRef::new(turn).pending_user_item())
                    })
                    .filter(|item| {
                        item["type"] == "userMessage"
                            && item["pendingSteering"] != true
                            && item["clientId"].as_str() != Some(message_id)
                    })
                    .filter_map(|item| {
                        let item_id = item["id"].as_str().filter(|s| !s.is_empty())?;
                        let soft_rec = soft_unbound_map.get(item_id).copied()?;
                        if c.confirmed_input_steps.contains_key(item_id) {
                            return None;
                        }
                        let dispatched_at = soft_rec.dispatched_at_ms;
                        let norm_text = item["content"]
                            .as_array()
                            .and_then(|parts| {
                                parts
                                    .iter()
                                    .find(|p| p["type"] == "text")
                                    .and_then(|p| p["text"].as_str())
                            })
                            .map(|t| t.trim().to_owned())
                            .filter(|t| !t.is_empty());
                        Some((
                            item_id.to_owned(),
                            input_receipt::InputLookupTarget {
                                item_id: item_id.to_owned(),
                                matcher: input_receipt::fallback_matcher_for_item(item),
                                dispatched_at,
                            },
                            norm_text,
                        ))
                    })
                    .collect()
            };

        let mut rescan_cursor: Option<input_receipt::Cursor> = None;
        if !unbound_prior.is_empty()
            && let Some(src) = source.clone()
        {
            let prior_targets: Vec<input_receipt::InputLookupTarget> = unbound_prior
                .iter()
                .map(|(_, target, _)| target.clone())
                .collect();
            let scan_claimed = claimed_steps.clone();
            let expect_existing =
                c.expect_existing_transcript_for_turn(c.active_turn_id.as_deref());
            let initial_scan_cursor = initial_baseline_cursor.clone().or_else(|| {
                soft_unbound_list
                    .iter()
                    .find_map(|rec| rec.baseline_cursor.clone())
            });
            let use_full_rescan = initial_scan_cursor.is_none();
            if let Ok((scanned_cursor, outcome)) = tokio::task::spawn_blocking(move || {
                let mut cur = initial_scan_cursor;
                let out = src.lookup_inputs(
                    &mut cur,
                    &prior_targets,
                    input_receipt::LookupOptions {
                        claimed_steps: &scan_claimed,
                        origin,
                        initial_skip: None,
                        full_rescan_from_since: use_full_rescan,
                        expect_existing_transcript: expect_existing,
                        timing: None,
                    },
                );
                (cur, out)
            })
            .await
            {
                if !outcome.io_error {
                    rescan_cursor = scanned_cursor;
                }
                if !outcome.matched.is_empty() {
                    let mut matched_ids: HashSet<String> = HashSet::new();
                    {
                        let mut saved = self.saved.lock().await;
                        if let Some(conv) = saved.conversations.get_mut(&c.id).filter(|conv| {
                            conv.can_accept_runtime_write()
                                && conv.native_id == runtime.native_session_id
                        }) {
                            let mut changed = false;
                            for hit in &outcome.matched {
                                claimed_steps.insert(hit.step_index);
                                matched_ids.insert(hit.item_id.clone());
                                if let std::collections::btree_map::Entry::Vacant(slot) =
                                    conv.confirmed_input_steps.entry(hit.item_id.clone())
                                {
                                    slot.insert(hit.step_index);
                                    changed = true;
                                }
                            }
                            if changed {
                                let _ = self.persist_locked(&mut saved, None).await;
                            }
                        }
                    }
                    for id_done in &matched_ids {
                        self.clear_soft_confirmed_unbound_item(
                            c.active_turn_id.as_deref(),
                            id_done,
                        );
                    }
                    unbound_prior.retain(|(item_id, _, _)| !matched_ids.contains(item_id));
                }
            }
        }

        let initial_still_unbound = initial_user_item_id
            .as_deref()
            .is_some_and(|iid| unbound_prior.iter().any(|(id, _, _)| id == iid));
        if let Some(expected) = exact_expected.as_ref() {
            let expected_norm = expected.text.trim();
            let conflicts_unbound = unbound_prior.iter().any(|(_, _, prior_text)| {
                prior_text.as_deref() == Some(expected_norm) || expected_norm.is_empty()
            });
            if conflicts_unbound || initial_still_unbound {
                exact_expected = None;
            }
        }

        let skip_initial_even_nonempty = initial_still_unbound && initial_skip.is_some();
        // OPT-061（MUST-1 / MUST-3）：当同步回扫确认首条受管消息仍未落盘时，优先沿用同步回扫结束处游标，
        // 若同步回扫遇瞬态 I/O 失败则回退到发 A 前的 `initial_baseline_cursor`，仅两者皆为空时才新调 `source.baseline`，
        // 避免越过刚落盘的 A 并携跳过凭据误吞后续同文引导 B。
        let mut cursor = if skip_initial_even_nonempty {
            match rescan_cursor.or_else(|| initial_baseline_cursor.clone()) {
                Some(cur) => Some(cur),
                None => match source.clone() {
                    Some(src) => src.baseline(origin).await,
                    None => None,
                },
            }
        } else {
            match source.clone() {
                Some(src) => src.baseline(origin).await,
                None => None,
            }
        };
        if let Some(cur) = cursor.as_mut() {
            cur.clear_skip_initial_turn_user_once();
            if skip_initial_even_nonempty {
                cur.arm_skip_initial_turn_user_once(initial_skip.clone());
            } else if cur.is_uninitialized_empty() {
                cur.allow_skip_initial_turn_user_once(initial_skip.clone());
            }
        }
        SteeringReceiptPrep {
            source,
            cursor,
            exact_expected,
            promotion_matcher,
            origin,
            initial_skip,
            initial_user_item_id,
            initial_dispatched_at_ms,
            initial_baseline_cursor,
            skip_initial_even_nonempty,
            claimed_steps,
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
            .filter(|c| matches_writable_active_runtime(c, &runtime.native_session_id, turn_id))
            .and_then(|c| c.turns.iter().find(|t| t["id"] == turn_id))
            .is_some_and(|turn| {
                let tr = TurnRef::new(turn);
                !tr.stop_requested()
                    && !tr.prompt_error().is_some_and(Value::is_object)
                    && tr.pending_prompts() > 0
            })
    }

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

    fn prune_promoter_targets_and_snapshot(
        &self,
        turn_id: &str,
        wake: &Arc<tokio::sync::Notify>,
        keep: impl Fn(&input_receipt::InputLookupTarget) -> bool,
    ) -> Option<Vec<input_receipt::InputLookupTarget>> {
        let mut map = self
            .turn_steering_promoters
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let current = map.get(turn_id)?;
        if !Arc::ptr_eq(&current.wake, wake) {
            return None;
        }
        let mut guard = current.targets.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|t| keep(t));
        if guard.is_empty() {
            drop(guard);
            map.remove(turn_id);
            return None;
        }
        Some(guard.clone())
    }

    async fn run_steering_promotion_step(
        &self,
        turn_id: &str,
        promoter: &TurnSteeringPromoter,
        cursor: &mut Option<input_receipt::Cursor>,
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
        let Some(source) = promoter.runtime.receipt_source.clone() else {
            self.remove_promoter_if_same(turn_id, &promoter.wake);
            return PromotionStepOutcome::Done;
        };
        let live_state: Option<(HashSet<String>, HashSet<u64>, bool, bool)> = {
            let saved = self.saved.read_snapshot();
            saved
                .conversations
                .get(&promoter.thread_id)
                .filter(|c| matches_writable_active_runtime(c, &promoter.native_id, turn_id))
                .and_then(|c| {
                    let turn = c.turns.iter().find(|t| t["id"] == turn_id)?;
                    let ids = turn["items"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|item| {
                            item["type"] == "userMessage" && item["pendingSteering"] == true
                        })
                        .filter_map(|item| item["id"].as_str().map(str::to_owned))
                        .collect();
                    let claimed = c.claimed_input_steps();
                    let expect_existing = c.expect_existing_transcript_for_turn(Some(turn_id));
                    let initial_already_claimed = promoter
                        .initial_user_item_id
                        .as_deref()
                        .is_some_and(|iid| c.confirmed_input_steps.contains_key(iid));
                    Some((ids, claimed, expect_existing, initial_already_claimed))
                })
        };
        let Some((
            live_pending_ids,
            claimed_steps,
            expect_existing_transcript,
            initial_already_claimed,
        )) = live_state
        else {
            self.remove_promoter_if_same(turn_id, &promoter.wake);
            return PromotionStepOutcome::Done;
        };
        let Some(snapshot_targets) =
            self.prune_promoter_targets_and_snapshot(turn_id, &promoter.wake, |t| {
                live_pending_ids.contains(&t.item_id)
            })
        else {
            return PromotionStepOutcome::Done;
        };
        if promoter.reset_cursor.swap(false, Ordering::AcqRel) {
            *cursor = None;
        }
        let mut local_cursor = cursor.clone();
        let origin = promoter.origin;
        // 若首条受管消息已被后台 backfill 认领进 `confirmed_input_steps`，立即解除跳过凭据防误吞后续同文引导。
        let (initial_skip, allow_nonempty_skip, initial_skip_since_ms) = if initial_already_claimed
        {
            if let Some(cur) = local_cursor.as_mut() {
                cur.clear_skip_initial_turn_user_once();
            }
            (None, false, None)
        } else {
            // OPT-061（复验 #3）：游标缺失或被重置且首条软超时前序消息 A 仍未绑定步号时，
            // 优先回退到派发 A 前的精确基线游标并武装跳过，避免 `cursor_before(T_B)` 在相隔 >60s 时越过 A 误吞 B。
            if local_cursor.is_none()
                && promoter.skip_initial_even_nonempty
                && let Some(mut base_cur) = promoter.initial_baseline_cursor.clone()
            {
                base_cur.arm_skip_initial_turn_user_once(promoter.initial_skip.clone());
                local_cursor = Some(base_cur);
            }
            (
                promoter.initial_skip.clone(),
                promoter.skip_initial_even_nonempty,
                promoter.initial_dispatched_at_ms,
            )
        };
        let min_since = snapshot_targets
            .iter()
            .map(|t| t.dispatched_at)
            .min()
            .unwrap_or_else(now_ms);
        let Ok((next_cursor, outcome, alignment_rows)) = tokio::task::spawn_blocking(move || {
            let opts = input_receipt::LookupOptions {
                claimed_steps: &claimed_steps,
                origin,
                initial_skip: initial_skip.as_ref(),
                full_rescan_from_since: false,
                expect_existing_transcript,
                timing: None,
            };
            let result = if allow_nonempty_skip {
                source.lookup_inputs_allowing_nonempty_initial_skip(
                    &mut local_cursor,
                    &snapshot_targets,
                    opts,
                    initial_skip_since_ms,
                )
            } else {
                source.lookup_inputs(&mut local_cursor, &snapshot_targets, opts)
            };
            let align = if result.matched.is_empty() {
                None
            } else {
                source.read_alignment_rows(min_since)
            };
            (local_cursor, result, align)
        })
        .await
        else {
            return PromotionStepOutcome::IoErrorRetry;
        };
        *cursor = next_cursor;
        // OPT-061（MUST-3）：后台晋升器跳过刚落盘的首条初始 `USER_INPUT` 时顺手将其 `step_index`
        // 认领写入 `confirmed_input_steps`，确保首条消息立刻绑定正确步号、即使其独立 backfill 尚在休眠。
        if let (Some(initial_step), Some(initial_item_id)) = (
            outcome.skipped_initial_step,
            promoter.initial_user_item_id.as_deref(),
        ) {
            let mut saved = self.saved.lock().await;
            if let Some(c) = saved
                .conversations
                .get_mut(&promoter.thread_id)
                .filter(|c| {
                    c.can_accept_runtime_write()
                        && c.native_id == promoter.native_id
                        && !c.confirmed_input_steps.contains_key(initial_item_id)
                })
            {
                c.confirmed_input_steps
                    .insert(initial_item_id.to_owned(), initial_step);
                let _ = self.persist_locked(&mut saved, None).await;
            }
            drop(saved);
            self.clear_soft_confirmed_unbound_item(Some(turn_id), initial_item_id);
        }
        if !outcome.matched.is_empty() {
            self.promote_pending_steering_items(
                &promoter.thread_id,
                turn_id,
                &promoter.native_id,
                &outcome.matched,
                alignment_rows.as_deref(),
            )
            .await;
            let matched_ids: HashSet<&str> =
                outcome.matched.iter().map(|m| m.item_id.as_str()).collect();
            if self
                .prune_promoter_targets_and_snapshot(turn_id, &promoter.wake, |t| {
                    !matched_ids.contains(t.item_id.as_str())
                })
                .is_none()
            {
                PromotionStepOutcome::Done
            } else {
                PromotionStepOutcome::MatchedContinue
            }
        } else if outcome.io_error {
            // 阶段 0.6-1（R2）：读取失败只推迟下次确认，绝不删除查找器。
            PromotionStepOutcome::IoErrorRetry
        } else {
            PromotionStepOutcome::Pending
        }
    }

    fn collect_unregistered_earlier_pending_targets(
        &self,
        thread_id: &str,
        turn_id: &str,
        current_item_id: &str,
        existing_targets: &[input_receipt::InputLookupTarget],
    ) -> Vec<input_receipt::InputLookupTarget> {
        let saved = self.saved.read_snapshot();
        let Some(c) = saved.conversations.get(thread_id) else {
            return Vec::new();
        };
        let Some(turn) = c.turns.iter().find(|t| t["id"] == turn_id) else {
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
            let dispatched_at = c
                .pending_steering_records
                .get(item_id)
                .map(|r| r.dispatched_at_ms)
                .or_else(|| item["sentAtMs"].as_u64())
                .unwrap_or_else(now_ms);
            let matcher = c
                .pending_steering_records
                .get(item_id)
                .map(|r| input_receipt::matcher_for_pending_record(r, Some(item)))
                .unwrap_or_else(|| input_receipt::fallback_matcher_for_item(item));
            earlier.push(input_receipt::InputLookupTarget {
                item_id: item_id.to_owned(),
                matcher,
                dispatched_at,
            });
        }
        earlier
    }

    fn register_steering_promotion(self: &Arc<Self>, req: RegisterPromotionRequest<'_>) {
        let RegisterPromotionRequest {
            thread_id,
            turn_id,
            runtime,
            mut cursor,
            origin,
            initial_skip,
            initial_user_item_id,
            initial_dispatched_at_ms,
            initial_baseline_cursor,
            skip_initial_even_nonempty,
            target,
        } = req;
        // 阶段 0.6-1（R1）：即使发出前读取起点失败（cursor == None），只要运行时存在本地转录源，
        // 仍必须启动后台确认任务，由唯一查找函数自动回扫重建起点，绝不放弃。
        if runtime.receipt_source.is_none() {
            return;
        }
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
            let added_earlier = !earlier_fallback.is_empty();
            for prior in earlier_fallback {
                if !targets.iter().any(|t| t.item_id == prior.item_id) {
                    targets.push(prior);
                }
            }
            if !targets.iter().any(|t| t.item_id == target.item_id) {
                targets.push(target);
            }
            if added_earlier {
                existing.reset_cursor.store(true, Ordering::Release);
            }
            existing.wake.notify_waiters();
            return;
        }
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
            origin,
            initial_skip,
            initial_user_item_id,
            initial_dispatched_at_ms,
            initial_baseline_cursor,
            skip_initial_even_nonempty,
            wake: wake.clone(),
            targets: Arc::new(std::sync::Mutex::new(initial_targets)),
            last_sync_probe_ms: Arc::new(AtomicU64::new(0)),
            urgent_sync: Arc::new(AtomicBool::new(false)),
            reset_cursor: Arc::new(AtomicBool::new(false)),
            scan_req_seq: Arc::new(AtomicU64::new(0)),
            scan_done_tx,
        };
        map.insert(turn_id.to_owned(), promoter.clone());
        drop(map);

        let service = self.clone();
        let active_turn_id = turn_id.to_owned();
        tokio::spawn(async move {
            let mut consecutive_failures = 0u32;
            loop {
                let notified = promoter.wake.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let req_at_start = promoter.scan_req_seq.load(Ordering::Acquire);

                let outcome = service
                    .run_steering_promotion_step(&active_turn_id, &promoter, &mut cursor)
                    .await;
                match outcome {
                    PromotionStepOutcome::Done => {
                        if service.try_finish_promoter_if_empty(&active_turn_id, &promoter.wake) {
                            promoter.scan_done_tx.send_modify(|done| *done = u64::MAX);
                            break;
                        }
                        promoter.scan_done_tx.send_modify(|done| {
                            if *done < req_at_start {
                                *done = req_at_start;
                            }
                        });
                    }
                    PromotionStepOutcome::MatchedContinue => {
                        consecutive_failures = 0;
                        continue;
                    }
                    PromotionStepOutcome::Pending | PromotionStepOutcome::IoErrorRetry => {
                        let wait_for = match outcome {
                            PromotionStepOutcome::IoErrorRetry => {
                                consecutive_failures = consecutive_failures.saturating_add(1);
                                input_receipt::next_lookup_backoff_delay(consecutive_failures)
                            }
                            _ => {
                                consecutive_failures = 0;
                                input_receipt::LOOKUP_BACKOFF_INITIAL
                            }
                        };
                        promoter.scan_done_tx.send_modify(|done| {
                            if *done < req_at_start {
                                *done = req_at_start;
                            }
                        });
                        if promoter.scan_req_seq.load(Ordering::Acquire) > req_at_start {
                            continue;
                        }
                        tokio::select! {
                            _ = &mut notified => {}
                            _ = tokio::time::sleep(wait_for) => {}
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
        matched: &[input_receipt::MatchedInput],
        alignment_rows: Option<&[input_receipt::NativeAlignmentRow]>,
    ) {
        if matched.is_empty() || self.deletions.confirmed_thread(thread_id) {
            return;
        }
        let mut sorted = matched.to_vec();
        sorted.sort_by_key(|m| m.step_index);
        let (emitted, reordered_middle, native_snapshot) = {
            let mut saved = self.saved.lock().await;
            let Some(c) = saved
                .conversations
                .get_mut(thread_id)
                .filter(|c| matches_writable_active_runtime(c, native_id, turn_id))
            else {
                return;
            };
            let (reordered_middle, emitted) =
                promote_hits_in_conv_turn(c, turn_id, &sorted, alignment_rows);
            if emitted.is_empty() {
                return;
            }
            let native_snapshot = c.native_id.clone();
            let _ = self.persist_locked(&mut saved, Some(thread_id)).await;
            saved.publish_now();
            (emitted, reordered_middle, native_snapshot)
        };
        for item in emitted {
            let clean = decorate_emitted_item(thread_id, &native_snapshot, item);
            self.publish(json!({
                "method": "item/updated",
                "params": { "threadId": thread_id, "turnId": turn_id, "item": clean }
            }));
        }
        if reordered_middle {
            self.publish(json!({
                "method": "remote/resync",
                "params": { "threadId": thread_id, "reason": "antigravity_steering_aligned" }
            }));
        }
    }

    /// 当引导在尚未进入正文（仍在队列 `sending` 态）时收到 `cancelled` 或 CLI 进程退出断连，
    /// 按 2.1 核对原生记录两次：命中则正式确认，确认未生效则退回排队区原位标“已暂停”，认不出则标“待核对”。
    async fn handle_unaccepted_steering_interrupted_or_exited(
        self: &Arc<Self>,
        ctx: &UnacceptedSteeringContext<'_>,
        receipt: UnacceptedSteeringReceipt,
        matcher: input_receipt::InputMatcher,
        fallback_reason: String,
    ) -> anyhow::Result<Value> {
        let item_id = ctx.item_id.to_owned();
        let target = input_receipt::InputLookupTarget {
            item_id: item_id.clone(),
            matcher,
            dispatched_at: ctx.dispatched_at,
        };
        let (expect_existing_transcript, latest_claimed) = self
            .saved
            .read_snapshot()
            .conversations
            .get(ctx.id)
            .map(|c| {
                (
                    c.expect_existing_transcript_for_turn(Some(ctx.turn_id)),
                    c.claimed_input_steps(),
                )
            })
            .unwrap_or((false, HashSet::new()));
        let mut claimed_steps = receipt.claimed_steps;
        claimed_steps.extend(latest_claimed);
        let fallback_soft_items: Vec<SoftConfirmedUnboundItem> = receipt
            .initial_user_item_id
            .clone()
            .map(|iid| SoftConfirmedUnboundItem {
                item_id: iid,
                dispatched_at_ms: receipt
                    .initial_dispatched_at_ms
                    .unwrap_or(ctx.dispatched_at),
                baseline_cursor: receipt.initial_baseline_cursor.clone(),
            })
            .into_iter()
            .collect();
        let prior_turn_ids = vec![ctx.turn_id.to_owned()];
        let turn_baseline_cursor = self.resolve_turn_baseline_cursor_for_reconcile(
            &prior_turn_ids,
            &fallback_soft_items,
            receipt.initial_baseline_cursor.clone(),
        );
        let mut target_item_ids = HashSet::new();
        target_item_ids.insert(item_id.clone());
        let (verdicts, needs_retry) = match self
            .verify_targets_twice(VerifyTwiceRequest {
                source: receipt.source,
                targets: vec![target],
                claimed_steps,
                origin: receipt.origin,
                expect_existing_transcript,
                recheck_interval: self.steering_recheck_interval(),
                already_did_pass1: false,
                max_pass_attempts: 3,
                turn_baseline_cursor,
                prior_preclaim: Some(PriorPreclaimContext {
                    thread_id: ctx.id.to_owned(),
                    native_id: ctx.runtime.native_session_id.clone(),
                    turn_ids: prior_turn_ids,
                    target_item_ids,
                    min_target_dispatched_at: ctx.dispatched_at,
                    fallback_soft_items,
                }),
            })
            .await
        {
            VerifyTwiceOutcome::Settled { verdicts, .. } => (verdicts, false),
            VerifyTwiceOutcome::NeedsRetry {
                partial_effective, ..
            } => (partial_effective, true),
        };
        if needs_retry && !verdicts.contains_key(&item_id) {
            // R5：读盘失败或已有输出时文件暂缺，只能推迟下一次确认，绝不能按 Suspected 结束确认锁死队列。
            let res = self
                .confirm_steering_message_with_boundary(ConfirmSteeringRequest {
                    id: ctx.id,
                    native_id: &ctx.runtime.native_session_id,
                    turn_id: ctx.turn_id,
                    message: ctx.message,
                    acp_text: ctx.acp_text,
                    inline_files: ctx.inline_files,
                    dispatched_blocks: ctx.blocks,
                    dispatched_at: ctx.dispatched_at,
                    matched_step: None,
                    mode: SteeringConfirmMode::PendingReconcileRetry,
                    injected_side_boundary: ctx.injected_side_boundary,
                })
                .await;
            if res.is_ok() {
                let service = self.clone();
                let tid = ctx.id.to_owned();
                let turn_id = ctx.turn_id.to_owned();
                tokio::spawn(async move {
                    service
                        .run_reconcile_until_settled(tid, Some(turn_id), true, true, false)
                        .await;
                });
                return res;
            }
            if let Err(failure) = &res {
                self.steering_delivery_failed(ctx.id, &ctx.message.id, failure)
                    .await;
            }
            return res;
        }
        match verdicts
            .get(&item_id)
            .cloned()
            .unwrap_or(ReconcileVerdict::Suspected)
        {
            ReconcileVerdict::Effective(hit) => {
                self.confirm_steering_message_with_boundary(ConfirmSteeringRequest {
                    id: ctx.id,
                    native_id: &ctx.runtime.native_session_id,
                    turn_id: ctx.turn_id,
                    message: ctx.message,
                    acp_text: ctx.acp_text,
                    inline_files: ctx.inline_files,
                    dispatched_blocks: ctx.blocks,
                    dispatched_at: ctx.dispatched_at,
                    matched_step: Some(hit.step_index),
                    mode: SteeringConfirmMode::Direct {
                        require_active: false,
                        confirm_by: "transcript_receipt",
                    },
                    injected_side_boundary: ctx.injected_side_boundary,
                })
                .await
            }
            ReconcileVerdict::Ineffective => {
                let (queue_snapshot, cleanup_ctx) = {
                    let mut saved = self.saved.lock().await;
                    if let Some(c) = saved
                        .conversations
                        .get_mut(ctx.id)
                        .filter(|c| c.can_accept_runtime_write())
                    {
                        let (before_ids, after_ids) =
                            c.remote_queue.visible_ids_around(&ctx.message.id);
                        let (expected_text, media_count) =
                            input_receipt::extract_blocks_text_and_media(ctx.blocks);
                        let record = PendingSteeringRecord {
                            item_id,
                            turn_id: ctx.turn_id.to_owned(),
                            message_id: ctx.message.id.clone(),
                            payload: ctx.message.payload.clone(),
                            compact: ctx.message.compact,
                            queued_created_at: ctx.message.created_at,
                            dispatched_at_ms: ctx.dispatched_at,
                            before_ids,
                            after_ids,
                            direct: ctx.message.direct,
                            expected_text,
                            media_count,
                            injected_side_boundary: ctx.injected_side_boundary,
                        };
                        c.remote_queue.restore_returned_steering(
                            &record,
                            queue::ReturnedSteeringQueueMode::PausedAtOriginal {
                                reason: PAUSED_UNEFFECTIVE_REASON.into(),
                            },
                        );
                        for turn in &mut c.turns {
                            if TurnRef::new(turn).side_boundary_steering_id()
                                == Some(ctx.message.id.as_str())
                            {
                                TurnMut::new(turn).clear_side_boundary_steering_id();
                            }
                        }
                        let snap = c.remote_queue.snapshot(ctx.id, &self.epoch);
                        let target = mailbox_cleanup_target_for_record(&record, ctx.dispatched_at);
                        let cfg = c.config.clone();
                        let _ = self.persist_locked(&mut saved, Some(ctx.id)).await;
                        saved.publish_now();
                        (Some(snap), target.map(|t| (cfg, t)))
                    } else {
                        (None, None)
                    }
                };
                if let Some(snap) = queue_snapshot {
                    self.publish(queue_changed_event(snap));
                }
                if let Some((cfg, target)) = cleanup_ctx {
                    self.cleanup_undelivered_mailbox_user_messages(
                        &cfg,
                        &ctx.runtime.native_session_id,
                        local_store::mailbox::MailboxCleanupMode::Targeted(vec![target]),
                        "steering_unaccepted_ineffective",
                    )
                    .await;
                }
                Err(error(409, PAUSED_UNEFFECTIVE_REASON))
            }
            ReconcileVerdict::Suspected => {
                let mut err = ApiError::new(503, fallback_reason);
                err.outcome_unknown = true;
                let failure = anyhow::Error::from(err);
                self.steering_delivery_failed(ctx.id, &ctx.message.id, &failure)
                    .await;
                Err(failure)
            }
        }
    }

    /// 阶段 0.6-2：收敛在早认窗口内尚未确认接单即返回终态的引导 RPC。
    async fn settle_unaccepted_steering_reply(
        self: &Arc<Self>,
        ctx: &UnacceptedSteeringContext<'_>,
        mut receipt: UnacceptedSteeringReceipt,
        reply: anyhow::Result<Value>,
    ) -> (anyhow::Result<Value>, anyhow::Result<Value>) {
        match reply {
            Ok(value) => {
                let is_cancelled = value["stopReason"].as_str().is_some_and(|s| {
                    matches!(s, "cancelled" | "canceled") || s.eq_ignore_ascii_case("cancelled")
                });
                if is_cancelled {
                    let res = if let Some(matcher) = receipt.promotion_matcher.take() {
                        self.handle_unaccepted_steering_interrupted_or_exited(
                            ctx,
                            receipt,
                            matcher,
                            "引导在停止前状态待核对，未自动重发".into(),
                        )
                        .await
                    } else {
                        Err(error(409, PAUSED_UNEFFECTIVE_REASON))
                    };
                    return (res, Ok(value));
                }
                let res = self
                    .confirm_steering_message_with_boundary(ConfirmSteeringRequest {
                        id: ctx.id,
                        native_id: &ctx.runtime.native_session_id,
                        turn_id: ctx.turn_id,
                        message: ctx.message,
                        acp_text: ctx.acp_text,
                        inline_files: ctx.inline_files,
                        dispatched_blocks: ctx.blocks,
                        dispatched_at: ctx.dispatched_at,
                        matched_step: None,
                        mode: SteeringConfirmMode::PromptComplete {
                            allow_pending_if_superseded: true,
                        },
                        injected_side_boundary: ctx.injected_side_boundary,
                    })
                    .await;
                if let Err(failure) = &res {
                    self.steering_delivery_failed(ctx.id, &ctx.message.id, failure)
                        .await;
                } else if res
                    .as_ref()
                    .is_ok_and(|body| body["pendingSteering"] == true)
                    && let Some(matcher) = receipt.promotion_matcher.take()
                {
                    self.register_steering_promotion(RegisterPromotionRequest {
                        thread_id: ctx.id,
                        turn_id: ctx.turn_id,
                        runtime: ctx.runtime,
                        cursor: receipt.cursor,
                        origin: receipt.origin,
                        initial_skip: receipt.initial_skip,
                        initial_user_item_id: receipt.initial_user_item_id,
                        initial_dispatched_at_ms: receipt.initial_dispatched_at_ms,
                        initial_baseline_cursor: receipt.initial_baseline_cursor,
                        skip_initial_even_nonempty: receipt.skip_initial_even_nonempty,
                        target: input_receipt::InputLookupTarget {
                            item_id: ctx.item_id.to_owned(),
                            matcher,
                            dispatched_at: ctx.dispatched_at,
                        },
                    });
                } else if let Some(matcher) = receipt.promotion_matcher.take() {
                    self.spawn_backfill_input_step_index(
                        ctx.id.to_owned(),
                        ctx.runtime.native_session_id.clone(),
                        receipt.source,
                        receipt.cursor,
                        input_receipt::InputLookupTarget {
                            item_id: ctx.item_id.to_owned(),
                            matcher,
                            dispatched_at: ctx.dispatched_at,
                        },
                        receipt.origin,
                    );
                }
                (res, Ok(value))
            }
            Err(failure) => {
                let unknown = failure
                    .downcast_ref::<ApiError>()
                    .is_some_and(|e| e.outcome_unknown);
                if unknown
                    && !ctx.runtime.client.is_live()
                    && let Some(matcher) = receipt.promotion_matcher.take()
                {
                    let res = self
                        .handle_unaccepted_steering_interrupted_or_exited(
                            ctx,
                            receipt,
                            matcher,
                            failure.to_string(),
                        )
                        .await;
                    (res, Ok(json!({})))
                } else {
                    self.steering_delivery_failed(ctx.id, &ctx.message.id, &failure)
                        .await;
                    (Err(failure), Ok(json!({})))
                }
            }
        }
    }

    pub(super) async fn deliver_steering(
        self: &Arc<Self>,
        req: DeliverSteeringRequest,
    ) -> anyhow::Result<Value> {
        let DeliverSteeringRequest {
            id,
            runtime,
            message,
            turn_id,
            blocks,
            acp_text,
            inline_files,
            receipt_prep,
            mut superseded_rx,
            superseded_before,
            injected_side_boundary,
        } = req;
        let (sender, received) = oneshot::channel();
        let service = self.clone();
        let recovery_id = id.clone();
        let recovery_message = message.id.clone();
        // 用户要求（2026-12-07）ACP 内采用双层状态模型 + 秒级接单（不强杀慢步骤）：
        // 独立任务持有原 RPC，调用方取消等待也不取消原请求或丢失结果；
        // 优先凭转录落盘直认或前序 prompt 正常让位信号秒级确认，阶段 0.6-1 取消 15s 上限并由后台持续确认至四种结局之一。
        crate::execution::transport("antigravity-acp-stdio", "steerQueued", true);
        let timing = crate::send_timing::current();
        tokio::spawn(crate::send_timing::optional_scope(timing, async move {
            let (written, write_observed) = oneshot::channel();
            // 阶段 0.6-6（P9）：统一以交给 CLI 的时刻作为 sentAtMs 与原生查找起点，而非排队时刻。
            let dispatched_at = now_ms();
            let blocks_for_record = blocks.clone();
            let prompt = runtime.client.session_prompt_observing_write(
                &runtime.native_session_id,
                blocks,
                Some(written),
            );
            tokio::pin!(prompt);
            let SteeringReceiptPrep {
                source,
                mut cursor,
                exact_expected,
                promotion_matcher,
                origin,
                initial_skip,
                initial_user_item_id,
                initial_dispatched_at_ms,
                initial_baseline_cursor,
                skip_initial_even_nonempty,
                claimed_steps,
            } = receipt_prep;
            let item_id = format!("{turn_id}-steer-{}", message.id);
            let direct_target = exact_expected.and_then(|expected| {
                // 首轮未建盘空游标或前序首条受管消息尚未落盘时不走早期直认，避免越序抢认；交由 Superseded 后台晋升处理。
                if skip_initial_even_nonempty
                    || cursor
                        .as_ref()
                        .is_some_and(input_receipt::Cursor::is_uninitialized_empty)
                {
                    return None;
                }
                Some(input_receipt::InputLookupTarget {
                    item_id: item_id.clone(),
                    matcher: input_receipt::InputMatcher::Exact(expected),
                    dispatched_at,
                })
            });
            let direct_source = source.clone();
            let direct_cursor = cursor.clone();
            let direct_claimed = claimed_steps.clone();
            let direct_initial = initial_skip.clone();
            let early_ack = async {
                if write_observed.await.is_err() {
                    crate::send_timing::checkpoint(
                        "agy_transcript_rejected",
                        json!({"reason":"write_not_observed"}),
                    );
                    return EarlySteeringAck::None;
                }
                let verify_fut = input_receipt::observe_input_if_runtime_alive(
                    input_receipt::ObserveInputRequest {
                        source: direct_source,
                        cursor: direct_cursor,
                        target: direct_target,
                        claimed_steps: direct_claimed,
                        origin,
                        initial_skip: direct_initial,
                        written: None,
                    },
                    &service.runtimes,
                    &id,
                    &runtime,
                );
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
                            if let Some(hit) = matched {
                                return EarlySteeringAck::Transcript(hit);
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
            let mut promotion_matcher = Some(promotion_matcher);
            let reply = match race_prompt_against_early_ack(&mut prompt, &mut early_ack).await {
                SteeringSettleRace::PromptFinished(reply) => reply,
                SteeringSettleRace::EarlyAck(ack) => {
                    let make_confirm_req = |matched_step, mode| ConfirmSteeringRequest {
                        id: &id,
                        native_id: &runtime.native_session_id,
                        turn_id: &turn_id,
                        message: &message,
                        acp_text: acp_text.as_deref(),
                        inline_files: &inline_files,
                        dispatched_blocks: &blocks_for_record,
                        dispatched_at,
                        matched_step,
                        mode,
                        injected_side_boundary,
                    };
                    match ack {
                        EarlySteeringAck::Transcript(hit) => {
                            accepted = true;
                            let result = service
                                .confirm_steering_message_with_boundary(make_confirm_req(
                                    Some(hit.step_index),
                                    SteeringConfirmMode::Direct {
                                        require_active: true,
                                        confirm_by: "transcript_receipt",
                                    },
                                ))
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
                                .confirm_steering_message_with_boundary(make_confirm_req(
                                    None,
                                    SteeringConfirmMode::PendingSuperseded,
                                ))
                                .await;
                            match &result {
                                Ok(_) => {
                                    if let Some(matcher) = promotion_matcher.take() {
                                        service.register_steering_promotion(
                                            RegisterPromotionRequest {
                                                thread_id: &id,
                                                turn_id: &turn_id,
                                                runtime: &runtime,
                                                cursor: cursor.take(),
                                                origin,
                                                initial_skip: initial_skip.clone(),
                                                initial_user_item_id: initial_user_item_id.clone(),
                                                initial_dispatched_at_ms,
                                                initial_baseline_cursor: initial_baseline_cursor
                                                    .clone(),
                                                skip_initial_even_nonempty,
                                                target: input_receipt::InputLookupTarget {
                                                    item_id: item_id.clone(),
                                                    matcher,
                                                    dispatched_at,
                                                },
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
                let ctx = UnacceptedSteeringContext {
                    id: &id,
                    runtime: &runtime,
                    turn_id: &turn_id,
                    item_id: &item_id,
                    message: &message,
                    acp_text: acp_text.as_deref(),
                    inline_files: &inline_files,
                    blocks: &blocks_for_record,
                    dispatched_at,
                    injected_side_boundary,
                };
                let receipt = UnacceptedSteeringReceipt {
                    source,
                    cursor: cursor.take(),
                    promotion_matcher: promotion_matcher.take(),
                    origin,
                    initial_skip,
                    initial_user_item_id,
                    initial_dispatched_at_ms,
                    initial_baseline_cursor,
                    skip_initial_even_nonempty,
                    claimed_steps,
                };
                let (result, finish) = service
                    .settle_unaccepted_steering_reply(&ctx, receipt, reply)
                    .await;
                let _ = sender.take().unwrap().send(result);
                finish
            } else {
                reply
            };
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

    async fn read_direct_steering_alignment(
        &self,
        id: &str,
        native_id: &str,
        effective_sent_at: u64,
        matched_step: Option<u64>,
        mode: &SteeringConfirmMode,
    ) -> Option<Vec<input_receipt::NativeAlignmentRow>> {
        if matched_step.is_none() || !matches!(mode, SteeringConfirmMode::Direct { .. }) {
            return None;
        }
        let source = self
            .runtimes
            .lock()
            .await
            .get(id)
            .filter(|rt| rt.native_session_id == native_id)
            .and_then(|rt| rt.receipt_source.clone())?;
        tokio::task::spawn_blocking(move || source.read_alignment_rows(effective_sent_at))
            .await
            .ok()
            .flatten()
    }

    fn resolve_steering_confirmation_mode(
        mode: &SteeringConfirmMode,
        turn: &Value,
        turn_is_active: bool,
        matched_step: Option<u64>,
    ) -> (bool, &'static str) {
        let has_earlier_pending = turn["items"]
            .as_array()
            .is_some_and(|items| projection::timeline_end(items) < items.len());
        let pending_steering = match mode {
            SteeringConfirmMode::Direct { .. } => {
                // C3 + FIFO 不变量：无原生 step_index 且前序已有待生效引导时，不得倒插在更早的待生效引导之前，
                // 也绝不能未经原生核对就把前序待生效引导强行转正；本条留在尾部待生效层等待统一原生核对。
                matched_step.is_none() && has_earlier_pending
            }
            SteeringConfirmMode::PendingSuperseded | SteeringConfirmMode::PendingReconcileRetry => {
                true
            }
            SteeringConfirmMode::PromptComplete {
                allow_pending_if_superseded,
            } => {
                let tr = TurnRef::new(turn);
                (matched_step.is_none() && has_earlier_pending)
                    || (*allow_pending_if_superseded
                        && turn_is_active
                        && !tr.stop_requested()
                        && !tr.prompt_error().is_some_and(Value::is_object)
                        && tr.pending_prompts() > 1)
            }
        };
        let confirm_by = match mode {
            SteeringConfirmMode::Direct { confirm_by, .. } => confirm_by,
            SteeringConfirmMode::PendingSuperseded => "prompt_superseded",
            SteeringConfirmMode::PendingReconcileRetry => "pending_reconcile_retry",
            SteeringConfirmMode::PromptComplete { .. } => {
                if pending_steering {
                    "prompt_superseded"
                } else {
                    "prompt_complete"
                }
            }
        };
        (pending_steering, confirm_by)
    }

    fn publish_confirmed_steering_events_and_receipt(
        &self,
        outcome: ConfirmedSteeringCommit<'_>,
    ) -> Value {
        let ConfirmedSteeringCommit {
            id,
            turn_id,
            message,
            item,
            effective_sent_at,
            inserted,
            pending_steering,
            confirm_by,
            extra_emitted,
            reordered_middle,
            native_snapshot,
            queue_snapshot,
        } = outcome;
        // 阶段 0.6-3：推送严格先于 HTTP 回执发出，且正文出现与排队行消失零 `.await` 同步连续推送。
        for updated_item in extra_emitted {
            let clean = decorate_emitted_item(id, &native_snapshot, updated_item);
            self.publish(json!({
                "method": "item/updated",
                "params": { "threadId": id, "turnId": turn_id, "item": clean }
            }));
        }
        if inserted {
            let clean = super::turn_sync::sanitize_emitted_item(item);
            self.publish(json!({
                "method": "item/updated",
                "params": { "threadId": id, "turnId": turn_id, "item": clean }
            }));
            if reordered_middle {
                self.publish(json!({
                    "method": "remote/resync",
                    "params": { "threadId": id, "reason": "antigravity_steering_aligned" }
                }));
            }
        }
        self.publish(queue_changed_event(queue_snapshot));
        if inserted && let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller.engines.conversation_naming().accepted_existing(
                id,
                &message.payload,
                &json!({
                    "ok": true,
                    "threadId": id,
                    "clientUserMessageId": message.id,
                    "confirmed": true,
                    "deliveryState": "accepted"
                }),
            );
        }
        crate::send_timing::checkpoint("agy_delivery_confirmed", json!({"confirmBy":confirm_by}));
        let mut response = json!({
            "ok": true,
            "threadId": id,
            "turnId": turn_id,
            "steered": true,
            "messageId": message.id,
            "confirmed": true,
            "deliveryState": "accepted",
            "executionTransport": "antigravity-acp-stdio"
        });
        apply_steering_receipt_fields(
            &mut response,
            &message.id,
            Some(turn_id),
            effective_sent_at,
            pending_steering,
        );
        response
    }

    pub(super) async fn confirm_steering_message_with_boundary(
        &self,
        req: ConfirmSteeringRequest<'_>,
    ) -> anyhow::Result<Value> {
        let ConfirmSteeringRequest {
            id,
            native_id,
            turn_id,
            message,
            acp_text,
            inline_files,
            dispatched_blocks,
            dispatched_at,
            matched_step,
            mode,
            injected_side_boundary,
        } = req;
        let require_active = match mode {
            SteeringConfirmMode::Direct { require_active, .. } => require_active,
            SteeringConfirmMode::PendingSuperseded => true,
            SteeringConfirmMode::PromptComplete { .. }
            | SteeringConfirmMode::PendingReconcileRetry => false,
        };
        let failure = |text: &str| {
            let mut error = ApiError::new(503, text);
            error.outcome_unknown = true;
            anyhow::Error::from(error)
        };
        let content =
            projection::build_user_message_content(acp_text, &message.payload, inline_files);
        let item_id = format!("{turn_id}-steer-{}", message.id);
        // 阶段 0.6-6（P9）：sentAtMs 必须使用交给 CLI 的时刻 dispatched_at，而非排队时刻 message.created_at。
        let effective_sent_at = if dispatched_at > 0 {
            dispatched_at
        } else {
            now_ms()
        };
        let mut item = json!({
            "id": item_id,
            "type": "userMessage",
            "content": content,
            // 引导消息不属于单条原始用户末轮，保持不可编辑（仅空闲末轮原始用户消息允许经 `/rewind` 编辑）。
            "messageMetadata": { "turnId": turn_id, "messageId": item_id, "editable": false }
        });
        {
            let mut mutator = ItemMut::new(&mut item);
            mutator.set_client_id(message.id.as_str());
            mutator.set_turn_id(turn_id);
            mutator.set_sent_at_ms(effective_sent_at);
        }
        let (expected_text, media_count) =
            input_receipt::extract_blocks_text_and_media(dispatched_blocks);
        // 阶段 0.6-1（C3）：Direct 原生直认且拿到 step_index 时，在进入写锁前读取原生对齐行，
        // 避免新到达的模型思考/工具步骤已经追加在后方时把引导误推到最末尾造成错位。
        let direct_alignment = self
            .read_direct_steering_alignment(id, native_id, effective_sent_at, matched_step, &mode)
            .await;

        let commit = {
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
            let turn_idx = c
                .turns
                .iter()
                .position(|turn| turn["id"] == turn_id)
                .ok_or_else(|| failure("引导所属轮次已不存在，送达结果待核对"))?;
            let (pending_steering, confirm_by) = Self::resolve_steering_confirmation_mode(
                &mode,
                &c.turns[turn_idx],
                turn_is_active,
                matched_step,
            );
            crate::send_timing::set_confirm_by(confirm_by);
            crate::send_timing::checkpoint(
                "agy_confirmation_evidence",
                json!({"confirmBy":confirm_by,"pendingSteering":pending_steering}),
            );
            if pending_steering {
                // 用户要求（2026-12-07）：双层状态模型下，已由 agy 接单但当前慢步骤尚未结束的引导消息
                // 以 pendingSteering: true 置于正文底部待生效层，不打断慢步骤，待原生转录落盘后按原生记录归位；
                // 阶段 0.6-3 统一调用 apply_pending_steering_item_fields 写入 clientId / pendingSteering / turnId / sentAtMs。
                apply_pending_steering_item_fields(
                    &mut item,
                    &message.id,
                    turn_id,
                    effective_sent_at,
                );
            }
            // 移除队列前先记录该消息在可见队列中的前后锚点，供 0.6-2 退回原位使用。
            let (before_ids, after_ids) = c.remote_queue.visible_ids_around(&message.id);
            let mut extra_emitted: Vec<Value> = Vec::new();
            let mut reordered_middle = false;
            if let Some(step) = matched_step.filter(|_| !pending_steering) {
                c.confirmed_input_steps.insert(item_id.clone(), step);
            }
            let confirmed_steps_snapshot = c.confirmed_input_steps.clone();
            let inserted = {
                let turn = c
                    .turns
                    .get_mut(turn_idx)
                    .ok_or_else(|| failure("引导所属轮次已不存在，送达结果待核对"))?;
                let items = turn["items"]
                    .as_array_mut()
                    .ok_or_else(|| failure("引导正文状态无效，送达结果待核对"))?;
                let inserted = !items
                    .iter()
                    .any(|it| it["id"] == item_id && it["clientId"] == message.id);
                if inserted {
                    if pending_steering {
                        let timeline_end = projection::timeline_end(items);
                        extra_emitted.extend(projection::close_in_progress_text_items(
                            &mut items[..timeline_end],
                        ));
                        items.push(item.clone());
                    } else {
                        // 阶段 0.6-1（C3）：严禁不经原生核对就把其他前序待生效引导擅自转正；
                        // 仅按原生对齐位置插入本条已确认引导（仍落在未确认待生效层之前），其余待生效项继续由后台 promoter/终态两遍核对负责。
                        let timeline_end = projection::timeline_end(items);
                        let insert_at = if let Some(step) = matched_step {
                            find_aligned_insert_position(
                                items,
                                step,
                                &confirmed_steps_snapshot,
                                direct_alignment.as_deref(),
                            )
                        } else {
                            timeline_end
                        };
                        reordered_middle = insert_at < timeline_end;
                        extra_emitted.extend(projection::close_in_progress_text_items(
                            &mut items[..insert_at],
                        ));
                        items.insert(insert_at, item.clone());
                    }
                }
                if inserted
                    && TurnRef::new(turn)
                        .acp_usage()
                        .is_some_and(|u| u["source"] == "turn-usage")
                {
                    TurnMut::new(turn).set_acp_usage(Value::Null);
                }
                if TurnRef::new(turn).side_boundary_steering_id() == Some(message.id.as_str()) {
                    TurnMut::new(turn).clear_side_boundary_steering_id();
                }
                inserted
            };
            if pending_steering && inserted {
                c.pending_steering_records.insert(
                    item_id.clone(),
                    PendingSteeringRecord {
                        item_id: item_id.clone(),
                        turn_id: turn_id.to_owned(),
                        message_id: message.id.clone(),
                        payload: message.payload.clone(),
                        compact: message.compact,
                        queued_created_at: message.created_at,
                        dispatched_at_ms: effective_sent_at,
                        before_ids,
                        after_ids,
                        direct: message.direct,
                        expected_text,
                        media_count,
                        injected_side_boundary,
                    },
                );
            } else {
                c.pending_steering_records.remove(&item_id);
            }
            c.remote_queue.confirm_sent(&message.id);
            if injected_side_boundary && let Some(side) = c.side.as_mut() {
                side.boundary_injected = true;
            }
            let native_snapshot = c.native_id.clone();
            // 阶段 0.6-3（P12）：在释放锁前拍下最新队列快照，释放锁后零 `.await` 与正文 item/updated 同批连续推送。
            let queue_snapshot = c.remote_queue.snapshot(id, &self.epoch);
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
            ConfirmedSteeringCommit {
                id,
                turn_id,
                message,
                item,
                effective_sent_at,
                inserted,
                pending_steering,
                confirm_by,
                extra_emitted,
                reordered_middle,
                native_snapshot,
                queue_snapshot,
            }
        };
        Ok(self.publish_confirmed_steering_events_and_receipt(commit))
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
            publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
        }
    }
}

#[cfg(test)]
mod tests;
