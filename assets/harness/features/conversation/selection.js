// 会话切换：选择会话、新建会话、显示欢迎页，判断所选会话是否读取完整；读取版本与地址栏同步等状态在 selection-state.js。

import { warmMarkdownRenderer } from "../../markdown.js";
import { $ } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import { syncReceiptSelection } from "./receipt-registry.js";
import { closePopup } from "../../ui/popup.js";
import { setSelectValue } from "../../ui/select.js";
import {
  loadSidebar, reloadThread, renderApprovals, renderMessages, renderSidebar, updateComposer
} from "../../core/actions.js";
import {
  canMainPaneTakeFocus, getMainConversationPane, getMainPaneAttachments, getMainPaneComposer, getMainPaneRef, readMainSessionState
} from "../../core/pane-registry.js";
import {
  getConnected, getPageLeaving, session, getSidebar
} from "../../core/state.js";
import { readCache, transcriptCache } from "../../core/stores.js";
import {
  assignCreationBackend, creationInstanceId, setCreationInstanceId, setCreationProject
} from "../composer/creation-state.js";
import { restoreDraft, restoreQueuedMessageEdit } from "../composer/draft-restore.js";
import { draftKey, rememberDraft } from "../composer/drafts.js";
import { modelContextKey, reconcileRemoteFastPreference } from "../composer/model-catalog.js";
import { resetComposerOptions } from "../composer/new-chat.js";
import {
  modelCatalogByKey, modelsLoadedAt, modelsPromise, modelsScope, setModelLoadError, setModelsPromise,
  setModelsRetryAt
} from "../composer/options-state.js";
import { focusPromptEnd, requestPromptEndFocus, syncRequestedPromptEndFocus } from "../composer/prompt-editor.js";
import { renderSelectedSkills } from "../composer/selected-skills.js";
import { setSelectedSkills } from "../composer/skill-catalog.js";
import { setSelectedScheduledAt } from "../composer/scheduled-state.js";
import { reloadScheduledMessages } from "../composer/scheduled-message.js";
import { closeQuotePreviewPopover } from "../quotes/render.js";
import { dismissQuoteSelectionOverlays } from "../quotes/toolbar.js";
import { reconcileCompaction } from "./compaction.js";
import { setPendingOpenReadVersion } from "./event-sync.js";
import {
  clearThreadInlineError, setRecentHistoryPage
} from "./history-state.js";
import { restoreTranscript, syncMessagesEmptyState } from "./history-view.js";
import { historyPlaceholder } from "./history.js";
import { removeLiveThreadStore } from "./live-store.js";
import {
  relatedReturnTranscript, relatedSelectionVersion, selectedThreadProjectId, selectionController,
  setRelatedReturnTranscript, setRelatedSelectionVersion,
  setSuppressAutomaticNewChat, syncNewChatHash, syncThreadHash, welcomeNode
} from "./selection-state.js";
import { rememberTranscript, resetMessages } from "./transcript.js";
import { setSelectedGoal, stopGoalLiveTimer, stopGoalLiveTimerFor } from "../goal/state.js";
import { cancelMessageEdit } from "../messages/message-edit.js";
import { markVisibleThreadRead } from "../messages/user-content.js";
import { applyQueueRead } from "../queue/queue.js";
import { settleSentMessageDisplays } from "../queue/sent-display.js";
import { setEditingQueuedMessage, setPendingSteer } from "../queue/state.js";
import {
  antigravityThreadId, anyBackendConnected, backendAvailable, claudeThreadId, isActiveThread, normalizeRelatedView,
  privateInputScope, validRelatedThreadId
} from "../session/capabilities.js";
import { stream, streamBackoff, streamRetry } from "../session/connection-state.js";
import { setConnection, syncConnectionForActiveBackend } from "../session/connection.js";
import { creationLocationText, newChatBackendOptions, threadLocation } from "../session/instances.js";
import {
  relatedMenuTimer, relatedNavigationOwner, relatedSessionView, setRelatedBackPending,
  setRelatedMenuTimer, setRelatedSessionView, sideCreationHistoryKey, sideCreationView
} from "../session/related-state.js";
import {
  animateRelatedSessionExit, dismissSideCreation, finishRelatedSessionExit,
  prepareRelatedSessionExit, relatedViewForThread, sideThreadExpired, syncRelatedSessionLayout
} from "../session/related.js";
import { requestSideComposerFocus, syncRequestedSideInput } from "../session/side-panel.js";
import {
  cachedReadingPosition, currentThreadDisplay, discardPersistentThreadDisplay, optionalCachedRead,
  persistentThreadDisplayAllowed, readScope, rememberReadingPosition, threadEphemeralState
} from "../session/thread-cache.js";
import { rememberThreadDisplay } from "../session/thread-display.js";
import { closeMobileSidebar, messagesWidthAnchor, sessionMenu, sessionTools } from "../shell-state.js";
import { threadDeleted } from "../sidebar/deletion-state.js";
import { applyThreadDeletion } from "../sidebar/thread-deletion.js";
import { mergeBlockingRequestsRead } from "../approval-requests.js";
import { blockingRequestState } from "../approval-state.js";

