// 轮内多响应波次分段投影器（零 React 组件依赖）：
// 统一处理三端（Antigravity 被动唤醒续跑、Codex turn/steer 同轮引导与多段 final_answer/async 通知、Claude 同轮 Stop Hook 续跑）
// 在单个 Turn 内产生多波次回复时的分段折叠与独立主回复投影，防止前序已完结主回复被后续波次降级吞入「用时」ActivityGroup。

import { transcriptEventTypes as PROTOCOL_TRANSCRIPT_EVENT_TYPES } from "../protocol/conversation/history-state";
import { compactionAfterTurn as protocolCompactionAfterTurn } from "../protocol/conversation/transcript-events";
import type { ThreadTurnItem, ThreadTurnRecord } from "../stores";
import type { ExtendedTranscriptItem, QuestionReplyEntry } from "./conversation/UserMessageLayers";
import type { ActivityStepItem, TranscriptSubagentInfo } from "./conversation/index";
import {
  type SealedWaveBoundary,
  readTurnWaveResetEpoch,
  readTurnWaveWatermarks,
  rememberWaveStartedAtWatermark,
  resolveWaveLifecycleDecision,
  restoreSealedReplyMetadata,
} from "./waveLifecycleModel";
import type { ActivityBodyEntry, ActivityExtraBodyEntry } from "./workspaceViewProjectors";

export interface WaveTimingSnapshot {
  readonly live: boolean;
  readonly durationMs: number | null;
  readonly startedAtMs: number | null;
  readonly summaryLabel: string | null;
}

type WaveContentPart =
  | { readonly kind: "item"; readonly item: ExtendedTranscriptItem }
  | {
      readonly kind: "activity";
      readonly steps: readonly ActivityStepItem[];
      readonly entries: readonly ActivityBodyEntry[];
      readonly collapsible: boolean;
      /** 这一轮还没有步骤，只显示“已处理 / 用时”这一行 */
      readonly summaryOnly?: boolean;
      historyLoad?: { readonly turnId: string; readonly cursor: string };
    }
  | { readonly kind: "historyGap" };

interface IndexedTurnItem {
  readonly raw: ThreadTurnItem;
  readonly timelineIndex: number;
}

export interface TurnWaveProjectorDeps {
  readonly isDuplicateAgyErrorMessage: (item: ThreadTurnItem) => boolean;
  readonly shouldPlaceGoalAfterTurn: (raw: ThreadTurnItem, items: readonly ThreadTurnItem[], index: number) => boolean;
  readonly isWaitSubagentItem: (raw: ThreadTurnItem) => boolean;
  readonly hasReasoningContent: (raw: ThreadTurnItem) => boolean;
  readonly visibleAgentText: (raw: ThreadTurnItem, running: boolean) => string;
  readonly stripDisplayText: (raw: ThreadTurnItem, streaming: boolean) => string;
  readonly extractClaudeQuestionReplies: (raw: ThreadTurnItem) => readonly QuestionReplyEntry[] | null;
  readonly projectClaudeQuestionReplyItem: (raw: ThreadTurnItem, turnId: string, replies: readonly QuestionReplyEntry[]) => ExtendedTranscriptItem;
  readonly projectUserMessageItem: (raw: ThreadTurnItem, isFreshAccepted: boolean) => ExtendedTranscriptItem;
  readonly projectTranscriptEventItem: (raw: ThreadTurnItem) => ExtendedTranscriptItem | null;
  readonly projectActivityErrorEntry: (raw: ThreadTurnItem) => Extract<ActivityExtraBodyEntry, { readonly kind: "error" }>;
  readonly isReconnectingActivityEntry: (entry: ActivityBodyEntry) => boolean;
  readonly isPureReconnectingBeforeReply: (
    activityParts: readonly { readonly entries: readonly ActivityBodyEntry[] }[],
    finalIndex: number,
    hasHistoryLoad: boolean,
    awaitingClaude: boolean,
  ) => boolean;
  readonly projectActivityStep: (raw: ThreadTurnItem, stepIndex: number) => ActivityStepItem | null;
  readonly projectSubagentInfo: (raw: ThreadTurnItem, subagentRunning: boolean) => TranscriptSubagentInfo | null;
  readonly projectAssistantMessageItem: (raw: ThreadTurnItem, running: boolean, canForkTurn?: boolean) => ExtendedTranscriptItem;
  readonly projectInlineErrorItem: (raw: ThreadTurnItem) => ExtendedTranscriptItem;
  readonly collectTurnFileChanges: (raw: ThreadTurnItem) => void;
  readonly resolveFinalMessageIndex: (turnView: ThreadTurnRecord, items: readonly ThreadTurnItem[], running: boolean) => number;
  readonly resolveSingleWaveTiming: () => WaveTimingSnapshot;
  readonly computeCanForkForFinalItem: (finalRaw: ThreadTurnItem) => boolean | undefined;
}

export interface ProjectTurnWavesParams {
  readonly threadId?: string | null;
  readonly wasTurnObservedLive?: boolean;
  readonly turn: ThreadTurnRecord;
  readonly turnStatus: string;
  readonly timelineItems: readonly ThreadTurnItem[];
  readonly turnRunning: boolean;
  readonly passiveAgyRunning: boolean;
  readonly passiveStartedAtMs: number | null;
  readonly fallbackStartedAtMs: number | null;
  readonly nowMs: number;
  readonly awaitingClaude: boolean;
  readonly isTrailingAcceptedVirtualTurn: boolean;
  readonly hasHistoryLoad: boolean;
  readonly itemsNextCursor: string | undefined;
  readonly historyGap: number;
  readonly pendingSteeringsCount: number;
  readonly effectiveSuppressWorkingPlaceholder: boolean;
  readonly deps: TurnWaveProjectorDeps;
}

