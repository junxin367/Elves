// 按会话 ID 维护的多会话实时状态池（Per-Thread Live Store）：
// 1. 已读过或正在执行的会话在后台持续接收实时事件更新纯数据（零后台 DOM 操作），切换时直接零加载显示最新内容；
// 2. 正在执行的会话永不淘汰，空闲会话按常规设置“会话缓存数”（默认 4 个，范围 1～20 个）执行 LRU 保留并附带 DOM 视图池；
// 3. 断线重连或全量重同步时标记为 stale，切回后保持现有画面并在后台静默校准，不清空回“加载中”。

import { appearance, liveThreadCacheDefault, liveThreadCacheMax, liveThreadCacheMin } from "../appearance/theme.js";
import { isProtectedLiveThread } from "../../core/pane-registry.js";
import { completedItem, storedTranscriptEventTypes } from "./history-state.js";
import { evaluateQueueSnapshot, getSessionLeaseCount, isVersionedQueueSnapshot } from "./session-model.js";

const stores = new Map();
const MAX_PARKED_TURNS = 24;

export function currentLiveThreadLimit() {
  const raw = appearance?.liveThreadCacheLimit;
  return Number.isInteger(raw) ? Math.min(liveThreadCacheMax, Math.max(liveThreadCacheMin, raw)) : liveThreadCacheDefault;
}

function storeKey(scope, threadId) {
  return scope && threadId ? JSON.stringify([scope, threadId]) : "";
}

function statusTypeOf(status) {
  const value = status?.status || status;
  return typeof value === "string" ? value : value?.type || "";
}

function isActiveStatusType(type) {
  return ["active", "inProgress", "running"].includes(type);
}

function isFingerprintActiveStatus(type) {
  return ["active", "inProgress", "running", "pending"].includes(type);
}

function isTerminalStatusType(type) {
  return ["completed", "failed", "interrupted", "declined", "cancelled", "canceled"].includes(type);
}

