// 后台会话事件纯数据增量更新（Per-Thread Live Ingest）：
// 不触碰 DOM、不跑 Markdown 解析，直接更新多会话实时状态池（live-store.js）中的数据，
// 让切回任何后台执行中的 Codex / Claude / Antigravity 会话时直接看到最新一帧。

import { blockingRequestState } from "../approval-state.js";
import { completedItem, normalizeDisplayedTurnItems, normalizeDisplayedUserMessage } from "./history-state.js";
import { getLiveThreadStore, isLiveStoreActive, pruneLiveThreadStores, putLiveThreadStore, touchLiveThreadStore } from "./live-store.js";
import {
  applySideIdleReleasedToThread,
  evaluateQueueSnapshot,
  isQueueMessageUnconfirmed,
  isVersionedQueueSnapshot,
} from "./session-model.js";
import { enrichTurnTranscriptEvents, mergeItemProjection, mergeTranscriptEventEntry } from "./transcript-events.js";
import { reconcileConfirmedInputOrder } from "../queue/sent-display.js";
import { computeContiguousTailOlderCursor } from "./windowed-transcript.js";

function statusTypeOf(status) {
  const value = status?.status || status;
  return typeof value === "string" ? value : value?.type || "";
}

function isActiveStatusType(type) {
  return ["active", "inProgress", "running"].includes(type);
}

function normalizeBackgroundOutcome(turn) {
  if (!turn) return null;
  const status = turn.error ? "failed" : statusTypeOf(turn.status) || "completed";
  return {
    turnId: turn.id || null,
    status,
    ...(turn.error ? { error: turn.error } : {}),
  };
}

function dedupAgyAskQuestionOnCompleted(turn) {
  const items = turn?.items || [];
  const nativeTitleKeys = new Set(
    items
      .filter(
        entry =>
          entry?.type === "dynamicToolCall" &&
          entry?.source === "antigravity" &&
          entry?.tool === "ask_question" &&
          Array.isArray(entry.questionAnswers) &&
          typeof entry.id === "string" &&
          !entry.id.startsWith("agy-question-reply-"),
      )
      .map(entry => JSON.stringify(entry.questionAnswers.map(a => String(a?.question || "").trim()).filter(Boolean)))
      .filter(key => key !== "[]"),
  );
  if (!nativeTitleKeys.size) return;
  turn.items = items.filter(entry => {
    if (typeof entry?.id !== "string" || !entry.id.startsWith("agy-question-reply-") || !Array.isArray(entry.questionAnswers)) return true;
    const key = JSON.stringify(entry.questionAnswers.map(a => String(a?.question || "").trim()).filter(Boolean));
    return !nativeTitleKeys.has(key);
  });
}

function pendingSteeringInsertIndex(items) {
  let index = items.length;
  while (index > 0 && items[index - 1]?.pendingSteering === true) index -= 1;
  return index;
}

