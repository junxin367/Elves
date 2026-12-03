// 会话切换：选择会话、新建会话、显示欢迎页，判断所选会话是否读取完整；读取版本与地址栏同步等状态在 selection-state.js。

import { clearComposerAttachments } from "../../attachments.js";
import { preserveBackgroundTaskSnapshot } from "../../background-tasks.js";
import { $ } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import { syncReceiptSelection } from "./receipt-registry.js";
import { closePopup } from "../../ui/popup.js";
import { setSelectValue } from "../../ui/select.js";
import {
  loadSidebar, reloadThread, renderApprovals, renderMessages, renderSidebar, scheduleMessages,
  updateComposer
} from "../../core/actions.js";
import { rebindMainSession, updateMainSessionThread } from "../../core/main-session-bridge.js";
import { getMainConversationPane } from "../../core/pane-registry.js";
import {
  connected, creating, pageLeaving, selectedId, selectionVersion, session, sidebar, thread, turns
} from "../../core/state.js";
import { readCache, transcriptCache } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { api } from "../api.js";
import { mergeBlockingRequestsRead } from "../approval-requests.js";
import {
  blockingRequestState, notifiedQuestions, questionVersion, replaceAsyncQuestions,
  setNotifiedQuestions
} from "../approval-state.js";
import { renderModelMenu } from "../composer/composer-menus.js";
import {
  assignCreationBackend, creationInstanceId, setCreationInstanceId, setCreationProject
} from "../composer/creation-state.js";
import { restoreDraft, restoreQueuedMessageEdit } from "../composer/draft-restore.js";
import { draftKey, rememberDraft } from "../composer/drafts.js";
import { reconcileRemoteFastPreference } from "../composer/model-catalog.js";
import { resetComposerOptions } from "../composer/new-chat.js";
import { fastModeVersion } from "../composer/options-state.js";
import { focusPromptEnd, requestPromptEndFocus, syncRequestedPromptEndFocus } from "../composer/prompt-editor.js";
import { renderSelectedSkills } from "../composer/selected-skills.js";
import { setSelectedSkills } from "../composer/skill-catalog.js";
import { setSelectedScheduledAt } from "../composer/scheduled-state.js";
import { reloadScheduledMessages } from "../composer/scheduled-message.js";
import { ensureAntigravityCommandCatalog } from "../composer/skills.js";
import { compactionVersion, currentCompaction, normalizeCompaction, reconcileCompaction } from "./compaction.js";
import {
  notifiedPassiveStartedAtMs, notifiedPassiveTurnId, notifiedStatus, notifiedTokenUsage,
  setNotifiedTokenUsage, setPendingOpenReadVersion, statusVersion, tokenUsageVersion
} from "./event-sync.js";
import {
  clearThreadInlineError, historyController, historyError, historyInitialized, historyLoading,
  historyLoadingOlder, historyLoadingTurnId, historyRequest, latestHistoryReadFailed,
  messageVersion, setHistoryCursor, setHistoryInitialized, setRecentHistoryPage,
  setTranscriptChecking, threadRequest, transcriptChecking
} from "./history-state.js";
import { restoreTranscript } from "./history-view.js";
import { historyPlaceholder, loadHistory, retireMissingEphemeralTranscript } from "./history.js";
import { getLiveThreadStore, liveThreadMatchesFingerprint, removeLiveThreadStore } from "./live-store.js";
import {
  relatedReturnTranscript, relatedSelectionVersion, selectedThreadProjectId, selectionController,
  setRelatedReturnTranscript, setRelatedSelectionVersion, setSelectionController,
  setSuppressAutomaticNewChat, setThreadReadFailed, setThreadReadVersion, syncNewChatHash,
  syncThreadHash, threadReadFailed, threadReadVersion, welcomeNode
} from "./selection-state.js";
import { refreshTranscriptEvents, replaceTranscriptEvents, transcriptEvents } from "./transcript-events.js";
import { rememberTranscript, resetMessages } from "./transcript.js";
import { goalVersion, notifiedGoal, setNotifiedGoal, setSelectedGoal, stopGoalLiveTimer } from "../goal/state.js";
import { cancelMessageEdit } from "../messages/message-edit.js";
import { markVisibleThreadRead } from "../messages/user-content.js";
import { applyQueueRead } from "../queue/queue.js";
import { settleSentMessageDisplays } from "../queue/sent-display.js";
import {
  notifiedQueue, notifiedQueueEdits, queueSnapshotVersion, queueVersion, setEditingQueuedMessage,
  setPendingSteer, syncEditableMessageMetadata
} from "../queue/state.js";
import {
  antigravityThreadId, backendAvailable, claudeThreadId, isActiveThread, normalizeRelatedView,
  privateInputScope, validRelatedThreadId
} from "../session/capabilities.js";
import { recoveryErrorSilenceDepth, stream, streamBackoff, streamRetry } from "../session/connection-state.js";
import { setConnection } from "../session/connection.js";
import { newChatBackendOptions, threadLocation } from "../session/instances.js";
import {
  relatedMenuTimer, relatedNavigationOwner, relatedSessionView, setRelatedBackPending,
  setRelatedMenuTimer, setRelatedSessionView, sideCreationHistoryKey, sideCreationView
} from "../session/related-state.js";
import {
  animateRelatedSessionExit, applyRelatedThreadMetadata, clearMissingThreadSelection,
  dismissSideCreation, finishRelatedSessionExit, isMissingThreadError, prepareRelatedSessionExit,
  relatedViewForThread, sideThreadExpired, syncRelatedSessionLayout
} from "../session/related.js";
import { requestSideComposerFocus, syncRequestedSideInput } from "../session/side-panel.js";
import {
  cachedReadingPosition, currentThreadDisplay, discardPersistentThreadDisplay, optionalCachedRead,
  persistentThreadDisplayAllowed, readScope, rememberReadingPosition, threadEphemeralState
} from "../session/thread-cache.js";
import { rememberThreadDisplay, renderOutcomeMarker } from "../session/thread-display.js";
import { closeMobileSidebar, messagesWidthAnchor, sessionMenu, sessionTools } from "../shell-state.js";
import { threadDeleted } from "../sidebar/deletion-state.js";
import { applyThreadDeletion } from "../sidebar/thread-deletion.js";

