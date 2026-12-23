import { preserveBackgroundTaskSnapshot } from "../../../../../assets/harness/background-tasks.js";
import { notice, $ } from "../ui/host-hooks";
import { renderApprovals, renderMessages, renderSidebar, resolvePending, scheduleMessages, selectThread, updateComposer } from "../core/actions";
import { getMainConversationPane, readMainSessionState } from "../core/pane-registry";
import { getPageLeaving, session, getSidebar } from "../core/state";
import { transcriptCache } from "../core/stores";
import { randomId } from "../core/util";
import { reconcileRemoteFastPreference } from "../composer/model-catalog";
import { sending } from "../composer/send-state";
import { pendingOpenReadVersion, pendingPassiveReadThreadId, scheduleReload, setPendingOpenReadVersion, setPendingPassiveReadThreadId } from "./event-sync";
import {
  clearPendingSteeringFlag,
  completedItem,
  mergeLiveText,
  normalizeDisplayedTurnItems,
  orderClaudeHistoryTurns,
  setRecentHistoryPage,
} from "./history-state";
import { WINDOW_MODES, reconcileLiveTailTurns } from "./windowed-transcript";
import { preserveUnchangedHistoryItems, removeLiveThreadStore } from "./live-store";
import {
  enrichTurnTranscriptEvents,
  mergeItemProjection,
  mergeRemoteImageProjection,
  mergeTranscriptEvents,
  refreshTranscriptEvents,
} from "./transcript-events";
import { acceptedSendItem } from "./pending-state";
import { receiptForPayload } from "./receipt-registry";
import {
  abortIdleMessageEdit,
  cancelPendingTranscriptPersist,
  editingMessage,
  isLocalMessageEditInFlight,
  isMessageEditApplied,
  markMessageEditApplied,
  noteLocalEditReverted,
  setEditingMessage,
  settleLocalEditRevertAfterApply,
} from "../messages/message-edit";
import { reconcileConfirmedInputOrder, reconcileSentMessageDisplays } from "../queue/sent-display";
import { pendingSteer, setPendingSteer, syncEditableMessageMetadata } from "../queue/state";
import { claudeThreadId, isActiveThread, normalizeRelatedView, privateInputScope } from "../session/capabilities";
import { recoveryErrorSilenceDepth, refreshTimer, setRefreshTimer } from "../session/connection-state";
import { threadLocation } from "../session/instances";
import { relatedSessionView, relatedThreadViews, setRelatedSessionView } from "../session/related-state";
import { applyRelatedThreadMetadata, clearMissingThreadSelection, isMissingThreadError, sideThreadExpired } from "../session/related";
import { currentThreadDisplay, discardPersistentThreadDisplay, threadDisplayKey, threadDisplays, threadEphemeralState } from "../session/thread-cache";
import { rememberThreadDisplay } from "../session/thread-display";
import { threadDeleted } from "../sidebar/deletion-state";
import { sessionMenu, sessionTools } from "../session/shell-hooks";

// 按 6072e9be6 恢复（LP-0007）：旧位置 assets/harness/features/composer/draft-restore.js:385 & metrics.js:1044 & history.js:809 & selection-state.js:34 & transcript.js:34,82 & message-edit.js:279,385 & user-content.js:339 & queue.js:352
export const HISTORY_REQUIRED_HOST_HOOKS = Object.freeze([
  "recoverFailedInput",
  "updateContextUsage",
  "syncThreadHash",
  "rememberTranscript",
  "resetMessages",
  "applyAcceptedMessageEdit",
  "prepareHistoryPageEditHandoff",
  "markVisibleThreadRead",
  "reconcileQueuedEditRecovery",
  "historyPlaceholder",
] as const);

let historyHostHooks: any = {};
export function registerHistoryHostHooks(hooks: any = {}): void {
  historyHostHooks = { ...historyHostHooks, ...hooks };
}
export function getHistoryHostHooks(): Readonly<Record<string, any>> {
  return historyHostHooks;
}

export function createWorkspaceHistoryHostHooks(deps: {
  readonly recoverFailedInput: (record: any) => Promise<unknown>;
  readonly applyAcceptedMessageEdit: (params: any) => any;
  readonly syncThreadHash: (id: string, opts?: { readonly replace?: boolean }) => void;
  readonly markVisibleThreadRead: (
    threadId?: string | null,
    opts?: { readonly opened?: boolean; readonly force?: boolean; readonly clearManualUnreadHold?: boolean },
  ) => Promise<unknown>;
  readonly finishQueuedMessageEdit: (edit: any) => void;
  readonly getSelectedThreadId: () => string | null;
  readonly clearSentMessageDisplays?: (threadId: string, opts?: any) => void;
  readonly clearThreadInlineError?: (threadId: string) => void;
  readonly queuedEdits?: Map<any, any>;
  readonly queuedEditChain?: (edit?: any) => any[];
  readonly stores: {
    readonly threadLive: { getState: () => any };
    readonly receipt: { getState: () => any };
    readonly streamPacer: { clearThreadPacerEntries: (id: string) => number; clearAllPacerEntries: () => void };
  };
}) {
  return {
    recoverFailedInput: (record: any) => deps.recoverFailedInput(record),
    updateContextUsage: () => {
      const selectedId = deps.getSelectedThreadId() || readMainSessionState().selectedId;
      const display = currentThreadDisplay();
      const tokenUsage = display?.tokenUsage;
      if (selectedId && tokenUsage !== undefined) {
        const live = deps.stores.threadLive.getState();
        const existing = live.byThreadId?.[selectedId]?.thread?.tokenUsage;
        if (existing !== tokenUsage) {
          live.ingestThreadMeta?.(selectedId, { tokenUsage, updatedAt: Date.now() });
        }
      }
    },
    syncThreadHash: (id: string, opts?: { readonly replace?: boolean }) => deps.syncThreadHash(id, opts),
    rememberTranscript: ({ markFresh = false }: any = {}) => {
      const mainPane: any = getMainConversationPane();
      if (mainPane?.windowController?.mode === WINDOW_MODES.DETACHED) return;
      const mainState: any = readMainSessionState();
      const selectedId = mainState.selectedId || deps.getSelectedThreadId();
      if (!selectedId || threadDeleted(selectedId)) return;
      const live = deps.stores.threadLive.getState();
      const slice = live.byThreadId?.[selectedId];
      if (slice?.windowMode === "detached") return;
      live.touchThread?.(selectedId);
      if (markFresh && slice) {
        live.ingestThreadMeta?.(selectedId, { syncState: "live", updatedAt: Date.now() });
      }
      if (session?.device?.id && mainState.historyInitialized && mainState.turns instanceof Map) {
        transcriptCache.put(session.device.id, selectedId, {
          turns: [...mainState.turns.values()],
          olderCursor: mainState.olderCursor ?? null,
          sessionPlan: mainState.sessionPlan ?? null,
          transcriptEvents: mainState.transcriptEvents instanceof Map ? [...mainState.transcriptEvents.values()] : [],
        });
      }
    },
    resetMessages: () => {
      if (typeof refreshTimer !== "undefined" && refreshTimer != null) {
        clearTimeout(refreshTimer);
        setRefreshTimer(null);
      }
      const mainPane: any = getMainConversationPane();
      const selectedId = mainPane?.threadId || deps.getSelectedThreadId();
      if (mainPane?.resetTranscriptState) mainPane.resetTranscriptState();
      setRecentHistoryPage(null);
      if (selectedId) deps.stores.streamPacer.clearThreadPacerEntries(selectedId);
      else deps.stores.streamPacer.clearAllPacerEntries();
    },
    applyAcceptedMessageEdit: (params: any) => deps.applyAcceptedMessageEdit(params),
    prepareHistoryPageEditHandoff: ({
      threadId,
      turnId = null,
      clientUserMessageId = null,
      authoritativeTurnIds = null,
      pageTurnIds = null,
      confirmedTurnId = null,
      confirmedTurnStatus = null,
    }: any = {}) => {
      // 按 6072e9be6 恢复（LP-0007）：旧位置 assets/harness/features/messages/message-edit.js:279-378
      const mainState: any = readMainSessionState();
      const mainPane: any = getMainConversationPane();
      const selectedId = mainState.selectedId || deps.getSelectedThreadId();
      if (!threadId || selectedId !== threadId) return { handedOff: false };
      const edit: any = editingMessage?.threadId === threadId ? editingMessage : null;
      const editedTurnId = turnId || edit?.turnId || null;
      const effectiveClientId = clientUserMessageId || edit?.clientUserMessageId || null;
      if (!effectiveClientId) return { handedOff: false };
      if (isMessageEditApplied(threadId, effectiveClientId)) {
        if (editingMessage?.threadId === threadId) setEditingMessage(null);
        return { handedOff: true, alreadyApplied: true };
      }
      if (editingMessage?.threadId === threadId) setEditingMessage(null);
      deps.clearSentMessageDisplays?.(threadId, { retire: true });
      setRecentHistoryPage(null);
      deps.clearThreadInlineError?.(threadId);
      const keepIds = new Set<any>([...(Array.isArray(authoritativeTurnIds) ? authoritativeTurnIds : []), ...(Array.isArray(pageTurnIds) ? pageTurnIds : [])]);
      if (confirmedTurnId) keepIds.add(confirmedTurnId);
      const paneState: any = mainPane?.state;
      if (paneState?.turns instanceof Map) {
        const { turns, turnVersions, thread } = paneState;
        const entries = [...turns.entries()];
        const cutIndex = editedTurnId ? entries.findIndex(([id]: any) => id === editedTurnId) : -1;
        const toRemove =
          cutIndex >= 0
            ? entries
                .slice(cutIndex)
                .map(([id]: any) => id)
                .filter((id: any) => !keepIds.has(id))
            : editedTurnId
              ? entries.map(([id]: any) => id).filter((id: any) => !keepIds.has(id))
              : [];
        if (toRemove.length) {
          const pruneVersion = mainPane ? mainPane.bumpMessageVersion() : (mainState.messageVersion || 0) + 1;
          for (const rid of toRemove) {
            turns.delete(rid);
            turnVersions?.set?.(rid, pruneVersion);
          }
        }
        if (confirmedTurnId && confirmedTurnId === editedTurnId && turns.has(editedTurnId)) {
          const oldTurn = turns.get(editedTurnId);
          const hasOldOtherUser = (oldTurn?.items || []).some((item: any) => item?.type === "userMessage" && item.clientId !== effectiveClientId);
          if (!acceptedSendItem(oldTurn?.items || [], effectiveClientId) || hasOldOtherUser) {
            turns.delete(editedTurnId);
          }
        }
        mainPane?.syncLiveStore?.({ broadcast: false });
        if (thread?.id === threadId) {
          mainPane?.patchThread?.(
            {
              messageEditReady: false,
              editableMessage: null,
              ...(confirmedTurnStatus === "inProgress"
                ? { status: { type: "active" }, lastTurnOutcome: null, passiveActiveTurnId: null, passiveStartedAtMs: null }
                : {}),
            },
            { threadId },
          );
          syncEditableMessageMetadata();
        }
        mainPane?.setFollowMessages?.(true);
      }
      const live = deps.stores.threadLive.getState();
      const slice = live.byThreadId?.[threadId];
      if (slice) {
        const turns = slice.turns ?? [];
        const cutIndex = editedTurnId ? turns.findIndex((t: any) => t.id === editedTurnId) : -1;
        const keptTurns =
          cutIndex >= 0
            ? [...turns.slice(0, cutIndex), ...turns.slice(cutIndex).filter((t: any) => keepIds.has(t.id))]
            : editedTurnId
              ? turns.filter((t: any) => keepIds.has(t.id))
              : turns;
        const nowMs = Date.now();
        live.ingestTurnsPatch?.(threadId, { mode: "replace", turns: keptTurns, updatedAt: nowMs });
        live.ingestThreadMeta?.(threadId, {
          messageEditReady: false,
          editableMessage: null,
          ...(confirmedTurnStatus === "inProgress"
            ? { status: { type: "active" }, lastTurnOutcome: null, passiveActiveTurnId: null, passiveStartedAtMs: null }
            : {}),
          updatedAt: nowMs,
        });
      }
      markMessageEditApplied(threadId, effectiveClientId);
      settleLocalEditRevertAfterApply(threadId, effectiveClientId);
      updateComposer();
      return { handedOff: true, alreadyApplied: false };
    },
    markVisibleThreadRead: (
      threadId?: string | null,
      opts?: { readonly opened?: boolean; readonly force?: boolean; readonly clearManualUnreadHold?: boolean },
    ) => {
      const targetId = typeof threadId === "string" && threadId ? threadId : deps.getSelectedThreadId() || readMainSessionState().selectedId;
      if (!targetId) return Promise.resolve({ reported: false, suppressed: true });
      // 原样透传 opened / clearManualUnreadHold / force，避免把显式打开强转为 force 后绕过执行中守卫或丢失解除保护语义。
      return deps.markVisibleThreadRead(targetId, opts);
    },
    reconcileQueuedEditRecovery: (threadId?: string, edits?: any[]) => {
      // 按 6072e9be6 恢复（LP-0007）：旧位置 assets/harness/features/queue/queue.js:352-370
      if (!threadId || !Array.isArray(edits) || !deps.queuedEdits || !deps.queuedEditChain) return;
      const head = deps.queuedEdits.get(threadId);
      if (!head) return;
      const activeIds = new Set<any>(edits.map((item: any) => item?.editId).filter((id: any) => typeof id === "string" && id));
      const activeReceipt = receiptForPayload({ threadId });
      const pendingEditId = activeReceipt?.payload?.editId || null;
      const chain = deps.queuedEditChain(head);
      for (let index = chain.length - 1; index >= 0; index -= 1) {
        const edit = chain[index];
        if (activeIds.has(edit.editId) || edit.completing || pendingEditId === edit.editId) continue;
        deps.finishQueuedMessageEdit(edit);
      }
    },
    historyPlaceholder: () => {
      // 按 6072e9be6 恢复（LP-0007 / LP-0566）：旧位置 assets/harness/features/conversation/history.js:809-832
      const { historyError } = readMainSessionState();
      if (typeof document === "undefined") {
        if (historyError) {
          return {
            kind: "empty-conversation",
            error: historyError,
            retryLabel: "重试",
            retryAriaLabel: "重试加载最新消息",
            retryTitle: false,
            retry: () => void loadHistory(),
          };
        }
        return {
          kind: "empty-conversation",
          role: "status",
          text: "正在加载最新消息…",
          error: null,
          retry: () => void loadHistory(),
        };
      }
      const node = document.createElement("div");
      node.className = "empty-conversation";
      if (historyError) {
        const p = document.createElement("p");
        p.className = "error-text";
        p.textContent = String(historyError);
        // 带可见文字的重试按钮不设原生 title，仅保留 aria-label。（LP-0566 按 6072e9be6 恢复）
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = "重试";
        btn.setAttribute("aria-label", "重试加载最新消息");
        btn.onclick = () => void loadHistory();
        node.append(p, btn);
      } else {
        node.setAttribute("role", "status");
        const spin = document.createElement("span");
        spin.className = "spinner";
        spin.setAttribute("aria-hidden", "true");
        node.append(spin, document.createTextNode(" 正在加载最新消息…"));
      }
      return node;
    },
  };
}

