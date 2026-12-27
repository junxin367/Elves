// 按会话 ID 维护的多会话实时状态池（Per-Thread Live Store）：
// 1. 已读过或正在执行的会话在后台持续接收实时事件更新纯数据（零后台 DOM 操作），切换时直接零加载显示最新内容；
// 2. 正在执行的会话永不淘汰，空闲会话按常规设置“会话缓存数”（默认 4 个，范围 1～20 个）执行 LRU 保留并附带 DOM 视图池；
// 3. 断线重连或全量重同步时标记为 stale，切回后保持现有画面并在后台静默校准，不清空回“加载中”。

import { isActiveStatusType, statusTypeOf } from "../../../../../assets/harness/session-status.js";
import { appearance, liveThreadCacheDefault, liveThreadCacheMax, liveThreadCacheMin } from "../../../../../assets/harness/features/appearance/theme.js";
import { isProtectedLiveThread } from "../core/pane-registry";
import { completedItem, storedTranscriptEventTypes } from "./history-state";
import { evaluateQueueSnapshot, getSessionLeaseCount, isVersionedQueueSnapshot } from "./session-model";

const stores = new Map<any, any>();
const MAX_PARKED_TURNS = 24;

export function currentLiveThreadLimit(): any {
  const raw: any = appearance?.liveThreadCacheLimit;
  return Number.isInteger(raw) ? Math.min(liveThreadCacheMax, Math.max(liveThreadCacheMin, raw)) : liveThreadCacheDefault;
}

function storeKey(scope?: any, threadId?: any): any {
  return scope && threadId ? JSON.stringify([scope, threadId]) : "";
}

function isFingerprintActiveStatus(type?: any): any {
  return ["active", "inProgress", "running", "pending"].includes(type);
}

function isTerminalStatusType(type?: any): any {
  return ["completed", "failed", "interrupted", "declined", "cancelled", "canceled"].includes(type);
}

const fingerprintDisplayItemTypes = new Set<any>([
  "userMessage",
  "agentMessage",
  "reasoning",
  "plan",
  "modelChanged",
  "modelRerouted",
  "claudeLocalCommand",
  "claudeNotice",
  "claudeTaskNotification",
]);

// 与后端 service_history::fingerprint_item_completed 完全同构的完成态判定：
// 1. 显式进行中状态优先判未完成（避免 AGY 子代理卡片含 completedAtMs 但状态仍为 inProgress 时误判）；
// 2. 兼容终态枚举、remoteItemCompleted、completedAtMs 及 contextCompaction.completed；
// 3. 终态轮次中缺失原生 status 的纯展示类消息按终态计，消除 Codex latest_turn 与 SSE/history 的状态分裂。
export function isFingerprintItemCompleted(item?: any, turnTerminal: any = false): any {
  if (!item || typeof item !== "object") return false;
  const status: any = statusTypeOf(item.status);
  if (isFingerprintActiveStatus(status)) return false;
  if (
    item.remoteItemCompleted === true ||
    isTerminalStatusType(status) ||
    (typeof item.completedAtMs === "number" && Number.isFinite(item.completedAtMs)) ||
    item.type === "goalCompleted" ||
    (item.type === "contextCompaction" && item.completed === true)
  ) {
    return true;
  }
  return turnTerminal && fingerprintDisplayItemTypes.has(item.type);
}

function isSubagentFingerprintItem(item?: any): any {
  return ["collabAgentToolCall", "subAgentActivity", "multiAgentAction"].includes(item?.type);
}

function isInlineMetaEventItem(item?: any): any {
  return item?.type === "modelChanged" || item?.type === "modelRerouted";
}

// 用户要求：对齐线上效果，协议规则以旧模块为准；导出 isVirtualSentTurn 供 threadLiveStore 委托复用。
export function isVirtualSentTurn(turn?: any): any {
  return !turn || typeof turn.id !== "string" || turn.id.startsWith("remote-confirmed-turn:");
}

// 隔离复制单轮与 items 数组：确保每个 turn.items 只有一个所有者，面板状态与 liveStore 之间严禁共享可变数组或条目引用。
export function cloneTurnShallow(turn?: any): any {
  if (!turn || typeof turn !== "object") return turn;
  return {
    ...turn,
    ...(Array.isArray(turn.items) ? { items: turn.items.map((item: any) => (item && typeof item === "object" ? { ...item } : item)) } : {}),
  };
}

