// 后台会话事件纯数据增量更新（Per-Thread Live Ingest）：
// 不触碰 DOM、不跑 Markdown 解析，直接更新多会话实时状态池（live-store.js）中的数据，
// 让切回任何后台执行中的 Codex / Claude / Antigravity 会话时直接看到最新一帧。

import { isActiveStatusType, statusTypeOf } from "../../../../../assets/harness/session-status.js";
import { blockingRequestState } from "../approval-state";
import { applyOffsetTextDelta, clearPendingSteeringFlag, completedItem, normalizeDisplayedTurnItems, normalizeDisplayedUserMessage } from "./history-state";
import { getLiveThreadStore, isLiveStoreActive, pruneLiveThreadStores, putLiveThreadStore, touchLiveThreadStore } from "./live-store";
import {
  applySideIdleReleasedToThread,
  applyThreadSettingsUpdate,
  evaluateQueueSnapshot,
  isQueueMessageUnconfirmed,
  isVersionedQueueSnapshot,
} from "./session-model";
import { enrichTurnTranscriptEvents, mergeItemProjection, mergeTranscriptEventEntry } from "./transcript-events";
import { reconcileConfirmedInputOrder } from "../queue/sent-display";
import { computeContiguousTailOlderCursor } from "./windowed-transcript";

function normalizeBackgroundOutcome(turn?: any): any {
  if (!turn) return null;
  const status: any = turn.error ? "failed" : statusTypeOf(turn.status) || "completed";
  return {
    turnId: turn.id || null,
    status,
    ...(turn.error ? { error: turn.error } : {}),
  };
}

function dedupAgyAskQuestionOnCompleted(turn?: any): any {
  const items: any = turn?.items || [];
  const nativeTitleKeys = new Set<any>(
    items
      .filter(
        (entry: any) =>
          entry?.type === "dynamicToolCall" &&
          entry?.source === "antigravity" &&
          entry?.tool === "ask_question" &&
          Array.isArray(entry.questionAnswers) &&
          typeof entry.id === "string" &&
          !entry.id.startsWith("agy-question-reply-"),
      )
      .map((entry: any) => JSON.stringify(entry.questionAnswers.map((a: any) => String(a?.question || "").trim()).filter(Boolean)))
      .filter((key: any) => key !== "[]"),
  );
  if (!nativeTitleKeys.size) return;
  turn.items = items.filter((entry: any) => {
    if (typeof entry?.id !== "string" || !entry.id.startsWith("agy-question-reply-") || !Array.isArray(entry.questionAnswers)) return true;
    const key: any = JSON.stringify(entry.questionAnswers.map((a: any) => String(a?.question || "").trim()).filter(Boolean));
    return !nativeTitleKeys.has(key);
  });
}

function agyAskQuestionTitleKey(entry: any): string {
  return JSON.stringify(
    (Array.isArray(entry?.questionAnswers) ? entry.questionAnswers : []).map((answer: any) => String(answer?.question || "").trim()).filter(Boolean),
  );
}

// 按 6072e9be6 恢复（LP-0236）：旧位置 assets/harness/features/conversation/live-ingest.js:89-138 & 09-claude-codex-history-models.case.mjs:4687
// Antigravity 问答实时事件按题干双向精准去重：正序原位替换保序、反序忽略迟到 fallback、不误删不同题目。
export function applyAgyAskQuestionDedupe(
  items: any[],
  item: any,
  existingIndex = -1,
): { readonly skipInsertFallback: boolean; readonly replacedFallbackInPlace: boolean; readonly index: number } {
  const isAgyAskWithAnswers =
    item?.type === "dynamicToolCall" &&
    item?.source === "antigravity" &&
    item?.tool === "ask_question" &&
    Array.isArray(item.questionAnswers) &&
    typeof item.id === "string";
  if (!isAgyAskWithAnswers) {
    return { skipInsertFallback: false, replacedFallbackInPlace: false, index: existingIndex };
  }
  const key = agyAskQuestionTitleKey(item);
  if (key === "[]") {
    return { skipInsertFallback: false, replacedFallbackInPlace: false, index: existingIndex };
  }
  if (item.id.startsWith("agy-question-reply-")) {
    const hasNativeSameTitle = items.some(
      (candidate: any) =>
        candidate !== item &&
        candidate?.type === "dynamicToolCall" &&
        candidate?.source === "antigravity" &&
        candidate?.tool === "ask_question" &&
        typeof candidate.id === "string" &&
        !candidate.id.startsWith("agy-question-reply-") &&
        agyAskQuestionTitleKey(candidate) === key,
    );
    return { skipInsertFallback: hasNativeSameTitle, replacedFallbackInPlace: false, index: existingIndex };
  }
  let nextIndex = existingIndex;
  let replacedFallbackInPlace = false;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const candidate: any = items[i];
    if (candidate === item) continue;
    if (typeof candidate?.id === "string" && candidate.id.startsWith("agy-question-reply-") && agyAskQuestionTitleKey(candidate) === key) {
      if (nextIndex < 0) {
        items[i] = item;
        replacedFallbackInPlace = true;
      } else {
        items.splice(i, 1);
        if (i < nextIndex) nextIndex -= 1;
      }
      break;
    }
  }
  return { skipInsertFallback: false, replacedFallbackInPlace, index: nextIndex };
}

export function reconcileAgyAskQuestionItems(items: any[], item: any): any[] {
  const existingIndex = items.findIndex((entry: any) => entry?.id === item?.id);
  const { skipInsertFallback, replacedFallbackInPlace, index } = applyAgyAskQuestionDedupe(items, item, existingIndex);
  if (!skipInsertFallback && !replacedFallbackInPlace) {
    if (index >= 0) items[index] = item;
    else items.push(item);
  }
  return items;
}

function pendingSteeringInsertIndex(items?: any): any {
  let index: any = items.length;
  while (index > 0 && items[index - 1]?.pendingSteering === true) index -= 1;
  return index;
}