const recoverFailedInput = (...args: any[]) => historyHostHooks.recoverFailedInput?.(...args) ?? Promise.resolve();
const updateContextUsage = (...args: any[]) => historyHostHooks.updateContextUsage?.(...args);
const reloadScheduledMessages = (...args: any[]) => historyHostHooks.reloadScheduledMessages?.(...args) ?? Promise.resolve();
const syncThreadHash = (...args: any[]) => historyHostHooks.syncThreadHash?.(...args);
const rememberTranscript = (...args: any[]) => historyHostHooks.rememberTranscript?.(...args);
const resetMessages = (...args: any[]) => historyHostHooks.resetMessages?.(...args);
const applyAcceptedMessageEdit = (...args: any[]) => historyHostHooks.applyAcceptedMessageEdit?.(...args);
const prepareHistoryPageEditHandoff = (...args: any[]) => historyHostHooks.prepareHistoryPageEditHandoff?.(...args);
const markVisibleThreadRead = (...args: any[]) => historyHostHooks.markVisibleThreadRead?.(...args) ?? Promise.resolve();
const reconcileQueuedEditRecovery = (...args: any[]) => historyHostHooks.reconcileQueuedEditRecovery?.(...args);
const historyPlaceholder = () => historyHostHooks.historyPlaceholder?.() ?? null;

export async function loadHistory(older: any = false, version: any = readMainSessionState().selectionVersion, itemsTurnId: any = null): Promise<any> {
  const mainPane: any = getMainConversationPane();
  if (!mainPane || version !== mainPane.bindingEpoch) return;
  return mainPane.loadHistory(older, itemsTurnId, { expectedEpoch: version });
}

// 共享的历史编辑交接守卫（供主面板 session-reader 钩子使用）：
// 用户要求（2026-12-03）：历史消息编辑进行中发生最新页读取时，按两种状态分流：
// 1) 若本页已带回匹配 clientUserMessageId 的新消息：先轻量退出编辑态并裁掉旧分支（不推高新轮版本号，避免当轮 mergeHistoryTurn/orderClaudeHistoryTurns 丢弃权威数据），随后由本页正常落位并唤醒回执；
// 2) 若尚未包含新消息：早退保持编辑前历史与行内编辑框原位不动，防止 retireNativeHistoryTurns / pruneCachedHistory 提前把编辑框蒸发出空白，也避免 Codex 分页把更早历史倒插到编辑框下方。
function prepareMainHistoryEditHandoff({ result, threadId, latestPage, initialized }: any): any {
  const activeEditReceipt: any = latestPage ? receiptForPayload({ threadId }) : null;
  const hasEditReceipt: any = activeEditReceipt?.action === "editMessage" && activeEditReceipt.payload?.threadId === threadId;
  const localEditInFlight: any = latestPage && isLocalMessageEditInFlight(threadId, activeEditReceipt);
  const activeEditClientId: any = localEditInFlight
    ? (typeof editingMessage !== "undefined" && editingMessage?.threadId === threadId ? editingMessage.clientUserMessageId : null) ||
      (hasEditReceipt ? (activeEditReceipt.payload?.clientUserMessageId ?? activeEditReceipt.confirmationClientUserMessageId) : null)
    : null;
  const activeEditTurnId: any = localEditInFlight
    ? (typeof editingMessage !== "undefined" && editingMessage?.threadId === threadId ? editingMessage.turnId : null) ||
      (hasEditReceipt ? activeEditReceipt.payload?.turnId : null)
    : null;
  const confirmedEditTurn: any =
    localEditInFlight && typeof activeEditClientId === "string" && activeEditClientId
      ? result.data.find((turn: any) => acceptedSendItem(turn?.items || [], activeEditClientId))
      : null;
  let wakeEditReceipt: any = null;
  if (localEditInFlight && confirmedEditTurn) {
    const handoff: any = prepareHistoryPageEditHandoff({
      threadId,
      turnId: activeEditTurnId,
      clientUserMessageId: activeEditClientId,
      authoritativeTurnIds: Array.isArray(result.turnIds) ? result.turnIds : null,
      pageTurnIds: result.data.map((turn: any) => turn?.id).filter(Boolean),
      confirmedTurnId: confirmedEditTurn.id,
      confirmedTurnStatus: confirmedEditTurn.status || null,
    });
    if (handoff?.handedOff && hasEditReceipt) {
      wakeEditReceipt = activeEditReceipt;
    }
    return { skip: false, wakeEditReceipt };
  }
  if (localEditInFlight && !confirmedEditTurn && initialized) {
    if (activeEditTurnId) {
      const missingFromTurnIds: any = Array.isArray(result.turnIds) && !result.turnIds.includes(activeEditTurnId);
      const missingFromCompleteData: any =
        !Array.isArray(result.turnIds) && result.nextCursor == null && !result.data.some((turn: any) => turn?.id === activeEditTurnId);
      if (missingFromTurnIds || missingFromCompleteData) {
        if (typeof editingMessage !== "undefined" && editingMessage?.threadId === threadId) editingMessage.reverted = true;
        noteLocalEditReverted(threadId, activeEditClientId);
      }
    }
    return { skip: true, wakeEditReceipt: null };
  }
  return { skip: false, wakeEditReceipt: null };
}