export interface ProjectTurnWavesResult {
  readonly projectedItems: readonly ExtendedTranscriptItem[];
  readonly afterTurnEvents: readonly ThreadTurnItem[];
  readonly hasAnyFinalReply: boolean;
  readonly lastWaveFinalPhase: string | undefined;
}

function isAgentMsgType(type: string): boolean {
  return type === "agentMessage" || type === "assistantMessage";
}

function readOptStr(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNonNegMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function normalizeTsMs(value: unknown, milliseconds = false): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return milliseconds || value >= 100_000_000_000 ? value : value * 1000;
}

function readRecordFieldArray(value: unknown): readonly Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object")) : [];
}

function isExplicitWaveStartItem(raw: ThreadTurnItem): boolean {
  if (raw.type === "userMessage") return true;
  if (raw.type === "backgroundTaskContinuation" || raw.type === "claudeTaskNotification") return true;
  if (raw.type === "claudeNotice") {
    const rec = raw as Record<string, unknown>;
    return rec.kind === "stopHook" && rec.prevented === true;
  }
  return false;
}

function isAntigravityWaitingTaskItem(item: ThreadTurnItem): boolean {
  // 用户要求（2026-12-29）：等待非守护命令、spawn_agent 子代理或 run_workflow 后台工作流期间的进度汇报归入当前过程组；
  // schedule 定时巡检与 isDaemon 守护进程期间的状态回报仍保留为独立答复，不得误折入过程组。
  if (item.type === "commandExecution") return item.isDaemon !== true;
  if (item.type === "collabAgentToolCall") return item.tool === "spawn_agent";
  if (item.type === "dynamicToolCall") return item.tool === "run_workflow";
  return false;
}

// AGY 在命令、子代理或工作流还没结束时也会产生中间进度回复（运行中可尚无 phase/waveCompleted，
// 转录回填后可能带 final_answer/waveCompleted）。只在同一段执行内用原生起止时间确认重叠，不匹配文案；
// 跨用户输入、后台续跑通知或原轮结束边界重置 pending（绝不跨边界折叠前波答复，但跨边界仍存活的原轮任务区间保留供被动唤醒波次使用）；
// 已锁存入 waveLifecycleModel 水位表的主回复边界（sealedBoundaries）永不降级折叠，守住链式被动唤醒 G(settled -> G settled)；
// 已结束执行的最后答复仍保留独立展示与复制栏。
export function projectAntigravityTaskProgress(
  turn: ThreadTurnRecord,
  running: boolean,
  passiveRunning = false,
  sealedBoundaries?: ReadonlyMap<string, SealedWaveBoundary> | null,
): ThreadTurnRecord {
  const items = turn.items;
  if (!items?.length) return turn;
  let result: ThreadTurnItem[] | undefined;
  let activeFrom = 0;
  let activeUntil = 0;
  let pending = -1;
  let inPassiveSegment = false;
  let crossedTurnCompleted = false;
  const turnCompletedAtMs = readNonNegMs(turn.turnCompletedAtMs);
  const foldPending = () => {
    if (pending < 0) return;
    result ??= items.slice();
    result[pending] = { ...items[pending]!, phase: "commentary", waveCompleted: false, waveDurationMs: undefined, agyTaskProgress: true };
    pending = -1;
  };
  const resetSegmentOnBoundary = (boundaryTs: number, preserveSurvivingTask: boolean) => {
    pending = -1;
    const keepActive = preserveSurvivingTask && (boundaryTs > 0 ? activeUntil > boundaryTs : activeUntil === Infinity);
    if (!keepActive) {
      activeFrom = 0;
      activeUntil = 0;
    }
  };
  for (const [index, item] of items.entries()) {
    const itemTs = readNonNegMs(item.sentAtMs) ?? readNonNegMs(item.startedAtMs);
    if (isExplicitWaveStartItem(item)) {
      if (item.type === "backgroundTaskContinuation") {
        inPassiveSegment = true;
        resetSegmentOnBoundary(itemTs ?? turnCompletedAtMs ?? 0, true);
      } else {
        resetSegmentOnBoundary(0, false);
      }
      continue;
    }
    if (!crossedTurnCompleted && turnCompletedAtMs && itemTs && itemTs > turnCompletedAtMs) {
      crossedTurnCompleted = true;
      inPassiveSegment = true;
      resetSegmentOnBoundary(turnCompletedAtMs, true);
    }
    const segmentRunning = running || (passiveRunning && inPassiveSegment);
    if (isAntigravityWaitingTaskItem(item)) {
      const start = readNonNegMs(item.startedAtMs);
      const live = (running || passiveRunning) && (item.status === "inProgress" || item.status === "running");
      const end = readNonNegMs(item.completedAtMs) ?? (live ? Infinity : 0);
      if (start && start < end) {
        if (activeUntil > 0 && start <= activeUntil) {
          activeFrom = activeFrom > 0 ? Math.min(activeFrom, start) : start;
          activeUntil = Math.max(activeUntil, end);
        } else if (end > activeUntil) {
          activeFrom = start;
          activeUntil = end;
        }
      }
      continue;
    }
    if (!isAgentMsgType(item.type) || item.delivery === "async" || item.requestUserInputAsync != null || item.phase === "commentary") continue;
    // 已进入权威封口水位的主回复边界永不降级折叠为等待进度，防止链式多波次被动唤醒（Wave 1 -> Wave 2）或同毫秒唤醒击穿 G(settled -> G settled)。
    if (item.id && sealedBoundaries?.get(item.id)?.isReplyBoundary === true) {
      foldPending();
      pending = -1;
      if (!running && passiveRunning) inPassiveSegment = true;
      continue;
    }
    const statusOk = item.status === "completed" || item.status === "interrupted" || (segmentRunning && item.status === "inProgress");
    if (!statusOk || !item.text?.trim()) continue;
    foldPending();
    if (itemTs && activeFrom <= itemTs && itemTs < activeUntil) pending = index;
  }
  if (running || (passiveRunning && inPassiveSegment)) foldPending();
  return result ? { ...turn, items: result } : turn;
}