// 用户要求 Claude 正文稳定（阶段 0.5 统一经 item/updated 使用正式编号推流）：
// 迟到的未完成更新不得覆盖已完成正式正文，进行中流式正文不得变短（含末尾空白回退）或内容倒退。
export function shouldIgnoreStaleAgentMessageUpdate(previous?: any, incoming?: any): boolean {
  if (!previous || !incoming || previous.type !== "agentMessage" || incoming.type !== "agentMessage") return false;
  const prevDone: boolean = Boolean(completedItem(previous));
  const nextDone: boolean = Boolean(completedItem(incoming));
  if (prevDone && !nextDone) return true;
  if (!prevDone && !nextDone && typeof previous.text === "string" && typeof incoming.text === "string") {
    const before: string = previous.text.replace(/\s/gu, "");
    const after: string = incoming.text.replace(/\s/gu, "");
    if (before.length > 0 && (!after.startsWith(before) || (before === after && incoming.text.length < previous.text.length))) return true;
  }
  return false;
}

// 阶段 0.5 统一推送后，Claude 完整历史轮次与实时 item/updated 共用正式条目编号：
// 合并读取或滞后 claude/history/updated 期间已上屏的单条目更新（contextCompaction / 流式 agentMessage），
// 校验前缀一致性不截断不回退、无前驱时插入待生效引导之前，且不复活已移除旧项。
export function mergeClaudeLiveItemsIntoSnapshot(
  snapshotItems: readonly any[],
  prevItems: readonly any[],
  isItemTouchedAfter: (itemId: string) => boolean,
  snapshotStatus?: unknown,
): any[] {
  const items: any[] = [...snapshotItems];
  const rawStatus = typeof snapshotStatus === "string" ? snapshotStatus : (snapshotStatus as { readonly type?: string } | null | undefined)?.type || "";
  const turnTerminal = ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(rawStatus);
  const insertPreservedItem = (live: any, prevIndex: number) => {
    const afterId = prevIndex > 0 ? prevItems[prevIndex - 1]?.id : undefined;
    const after = afterId ? items.findIndex((item: any) => item.id === afterId) : -1;
    if (after >= 0) {
      items.splice(after + 1, 0, live);
    } else {
      items.splice(pendingSteeringInsertIndex(items), 0, live);
    }
  };
  for (let i = 0; i < prevItems.length; i += 1) {
    const live = prevItems[i];
    if (!live || typeof live.id !== "string" || !live.id) continue;
    if (live.type === "contextCompaction") {
      const at = items.findIndex((item: any) => item.id === live.id);
      if (at >= 0) {
        items[at] = mergeItemProjection(live, items[at]);
      } else if (isItemTouchedAfter(live.id) && i > 0) {
        const afterId = prevItems[i - 1]?.id;
        const after = afterId ? items.findIndex((item: any) => item.id === afterId) : -1;
        if (after >= 0) items.splice(after + 1, 0, live);
      }
      continue;
    }
    if (live.type === "agentMessage") {
      const touchedAfterStart = isItemTouchedAfter(live.id);
      const at = items.findIndex((item: any) => item.id === live.id);
      const liveDone = Boolean(completedItem(live));
      if (at >= 0) {
        const snapItem = items[at];
        const snapDone = Boolean(completedItem(snapItem));
        if (liveDone && !snapDone) {
          items[at] = mergeItemProjection(snapItem, live);
        } else if (!liveDone && !snapDone) {
          const liveText = typeof live.text === "string" ? live.text : "";
          const snapText = typeof snapItem.text === "string" ? snapItem.text : "";
          const liveNoWs = liveText.replace(/\s/gu, "");
          const snapNoWs = snapText.replace(/\s/gu, "");
          const isMonotonicPrefix = snapNoWs.length === 0 || liveNoWs.startsWith(snapNoWs);
          if (isMonotonicPrefix && (liveText.length > snapText.length || (touchedAfterStart && liveText.length >= snapText.length))) {
            items[at] = mergeItemProjection(snapItem, live);
          }
        }
      } else if (touchedAfterStart && (liveDone || !turnTerminal)) {
        insertPreservedItem(live, i);
      }
    }
  }
  return items;
}

/**
 * 合并滞后到达的 claude/history/updated 轮次与本地已有实时流式条目：
 * 仅当双方属于同一进行中轮次与进程代次时，保护本地刚经 item/updated 上屏的未完成 agentMessage 不被旧快照截断或抹除。
 */
export function mergeClaudeIncomingTurnWithExisting(existingTurn: any, incomingTurn: any): any {
  if (!existingTurn || !incomingTurn || !Array.isArray(existingTurn.items) || !Array.isArray(incomingTurn.items)) {
    return incomingTurn;
  }
  const sameLiveRun =
    incomingTurn.status === "inProgress" &&
    !incomingTurn._nativeDone &&
    Boolean(incomingTurn._nativeUserId) &&
    existingTurn._nativeUserId === incomingTurn._nativeUserId &&
    (!incomingTurn._process || !existingTurn._process || existingTurn._process === incomingTurn._process);
  if (!sameLiveRun) return incomingTurn;
  const hasLiveAgent = existingTurn.items.some((item: any) => item?.type === "agentMessage" && !completedItem(item));
  if (!hasLiveAgent) return incomingTurn;
  const mergedItems = mergeClaudeLiveItemsIntoSnapshot(
    incomingTurn.items,
    existingTurn.items,
    (itemId: string) => {
      const live = existingTurn.items.find((item: any) => item?.id === itemId);
      return Boolean(live && live.type === "agentMessage" && live.status === "inProgress");
    },
    incomingTurn.status,
  );
  return { ...incomingTurn, items: mergedItems };
}