export function cloneTurnsMap(source?: any, filterFn: any = null): any {
  const result = new Map<any, any>();
  const values: any = source && typeof source.values === "function" && !Array.isArray(source) ? source.values() : Array.isArray(source) ? source : [];
  for (const turn of values) {
    if (!turn || typeof turn.id !== "string") continue;
    if (filterFn && !filterFn(turn)) continue;
    result.set(turn.id, cloneTurnShallow(turn));
  }
  return result;
}

function isEphemeralProjectionItem(item?: any): any {
  if (!item || typeof item.id !== "string") return true;
  return item.remotePendingInput === true || item.id.startsWith("native-retry-") || item.id.startsWith("agy-question-reply-");
}

function reasoningPartsLen(parts?: any): any {
  if (typeof parts === "string") return parts.length;
  if (!Array.isArray(parts)) return 0;
  let sum: any = 0;
  for (const part of parts) {
    if (typeof part === "string") sum += part.length;
    else if (part && typeof part.text === "string") sum += part.text.length;
  }
  return sum;
}

// 与后端 service_history::item_visible_content_len 保持精确 UTF-16 长度一致，
// 用于检测同一 inProgress 条目流式文本继续增长但前端漏帧的场景。
function itemVisibleContentLen(item?: any): any {
  if (!item || typeof item !== "object") return 0;
  let total: any = (typeof item.text === "string" ? item.text.length : 0) + (typeof item.aggregatedOutput === "string" ? item.aggregatedOutput.length : 0);
  if (item.type === "reasoning") {
    total += reasoningPartsLen(item.summary);
    total += reasoningPartsLen(item.content);
  }
  return total;
}

function normalizeTranscriptEventsMap(input?: any): any {
  const result = new Map<any, any>();
  const entries: any = input instanceof Map ? [...input.values()] : Array.isArray(input) ? input : [];
  for (const entry of entries) {
    const item: any = entry?.item;
    if (
      typeof entry?.turnId !== "string" ||
      typeof item?.id !== "string" ||
      !(typeof storedTranscriptEventTypes !== "undefined"
        ? storedTranscriptEventTypes.has(item.type)
        : ["modelChanged", "modelRerouted", "contextCompaction", "goalCompleted", "claudeLocalCommand", "claudeNotice"].includes(item.type))
    )
      continue;
    result.set(`${entry.turnId}:${item.id}`, {
      turnId: entry.turnId,
      item,
      beforeItemId: typeof entry.beforeItemId === "string" ? entry.beforeItemId : null,
    });
  }
  return result;
}

function keyBelongsToKeptTurns(key?: any, keptIds?: any): any {
  for (const turnId of keptIds) {
    if (key.startsWith(`${turnId}:`)) return true;
  }
  return false;
}

export function isLiveStoreActive(store?: any): any {
  if (!store) return false;
  if (store.active === true) return true;
  if (isActiveStatusType(statusTypeOf(store.thread?.status))) return true;
  for (const turn of store.turns?.values() || []) {
    if (turn?.status === "inProgress") return true;
  }
  return false;
}

function disposeStoreView(store?: any): any {
  if (!store?.view) return;
  for (const entry of store.view.items?.values?.() || []) {
    try {
      entry?.node?.messageActionBinding?.dispose?.();
    } catch {}
  }
  store.view = null;
}

export function touchLiveThreadStore(store?: any): any {
  if (!store) return;
  const key: any = storeKey(store.scope, store.threadId);
  if (!key || stores.get(key) !== store) return;
  stores.delete(key);
  store.touchedAt = Date.now();
  stores.set(key, store);
}

// 用户要求：对齐线上效果，协议规则以旧模块为准；从 pruneLiveThreadStores 抽取纯淘汰筛选函数，供 threadLiveStore 与 live-store 共享唯一真源。
// 正在执行的会话始终保留不淘汰，仅对空闲会话按上限做精确 LRU 回收：统计空闲总数时计入受保护会话（避免上限为 N 却保留 N+1 个），仅在淘汰遍历时跳过受保护会话。
export function selectPrunableLiveThreadKeys(entries?: any, limit?: any, isProtected?: any): any {
  let totalIdle: any = 0;
  const evictableIdleKeys: any = [];
  for (const [key, store] of entries || []) {
    if (isLiveStoreActive(store)) continue;
    totalIdle++;
    if (typeof isProtected === "function" && isProtected(store, key)) continue;
    evictableIdleKeys.push(key);
  }
  const excess: any = totalIdle - limit;
  if (excess <= 0 || !evictableIdleKeys.length) return [];
  return evictableIdleKeys.slice(0, excess);
}