function hasSubsequentDirectReply(tail: readonly IndexedTurnItem[], deps: TurnWaveProjectorDeps, turnRunning: boolean): boolean {
  for (const entry of tail) {
    const candidate = entry.raw;
    const rec = candidate as Record<string, unknown>;
    if (
      (isAgentMsgType(candidate.type) || candidate.type === "plan") &&
      rec.phase !== "commentary" &&
      candidate.agyTaskProgress !== true &&
      !deps.isDuplicateAgyErrorMessage(candidate) &&
      Boolean(deps.visibleAgentText(candidate, turnRunning))
    ) {
      // 运行中后继消息仍为无 phase/waveCompleted 的非 async 流式文本时，可能紧随新工具转为 commentary，
      // 不得此时经 closedByDirectReply 提前切分并触发 waveLifecycleModel 永久封口前一条消息。
      if (
        turnRunning &&
        candidate.type !== "plan" &&
        candidate.status === "inProgress" &&
        rec.phase !== "final_answer" &&
        rec.waveCompleted !== true &&
        rec.delivery !== "async"
      ) {
        return false;
      }
      return true;
    }
    if (PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(candidate.type) || candidate.type === "error" || candidate.type === "reasoning") {
      continue;
    }
    if (deps.isWaitSubagentItem(candidate)) continue;
    if (deps.projectActivityStep(candidate, 0) !== null || deps.projectSubagentInfo(candidate, false) !== null) {
      return false;
    }
  }
  return false;
}

function isCompletedTurnBoundaryBeforePostTurnTail(
  raw: ThreadTurnItem,
  tail: readonly IndexedTurnItem[],
  turn: ThreadTurnRecord,
  turnStatus: string,
  deps: TurnWaveProjectorDeps,
): boolean {
  if (turnStatus !== "completed" || raw.status !== "completed") return false;
  const turnCompletedAtMs = readNonNegMs(turn.turnCompletedAtMs);
  if (!turnCompletedAtMs) return false;
  const rec = raw as Record<string, unknown>;
  const rawTs = readNonNegMs(rec.completedAtMs) ?? readNonNegMs(rec.sentAtMs) ?? readNonNegMs(rec.startedAtMs);
  if (!rawTs || rawTs > turnCompletedAtMs) return false;
  let hasPostTurnWork = false;
  for (const entry of tail) {
    const cand = entry.raw;
    if (PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(cand.type) || cand.type === "error" || deps.isWaitSubagentItem(cand)) continue;
    const cRec = cand as Record<string, unknown>;
    const candTs = readNonNegMs(cRec.startedAtMs) ?? readNonNegMs(cRec.sentAtMs) ?? readNonNegMs(cRec.completedAtMs);
    if (!candTs || candTs <= turnCompletedAtMs) return false;
    hasPostTurnWork = true;
  }
  return hasPostTurnWork;
}

function splitCoarseSegmentByClosedReplies(
  segment: readonly IndexedTurnItem[],
  isLastCoarse: boolean,
  params: ProjectTurnWavesParams,
  sealedBoundaries: ReadonlyMap<string, SealedWaveBoundary> | null,
): IndexedTurnItem[][] {
  const { turnRunning, passiveAgyRunning, turnStatus, deps } = params;
  const result: IndexedTurnItem[][] = [];
  let subStart = 0;
  for (let i = 0; i < segment.length; i += 1) {
    const raw = segment[i]!.raw;
    // 仅跳过当前投影已确认的 AGY 等待进度，不改变其他实例或普通过程消息的历史边界。
    if (raw.agyTaskProgress === true) continue;
    const tail = segment.slice(i + 1);
    const hasSubsequentExecution = tail.some(
      t => !PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(t.raw.type) && t.raw.type !== "error" && !deps.isWaitSubagentItem(t.raw),
    );
    const passiveWakingAfterWave = passiveAgyRunning && isLastCoarse && tail.length === 0 && turnStatus !== "interrupted";
    if (!hasSubsequentExecution && !passiveWakingAfterWave) continue;

    // 1) 已命中权威封口水位边界（含已完结回复边界，或纯工具轮次完成后的前缀边界）：后续任何新工作或被动唤醒一律开启新波次，绝不回退已封口组
    if (raw.id && sealedBoundaries?.has(raw.id)) {
      result.push(segment.slice(subStart, i + 1));
      subStart = i + 1;
      continue;
    }

    if (!isAgentMsgType(raw.type) || deps.isDuplicateAgyErrorMessage(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (rec.phase === "commentary" || rec.delivery === "async" || rec.requestUserInputAsync != null) continue;
    if (!deps.visibleAgentText(raw, turnRunning)) continue;

    const hasSubsequentVisibleReply = tail.some(
      t =>
        (isAgentMsgType(t.raw.type) || t.raw.type === "plan") &&
        t.raw.agyTaskProgress !== true &&
        !deps.isDuplicateAgyErrorMessage(t.raw) &&
        Boolean(deps.visibleAgentText(t.raw, turnRunning)),
    );

    const closedByBackend = rec.waveCompleted === true && (turnStatus !== "interrupted" || hasSubsequentExecution || hasSubsequentVisibleReply);
    // 修复诱因 ②：只要前序回复已声明为 final_answer 且非 interrupted 轮次无新回复的被动唤醒回读（保持 LP-0339 契约），
    // 其后出现任何新的实质执行步骤（工具/思考/被动唤醒）即立即切分新波次，不等次波回复文字产出，防止已折叠首波在新工具执行期间弹回 live。
    const closedByFinalPhase =
      rec.phase === "final_answer" && (turnStatus !== "interrupted" || hasSubsequentVisibleReply) && (hasSubsequentExecution || passiveWakingAfterWave);
    // 修复诱因 ③A：AGY 主轮已完成（turnStatus==="completed"）后被动唤醒首帧到达（尚无新 item 或旧快照暂缺 waveCompleted）时，切出空的新波次保护首波不回弹。
    const closedByCompletedTurnBeforePassive = passiveWakingAfterWave && (raw.status === "completed" || turnStatus === "completed");
    // 已结束轮次在 turnCompletedAtMs 前落定的无标记终答后紧跟全部晚于 turnCompletedAtMs 的尾随步骤时，按原轮结束边界切波，防止尾随越界工具吞掉本轮唯一主回复。
    const closedByTurnCompletedBoundary = isCompletedTurnBoundaryBeforePostTurnTail(raw, tail, params.turn, turnStatus, deps);
    const closedByDirectReply = (raw.status === "completed" || !turnRunning) && hasSubsequentDirectReply(tail, deps, turnRunning);

    if (closedByBackend || closedByFinalPhase || closedByCompletedTurnBeforePassive || closedByTurnCompletedBoundary || closedByDirectReply) {
      result.push(segment.slice(subStart, i + 1));
      subStart = i + 1;
    }
  }
  if (subStart < segment.length || result.length === 0) {
    result.push(segment.slice(subStart));
  }
  return result;
}

function splitEntriesIntoWaves(
  entries: readonly IndexedTurnItem[],
  params: ProjectTurnWavesParams,
  sealedBoundaries: ReadonlyMap<string, SealedWaveBoundary> | null,
): IndexedTurnItem[][] {
  if (entries.length === 0) return [[]];
  const coarseSegments: IndexedTurnItem[][] = [];
  let start = 0;
  let seenSubstance = false;
  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i]!.raw;
    if (isExplicitWaveStartItem(raw) && seenSubstance) {
      coarseSegments.push(entries.slice(start, i));
      start = i;
      seenSubstance = raw.type === "userMessage";
      continue;
    }
    if (raw.type === "userMessage" || !PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(raw.type)) {
      seenSubstance = true;
    }
  }
  coarseSegments.push(entries.slice(start));

  const waves: IndexedTurnItem[][] = [];
  for (let cIdx = 0; cIdx < coarseSegments.length; cIdx += 1) {
    const subWaves = splitCoarseSegmentByClosedReplies(coarseSegments[cIdx]!, cIdx === coarseSegments.length - 1, params, sealedBoundaries);
    for (const sw of subWaves) waves.push(sw);
  }
  return waves.length > 0 ? waves : [[]];
}