function applyItemToTurn(store?: any, turn?: any, method?: any, params?: any): any {
  if (!params?.item) return;
  let index: any = turn.items.findIndex((item: any) => item.id === params.item.id);
  if (index < 0 && params.item.type === "userMessage" && typeof params.item.clientId === "string")
    index = turn.items.findIndex(
      (item: any) => (item.remotePendingInput || item.remoteConfirmedInput || item.pendingSteering === true) && item.clientId === params.item.clientId,
    );
  const previous: any = index >= 0 ? turn.items[index] : null;
  if (method === "item/started" && completedItem(previous)) return;
  if (method === "item/updated" && shouldIgnoreStaleAgentMessageUpdate(previous, params.item)) return;
  const skipRemoteCompleted: any = params.item?.type === "collabAgentToolCall" && params.item.source === "antigravity" && !completedItem(params.item);
  let item: any = {
    ...mergeItemProjection(previous, params.item),
    ...(!params.item.status ? (method === "item/completed" ? { status: "completed" } : method === "item/started" ? { status: "inProgress" } : {}) : {}),
    ...(method === "item/completed" && !skipRemoteCompleted ? { remoteItemCompleted: true } : {}),
  };
  // 双层引导状态机单调不可逆：同一条 userMessage 已晋升进正式时间线后，
  // 迟到的旧快照或旧事件不得将其退回 pendingSteering: true。
  if (previous?.type === "userMessage" && !previous.remotePendingInput && previous.pendingSteering !== true && item.pendingSteering === true) {
    item = { ...item };
    delete item.pendingSteering;
  }
  if (Number.isFinite(params.startedAtMs)) item.startedAtMs = params.startedAtMs;
  if (Number.isFinite(params.completedAtMs)) item.completedAtMs = params.completedAtMs;
  if (
    method === "item/completed" &&
    completedItem(previous) &&
    Number.isFinite(previous.completedAtMs) &&
    Number.isFinite(item.completedAtMs) &&
    previous.completedAtMs > item.completedAtMs
  )
    item = mergeItemProjection(item, previous);
  const agyDedup = applyAgyAskQuestionDedupe(turn.items, item, index);
  const skipInsertFallback = agyDedup.skipInsertFallback;
  index = agyDedup.index;
  if (!skipInsertFallback) {
    const replacedFallbackInPlace = agyDedup.replacedFallbackInPlace;
    if (!replacedFallbackInPlace) {
      if (index < 0) {
        if (item.pendingSteering === true) {
          turn.items.push(item);
        } else {
          // 保持与后端一致的双层分区不变式：旧慢步骤新产出的条目始终插在尾部待生效引导之前。
          turn.items.splice(pendingSteeringInsertIndex(turn.items), 0, item);
        }
      } else if (previous?.pendingSteering === true && item.pendingSteering !== true) {
        // 引导消息由底部待生效层晋升为正式时间线项：精确归位到所有正式条目之后、剩余待生效引导之前。
        turn.items.splice(index, 1);
        turn.items.splice(pendingSteeringInsertIndex(turn.items), 0, item);
      } else {
        turn.items[index] = item;
      }
    }
  }
  if (item.type === "error" && typeof item.id === "string" && item.id.startsWith("native-retry-")) turn.items = normalizeDisplayedTurnItems(turn.items);
  if (typeof item.id === "string") {
    store.touchedItems?.add(`${turn.id}:${item.id}`);
    store.partialItems?.delete(`${turn.id}:${item.id}`);
  }
}

function applyDeltaToTurn(store?: any, turn?: any, method?: any, params?: any): any {
  if (!params?.itemId || (params.delta == null && method !== "item/reasoning/summaryPartAdded" && method !== "item/fileChange/patchUpdated"))
    return { updatedItem: null, createdNewItem: false };
  const isTextDelta = !method.includes("commandExecution") && !method.includes("reasoning") && method !== "item/fileChange/patchUpdated";
  let index: any = turn.items.findIndex((item: any) => item.id === params.itemId);
  let item: any = index < 0 ? null : turn.items[index];
  if (isTextDelta) {
    const curText = typeof item?.text === "string" ? item.text : "";
    const aligned = applyOffsetTextDelta(curText, String(params.delta || ""), params.textOffset);
    if (aligned.kind === "noop") return { updatedItem: null, createdNewItem: false };
    if (aligned.kind === "gap") {
      if (store) store.syncState = "stale";
      return { updatedItem: null, createdNewItem: false, needsHistoryResync: true };
    }
  }
  const createdNewItem = !item;
  if (!item) {
    const type: any = method.includes("commandExecution")
      ? "commandExecution"
      : method.includes("reasoning")
        ? "reasoning"
        : method.includes("fileChange")
          ? "fileChange"
          : method.includes("/plan/")
            ? "plan"
            : "agentMessage";
    item = { id: params.itemId, type, status: "inProgress" };
    index = pendingSteeringInsertIndex(turn.items);
    turn.items.splice(index, 0, item);
    // 漏收 item/started 直接收到后续增量时登记 partialItems 并标记 stale，
    // 切回时保留当前画面，并在后台静默补齐前半段内容时供 mergeLiveText 正确拼接。
    if (!store.partialItems) store.partialItems = new Set<any>();
    store.partialItems.add(`${turn.id}:${item.id}`);
    store.syncState = "stale";
  } else if (completedItem(item)) return { updatedItem: null, createdNewItem: false };
  item = { ...item };
  if (method.includes("commandExecution")) item.aggregatedOutput = (item.aggregatedOutput || "") + (params.delta || "");
  else if (method.includes("reasoning")) {
    const field: any = method === "item/reasoning/textDelta" ? "content" : "summary";
    const partIndex: any = params[field === "content" ? "contentIndex" : "summaryIndex"] || 0;
    const parts: any = Array.isArray(item[field]) ? [...item[field]] : item[field] ? [item[field]] : [];
    while (parts.length <= partIndex) parts.push("");
    const part: any = parts[partIndex],
      text = (typeof part === "string" ? part : part?.text || "") + (params.delta || "");
    parts[partIndex] = typeof part === "object" && part ? { ...part, text } : text;
    item[field] = parts;
  } else if (method === "item/fileChange/patchUpdated") item.changes = params.changes;
  else {
    const aligned = applyOffsetTextDelta(item.text || "", String(params.delta || ""), params.textOffset);
    if (aligned.kind !== "append") return { updatedItem: null, createdNewItem: false };
    item.text = aligned.text;
  }
  turn.items[index] = item;
  store.touchedItems?.add(`${turn.id}:${item.id}`);
  return { updatedItem: item, createdNewItem };
}

function mergeBackgroundRequests(existingRequests?: any, nextBlocking?: any): any {
  const asyncQuestions: any = (Array.isArray(existingRequests) ? existingRequests : []).filter((req: any) => req?.method === "remote/requestUserInputAsync");
  return [...nextBlocking, ...asyncQuestions];
}

function replaceBackgroundAsyncQuestions(existingRequests?: any, nextAsync?: any): any {
  const blocking: any = (Array.isArray(existingRequests) ? existingRequests : []).filter((req: any) => req?.method !== "remote/requestUserInputAsync");
  return [...blocking, ...nextAsync];
}