export async function startNewChat(projectId, { focus = true, closeSidebar = true } = {}) {
  if (relatedSessionView) return;
  setSuppressAutomaticNewChat(false);
  cancelMessageEdit({ focus: false });
  if (!session || session.readOnly) return;
  if (closeSidebar) closeMobileSidebar({ focus: false });
  if (projectId === undefined && readMainSessionState().selectedId && !getSidebar()) {
    const version = readMainSessionState().selectionVersion, id = readMainSessionState().selectedId, deviceId = session.device.id;
    try { await loadSidebar(); } catch {}
    const globalOnline = typeof anyBackendConnected === "function" ? anyBackendConnected() : getConnected();
    if (version !== readMainSessionState().selectionVersion || readMainSessionState().selectedId !== id || session?.device.id !== deviceId
        || session.readOnly || !globalOnline) return;
  }
  const project = projectId === undefined ? selectedThreadProjectId() : projectId;
  closePopup();
  if (typeof closeQuotePreviewPopover === "function") closeQuotePreviewPopover({ immediate: true });
  if (typeof dismissQuoteSelectionOverlays === "function") dismissQuoteSelectionOverlays();
  if (readMainSessionState().selectedId || readMainSessionState().creating) { rememberDraft(); rememberTranscript({ retainView: true }); }
  if (readMainSessionState().selectedId && typeof clearThreadInlineError === "function") clearThreadInlineError(readMainSessionState().selectedId);
  resetMessages();
  if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.invalidate();
  setEditingQueuedMessage(null);
  const projectSelectEl = getMainPaneRef("projectSelect");
  if (projectSelectEl) setSelectValue(projectSelectEl, project);
  // 先落位新建项目与实例再触发 rebind，确保 onRebind 读到新草稿键；
  // 并在 syncConnectionForActiveBackend（内部会触发 updateComposer）前先恢复新草稿与重置选项，避免用旧会话附件与新后端误触发转换或诊断。
  setCreationProject(projectSelectEl?.value || "");
  const instance = newChatBackendOptions().find(value => value.value === creationInstanceId) || newChatBackendOptions()[0];
  setCreationInstanceId(instance?.value || "codex:local"); assignCreationBackend(instance?.backend || "codex");
  getMainConversationPane()?.rebind?.({ threadId: null, creating: true });
  setRelatedSessionView(null); setRelatedReturnTranscript(null); sessionMenu?.close(); syncRelatedSessionLayout();
  syncReceiptSelection(); renderMessages();
  const backendSelectEl = getMainPaneRef("backendSelect");
  if (backendSelectEl) setSelectValue(backendSelectEl, creationInstanceId);
  syncNewChatHash();
  sessionTools?.updateContext();
  restoreDraft(draftKey()); resetComposerOptions(); renderApprovals();
  if (typeof syncConnectionForActiveBackend === "function") syncConnectionForActiveBackend();
  else setConnection(backendAvailable() && stream?.readyState === EventSource.OPEN);
  // 按目标新建实例精准核对权威槽位与主面板镜像：若目标实例目录尚未完整加载（如刚看过历史 Claude 会话仅收到 catalogComplete:false、
  // 历史读取仍在途或上次读取临时失败），只清理目标实例的历史读取、退避与旧错误，绝不误杀旧会话实例的在途请求，
  // 让紧随其后的 updateComposer -> syncBackendModels 立即补读目标实例完整目录。
  const targetModelKey = typeof modelContextKey === "function"
    ? modelContextKey(creationInstanceId)
    : (creationInstanceId === "codex:local" ? "codex" : creationInstanceId);
  const targetModelEntry = typeof modelCatalogByKey !== "undefined" ? modelCatalogByKey.get(targetModelKey) : null;
  const targetScopeMatches = typeof modelsScope === "string" ? modelsScope === targetModelKey : true;
  const targetLoadedAt = targetScopeMatches ? modelsLoadedAt : (targetModelEntry ? targetModelEntry.loadedAt : 0);
  if (!targetLoadedAt) {
    if (targetModelEntry) {
      if (targetModelEntry.promise?.threadId) {
        targetModelEntry.promise.controller?.abort?.();
        targetModelEntry.promise = null;
      }
      targetModelEntry.retryAt = 0;
      targetModelEntry.error = "";
    }
    if (targetScopeMatches) {
      if (modelsPromise?.threadId) {
        modelsPromise.controller?.abort?.();
        setModelsPromise(null);
      }
      setModelsRetryAt(0); setModelLoadError("");
    }
  }
  $("#thread-title").textContent = "新建会话";
  // 用户要求新建会话顶部副标题随当前所选本机/WSL 实例动态展示，不再写死“在本机创建会话”。
  $("#thread-path").textContent = typeof creationLocationText === "function" ? creationLocationText(creationInstanceId) : "在本机创建会话";
  const projectSlotEl = getMainPaneRef("projectSelectSlot");
  if (projectSlotEl) projectSlotEl.hidden = false;
  renderSidebar(); updateComposer();
  rememberReadingPosition();
  // 与切已有会话共用跨端焦点策略：PC 空框自动聚焦、有草稿置末尾，Android 与纯触屏空框不误唤起软键盘。
  const mainPromptEl = getMainPaneRef("prompt");
  if (focus && canMainPaneTakeFocus(mainPromptEl)) focusPromptEnd(mainPromptEl, { allowEmpty: true });
}
export function canSelectRelatedView(view, id) {
  if (!view) return true;
  const isClaudeTarget = claudeThreadId(id);
  const isAgyTarget = antigravityThreadId(id);
  if (view.kind === "side") {
    if (isClaudeTarget || session?.capabilities?.serviceSideThreads !== true) return false;
    if (isAgyTarget) {
      // 用户要求（2026-12-07）：Antigravity 支持与 Codex 对齐的侧边会话；刷新恢复整页时允许放行并交由 /api/read/thread 核验，
      // 若当前已加载主会话明确声明不支持侧边（旧版 agy CLI），直接拦截避免无意义跳转。
      const curThread = readMainSessionState().thread;
      if (curThread && (curThread.id === view.parentThreadId || curThread.id === view.openedFromThreadId)
          && curThread.viewKind !== "side" && curThread.serviceSide !== true
          && typeof curThread.capabilities?.sideThreads === "boolean") {
        return curThread.capabilities.sideThreads === true;
      }
      return session?.capabilities?.antigravitySessions === true;
    }
    return true;
  }
  if (isClaudeTarget || isAgyTarget) {
    // 刷新或从新建页/其他会话回退到 Claude/AGY 子代理时，当前 thread 可能尚未加载或属于旧会话；
    // 已加载目标子代理或其主会话时按其 capabilities.subagents 判定，否则按会话级后端能力放行并交由 /api/read/thread 核验。
    const curThread = readMainSessionState().thread;
    if (curThread && (curThread.id === id || curThread.id === view.parentThreadId || curThread.id === view.openedFromThreadId))
      return curThread.capabilities?.subagents === true;
    return isClaudeTarget
      ? session?.capabilities?.claudeSessions === true
      : session?.capabilities?.antigravitySessions === true;
  }
  return session?.capabilities?.serviceSubagents === true;
}
export async function selectThread(id, { closeSidebar = true, force = false, relatedView = undefined, replaceHistory = false,
  initialThread = null, preparedView = false, onViewReady = null, focusSideInput = false } = {}) {
  if (!validRelatedThreadId(id) || !session) return;
  const mainState = readMainSessionState();
  const switchedThread = mainState.selectedId !== id || mainState.creating;
  if (switchedThread) {
    if (typeof closeQuotePreviewPopover === "function") closeQuotePreviewPopover({ immediate: true });
    if (typeof dismissQuoteSelectionOverlays === "function") dismissQuoteSelectionOverlays();
  }
  setSuppressAutomaticNewChat(false);
  const nextRelatedView = relatedView === undefined ? relatedViewForThread(id) : normalizeRelatedView(relatedView, id);
  const focusRelatedInput = focusSideInput && nextRelatedView?.kind === "side";
  if (nextRelatedView && !canSelectRelatedView(nextRelatedView, id)) {
    const parent = nextRelatedView.openedFromThreadId || nextRelatedView.parentThreadId;
    if (validRelatedThreadId(parent) && parent !== id)
      return selectThread(parent, { closeSidebar, force, relatedView: null, replaceHistory: true });
    return showWelcome();
  }
  const currentRelatedView = normalizeRelatedView(relatedSessionView, mainState.selectedId);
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
    if (!mainState.selectedId || mainState.selectedId === id) {
      applyThreadDeletion(id);
    } else if (relatedParentDeleted) {
      // 从只读子智能体/侧边整页返回已被删除的父会话时，主动退出关联视图回欢迎页，避免停留在孤立子视图。
      applyThreadDeletion(id);
      if (typeof stopGoalLiveTimerFor === "function") stopGoalLiveTimerFor(typeof getMainPaneRef === "function" ? getMainPaneRef("goalArea") : null);
      else stopGoalLiveTimer();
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
  const exitTransition = normalizeRelatedView(relatedSessionView, mainState.selectedId) && id !== mainState.selectedId
    ? prepareRelatedSessionExit() : (finishRelatedSessionExit(), null);
  if (!force && mainState.selectedId === id && !mainState.creating
      && JSON.stringify(nextRelatedView) === JSON.stringify(normalizeRelatedView(relatedSessionView, id))
      && (mainState.thread?.id === id || mainState.historyInitialized || selectionController || mainState.historyLoading)) {
    if (focusRelatedInput) requestSideComposerFocus(id);
    setRelatedSessionView(nextRelatedView);
    syncRelatedSessionLayout(); syncThreadHash(id, { replace: replaceHistory });
    if (closeSidebar) { closePopup(); closeMobileSidebar(); }
    if (returningToParent && sessionMenu?.isSuspended()) sessionMenu.resume();
    const activeMainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
    if (selectedThreadReadIncomplete() && !selectionController && !activeMainPane?.hasInFlightRead?.())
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
  if (typeof stopGoalLiveTimerFor === "function") stopGoalLiveTimerFor(typeof getMainPaneRef === "function" ? getMainPaneRef("goalArea") : null);
  else stopGoalLiveTimer();
  cancelMessageEdit({ focus: false });
  closePopup();
  rememberDraft();
  if (!force) rememberTranscript({ retainView: true, deferPersist: true,
    retainRelatedParent: !!nextRelatedView
      && mainState.selectedId === (nextRelatedView.openedFromThreadId || nextRelatedView.parentThreadId) });
  else if (typeof removeLiveThreadStore === "function") removeLiveThreadStore(privateInputScope(session), id);
  if (relatedReturnTranscript && id !== relatedReturnTranscript.threadId
      && (nextRelatedView?.openedFromThreadId || nextRelatedView?.parentThreadId) !== relatedReturnTranscript.threadId)
    setRelatedReturnTranscript(null);
  setRelatedBackPending(!!exitTransition);
  if (!returningToParent && nextRelatedView?.kind !== "side") sessionMenu?.close();
  clearTimeout(relatedMenuTimer); setRelatedMenuTimer(null);
  if (mainState.selectedId && mainState.selectedId !== id && typeof clearThreadInlineError === "function") clearThreadInlineError(mainState.selectedId);
  resetMessages();
  if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.invalidate();
  setPendingSteer(null);
  setEditingQueuedMessage(null);
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  const binding = mainPane?.rebind?.({
    threadId: id,
    creating: false,
    initialThread: initialSide,
    relatedView: nextRelatedView
  }) || { bindingEpoch: 0, bindingToken: "", threadId: id };
  const version = binding.bindingEpoch;
  syncReceiptSelection();
  if (focusRelatedInput) requestSideComposerFocus(id);
  // 用户反馈切换会话后旧消息被补插、时序错乱：清空旧轮次后，之前已被原生接替的成功记录以本次读取的历史为准。
  settleSentMessageDisplays(id);
  // 用户要求（UI-007/UI-008）：先落位 relatedSessionView 与覆盖布局，再调用 setConnection -> updateComposer，
  // 避免在 threadId 已切到子会话但 relatedSessionView 仍为空的中间态误销毁挂起的手机子智能体列表整页，
  // 或将底层会话菜单 owner 切到子会话清空原有子智能体列表。
  setRelatedSessionView(nextRelatedView);
  if (preparedView) $(".workspace")?.classList.add("related-session-prepared");
  syncRelatedSessionLayout();
  sessionTools?.updateContext();
  // 非退出动画导航（如进入子智能体或侧边详情）同步写入历史路由，消除 #related-session-back 显示后 50ms 内早点返回缺失 history.state 的竞态。
  if (!exitTransition) syncThreadHash(id, { replace: replaceHistory });
  // 先恢复目标会话草稿、选项与排队编辑态，再执行 syncConnectionForActiveBackend（其内部 setConnection 会触发 updateComposer），
  // 防止旧会话残留草稿/附件在新会话 backend 下触发中间态渲染或误转换附件。
  restoreDraft(id); resetComposerOptions(); restoreQueuedMessageEdit();
  mainPane?.resetNotifiedSnapshots?.();
  if (typeof syncConnectionForActiveBackend === "function") syncConnectionForActiveBackend();
  else setConnection(backendAvailable() && stream?.readyState === EventSource.OPEN);
  if (!initialSide && typeof setPendingOpenReadVersion === "function") setPendingOpenReadVersion(version);
  const usageVersion = mainState.tokenUsageVersion, fastReadVersion = mainState.fastModeVersion,
    requestsReadVersion = blockingRequestState(id).generation,
    goalReadVersion = mainState.goalVersion, queueReadVersion = mainState.queueVersion;
  renderApprovals();
  const projectSlotEl = getMainPaneRef("projectSelectSlot");
  if (projectSlotEl) projectSlotEl.hidden = true;
  const messagesRoot = $("#messages");
  messagesRoot.replaceChildren();
  if (typeof syncMessagesEmptyState === "function") syncMessagesEmptyState(messagesRoot);
  let cached = force || initialSide || preparedView ? null : restoreTranscript(id);
  const liveHit = cached?._fromLiveStore === true;
  const liveFresh = liveHit && cached._liveSyncState === "live";
  if (initialSide) {
    rememberThreadDisplay();
    if (mainPane) {
      mainPane.state.sideHistoryVersion = 1;
      mainPane.setHistoryState({ initialized: true, checking: false, error: "" });
    }
    setRecentHistoryPage({ turns: [], transcriptEvents: [], historyCursor: null,
      followMessages: true, scrollTop: 0, sideHistoryVersion: 1 });
    mergeBlockingRequestsRead(id, mainState.thread, requestsReadVersion);
    applyQueueRead(id, mainState.thread, queueReadVersion, mainPane);
    reconcileCompaction(id, mainState.thread.compaction);
    if (mainPane) mainPane.syncLiveStore({ markFresh: true, broadcast: true });
    renderMessages();
  } else if (!cached) {
    messagesRoot.replaceChildren(historyPlaceholder());
    if (typeof syncMessagesEmptyState === "function") syncMessagesEmptyState(messagesRoot);
  }
  const hadCachedDisplay = !!currentThreadDisplay();
  const readDisplay = !hadCachedDisplay && nextRelatedView?.kind !== "side";
  // 用户明确要求：首次阅读会话（含重启/刷新后首次打开）在线时直接从「加载中」过渡到服务端最新内容，
  // 不先闪现 IndexedDB 里的旧轮次；仅首次冷启动 SSE 正常握手（非错误重连退避）视作在线态，明确离线或断连退避时回退持久化快照。
  const inErrorBackoff = (typeof streamRetry !== "undefined" && streamRetry != null)
    || (typeof streamBackoff === "number" && streamBackoff > 1000);
  const streamConnecting = typeof EventSource !== "undefined"
    && stream?.readyState === EventSource.CONNECTING && !inErrorBackoff;
  const offlineFallback = (typeof navigator !== "undefined" && navigator.onLine === false)
    || (!getConnected() && !streamConnecting);
  const readTranscript = !force && !initialSide && !preparedView && !cached && offlineFallback;
  const summary = [...(getSidebar()?.recent || []), ...(getSidebar()?.pinnedThreads || []),
    ...(getSidebar()?.projects || []).flatMap(project => project.threads || [])].find(item => item.id === id);
  // 首次点击尚未缓存详情的会话（例如新发现的 Antigravity 会话）时，立即用侧栏摘要补齐 instanceId、backend 与 cwd，
  // 避免等待 /api/read/thread 返回前误判实例未启用、延迟加载模型目录或重复触发 open-in-targets。
  if (summary && !hadCachedDisplay) rememberThreadDisplay(summary, { persist: false });
  // 立即呈现侧栏高亮与顶栏摘要标题（不等待 50ms 磁盘缓存补读），满足点击后即时视觉反馈并消除误判未点击的二次重入。
  const applySelectionHeader = () => {
    const curThread = mainState.thread;
    $("#thread-title").textContent = initialSide?.title || relatedSessionView?.name || curThread?.title || summary?.title || cached?.title || "正在打开会话";
    $("#thread-path").textContent = threadLocation(initialSide) || threadLocation(curThread) || threadLocation(summary) || threadLocation(cached) || "正在读取会话设置…";
  };
  applySelectionHeader();
  renderSidebar();
  // 在线切会话时先于 updateComposer / scheduledMessages 等辅助读取发起核心 /api/read/history 与 /api/read/thread，
  // 确保主干数据优先占领浏览器连接槽位，且不被 50ms 磁盘读与退出动画延后首包 RTT。
  let mainReadPromise = null;
  const startCoreReads = () => {
    if (initialSide || getPageLeaving() || document.hidden || !mainPane || mainReadPromise) return;
    if (typeof warmMarkdownRenderer === "function") void warmMarkdownRenderer();
    mainReadPromise = mainPane.reloadThread({
      skipInitialHistoryIfFresh: liveFresh,
      expectedEpoch: version,
      initialSelection: true
    });
    mainReadPromise.catch(() => {});
  };
  const cancelPrestartedRead = () => {
    if (mainPane && version === mainPane.bindingEpoch) mainPane.abortReads("切换会话");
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
    if (version !== mainState.selectionVersion || mainState.selectedId !== id || owner !== readScope || threadDeleted(id)) {
      cancelPrestartedRead();
      return;
    }
    if (display?.id === id && mainState.thread?.id !== id && persistentThreadDisplayAllowed(id, display)) {
      const usageChanged = usageVersion !== mainState.tokenUsageVersion;
      const goalChanged = goalReadVersion !== mainState.goalVersion;
      const queueChanged = queueReadVersion !== mainState.queueVersion;
      const nextUsage = mainState.notifiedTokenUsage;
      const nextGoal = mainState.notifiedGoal;
      const nextQueue = mainState.notifiedQueue;
      rememberThreadDisplay({ ...reconcileRemoteFastPreference(display, fastReadVersion, mainPane),
        ...(usageChanged ? { tokenUsage: nextUsage } : {}),
        ...(goalChanged ? { goal: nextGoal } : {}),
        ...(queueChanged && Array.isArray(nextQueue)
          ? { queuedMessages: nextQueue, queueSnapshotVersion: mainState.queueSnapshotVersion } : {}) },
        { persist: usageChanged });
      hydratedFromDisk = true;
    } else if (display && !persistentThreadDisplayAllowed(id, display))
      discardPersistentThreadDisplay(id);
    if (!mainState.historyInitialized && snapshot?.turns?.length && persistentThreadDisplayAllowed(id, snapshot)) {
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
    if (navigationVersion !== relatedSelectionVersion || version !== mainState.selectionVersion || mainState.selectedId !== id
        || scope !== privateInputScope(session) || threadDeleted(id)) {
      cancelPrestartedRead();
      return;
    }
  }
  syncThreadHash(id, { replace: exitTransition ? replaceHistory : true });
  onViewReady?.();
  syncRequestedPromptEndFocus();
  if (focusRelatedInput) syncRequestedSideInput();
  if (returningToParent && sessionMenu?.isSuspended() && !relatedSessionView && mainState.selectedId === id) {
    sessionMenu.resume();
  }
  if (initialSide) return;
  if (getPageLeaving() || document.hidden) {
    cancelPrestartedRead();
    return;
  }
  startCoreReads();
  if (mainReadPromise) await mainReadPromise;
}
export function showWelcome({ startNew = true, clearHash = false } = {}) {
  closePopup();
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
  getMainConversationPane()?.rebind?.({ threadId: null, creating: false });
  syncReceiptSelection();
  if (clearHash) {
    const hash = new URLSearchParams(location.hash.slice(1));
    if (hash.has("thread")) {
      hash.delete("thread");
      history.replaceState(null, "", `${location.pathname}${location.search}${hash.size ? `#${hash}` : ""}`);
    }
  }
  sessionTools?.updateContext();
  const promptEl = getMainPaneRef("prompt");
  if (promptEl) promptEl.value = "";
  setSelectedSkills([]); setSelectedGoal(null); setSelectedScheduledAt(null);
  getMainPaneAttachments()?.clear?.();
  getMainPaneComposer()?.clearQuotes?.({ remember: false });
  if (typeof closeQuotePreviewPopover === "function") closeQuotePreviewPopover({ immediate: true });
  if (typeof dismissQuoteSelectionOverlays === "function") dismissQuoteSelectionOverlays();
  resetComposerOptions();
  void reloadScheduledMessages(null);
  $("#thread-title").textContent = "远程会话"; $("#thread-path").textContent = "";
  const projectSlotEl = getMainPaneRef("projectSelectSlot");
  if (projectSlotEl) projectSlotEl.hidden = true;
  const messagesRoot = $("#messages");
  messagesRoot.replaceChildren(welcomeNode());
  if (typeof syncMessagesEmptyState === "function") syncMessagesEmptyState(messagesRoot);
  renderSelectedSkills(); renderApprovals(); renderSidebar(); updateComposer();
  rememberReadingPosition();
}

export function selectedThreadReadIncomplete() {
  const st = readMainSessionState();
  return !!st.selectedId && !st.creating && !threadDeleted(st.selectedId) && !sideThreadExpired(st.selectedId)
    && (st.thread?.id !== st.selectedId || st.threadReadFailed || st.latestHistoryReadFailed
      || !st.historyInitialized || st.transcriptChecking || !!st.historyError);
}