function resolveUserItemSentAtMs(raw: ThreadTurnItem | null | undefined): number | null {
  if (!raw || raw.type !== "userMessage") return null;
  const rec = raw as Record<string, unknown>;
  const meta = rec.messageMetadata && typeof rec.messageMetadata === "object" ? (rec.messageMetadata as Record<string, unknown>) : null;
  return normalizeTsMs(rec.sentAtMs ?? meta?.sentAtMs ?? rec.createdAtMs ?? meta?.createdAtMs, true);
}

function resolveWaveStartMs(waveEntries: readonly IndexedTurnItem[], isFirstWave: boolean, turn: ThreadTurnRecord): number | null {
  if (isFirstWave) {
    const turnRec = turn as Record<string, unknown>;
    const turnStart = normalizeTsMs(turn.turnStartedAtMs, true) ?? normalizeTsMs(turnRec.startedAt);
    if (turnStart != null) return turnStart;
  }
  for (const { raw } of waveEntries) {
    const rec = raw as Record<string, unknown>;
    const meta = rec.messageMetadata && typeof rec.messageMetadata === "object" ? (rec.messageMetadata as Record<string, unknown>) : null;
    const ts = normalizeTsMs(rec.startedAtMs ?? rec.toolCallAtMs ?? rec.sentAtMs ?? meta?.sentAtMs ?? rec.completedAtMs, true);
    if (ts != null) return ts;
  }
  return null;
}

function resolveWaveEndMs(finalItem: ThreadTurnItem | null, isLastWave: boolean, turn: ThreadTurnRecord, nextUserSentAtMs: number | null): number | null {
  const finalRec = finalItem as Record<string, unknown> | null;
  const finalMeta = finalRec?.messageMetadata && typeof finalRec.messageMetadata === "object" ? (finalRec.messageMetadata as Record<string, unknown>) : null;
  if (isLastWave) {
    const turnRec = turn as Record<string, unknown>;
    const turnStatus = readOptStr(turn.status);
    const turnEndMs = normalizeTsMs(turn.turnCompletedAtMs, true) ?? normalizeTsMs(turnRec.completedAt);
    // T6 / R7：停止或失败轮次只使用轮次自身结束时间，绝不回退到 T16 半截回答的 startedAtMs；
    // 正常完成轮次优先用回答完成时刻或轮次结束时刻，避免 finalItem.startedAtMs 遮蔽 turnCompletedAtMs。
    if (turnStatus === "interrupted" || turnStatus === "failed") {
      return turnEndMs;
    }
    return normalizeTsMs(finalRec?.completedAtMs, true) ?? turnEndMs ?? normalizeTsMs(finalRec?.startedAtMs ?? finalRec?.sentAtMs ?? finalMeta?.sentAtMs, true);
  }
  const itemTs = normalizeTsMs(finalRec?.completedAtMs ?? finalRec?.startedAtMs ?? finalRec?.sentAtMs ?? finalMeta?.sentAtMs, true);
  if (itemTs != null) return itemTs;
  // 同一轮内部被下一波次引导截断、没有最终回答的一段，用同轮下一条用户消息的 sentAtMs 当结束时刻；
  // 跨轮次一律不借用下一轮用户消息的时间（T6）。
  if (finalItem == null && nextUserSentAtMs != null) return nextUserSentAtMs;
  return null;
}