export function ensureActivePaneLiveStore(scope?: any, threadId?: any, seed: any = null, { requireTurns = false, extraSnapshot = null }: any = {}): any {
  const existing: any = getLiveThreadStore(scope, threadId);
  if (existing || !seed?.ensureForActivePane) return existing;
  const hasTurns: any = Boolean(seed.initialTurns && typeof seed.initialTurns.values === "function");
  if (requireTurns && (!hasTurns || !seed.initialTurns.size)) return null;
  return putLiveThreadStore(
    scope,
    threadId,
    {
      thread: seed.initialThread?.id === threadId ? seed.initialThread : { id: threadId },
      turns: hasTurns ? seed.initialTurns : new Map<any, any>(),
      ...(seed.initialTranscriptEvents ? { transcriptEvents: seed.initialTranscriptEvents } : {}),
      ...(seed.initialPartialItems ? { partialItems: seed.initialPartialItems } : {}),
      ...(seed.initialSessionPlan !== undefined ? { sessionPlan: seed.initialSessionPlan } : {}),
      hydrated: false,
      syncState: "stale",
      ...(Array.isArray(seed.initialClaudeOrder) ? { claudeOrder: [...seed.initialClaudeOrder] } : {}),
      ...(typeof seed.initialSideHistoryVersion === "number" ? { sideHistoryVersion: seed.initialSideHistoryVersion } : {}),
      ...(extraSnapshot || {}),
    },
    { protectedThreadId: threadId },
  );
}