// 正在执行的会话始终保留不淘汰，仅对空闲会话按常规设置上限做精确 LRU 回收并释放 DOM 绑定。
// 统计空闲总数时计入池中的受保护会话（主会话、已挂载侧边/子智能体面板及持有 session-model 活跃租约的会话，避免上限为 N 却保留 N+1 个），仅在淘汰遍历时跳过受保护会话。
export function pruneLiveThreadStores(scope: any = null, protectedThreadId: any = null): any {
  const limit: any = currentLiveThreadLimit();
  const protectedIds = new Set<any>();
  if (typeof protectedThreadId === "string" && protectedThreadId) protectedIds.add(protectedThreadId);
  else if (protectedThreadId && typeof protectedThreadId[Symbol.iterator] === "function") {
    for (const id of protectedThreadId) if (typeof id === "string" && id) protectedIds.add(id);
  }
  const isProtected = (store: any) =>
    protectedIds.has(store.threadId) || isProtectedLiveThread(store.threadId) || getSessionLeaseCount(store.scope, store.threadId) > 0;
  const scopedEntries: any = [];
  for (const [key, store] of stores) {
    if (scope && store.scope !== scope) continue;
    scopedEntries.push([key, store]);
  }
  const evictedKeys: any = selectPrunableLiveThreadKeys(scopedEntries, limit, isProtected);
  for (const key of evictedKeys) {
    const evicted: any = stores.get(key);
    disposeStoreView(evicted);
    stores.delete(key);
  }
}

export function getLiveThreadStore(scope?: any, threadId?: any, { touch = false }: any = {}): any {
  const key: any = storeKey(scope, threadId);
  if (!key) return null;
  const store: any = stores.get(key) || null;
  if (store && touch) {
    stores.delete(key);
    store.touchedAt = Date.now();
    stores.set(key, store);
  }
  return store;
}

let nextTouchEpoch: any = 1;

function createTouchTracker(store?: any, previous: any = null): any {
  const turnSeq: any =
    previous?.touchedTurnSeq && typeof previous.touchedTurnSeq.entries === "function" ? new Map<any, any>(previous.touchedTurnSeq) : new Map<any, any>();
  const itemSeq: any =
    previous?.touchedItemSeq && typeof previous.touchedItemSeq.entries === "function" ? new Map<any, any>(previous.touchedItemSeq) : new Map<any, any>();
  const fieldSeq: any =
    previous?.touchedFieldSeq && typeof previous.touchedFieldSeq.entries === "function" ? new Map<any, any>(previous.touchedFieldSeq) : new Map<any, any>();
  const wrap = (seqMap?: any, initial?: any) => {
    const set = new Set<any>(initial || []);
    const origAdd: any = set.add.bind(set);
    const origDelete: any = set.delete.bind(set);
    const origClear: any = set.clear.bind(set);
    set.add = (value: any) => {
      store.touchRevision = (store.touchRevision || 0) + 1;
      seqMap.set(value, store.touchRevision);
      return origAdd(value);
    };
    set.delete = (value: any) => {
      seqMap.delete(value);
      return origDelete(value);
    };
    set.clear = () => {
      seqMap.clear();
      origClear();
    };
    return set;
  };
  // 单调谱系标识：常规 putLiveThreadStore 继承既有 touchRevision/touched*Seq 时沿用同一 touchEpoch，
  // 仅在新建条目或 resetTouches: true 重置触达追踪时分配新谱系，供面板按谱系而非对象引用精确比对增量水位。
  store.touchEpoch = Number.isInteger(previous?.touchEpoch) && previous.touchEpoch > 0 ? previous.touchEpoch : nextTouchEpoch++;
  store.touchRevision = Number.isFinite(previous?.touchRevision) ? previous.touchRevision : 0;
  store.touchedTurnSeq = turnSeq;
  store.touchedItemSeq = itemSeq;
  store.touchedFieldSeq = fieldSeq;
  store.touchedTurns = wrap(turnSeq, previous?.touchedTurns);
  store.touchedItems = wrap(itemSeq, previous?.touchedItems);
  store.touchedFields = wrap(fieldSeq, previous?.touchedFields);
}