function resolveMultiWaveTiming(
  waveEntries: readonly IndexedTurnItem[],
  waveIndex: number,
  isLastWave: boolean,
  waveRunning: boolean,
  waveFinalItem: ThreadTurnItem | null,
  nextUserSentAtMs: number | null,
  params: ProjectTurnWavesParams,
): WaveTimingSnapshot {
  const { turn, passiveAgyRunning, passiveStartedAtMs, fallbackStartedAtMs, nowMs } = params;
  const finalRec = waveFinalItem as Record<string, unknown> | null;
  const explicitWaveDur = readNonNegMs(finalRec?.waveDurationMs);

  if (!isLastWave) {
    if (explicitWaveDur != null) {
      return { live: false, durationMs: explicitWaveDur, startedAtMs: null, summaryLabel: null };
    }
    const turnDur = readNonNegMs((turn as Record<string, unknown>).durationMs);
    if (waveIndex === 0 && passiveAgyRunning && turnDur != null) {
      return { live: false, durationMs: turnDur, startedAtMs: null, summaryLabel: null };
    }
    const startMs = resolveWaveStartMs(waveEntries, waveIndex === 0, turn);
    const endMs = resolveWaveEndMs(waveFinalItem, false, turn, nextUserSentAtMs);
    const durationMs = startMs != null && endMs != null && endMs >= startMs ? endMs - startMs : null;
    return { live: false, durationMs, startedAtMs: null, summaryLabel: null };
  }

  // 有无最终回答统一复用 protocol/messages/activity-state::finalMessageIndex（经 waveFinalItem 传入），不再手写第二份判断。
  const hasFinalAnswerPhase = readOptStr(finalRec?.phase) === "final_answer";
  const started = passiveAgyRunning
    ? normalizeTsMs(passiveStartedAtMs, true)
    : (resolveWaveStartMs(waveEntries, waveIndex === 0, turn) ??
      (waveIndex === 0 ? normalizeTsMs(turn.turnStartedAtMs, true) : null) ??
      (waveRunning ? normalizeTsMs(fallbackStartedAtMs, true) : null));
  const live = waveRunning && !(waveFinalItem != null && hasFinalAnswerPhase);
  let durationMs: number | null = null;
  // 末波（含停止、失败与 Codex 同轮引导的最后一段）只用自身或本轮结束时间，绝不借用下一轮消息时间；算不出则留空。
  if (live && started != null) {
    durationMs = Math.max(nowMs - started, 0);
  } else if (!live && explicitWaveDur != null) {
    durationMs = explicitWaveDur;
  } else if (!live && started != null) {
    const endMs = resolveWaveEndMs(waveFinalItem, true, turn, null);
    if (endMs != null && endMs >= started) durationMs = endMs - started;
  }
  return { live, durationMs, startedAtMs: live ? started : null, summaryLabel: null };
}

function isPureAsyncDeliveryWave(waveEntries: readonly IndexedTurnItem[], deps: TurnWaveProjectorDeps, waveRunning: boolean): boolean {
  let hasAsyncAgent = false;
  for (const { raw } of waveEntries) {
    if (PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(raw.type) || raw.type === "userMessage") continue;
    const rec = raw as Record<string, unknown>;
    if (isAgentMsgType(raw.type) && rec.delivery === "async") {
      if (deps.visibleAgentText(raw, waveRunning)) hasAsyncAgent = true;
      continue;
    }
    return false;
  }
  return hasAsyncAgent;
}

function appendWaveFinalReplyItems(
  finalItem: ThreadTurnItem,
  content: readonly WaveContentPart[],
  afterFinalEvents: readonly ThreadTurnItem[],
  waveRunning: boolean,
  isLastWave: boolean,
  deps: TurnWaveProjectorDeps,
  outItems: ExtendedTranscriptItem[],
): void {
  const canForkTurn = isLastWave ? deps.computeCanForkForFinalItem(finalItem) : undefined;
  const answer = deps.projectAssistantMessageItem(finalItem, waveRunning, canForkTurn);
  // 第一个字画出来之前，“正在思考”留在原位；上面已经有步骤行时那一行自己会写“正在思考”，这里不能再多出一行（会闪 2 帧）
  const above = content.at(-1);
  const thinkingLine = !waveRunning
    ? null
    : !above || above.kind === "item"
      ? "after-user"
      : above.kind === "activity" && above.summaryOnly
        ? "after-summary"
        : null;
  outItems.push(thinkingLine ? { ...answer, thinkingLine } : answer);
  for (const trailing of afterFinalEvents) {
    if (trailing.type === "error") outItems.push(deps.projectInlineErrorItem(trailing));
    else {
      const trailingEvent = deps.projectTranscriptEventItem(trailing);
      if (trailingEvent) outItems.push(trailingEvent);
    }
  }
}

interface SingleWaveRenderContext {
  readonly waveEntries: readonly IndexedTurnItem[];
  readonly waveIndex: number;
  readonly isMultiWave: boolean;
  readonly isLastWave: boolean;
  readonly historyGapTarget: number;
  readonly nextUserSentAtMs: number | null;
  readonly params: ProjectTurnWavesParams;
  readonly resetSuffix: string;
  usedPendingThinkingKey: boolean;
}