export function ingestBackgroundThreadEvent(scope?: any, event?: any, rawParams?: any, options: any = {}): any {
  const {
    nativeError = null,
    selectedId = null,
    allowSelected = false,
    unread = undefined,
    ensureForActivePane = false,
    initialThread = null,
    initialClaudeOrder = null,
    initialQueueSnapshotVersion = null,
    initialRetiredQueueEpochs = null,
    allowUnloadedCreate = false,
    prunedEditTurnIds = null,
  } = options;
  const params: any = rawParams || {};
  const threadId: any = params.threadId ?? params.conversationId ?? params.thread?.id ?? nativeError?.threadId;
  if (!scope || typeof threadId !== "string" || !threadId || (!allowSelected && threadId === selectedId)) return false;
  const store: any = ensureActivePaneLiveStore(scope, threadId, options, {
    extraSnapshot: {
      active: false,
      ...(initialQueueSnapshotVersion ? { queueSnapshotVersion: { ...initialQueueSnapshotVersion } } : {}),
      ...(Array.isArray(initialRetiredQueueEpochs) ? { retiredQueueEpochs: initialRetiredQueueEpochs } : {}),
      ...(typeof initialThread?.ephemeral === "boolean" ? { ephemeral: initialThread.ephemeral } : {}),
    },
  });
  if (!store || (!store.hydrated && !ensureForActivePane)) return false;
  if (!Array.isArray(store.claudeOrder) && Array.isArray(initialClaudeOrder)) {
    store.claudeOrder = [...initialClaudeOrder];
  }
  const method: any = event?.method;
  // 已关闭或已过期/闲置退订的临时侧边线程不再接收普通实时流写入，避免终态线程被晚到事件复活。
  const hardEnded: any =
    store.thread?.sideThreadClosed === true ||
    (store.thread?.ephemeral !== false && (store.thread?.sideThreadExpired === true || store.thread?.sideIdleReleased === true));
  if (hardEnded && method !== "remote/sideIdleReleased" && method !== "remote/resync") return false;
  const wasActive: any = isLiveStoreActive(store);

  if (method === "claude/history/updated") {
    if (!params.thread || params.thread.id !== threadId || !Array.isArray(params.turns)) return false;
    if (Array.isArray(params.sessionPlan)) {
      store.sessionPlan = params.sessionPlan;
      store.touchedFields?.add("$session:plan");
    }
    const incomingThread: any = { ...params.thread };
    const hasQueuePayload: any = Array.isArray(incomingThread.queuedMessages) || isVersionedQueueSnapshot(incomingThread);
    if (hasQueuePayload) {
      if (!(store.retiredQueueEpochs instanceof Set)) store.retiredQueueEpochs = new Set<any>();
      if (!store.queueSnapshotVersion && isVersionedQueueSnapshot(store.thread)) {
        store.queueSnapshotVersion = {
          queueEpoch: store.thread.queueEpoch,
          queueRevision: store.thread.queueRevision,
        };
      }
      const queueEval: any = evaluateQueueSnapshot({
        currentVersion: store.queueSnapshotVersion,
        retiredEpochs: store.retiredQueueEpochs,
        snapshot: incomingThread,
        authoritative: false,
      });
      if (queueEval.decision === "apply") {
        if (queueEval.retireEpoch) store.retiredQueueEpochs.add(queueEval.retireEpoch);
        store.queueSnapshotVersion = queueEval.nextVersion;
      } else {
        if (queueEval.decision === "needsReload") store.syncState = "stale";
        delete incomingThread.queuedMessages;
        delete incomingThread.queuedEdits;
        delete incomingThread.queueEpoch;
        delete incomingThread.queueRevision;
      }
    }
    store.thread = store.thread ? { ...store.thread, ...incomingThread } : incomingThread;
    if (Array.isArray(params.turnIds)) {
      const valid = new Set<any>(params.turnIds);
      for (const [key, value] of [...store.turns.entries()]) {
        if (value?._nativeUserId && !valid.has(key)) {
          store.turns.delete(key);
          store.touchedTurns?.add(key);
        }
      }
      store.claudeOrder = [...params.turnIds];
      store.touchedFields?.add("$session:claudeOrder");
      store.knownTurnCount = params.turnIds.length;
    }
    for (const snapshot of [...params.turns].reverse()) {
      if (!snapshot?.id || !Array.isArray(snapshot.items)) continue;
      const priorTurn: any = store.turns.get(snapshot.id);
      const normalizedTurn: any = { ...snapshot, items: normalizeDisplayedTurnItems(snapshot.items) };
      const value: any = mergeClaudeIncomingTurnWithExisting(priorTurn, normalizedTurn);
      if (value.items.some((i: any) => i.type === "contextCompaction")) {
        const prior: any = priorTurn?.items || [];
        value.items = value.items.map((i: any) =>
          i.type === "contextCompaction"
            ? mergeItemProjection(
                prior.find((p: any) => p.id === i.id),
                i,
              )
            : i,
        );
      }
      store.turns.set(value.id, enrichTurnTranscriptEvents(value, store.transcriptEvents));
      store.touchedTurns?.add(value.id);
      for (const item of value.items) {
        if (typeof item?.id === "string") store.touchedItems?.add(`${value.id}:${item.id}`);
      }
    }
    if (!Array.isArray(params.turnIds) && Array.isArray(prunedEditTurnIds) && prunedEditTurnIds.length && Array.isArray(store.claudeOrder)) {
      const removedSet = new Set<any>(prunedEditTurnIds);
      store.claudeOrder = store.claudeOrder.filter((turnKey: any) => !removedSet.has(turnKey));
      store.touchedFields?.add("$session:claudeOrder");
    }
    if (Array.isArray(store.claudeOrder)) {
      const known = new Set<any>(store.claudeOrder);
      const ordered: any = store.claudeOrder.filter((id: any) => store.turns.has(id)).map((id: any) => [id, store.turns.get(id)]);
      ordered.push(...[...store.turns.entries()].filter(([id]: any) => !known.has(id)));
      store.turns = new Map<any, any>(ordered);
      const nextCursor: any = computeContiguousTailOlderCursor(store.claudeOrder, store.turns);
      if (nextCursor !== undefined) store.olderCursor = nextCursor;
    }
    store.active = isActiveStatusType(statusTypeOf(store.thread?.status)) || [...store.turns.values()].some((t: any) => t?.status === "inProgress");
    if (wasActive && !isLiveStoreActive(store)) {
      touchLiveThreadStore(store);
      pruneLiveThreadStores(scope, selectedId);
    }
    return { ingested: true };
  }

  if (method === "remote/sideIdleReleased") {
    // 与 conversation-pane.js 共用 session-model 的单一分流规则：仅临时侧边写入过期终态，
    // 持久侧边（ephemeral === false）仅更新为 notLoaded 并标 stale，切回仍可恢复对话。
    const result: any = applySideIdleReleasedToThread(store.thread?.id === threadId ? store.thread : null, params, store.ephemeral);
    if (store.thread?.id === threadId && result.nextThread) {
      store.thread = result.nextThread;
    }
    store.ephemeral = result.ephemeral;
    store.active = false;
    store.syncState = "stale";
    return true;
  }
  if (method === "remote/resync") {
    store.syncState = "stale";
    return true;
  }
  if (method === "remote/requestsChanged") {
    if (Array.isArray(params.requests) && store.thread) {
      const blocking: any = blockingRequestState(threadId);
      if (params.requestsEpoch && blocking?.retiredEpochs?.has(params.requestsEpoch)) return false;
      if (
        params.requestsEpoch &&
        blocking?.epoch === params.requestsEpoch &&
        Number.isFinite(params.requestsRevision) &&
        Number.isFinite(blocking.revision) &&
        params.requestsRevision < blocking.revision
      )
        return false;
      const sameEpoch: any = !params.requestsEpoch || !store.thread.requestsEpoch || params.requestsEpoch === store.thread.requestsEpoch;
      const newerRev: any =
        !sameEpoch ||
        !Number.isFinite(params.requestsRevision) ||
        !Number.isFinite(store.thread.requestsRevision) ||
        params.requestsRevision >= store.thread.requestsRevision;
      if (newerRev) {
        store.thread = {
          ...store.thread,
          requests: mergeBackgroundRequests(store.thread.requests, params.requests),
          ...(params.requestsEpoch ? { requestsEpoch: params.requestsEpoch } : {}),
          ...(Number.isFinite(params.requestsRevision) ? { requestsRevision: params.requestsRevision } : {}),
        };
      }
    } else store.syncState = "stale";
    return true;
  }
  if (method === "remote/asyncQuestionsChanged") {
    if (store.thread && Array.isArray(params.requests)) {
      store.thread = {
        ...store.thread,
        requests: replaceBackgroundAsyncQuestions(store.thread.requests, params.requests),
      };
    }
    return true;
  }
  if (method === "serverRequest/resolved") {
    if (store.thread && Array.isArray(store.thread.requests) && params.requestId != null) {
      store.thread = {
        ...store.thread,
        requests: store.thread.requests.filter((req: any) => req?.id !== params.requestId),
      };
    }
    return true;
  }
  if (method === "thread/queue/changed") {
    if (store.thread && Array.isArray(params.queuedMessages)) {
      if (!(store.retiredQueueEpochs instanceof Set)) store.retiredQueueEpochs = new Set<any>();
      if (!store.queueSnapshotVersion && isVersionedQueueSnapshot(store.thread)) {
        store.queueSnapshotVersion = {
          queueEpoch: store.thread.queueEpoch,
          queueRevision: store.thread.queueRevision,
        };
      }
      const evaluation: any = evaluateQueueSnapshot({
        currentVersion: store.queueSnapshotVersion,
        retiredEpochs: store.retiredQueueEpochs,
        snapshot: params,
        authoritative: false,
      });
      if (evaluation.decision === "ignore") return false;
      if (evaluation.decision === "needsReload") {
        store.syncState = "stale";
        return false;
      }
      if (evaluation.retireEpoch) store.retiredQueueEpochs.add(evaluation.retireEpoch);
      store.queueSnapshotVersion = evaluation.nextVersion;
      const hasUnconfirmed: any = params.queuedMessages.some(isQueueMessageUnconfirmed);
      store.thread = {
        ...store.thread,
        queuedMessages: params.queuedMessages,
        ...(Array.isArray(params.queuedEdits) ? { queuedEdits: params.queuedEdits } : {}),
        ...(evaluation.nextVersion ? { queueEpoch: evaluation.nextVersion.queueEpoch, queueRevision: evaluation.nextVersion.queueRevision } : {}),
        ...(hasUnconfirmed ? { messageEditReady: false, editableMessage: null } : {}),
      };
    }
    return true;
  }
  if (method === "thread/name/updated" && typeof (params.name ?? params.title) === "string" && store.thread) {
    store.thread = { ...store.thread, title: params.name ?? params.title };
    return true;
  }
  if (method === "thread/readState/updated" || method === "thread/readState/changed") {
    if (store.thread) {
      store.thread = {
        ...store.thread,
        readState: params.readState,
        hasUnreadTurn: params.readState?.firstUnread != null,
      };
    }
    return true;
  }
  if (method === "thread/settings/updated") {
    if (store.thread) {
      store.thread = applyThreadSettingsUpdate(store.thread, params);
    }
    return true;
  }
  if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
    if (store.thread) store.thread = { ...store.thread, goal: method === "thread/goal/updated" ? params.goal : null };
    return true;
  }
  if (method === "thread/tokenUsage/updated" && store.thread) {
    store.thread = { ...store.thread, tokenUsage: params.tokenUsage };
    return true;
  }
  if (method === "thread/status/changed") {
    const statusType: any = statusTypeOf(params.status);
    const becomingIdle: any = ["idle", "completed", "failed", "interrupted"].includes(statusType);
    if (store.thread) {
      const next: any = { ...store.thread, status: params.status };
      if (Object.hasOwn(params, "passiveActiveTurnId")) {
        next.passiveActiveTurnId = typeof params.passiveActiveTurnId === "string" && params.passiveActiveTurnId ? params.passiveActiveTurnId : null;
        next.passiveStartedAtMs = Number.isFinite(params.passiveStartedAtMs) ? params.passiveStartedAtMs : null;
        if (next.passiveActiveTurnId) {
          next.messageEditReady = false;
          next.editableMessage = null;
        }
      } else if (becomingIdle) {
        next.passiveActiveTurnId = null;
        next.passiveStartedAtMs = null;
      }
      if (becomingIdle && params.passiveSettled === true) {
        const markUnread: any = typeof unread === "boolean" ? unread : true;
        if (markUnread) next.hasUnreadTurn = true;
      }
      if (["active", "inProgress", "running", "idle", "completed", "failed", "interrupted", "waiting", "pending"].includes(statusType)) {
        const { attentionState: _attention, ...priority } = next.priority || {};
        next.priority = { ...priority, active: isActiveStatusType(statusType) };
      }
      store.thread = next;
    }
    if (becomingIdle && params.passiveSettled === true) {
      // 后端 settle_passive_active 清零本地转录水位以供重读时回填后台命令终态回执；
      // 后台 live-store 标为 stale，切回时零白屏展示正文并静默补拉最新历史，与前台 scheduleReload 对齐。
      store.syncState = "stale";
    }
    if (isActiveStatusType(statusType)) store.active = true;
    else if (becomingIdle) {
      store.active = [...store.turns.values()].some((t: any) => t?.status === "inProgress");
      if (wasActive && !isLiveStoreActive(store)) {
        touchLiveThreadStore(store);
        pruneLiveThreadStores(scope, selectedId);
      }
    }
    return true;
  }

  const turnId: any = params.turnId || params.turn?.id || nativeError?.turnId;
  if (!turnId) return false;
  const existed: any = store.turns.has(turnId);
  const existingTurn: any = existed ? store.turns.get(turnId) : null;
  // 与前台 events.js 对齐的统一分页窗口准入不变量：
  // 未加载的历史轮次（命中 store.claudeOrder）或纯修补类更新事件不得在后台状态池尾插空壳轮次或误增 knownTurnCount。
  if (
    !existed &&
    ((Array.isArray(store.claudeOrder) && store.claudeOrder.includes(turnId)) ||
      (!allowUnloadedCreate && ["item/updated", "turn/plan/updated", "turn/diff/updated"].includes(method)))
  ) {
    return false;
  }
  // 迟到 turn/started 若命中已终态轮次（无论仍在 turns 中还是已记录于 lastTurnOutcome），
  // 必须先直接返回，禁止递增 knownTurnCount 或向 turns 写入幽灵 inProgress 空轮。
  if (
    method === "turn/started" &&
    ((existed && ["completed", "failed", "interrupted"].includes(statusTypeOf(existingTurn?.status))) ||
      (store.thread?.lastTurnOutcome?.turnId === turnId && ["completed", "failed", "interrupted"].includes(store.thread.lastTurnOutcome.status)))
  ) {
    return true;
  }
  const normalizedParams: any = {
    ...params,
    ...(params.item ? { item: normalizeDisplayedUserMessage(params.item) } : {}),
    ...(Array.isArray(params.turn?.items) ? { turn: { ...params.turn, items: normalizeDisplayedTurnItems(params.turn.items) } } : {}),
  };
  if (nativeError?.item) normalizedParams.item = nativeError.item;
  if (normalizedParams.item?.type === "contextCompaction" && ["item/started", "item/completed"].includes(method)) {
    let nextCompactionItem: any = { ...normalizedParams.item, completed: method === "item/completed" };
    // 用户要求（2026-12-24 统一压缩位置规则）：压缩在启动瞬间（item/started）按目标轮次是否已闭合一次性冻结锚点，
    // 保证「压缩中 === 压缩待确认 === 压缩后」全程零跳动；已存在原生检查点或显式锚点时保留原值。
    if (
      method === "item/started" &&
      (!nextCompactionItem.compactionAnchor || typeof nextCompactionItem.compactionAnchor !== "object") &&
      !Number.isSafeInteger(nextCompactionItem.nativeCheckpointStep) &&
      !nextCompactionItem.beforeItemId
    ) {
      const existingStatus: any = typeof existingTurn?.status === "string" ? existingTurn.status : existingTurn?.status?.type;
      const turnAlreadyClosed: boolean =
        Boolean(existed) &&
        (["completed", "failed", "interrupted", "cancelled", "canceled"].includes(existingStatus) ||
          existingTurn?._nativeEndedWithoutReply === true ||
          Boolean(existingTurn?.error));
      const afterTurn: boolean = nextCompactionItem.source === "manual" ? true : nextCompactionItem.source === "automatic" ? false : turnAlreadyClosed;
      const lastStableItem: any = [...(existingTurn?.items || [])]
        .reverse()
        .find((candidate: any) => candidate?.id && candidate.id !== nextCompactionItem.id && !candidate.pendingSteering && !candidate.remotePendingInput);
      nextCompactionItem = {
        ...nextCompactionItem,
        compactionAnchor: {
          ...(lastStableItem?.id ? { afterItemId: lastStableItem.id } : {}),
          afterTurn,
        },
      };
    }
    normalizedParams.item = nextCompactionItem;
  }
  if (normalizedParams.item) {
    mergeTranscriptEventEntry(store.transcriptEvents, {
      turnId,
      item: normalizedParams.item,
      beforeItemId: normalizedParams.item.beforeItemId ?? null,
    });
  }
  for (const item of normalizedParams.turn?.items || []) {
    mergeTranscriptEventEntry(store.transcriptEvents, {
      turnId,
      item,
      beforeItemId: item?.beforeItemId ?? null,
    });
  }
  let turn: any = existed ? { ...existingTurn, items: [...(existingTurn.items || [])] } : { id: turnId, status: "inProgress", items: [] };
  if (!existed && Number.isInteger(store.knownTurnCount)) store.knownTurnCount += 1;

  if (method === "turn/started" || method === "turn/completed") {
    const timing: any = Object.fromEntries(
      ["startedAt", "completedAt", "durationMs", "turnStartedAtMs", "turnCompletedAtMs"]
        .filter((field: any) => Number.isFinite(turn[field]))
        .map((field: any) => [field, turn[field]]),
    );
    const preservedTerminalError: any = method === "turn/completed" && turn.error && !normalizedParams.turn?.error ? turn.error : null;
    const items = new Map<any, any>((turn.items || []).map((item: any) => [item.id, item]));
    for (const item of normalizedParams.turn?.items || []) {
      const skipRemoteCompleted: any = item?.type === "collabAgentToolCall" && item.source === "antigravity" && !completedItem(item);
      const incoming: any = method === "turn/completed" && !skipRemoteCompleted ? { ...item, remoteItemCompleted: true } : item;
      items.set(item.id, mergeItemProjection(items.get(item.id), incoming, method === "turn/completed" ? { fromTurnCompleted: true } : null));
      if (typeof item?.id === "string") {
        store.touchedItems?.add(`${turnId}:${item.id}`);
        store.partialItems?.delete(`${turnId}:${item.id}`);
      }
    }
    Object.assign(turn, normalizedParams.turn, { items: [...items.values()] });
    const completedItemsView: any = normalizedParams.turn?.itemsView ?? normalizedParams.itemsView;
    const isPartialCompletedView: any = method === "turn/completed" && (completedItemsView === "summary" || completedItemsView === "notLoaded");
    const hasCompleteIncomingItems: boolean =
      method === "turn/completed" && !isPartialCompletedView && Array.isArray(normalizedParams.turn?.items) && normalizedParams.turn.items.length > 0;
    if (hasCompleteIncomingItems) {
      // 阶段 0.6-4（C1/C12）：仅在后端下发完整终态 items 时清除被后端确认的待生效标记，部分视图或空 items 绝不擅自转正。
      const incomingIds = new Set(normalizedParams.turn.items.map((it: any) => it?.id).filter(Boolean));
      turn.items = (turn.items || []).map((it: any) => (incomingIds.has(it?.id) ? clearPendingSteeringFlag(it) : it));
    }
    if (preservedTerminalError) {
      turn.error = preservedTerminalError;
      turn.status = "failed";
    }
    if (method === "turn/completed") dedupAgyAskQuestionOnCompleted(turn);
    if (!isPartialCompletedView) {
      reconcileConfirmedInputOrder(turn, normalizedParams.turn?.items);
    }
    for (const [field, value] of Object.entries(timing)) if (!Number.isFinite(turn[field])) turn[field] = value;
    if (Number.isFinite(normalizedParams.startedAtMs)) turn.turnStartedAtMs = normalizedParams.startedAtMs;
    if (Number.isFinite(normalizedParams.completedAtMs)) turn.turnCompletedAtMs = normalizedParams.completedAtMs;
    turn.status = method === "turn/started" ? "inProgress" : turn.error ? "failed" : normalizedParams.turn?.status || "completed";
    store.touchedTurns?.add(turnId);
    if (store.thread) {
      if (method === "turn/started") {
        store.thread = {
          ...store.thread,
          status: { type: "active" },
          passiveActiveTurnId: null,
          passiveStartedAtMs: null,
          lastTurnOutcome: null,
          priority: { ...(store.thread.priority || {}), active: true, attentionState: "active" },
          messageEditReady: false,
          editableMessage: null,
        };
      } else {
        const outcome: any = normalizeBackgroundOutcome(turn);
        const markUnread: any = typeof unread === "boolean" ? unread : true;
        store.thread = {
          ...store.thread,
          status: turn.status,
          passiveActiveTurnId: null,
          passiveStartedAtMs: null,
          lastTurnOutcome: outcome,
          ...(typeof unread === "boolean" && store.thread.viewKind === "side" ? { hasUnreadTurn: unread } : {}),
          priority: {
            ...(store.thread.priority || {}),
            active: false,
            attentionState: outcome?.status === "failed" ? "error" : markUnread ? "unread" : "idle",
          },
        };
      }
    }
    store.active = method === "turn/started";
    // Codex 逐条编辑元数据（messageMetadata.editable）与 sentAtMs 仅由 /api/read/history 下发，
    // 且前端 syncEditableMessageMetadata 对 messageEditHistory=true 会跳过；仅在该能力启用且本轮用户消息缺元数据时按需标 stale 静默补齐。
    if (
      method === "turn/completed" &&
      store.thread?.capabilities?.messageEditHistory === true &&
      (turn.items || []).some((item: any) => item?.type === "userMessage" && !item.messageMetadata)
    ) {
      store.syncState = "stale";
    }
  }
  if (normalizedParams.item) {
    applyItemToTurn(store, turn, method, normalizedParams);
  }
  if (method === "turn/plan/updated" && Array.isArray(normalizedParams.plan)) {
    const stalePlan: any =
      normalizedParams.remotePlanEpoch &&
      normalizedParams.remotePlanEpoch === turn.remotePlanEpoch &&
      Number.isSafeInteger(normalizedParams.remotePlanRevision) &&
      Number.isSafeInteger(turn.remotePlanRevision) &&
      normalizedParams.remotePlanRevision < turn.remotePlanRevision;
    if (!stalePlan) {
      turn.plan = normalizedParams.plan;
      if (normalizedParams.remotePlanEpoch) {
        turn.remotePlanEpoch = normalizedParams.remotePlanEpoch;
        turn.remotePlanRevision = normalizedParams.remotePlanRevision;
      }
      store.touchedFields?.add(`${turnId}:plan`);
      if (threadId.startsWith("claude-")) {
        store.sessionPlan = normalizedParams.plan;
        store.touchedFields?.add("$session:plan");
      }
    }
  }
  if (method === "turn/diff/updated") {
    turn.diff = normalizedParams.diff;
    store.touchedFields?.add(`${turnId}:diff`);
  }
  const deltaOutcome: any = applyDeltaToTurn(store, turn, method, normalizedParams);
  if (nativeError?.terminal && nativeError.turnId === turnId) {
    turn.status = "failed";
    turn.error = nativeError.turnError;
    turn.turnCompletedAtMs = Date.now();
    store.active = false;
    store.touchedTurns?.add(turnId);
    if (store.thread) {
      const outcome: any = normalizeBackgroundOutcome(turn);
      store.thread = {
        ...store.thread,
        status: "failed",
        lastTurnOutcome: outcome,
        priority: { ...(store.thread.priority || {}), active: false, attentionState: "error" },
      };
    }
  }
  store.turns.set(turnId, enrichTurnTranscriptEvents(turn, store.transcriptEvents));
  if (wasActive && !isLiveStoreActive(store)) {
    touchLiveThreadStore(store);
    pruneLiveThreadStores(scope, selectedId);
  }
  const pureStreamDelta: any =
    deltaOutcome?.updatedItem &&
    !deltaOutcome.createdNewItem &&
    !normalizedParams.turn &&
    !normalizedParams.item &&
    method !== "item/fileChange/patchUpdated" &&
    method !== "turn/plan/updated" &&
    method !== "turn/diff/updated" &&
    method !== "turn/started" &&
    method !== "turn/completed" &&
    !(nativeError?.terminal && nativeError.turnId === turnId)
      ? { turnId, item: deltaOutcome.updatedItem }
      : null;
  return {
    ingested: true,
    turnId,
    pureStreamDelta,
    createdNewDeltaItem: Boolean(deltaOutcome?.createdNewItem),
    needsHistoryResync: Boolean(deltaOutcome?.needsHistoryResync),
  };
}