// 主会话与多实例会话读取器共享的单页历史合并实现（按 state 参数化）：
// 统一由 WindowedTranscript 双模式（LIVE_TAIL / DETACHED）管理历史窗口边界与连续尾收敛（ARCH-R11）：
// - DETACHED 模式下后台最新页刷新只更新权威顺序元数据，不覆盖或裁剪当前分离历史窗口；
// - LIVE_TAIL 模式下执行轮次退役、已删轮版本过滤、缓存裁剪、尾轮保护与连续尾窗口游标校准。
export function applyHistoryPageToState(
  result?: any,
  {
    threadId,
    older = false,
    itemsTurnId = null,
    latestPage = false,
    checkingCached = false,
    readVersion = 0,
    mediaReadVersion = 0,
    initialIds = new Set<any>(),
    cursorAnchor = null,
    protectedIds = null,
    state = null,
    windowController = null,
    onEphemeral = null,
    onLatestPageSnapshot = null,
  }: any = {},
): any {
  const mainState: any = state ? null : readMainSessionState();
  const mainPane: any = state ? null : getMainConversationPane();
  const effectiveWindowController: any = windowController || (state ? null : mainPane?.windowController) || null;
  const inDetachedWindow = effectiveWindowController?.mode === WINDOW_MODES.DETACHED;
  const getTurns = () => (state ? state.turns : mainState.turns);
  const writeTurns = (next: any) => {
    if (state) state.turns = next;
    else mainPane?.setTurns?.(next);
  };
  const writeCursor = (next: any) => {
    const normalized: any = next ?? null;
    if (effectiveWindowController?.setOlderCursor) effectiveWindowController.setOlderCursor(normalized);
    else if (!state) mainPane?.setHistoryState?.({ cursor: normalized });
  };
  const stateTurnVersions: any = state ? state.turnVersions : mainState.turnVersions;
  const stateTranscriptEvents: any = state ? state.transcriptEvents : mainState.transcriptEvents;
  const stateInitialized: any = state ? state.historyInitialized : mainState.historyInitialized;
  const nextMessageVersion = (state ? state.messageVersion || 0 : mainState.messageVersion) + 1;

  if (!older && !itemsTurnId && inDetachedWindow) {
    // 分离历史窗口（DETACHED）期间后台最新页刷新仅同步权威顺序元数据与总轮数，不改写分离窗口正文。
    if (result.ephemeral === true) onEphemeral?.();
    if (latestPage && typeof onLatestPageSnapshot === "function") onLatestPageSnapshot(result.data);
    let order: any = null;
    if (Array.isArray(result.turnIds)) {
      order = orderClaudeHistoryTurns(result.turnIds, readVersion, state ? { state } : undefined);
      effectiveWindowController?.updateWindowMeta?.({ totalTurns: result.turnIds.length });
    }
    return { order, skippedDetached: true };
  }

  if (!itemsTurnId && claudeThreadId(threadId)) {
    retireNativeHistoryTurns(result.turnIds, readVersion, nextMessageVersion, undefined, state ? { state } : undefined);
  } else if (!itemsTurnId && result.backend === "antigravity" && result.nativeCheckpointTimeline === true) {
    // 只有旧分段的消息均已随本页返回才退役；翻页前不能丢掉已展示的回复或工具，待发消息和托管轮不动。
    const restored = new Set<any>(result.data.flatMap((turn: any) => (turn.items || []).map((item: any) => item.id)));
    const predicate = (key: any, turn: any) => /^agy-local-compact-turn-\d+$/.test(key) && (turn.items || []).every((item: any) => restored.has(item.id));
    retireNativeHistoryTurns(result.turnIds, readVersion, nextMessageVersion, predicate, state ? { state } : undefined);
  }
  // 用户要求旧摘要与编辑回退后的旧轮次被同步删除后不能被迟到读取复活；
  // 仅过滤本次读取开始后已明确删除且写入更高 turnVersions 的轮次，不影响正常翻页或新读取。
  if (!itemsTurnId && stateTurnVersions) {
    const currentTurns: any = getTurns();
    result.data = result.data.filter((turn: any) => currentTurns.has(turn.id) || (stateTurnVersions.get(turn.id) || 0) <= readVersion);
  }
  if (result.ephemeral === true) onEphemeral?.();
  if (result.sideHistoryVersion === 1) {
    if (state) state.sideHistoryVersion = 1;
    const inherited = new Set<any>(result.inheritedTurnIds || []);
    const currentTurns: any = getTurns();
    for (const turnId of inherited) currentTurns.delete(turnId);
    for (const [key, event] of stateTranscriptEvents) if (inherited.has(event.turnId)) stateTranscriptEvents.delete(key);
  }
  if (latestPage && typeof onLatestPageSnapshot === "function") onLatestPageSnapshot(result.data);
  if (checkingCached && !inDetachedWindow) {
    const keptEarlier: any = state
      ? pruneCachedHistory(result.data, readVersion, protectedIds, { state })
      : protectedIds
        ? pruneCachedHistory(result.data, readVersion, protectedIds)
        : pruneCachedHistory(result.data, readVersion);
    if (!keptEarlier) writeCursor(result.nextCursor);
  }
  mergeTranscriptEvents(result.transcriptEvents, stateTranscriptEvents);
  if (itemsTurnId) {
    const merged: any = mergeHistoryTurn(
      {
        id: itemsTurnId,
        items: result.data,
        itemsPageComplete: result.itemsPageComplete,
        itemsComplete: result.itemsComplete,
        itemsNextCursor: result.itemsNextCursor,
        ...(Array.isArray(result.plan) ? { plan: result.plan } : {}),
        ...(result.remotePlanEpoch ? { remotePlanEpoch: result.remotePlanEpoch, remotePlanRevision: result.remotePlanRevision } : {}),
        itemsView: result.itemsComplete ? "full" : "summary",
      },
      readVersion,
      { older: true, beforeId: cursorAnchor, mediaReadVersion, ...(state ? { state } : {}) },
    );
    getTurns().set(itemsTurnId, merged);
  } else {
    const chronological: any = [...result.data]
      .reverse()
      .map((turn: any) => mergeHistoryTurn(turn, readVersion, { cached: checkingCached, mediaReadVersion, ...(state ? { state } : {}) }));
    let refreshedTopCursor: any = false;
    const currentTurns: any = getTurns();
    if (older) {
      const ids = new Set<any>(chronological.map((turn: any) => turn.id));
      writeTurns(new Map<any, any>([...chronological.map((turn: any) => [turn.id, turn]), ...[...currentTurns].filter(([key]: any) => !ids.has(key))]));
    } else {
      const pageIds = new Set<any>(chronological.map((turn: any) => turn.id)),
        known: any = [...currentTurns.values()];
      const firstShared: any = known.findIndex((turn: any) => pageIds.has(turn.id));
      // 若最新页与本地已加载轮次无交集（firstShared < 0），本地新建/进行中轮次属于最新页之后的新尾部，
      // 不能误判为 earlier 倒排到更早历史之前。
      const isLiveTailTurn = (turn: any) => turn.status === "inProgress" || (stateTurnVersions != null && (stateTurnVersions.get(turn.id) || 0) > readVersion);
      const earlier: any = stateInitialized
        ? known.filter(
            (turn: any, index: any) => !pageIds.has(turn.id) && (firstShared < 0 ? initialIds.has(turn.id) && !isLiveTailTurn(turn) : index < firstShared),
          )
        : [];
      const earlierIds = new Set<any>(earlier.map((turn: any) => turn.id));
      const later: any = known.filter((turn: any) => !pageIds.has(turn.id) && !earlierIds.has(turn.id));
      writeTurns(new Map<any, any>([...earlier, ...chronological, ...later].map((turn: any) => [turn.id, turn])));
      // 编辑原位裁剪首轮后，静默 reloadThread 拉回的最新页会向前补回更早轮次；
      // 当视图为空、最新页与当前视图存在交集且无更早保留轮次、或仅余未落盘尾部新轮时同步更新分页游标。
      refreshedTopCursor = !earlier.length && (!known.length || firstShared >= 0 || (chronological.length > 0 && later.every(isLiveTailTurn)));
    }
    if (older || !stateInitialized || (refreshedTopCursor && Object.hasOwn(result, "nextCursor"))) {
      writeCursor(result.nextCursor);
    }
  }
  // ARCH-R11：对返回权威全量 turnIds 的后端（Claude / Antigravity），交由 WindowedTranscript LIVE_TAIL 统一维护连续尾窗口与游标。
  let order: any = null;
  if (!itemsTurnId && Array.isArray(result.turnIds)) {
    const currentTurns: any = getTurns();
    order = orderClaudeHistoryTurns(result.turnIds, readVersion, state ? { state } : undefined);
    const syncOlderCursor: any = !inDetachedWindow && (!older || (Array.isArray(order) && order.length > 0 && currentTurns.has(order.at(-1))));
    const reconciled: any = effectiveWindowController?.reconcileLiveTail
      ? effectiveWindowController.reconcileLiveTail(order, currentTurns, {
          transcriptEvents: stateTranscriptEvents,
          enforceContiguousTail: !older,
          syncOlderCursor,
        })
      : inDetachedWindow
        ? null
        : reconcileLiveTailTurns(order, currentTurns, {
            transcriptEvents: stateTranscriptEvents,
            enforceContiguousTail: !older,
          });
    if (syncOlderCursor && reconciled?.olderCursor !== undefined) {
      writeCursor(reconciled.olderCursor);
    }
  }
  return { order };
}

function unwrapStoredWindowTurn(rawTurn?: any): any {
  if (!rawTurn || typeof rawTurn !== "object") return null;
  const hasPayload: any = rawTurn.payload && typeof rawTurn.payload === "object" && !Array.isArray(rawTurn.payload);
  const turn: any = hasPayload ? { ...rawTurn.payload } : { ...rawTurn };
  const storedId: any =
    typeof rawTurn.turnId === "string" && rawTurn.turnId.trim()
      ? rawTurn.turnId.trim()
      : typeof rawTurn.turn_id === "string" && rawTurn.turn_id.trim()
        ? rawTurn.turn_id.trim()
        : "";
  const id: any =
    typeof turn.id === "string" && turn.id.trim()
      ? turn.id.trim()
      : storedId || (typeof turn.turnId === "string" && turn.turnId.trim() ? turn.turnId.trim() : "");
  if (!id) return null;
  turn.id = id;
  const seq: any =
    Number.isInteger(rawTurn.turnSeq) && rawTurn.turnSeq >= 0
      ? rawTurn.turnSeq
      : Number.isInteger(rawTurn.turn_seq) && rawTurn.turn_seq >= 0
        ? rawTurn.turn_seq
        : Number.isInteger(turn.turnSeq) && turn.turnSeq >= 0
          ? turn.turnSeq
          : null;
  if (seq !== null) turn.turnSeq = seq;
  if (typeof rawTurn.hasDeferredOutput === "boolean") turn.hasDeferredOutput = rawTurn.hasDeferredOutput;
  else if (typeof rawTurn.has_deferred_output === "boolean") turn.hasDeferredOutput = rawTurn.has_deferred_output;
  turn.items = Array.isArray(turn.items) ? normalizeDisplayedTurnItems(turn.items) : [];
  return turn;
}