function projectSingleWaveSegment(
  ctx: SingleWaveRenderContext,
  outItems: ExtendedTranscriptItem[],
): {
  readonly hasFinalReply: boolean;
  readonly finalPhase: string | undefined;
} {
  const { waveEntries, waveIndex, isMultiWave, isLastWave, historyGapTarget, params } = ctx;
  const {
    turn,
    turnStatus,
    timelineItems,
    turnRunning,
    awaitingClaude,
    isTrailingAcceptedVirtualTurn,
    hasHistoryLoad,
    itemsNextCursor,
    pendingSteeringsCount,
    effectiveSuppressWorkingPlaceholder,
    deps,
  } = params;

  const waveRunning = isLastWave && turnRunning;
  const waveStatus = isLastWave ? turnStatus : "completed";
  if (isMultiWave && waveIndex > 0 && isPureAsyncDeliveryWave(waveEntries, deps, waveRunning)) {
    for (const { raw } of waveEntries) {
      if (raw.type === "userMessage") {
        const isFresh = isTrailingAcceptedVirtualTurn || raw.remoteConfirmedInput === true;
        outItems.push(deps.projectUserMessageItem(raw, isFresh));
      } else if (PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(raw.type)) {
        const ev = deps.projectTranscriptEventItem(raw);
        if (ev) outItems.push(ev);
      } else if (isAgentMsgType(raw.type) && deps.visibleAgentText(raw, waveRunning)) {
        outItems.push(deps.projectAssistantMessageItem(raw, waveRunning, undefined));
      }
    }
    return { hasFinalReply: false, finalPhase: undefined };
  }

  const waveItems = waveEntries.map(e => e.raw);
  const waveTurnView: ThreadTurnRecord = isLastWave ? turn : { ...turn, status: waveStatus };
  const waveFinalIndex = deps.resolveFinalMessageIndex(waveTurnView, waveItems, waveRunning);
  const finalItem = waveFinalIndex >= 0 ? waveItems[waveFinalIndex]! : null;
  const finalPhase = readOptStr((finalItem as Record<string, unknown> | null)?.phase);
  const rawTiming = isMultiWave
    ? resolveMultiWaveTiming(waveEntries, waveIndex, isLastWave, waveRunning, finalItem, ctx.nextUserSentAtMs, params)
    : deps.resolveSingleWaveTiming();
  const lifecycle = resolveWaveLifecycleDecision({
    threadId: params.threadId,
    turn,
    turnStatus,
    wasTurnObservedLive: params.wasTurnObservedLive === true,
    isLastWave,
    waveRunning,
    waveStatus,
    waveEntriesRaw: waveItems,
    finalItem,
    finalPhase,
    candidateDurationMs: rawTiming.durationMs,
  });
  const waveCollapsible = lifecycle.collapsible;
  const rememberedStartMs = rememberWaveStartedAtWatermark(params.threadId, turn.id, waveIndex, rawTiming.startedAtMs);
  const effectiveLiveStartedAtMs = lifecycle.running
    ? (rawTiming.startedAtMs ?? rememberedStartMs ?? resolveWaveStartMs(waveEntries, waveIndex === 0, turn))
    : null;
  const timing: WaveTimingSnapshot = {
    live: lifecycle.running,
    durationMs: lifecycle.running
      ? rawTiming.live && rawTiming.durationMs != null
        ? rawTiming.durationMs
        : effectiveLiveStartedAtMs != null
          ? Math.max(params.nowMs - effectiveLiveStartedAtMs, 0)
          : null
      : (lifecycle.sealedBoundary?.durationMs ?? rawTiming.durationMs),
    startedAtMs: effectiveLiveStartedAtMs,
    summaryLabel: rawTiming.summaryLabel,
  };

  const content: WaveContentPart[] = [];
  const afterFinalEvents: ThreadTurnItem[] = [];
  let workSteps: ActivityStepItem[] = [];
  let workEntries: ActivityBodyEntry[] = [];
  let gapInserted = false;
  const flushActivity = () => {
    if (workEntries.length === 0) return;
    content.push({ kind: "activity", steps: workSteps, entries: workEntries, collapsible: waveCollapsible });
    workSteps = [];
    workEntries = [];
  };

  for (let localIdx = 0; localIdx < waveEntries.length; localIdx += 1) {
    const { raw, timelineIndex } = waveEntries[localIdx]!;
    if (!gapInserted && historyGapTarget >= 0 && timelineIndex >= historyGapTarget) {
      flushActivity();
      content.push({ kind: "historyGap" });
      gapInserted = true;
    }
    if (localIdx === waveFinalIndex) continue;
    if (deps.isDuplicateAgyErrorMessage(raw)) continue;
    if (waveFinalIndex >= 0 && localIdx > waveFinalIndex && (PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(raw.type) || raw.type === "error")) {
      afterFinalEvents.push(raw);
      continue;
    }
    if (deps.isWaitSubagentItem(raw)) continue;
    const isOverallTailItem = isLastWave && timelineIndex === timelineItems.length - 1;
    if (raw.type === "reasoning" && !deps.hasReasoningContent(raw) && !(waveRunning && isOverallTailItem)) continue;
    if ((isAgentMsgType(raw.type) || raw.type === "plan") && !deps.visibleAgentText(raw, waveRunning)) continue;

    if (raw.type === "userMessage") {
      flushActivity();
      const isFreshAccepted = isTrailingAcceptedVirtualTurn || raw.remoteConfirmedInput === true;
      content.push({ kind: "item", item: deps.projectUserMessageItem(raw, isFreshAccepted) });
      continue;
    }
    if (PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(raw.type)) {
      flushActivity();
      const eventItem = deps.projectTranscriptEventItem(raw);
      if (eventItem) content.push({ kind: "item", item: eventItem });
      continue;
    }
    if (raw.type === "error") {
      workEntries.push(deps.projectActivityErrorEntry(raw));
      continue;
    }
    const claudeReplies = deps.extractClaudeQuestionReplies(raw);
    if (claudeReplies) {
      flushActivity();
      content.push({ kind: "item", item: deps.projectClaudeQuestionReplyItem(raw, turn.id, claudeReplies) });
      continue;
    }
    const step = deps.projectActivityStep(raw, workSteps.length);
    if (step) {
      workSteps.push(step);
      workEntries.push({ kind: "step", step });
      continue;
    }
    if (isAgentMsgType(raw.type) || raw.type === "plan") {
      const streaming = waveRunning && raw.status === "inProgress" && raw.remoteItemCompleted !== true;
      const rec = raw as Record<string, unknown>;
      const remoteImages = readRecordFieldArray(rec.remoteImages);
      const remoteVideos = readRecordFieldArray(rec.remoteVideos);
      const displayText = deps.stripDisplayText(raw, streaming);
      if (!displayText.trim() && remoteImages.length === 0 && remoteVideos.length === 0) continue;
      workEntries.push({
        kind: "commentary",
        id: raw.id,
        text: displayText,
        streaming,
        ...(remoteImages.length > 0 ? { remoteImages } : {}),
        ...(remoteVideos.length > 0 ? { remoteVideos } : {}),
      });
      continue;
    }
    const subagentRunning = waveRunning && (raw.status === "inProgress" || raw.status === "running");
    const subagent = deps.projectSubagentInfo(raw, subagentRunning);
    if (subagent) {
      workEntries.push({ kind: "subagent", id: raw.id, subagent });
    }
  }
  flushActivity();
  if (!gapInserted && historyGapTarget >= 0) {
    content.push({ kind: "historyGap" });
  }

  const waveAwaitingClaude = isLastWave && awaitingClaude;
  const lastPart = content.at(-1);
  if (
    isLastWave &&
    (waveRunning || waveAwaitingClaude) &&
    pendingSteeringsCount === 0 &&
    waveFinalIndex < 0 &&
    lastPart?.kind !== "activity" &&
    timelineItems.some(item => item.type === "userMessage") &&
    !effectiveSuppressWorkingPlaceholder
  ) {
    content.push({ kind: "activity", steps: [], entries: [], collapsible: false });
  }

  if (hasHistoryLoad && itemsNextCursor && historyGapTarget >= 0) {
    const gapIdx = content.findIndex(part => part.kind === "historyGap");
    if (gapIdx >= 0) {
      const prevPart = gapIdx > 0 ? content[gapIdx - 1] : undefined;
      const nextDirectPart = content[gapIdx + 1];
      const historyLoadMeta = { turnId: turn.id, cursor: itemsNextCursor };
      // 阶段 3.1（根治 codex 01a2bc3a 图 3 过程说明逃逸）：
      // 同一可折叠波次内被 historyGap 隔开的前后纯活动段必须合并在同一个可折叠 ActivityGroup 内（展开后展示断层加载按钮），
      // 严禁分裂出 showSummary=false && collapsible=false 的无标题孤儿组将前序 commentary 裸露在「用时」摘要行上方。
      if (waveCollapsible && prevPart?.kind === "activity" && nextDirectPart?.kind === "activity") {
        const combinedActivity: Extract<WaveContentPart, { readonly kind: "activity" }> = {
          kind: "activity",
          steps: [...prevPart.steps, ...nextDirectPart.steps],
          entries: [...prevPart.entries, ...nextDirectPart.entries],
          collapsible: waveCollapsible,
          historyLoad: historyLoadMeta,
        };
        content.splice(gapIdx - 1, 3, combinedActivity);
      } else {
        const nextActivity = content
          .slice(gapIdx + 1)
          .find((part): part is Extract<WaveContentPart, { readonly kind: "activity" }> => part.kind === "activity");
        if (nextActivity) {
          nextActivity.historyLoad = historyLoadMeta;
          content.splice(gapIdx, 1);
        } else {
          content.splice(gapIdx, 1, { kind: "activity", steps: [], entries: [], collapsible: waveCollapsible, historyLoad: historyLoadMeta });
        }
      }
    }
  }

  // 用户 12-27 要求：同一段正文在执行过程中不能上下移动。“已处理 / 用时”这一行从“正在思考”开始到回合结束一直都在，没有步骤时也留着；
  // 否则先说话、再调用命令的回合会突然插进这一行，把正文压低 47px。Claude 写完到确认结束之间约 0.1 秒，回答状态是 unknown、还算不出用时，这时也不能消失再出现。
  const answerUnsettled = finalItem?.status === "unknown";
  if (finalItem && waveIndex === 0 && (timing.live || timing.durationMs != null || answerUnsettled) && !content.some(part => part.kind === "activity")) {
    content.push({ kind: "activity", steps: [], entries: [], collapsible: false, summaryOnly: true });
  }

  const activityParts = content.filter((part): part is Extract<WaveContentPart, { readonly kind: "activity" }> => part.kind === "activity");
  const pureReconnecting = deps.isPureReconnectingBeforeReply(activityParts, waveFinalIndex, hasHistoryLoad && historyGapTarget >= 0, waveAwaitingClaude);
  // 阶段 0.6-6（P8）：被引导截断或停止、没有最终回答（不可折叠）的过程若实在算不出用时，不显示用时摘要，绝不兜底显示“1秒”。
  const hideUncomputableDurationSummary = !timing.live && timing.durationMs == null && !timing.summaryLabel && !waveCollapsible && !answerUnsettled;
  const rawHeaderPart = pureReconnecting || hideUncomputableDurationSummary ? undefined : timing.live ? activityParts[0] : activityParts.at(-1);
  // 多波次非首波且尚无任何步骤的纯 pending-thinking 空占位保持无摘要头（与双层引导转正前同构，避免原地晋升时突然弹出整轮耗时行引起纵向跳动）。
  const headerPart = rawHeaderPart && waveIndex > 0 && rawHeaderPart.entries.length === 0 && !rawHeaderPart.historyLoad ? undefined : rawHeaderPart;
  const lastActivityPart = activityParts.at(-1);
  const deferWorkingBelow = isLastWave && pendingSteeringsCount > 0;
  let waveActivitySeq = 0;

  for (const part of content) {
    if (part.kind === "item") {
      outItems.push(part.item);
      continue;
    }
    if (part.kind !== "activity") continue;
    waveActivitySeq += 1;
    const showSummary = part === headerPart;
    const collapsible = part.collapsible && showSummary;
    const ownsLiveTail = isLastWave && part === content.at(-1);
    const endsWithReconnecting = Boolean(part.entries.length > 0 && deps.isReconnectingActivityEntry(part.entries[part.entries.length - 1]!));
    const reserveTrailingWorkSlot =
      timing.live && waveFinalIndex < 0 && !deferWorkingBelow && !endsWithReconnecting && ownsLiveTail && part === lastActivityPart;
    const firstEntry = part.entries[0];
    const firstEntryId = firstEntry ? (firstEntry.kind === "step" ? firstEntry.step.id : firstEntry.id) : "";
    let fallbackSuffix = part.historyLoad ? "history-load-pending" : "pending-thinking";
    if (!firstEntryId && fallbackSuffix === "pending-thinking") {
      if (ctx.usedPendingThinkingKey) fallbackSuffix = `wave-${waveIndex + 1}-pending-thinking`;
      else ctx.usedPendingThinkingKey = true;
    }
    const activityKey = `${turn.id}:${firstEntryId || fallbackSuffix}${ctx.resetSuffix}`;
    // 阶段 3.1：按 waveIndex 隔离波次内活动组序号，并在原地编辑复用同 turnId 重置水位后附加 @r<epoch>，
    // 防止补加载前波步骤导致次波 groupId 顺移或原地编辑复用旧 groupId 使 ActivityGroup 折叠锁存死锁。
    const waveScopedGroupId =
      waveIndex === 0 ? `${turn.id}-activity-${waveActivitySeq}${ctx.resetSuffix}` : `${turn.id}-w${waveIndex}-activity-${waveActivitySeq}${ctx.resetSuffix}`;
    const groupId = firstEntryId ? waveScopedGroupId : activityKey;
    outItems.push({
      id: groupId,
      role: "activity",
      text: "",
      turnId: turn.id,
      activityKey,
      activityGroupId: groupId,
      activitySteps: part.steps,
      activityEntries: part.entries,
      activityRunning: timing.live,
      activityDurationMs: showSummary ? timing.durationMs : null,
      activityStartedAtMs: showSummary ? timing.startedAtMs : null,
      activityCollapsible: collapsible,
      activityShowSummary: showSummary,
      activitySummaryLabel: showSummary ? timing.summaryLabel : null,
      activityWorkCount: part.entries.length,
      activityOwnsLiveTail: ownsLiveTail,
      ...(deferWorkingBelow ? { activityDeferWorkingBelow: true } : {}),
      ...(reserveTrailingWorkSlot ? { activityReserveTrailingWorkSlot: true } : {}),
      ...(part.summaryOnly ? { activitySummaryOnly: true } : {}),
      ...(part.historyLoad ? { activityHistoryLoad: part.historyLoad } : {}),
    });
  }

  if (finalItem) {
    appendWaveFinalReplyItems(finalItem, content, afterFinalEvents, waveRunning, isLastWave, deps, outItems);
  }

  return { hasFinalReply: finalItem !== null, finalPhase };
}