// 统一锚定压缩写入（Claude 开始 / AGY 自动完成检查点）：在共享 liveStore 上原位插入，主会话与侧边面板走同一数据路径。
export function applyAnchoredCompactionsToLiveStore(scope?: any, threadId?: any, entries?: any, options: any = {}): any {
  if (!scope || typeof threadId !== "string" || !threadId || !Array.isArray(entries) || !entries.length) return false;
  const store: any = ensureActivePaneLiveStore(scope, threadId, options, { requireTurns: true });
  if (!store || (!store.hydrated && !options.ensureForActivePane)) return false;
  for (const entry of entries) {
    if (!entry || typeof entry.turnId !== "string") return false;
    const { turnId, item, afterItemId } = entry;
    const row: any = store.turns.get(turnId),
      anchor: any = afterItemId || item?.beforeItemId;
    if (!row || !Array.isArray(row.items) || item?.type !== "contextCompaction" || !item.id || (anchor && !row.items.some((i: any) => i.id === anchor)))
      return false;
  }
  const startedEntries: any = [];
  for (const { turnId, item, afterItemId } of entries) {
    const turn: any = store.turns.get(turnId);
    const items: any = [...turn.items];
    const i: any = items.findIndex((v: any) => v.id === item.id);
    const previous: any = items[i];
    if (afterItemId && completedItem(previous)) continue;
    if (i >= 0) items.splice(i, 1);
    const at: any = afterItemId
      ? items.findIndex((v: any) => v.id === afterItemId) + 1
      : item.beforeItemId
        ? items.findIndex((v: any) => v.id === item.beforeItemId)
        : items.length;
    items.splice(at, 0, mergeItemProjection(previous, item));
    store.turns.set(turnId, enrichTurnTranscriptEvents({ ...turn, items }, store.transcriptEvents));
    store.touchedItems?.add(`${turnId}:${item.id}`);
    if (afterItemId) startedEntries.push({ turnId, item });
  }
  return { applied: true, startedEntries };
}