export async function startNewChat(projectId, { focus = true, closeSidebar = true } = {}) {
  if (relatedSessionView) return;
  setSuppressAutomaticNewChat(false);
  cancelMessageEdit({ focus: false });
  if (!session || session.readOnly) return;
  if (closeSidebar) closeMobileSidebar({ focus: false });
  if (projectId === undefined && selectedId && !sidebar) {
    const version = selectionVersion, id = selectedId, deviceId = session.device.id;
    try { await loadSidebar(); } catch {}
    if (version !== selectionVersion || selectedId !== id || session?.device.id !== deviceId
        || session.readOnly || !connected) return;
  }
  const project = projectId === undefined ? selectedThreadProjectId() : projectId;
  closePopup();
  if (selectedId || creating) { rememberDraft(); rememberTranscript({ retainView: true }); }
  if (selectedId && typeof clearThreadInlineError === "function") clearThreadInlineError(selectedId);
  resetMessages();
  if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.invalidate();
  setEditingQueuedMessage(null);
  setSelectValue($("#project-select"), project);
  rebindMainSession({ threadId: null, creating: true });
  setHistoryCursor(null); setHistoryInitialized(false); transcriptEvents.clear();
  setRelatedSessionView(null); setRelatedReturnTranscript(null); sessionMenu?.close(); syncRelatedSessionLayout();
  setCreationProject($("#project-select").value); setNotifiedTokenUsage(null); setThreadReadVersion(threadReadVersion + 1);
  const instance = newChatBackendOptions().find(value => value.value === creationInstanceId) || newChatBackendOptions()[0];
  setCreationInstanceId(instance?.value || "codex:local"); assignCreationBackend(instance?.backend || "codex");
  syncReceiptSelection(); renderMessages();
  if ($("#new-chat-backend")) setSelectValue($("#new-chat-backend"), creationInstanceId);
  setConnection(backendAvailable() && stream?.readyState === EventSource.OPEN);
  syncNewChatHash();
  sessionTools?.updateContext();
  restoreDraft(draftKey()); resetComposerOptions(); renderApprovals();
  $("#thread-title").textContent = "新建会话"; $("#thread-path").textContent = "在本机创建会话";
  $("#project-select-slot").hidden = false;
  if (typeof renderOutcomeMarker === "function") renderOutcomeMarker(null);
  renderSidebar(); updateComposer();
  rememberReadingPosition();
  // 与切已有会话共用跨端焦点策略：PC 空框自动聚焦、有草稿置末尾，Android 与纯触屏空框不误唤起软键盘。
  if (focus) focusPromptEnd($("#prompt"), { allowEmpty: true });
}
export function canSelectRelatedView(view, id) {
  if (!view) return true;
  const isClaudeTarget = claudeThreadId(id);
  const isAgyTarget = antigravityThreadId(id);
  if (view.kind === "side") {
    return !isClaudeTarget && !isAgyTarget && session?.capabilities?.serviceSideThreads === true;
  }
  if (isClaudeTarget || isAgyTarget) {
    // 刷新或从新建页/其他会话回退到 Claude/AGY 子代理时，当前 thread 可能尚未加载或属于旧会话；
    // 已加载目标子代理或其主会话时按其 capabilities.subagents 判定，否则按会话级后端能力放行并交由 /api/read/thread 核验。
    if (thread && (thread.id === id || thread.id === view.parentThreadId || thread.id === view.openedFromThreadId))
      return thread.capabilities?.subagents === true;
    return isClaudeTarget
      ? session?.capabilities?.claudeSessions === true
      : session?.capabilities?.antigravitySessions === true;
  }
  return session?.capabilities?.serviceSubagents === true;
}
export async function selectThread(id, { closeSidebar = true, force = false, relatedView = undefined, replaceHistory = false,
  initialThread = null, preparedView = false, onViewReady = null, focusSideInput = false } = {}) {
  if (!validRelatedThreadId(id) || !session) return;
  const switchedThread = selectedId !== id || creating;
  setSuppressAutomaticNewChat(false);
  const nextRelatedView = relatedView === undefined ? relatedViewForThread(id) : normalizeRelatedView(relatedView, id);
  const focusRelatedInput = focusSideInput && nextRelatedView?.kind === "side";
  if (nextRelatedView && !canSelectRelatedView(nextRelatedView, id)) {
    const parent = nextRelatedView.openedFromThreadId || nextRelatedView.parentThreadId;
    if (validRelatedThreadId(parent) && parent !== id)
      return selectThread(parent, { closeSidebar, force, relatedView: null, replaceHistory: true });
    return showWelcome();
  }
  const currentRelatedView = normalizeRelatedView(relatedSessionView, selectedId);
  const menuHeld = sessionMenu?.isOpen?.() || sessionMenu?.isSuspended?.();
  const returningToParent = !!(menuHeld && !nextRelatedView && currentRelatedView?.kind === "side"
    && (currentRelatedView.openedFromThreadId === id || currentRelatedView.parentThreadId === id));
  const initialSide = !force && nextRelatedView?.kind === "side" && initialThread?.id === id
    && initialThread.viewKind === "side" && initialThread.sideHistoryVersion === 1
    && initialThread.parentThreadId === (nextRelatedView.parentThreadId || nextRelatedView.openedFromThreadId)
    ? initialThread : null;
  if (threadDeleted(id)) {
    const relatedParentDeleted = !!(currentRelatedView
      && (currentRelatedView.openedFromThreadId === id || currentRelatedView.parentThreadId === id));
    if (!selectedId || selectedId === id) {
      applyThreadDeletion(id);
    } else if (relatedParentDeleted) {
      // 从只读子智能体/侧边整页返回已被删除的父会话时，主动退出关联视图回欢迎页，避免停留在孤立子视图。
      applyThreadDeletion(id);
      stopGoalLiveTimer();
      showWelcome({ clearHash: true });
    }
    return;
  }
  if (sideCreationView && !preparedView && id !== sideCreationView.record.parentThreadId) {
    const view = sideCreationView;
    dismissSideCreation({ canceled: true });
    const route = history.state?.[sideCreationHistoryKey];
    if (route?.owner === relatedNavigationOwner && route.requestId === view.record.id) {
      const state = { ...history.state }; delete state[sideCreationHistoryKey];
      history.replaceState(state, "", location.href);
    }
  }
  const exitTransition = normalizeRelatedView(relatedSessionView, selectedId) && id !== selectedId
    ? prepareRelatedSessionExit() : (finishRelatedSessionExit(), null);
  if (!force && selectedId === id && !creating
      && JSON.stringify(nextRelatedView) === JSON.stringify(normalizeRelatedView(relatedSessionView, id))
      && (thread?.id === id || historyInitialized || selectionController || historyLoading)) {
    if (focusRelatedInput) requestSideComposerFocus(id);
    setRelatedSessionView(nextRelatedView);
    syncRelatedSessionLayout(); syncThreadHash(id, { replace: replaceHistory });
    if (closeSidebar) { closePopup(); closeMobileSidebar(); }
    if (returningToParent && sessionMenu?.isSuspended()) sessionMenu.resume();
    const activeMainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
    if (selectedThreadReadIncomplete() && !selectionController && !threadRequest && !historyRequest
        && !activeMainPane?.hasInFlightRead?.())
      await reloadThread();
    if (focusRelatedInput) syncRequestedSideInput();
    // 用户要求当前会话再次点击也能立即清除蓝点；同一会话的快速路径不会重新读取详情，
    // 因此这里必须复用已读提交，不能只依赖首次切换会话的异步流程。
    if (!isActiveThread())
      void markVisibleThreadRead(id, { opened: true }).catch(error => notice(error.message, true));
    return;
  }
  // 仅在真正切换会话或视图时推进 relatedSelectionVersion，避免退出动画期间再次点击同会话误取消已预发的 /api/read/thread。
  const navigationVersion = setRelatedSelectionVersion(relatedSelectionVersion + 1);
  stopGoalLiveTimer();
  cancelMessageEdit({ focus: false });
  if (closeSidebar) closePopup();
  rememberDraft();
  if (!force) rememberTranscript({ retainView: true, deferPersist: true,
    retainRelatedParent: !!nextRelatedView
      && selectedId === (nextRelatedView.openedFromThreadId || nextRelatedView.parentThreadId) });
  else if (typeof removeLiveThreadStore === "function") removeLiveThreadStore(privateInputScope(session), id);
  if (relatedReturnTranscript && id !== relatedReturnTranscript.threadId
      && (nextRelatedView?.openedFromThreadId || nextRelatedView?.parentThreadId) !== relatedReturnTranscript.threadId)
    setRelatedReturnTranscript(null);
  setRelatedBackPending(!!exitTransition);
  if (!returningToParent && nextRelatedView?.kind !== "side") sessionMenu?.close();
  clearTimeout(relatedMenuTimer); setRelatedMenuTimer(null);
  if (selectedId && selectedId !== id && typeof clearThreadInlineError === "function") clearThreadInlineError(selectedId);
  resetMessages();
  if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.invalidate();
  setPendingSteer(null);
  setEditingQueuedMessage(null);
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  const binding = rebindMainSession({
    threadId: id,
    creating: false,
    initialThread: initialSide,
    relatedView: nextRelatedView
  });
  const version = binding.bindingEpoch;
  if (!mainPane) {
    turns.clear(); transcriptEvents.clear(); setHistoryCursor(null); setHistoryInitialized(false);
  }
  syncReceiptSelection();
  if (focusRelatedInput) requestSideComposerFocus(id);
  // 用户反馈切换会话后旧消息被补插、时序错乱：清空旧轮次后，之前已被原生接替的成功记录以本次读取的历史为准。
  settleSentMessageDisplays(id);
  setConnection(backendAvailable() && stream?.readyState === EventSource.OPEN);
  setRelatedSessionView(nextRelatedView);
  if (preparedView) $(".workspace")?.classList.add("related-session-prepared");
  syncRelatedSessionLayout();
  sessionTools?.updateContext();
  restoreDraft(id); resetComposerOptions(); restoreQueuedMessageEdit();
  setNotifiedTokenUsage(null); setNotifiedGoal(null);
  setNotifiedQuestions(null);
  let read = setThreadReadVersion(threadReadVersion + 1);
  if (!initialSide && typeof setPendingOpenReadVersion === "function") setPendingOpenReadVersion(version);
  const usageVersion = tokenUsageVersion, fastReadVersion = fastModeVersion,
    runtimeVersion = statusVersion, transcriptReadVersion = messageVersion,
    questionReadVersion = questionVersion,
    requestsReadVersion = blockingRequestState(id).generation,
    goalReadVersion = goalVersion, compactionReadVersion = compactionVersion, queueReadVersion = queueVersion;
  renderApprovals();
  $("#project-select-slot").hidden = true;
  $("#messages").replaceChildren();
  let cached = force || initialSide || preparedView ? null : restoreTranscript(id);
  const liveHit = cached?._fromLiveStore === true;
  const liveFresh = liveHit && cached._liveSyncState === "live";
  if (initialSide) {
    rememberThreadDisplay();
    if (typeof renderOutcomeMarker === "function") renderOutcomeMarker(thread);
    if (mainPane) {
      mainPane.state.sideHistoryVersion = 1;
      mainPane.setHistoryState({ initialized: true, checking: false, error: "" });
    } else {
      setHistoryInitialized(true); setTranscriptChecking(false);
    }
    setRecentHistoryPage({ turns: [], transcriptEvents: [], historyCursor: null,
      followMessages: true, scrollTop: 0, sideHistoryVersion: 1 });
    mergeBlockingRequestsRead(id, thread, requestsReadVersion);
    applyQueueRead(id, thread, queueReadVersion);
    reconcileCompaction(id, thread.compaction);
    if (mainPane) mainPane.syncLiveStore({ markFresh: true, broadcast: true });
    renderMessages();
  } else if (!cached) $("#messages").replaceChildren(historyPlaceholder());
  const hadCachedDisplay = !!currentThreadDisplay();
  const readDisplay = !hadCachedDisplay && nextRelatedView?.kind !== "side";
  // 用户明确要求：首次阅读会话（含重启/刷新后首次打开）在线时直接从「加载中」过渡到服务端最新内容，
  // 不先闪现 IndexedDB 里的旧轮次；仅首次冷启动 SSE 正常握手（非错误重连退避）视作在线态，明确离线或断连退避时回退持久化快照。
  const inErrorBackoff = (typeof streamRetry !== "undefined" && streamRetry != null)
    || (typeof streamBackoff === "number" && streamBackoff > 1000);
  const streamConnecting = typeof EventSource !== "undefined"
    && stream?.readyState === EventSource.CONNECTING && !inErrorBackoff;
  const offlineFallback = (typeof navigator !== "undefined" && navigator.onLine === false)
    || (!connected && !streamConnecting);
  const readTranscript = !force && !initialSide && !preparedView && !cached && offlineFallback;
  const summary = [...(sidebar?.recent || []), ...(sidebar?.pinnedThreads || []),
    ...(sidebar?.projects || []).flatMap(project => project.threads || [])].find(item => item.id === id);
  // 首次点击尚未缓存详情的会话（例如新发现的 Antigravity 会话）时，立即用侧栏摘要补齐 instanceId、backend 与 cwd，
  // 避免等待 /api/read/thread 返回前误判实例未启用、延迟加载模型目录或重复触发 open-in-targets。
  if (summary && !hadCachedDisplay) rememberThreadDisplay(summary, { persist: false });
  // 立即呈现侧栏高亮与顶栏摘要标题（不等待 50ms 磁盘缓存补读），满足点击后即时视觉反馈并消除误判未点击的二次重入。
  const applySelectionHeader = () => {
    $("#thread-title").textContent = initialSide?.title || relatedSessionView?.name || thread?.title || summary?.title || cached?.title || "正在打开会话";
    $("#thread-path").textContent = threadLocation(initialSide) || threadLocation(thread) || threadLocation(summary) || threadLocation(cached) || "正在读取会话设置…";
    if (typeof renderOutcomeMarker === "function")
      renderOutcomeMarker(initialSide || currentThreadDisplay() || summary || cached || null);
  };
  applySelectionHeader();
  renderSidebar();
  // 在线切会话时先于 updateComposer / scheduledMessages 等辅助读取发起核心 /api/read/history 与 /api/read/thread，
  // 确保主干数据优先占领浏览器连接槽位，且不被 50ms 磁盘读与退出动画延后首包 RTT。
  let latest = null, controller = null, threadReadPromise = null, mainReadPromise = null;
  const startCoreReads = () => {
    if (initialSide || pageLeaving || document.hidden) return;
    if (mainPane) {
      if (mainReadPromise) return;
      mainReadPromise = mainPane.reloadThread({
        skipInitialHistoryIfFresh: liveFresh,
        expectedEpoch: version,
        initialSelection: true
      });
      mainReadPromise.catch(() => {});
      return;
    }
    if (threadReadPromise && !controller?.signal?.aborted) return;
    const restarting = !!controller?.signal?.aborted;
    // 在首次延后启动（如离线回退分支）或预发请求因短时离线/切后台被中止后补发时，刷新 read 代次防被旧代次丢弃。
    if (restarting || read !== threadReadVersion) read = setThreadReadVersion(threadReadVersion + 1);
    // 命中多会话实时状态池（liveFresh）时已直接呈现最新内容，不再急发 /api/read/history；
    // 仍静默请求 /api/read/thread 核对占用、只读、未读与 historyFingerprint，仅在指纹不一致或标脏时补拉历史。
    if (!latest || restarting) latest = liveFresh ? Promise.resolve() : loadHistory(false, version);
    controller = new AbortController();
    setSelectionController(controller);
    threadReadPromise = api("/api/read/thread", { threadId: id }, undefined, controller.signal);
    threadReadPromise.catch(() => {});
  };
  const cancelPrestartedRead = () => {
    if (mainPane) {
      if (version === mainPane.bindingEpoch) mainPane.abortReads("切换会话");
      return;
    }
    if (controller && selectionController === controller) {
      controller.abort();
      setSelectionController(null);
    }
    if (typeof historyRequest !== "undefined" && historyRequest?.version === version
        && typeof historyController !== "undefined" && historyController) {
      historyController.abort();
    }
  };
  if (!readTranscript) startCoreReads();
  void reloadScheduledMessages(id, { onlyIfNeeded: true });
  updateComposer();
  if (closeSidebar) closeMobileSidebar();
  // 用户要求切换会话后有内容就从末尾续写；普通草稿与排队编辑都恢复完成后再定位，同会话刷新不重置选区。
  if (switchedThread) requestPromptEndFocus();
  let hydratedFromDisk = false;
  if ((readDisplay || readTranscript) && readScope && threadEphemeralState(id) !== true) {
    const owner = readScope;
    const [display, snapshot, view] = await optionalCachedRead(Promise.all([
      readDisplay ? readCache.get(owner, "thread", id) : null,
      readTranscript ? readCache.get(owner, "transcript", id) : null,
      readTranscript ? readCache.get(owner, "view", "last") : null
    ]), 50) || [];
    if (version !== selectionVersion || selectedId !== id || owner !== readScope || threadDeleted(id)) {
      cancelPrestartedRead();
      return;
    }
    if (display?.id === id && persistentThreadDisplayAllowed(id, display)) {
      rememberThreadDisplay({ ...reconcileRemoteFastPreference(display, fastReadVersion),
        ...(usageVersion !== tokenUsageVersion ? { tokenUsage: notifiedTokenUsage } : {}),
        ...(goalReadVersion !== goalVersion ? { goal: notifiedGoal } : {}),
        ...(queueReadVersion !== queueVersion && Array.isArray(notifiedQueue)
          ? { queuedMessages: notifiedQueue, queueSnapshotVersion } : {}) },
        { persist: usageVersion !== tokenUsageVersion });
      hydratedFromDisk = true;
    } else if (display && !persistentThreadDisplayAllowed(id, display))
      discardPersistentThreadDisplay(id);
    if (snapshot?.turns?.length && persistentThreadDisplayAllowed(id, snapshot)) {
      const mergedSnapshot = view?.threadId === id && typeof cachedReadingPosition === "function"
        ? { ...snapshot, ...cachedReadingPosition(snapshot, view) }
        : snapshot;
      transcriptCache.put(session.device.id, id, mergedSnapshot);
      cached = restoreTranscript(id);
      hydratedFromDisk = true;
    } else if (snapshot && !persistentThreadDisplayAllowed(id, snapshot)) {
      discardPersistentThreadDisplay(id);
    }
  }
  rememberReadingPosition();
  if (hydratedFromDisk) {
    applySelectionHeader();
    updateComposer();
  }
  if (exitTransition) {
    const scope = privateInputScope(session);
    await animateRelatedSessionExit(exitTransition);
    if (navigationVersion !== relatedSelectionVersion || version !== selectionVersion || selectedId !== id
        || scope !== privateInputScope(session) || threadDeleted(id)) {
      cancelPrestartedRead();
      return;
    }
  }
  syncThreadHash(id, { replace: replaceHistory });
  onViewReady?.();
  syncRequestedPromptEndFocus();
  if (focusRelatedInput) syncRequestedSideInput();
  if (returningToParent && sessionMenu?.isSuspended() && !relatedSessionView && selectedId === id) {
    sessionMenu.resume();
  }
  if (initialSide) return;
  if (pageLeaving || document.hidden) {
    cancelPrestartedRead();
    return;
  }
  startCoreReads();
  if (mainPane) {
    await mainReadPromise;
    return;
  }
  try {
    const result = await threadReadPromise;
    if (version !== selectionVersion || read !== threadReadVersion || selectedId !== id || threadDeleted(id)) return;
    if (runtimeVersion !== statusVersion) preserveBackgroundTaskSnapshot(result.thread, thread);
    else if (thread?.id === id && !Object.hasOwn(result.thread, "backgroundTaskItems")
        && Array.isArray(thread.backgroundTaskItems)) {
      result.thread.backgroundTaskItems = thread.backgroundTaskItems;
    }
    updateMainSessionThread(reconcileRemoteFastPreference(result.thread, fastReadVersion));
    if (thread?.id !== id) throw new Error("会话返回内容与当前会话不一致");
    setThreadReadFailed(false);
    applyRelatedThreadMetadata(thread);
    mergeBlockingRequestsRead(id, thread, requestsReadVersion);
    if (questionReadVersion !== questionVersion && notifiedQuestions)
      replaceAsyncQuestions(thread, notifiedQuestions);
    if (Array.isArray(thread.transcriptEvents))
      replaceTranscriptEvents(thread.transcriptEvents, transcriptReadVersion);
    refreshTranscriptEvents();
    if (!$("#model-settings").hidden) renderModelMenu();
    if (usageVersion !== tokenUsageVersion) thread.tokenUsage = notifiedTokenUsage;
    if (runtimeVersion !== statusVersion && notifiedStatus) {
      thread.status = notifiedStatus;
      const rawNotified = notifiedStatus?.status || notifiedStatus;
      const notifiedType = typeof rawNotified === "string" ? rawNotified : rawNotified?.type;
      if (typeof notifiedPassiveTurnId !== "undefined") {
        thread.passiveActiveTurnId = notifiedPassiveTurnId;
        thread.passiveStartedAtMs = notifiedPassiveStartedAtMs;
      }
      if ((typeof notifiedPassiveTurnId === "string" && notifiedPassiveTurnId)
          || ["active", "inProgress", "running"].includes(notifiedType)) {
        // 在途 /api/read/thread 返回的空闲旧快照不得复活被动唤醒或新轮次已撤下的编辑入口。
        thread.messageEditReady = false;
        thread.editableMessage = null;
      }
    }
    if (goalReadVersion !== goalVersion) thread.goal = notifiedGoal;
    applyQueueRead(id, thread, queueReadVersion);
    if (notifiedQueue) {
      thread.queuedMessages = notifiedQueue;
      if (notifiedQueueEdits) thread.queuedEdits = notifiedQueueEdits;
    }
    if (compactionReadVersion === compactionVersion) reconcileCompaction(id, thread.compaction);
    else thread.compaction = normalizeCompaction(currentCompaction(id));
    rememberThreadDisplay();
    if (typeof renderOutcomeMarker === "function") renderOutcomeMarker(thread);
    $("#thread-title").textContent = thread.viewKind === "subagent" ? thread.agentName || thread.title || "子代理" : thread.title;
    $("#thread-path").textContent = threadLocation(thread);
    syncEditableMessageMetadata();
    updateComposer(); renderApprovals();
    if (thread.backend === "antigravity" && thread.viewKind !== "subagent"
        && typeof thread.nativeCapabilities?.goal !== "boolean"
        && typeof ensureAntigravityCommandCatalog === "function") {
      ensureAntigravityCommandCatalog();
    }
    if (historyInitialized) scheduleMessages();
    if (liveFresh) {
      const currentLive = typeof getLiveThreadStore === "function"
        ? getLiveThreadStore(privateInputScope(session), id) : null;
      if (currentLive) currentLive.thread = thread;
      // 仅统计当前已展示轮次中位于 liveStore 末轮之后的新增真实轮次，
      // 避免用户在等待 /api/read/thread 期间上翻加载的更早历史页被误计入 knownTurnCount 导致假失配。
      const liveIds = currentLive?.turns ? [...currentLive.turns.keys()] : [];
      const lastLiveId = liveIds.at(-1) || null;
      const currentRealIds = [...turns.keys()].filter(turnId => !turnId.startsWith("remote-confirmed-turn:"));
      const lastLiveIndex = lastLiveId ? currentRealIds.indexOf(lastLiveId) : -1;
      const addedTurns = lastLiveIndex >= 0
        ? currentRealIds.slice(lastLiveIndex + 1).length
        : (currentLive ? currentRealIds.filter(turnId => !currentLive.turns?.has(turnId)).length : 0);
      const effectiveStore = currentLive ? {
        ...currentLive,
        turns,
        knownTurnCount: Number.isInteger(currentLive.knownTurnCount)
          ? currentLive.knownTurnCount + addedTurns : currentLive.knownTurnCount
      } : null;
      const matched = typeof liveThreadMatchesFingerprint === "function"
        ? liveThreadMatchesFingerprint(effectiveStore, result.thread) : null;
      if (matched !== true || currentLive?.syncState !== "live") {
        // 补拉前必须开启 transcriptChecking 并中止在途上翻旧页请求，
        // 确保 readHistoryPage 清理断层旧缓存并重设 nextCursor，不被过期分页结果覆盖。
        setTranscriptChecking(true);
        if (((typeof historyLoadingOlder === "boolean" && historyLoadingOlder)
            || (typeof historyLoadingTurnId !== "undefined" && historyLoadingTurnId != null))
            && typeof historyController !== "undefined") {
          historyController?.abort();
        }
        latest = loadHistory(false, version);
      }
    }
    // 用户要求点击进入后立即清除侧栏未读；会话详情已确认后即可提交，
    // 不等待最新历史读取结束，避免必须切换到其他会话才触发蓝点重绘。
    if (typeof setPendingOpenReadVersion === "function") setPendingOpenReadVersion(null);
    if (!isActiveThread())
      void markVisibleThreadRead(id, { opened: true }).catch(error => notice(error.message, true));
  } catch (error) {
    if (!controller.signal.aborted && version === selectionVersion && selectedId === id
        && isMissingThreadError(error, id)) {
      await clearMissingThreadSelection(id);
      return;
    }
    if (!controller.signal.aborted && version === selectionVersion && selectedId === id) {
      setThreadReadFailed(true);
      if (typeof sessionTools !== "undefined") sessionTools?.updateContext?.();
      if (error.code === 404) retireMissingEphemeralTranscript(id, error);
      if (!recoveryErrorSilenceDepth && (error.code === 404 || !currentThreadDisplay()))
        notice(`会话设置读取失败，可点击刷新重试：${error.message}`, true);
    }
  } finally {
    if (selectionController === controller) setSelectionController(null);
  }
  await latest;
}
export function showWelcome({ startNew = true, clearHash = false } = {}) {
  setRelatedSelectionVersion(relatedSelectionVersion + 1);
  finishRelatedSessionExit();
  setRelatedSessionView(null); setRelatedReturnTranscript(null); sessionMenu?.close(); syncRelatedSessionLayout();
  setPendingSteer(null);
  if (session && !session.readOnly && startNew) {
    setSuppressAutomaticNewChat(false);
    void startNewChat("", { focus: false, closeSidebar: false });
    return;
  }
  cancelMessageEdit({ focus: false });
  if (!clearHash) { rememberDraft(); rememberTranscript({ retainView: true }); }
  resetMessages();
  if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.invalidate();
  setEditingQueuedMessage(null);
  rebindMainSession({ threadId: null, creating: false });
  setThreadReadVersion(threadReadVersion + 1);
  setHistoryCursor(null); setHistoryInitialized(false); transcriptEvents.clear(); setNotifiedTokenUsage(null);
  syncReceiptSelection();
  if (clearHash) {
    const hash = new URLSearchParams(location.hash.slice(1));
    if (hash.has("thread")) {
      hash.delete("thread");
      history.replaceState(null, "", `${location.pathname}${location.search}${hash.size ? `#${hash}` : ""}`);
    }
  }
  sessionTools?.updateContext();
  $("#prompt").value = ""; setSelectedSkills([]); setSelectedGoal(null); setSelectedScheduledAt(null);
  clearComposerAttachments(); resetComposerOptions();
  void reloadScheduledMessages(null);
  $("#thread-title").textContent = "远程会话"; $("#thread-path").textContent = "";
  $("#project-select-slot").hidden = true;
  if (typeof renderOutcomeMarker === "function") renderOutcomeMarker(null);
  $("#messages").replaceChildren(welcomeNode());
  renderSelectedSkills(); renderApprovals(); renderSidebar(); updateComposer();
  rememberReadingPosition();
}

export function selectedThreadReadIncomplete() {
  return !!selectedId && !creating && !threadDeleted(selectedId) && !sideThreadExpired(selectedId)
    && (thread?.id !== selectedId || threadReadFailed || latestHistoryReadFailed
      || !historyInitialized || transcriptChecking || !!historyError);
}