// 滞后或未读到队列版本的快照/空壳面板回写 liveStore 或从 liveStore 同步至面板状态时，不得擦除已有队列版本与待发队列内容。
export function preserveExistingThreadQueueState(nextThread?: any, existingThread?: any, existingQueueVersion?: any): any {
  if (!nextThread || existingThread?.id !== nextThread.id) return;
  if (Array.isArray(existingThread.queuedMessages)) nextThread.queuedMessages = existingThread.queuedMessages;
  if (Array.isArray(existingThread.queuedEdits)) nextThread.queuedEdits = existingThread.queuedEdits;
  if (existingQueueVersion) {
    nextThread.queueEpoch = existingQueueVersion.queueEpoch;
    nextThread.queueRevision = existingQueueVersion.queueRevision;
  }
}

export function putLiveThreadStore(
  scope?: any,
  threadId?: any,
  snapshot?: any,
  { protectedThreadId = null, resetTouches = false, touchTurns = null, touchItems = null, touchFields = null }: any = {},
): any {
  const key: any = storeKey(scope, threadId);
  if (!key || !snapshot) return null;
  const existing: any = stores.get(key) || null;
  const rawTurns: any =
    snapshot.turns && typeof snapshot.turns.values === "function" && !Array.isArray(snapshot.turns)
      ? [...snapshot.turns.values()]
      : Array.isArray(snapshot.turns)
        ? snapshot.turns
        : [];
  // 过滤前端 sentMessageDisplays 生成的虚拟轮次，并隔离浅拷贝每轮与 items 数组，
  // 保证 liveStore 与任意会话面板（主/侧/子智能体）之间绝不共享可变 turn.items 引用。
  let turnsMap: any = cloneTurnsMap(rawTurns, (t: any) => !isVirtualSentTurn(t));
  let olderCursor: any = snapshot.olderCursor ?? null;
  let view: any = snapshot.view !== undefined ? snapshot.view : existing?.view || null;
  let transcriptEventsMap: any = normalizeTranscriptEventsMap(snapshot.transcriptEvents);
  let followMessages: any = typeof snapshot.followMessages === "boolean" ? snapshot.followMessages : (existing?.followMessages ?? true);
  let scrollTop: any = Number.isFinite(snapshot.scrollTop) ? snapshot.scrollTop : (existing?.scrollTop ?? 0);
  let anchor: any = snapshot.anchor !== undefined ? snapshot.anchor : (existing?.anchor ?? null);

  const recentWindowTurns: any =
    Array.isArray(snapshot.recentWindowTurns) && snapshot.recentWindowTurns.length
      ? snapshot.recentWindowTurns.filter((t: any) => !isVirtualSentTurn(t))
      : existing?.recentWindowTurns || null;
  const recentWindowCursor: any = snapshot.recentWindowCursor !== undefined ? snapshot.recentWindowCursor : (existing?.recentWindowCursor ?? undefined);

  const partialItemsSet = new Set<any>(snapshot.partialItems !== undefined ? snapshot.partialItems : existing?.partialItems || []);

  // 离开上翻了很多旧页的超长会话时，按最近页首轮 ID 在当前轮次表中的位置裁剪更早旧页，
  // 同时完整保留 recentWindowTurns 之后新到达的实时轮次（不因静态 recentWindowTurns 丢弃新轮），并重置滚动锚点。
  if (turnsMap.size > MAX_PARKED_TURNS && Array.isArray(recentWindowTurns) && recentWindowTurns.length) {
    const allTurns: any = [...turnsMap.values()];
    const firstWindowId: any = recentWindowTurns[0]?.id;
    const windowStart: any = firstWindowId ? allTurns.findIndex((t: any) => t?.id === firstWindowId) : -1;
    const trimmed = new Map<any, any>();
    if (windowStart >= 0) {
      for (const turn of allTurns.slice(windowStart)) {
        if (turn?.id) trimmed.set(turn.id, turn);
      }
    } else {
      for (const turn of recentWindowTurns) {
        if (turn?.id) trimmed.set(turn.id, turnsMap.get(turn.id) || cloneTurnShallow(turn));
      }
    }
    turnsMap = trimmed;
    if (recentWindowCursor !== undefined) olderCursor = recentWindowCursor;
    followMessages = true;
    scrollTop = 0;
    anchor = null;
    const keptIds = new Set<any>(turnsMap.keys());
    for (const [evKey, ev] of transcriptEventsMap) if (!keptIds.has(ev?.turnId)) transcriptEventsMap.delete(evKey);
    for (const partialKey of [...partialItemsSet]) if (!keyBelongsToKeptTurns(partialKey, keptIds)) partialItemsSet.delete(partialKey);
    if (existing?.view && existing.view !== view) disposeStoreView(existing);
    if (view) {
      if (view.turns instanceof Map) {
        for (const turnKey of [...view.turns.keys()]) if (!keptIds.has(turnKey)) view.turns.delete(turnKey);
      }
      for (const [itemKey, entry] of [...(view.items || [])]) {
        if (!keyBelongsToKeptTurns(itemKey, keptIds)) {
          try {
            entry?.node?.messageActionBinding?.dispose?.();
          } catch {}
          view.items.delete(itemKey);
        }
      }
      for (const groupKey of [...(view.groups?.keys?.() || [])]) if (!keptIds.has(groupKey)) view.groups.delete(groupKey);
      for (const actKey of [...(view.activities?.keys?.() || [])]) {
        if (!keyBelongsToKeptTurns(actKey, keptIds)) view.activities.delete(actKey);
      }
    }
  } else if (existing?.view && existing.view !== view) {
    disposeStoreView(existing);
  }

  const rawNextThread: any = snapshot.thread !== undefined ? snapshot.thread : existing?.thread || null;
  const nextThread: any = rawNextThread && typeof rawNextThread === "object" ? { ...rawNextThread } : null;
  // 共享 liveStore 的作废 epoch 集只增不减（按线程取并集），避免空壳或滞后面板回写时清空已作废 epoch。
  const resolvedRetiredQueueEpochs = new Set<any>(existing?.retiredQueueEpochs || []);
  if (snapshot.retiredQueueEpochs) {
    for (const epoch of snapshot.retiredQueueEpochs) resolvedRetiredQueueEpochs.add(epoch);
  }
  const existingQueueVersion: any = isVersionedQueueSnapshot(existing?.queueSnapshotVersion)
    ? { queueEpoch: existing.queueSnapshotVersion.queueEpoch, queueRevision: existing.queueSnapshotVersion.queueRevision }
    : isVersionedQueueSnapshot(existing?.thread)
      ? { queueEpoch: existing.thread.queueEpoch, queueRevision: existing.thread.queueRevision }
      : null;
  const incomingQueueCandidate: any =
    snapshot.queueSnapshotVersion !== undefined
      ? isVersionedQueueSnapshot(snapshot.queueSnapshotVersion)
        ? snapshot.queueSnapshotVersion
        : null
      : isVersionedQueueSnapshot(nextThread)
        ? nextThread
        : null;
  let resolvedQueueSnapshotVersion: any = existingQueueVersion;
  if (existingQueueVersion) {
    if (incomingQueueCandidate) {
      const queueEval: any = evaluateQueueSnapshot({
        currentVersion: existingQueueVersion,
        retiredEpochs: resolvedRetiredQueueEpochs,
        snapshot: incomingQueueCandidate,
        authoritative: true,
      });
      if (queueEval.decision === "apply") {
        if (queueEval.retireEpoch) resolvedRetiredQueueEpochs.add(queueEval.retireEpoch);
        resolvedQueueSnapshotVersion = queueEval.nextVersion;
      } else {
        preserveExistingThreadQueueState(nextThread, existing?.thread, existingQueueVersion);
      }
    } else {
      preserveExistingThreadQueueState(nextThread, existing?.thread, existingQueueVersion);
    }
  } else if (incomingQueueCandidate && !resolvedRetiredQueueEpochs.has(incomingQueueCandidate.queueEpoch)) {
    resolvedQueueSnapshotVersion = {
      queueEpoch: incomingQueueCandidate.queueEpoch,
      queueRevision: incomingQueueCandidate.queueRevision,
    };
  }
  if (nextThread && existing?.thread?.id === nextThread.id) {
    if (
      Number.isSafeInteger(existing.thread.permissionRevision) &&
      existing.thread.permissionRevision > (Number.isSafeInteger(nextThread.permissionRevision) ? nextThread.permissionRevision : -1) &&
      typeof existing.thread.permissionMode === "string"
    ) {
      nextThread.permissionMode = existing.thread.permissionMode;
      nextThread.permissionRevision = existing.thread.permissionRevision;
      if (Object.hasOwn(existing.thread, "nativeSettings")) {
        nextThread.nativeSettings = existing.thread.nativeSettings;
      }
    }
    if (
      Number.isSafeInteger(existing.thread.scheduledMessageRevision) &&
      existing.thread.scheduledMessageRevision > (Number.isSafeInteger(nextThread.scheduledMessageRevision) ? nextThread.scheduledMessageRevision : -1)
    ) {
      nextThread.scheduledMessageSummary = existing.thread.scheduledMessageSummary;
      nextThread.scheduledMessageRevision = existing.thread.scheduledMessageRevision;
    }
    if (!Object.hasOwn(nextThread, "sessionMetrics") && existing.thread.sessionMetrics) {
      nextThread.sessionMetrics = existing.thread.sessionMetrics;
    }
  }
  const active: any =
    typeof snapshot.active === "boolean"
      ? snapshot.active
      : isActiveStatusType(statusTypeOf(nextThread?.status)) || [...turnsMap.values()].some((t: any) => t?.status === "inProgress");

  const knownTurnCount: any = Number.isInteger(snapshot.knownTurnCount)
    ? snapshot.knownTurnCount
    : olderCursor == null
      ? turnsMap.size
      : Number.isInteger(nextThread?.historyFingerprint?.turnCount)
        ? nextThread.historyFingerprint.turnCount
        : (existing?.knownTurnCount ?? null);

  const entry: any = {
    scope,
    threadId,
    hydrated: snapshot.hydrated !== false,
    syncState: snapshot.syncState || existing?.syncState || "live",
    active,
    thread: nextThread,
    turns: turnsMap,
    transcriptEvents: transcriptEventsMap,
    olderCursor,
    recentWindowTurns,
    recentWindowCursor,
    sessionPlan: snapshot.sessionPlan !== undefined ? snapshot.sessionPlan : (existing?.sessionPlan ?? null),
    claudeOrder: Array.isArray(snapshot.claudeOrder) ? [...snapshot.claudeOrder] : existing?.claudeOrder || null,
    queueSnapshotVersion: resolvedQueueSnapshotVersion,
    retiredQueueEpochs: resolvedRetiredQueueEpochs,
    knownTurnCount,
    followMessages,
    scrollTop,
    anchor,
    relatedView: snapshot.relatedView !== undefined ? snapshot.relatedView : (existing?.relatedView ?? null),
    sideHistoryVersion: snapshot.sideHistoryVersion !== undefined ? snapshot.sideHistoryVersion : (existing?.sideHistoryVersion ?? null),
    ephemeral: typeof snapshot.ephemeral === "boolean" ? snapshot.ephemeral : existing?.ephemeral,
    partialItems: partialItemsSet,
    view,
    touchedAt: Date.now(),
  };
  // 保留既有 entry 的单调 touchRevision 与未消费 touched* 追踪，避免同会话主面板在事件分发内
  // 触发 rememberTranscript/syncLiveStore 时清零触达标记导致兄弟面板并发历史读复活已删轮次。
  createTouchTracker(entry, !resetTouches ? existing : null);
  for (const tid of touchTurns || []) if (typeof tid === "string" && tid) entry.touchedTurns.add(tid);
  for (const ikey of touchItems || []) if (typeof ikey === "string" && ikey) entry.touchedItems.add(ikey);
  for (const fkey of touchFields || []) if (typeof fkey === "string" && fkey) entry.touchedFields.add(fkey);

  stores.delete(key);
  stores.set(key, entry);
  pruneLiveThreadStores(scope, protectedThreadId || threadId);
  return entry;
}