export function projectTurnTimelineWaves(params: ProjectTurnWavesParams): ProjectTurnWavesResult {
  const { timelineItems, hasHistoryLoad, historyGap, deps } = params;
  const afterTurnEvents: ThreadTurnItem[] = [];
  const waveEntries: IndexedTurnItem[] = [];

  const sealedBoundaries = readTurnWaveWatermarks(params.threadId, params.turn.id);
  for (let index = 0; index < timelineItems.length; index += 1) {
    const raw = restoreSealedReplyMetadata(timelineItems[index]!, sealedBoundaries);
    if (raw.type === "fileChange") deps.collectTurnFileChanges(raw);
    const hasPostTurnCompaction = afterTurnEvents.some(event => event.type === "contextCompaction");
    if (
      protocolCompactionAfterTurn(raw, timelineItems, index) ||
      deps.shouldPlaceGoalAfterTurn(raw, timelineItems, index) ||
      (hasPostTurnCompaction && PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(raw.type))
    ) {
      afterTurnEvents.push(raw);
      continue;
    }
    waveEntries.push({ raw, timelineIndex: index });
  }

  const waves = splitEntriesIntoWaves(waveEntries, params, sealedBoundaries);
  const isMultiWave = waves.length > 1;
  let gapWaveOwner = -1;
  if (hasHistoryLoad && historyGap >= 0) {
    gapWaveOwner = waves.findIndex(wave => wave.some(entry => entry.timelineIndex >= historyGap));
    if (gapWaveOwner < 0) gapWaveOwner = waves.length - 1;
  }

  const projectedItems: ExtendedTranscriptItem[] = [];
  let hasAnyFinalReply = false;
  let lastWaveFinalPhase: string | undefined;
  const resetEpoch = readTurnWaveResetEpoch(params.threadId, params.turn.id);
  const resetSuffix = resetEpoch > 0 ? `@r${resetEpoch}` : "";
  const sharedCtx = { usedPendingThinkingKey: false };

  for (let w = 0; w < waves.length; w += 1) {
    let nextUserSentAtMs: number | null = null;
    for (let nw = w + 1; nw < waves.length && nextUserSentAtMs == null; nw += 1) {
      for (const entry of waves[nw]!) {
        const ts = resolveUserItemSentAtMs(entry.raw);
        if (ts != null) {
          nextUserSentAtMs = ts;
          break;
        }
      }
    }
    const ctx: SingleWaveRenderContext = {
      waveEntries: waves[w]!,
      waveIndex: w,
      isMultiWave,
      isLastWave: w === waves.length - 1,
      historyGapTarget: w === gapWaveOwner ? historyGap : -1,
      nextUserSentAtMs,
      params,
      resetSuffix,
      usedPendingThinkingKey: sharedCtx.usedPendingThinkingKey,
    };
    const outcome = projectSingleWaveSegment(ctx, projectedItems);
    sharedCtx.usedPendingThinkingKey = ctx.usedPendingThinkingKey;
    if (outcome.hasFinalReply) hasAnyFinalReply = true;
    if (w === waves.length - 1) lastWaveFinalPhase = outcome.finalPhase;
  }

  return { projectedItems, afterTurnEvents, hasAnyFinalReply, lastWaveFinalPhase };
}