function applyItemToTurn(store, turn, method, params) {
  if (!params?.item) return;
  let index = turn.items.findIndex(item => item.id === params.item.id);
  if (index < 0 && params.item.type === "userMessage" && typeof params.item.clientId === "string")
    index = turn.items.findIndex(item => item.remotePendingInput && item.clientId === params.item.clientId);
  const previous = index >= 0 ? turn.items[index] : null;
  if (method === "item/started" && completedItem(previous)) return;
  const skipRemoteCompleted =
    params.item?.type === "collabAgentToolCall" && params.item.source === "antigravity" && !completedItem(params.item);
  let item = {
    ...mergeItemProjection(previous, params.item),
    ...(!params.item.status
      ? method === "item/completed"
        ? { status: "completed" }
        : method === "item/started"
          ? { status: "inProgress" }
          : {}
      : {}),
    ...(method === "item/completed" && !skipRemoteCompleted ? { remoteItemCompleted: true } : {}),
  };
  // 双层引导状态机单调不可逆：同一条 userMessage 已晋升进正式时间线后，
  // 迟到的旧快照或旧事件不得将其退回 pendingSteering: true。
  if (
    previous?.type === "userMessage" &&
    !previous.remotePendingInput &&
    previous.pendingSteering !== true &&
    item.pendingSteering === true
  ) {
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
  const isAgyAskWithAnswers =
    item.type === "dynamicToolCall" &&
    item.source === "antigravity" &&
    item.tool === "ask_question" &&
    Array.isArray(item.questionAnswers) &&
    typeof item.id === "string";
  const agyQuestionKey = entry =>
    JSON.stringify(
      (Array.isArray(entry?.questionAnswers) ? entry.questionAnswers : [])
        .map(answer => String(answer?.question || "").trim())
        .filter(Boolean),
    );
  let skipInsertFallback = false;
  if (isAgyAskWithAnswers && item.id.startsWith("agy-question-reply-")) {
    const key = agyQuestionKey(item);
    if (
      key !== "[]" &&
      turn.items.some(
        candidate =>
          candidate !== item &&
          candidate?.type === "dynamicToolCall" &&
          candidate?.source === "antigravity" &&
          candidate?.tool === "ask_question" &&
          typeof candidate.id === "string" &&
          !candidate.id.startsWith("agy-question-reply-") &&
          agyQuestionKey(candidate) === key,
      )
    )
      skipInsertFallback = true;
  }
  if (!skipInsertFallback) {
    let replacedFallbackInPlace = false;
    if (isAgyAskWithAnswers && !item.id.startsWith("agy-question-reply-")) {
      const key = agyQuestionKey(item);
      if (key !== "[]") {
        for (let i = turn.items.length - 1; i >= 0; i--) {
          const candidate = turn.items[i];
          if (candidate === item) continue;
          if (typeof candidate?.id === "string" && candidate.id.startsWith("agy-question-reply-") && agyQuestionKey(candidate) === key) {
            if (index < 0) {
              turn.items[i] = item;
              replacedFallbackInPlace = true;
            } else {
              turn.items.splice(i, 1);
              if (i < index) index--;
            }
            break;
          }
        }
      }
    }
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
  if (item.type === "error" && typeof item.id === "string" && item.id.startsWith("native-retry-"))
    turn.items = normalizeDisplayedTurnItems(turn.items);
  if (typeof item.id === "string") {
    store.touchedItems?.add(`${turn.id}:${item.id}`);
    store.partialItems?.delete(`${turn.id}:${item.id}`);
  }
}

function applyDeltaToTurn(store, turn, method, params) {
  if (
    !params?.itemId ||
    (params.delta == null && method !== "item/reasoning/summaryPartAdded" && method !== "item/fileChange/patchUpdated")
  )
    return { updatedItem: null, createdNewItem: false };
  let index = turn.items.findIndex(item => item.id === params.itemId);
  let item = index < 0 ? null : turn.items[index];
  const createdNewItem = !item;
  if (!item) {
    const type = method.includes("commandExecution")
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
    if (!store.partialItems) store.partialItems = new Set();
    store.partialItems.add(`${turn.id}:${item.id}`);
    store.syncState = "stale";
  } else if (completedItem(item)) return { updatedItem: null, createdNewItem: false };
  item = { ...item };
  if (method.includes("commandExecution")) item.aggregatedOutput = (item.aggregatedOutput || "") + (params.delta || "");
  else if (method.includes("reasoning")) {
    const field = method === "item/reasoning/textDelta" ? "content" : "summary";
    const partIndex = params[field === "content" ? "contentIndex" : "summaryIndex"] || 0;
    const parts = Array.isArray(item[field]) ? [...item[field]] : item[field] ? [item[field]] : [];
    while (parts.length <= partIndex) parts.push("");
    const part = parts[partIndex],
      text = (typeof part === "string" ? part : part?.text || "") + (params.delta || "");
    parts[partIndex] = typeof part === "object" && part ? { ...part, text } : text;
    item[field] = parts;
  } else if (method === "item/fileChange/patchUpdated") item.changes = params.changes;
  else item.text = (item.text || "") + (params.delta || "");
  turn.items[index] = item;
  store.touchedItems?.add(`${turn.id}:${item.id}`);
  return { updatedItem: item, createdNewItem };
}

function mergeBackgroundRequests(existingRequests, nextBlocking) {
  const asyncQuestions = (Array.isArray(existingRequests) ? existingRequests : []).filter(
    req => req?.method === "remote/requestUserInputAsync",
  );
  return [...nextBlocking, ...asyncQuestions];
}

function replaceBackgroundAsyncQuestions(existingRequests, nextAsync) {
  const blocking = (Array.isArray(existingRequests) ? existingRequests : []).filter(req => req?.method !== "remote/requestUserInputAsync");
  return [...blocking, ...nextAsync];
}

export function ingestBackgroundThreadEvent(
  scope,
  event,
  rawParams,
  {
    nativeError = null,
    selectedId = null,
    allowSelected = false,
    unread = undefined,
    ensureForActivePane = false,
    initialThread = null,
    initialTurns = null,
    initialTranscriptEvents = null,
    initialPartialItems = null,
    initialSessionPlan = undefined,
    initialClaudeOrder = null,
    initialSideHistoryVersion = null,
    initialQueueSnapshotVersion = null,
    initialRetiredQueueEpochs = null,
    allowUnloadedCreate = false,
    prunedEditTurnIds = null,
  } = {},
) {
  const params = rawParams || {};
  const threadId = params.threadId ?? params.conversationId ?? params.thread?.id ?? nativeError?.threadId;
  if (!scope || typeof threadId !== "string" || !threadId || (!allowSelected && threadId === selectedId)) return false;
  let store = getLiveThreadStore(scope, threadId);
  if (!store && ensureForActivePane) {
    store = putLiveThreadStore(
      scope,
      threadId,
      {
        thread: initialThread?.id === threadId ? initialThread : { id: threadId },
        turns: initialTurns && typeof initialTurns.values === "function" ? initialTurns : new Map(),
        ...(initialTranscriptEvents ? { transcriptEvents: initialTranscriptEvents } : {}),
        ...(initialPartialItems ? { partialItems: initialPartialItems } : {}),
        ...(initialSessionPlan !== undefined ? { sessionPlan: initialSessionPlan } : {}),
        active: false,
        hydrated: false,
        syncState: "stale",
        ...(Array.isArray(initialClaudeOrder) ? { claudeOrder: [...initialClaudeOrder] } : {}),
        ...(typeof initialSideHistoryVersion === "number" ? { sideHistoryVersion: initialSideHistoryVersion } : {}),
        ...(initialQueueSnapshotVersion ? { queueSnapshotVersion: { ...initialQueueSnapshotVersion } } : {}),
        ...(Array.isArray(initialRetiredQueueEpochs) ? { retiredQueueEpochs: initialRetiredQueueEpochs } : {}),
        ...(typeof initialThread?.ephemeral === "boolean" ? { ephemeral: initialThread.ephemeral } : {}),
      },
      { protectedThreadId: threadId },
    );
  }
  if (!store || (!store.hydrated && !ensureForActivePane)) return false;
  if (!Array.isArray(store.claudeOrder) && Array.isArray(initialClaudeOrder)) {
    store.claudeOrder = [...initialClaudeOrder];
  }
  const method = event?.method;
  // 已关闭或已过期/闲置退订的临时侧边线程不再接收普通实时流写入，避免终态线程被晚到事件复活。
  const hardEnded =
    store.thread?.sideThreadClosed === true ||
    (store.thread?.ephemeral !== false && (store.thread?.sideThreadExpired === true || store.thread?.sideIdleReleased === true));
  if (hardEnded && method !== "remote/sideIdleReleased" && method !== "remote/resync") return false;
  const wasActive = isLiveStoreActive(store);

  if (method === "claude/history/updated") {
    if (!params.thread || params.thread.id !== threadId || !Array.isArray(params.turns)) return false;
    if (!params.preview) {
      if (Array.isArray(params.sessionPlan)) {
        store.sessionPlan = params.sessionPlan;
        store.touchedFields?.add("$session:plan");
      }
      const incomingThread = { ...params.thread };
      const hasQueuePayload = Array.isArray(incomingThread.queuedMessages) || isVersionedQueueSnapshot(incomingThread);
      if (hasQueuePayload) {
        if (!(store.retiredQueueEpochs instanceof Set)) store.retiredQueueEpochs = new Set();
        if (!store.queueSnapshotVersion && isVersionedQueueSnapshot(store.thread)) {
          store.queueSnapshotVersion = {
            queueEpoch: store.thread.queueEpoch,
            queueRevision: store.thread.queueRevision,
          };
        }
        const queueEval = evaluateQueueSnapshot({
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
        const valid = new Set(params.turnIds);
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
    }
    let applied = false;
    for (const snapshot of [...params.turns].reverse()) {
      if (!snapshot?.id || !Array.isArray(snapshot.items)) continue;
      let value = { ...snapshot, items: normalizeDisplayedTurnItems(snapshot.items) };
      if (!params.preview && value.items.some(i => i.type === "contextCompaction")) {
        const prior = store.turns.get(value.id)?.items || [];
        value.items = value.items.map(i =>
          i.type === "contextCompaction"
            ? mergeItemProjection(
                prior.find(p => p.id === i.id),
                i,
              )
            : i,
        );
      }
      if (params.preview) {
        // 用户要求 Claude 正文稳定：终端预览只能更新当前临时气泡，不能用其附带的旧快照覆盖正式消息。
        const current = store.turns.get(value.id),
          basis = value._nativePreviewBasis;
        if (
          !current ||
          current.status !== "inProgress" ||
          !/^[0-9a-f]{64}$/i.test(basis || "") ||
          current._nativePreviewBasis !== basis ||
          !current._process ||
          current._process !== value._process ||
          current._nativeUserId !== value._nativeUserId
        )
          continue;
        const previewId = `native-live-${current._nativeUserId}`;
        const preview = value.items.find(
          item =>
            item.id === previewId &&
            item.type === "agentMessage" &&
            item._nativePreview === true &&
            typeof item.text === "string" &&
            item.text.trim(),
        );
        if (!preview) continue;
        // 与前台 events.js 保持一致的单调前缀校验，防止乱序短预览覆盖较长实时预览。
        const previous = current.items?.find(item => item.id === previewId && item._nativePreview === true);
        if (previous) {
          const before = previous.text.replace(/\s/gu, ""),
            after = preview.text.replace(/\s/gu, "");
          if (before === after || !after.startsWith(before)) continue;
        }
        value = { ...current, items: [...(current.items || []).filter(item => item.id !== previewId), preview] };
      }
      store.turns.set(value.id, enrichTurnTranscriptEvents(value, store.transcriptEvents));
      applied = true;
      if (!params.preview) store.touchedTurns?.add(value.id);
      for (const item of value.items) {
        if (params.preview && item._nativePreview !== true) continue;
        if (typeof item?.id === "string") store.touchedItems?.add(`${value.id}:${item.id}`);
      }
    }
    if (
      !params.preview &&
      !Array.isArray(params.turnIds) &&
      Array.isArray(prunedEditTurnIds) &&
      prunedEditTurnIds.length &&
      Array.isArray(store.claudeOrder)
    ) {
      const removedSet = new Set(prunedEditTurnIds);
      store.claudeOrder = store.claudeOrder.filter(turnKey => !removedSet.has(turnKey));
      store.touchedFields?.add("$session:claudeOrder");
    }
    if (!params.preview && Array.isArray(store.claudeOrder)) {
      const known = new Set(store.claudeOrder);
      const ordered = store.claudeOrder.filter(id => store.turns.has(id)).map(id => [id, store.turns.get(id)]);
      ordered.push(...[...store.turns.entries()].filter(([id]) => !known.has(id)));
      store.turns = new Map(ordered);
      const nextCursor = computeContiguousTailOlderCursor(store.claudeOrder, store.turns);
      if (nextCursor !== undefined) store.olderCursor = nextCursor;
    }
    store.active =
      isActiveStatusType(statusTypeOf(store.thread?.status)) || [...store.turns.values()].some(t => t?.status === "inProgress");
    if (wasActive && !isLiveStoreActive(store)) {
      touchLiveThreadStore(store);
      pruneLiveThreadStores(scope, selectedId);
    }
    if (params.preview) return applied ? { ingested: true, preview: true } : false;
    return { ingested: true, preview: false };
  }

  if (method === "remote/sideIdleReleased") {
    // 与 conversation-pane.js 共用 session-model 的单一分流规则：仅临时侧边写入过期终态，
    // 持久侧边（ephemeral === false）仅更新为 notLoaded 并标 stale，切回仍可恢复对话。
    const result = applySideIdleReleasedToThread(store.thread?.id === threadId ? store.thread : null, params, store.ephemeral);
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
      const blocking = blockingRequestState(threadId);
      if (params.requestsEpoch && blocking?.retiredEpochs?.has(params.requestsEpoch)) return false;
      if (
        params.requestsEpoch &&
        blocking?.epoch === params.requestsEpoch &&
        Number.isFinite(params.requestsRevision) &&
        Number.isFinite(blocking.revision) &&
        params.requestsRevision < blocking.revision
      )
        return false;
      const sameEpoch = !params.requestsEpoch || !store.thread.requestsEpoch || params.requestsEpoch === store.thread.requestsEpoch;
      const newerRev =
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
        requests: store.thread.requests.filter(req => req?.id !== params.requestId),
      };
    }
    return true;
  }
  if (method === "thread/queue/changed") {
    if (store.thread && Array.isArray(params.queuedMessages)) {
      if (!(store.retiredQueueEpochs instanceof Set)) store.retiredQueueEpochs = new Set();
      if (!store.queueSnapshotVersion && isVersionedQueueSnapshot(store.thread)) {
        store.queueSnapshotVersion = {
          queueEpoch: store.thread.queueEpoch,
          queueRevision: store.thread.queueRevision,
        };
      }
      const evaluation = evaluateQueueSnapshot({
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
      const hasUnconfirmed = params.queuedMessages.some(isQueueMessageUnconfirmed);
      store.thread = {
        ...store.thread,
        queuedMessages: params.queuedMessages,
        ...(Array.isArray(params.queuedEdits) ? { queuedEdits: params.queuedEdits } : {}),
        ...(evaluation.nextVersion
          ? { queueEpoch: evaluation.nextVersion.queueEpoch, queueRevision: evaluation.nextVersion.queueRevision }
          : {}),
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
      const next = { ...store.thread };
      if (typeof params.fastMode === "boolean") next.fastMode = params.fastMode;
      if (typeof params.permissionMode === "string") {
        const nextRev = Number.isSafeInteger(params.permissionRevision) ? params.permissionRevision : null;
        const curRev = Number.isSafeInteger(next.permissionRevision) ? next.permissionRevision : -1;
        if (nextRev === null || nextRev >= curRev) {
          next.permissionMode = params.permissionMode;
          if (nextRev !== null) next.permissionRevision = nextRev;
        }
      }
      if (typeof params.model === "string" && params.model) next.model = params.model;
      if (typeof params.reasoningEffort === "string") next.reasoningEffort = params.reasoningEffort;
      if (params.nativeCapabilities && typeof params.nativeCapabilities === "object") {
        const isMainThread = next.viewKind !== "side" && next.viewKind !== "subagent" && next.serviceSide !== true;
        const isEphemeralSide = next.ephemeral === true;
        const hasNativeId = typeof next.nativeId === "string" && next.nativeId !== "";
        next.nativeCapabilities = {
          ...(next.nativeCapabilities || {}),
          ...params.nativeCapabilities,
          ...(isEphemeralSide && typeof params.nativeCapabilities.goal === "boolean" ? { goal: false } : {}),
        };
        const hasForkUpdate = typeof params.nativeCapabilities.fork === "boolean";
        const hasForkHistoryUpdate = typeof params.nativeCapabilities.forkHistory === "boolean";
        const nextForkThread = hasForkUpdate
          ? params.nativeCapabilities.fork && hasNativeId && isMainThread
          : typeof next.nativeCapabilities.fork === "boolean"
            ? next.nativeCapabilities.fork && hasNativeId && isMainThread
            : next.capabilities?.forkThread === true;
        const nextForkHistory =
          (typeof next.nativeCapabilities.forkHistory === "boolean"
            ? next.nativeCapabilities.forkHistory
            : next.capabilities?.forkHistory === true) && nextForkThread;
        next.capabilities = {
          ...(next.capabilities || {}),
          ...(typeof params.nativeCapabilities.goal === "boolean"
            ? { goalComposer: params.nativeCapabilities.goal && !isEphemeralSide }
            : {}),
          ...(typeof params.nativeCapabilities.compact === "boolean" ? { compact: params.nativeCapabilities.compact } : {}),
          ...(hasForkUpdate ? { forkThread: nextForkThread } : {}),
          ...(hasForkUpdate || hasForkHistoryUpdate ? { forkHistory: nextForkHistory } : {}),
          ...(typeof params.nativeCapabilities.side === "boolean"
            ? { sideThreads: params.nativeCapabilities.side && hasNativeId && isMainThread }
            : {}),
        };
      }
      store.thread = next;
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
    const statusType = statusTypeOf(params.status);
    const becomingIdle = ["idle", "completed", "failed", "interrupted"].includes(statusType);
    if (store.thread) {
      const next = { ...store.thread, status: params.status };
      if (Object.hasOwn(params, "passiveActiveTurnId")) {
        next.passiveActiveTurnId =
          typeof params.passiveActiveTurnId === "string" && params.passiveActiveTurnId ? params.passiveActiveTurnId : null;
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
        const markUnread = typeof unread === "boolean" ? unread : true;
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
      store.active = [...store.turns.values()].some(t => t?.status === "inProgress");
      if (wasActive && !isLiveStoreActive(store)) {
        touchLiveThreadStore(store);
        pruneLiveThreadStores(scope, selectedId);
      }
    }
    return true;
  }

  const turnId = params.turnId || params.turn?.id || nativeError?.turnId;
  if (!turnId) return false;
  const existed = store.turns.has(turnId);
  const existingTurn = existed ? store.turns.get(turnId) : null;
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
      (store.thread?.lastTurnOutcome?.turnId === turnId &&
        ["completed", "failed", "interrupted"].includes(store.thread.lastTurnOutcome.status)))
  ) {
    return true;
  }
  const normalizedParams = {
    ...params,
    ...(params.item ? { item: normalizeDisplayedUserMessage(params.item) } : {}),
    ...(Array.isArray(params.turn?.items) ? { turn: { ...params.turn, items: normalizeDisplayedTurnItems(params.turn.items) } } : {}),
  };
  if (nativeError?.item) normalizedParams.item = nativeError.item;
  if (normalizedParams.item?.type === "contextCompaction" && ["item/started", "item/completed"].includes(method)) {
    normalizedParams.item = { ...normalizedParams.item, completed: method === "item/completed" };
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
  let turn = existed ? { ...existingTurn, items: [...(existingTurn.items || [])] } : { id: turnId, status: "inProgress", items: [] };
  if (!existed && Number.isInteger(store.knownTurnCount)) store.knownTurnCount += 1;

  if (method === "turn/started" || method === "turn/completed") {
    const timing = Object.fromEntries(
      ["startedAt", "completedAt", "durationMs", "turnStartedAtMs", "turnCompletedAtMs"]
        .filter(field => Number.isFinite(turn[field]))
        .map(field => [field, turn[field]]),
    );
    const preservedTerminalError = method === "turn/completed" && turn.error && !normalizedParams.turn?.error ? turn.error : null;
    const items = new Map((turn.items || []).map(item => [item.id, item]));
    for (const item of normalizedParams.turn?.items || []) {
      const skipRemoteCompleted = item?.type === "collabAgentToolCall" && item.source === "antigravity" && !completedItem(item);
      const incoming = method === "turn/completed" && !skipRemoteCompleted ? { ...item, remoteItemCompleted: true } : item;
      items.set(
        item.id,
        mergeItemProjection(items.get(item.id), incoming, method === "turn/completed" ? { fromTurnCompleted: true } : null),
      );
      if (typeof item?.id === "string") {
        store.touchedItems?.add(`${turnId}:${item.id}`);
        store.partialItems?.delete(`${turnId}:${item.id}`);
      }
    }
    Object.assign(turn, normalizedParams.turn, { items: [...items.values()] });
    if (method === "turn/completed") {
      // 轮次结束时统一清除任何残留待生效引导标记，保证历史终态轮次不再保留底部待生效态。
      turn.items = (turn.items || []).map(entry => {
        if (entry?.pendingSteering !== true) return entry;
        const settled = { ...entry };
        delete settled.pendingSteering;
        return settled;
      });
    }
    if (preservedTerminalError) {
      turn.error = preservedTerminalError;
      turn.status = "failed";
    }
    if (method === "turn/completed") dedupAgyAskQuestionOnCompleted(turn);
    reconcileConfirmedInputOrder(turn, normalizedParams.turn?.items);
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
        const outcome = normalizeBackgroundOutcome(turn);
        const markUnread = typeof unread === "boolean" ? unread : true;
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
      (turn.items || []).some(item => item?.type === "userMessage" && !item.messageMetadata)
    ) {
      store.syncState = "stale";
    }
  }
  if (normalizedParams.item) {
    applyItemToTurn(store, turn, method, normalizedParams);
  }
  if (method === "turn/plan/updated" && Array.isArray(normalizedParams.plan)) {
    const stalePlan =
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
  const deltaOutcome = applyDeltaToTurn(store, turn, method, normalizedParams);
  if (nativeError?.terminal && nativeError.turnId === turnId) {
    turn.status = "failed";
    turn.error = nativeError.turnError;
    turn.turnCompletedAtMs = Date.now();
    store.active = false;
    store.touchedTurns?.add(turnId);
    if (store.thread) {
      const outcome = normalizeBackgroundOutcome(turn);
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
  const pureStreamDelta =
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
  };
}

// 统一锚定压缩写入（Claude 开始 / AGY 自动完成检查点）：在共享 liveStore 上原位插入，主会话与侧边面板走同一数据路径。
export function applyAnchoredCompactionsToLiveStore(
  scope,
  threadId,
  entries,
  {
    ensureForActivePane = false,
    initialThread = null,
    initialTurns = null,
    initialTranscriptEvents = null,
    initialPartialItems = null,
    initialSessionPlan = undefined,
    initialClaudeOrder = null,
    initialSideHistoryVersion = null,
  } = {},
) {
  if (!scope || typeof threadId !== "string" || !threadId || !Array.isArray(entries) || !entries.length) return false;
  let store = getLiveThreadStore(scope, threadId);
  if (!store && ensureForActivePane && initialTurns && typeof initialTurns.values === "function" && initialTurns.size) {
    store = putLiveThreadStore(
      scope,
      threadId,
      {
        thread: initialThread?.id === threadId ? initialThread : { id: threadId },
        turns: initialTurns,
        ...(initialTranscriptEvents ? { transcriptEvents: initialTranscriptEvents } : {}),
        ...(initialPartialItems ? { partialItems: initialPartialItems } : {}),
        ...(initialSessionPlan !== undefined ? { sessionPlan: initialSessionPlan } : {}),
        ...(Array.isArray(initialClaudeOrder) ? { claudeOrder: [...initialClaudeOrder] } : {}),
        ...(typeof initialSideHistoryVersion === "number" ? { sideHistoryVersion: initialSideHistoryVersion } : {}),
        hydrated: false,
        syncState: "stale",
      },
      { protectedThreadId: threadId },
    );
  }
  if (!store || (!store.hydrated && !ensureForActivePane)) return false;
  for (const entry of entries) {
    if (!entry || typeof entry.turnId !== "string") return false;
    const { turnId, item, afterItemId } = entry;
    const row = store.turns.get(turnId),
      anchor = afterItemId || item?.beforeItemId;
    if (
      !row ||
      !Array.isArray(row.items) ||
      item?.type !== "contextCompaction" ||
      !item.id ||
      (anchor && !row.items.some(i => i.id === anchor))
    )
      return false;
  }
  const startedEntries = [];
  for (const { turnId, item, afterItemId } of entries) {
    const turn = store.turns.get(turnId);
    const items = [...turn.items];
    const i = items.findIndex(v => v.id === item.id);
    const previous = items[i];
    if (afterItemId && completedItem(previous)) continue;
    if (i >= 0) items.splice(i, 1);
    const at = afterItemId
      ? items.findIndex(v => v.id === afterItemId) + 1
      : item.beforeItemId
        ? items.findIndex(v => v.id === item.beforeItemId)
        : items.length;
    items.splice(at, 0, mergeItemProjection(previous, item));
    store.turns.set(turnId, enrichTurnTranscriptEvents({ ...turn, items }, store.transcriptEvents));
    store.touchedItems?.add(`${turnId}:${item.id}`);
    if (afterItemId) startedEntries.push({ turnId, item });
  }
  return { applied: true, startedEntries };
}

// 在共享 liveStore 中裁剪被历史编辑替换的旧分支轮次，确保随后同帧合并与各订阅面板拉取一致。
export function pruneLiveStoreBranch(scope, threadId, editedTurnId, authoritativeIds = null, seed = null) {
  if (!scope || typeof threadId !== "string" || !threadId || !editedTurnId) return [];
  let store = getLiveThreadStore(scope, threadId);
  if (
    !store &&
    seed?.ensureForActivePane &&
    seed.initialTurns &&
    typeof seed.initialTurns.values === "function" &&
    seed.initialTurns.size
  ) {
    store = putLiveThreadStore(
      scope,
      threadId,
      {
        thread: seed.initialThread?.id === threadId ? seed.initialThread : { id: threadId },
        turns: seed.initialTurns,
        ...(seed.initialTranscriptEvents ? { transcriptEvents: seed.initialTranscriptEvents } : {}),
        ...(seed.initialPartialItems ? { partialItems: seed.initialPartialItems } : {}),
        ...(seed.initialSessionPlan !== undefined ? { sessionPlan: seed.initialSessionPlan } : {}),
        active: false,
        hydrated: false,
        syncState: "stale",
        ...(Array.isArray(seed.initialClaudeOrder) ? { claudeOrder: [...seed.initialClaudeOrder] } : {}),
        ...(typeof seed.initialSideHistoryVersion === "number" ? { sideHistoryVersion: seed.initialSideHistoryVersion } : {}),
        ...(typeof seed.initialThread?.ephemeral === "boolean" ? { ephemeral: seed.initialThread.ephemeral } : {}),
      },
      { protectedThreadId: threadId },
    );
  }
  if (!store?.turns?.size) return [];
  if (!Array.isArray(store.claudeOrder) && Array.isArray(seed?.initialClaudeOrder)) {
    store.claudeOrder = [...seed.initialClaudeOrder];
  }
  const keepSet = Array.isArray(authoritativeIds) ? new Set(authoritativeIds) : null;
  const entries = [...store.turns.entries()];
  const cutIndex = entries.findIndex(([turnKey]) => turnKey === editedTurnId);
  const candidates = cutIndex >= 0 ? entries.slice(cutIndex) : keepSet ? entries : [];
  if (!candidates.length) return [];
  const pruned = [];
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
    const removedSet = new Set(pruned);
    store.claudeOrder = store.claudeOrder.filter(turnKey => !removedSet.has(turnKey));
    store.touchedFields?.add("$session:claudeOrder");
  }
  return pruned;
}