/**
 * 解包 `/api/read/turnsAround` 返回结果（纯函数，不修改状态），便于先校验目标命中再落盘。
 * 兼容 `StoredTurn`（含 `payload`）与扁平 `Turn` 对象。
 *
 * @param {unknown} result
 * @returns {{ turns: any[], anchorTurnId: string | null, anchorTurnSeq: number | null, hasOlder: boolean, hasNewer: boolean, totalTurns: number }}
 */
export function unpackTurnsAroundResult(result?: any): any {
  const input: any = result && typeof result === "object" ? result : {};
  const rawList: any = Array.isArray(input.turns) ? input.turns : [];
  const byId = new Map<any, any>();
  for (const rawTurn of rawList) {
    const unwrapped: any = unwrapStoredWindowTurn(rawTurn);
    if (!unwrapped) continue;
    byId.set(unwrapped.id, unwrapped);
  }
  const unpacked: any = [...byId.values()];
  if (unpacked.length > 1 && unpacked.every((turn: any) => Number.isInteger(turn.turnSeq) && turn.turnSeq >= 0)) {
    unpacked.sort((a: any, b: any) => a.turnSeq - b.turnSeq);
  }
  const anchorTurnSeq: any = Number.isInteger(input.anchorTurnSeq) && input.anchorTurnSeq >= 0 ? input.anchorTurnSeq : null;
  const explicitAnchorId: any = typeof input.anchorTurnId === "string" && input.anchorTurnId.trim() ? input.anchorTurnId.trim() : null;
  const anchorTurn: any =
    (anchorTurnSeq !== null ? unpacked.find((turn: any) => turn.turnSeq === anchorTurnSeq) : null) ||
    (explicitAnchorId ? unpacked.find((turn: any) => turn.id === explicitAnchorId) : null) ||
    null;
  const hasOlder = input.hasOlder === true;
  const hasNewer = input.hasNewer === true;
  const totalTurns: any = Number.isInteger(input.totalTurns) && input.totalTurns >= 0 ? input.totalTurns : unpacked.length;
  return {
    turns: unpacked,
    anchorTurnId: anchorTurn?.id ?? null,
    anchorTurnSeq,
    hasOlder,
    hasNewer,
    totalTurns,
  };
}

/**
 * 将 `/api/read/turnsAround` 返回的分离历史窗口安全写入面板状态 `state.turns`，
 * 兼容 `StoredTurn.payload` 与直接扁平 `Turn`，并记录 `hasOlder`/`hasNewer`/`totalTurns` 元数据。
 *
 * @param {object} state
 * @param {unknown} result
 * @param {{ merge?: boolean, windowController?: object | null }} [options]
 */
export function applyTurnsAroundWindowToState(state?: any, result?: any, { merge = false, windowController = null }: any = {}): any {
  const unpacked: any = unpackTurnsAroundResult(result);
  if (!state || typeof state !== "object" || !unpacked.turns.length) {
    return {
      ok: false,
      turns: [],
      anchorTurnId: unpacked.anchorTurnId,
      anchorTurnSeq: unpacked.anchorTurnSeq,
      hasOlder: unpacked.hasOlder,
      hasNewer: unpacked.hasNewer,
      totalTurns: unpacked.totalTurns,
    };
  }
  const transcriptEvents: any = state.transcriptEvents instanceof Map ? state.transcriptEvents : null;
  const enriched: any = unpacked.turns.map((turn: any) => (transcriptEvents ? enrichTurnTranscriptEvents(turn, transcriptEvents) : turn));
  let nextEntries: any;
  if (merge && state.turns instanceof Map && state.turns.size > 0) {
    const mergedMap = new Map<any, any>(state.turns);
    for (const turn of enriched) mergedMap.set(turn.id, turn);
    const mergedList: any = [...mergedMap.values()];
    if (mergedList.length > 1 && mergedList.every((turn: any) => Number.isInteger(turn.turnSeq) && turn.turnSeq >= 0)) {
      mergedList.sort((a: any, b: any) => a.turnSeq - b.turnSeq);
    }
    nextEntries = mergedList.map((turn: any) => [turn.id, turn]);
  } else {
    nextEntries = enriched.map((turn: any) => [turn.id, turn]);
  }
  state.turns = new Map<any, any>(nextEntries);
  if (windowController?.updateWindowMeta) {
    const input: any = result && typeof result === "object" ? result : {};
    windowController.updateWindowMeta({
      hasOlder: unpacked.hasOlder,
      hasNewer: unpacked.hasNewer,
      totalTurns: unpacked.totalTurns,
      ...(!merge
        ? {
            olderCursor: unpacked.hasOlder ? (typeof input.olderCursor === "string" && input.olderCursor ? input.olderCursor : null) : null,
          }
        : {}),
    });
  }
  if (unpacked.totalTurns > 0) state.knownTurnCount = unpacked.totalTurns;
  return {
    ok: true,
    turns: enriched,
    anchorTurnId: unpacked.anchorTurnId,
    anchorTurnSeq: unpacked.anchorTurnSeq,
    hasOlder: unpacked.hasOlder,
    hasNewer: unpacked.hasNewer,
    totalTurns: unpacked.totalTurns,
  };
}

export function retireNativeHistoryTurns(
  ids?: any,
  readVersion?: any,
  version?: any,
  native: any = (_key: any, value: any) => !!value._nativeUserId,
  { state = null }: any = {},
): any {
  // 用户要求同步后旧内部摘要气泡消失；完整快照给出全部有效轮次 ID，仅移除已失效的原生轮次，不删除待发送预览。
  if (!Array.isArray(ids)) return false;
  const mainState: any = state ? null : readMainSessionState();
  const targetTurns: any = state ? state.turns : mainState.turns;
  const targetTurnVersions: any = state ? state.turnVersions : mainState.turnVersions;
  const targetItemVersions: any = state ? state.itemVersions : mainState.itemVersions;
  const targetPartialItems: any = state ? state.partialItems : mainState.partialItems;
  const targetTranscriptEvents: any = state ? state.transcriptEvents : mainState.transcriptEvents;
  const current = new Set<any>(ids);
  let changed: any = false;
  for (const [key, value] of targetTurns) {
    // 用户要求旧中断气泡从缓存退役；只处理已确认原生轮次，不能清掉待发送预览或迟于 HTTP 读取的新流消息。
    if (!native(key, value) || current.has(key) || (targetTurnVersions.get(key) || 0) > readVersion) continue;
    targetTurns.delete(key);
    targetTurnVersions.set(key, version);
    changed = true;
    for (const item of value.items || []) {
      targetItemVersions.set(`${key}:${item.id}`, version);
      targetPartialItems.delete(`${key}:${item.id}`);
    }
    for (const [eventId, event] of targetTranscriptEvents) if (event.turnId === key) targetTranscriptEvents.delete(eventId);
  }
  if (changed) {
    if (state) state.messageVersion = Math.max(state.messageVersion || 0, version);
    else {
      const mainPane: any = getMainConversationPane();
      if (mainPane?.state) mainPane.state.messageVersion = Math.max(mainPane.state.messageVersion || 0, version);
    }
  }
  return changed;
}

export function pruneCachedHistory(snapshots?: any, readVersion?: any, protectedIds: any = null, { state = null }: any = {}): any {
  const mainState: any = state ? null : readMainSessionState();
  const targetTurns: any = state ? state.turns : mainState.turns;
  const targetTurnVersions: any = state ? state.turnVersions : mainState.turnVersions;
  const targetTurnFieldVersions: any = state ? state.turnFieldVersions : mainState.turnFieldVersions;
  const targetItemVersions: any = state ? state.itemVersions : mainState.itemVersions;
  const targetTranscriptEvents: any = state ? state.transcriptEvents : mainState.transcriptEvents;
  const activeSelectedId: any = state ? state.threadId : mainState.selectedId;
  const ids = new Set<any>(snapshots.map((turn: any) => turn.id)),
    known: any = [...targetTurns.values()];
  const firstShared: any = known.findIndex((turn: any) => ids.has(turn.id));
  const earlier: any = firstShared < 0 ? [] : known.slice(0, firstShared);
  const earlierIds = new Set<any>(earlier.map((turn: any) => turn.id));
  // 用户要求（2026-12-03）：历史消息编辑提交进行中，即使触发了缓存校验重读（transcriptChecking），
  // 也不得提前删掉承载行内编辑框的轮次及其后续旧分支，避免在服务端确认前画面闪空或局部闪删。
  let protectedEditIds: any = protectedIds;
  if (
    !protectedEditIds &&
    !state &&
    typeof editingMessage !== "undefined" &&
    editingMessage?.threadId === activeSelectedId &&
    isLocalMessageEditInFlight(activeSelectedId)
  ) {
    const editIndex: any = known.findIndex((turn: any) => turn.id === editingMessage.turnId);
    if (editIndex >= 0) protectedEditIds = new Set<any>(known.slice(editIndex).map((turn: any) => turn.id));
  }
  const live = (turn: any) =>
    (targetTurnVersions.get(turn.id) || 0) > readVersion ||
    ["plan", "diff"].some((field: any) => (targetTurnFieldVersions.get(`${turn.id}:${field}`) || 0) > readVersion) ||
    (turn.items || []).some((item: any) => (targetItemVersions.get(`${turn.id}:${item.id}`) || 0) > readVersion);
  let prunedEditingTurn: any = false;
  for (const turn of known)
    if (!ids.has(turn.id) && !earlierIds.has(turn.id) && !protectedEditIds?.has(turn.id) && !live(turn)) {
      if (!state && typeof editingMessage !== "undefined" && editingMessage?.threadId === activeSelectedId && editingMessage.turnId === turn.id) {
        prunedEditingTurn = true;
      }
      targetTurns.delete(turn.id);
      for (const [key, event] of targetTranscriptEvents) if (event.turnId === turn.id) targetTranscriptEvents.delete(key);
    }
  if (prunedEditingTurn) {
    abortIdleMessageEdit(activeSelectedId, { reason: "目标历史消息已变化" });
  }
  for (const snapshot of snapshots) {
    const current: any = targetTurns.get(snapshot.id);
    if (!current || snapshot.itemsPageComplete !== true || snapshot.itemsComplete === true) continue;
    const itemIds = new Set<any>((snapshot.items || []).map((item: any) => item.id));
    const anchors = new Set<any>(
      (snapshot.items || []).filter((item: any) => !item.remoteHistoryContext && !item.remoteCompactionInput).map((item: any) => item.id),
    );
    const first: any = (current.items || []).findIndex((item: any) => anchors.has(item.id));
    const items: any = (current.items || []).filter(
      (item: any, index: any) =>
        itemIds.has(item.id) || (first >= 0 && index < first) || (targetItemVersions.get(`${current.id}:${item.id}`) || 0) > readVersion,
    );
    targetTurns.set(current.id, { ...current, items });
  }
  return earlier.length > 0;
}