// 在共享 liveStore 中裁剪被历史编辑替换的旧分支轮次，确保随后同帧合并与各订阅面板拉取一致。
export function pruneLiveStoreBranch(scope?: any, threadId?: any, editedTurnId?: any, authoritativeIds: any = null, seed: any = null): any {
  if (!scope || typeof threadId !== "string" || !threadId || !editedTurnId) return [];
  const store: any = ensureActivePaneLiveStore(scope, threadId, seed, {
    requireTurns: true,
    extraSnapshot: {
      active: false,
      ...(typeof seed?.initialThread?.ephemeral === "boolean" ? { ephemeral: seed.initialThread.ephemeral } : {}),
    },
  });
  if (!store?.turns?.size) return [];
  if (!Array.isArray(store.claudeOrder) && Array.isArray(seed?.initialClaudeOrder)) {
    store.claudeOrder = [...seed.initialClaudeOrder];
  }
  const keepSet: any = Array.isArray(authoritativeIds) ? new Set<any>(authoritativeIds) : null;
  const entries: any = [...store.turns.entries()];
  const cutIndex: any = entries.findIndex(([turnKey]: any) => turnKey === editedTurnId);
  const candidates: any = cutIndex >= 0 ? entries.slice(cutIndex) : keepSet ? entries : [];
  if (!candidates.length) return [];
  const pruned: any = [];
  for (const [turnKey] of candidates) {
    if (keepSet?.has(turnKey)) continue;
    pruned.push(turnKey);
    store.turns.delete(turnKey);
    store.touchedTurns?.add(turnKey);
    for (const key of [...(store.partialItems || [])]) if (key.startsWith(`${turnKey}:`)) store.partialItems.delete(key);
    for (const [eventKey, entry] of [...(store.transcriptEvents?.entries?.() || [])]) {
      if (entry?.turnId === turnKey) store.transcriptEvents.delete(eventKey);
    }
  }
  if (pruned.length && Array.isArray(store.claudeOrder)) {
    const removedSet = new Set<any>(pruned);
    store.claudeOrder = store.claudeOrder.filter((turnKey: any) => !removedSet.has(turnKey));
    store.touchedFields?.add("$session:claudeOrder");
  }
  return pruned;
}
