const noop = () => {};

export function transcriptEventMerger(...types) {
  return (targetMap, entry) => {
    if (!targetMap || typeof entry?.turnId !== "string" || typeof entry?.item?.id !== "string") return false;
    if (!types.includes(entry.item.type)) return false;
    targetMap.set(`${entry.turnId}:${entry.item.id}`, {
      turnId: entry.turnId,
      item: entry.item,
      beforeItemId: entry.beforeItemId ?? null,
    });
    return true;
  };
}

// 每次创建独立的历史版本、渲染缓存和生命周期。选择与绑定共用同一份可写状态，不能展开成值快照。
export function createHistoryState(sessionModel, { threadId, thread, turns, ephemeral, relatedView = null }) {
  return {
    threadId,
    get selectedId() {
      return this.threadId;
    },
    set selectedId(value) {
      this.threadId = value;
    },
    bindingEpoch: 1,
    get selectionVersion() {
      return this.bindingEpoch;
    },
    set selectionVersion(value) {
      this.bindingEpoch = value;
    },
    bindingToken: "main-token",
    get selectionToken() {
      return this.bindingToken;
    },
    set selectionToken(value) {
      this.bindingToken = value;
    },
    creating: false,
    relatedView,
    thread,
    turns,
    renderedItems: new Map(),
    renderedTurns: new Map(),
    renderedActivities: new Map(),
    turnPlanNodes: new Map(),
    transcriptEvents: new Map(),
    turnVersions: new Map(),
    itemVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
    sessionPlan: null,
    claudeOrder: null,
    get claudeHistoryOrder() {
      return this.claudeOrder;
    },
    set claudeHistoryOrder(value) {
      this.claudeOrder = value;
    },
    claudeOrderVersion: 0,
    lifecycle: sessionModel.createSessionLifecycleState({ ephemeral }),
    get historyInitialized() {
      return this.lifecycle.historyFetch.initialized;
    },
    get historyError() {
      return this.lifecycle.historyFetch.error;
    },
    get transcriptChecking() {
      return this.lifecycle.freshness === "stale";
    },
    get threadMissing() {
      return sessionModel.isSessionMissing(this.lifecycle);
    },
    get threadMissingChecking() {
      return sessionModel.isSessionMissingChecking(this.lifecycle);
    },
    get threadMissingReason() {
      return this.lifecycle.missingReason;
    },
    historyLoading: false,
    historyLoadingOlder: false,
    historyLoadingTurnId: null,
    historyLoadingVersion: -1,
    historyAutoFailed: false,
    latestHistoryReadFailed: false,
    knownTurnCount: null,
    sideHistoryVersion: null,
    followMessages: true,
    historyScrollTop: 0,
    messageVersion: 0,
    threadReadVersion: 0,
    threadReadFailed: false,
    statusVersion: 0,
    tokenUsageVersion: 0,
    goalVersion: 0,
    queueVersion: 0,
    questionVersion: 0,
    fastModeVersion: 0,
    readMarkVersion: 0,
    eventVersion: 0,
    passiveReadPending: false,
    notifiedStatus: null,
    notifiedPassiveTurnId: undefined,
    notifiedPassiveStartedAtMs: null,
    notifiedTokenUsage: undefined,
    notifiedGoal: undefined,
    notifiedQueue: null,
    notifiedQueueEdits: null,
    notifiedQueueRevision: null,
    notifiedQueueVersion: 0,
    notifiedQueueSnapshot: null,
    queueSnapshotVersion: null,
    retiredQueueEpochs: new Set(),
    notifiedQuestions: null,
    notifiedFastMode: undefined,
    pendingRenderDirty: false,
    pendingScrollKeep: true,
  };
}

export function transcriptActions(state) {
  return {
    setFollowMessages(value) {
      state.followMessages = value !== false;
    },
    setHistoryScrollTop(value) {
      state.historyScrollTop = Number.isFinite(value) ? value : 0;
    },
    setSessionPlan(value) {
      state.sessionPlan = value ?? null;
    },
    setClaudeOrder(ids) {
      state.claudeOrder = Array.isArray(ids) ? [...ids] : null;
    },
    bumpMessageVersion(version = null) {
      state.messageVersion = Number.isFinite(version) ? version : state.messageVersion + 1;
      return state.messageVersion;
    },
    setThread(next) {
      state.thread = next ?? null;
      return state.thread;
    },
  };
}

// 编辑交接与历史刷新共用读写接口，但由各自的面板处理回退、切换和历史生命周期。
export function historyActions(state, getController) {
  return {
    ...transcriptActions(state),
    setThreadReadState({ version, failed, bumpVersion = false } = {}) {
      if (bumpVersion) state.threadReadVersion += 1;
      else if (Number.isFinite(version)) state.threadReadVersion = version;
      if (typeof failed === "boolean") state.threadReadFailed = failed;
    },
    setTurns(next) {
      state.turns = next;
      return state.turns;
    },
    applyQueueSnapshot: (messages, edits, snapshot = null, opts = undefined) =>
      getController().applyQueueSnapshot(messages, edits, snapshot, opts),
    reloadQueue: () => getController().reloadQueue(),
    abortReads: reason => getController().abortReads(reason),
    hasInFlightRead: () => getController().hasInFlightRead(),
    getInFlightReadState: () => getController().getInFlightReadState(),
    reloadThread: opts => getController().reloadThread(opts),
    loadHistory: (older = false, itemsTurnId = null, opts = undefined) =>
      getController().loadHistory(older, itemsTurnId, opts),
    scheduleReload: delay => getController().scheduleReload(delay),
    syncLiveStore: opts => getController().syncLiveStore(opts),
  };
}