export function mergeHistoryTurn(
  snapshot?: any,
  readVersion?: any,
  { older = false, beforeId = null, cached = false, mediaReadVersion = 0, state = null }: any = {},
): any {
  const mainState: any = state ? null : readMainSessionState();
  const stateTurns: any = state ? state.turns : mainState.turns;
  const stateThread: any = state ? state.thread : mainState.thread;
  const stateTurnVersions: any = state ? state.turnVersions : mainState.turnVersions;
  const stateItemVersions: any = state ? state.itemVersions : mainState.itemVersions;
  const stateTurnFieldVersions: any = state ? state.turnFieldVersions : mainState.turnFieldVersions;
  const statePartialItems: any = state ? state.partialItems : mainState.partialItems;
  const stateTranscriptEvents: any = state ? state.transcriptEvents : mainState.transcriptEvents;
  if (Array.isArray(snapshot?.items)) {
    snapshot = { ...snapshot, items: normalizeDisplayedTurnItems(snapshot.items) };
  }
  const current: any = stateTurns.get(snapshot.id);
  const livePlan: any =
    (stateTurnFieldVersions.get(`${snapshot.id}:plan`) || 0) > readVersion ||
    (current?.remotePlanEpoch &&
      current.remotePlanEpoch === snapshot.remotePlanEpoch &&
      Number.isSafeInteger(current.remotePlanRevision) &&
      Number.isSafeInteger(snapshot.remotePlanRevision) &&
      current.remotePlanRevision > snapshot.remotePlanRevision);
  if (!Array.isArray(snapshot.plan)) {
    snapshot = { ...snapshot };
    delete snapshot.plan;
    // 服务重建后的新代次没有旧计划的恢复证据，不能继续把旧浏览器缓存当作当前任务。
    if (current && snapshot.remotePlanEpoch && current.remotePlanEpoch !== snapshot.remotePlanEpoch)
      Object.assign(snapshot, { plan: undefined, remotePlanRevision: undefined });
  }
  const withImages = (turn: any) => {
    if (!current?.items?.some((item: any) => item.remoteImages?.length) && !snapshot.items?.some((item: any) => item.remoteImages?.length)) return turn;
    const previousImages = new Map<any, any>((current?.items || []).map((item: any) => [item.id, item]));
    const snapshotImages = new Map<any, any>((snapshot.items || []).map((item: any) => [item.id, item]));
    return {
      ...turn,
      items: (turn.items || []).map((item: any) =>
        mergeRemoteImageProjection(previousImages.get(item.id), snapshotImages.get(item.id), item, mediaReadVersion),
      ),
    };
  };
  const contextItems: any = (snapshot.items || []).filter((item: any) => item.remoteHistoryContext);
  if (contextItems.length) snapshot = { ...snapshot, items: snapshot.items.filter((item: any) => !item.remoteHistoryContext) };
  // 跨页补投影的轮次开头和压缩输入不能充当当前页的定位点。
  const snapshotAnchor: any = snapshot.items?.find((item: any) => !item.remoteCompactionInput && !item.remoteHistoryContext)?.id || null;
  if (snapshot._nativeUserId && snapshot.itemsComplete === true) {
    // Claude 每页提供完整轮次；不能套用 Codex 增量“保留所有新条目”的规则，否则正式正文到达后仍留下旧终端预览。
    // 读取开始后收到的正式通知优先；同一正文基线内只合并可延长的临时气泡，不混合两份正式内容。
    const authoritative: any = current && (stateTurnVersions.get(snapshot.id) || 0) > readVersion ? current : snapshot;
    const isPreview = (item: any) => item._nativePreview === true || (typeof item.id === "string" && item.id.startsWith("native-live-"));
    const items: any = (authoritative.items || []).filter((item: any) => !isPreview(item));
    if (authoritative === snapshot && current) {
      // 读取旧完整轮次期间刚收到的压缩小事件只保护该条目，不用旧轮正文覆盖此次读到的新消息。
      for (const [i, live] of (current.items || []).entries()) {
        if (live.type !== "contextCompaction") continue;
        const at: any = items.findIndex((item: any) => item.id === live.id);
        if (at >= 0) items[at] = mergeItemProjection(live, items[at]);
        else if ((stateItemVersions.get(`${snapshot.id}:${live.id}`) || 0) > readVersion && i > 0) {
          const after: any = items.findIndex((item: any) => item.id === current.items[i - 1].id);
          if (after >= 0) items.splice(after + 1, 0, live);
        }
      }
    }
    const basis: any = authoritative._nativePreviewBasis;
    let preview: any = null;
    if (["inProgress", "pending", "unknown"].includes(authoritative.status) && !authoritative._nativeDone && /^[0-9a-f]{64}$/i.test(basis || "")) {
      for (const candidate of [authoritative, current]) {
        if (
          !candidate ||
          candidate._nativeUserId !== authoritative._nativeUserId ||
          candidate._process !== authoritative._process ||
          candidate._nativePreviewBasis !== basis
        )
          continue;
        const next: any = candidate.items?.find(
          (item: any) => item._nativePreview === true && item.id === `native-live-${authoritative._nativeUserId}` && typeof item.text === "string",
        );
        if (next && (!preview || next.text.replace(/\s/gu, "").startsWith(preview.text.replace(/\s/gu, "")))) preview = next;
      }
    }
    if (preview) items.push(preview);
    const previousItems: any = current ? new Map<any, any>((current.items || []).map((item: any) => [item.id, item])) : null;
    const withImg: any = withImages({
      ...authoritative,
      items,
      itemsCursorAnchor: items.find((item: any) => !item.remoteCompactionInput)?.id || snapshotAnchor,
    });
    const stableItems: any = previousItems ? preserveUnchangedHistoryItems(previousItems, withImg.items) : withImg.items;
    return enrichTurnTranscriptEvents(stableItems === withImg.items ? withImg : { ...withImg, items: stableItems }, stateTranscriptEvents);
  }
  if (!current)
    return enrichTurnTranscriptEvents(
      withImages({
        ...snapshot,
        items: [...contextItems, ...(snapshot.items || [])],
        itemsCursorAnchor: snapshotAnchor,
      }),
      stateTranscriptEvents,
    );
  // Antigravity 原生被动唤醒复用原终态末轮壳体；当非子代理视图且权威 passiveActiveTurnId 命中当前轮次时，
  // 赋予与常规 inProgress 轮次同等的流式防回退与缺失条目保留保护。
  const passiveStreaming: any = stateThread?.viewKind !== "subagent" && !!stateThread?.passiveActiveTurnId && stateThread.passiveActiveTurnId === snapshot.id;
  const streaming: any = (snapshot.status === "inProgress" && current.status === "inProgress") || passiveStreaming;
  const originalItems = new Map<any, any>((current.items || []).map((item: any) => [item.id, item]));
  const previous = new Map<any, any>(originalItems);
  let items: any = (snapshot.items || []).map((item: any) => {
    if (item.remotePendingInput && typeof item.clientId === "string") {
      const delivered: any = [...previous.values()].find(
        (previous: any) => previous.type === "userMessage" && !previous.remotePendingInput && previous.clientId === item.clientId,
      );
      if (delivered) item = delivered;
    }
    const live: any = previous.get(item.id),
      key = `${snapshot.id}:${item.id}`;
    previous.delete(item.id);
    if (!live) return item;
    // 旧缓存或迟到分页仍可能只含同 ID 的引导状态，不能退化已经恢复的正文。
    if (live.type === "userMessage" && item.type === "steered") return live;
    // 双层引导状态机单调不可逆：任一权威端已晋升（无 pendingSteering）的 userMessage 不得被旧快照退回 pendingSteering。
    if (live.type === "userMessage" && item.type === "userMessage") {
      if (!cached && item.pendingSteering !== true && live.pendingSteering === true) {
        const promoted: any = mergeItemProjection(live, item);
        if (promoted.pendingSteering === true) {
          const clean: any = { ...promoted };
          delete clean.pendingSteering;
          return clean;
        }
        return promoted;
      }
      if (!live.remotePendingInput && live.pendingSteering !== true && item.pendingSteering === true) {
        const clean: any = { ...item };
        delete clean.pendingSteering;
        item = clean;
      }
    }
    const newer = (stateItemVersions.get(key) || 0) > readVersion;
    const liveComplete: any = completedItem(live),
      snapshotComplete: any = completedItem(item);
    const liveTouched: any = stateItemVersions.has(key);
    // 仅纯静态旧缓存允许直接以服务端快照覆盖；若本地由实时 SSE 触达并已定稿或正在流式领先，
    // 禁止被校验期较慢的服务端快照回滚为 inProgress 或截断流式文本。
    if (cached && !newer && !(liveTouched && ((liveComplete && !snapshotComplete) || streaming))) return mergeItemProjection(live, item);
    if (liveComplete || snapshotComplete) {
      let keepLive: any = liveComplete && !snapshotComplete;
      if (liveComplete && snapshotComplete) {
        const comparable: any = Number.isFinite(live.completedAtMs) && Number.isFinite(item.completedAtMs);
        const snapshotTextLen: any =
          item.type === "agentMessage"
            ? String(item.text || "").length
            : item.type === "reasoning"
              ? (item.content || []).map((part: any) => String(part?.text ?? part ?? "")).join("").length
              : -1;
        const liveTextLen: any =
          live.type === "agentMessage"
            ? String(live.text || "").length
            : live.type === "reasoning"
              ? (live.content || []).map((part: any) => String(part?.text ?? part ?? "")).join("").length
              : -1;
        // 停止冷却期或本地转录重投影会对已 completed 的同 ID 文本/思考项补充更完整尾段内容；
        // 当本地在本次历史读取后未收到新更新（!newer）、双方时间戳不可比且服务端快照正文严格更长时，必须采纳更完整的服务端快照。
        const snapshotTextGrew: any = !newer && !comparable && liveTextLen >= 0 && snapshotTextLen > liveTextLen;
        keepLive =
          comparable && live.completedAtMs !== item.completedAtMs
            ? live.completedAtMs > item.completedAtMs
            : newer || (!comparable && !snapshotTextGrew && (stateItemVersions.has(key) || Number.isFinite(live.completedAtMs)));
      }
      statePartialItems.delete(key);
      // 完成记录的正文、分段、phase 和状态必须来自同一份权威内容。
      return keepLive ? mergeItemProjection(item, live) : mergeItemProjection(live, item);
    }
    if (live.type === "collabAgentToolCall" && item.type === "collabAgentToolCall") {
      statePartialItems.delete(key);
      // 子代理卡片合并统一经过 mergeItemProjection，避免无 ID 的迟到快照（含 active→active 路径）抹掉已绑定的 agentThreadId。
      return newer ? mergeItemProjection(item, live) : mergeItemProjection(live, item);
    }
    if (newer || (streaming && stateItemVersions.has(key))) {
      const merged: any = newer ? { ...item, ...live } : { ...live, ...item };
      if (Array.isArray(item.remoteImages) || Array.isArray(live.remoteImages))
        merged.remoteImages = [
          ...new Map<any, any>([...(item.remoteImages || []), ...(live.remoteImages || [])].map((image: any) => [image.source, image])).values(),
        ];
      if (Array.isArray(item.remoteVideos) || Array.isArray(live.remoteVideos))
        merged.remoteVideos = [
          ...new Map<any, any>([...(item.remoteVideos || []), ...(live.remoteVideos || [])].map((video: any) => [video.source, video])).values(),
        ];
      for (const field of ["text", "aggregatedOutput"])
        if (typeof item[field] === "string" || typeof live[field] === "string")
          merged[field] = mergeLiveText(item[field], live[field], statePartialItems.has(key), newer);
      for (const field of ["summary", "content"])
        if (live.type === "reasoning" && Array.isArray(item[field]) && Array.isArray(live[field])) {
          merged[field] = item[field].map((part: any, index: any) =>
            mergeLiveText(part?.text ?? part, live[field][index]?.text ?? live[field][index], statePartialItems.has(key), newer),
          );
          merged[field].push(...live[field].slice(item[field].length));
        }
      statePartialItems.delete(key);
      return merged;
    }
    statePartialItems.delete(key);
    return JSON.stringify(live) === JSON.stringify(item) ? live : item;
  });
  const pagination: any = { itemsCursorAnchor: snapshotAnchor || current.itemsCursorAnchor || null };
  const liveTurnCompleted: any =
    stateTurnVersions.has(snapshot.id) && ["completed", "failed", "interrupted"].includes(current.status) && snapshot.status === "inProgress";
  if (snapshot.itemsPageComplete === true && (older || snapshot.itemsComplete !== true)) {
    const pageIds = new Set<any>(items.map((item: any) => item.id)),
      currentItems: any = current.items || [];
    const pageAnchors = new Set<any>(items.filter((item: any) => !item.remoteCompactionInput && !item.remoteHistoryContext).map((item: any) => item.id));
    const overlap: any = currentItems.findIndex((item: any) => pageAnchors.has(item.id));
    const remaining: any = currentItems.filter((item: any) => !pageIds.has(item.id));
    let insertion: any = beforeId ? remaining.findIndex((item: any) => item.id === beforeId) : -1;
    if (insertion < 0 && overlap >= 0) insertion = currentItems.slice(0, overlap).filter((item: any) => !pageIds.has(item.id)).length;
    if (insertion < 0 && !older) insertion = remaining.findIndex((item: any) => (stateItemVersions.get(`${snapshot.id}:${item.id}`) || 0) > readVersion);
    if (insertion < 0) insertion = older ? 0 : remaining.length;
    items = [...remaining.slice(0, insertion), ...items, ...remaining.slice(insertion)];
    if (!older && overlap >= 0) {
      const earlierPrefix: any = current.itemsCursorAnchor && pageIds.has(current.itemsCursorAnchor) && snapshotAnchor !== current.itemsCursorAnchor;
      if (current.itemsComplete === true || (!earlierPrefix && current.itemsNextCursor)) {
        pagination.itemsComplete = current.itemsComplete;
        pagination.itemsNextCursor = current.itemsNextCursor;
        pagination.itemsView = current.itemsComplete ? "full" : "summary";
        pagination.itemsCursorAnchor = current.itemsCursorAnchor;
      }
    }
  } else {
    for (const item of previous.values()) {
      const key = `${snapshot.id}:${item.id}`;
      // 历史分页可能尚未落盘当前轮的实时条目，不能将缺失当作删除。
      if ((stateItemVersions.get(key) || 0) <= readVersion && !((streaming || liveTurnCompleted) && stateItemVersions.has(key))) continue;
      const index: any = current.items.findIndex((candidate: any) => candidate.id === item.id);
      const next: any = current.items.slice(index + 1).find((candidate: any) => items.some((item: any) => item.id === candidate.id));
      let insertion: any = next ? items.findIndex((item: any) => item.id === next.id) : items.length;
      if (!next && item.pendingSteering !== true) {
        while (insertion > 0 && items[insertion - 1]?.pendingSteering === true) insertion -= 1;
      }
      items.splice(insertion, 0, item);
    }
  }
  const newer: any = (stateTurnVersions.get(snapshot.id) || 0) > readVersion || liveTurnCompleted;
  const liveFields: any = Object.fromEntries(
    ["diff"].filter((field: any) => (stateTurnFieldVersions.get(`${snapshot.id}:${field}`) || 0) > readVersion).map((field: any) => [field, current[field]]),
  );
  if (livePlan) for (const field of ["plan", "remotePlanEpoch", "remotePlanRevision"]) liveFields[field] = current[field];
  const timing: any = Object.fromEntries(
    ["startedAt", "completedAt", "durationMs", "turnStartedAtMs", "turnCompletedAtMs"]
      .filter((field: any) => Number.isFinite(current[field]) && (newer || !Number.isFinite(snapshot[field])))
      .map((field: any) => [field, current[field]]),
  );
  if (contextItems.length) {
    const contextIds = new Set<any>(contextItems.map((item: any) => item.id));
    const loaded = new Map<any, any>(items.map((item: any) => [item.id, item]));
    // 早期历史页可能已有旧缓存副本；合并时保留服务端刚补齐的附件字段，
    // 不能因为上下文条目先被移出分页而退回没有文件芯片的旧对象。
    items = [
      ...contextItems.map((item: any) => {
        const merged: any = loaded.has(item.id) ? mergeItemProjection(loaded.get(item.id), item) : item;
        // 上下文条目即使已有旧缓存副本，也必须以本次历史返回的附件清单为准。
        return Array.isArray(item.fileAttachments) && item.fileAttachments.length ? { ...merged, fileAttachments: item.fileAttachments } : merged;
      }),
      ...items.filter((item: any) => !contextIds.has(item.id)),
    ];
  }
  const withImg: any = withImages({
    ...current,
    ...snapshot,
    ...pagination,
    ...timing,
    ...liveFields,
    items,
    ...(newer ? { status: current.status, error: current.error } : {}),
  });
  if (withImg.status !== "inProgress" && Array.isArray(withImg.items) && withImg.items.some((entry: any) => entry?.pendingSteering === true)) {
    withImg.items = withImg.items.map(clearPendingSteeringFlag);
  }
  const stableItems: any = preserveUnchangedHistoryItems(originalItems, withImg.items);
  const merged: any = enrichTurnTranscriptEvents(stableItems === withImg.items ? withImg : { ...withImg, items: stableItems }, stateTranscriptEvents);
  reconcileConfirmedInputOrder(merged, snapshot.items, state?.threadId || stateThread?.id || mainState?.selectedId);
  return merged;
}