const fingerprintDisplayItemTypes = new Set([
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
export function isFingerprintItemCompleted(item, turnTerminal = false) {
  if (!item || typeof item !== "object") return false;
  const status = statusTypeOf(item.status);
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

function isSubagentFingerprintItem(item) {
  return ["collabAgentToolCall", "subAgentActivity", "multiAgentAction"].includes(item?.type);
}

function isInlineMetaEventItem(item) {
  return item?.type === "modelChanged" || item?.type === "modelRerouted";
}

function isVirtualSentTurn(turn) {
  return !turn || typeof turn.id !== "string" || turn.id.startsWith("remote-confirmed-turn:");
}

// 隔离复制单轮与 items 数组：确保每个 turn.items 只有一个所有者，面板状态与 liveStore 之间严禁共享可变数组或条目引用。
export function cloneTurnShallow(turn) {
  if (!turn || typeof turn !== "object") return turn;
  return {
    ...turn,
    ...(Array.isArray(turn.items) ? { items: turn.items.map(item => (item && typeof item === "object" ? { ...item } : item)) } : {}),
  };
}

export function cloneTurnsMap(source, filterFn = null) {
  const result = new Map();
  const values =
    source && typeof source.values === "function" && !Array.isArray(source) ? source.values() : Array.isArray(source) ? source : [];
  for (const turn of values) {
    if (!turn || typeof turn.id !== "string") continue;
    if (filterFn && !filterFn(turn)) continue;
    result.set(turn.id, cloneTurnShallow(turn));
  }
  return result;
}

function isEphemeralProjectionItem(item) {
  if (!item || typeof item.id !== "string") return true;
  return (
    item.remotePendingInput === true ||
    item._nativePreview === true ||
    item.id.startsWith("native-live-") ||
    item.id.startsWith("native-retry-") ||
    item.id.startsWith("agy-question-reply-")
  );
}

function reasoningPartsLen(parts) {
  if (typeof parts === "string") return parts.length;
  if (!Array.isArray(parts)) return 0;
  let sum = 0;
  for (const part of parts) {
    if (typeof part === "string") sum += part.length;
    else if (part && typeof part.text === "string") sum += part.text.length;
  }
  return sum;
}

// 与后端 service_history::item_visible_content_len 保持精确 UTF-16 长度一致，
// 用于检测同一 inProgress 条目流式文本继续增长但前端漏帧的场景。
function itemVisibleContentLen(item) {
  if (!item || typeof item !== "object") return 0;
  let total =
    (typeof item.text === "string" ? item.text.length : 0) + (typeof item.aggregatedOutput === "string" ? item.aggregatedOutput.length : 0);
  if (item.type === "reasoning") {
    total += reasoningPartsLen(item.summary);
    total += reasoningPartsLen(item.content);
  }
  return total;
}

function normalizeTranscriptEventsMap(input) {
  const result = new Map();
  const entries = input instanceof Map ? [...input.values()] : Array.isArray(input) ? input : [];
  for (const entry of entries) {
    const item = entry?.item;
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

function keyBelongsToKeptTurns(key, keptIds) {
  for (const turnId of keptIds) {
    if (key.startsWith(`${turnId}:`)) return true;
  }
  return false;
}

export function isLiveStoreActive(store) {
  if (!store) return false;
  if (store.active === true) return true;
  if (isActiveStatusType(statusTypeOf(store.thread?.status))) return true;
  for (const turn of store.turns?.values() || []) {
    if (turn?.status === "inProgress") return true;
  }
  return false;
}

function disposeStoreView(store) {
  if (!store?.view) return;
  for (const entry of store.view.items?.values?.() || []) {
    try {
      entry?.node?.messageActionBinding?.dispose?.();
    } catch {}
  }
  store.view = null;
}

export function touchLiveThreadStore(store) {
  if (!store) return;
  const key = storeKey(store.scope, store.threadId);
  if (!key || stores.get(key) !== store) return;
  stores.delete(key);
  store.touchedAt = Date.now();
  stores.set(key, store);
}

// 正在执行的会话始终保留不淘汰，仅对空闲会话按常规设置上限做精确 LRU 回收并释放 DOM 绑定。
// 统计空闲总数时计入池中的受保护会话（主会话、已挂载侧边/子智能体面板及持有 session-model 活跃租约的会话，避免上限为 N 却保留 N+1 个），仅在淘汰遍历时跳过受保护会话。
export function pruneLiveThreadStores(scope = null, protectedThreadId = null) {
  const limit = currentLiveThreadLimit();
  const protectedIds = new Set();
  if (typeof protectedThreadId === "string" && protectedThreadId) protectedIds.add(protectedThreadId);
  else if (protectedThreadId && typeof protectedThreadId[Symbol.iterator] === "function") {
    for (const id of protectedThreadId) if (typeof id === "string" && id) protectedIds.add(id);
  }
  const isProtected = store =>
    protectedIds.has(store.threadId) || isProtectedLiveThread(store.threadId) || getSessionLeaseCount(store.scope, store.threadId) > 0;
  let totalIdle = 0;
  const evictableIdleKeys = [];
  for (const [key, store] of stores) {
    if (scope && store.scope !== scope) continue;
    if (isLiveStoreActive(store)) continue;
    totalIdle++;
    if (isProtected(store)) continue;
    evictableIdleKeys.push(key);
  }
  let excess = totalIdle - limit;
  for (let index = 0; index < evictableIdleKeys.length && excess > 0; index++, excess--) {
    const key = evictableIdleKeys[index];
    const evicted = stores.get(key);
    disposeStoreView(evicted);
    stores.delete(key);
  }
}

export function getLiveThreadStore(scope, threadId, { touch = false } = {}) {
  const key = storeKey(scope, threadId);
  if (!key) return null;
  const store = stores.get(key) || null;
  if (store && touch) {
    stores.delete(key);
    store.touchedAt = Date.now();
    stores.set(key, store);
  }
  return store;
}

let nextTouchEpoch = 1;

function createTouchTracker(store, previous = null) {
  const turnSeq =
    previous?.touchedTurnSeq && typeof previous.touchedTurnSeq.entries === "function" ? new Map(previous.touchedTurnSeq) : new Map();
  const itemSeq =
    previous?.touchedItemSeq && typeof previous.touchedItemSeq.entries === "function" ? new Map(previous.touchedItemSeq) : new Map();
  const fieldSeq =
    previous?.touchedFieldSeq && typeof previous.touchedFieldSeq.entries === "function" ? new Map(previous.touchedFieldSeq) : new Map();
  const wrap = (seqMap, initial) => {
    const set = new Set(initial || []);
    const origAdd = set.add.bind(set);
    const origDelete = set.delete.bind(set);
    const origClear = set.clear.bind(set);
    set.add = value => {
      store.touchRevision = (store.touchRevision || 0) + 1;
      seqMap.set(value, store.touchRevision);
      return origAdd(value);
    };
    set.delete = value => {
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

export function putLiveThreadStore(
  scope,
  threadId,
  snapshot,
  { protectedThreadId = null, resetTouches = false, touchTurns = null, touchItems = null, touchFields = null } = {},
) {
  const key = storeKey(scope, threadId);
  if (!key || !snapshot) return null;
  const existing = stores.get(key) || null;
  const rawTurns =
    snapshot.turns && typeof snapshot.turns.values === "function" && !Array.isArray(snapshot.turns)
      ? [...snapshot.turns.values()]
      : Array.isArray(snapshot.turns)
        ? snapshot.turns
        : [];
  // 过滤前端 sentMessageDisplays 生成的虚拟轮次，并隔离浅拷贝每轮与 items 数组，
  // 保证 liveStore 与任意会话面板（主/侧/子智能体）之间绝不共享可变 turn.items 引用。
  let turnsMap = cloneTurnsMap(rawTurns, t => !isVirtualSentTurn(t));
  let olderCursor = snapshot.olderCursor ?? null;
  let view = snapshot.view !== undefined ? snapshot.view : existing?.view || null;
  let transcriptEventsMap = normalizeTranscriptEventsMap(snapshot.transcriptEvents);
  let followMessages = typeof snapshot.followMessages === "boolean" ? snapshot.followMessages : (existing?.followMessages ?? true);
  let scrollTop = Number.isFinite(snapshot.scrollTop) ? snapshot.scrollTop : (existing?.scrollTop ?? 0);
  let anchor = snapshot.anchor !== undefined ? snapshot.anchor : (existing?.anchor ?? null);

  const recentWindowTurns =
    Array.isArray(snapshot.recentWindowTurns) && snapshot.recentWindowTurns.length
      ? snapshot.recentWindowTurns.filter(t => !isVirtualSentTurn(t))
      : existing?.recentWindowTurns || null;
  const recentWindowCursor =
    snapshot.recentWindowCursor !== undefined ? snapshot.recentWindowCursor : (existing?.recentWindowCursor ?? undefined);

  const partialItemsSet = new Set(snapshot.partialItems !== undefined ? snapshot.partialItems : existing?.partialItems || []);

  // 离开上翻了很多旧页的超长会话时，按最近页首轮 ID 在当前轮次表中的位置裁剪更早旧页，
  // 同时完整保留 recentWindowTurns 之后新到达的实时轮次（不因静态 recentWindowTurns 丢弃新轮），并重置滚动锚点。
  if (turnsMap.size > MAX_PARKED_TURNS && Array.isArray(recentWindowTurns) && recentWindowTurns.length) {
    const allTurns = [...turnsMap.values()];
    const firstWindowId = recentWindowTurns[0]?.id;
    const windowStart = firstWindowId ? allTurns.findIndex(t => t?.id === firstWindowId) : -1;
    const trimmed = new Map();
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
    const keptIds = new Set(turnsMap.keys());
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

  const rawNextThread = snapshot.thread !== undefined ? snapshot.thread : existing?.thread || null;
  const nextThread = rawNextThread && typeof rawNextThread === "object" ? { ...rawNextThread } : null;
  // 共享 liveStore 的作废 epoch 集只增不减（按线程取并集），避免空壳或滞后面板回写时清空已作废 epoch。
  const resolvedRetiredQueueEpochs = new Set(existing?.retiredQueueEpochs || []);
  if (snapshot.retiredQueueEpochs) {
    for (const epoch of snapshot.retiredQueueEpochs) resolvedRetiredQueueEpochs.add(epoch);
  }
  const existingQueueVersion = isVersionedQueueSnapshot(existing?.queueSnapshotVersion)
    ? { queueEpoch: existing.queueSnapshotVersion.queueEpoch, queueRevision: existing.queueSnapshotVersion.queueRevision }
    : isVersionedQueueSnapshot(existing?.thread)
      ? { queueEpoch: existing.thread.queueEpoch, queueRevision: existing.thread.queueRevision }
      : null;
  const incomingQueueCandidate =
    snapshot.queueSnapshotVersion !== undefined
      ? isVersionedQueueSnapshot(snapshot.queueSnapshotVersion)
        ? snapshot.queueSnapshotVersion
        : null
      : isVersionedQueueSnapshot(nextThread)
        ? nextThread
        : null;
  let resolvedQueueSnapshotVersion = existingQueueVersion;
  if (existingQueueVersion) {
    if (incomingQueueCandidate) {
      const queueEval = evaluateQueueSnapshot({
        currentVersion: existingQueueVersion,
        retiredEpochs: resolvedRetiredQueueEpochs,
        snapshot: incomingQueueCandidate,
        authoritative: true,
      });
      if (queueEval.decision === "apply") {
        if (queueEval.retireEpoch) resolvedRetiredQueueEpochs.add(queueEval.retireEpoch);
        resolvedQueueSnapshotVersion = queueEval.nextVersion;
      } else if (nextThread && existing?.thread?.id === nextThread.id) {
        if (Array.isArray(existing.thread.queuedMessages)) nextThread.queuedMessages = existing.thread.queuedMessages;
        if (Array.isArray(existing.thread.queuedEdits)) nextThread.queuedEdits = existing.thread.queuedEdits;
        nextThread.queueEpoch = existingQueueVersion.queueEpoch;
        nextThread.queueRevision = existingQueueVersion.queueRevision;
      }
    } else if (nextThread && existing?.thread?.id === nextThread.id) {
      // 滞后或未读到队列版本的空壳面板回写 liveStore 时，不得擦除已有队列版本与队列内容。
      if (Array.isArray(existing.thread.queuedMessages)) nextThread.queuedMessages = existing.thread.queuedMessages;
      if (Array.isArray(existing.thread.queuedEdits)) nextThread.queuedEdits = existing.thread.queuedEdits;
      nextThread.queueEpoch = existingQueueVersion.queueEpoch;
      nextThread.queueRevision = existingQueueVersion.queueRevision;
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
    }
    if (
      Number.isSafeInteger(existing.thread.scheduledMessageRevision) &&
      existing.thread.scheduledMessageRevision >
        (Number.isSafeInteger(nextThread.scheduledMessageRevision) ? nextThread.scheduledMessageRevision : -1)
    ) {
      nextThread.scheduledMessageSummary = existing.thread.scheduledMessageSummary;
      nextThread.scheduledMessageRevision = existing.thread.scheduledMessageRevision;
    }
    if (!Object.hasOwn(nextThread, "sessionMetrics") && existing.thread.sessionMetrics) {
      nextThread.sessionMetrics = existing.thread.sessionMetrics;
    }
  }
  const active =
    typeof snapshot.active === "boolean"
      ? snapshot.active
      : isActiveStatusType(statusTypeOf(nextThread?.status)) || [...turnsMap.values()].some(t => t?.status === "inProgress");

  const knownTurnCount = Number.isInteger(snapshot.knownTurnCount)
    ? snapshot.knownTurnCount
    : olderCursor == null
      ? turnsMap.size
      : Number.isInteger(nextThread?.historyFingerprint?.turnCount)
        ? nextThread.historyFingerprint.turnCount
        : (existing?.knownTurnCount ?? null);

  const entry = {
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

export function takeLiveThreadView(scope, threadId) {
  const store = getLiveThreadStore(scope, threadId, { touch: true });
  if (!store?.view) return null;
  const view = store.view;
  store.view = null;
  return view;
}

export function markLiveThreadStale(scope, threadId = null) {
  if (threadId) {
    const store = getLiveThreadStore(scope, threadId);
    if (store) store.syncState = "stale";
    return;
  }
  for (const store of stores.values()) {
    if (!scope || store.scope === scope) store.syncState = "stale";
  }
}

export function removeLiveThreadStore(scope, threadId) {
  const key = storeKey(scope, threadId);
  if (!key) return;
  const existing = stores.get(key);
  if (existing) {
    disposeStoreView(existing);
    stores.delete(key);
  }
}

export function clearLiveThreadStores(scope = null) {
  for (const [key, store] of [...stores.entries()]) {
    if (!scope || store.scope === scope) {
      disposeStoreView(store);
      stores.delete(key);
    }
  }
}

export function liveThreadStoreCount(scope = null) {
  let count = 0;
  for (const store of stores.values()) if (!scope || store.scope === scope) count++;
  return count;
}

function subagentCardStatesEqual(localItem, expected) {
  if (!isSubagentFingerprintItem(localItem)) return false;
  const localStatus = statusTypeOf(localItem.status) || null;
  if ((expected.status || null) !== localStatus) return false;
  if (expected.displayStatus !== undefined) {
    const localDisplayStatus = statusTypeOf(localItem.displayStatus) || null;
    if ((expected.displayStatus || null) !== localDisplayStatus) return false;
  }
  if (expected.agentThreadId !== undefined) {
    const localAgentThreadId = typeof localItem.agentThreadId === "string" && localItem.agentThreadId ? localItem.agentThreadId : null;
    if ((expected.agentThreadId || null) !== localAgentThreadId) return false;
  }
  const expectedAgents = Array.isArray(expected.agents) ? expected.agents : [];
  const rawStates = localItem.agentsStates || localItem.agents_states || {};
  const localAgents = Object.entries(rawStates)
    .map(([id, state]) => [id, typeof state === "string" ? state : statusTypeOf(state?.status) || ""])
    // 使用确定性码点序，与 Rust `agents.sort_unstable()` 的字节序完全一致（避免 localeCompare 大小写乱序）。
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (expectedAgents.length !== localAgents.length) return false;
  for (let i = 0; i < expectedAgents.length; i++) {
    if (expectedAgents[i]?.[0] !== localAgents[i][0] || (expectedAgents[i]?.[1] || "") !== localAgents[i][1]) return false;
  }
  return true;
}

// 用服务端 /api/read/thread 返回的轻量 historyFingerprint 核对本地实时池是否已是最新：
// - 返回 true：本地完全最新，可彻底免发 /api/read/history；
// - 返回 false：存在缺帧、流式滞后、非末条完成、自动压缩、子代理终态变更或轮次变化，需要后台静默补拉历史；
// - 返回 null：旧版服务端未提供指纹或服务端存在未落盘投影轮次（保守触发静默补拉）。
export function liveThreadMatchesFingerprint(store, serverThread) {
  const fp = serverThread?.historyFingerprint;
  if (!fp || typeof fp !== "object") return null;
  if (!store || !store.hydrated || store.syncState !== "live") return false;
  const realTurns = [...(store.turns?.values() || [])].filter(turn => !isVirtualSentTurn(turn));
  const latestLocal = realTurns.at(-1) || null;
  if (fp.latestTurnId == null) return realTurns.length === 0;
  if (!latestLocal || latestLocal.id !== fp.latestTurnId) return false;
  if (Number.isInteger(fp.turnCount) && Number.isInteger(store.knownTurnCount) && fp.turnCount !== store.knownTurnCount) return false;
  const localTurnStatus = statusTypeOf(latestLocal.status);
  if (typeof fp.latestTurnStatus === "string" && fp.latestTurnStatus && fp.latestTurnStatus !== localTurnStatus) {
    // 若本地已收到终态事件而服务端快照仍停在 inProgress，视为本地更新，无需降级重拉。
    if (!(isTerminalStatusType(localTurnStatus) && fp.latestTurnStatus === "inProgress")) return false;
  }
  const coreLocalItems = (Array.isArray(latestLocal.items) ? latestLocal.items : []).filter(
    item => !isEphemeralProjectionItem(item) && !isInlineMetaEventItem(item),
  );
  const turnTerminal = isTerminalStatusType(fp.latestTurnStatus);
  const localTruncated = fp.truncatable === true || latestLocal.itemsComplete === false;
  if (!localTruncated && Number.isInteger(fp.latestItemCount)) {
    if (fp.latestItemCount > coreLocalItems.length) return false;
    // 终态轮次条目数不一致（例如压缩/编辑/重投影增删项）须触发静默校准；进行中允许本地 SSE 领先。
    if (fp.latestItemCount !== coreLocalItems.length && turnTerminal) return false;
  }
  if (!localTruncated && Number.isInteger(fp.incompleteItemCount)) {
    const localIncomplete = coreLocalItems.filter(item => !isFingerprintItemCompleted(item, turnTerminal)).length;
    // 服务端未完成条数少于本地（说明有并发非末条已完成）或更多且同为终态时，必须静默校准。
    if (fp.incompleteItemCount < localIncomplete) return false;
    if (fp.incompleteItemCount !== localIncomplete && turnTerminal) return false;
  }
  if (!localTruncated && Number.isInteger(fp.checkpointCount)) {
    const localCheckpoints = coreLocalItems.filter(item => item.type === "contextCompaction").length;
    if (fp.checkpointCount > localCheckpoints) return false;
  }
  if (Array.isArray(fp.subagentStates) && fp.subagentStates.length) {
    for (const expected of fp.subagentStates) {
      const localCard = coreLocalItems.find(item => item.id === expected?.id);
      if (!localCard) {
        if (localTruncated) continue;
        return false;
      }
      if (!subagentCardStatesEqual(localCard, expected)) return false;
    }
  }
  if (typeof fp.latestItemId === "string" && fp.latestItemId) {
    const matched = coreLocalItems.find(item => item.id === fp.latestItemId);
    if (!matched) return false;
    if (
      typeof fp.latestItemStatus === "string" &&
      isTerminalStatusType(fp.latestItemStatus) &&
      !isFingerprintItemCompleted(matched, turnTerminal)
    )
      return false;
    if (Number.isInteger(fp.latestItemContentLen) && fp.latestItemContentLen > itemVisibleContentLen(matched)) {
      return false;
    }
  }
  return true;
}

// 合并服务端历史轮次时，对已定稿且内容完全未变的条目复用原 JS 对象引用，
// 让 renderMessages 的 cached.item === item 短路直接命中，避免校准刷新时全量重建旧消息 DOM 与 Markdown。
export function preserveUnchangedHistoryItems(previousMap, items) {
  if (!previousMap || !previousMap.size || !Array.isArray(items) || !items.length) return items;
  return items.map(item => {
    const previous = item?.id ? previousMap.get(item.id) : null;
    if (!previous || previous === item || !completedItem(previous) || !completedItem(item)) return item;
    if (previous.type !== item.type || previous.status !== item.status) return item;
    try {
      if (JSON.stringify(previous) === JSON.stringify(item)) return previous;
    } catch {}
    return item;
  });
}