export function forwardPaneEvent(controller, packet) {
  controller.handleEvent(packet.event, packet.params, {
    nativeError: packet.nativeError ?? null,
    ingestResult: packet.ingestResult ?? null,
    editHandoff: packet.editHandoff ?? null,
  });
}

export function mainReaderOptions(pane, getOwnerScope) {
  return {
    paneId: pane.id,
    paneMode: "main",
    fixedThreadId: null,
    getThreadId: () => pane.threadId,
    getBindingEpoch: () => pane.bindingEpoch,
    ownerScope: getOwnerScope(),
    getOwnerScope,
    allowPoll: false,
    recordDiagnostics: false,
    streamKeyPrefix: pane.streamKeyPrefix,
    state: pane.state,
    windowController: pane.windowController,
    getMessagesEl: () => null,
    isDisposed: () => pane.disposed,
    isVisible: () => true,
    isScopeValid: () => true,
    isActiveThread: () => false,
    onRenderMessages: noop,
    onScheduleMessages: noop,
    onStreamItemUpdate: noop,
    onSyncHistoryButtons: noop,
    onSyncTabState: noop,
    onSyncPresence: noop,
    onSyncSubagentMetaBar: noop,
    onThreadLoaded: noop,
    onUpdateComposer: noop,
    onUpdateContextUsage: noop,
    onRenderGoalStatus: noop,
    onRenderQueueArea: noop,
    onRequestsChanged: noop,
    onAsyncQuestionsChanged: noop,
  };
}

// 只接入原场景声明的回调，不能因真实模块新增导出而改变模拟边界。
export function historyCallbacks(pane, callbacks) {
  return {
    onBeforeApplyHistoryPage: callbacks.onBeforeApplyHistoryPage || null,
    getProtectedTurnIds: callbacks.getProtectedTurnIds || null,
    onEphemeral: callbacks.onEphemeral || null,
    onLatestPageSnapshot: callbacks.onLatestPageSnapshot || null,
    onAfterHistoryPage: callbacks.onAfterHistoryPage || null,
    onMissingThread: callbacks.onMissingThread || null,
    isRecoverySilent: callbacks.isRecoverySilent || null,
    onHistoryReadFailed: callbacks.onHistoryReadFailed || null,
    onReconcileThread: callbacks.onReconcileThread || null,
    onThreadReadCommitted: callbacks.onThreadReadCommitted || null,
    onThreadReadError: callbacks.onThreadReadError || null,
    onAfterThreadAndHistory: callbacks.onAfterThreadAndHistory || null,
    onQueueChanged: callbacks.onQueueChanged || null,
    onEventApplied: callbacks.onEventApplied
      ? (event, params, detail) => callbacks.onEventApplied(event, params, detail, pane)
      : null,
  };
}

export function mountHistoryPane({
  id,
  primaryMain,
  state,
  windowController,
  history,
  sessionReader,
  registry,
  registerCleanup,
  isActiveThread = () => false,
  scheduleMessages = noop,
  onMarkVisibleRead = noop,
}) {
  let controller = null;
  const callbacks = history.createMainSessionPanelCallbacks();
  const pane = {
    id,
    mode: "main",
    ...(primaryMain === undefined ? {} : { primaryMain }),
    disposed: false,
    streamKeyPrefix: "pane:main:",
    state,
    windowController,
    composer: { state: { selectedModel: "", selectedEffort: "" } },
    get threadId() {
      return state.threadId || "";
    },
    get bindingEpoch() {
      return state.bindingEpoch;
    },
    get bindingToken() {
      return state.bindingToken;
    },
    isVisible: () => true,
    ...historyActions(state, () => controller),
    patchThread(patch, { threadId, syncLive = true, broadcast = true } = {}) {
      const targetId = threadId || state.threadId || "";
      if (!patch || typeof patch !== "object" || !state.thread || state.thread.id !== targetId) return false;
      state.thread = { ...state.thread, ...patch };
      if (syncLive) controller?.mirrorThreadMetaToLiveStore?.({ broadcast });
      return true;
    },
    setHistoryState(patch = {}) {
      if (patch.cursor !== undefined) windowController.setOlderCursor(patch.cursor ?? null);
      if (typeof patch.loading === "boolean") state.historyLoading = patch.loading;
      if (typeof patch.loadingOlder === "boolean") state.historyLoadingOlder = patch.loadingOlder;
      if (patch.loadingTurnId !== undefined) state.historyLoadingTurnId = patch.loadingTurnId ?? null;
      if (Number.isFinite(patch.loadingVersion)) state.historyLoadingVersion = patch.loadingVersion;
    },
    renderMessages: noop,
    scheduleMessages,
    updateComposer: noop,
    handleBusEvent(packet) {
      if (packet && typeof packet === "object" && packet.kind === "event") forwardPaneEvent(controller, packet);
    },
    dispose() {
      controller?.dispose?.();
    },
  };

  controller = sessionReader.createSessionDataController({
    ...mainReaderOptions(pane, () => "scope"),
    ...historyCallbacks(pane, callbacks),
    isActiveThread,
    onScheduleMessages: scheduleMessages,
    onStreamItemUpdate: scheduleMessages,
    onMarkVisibleRead,
  });
  registry.registerMainConversationPane(pane);
  registerCleanup(() => {
    pane.dispose();
    registry.unregisterMainConversationPane(pane);
  });
  return pane;
}