export async function reloadThread(): Promise<any> {
  const mainPane: any = getMainConversationPane();
  if (!mainPane || getPageLeaving() || document.hidden || !mainPane.threadId || threadDeleted(mainPane.threadId)) return;
  clearTimeout(refreshTimer);
  setRefreshTimer(null);
  return mainPane.reloadThread();
}

export function retireMissingEphemeralTranscript(id?: any, error?: any): any {
  const mainState: any = readMainSessionState();
  if (
    id !== mainState.selectedId ||
    threadEphemeralState(id) !== true ||
    relatedSessionView?.kind === "side" ||
    relatedThreadViews.get(id)?.kind === "side" ||
    (mainState.thread?.id === id && mainState.thread.viewKind === "side") ||
    /thread not loaded:/i.test(error?.message || "")
  )
    return;
  // 原生已确认不存在：使同轮回包失效，并允许重新选择同一 ID 核对原生状态。
  const activeMainPane: any = getMainConversationPane();
  activeMainPane?.bumpBinding?.({ resetToken: false });
  resetMessages();
  activeMainPane?.setThread?.(null);
  threadDisplays.delete(threadDisplayKey(id));
  cancelPendingTranscriptPersist(id);
  transcriptCache.remove(session?.device.id, id);
  removeLiveThreadStore(privateInputScope(session), id);
  discardPersistentThreadDisplay(id);
  activeMainPane?.state?.turns?.clear?.();
  activeMainPane?.state?.transcriptEvents?.clear?.();
  setRecentHistoryPage(null);
  activeMainPane?.setHistoryState?.({
    cursor: null,
    initialized: false,
    checking: false,
    error: "此原生临时会话已关闭或不存在",
  });
  renderMessages();
}