export function takeLiveThreadView(scope?: any, threadId?: any): any {
  const store: any = getLiveThreadStore(scope, threadId, { touch: true });
  if (!store?.view) return null;
  const view: any = store.view;
  store.view = null;
  return view;
}

export function markLiveThreadStale(scope?: any, threadId: any = null): any {
  if (threadId) {
    const store: any = getLiveThreadStore(scope, threadId);
    if (store) store.syncState = "stale";
    return;
  }
  for (const store of stores.values()) {
    if (!scope || store.scope === scope) store.syncState = "stale";
  }
}

export function removeLiveThreadStore(scope?: any, threadId?: any): any {
  const key: any = storeKey(scope, threadId);
  if (!key) return;
  const existing: any = stores.get(key);
  if (existing) {
    disposeStoreView(existing);
    stores.delete(key);
  }
}

export function clearLiveThreadStores(scope: any = null): any {
  for (const [key, store] of [...stores.entries()]) {
    if (!scope || store.scope === scope) {
      disposeStoreView(store);
      stores.delete(key);
    }
  }
}

export function liveThreadStoreCount(scope: any = null): any {
  let count: any = 0;
  for (const store of stores.values()) if (!scope || store.scope === scope) count++;
  return count;
}

function subagentCardStatesEqual(localItem?: any, expected?: any): any {
  if (!isSubagentFingerprintItem(localItem)) return false;
  const localStatus: any = statusTypeOf(localItem.status) || null;
  if ((expected.status || null) !== localStatus) return false;
  if (expected.displayStatus !== undefined) {
    const localDisplayStatus: any = statusTypeOf(localItem.displayStatus) || null;
    if ((expected.displayStatus || null) !== localDisplayStatus) return false;
  }
  if (expected.agentThreadId !== undefined) {
    const localAgentThreadId: any = typeof localItem.agentThreadId === "string" && localItem.agentThreadId ? localItem.agentThreadId : null;
    if ((expected.agentThreadId || null) !== localAgentThreadId) return false;
  }
  const expectedAgents: any = Array.isArray(expected.agents) ? expected.agents : [];
  const rawStates: any = localItem.agentsStates || localItem.agents_states || {};
  const localAgents: any = Object.entries(rawStates)
    .map(([id, state]: any) => [id, typeof state === "string" ? state : statusTypeOf(state?.status) || ""])
    // 使用确定性码点序，与 Rust `agents.sort_unstable()` 的字节序完全一致（避免 localeCompare 大小写乱序）。
    .sort((a?: any, b?: any) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (expectedAgents.length !== localAgents.length) return false;
  for (let i: any = 0; i < expectedAgents.length; i++) {
    if (expectedAgents[i]?.[0] !== localAgents[i][0] || (expectedAgents[i]?.[1] || "") !== localAgents[i][1]) return false;
  }
  return true;
}

// 用服务端 /api/read/thread 返回的轻量 historyFingerprint 核对本地实时池是否已是最新：
// - 返回 true：本地完全最新，可彻底免发 /api/read/history；
// - 返回 false：存在缺帧、流式滞后、非末条完成、自动压缩、子代理终态变更或轮次变化，需要后台静默补拉历史；
// - 返回 null：旧版服务端未提供指纹或服务端存在未落盘投影轮次（保守触发静默补拉）。
export function liveThreadMatchesFingerprint(store?: any, serverThread?: any): any {
  const fp: any = serverThread?.historyFingerprint;
  if (!fp || typeof fp !== "object") return null;
  if (!store || !store.hydrated || store.syncState !== "live") return false;
  const realTurns: any = [...(store.turns?.values() || [])].filter((turn: any) => !isVirtualSentTurn(turn));
  const latestLocal: any = realTurns.at(-1) || null;
  if (fp.latestTurnId == null) return realTurns.length === 0;
  if (!latestLocal || latestLocal.id !== fp.latestTurnId) return false;
  if (Number.isInteger(fp.turnCount) && Number.isInteger(store.knownTurnCount) && fp.turnCount !== store.knownTurnCount) return false;
  const localTurnStatus: any = statusTypeOf(latestLocal.status);
  if (typeof fp.latestTurnStatus === "string" && fp.latestTurnStatus && fp.latestTurnStatus !== localTurnStatus) {
    // 若本地已收到终态事件而服务端快照仍停在 inProgress，视为本地更新，无需降级重拉。
    if (!(isTerminalStatusType(localTurnStatus) && fp.latestTurnStatus === "inProgress")) return false;
  }
  // 阶段 0.6-7（AGY P11）：前端补读不能只比对最后一轮，必须比对所有未结束轮次；
  // 若本地仍有任一非末轮（或服务端已空闲/终态后的任一轮次）停留在未结束状态，必须触发历史补拉收敛，防止拆轮漏通知后停止按钮常亮。
  const unfinishedLocalTurns: any = realTurns.filter((turn: any) => isActiveStatusType(statusTypeOf(turn?.status)));
  const turnTerminal: any = isTerminalStatusType(fp.latestTurnStatus);
  const serverStatusType: any = statusTypeOf(serverThread?.status);
  const serverThreadIdle: any = Boolean(serverStatusType) && !isActiveStatusType(serverStatusType) && !serverThread?.passiveActiveTurnId;
  if (unfinishedLocalTurns.length > 0) {
    if (turnTerminal || serverThreadIdle) return false;
    if (unfinishedLocalTurns.some((turn: any) => turn.id !== fp.latestTurnId)) return false;
    if (Array.isArray(serverThread?.turns)) {
      const serverTurnStatusById = new Map<any, any>(
        serverThread.turns.filter((t: any) => t && typeof t.id === "string").map((t: any) => [t.id, statusTypeOf(t.status)]),
      );
      for (const unfinished of unfinishedLocalTurns) {
        if (!isActiveStatusType(serverTurnStatusById.get(unfinished.id))) return false;
      }
    }
  }
  const coreLocalItems: any = (Array.isArray(latestLocal.items) ? latestLocal.items : []).filter(
    (item: any) => !isEphemeralProjectionItem(item) && !isInlineMetaEventItem(item),
  );
  const localTruncated: any = fp.truncatable === true || latestLocal.itemsComplete === false;
  if (!localTruncated && Number.isInteger(fp.latestItemCount)) {
    if (fp.latestItemCount > coreLocalItems.length) return false;
    // 终态轮次条目数不一致（例如压缩/编辑/重投影增删项）须触发静默校准；进行中允许本地 SSE 领先。
    if (fp.latestItemCount !== coreLocalItems.length && turnTerminal) return false;
  }
  if (!localTruncated && Number.isInteger(fp.incompleteItemCount)) {
    const localIncomplete: any = coreLocalItems.filter((item: any) => !isFingerprintItemCompleted(item, turnTerminal)).length;
    // 服务端未完成条数少于本地（说明有并发非末条已完成）或更多且同为终态时，必须静默校准。
    if (fp.incompleteItemCount < localIncomplete) return false;
    if (fp.incompleteItemCount !== localIncomplete && turnTerminal) return false;
  }
  if (!localTruncated && Number.isInteger(fp.checkpointCount)) {
    const localCheckpoints: any = coreLocalItems.filter((item: any) => item.type === "contextCompaction").length;
    if (fp.checkpointCount > localCheckpoints) return false;
  }
  if (Array.isArray(fp.subagentStates) && fp.subagentStates.length) {
    for (const expected of fp.subagentStates) {
      const localCard: any = coreLocalItems.find((item: any) => item.id === expected?.id);
      if (!localCard) {
        if (localTruncated) continue;
        return false;
      }
      if (!subagentCardStatesEqual(localCard, expected)) return false;
    }
  }
  if (typeof fp.latestItemId === "string" && fp.latestItemId) {
    const matched: any = coreLocalItems.find((item: any) => item.id === fp.latestItemId);
    if (!matched) return false;
    if (typeof fp.latestItemStatus === "string" && isTerminalStatusType(fp.latestItemStatus) && !isFingerprintItemCompleted(matched, turnTerminal))
      return false;
    if (Number.isInteger(fp.latestItemContentLen) && fp.latestItemContentLen > itemVisibleContentLen(matched)) {
      return false;
    }
  }
  return true;
}

// 合并服务端历史轮次时，对已定稿且内容完全未变的条目复用原 JS 对象引用，
// 让 renderMessages 的 cached.item === item 短路直接命中，避免校准刷新时全量重建旧消息 DOM 与 Markdown。
export function preserveUnchangedHistoryItems(previousMap?: any, items?: any): any {
  if (!previousMap || !previousMap.size || !Array.isArray(items) || !items.length) return items;
  return items.map((item: any) => {
    const previous: any = item?.id ? previousMap.get(item.id) : null;
    if (!previous || previous === item || !completedItem(previous) || !completedItem(item)) return item;
    if (previous.type !== item.type || previous.status !== item.status) return item;
    try {
      if (JSON.stringify(previous) === JSON.stringify(item)) return previous;
    } catch {}
    return item;
  });
}