export function scheduleHistoryLoad(visibleItems: any = false): any {
  const mainPane: any = getMainConversationPane();
  mainPane?.scheduleHistoryLoad?.(visibleItems);
}

// 供 shell.js 挂载主会话 createSessionPanel({ mode: "main" }) 使用的宿主回调集：
// 把主会话专属的编辑交接、顶栏标题、未读清除、队列联动与离线持久化接到共享 session-reader / session-model 管线。
export function createMainSessionPanelCallbacks({ ensureAntigravityCommandCatalog = null }: any = {}): any {
  return {
    onBeforeApplyHistoryPage({ result, threadId, latestPage, historyInitialized: initialized }: any) {
      return prepareMainHistoryEditHandoff({ result, threadId, latestPage, initialized });
    },
    getProtectedTurnIds() {
      const mainPane: any = getMainConversationPane();
      const id: any = mainPane?.threadId || null;
      if (!id || editingMessage?.threadId !== id || !editingMessage?.turnId || !isLocalMessageEditInFlight(id)) {
        return null;
      }
      const keys: any = [...mainPane.state.turns.keys()];
      const editIndex: any = keys.indexOf(editingMessage.turnId);
      if (editIndex < 0) return null;
      // 保留编辑提交确认前的原编辑轮及之后全部旧分支轮次，防止并发历史校准提前闪删旧分支。
      return new Set<any>(keys.slice(editIndex));
    },
    onEphemeral({ threadId }: any) {
      if (relatedSessionView?.threadId === threadId) setRelatedSessionView({ ...relatedSessionView, ephemeral: true });
      const view: any = normalizeRelatedView(relatedThreadViews.get(threadId), threadId);
      if (view) relatedThreadViews.set(threadId, { ...view, ephemeral: true });
      discardPersistentThreadDisplay(threadId);
    },
    onLatestPageSnapshot(pageData: any, result: any) {
      const mainPane: any = getMainConversationPane();
      const id: any = mainPane?.threadId || null;
      const plan: any = mainPane?.state?.sessionPlan ?? null;
      setRecentHistoryPage({
        turns: [...pageData].reverse(),
        transcriptEvents: result.transcriptEvents || [],
        olderCursor: result.nextCursor,
        followMessages: true,
        scrollTop: 0,
        ...(Array.isArray(result.turnIds) ? { knownTurnCount: result.turnIds.length } : result.nextCursor == null ? { knownTurnCount: pageData.length } : {}),
        ...(Array.isArray(plan) ? { sessionPlan: plan } : {}),
        ...(typeof result.ephemeral === "boolean"
          ? { ephemeral: result.ephemeral }
          : typeof threadEphemeralState(id) === "boolean"
            ? { ephemeral: threadEphemeralState(id) }
            : {}),
        ...(result.sideHistoryVersion === 1 ? { sideHistoryVersion: 1 } : {}),
      });
    },
    onBeforeRenderHistoryPage() {
      // 在首屏渲染与 syncLiveStore 前补齐非 messageEditHistory 后端的 editable 标记，防止首屏丢失编辑按钮。
      syncEditableMessageMetadata();
    },
    onAfterHistoryPage({ threadId, latestPage, wakeEditReceipt }: any) {
      rememberTranscript({ markFresh: latestPage, finishingHistoryRead: true });
      if (wakeEditReceipt) void resolvePending(wakeEditReceipt, true);
      const mainPane: any = getMainConversationPane();
      const currentThread: any = mainPane?.state?.thread || null;
      const passiveReadPending: any =
        latestPage &&
        currentThread?.id === threadId &&
        (mainPane?.state?.passiveReadPending === true || (typeof pendingPassiveReadThreadId === "string" && pendingPassiveReadThreadId === threadId)) &&
        !isActiveThread();
      if (passiveReadPending) {
        if (mainPane?.state) mainPane.state.passiveReadPending = false;
        setPendingPassiveReadThreadId(null);
        void markVisibleThreadRead(threadId).catch((error: any) => {
          if (error?.name !== "AbortError") notice(error.message, true);
        });
      } else if (
        latestPage &&
        sideThreadExpired(threadId) &&
        (currentThread?.hasUnreadTurn === true || getSidebar()?.unreadSideThreads?.some((item: any) => item.id === threadId))
      ) {
        void markVisibleThreadRead(threadId).catch((error: any) => {
          if (error?.name !== "AbortError") notice(error.message, true);
        });
      }
    },
    async onMissingThread(threadId: any, error: any, extra: any = null) {
      if (!isMissingThreadError(error, threadId)) return false;
      if (extra?.awaitHistory) {
        await extra.awaitHistory();
        if (!extra.isStillCurrent() || !isMissingThreadError(error, threadId)) return true;
      }
      await clearMissingThreadSelection(threadId).catch((expiredError: any) => {
        if (expiredError?.name !== "AbortError") notice(expiredError.message, true);
      });
      return true;
    },
    isRecoverySilent: () => Boolean(recoveryErrorSilenceDepth),
    onHistoryReadFailed(threadId: any, error: any, { itemsTurnId, initialized }: any) {
      if (!itemsTurnId && error?.code === 404) retireMissingEphemeralTranscript(threadId, error);
      if (initialized && error?.name !== "AbortError") notice(error.message, true);
    },
    onReconcileThread(latest: any, prevThread: any, snap: any) {
      if (snap.runtimeChanged) preserveBackgroundTaskSnapshot(latest, prevThread);
      const next: any = snap.fastChanged ? latest : reconcileRemoteFastPreference(latest, snap.fastVer);
      const mainPane: any = getMainConversationPane();
      // 若 /api/read/thread 返回滞后快照（早于在途 passiveSettled 状态事件），其 hasUnreadTurn 仍可能为旧的 false；
      // 须同时在 runtimeChanged 时保留 passiveReadPending，避免历史落位后漏交 markRead。
      if (mainPane?.state && mainPane.state.passiveReadPending === true && !(next.hasUnreadTurn === true || snap.runtimeChanged)) {
        mainPane.state.passiveReadPending = false;
      }
      return next;
    },
    onThreadReadCommitted(latest: any, { threadId, epoch, initialSelection }: any) {
      const mainPane: any = getMainConversationPane();
      mainPane?.setThreadReadState?.({ failed: false });
      rememberThreadDisplay();
      applyRelatedThreadMetadata(latest);
      refreshTranscriptEvents();
      syncEditableMessageMetadata();
      mainPane?.handleModelsUpdated?.();
      const titleNode: any = $("#thread-title");
      const pathNode: any = $("#thread-path");
      if (titleNode) titleNode.textContent = latest.viewKind === "subagent" ? latest.agentName || latest.title || "子代理" : latest.title;
      if (pathNode) pathNode.textContent = threadLocation(latest);
      if (!initialSelection) syncThreadHash(threadId);
      updateComposer();
      renderApprovals();
      if (
        initialSelection &&
        latest.backend === "antigravity" &&
        latest.viewKind !== "subagent" &&
        (typeof latest.nativeCapabilities?.goal !== "boolean" ||
          typeof latest.nativeCapabilities?.fork !== "boolean" ||
          typeof latest.nativeCapabilities?.forkHistory !== "boolean" ||
          typeof latest.nativeCapabilities?.side !== "boolean")
      ) {
        ensureAntigravityCommandCatalog?.();
      }
      // 用户要求（AGY-003）：非首次切换会话重载（如停止或轮次结束后并行拉取 `/api/read/history` 与 `/api/read/thread`）时，
      // 若历史先于详情返回，正文会以旧 `messageEditReady: false` / `editableMessage: null` 渲染并丢掉编辑按钮；
      // 详情提交并同步完 `editable` 元数据后，只要正文已初始化即调度重绘（renderMessageActions 签名未变时零 DOM 改动）。
      if (mainPane?.state?.historyInitialized) {
        scheduleMessages();
      }
      // 用户要求点击进入后立即清除侧栏未读；会话详情已确认后即可提交，
      // 若冷切在途被 reloadThread 接管同样按原契约立即补交 opened: true 已读。
      if (typeof pendingOpenReadVersion === "number" && pendingOpenReadVersion === epoch) {
        setPendingOpenReadVersion(null);
        if (!isActiveThread()) {
          if (mainPane?.state) mainPane.state.passiveReadPending = false;
          if (pendingPassiveReadThreadId === threadId) setPendingPassiveReadThreadId(null);
          void markVisibleThreadRead(threadId, { opened: true }).catch((error: any) => {
            if (error?.name !== "AbortError") notice(error.message, true);
          });
        }
      }
    },
    onThreadReadError(threadId: any, error: any, { initialSelection }: any) {
      const mainPane: any = getMainConversationPane();
      mainPane?.setThreadReadState?.({ failed: true });
      sessionTools?.updateContext?.();
      sessionMenu?.updateContext?.();
      if (error?.code === 404) retireMissingEphemeralTranscript(threadId, error);
      if (initialSelection) {
        if (!recoveryErrorSilenceDepth && error?.name !== "AbortError" && (error?.code === 404 || !currentThreadDisplay())) {
          notice(`会话设置读取失败，可点击刷新重试：${error.message}`, true);
        }
        return true;
      }
      return false;
    },
    onAfterThreadAndHistory(latest: any, { threadId, isCurrent }: any) {
      const mainPane: any = getMainConversationPane();
      const st: any = mainPane?.state;
      if (!st) return;
      if (
        isCurrent() &&
        !document.hidden &&
        st.historyInitialized &&
        !st.historyError &&
        !st.transcriptChecking &&
        !st.latestHistoryReadFailed &&
        latest?.id === threadId &&
        (st.passiveReadPending === true || pendingPassiveReadThreadId === threadId) &&
        !isActiveThread()
      ) {
        st.passiveReadPending = false;
        setPendingPassiveReadThreadId(null);
        void markVisibleThreadRead(threadId).catch((error: any) => {
          if (error?.name !== "AbortError") notice(error.message, true);
        });
      }
    },
    onEventApplied(event: any, params: any, { nativeError, ingestResult, editHandoff }: any, pane: any) {
      const id: any = pane.threadId;
      const curThread: any = pane.state.thread;
      const method: any = event?.method || "";
      if (method === "claude/history/updated") {
        if (params?.preview) {
          if (sending?.phase === "syncing") updateComposer();
          return null;
        }
        if (curThread?.id === id) {
          reconcileSentMessageDisplays(id, curThread.queuedMessages);
          rememberThreadDisplay(curThread);
        }
        if (editHandoff?.confirmedEditHandoff) {
          updateComposer();
          pane.renderMessages(true);
          if (!params?.metadataOnly) rememberTranscript();
          return { renderedSync: true };
        }
        if (!params?.metadataOnly) rememberTranscript();
        return null;
      }
      if (method === "remote/sidebarChanged") {
        if (relatedSessionView?.kind === "side" && typeof params?.title === "string") {
          scheduleReload();
        }
        return null;
      }
      if (method === "remote/sideIdleReleased") {
        // 持久侧边的延迟重载已由 session-model 的 scheduleReloadIfVisible 统一调度，此处不重复排队。
        return null;
      }
      if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
        rememberThreadDisplay({ id, goal: pane.state.notifiedGoal });
      }
      if (method === "thread/tokenUsage/updated") {
        const display: any = currentThreadDisplay();
        rememberThreadDisplay({ ...display, id, tokenUsage: params.tokenUsage }, { persist: !!curThread || !!display?.model });
      }
      if (method === "thread/name/updated" && typeof params?.name === "string") {
        const title: any = typeof document === "undefined" ? null : document.getElementById("thread-title");
        if (title) title.textContent = curThread?.viewKind === "subagent" ? curThread.agentName || params.name : params.name;
        rememberThreadDisplay({ id, title: params.name });
      }
      if (["thread/readState/updated", "thread/readState/changed"].includes(method) && curThread?.viewKind === "side") {
        renderSidebar();
      }
      if (
        method === "thread/settings/updated" &&
        (typeof params?.model === "string" ||
          typeof params?.reasoningEffort === "string" ||
          typeof params?.nativeCapabilities?.fork === "boolean" ||
          typeof params?.nativeCapabilities?.forkHistory === "boolean" ||
          typeof params?.nativeCapabilities?.side === "boolean")
      ) {
        rememberThreadDisplay();
        if (
          (typeof params?.nativeCapabilities?.fork === "boolean" || typeof params?.nativeCapabilities?.forkHistory === "boolean") &&
          pane.state?.historyInitialized
        ) {
          scheduleMessages();
        }
        if (typeof params?.nativeCapabilities?.side === "boolean") {
          sessionTools?.updateContext?.();
          sessionMenu?.updateContext?.();
        }
      }
      if (method === "thread/status/changed") {
        const raw: any = params?.status?.status || params?.status;
        const statusType: any = typeof raw === "string" ? raw : raw?.type;
        const becomingIdle: any = ["idle", "completed", "failed", "interrupted"].includes(statusType);
        if (Object.hasOwn(params || {}, "passiveActiveTurnId")) {
          const passiveTurnId: any = typeof params.passiveActiveTurnId === "string" && params.passiveActiveTurnId ? params.passiveActiveTurnId : null;
          if (passiveTurnId) {
            syncEditableMessageMetadata();
            setPendingPassiveReadThreadId(null);
            if (!pane.state.historyInitialized || !pane.state.turns.has(passiveTurnId)) {
              scheduleReload();
            }
          }
        }
        if (curThread?.viewKind === "side" && becomingIdle && params?.passiveSettled === true) {
          renderSidebar();
        }
        if (!["active", "inProgress", "running", "pending"].includes(statusType)) {
          scheduleReload();
          if (params?.passiveSettled === true && becomingIdle) {
            if (!curThread || !pane.state.historyInitialized || pane.state.historyError || pane.state.transcriptChecking) {
              setPendingPassiveReadThreadId(id);
              if (pane.state) pane.state.passiveReadPending = true;
            }
            void markVisibleThreadRead().catch((error: any) => {
              if (error?.name !== "AbortError") notice(error.message, true);
            });
          }
        }
      }
      if (method === "turn/started") {
        const isLate: any =
          curThread?.lastTurnOutcome?.turnId === params?.turn?.id && ["completed", "failed", "interrupted"].includes(curThread?.lastTurnOutcome?.status);
        if (!isLate) {
          rememberThreadDisplay({ id, lastTurnOutcome: null });
          syncEditableMessageMetadata();
          renderSidebar();
        }
        // AGY 的手动压缩 turn/started 只含真实压缩项；开始所需正文已齐，不为该轮再触发整页下载。
        if (!(params?.turn?.items?.length === 1 && params.turn.items[0]?.type === "contextCompaction")) {
          scheduleReload(params?.turn?.id && !params.turn.items?.length ? { threadId: id, turnId: params.turn.id } : null);
        }
      }
      if (method === "turn/completed") {
        if (curThread) {
          rememberThreadDisplay({ id, lastTurnOutcome: curThread.lastTurnOutcome });
          if (curThread.viewKind === "side") renderSidebar();
        }
        rememberTranscript();
        scheduleReload();
      }
      if (nativeError?.terminal && curThread) {
        rememberThreadDisplay({ id, lastTurnOutcome: curThread.lastTurnOutcome });
      }
      const turnId: any = params?.turnId || params?.turn?.id;
      if (turnId && !pane.state.turns.has(turnId) && !ingestResult?.ingested && !pane.state.historyInitialized && !pane.state.historyAutoFailed) {
        scheduleReload();
      }
      if (turnId && pane.state.turns.has(turnId) && sending?.phase === "syncing") {
        updateComposer();
      }
      if (editHandoff?.matchedEditItem) {
        const handoff: any = applyAcceptedMessageEdit({
          threadId: id,
          turnId: editHandoff.matchedEditPayload?.turnId || editingMessage?.turnId || null,
          messageId: editHandoff.matchedEditPayload?.messageId || editingMessage?.messageId || null,
          prompt: editHandoff.matchedEditPayload?.prompt || editingMessage?.text || "",
          quotes: editHandoff.matchedEditPayload?.quotes ?? editingMessage?.quotes ?? null,
          clientUserMessageId: editHandoff.activeEditClientId,
          originalAttachments: editingMessage?.threadId === id ? editingMessage.preservedAttachments : null,
          result: {
            ok: true,
            confirmed: true,
            deliveryState: "accepted",
            threadId: id,
            turnId,
            clientUserMessageId: editHandoff.activeEditClientId,
            item: editHandoff.matchedEditItem,
          },
        });
        if (handoff?.needsFullSelect) {
          void selectThread(id, { closeSidebar: false, force: true }).catch((error: any) => {
            if (error?.name !== "AbortError") notice(error.message, true);
          });
          return { renderedSync: true };
        }
        if (handoff?.rendered) return { renderedSync: true };
      }
      return null;
    },
    onUpdateContextUsage: () => {
      updateContextUsage();
    },
    onQueueSnapshotApplied({ threadId, edits, editReadinessChanged }: any) {
      reconcileQueuedEditRecovery(threadId, edits);
      if (editReadinessChanged) {
        syncEditableMessageMetadata();
      }
      return null;
    },
    onQueueRemovedReload: () => {
      scheduleReload();
    },
    onQueueReloadError: (error: any, prefix: any) => {
      if (error?.name !== "AbortError") notice(prefix ? `${prefix}：${error.message}` : error.message, true);
    },
    onReceiptSettled(receiptEvent: any, pane: any) {
      if (receiptEvent?.kind === "queue_completed" && pendingSteer?.threadId === pane.threadId && pendingSteer.messageId === receiptEvent.payload?.messageId) {
        setPendingSteer(null);
        renderMessages();
      }
    },
    onForceSelectThread: (id: any) => selectThread(id, { closeSidebar: false, force: true }),
    onRequestsChanged(_event: any, _params: any, detail: any, pane: any) {
      renderApprovals();
      updateComposer();
      if (!detail?.snapshot && !detail?.resolved) {
        scheduleReload();
      } else if (detail?.snapshot && detail?.hadBlockingRequests && (pane.state.thread?.requests?.length || 0) === 0 && !isActiveThread()) {
        scheduleReload();
      }
    },
    onAsyncQuestionsChanged(_params: any, detail: any) {
      renderApprovals();
      updateComposer();
      if (detail?.removedAsyncQuestion) scheduleReload();
    },
    onScheduledMessagesChanged(params: any) {
      void reloadScheduledMessages(params?.threadId);
    },
    onReverted(packet: any, pane: any) {
      if (packet?.localEditInFlight) return true;
      if (packet?.revertEcho?.matched) {
        // 本次本地编辑的 remote/threadReverted 回声晚于 HTTP 200 / 原生确认到达：
        // 已一次性消费回声凭证，绝不触发 selectThread 清屏，仅静默补拉保持元数据对齐。
        scheduleReload();
        return true;
      }
      const eventThreadId: any = pane.threadId;
      const editQuotes: any = Array.isArray(editingMessage?.quotes) ? editingMessage.quotes : [];
      const origQuotes: any = Array.isArray(editingMessage?.originalQuotes) ? editingMessage.originalQuotes : [];
      const editQuotesChanged = JSON.stringify(editQuotes) !== JSON.stringify(origQuotes);
      if (
        editingMessage?.threadId === eventThreadId &&
        (editingMessage.text !== editingMessage.originalText || editQuotesChanged) &&
        (editingMessage.text.trim() || editQuotes.length > 0)
      ) {
        const unsavedText: any = editingMessage.text;
        const unsavedQuotes: any = editQuotes.map((entry: any) => ({ ...entry }));
        setEditingMessage(null);
        void recoverFailedInput({
          id: `reverted-edit-${randomId()}`,
          action: "editMessage",
          deviceId: session?.device.id,
          payload: {
            threadId: eventThreadId,
            prompt: unsavedText,
            ...(unsavedQuotes.length ? { quotes: unsavedQuotes } : {}),
          },
          draft: { text: unsavedText, skills: [], attachments: [], quotes: unsavedQuotes, goalMode: null },
        }).catch(() => {});
        notice("其他端已回退该会话，你未提交的编辑内容已保留。", true);
      }
      if (eventThreadId) {
        void selectThread(eventThreadId, { closeSidebar: false, force: true }).catch((error: any) => {
          if (error?.name !== "AbortError") notice(error.message, true);
        });
      }
      return true;
    },
    onBusReload: () => {
      scheduleReload();
    },
    onBusResync: (params: any) => {
      if (typeof params?.threadId === "string" && params.threadId) scheduleReload();
    },
    onRelatedThreadsChanged: () => {
      scheduleReload();
    },
    renderPlaceholder: () => historyPlaceholder(),
  };
}
