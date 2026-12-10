import { readFile } from "node:fs/promises";
import rawVm from "node:vm";
import { loadHarnessAppSource } from "../harness-source.mjs";
import { permissionLabel, permissionModeKnown, permissionOptions } from "../../assets/harness/permissions.js";
import { defaultSharedSettings } from "../../assets/harness/features/settings/shared-state.js";
import { preserveBackgroundTaskSnapshot } from "../../assets/harness/background-tasks.js";

export const SCRIPTS_BASE_URL = new URL("../harness-ui-state.test.mjs", import.meta.url);

export function storage() {
  const records = new Map();
  return {
    records,
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
  };
}


// 远程网页已拆分为 app.js 入口与 ui/core/features 模块；app 为全部模块的合并文本，仅用于整体检索。
export const remoteSource = await loadHarnessAppSource();

export const sharedFixtureServers = new WeakMap();

export function sharedFixtureServer(context) {
  const key = context.localStorage || context.sharedServer || context.sidebarPreferenceStore || context;
  const created = !sharedFixtureServers.has(key);
  if (created) sharedFixtureServers.set(key, defaultSharedSettings());
  const settings = sharedFixtureServers.get(key);
  const scope = context.privateInputScope?.(context.session);
  if (!context.sharedFixtureMigrated) {
    context.sharedFixtureMigrated = true;
    if (created) Object.assign(settings.sidebar, context.sidebarFilters || {}, context.sidebarPreferenceStore?.read(scope) || {});
  }
  // 新建页用例模拟服务端首次迁移旧记录，后续通过同一个模拟服务共享，不再向浏览器写偏好。
  if (context.localStorage?.records) for (const [name, text] of context.localStorage.records) {
    const prefix = `elves-new-chat-settings:${scope}`, modelPrefix = `elves-new-chat-model:${scope}`;
    if (name.startsWith(prefix)) {
      const id = name.slice(prefix.length).replace(/^:/, "") || "codex:local";
      try { const value = JSON.parse(text); if (value?.version === 1) settings.newChat[id] ??= {
        model: value.model || "", reasoningEffort: value.reasoningEffort || "", permissionMode: value.permissionMode || "" }; } catch {}
    } else if (name.startsWith(modelPrefix)) {
      const id = name.slice(modelPrefix.length).replace(/^:/, "") || "codex:local";
      settings.newChat[id] ??= { model: text };
    }
  }
  return settings;
}

export function installSharedFixture(context, code) {
  if (/\bpreserveBackgroundTaskSnapshot\b/.test(code))
    context.preserveBackgroundTaskSnapshot ??= preserveBackgroundTaskSnapshot;
  if (!/\bsharedSettingsState\b|\bsaveSharedSettings\(/.test(code)) return;
  context.sharedSettingsState ??= {
    ready: true, saving: false,
    get scope() { return context.privateInputScope?.(context.session); },
    get settings() { return sharedFixtureServer(context); }
  };
  context.saveSharedSettings ??= patch => {
    if (context.sharedSaveError || context.session?.readOnly || context.connected === false)
      return Promise.reject(new Error(context.sharedSaveError || "共享设置需要联网且可写的授权。"));
    const settings = sharedFixtureServer(context);
    function merge(target, patch) {
      for (const [key, value] of Object.entries(patch)) {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          if (!target[key] || typeof target[key] !== "object") target[key] = {};
          merge(target[key], value);
        } else target[key] = value;
      }
    }
    merge(settings, patch);
    if (context.appearance) for (const key of ["conversationWidth", "projectThreadLimit", "sessionTypes", "sessionInstances", "sessionFilter"])
      if (Object.hasOwn(patch, key)) context.appearance[key] = structuredClone(settings[key]);
    if (patch.sidebar) {
      context.sidebarPreferenceScope = null;
      context.restoreSidebarPreferences?.();
    }
    context.renderSidebar?.();
    return Promise.resolve({ settings });
  };
}

export const nodeVm = remoteSource.wireVm({
  ...rawVm,
  runInContext(code, context, options) {
    installSharedFixture(context, String(code));
    return rawVm.runInContext(code, context, options);
  },
});

export const wiredVm = remoteSource.wireVm(rawVm);


// 单源主面板测试装配器：在 VM 沙箱内加载真实生产单源管线
// （session-model / live-store / live-ingest / history / session-reader / events），
// 供保留的实时事件、历史合并与编辑交接用例直接验证 M1 真实单源实现。
export function mountSingleSourceMainPane(context, {
  loadHistoryState = false,
  loadHistory = true,
  loadEvents = true,
  preserveCustomReload = false,
} = {}) {
  const isMapLike = v => Boolean(v && typeof v.get === "function" && typeof v.set === "function" && typeof v.entries === "function");
  const isSetLike = v => Boolean(v && typeof v.add === "function" && typeof v.has === "function" && typeof v.values === "function" && typeof v.set !== "function");
  const defaults = {
    AbortController,
    performance,
    setTimeout,
    clearTimeout,
    document: { hidden: false },
    session: { device: { id: "device" } },
    connected: true,
    pageLeaving: false,
    creating: false,
    busy: false,
    stopping: false,
    sending: null,
    pending: null,
    editingMessage: null,
    sidebar: null,
    selectedId: null,
    selectionVersion: 1,
    selectionToken: "main-sel-1",
    thread: null,
    turns: new Map(),
    transcriptEvents: new Map(),
    renderedItems: new Map(),
    renderedTurns: new Map(),
    renderedActivities: new Map(),
    turnVersions: new Map(),
    itemVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
    sessionPlan: null,
    claudeHistoryOrder: null,
    historyCursor: null,
    historyInitialized: true,
    historyError: "",
    historyLoading: false,
    historyLoadingOlder: false,
    historyLoadingTurnId: null,
    historyLoadingVersion: -1,
    historyAutoFailed: false,
    latestHistoryReadFailed: false,
    transcriptChecking: false,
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
    compactionVersion: 0,
    foregroundReadGeneration: 0,
    recoveryErrorSilenceDepth: 0,
    knownTurnCount: null,
    sideHistoryVersion: null,
    notifiedStatus: null,
    notifiedPassiveTurnId: null,
    notifiedPassiveStartedAtMs: null,
    notifiedTokenUsage: null,
    notifiedGoal: null,
    notifiedQueue: null,
    notifiedQueueEdits: null,
    notifiedQuestions: null,
    notifiedFastMode: null,
    pendingOpenReadVersion: null,
    pendingPassiveReadThreadId: null,
    refreshTimer: null,
    recentHistoryPage: null,
    relatedSessionView: null,
    relatedThreadViews: new Map(),
    relatedMenuTimer: null,
    sidebarReadRefreshSuppressions: new Set(),
    recentPrioritySelectionSuppressions: new Set(),
    transcriptEventTypes: new Set(),
    threadDisplays: new Map(),
    retiredSendPayloads: new WeakSet(),
    appearance: { liveThreadCacheLimit: 8 },
    liveThreadCacheDefault: 4,
    liveThreadCacheMin: 1,
    liveThreadCacheMax: 20,
    messageImageReadSequence: 0,
    setMessageImageReadSequence(v) { context.messageImageReadSequence = v; return v; },
    setPendingOpenReadVersion(v) { context.pendingOpenReadVersion = v; },
    setPendingPassiveReadThreadId(v) { context.pendingPassiveReadThreadId = v; },
    setRefreshTimer(v) { context.refreshTimer = v; },
    setRecentHistoryPage(v) { context.recentHistoryPage = v; },
    setRelatedSessionView(v) { context.relatedSessionView = v; },
    setRelatedMenuTimer(v) { context.relatedMenuTimer = v; },
    setNativeConnectionVersion(v) { context.nativeConnectionVersion = v; },
    privateInputScope: value => (value?.device?.id ? JSON.stringify([value.device.id, value.device.createdAtMs ?? null]) : "scope"),
    claudeThreadId: id => String(id || "").startsWith("claude-"),
    antigravityThreadId: id => String(id || "").startsWith("antigravity-"),
    sideThreadsEnabled: () => true,
    subagentsEnabled: () => true,
    isActiveThread: () => {
      const st = context.thread?.status?.type ?? context.thread?.status;
      return ["active", "inProgress", "running"].includes(st);
    },
    normalizeRelatedView: v => v || null,
    threadDeleted: () => false,
    isProtectedLiveThread: id => Boolean(id && id === context.selectedId),
    completedItem: item => Boolean(item && (["completed", "failed", "interrupted", "declined", "cancelled", "canceled"].includes(item.status) || item.remoteItemCompleted === true || item.completed === true)),
    normalizeDisplayedTurnItems: items => (Array.isArray(items) ? items : []),
    normalizeDisplayedUserMessage: item => item,
    mergeLiveText: (snap, liveText) => (String(liveText || "").length >= String(snap || "").length ? liveText : snap),
    mergeItemProjection: (prev, next) => ({ ...(prev || {}), ...(next || {}) }),
    mergeRemoteImageProjection: (_p, _s, item) => item,
    enrichTurnTranscriptEvents: turn => turn,
    mergeTranscriptEventEntry: (targetMap, entry) => {
      if (!targetMap || typeof entry?.turnId !== "string" || typeof entry?.item?.id !== "string") return false;
      if (!["contextCompaction", "modelChanged"].includes(entry.item.type)) return false;
      targetMap.set(`${entry.turnId}:${entry.item.id}`, { turnId: entry.turnId, item: entry.item, beforeItemId: entry.beforeItemId ?? null });
      return true;
    },
    mergeTranscriptEvents() {},
    refreshTranscriptEvents() {},
    replaceTranscriptEvents() {},
    reconcileConfirmedInputOrder: () => false,
    reconcileSentMessageDisplays: () => false,
    clearSentMessageDisplays() {},
    clearThreadInlineError() {},
    legacySentDisplayTurn: () => false,
    visibleMessageAnchor: () => null,
    preserveUnchangedHistoryItems: (_prev, next) => next,
    preserveBackgroundTaskSnapshot: v => v,
    currentCompaction: () => null,
    normalizeCompaction: v => v,
    reconcileCompaction() {},
    checkPendingCompactionReceipt() {},
    receiveCompactionLifecycle() {},
    blockingRequestState: () => ({ generation: 0 }),
    mergeBlockingRequestsRead() {},
    syncAsyncQuestionsInBlockingState() {},
    replaceAsyncQuestions: (target, next) => {
      if (!target || !Array.isArray(next)) return;
      target.requests = (target.requests || []).filter(r => r?.method !== "remote/requestUserInputAsync").concat(next);
    },
    replaceBlockingRequests() {},
    applyBlockingRequestsSnapshot() {},
    invalidateBlockingRequests() {},
    applyQueueRead() {},
    applyQueueSnapshot: () => true,
    reloadQueue: async () => {},
    syncEditableMessageMetadata() {},
    applyRelatedThreadMetadata() {},
    clearMissingThreadSelection: async () => {},
    isMissingThreadError: () => false,
    sideThreadExpired: () => false,
    currentThreadDisplay: () => context.thread,
    discardPersistentThreadDisplay() {},
    threadDisplayKey: id => id,
    threadEphemeralState: () => false,
    rememberThreadDisplay() {},
    rememberBackgroundThreadDisplay() {},
    rememberTranscript() {},
    cancelPendingTranscriptPersist() {},
    resetMessages() {},
    clearStreamPacer() {},
    flushStreamPacer() {},
    seedStreamPacerFromTurns() {},
    renderModelMenu() {},
    recoverFailedInput: async () => {},
    updateContextUsage() {},
    reconcileRemoteFastPreference: v => v,
    reloadScheduledMessages: async () => {},
    retireScheduledMessageRead() {},
    renderApprovals() {},
    renderGoalStatus() {},
    renderMessages() {},
    renderSidebar() {},
    renderQueueArea() {},
    scheduleMessages() {},
    scheduleReload() {},
    scheduleSidebarRefresh() {},
    scheduleRelatedMenuRefresh() {},
    resolvePending: async () => {},
    selectThread: async () => {},
    loadSidebar: async () => {},
    updateComposer() {},
    markVisibleThreadRead: async () => {},
    refreshSkillCatalog: async () => {},
    rememberRemoteFastPreference() {},
    rememberPermissionSelection() {},
    requireAuthentication() {},
    receiveSharedSettings() {},
    receiveConversationNaming() {},
    receiveDiagnosticRequest() {},
    recordDiagnostic() {},
    handleRemoteChannelEvent: () => false,
    applyThreadDeletion() {},
    retireNativeSideThreads() {},
    applySidebarThreadOutcome: () => false,
    applySidebarThreadReadState: () => false,
    applySidebarThreadStarted: () => false,
    applySidebarThreadStatus: () => false,
    applySidebarThreadTitle: () => false,
    normalizeTurnOutcome: t => ({ turnId: t?.id || null, status: t?.status || "completed", kind: t?.status || "completed", error: t?.error || null }),
    isSubagentItem: item => item?.type === "collabAgentToolCall",
    threadLocation: () => "",
    sessionTools: null,
    sessionMenu: null,
    transcriptCache: { get: () => null, put() {}, remove() {}, takeView: () => null },
    readCache: { get: async () => null, put: async () => {}, remove: async () => {} },
    readScope: null,
    randomId: () => "rnd-single",
    notice() {},
    $: () => null,
    element: () => ({}),
    createButton: () => ({}),
    api: async () => ({ ok: true }),
    acceptedSendItem: () => null,
    receiptForPayload: () => null,
  };
  for (const [k, v] of Object.entries(defaults)) {
    if (!Object.hasOwn(context, k)) context[k] = v;
  }
  if (!context.session) context.session = { device: { id: "device" } };

  // 加载真实单源生产模块（按拓扑顺序）
  wiredVm.runInContext(remoteSource.moduleText("features/conversation/session-model.js"), context, { filename: "session-model.js" });
  wiredVm.runInContext(remoteSource.moduleText("features/conversation/live-store.js"), context, { filename: "live-store.js" });
  wiredVm.runInContext(remoteSource.moduleText("features/conversation/live-ingest.js"), context, { filename: "live-ingest.js" });
  if (loadHistoryState) {
    wiredVm.runInContext(remoteSource.moduleText("features/conversation/history-state.js"), context, { filename: "history-state.js" });
  } else {
    const hsMissing = ["orderClaudeHistoryTurns", "claudeHistoryCursor", "isKnownUnloadedHistoryTurn"]
      .filter(name => !Object.hasOwn(context, name));
    if (hsMissing.length) {
      const hsApi = wiredVm.runInContext(
        `(() => {\n${remoteSource.moduleText("features/conversation/history-state.js")}\nreturn { orderClaudeHistoryTurns, claudeHistoryCursor, isKnownUnloadedHistoryTurn, currentClaudeHistoryOrder };\n})()`,
        context
      );
      for (const name of hsMissing) context[name] = hsApi[name];
    }
  }
  if (loadHistory) {
    let histText = remoteSource.moduleText("features/conversation/history.js");
    if (preserveCustomReload) {
      histText = histText
        .replace("export async function reloadThread(", "async function _realReloadThread(")
        .replace("async function reloadThread(", "async function _realReloadThread(");
    }
    if (Object.hasOwn(context, "mergeHistoryTurn")) {
      histText = histText.replace("export function mergeHistoryTurn(", "function _realMergeHistoryTurn(")
        .replace("function mergeHistoryTurn(", "function _realMergeHistoryTurn(");
    }
    wiredVm.runInContext(histText, context, { filename: "history.js" });
  }
  wiredVm.runInContext(remoteSource.moduleText("features/conversation/session-reader.js"), context, { filename: "session-reader.js" });
  if (loadEvents) {
    let evText = remoteSource.moduleText("features/conversation/events.js");
    if (Object.hasOwn(context, "reconnectMessagePattern") || evText.includes("const reconnectMessagePattern")) {
      evText = evText.replaceAll("reconnectMessagePattern", "_ssReconnectMessagePattern");
    }
    wiredVm.runInContext(evText, context, { filename: "events.js" });
  }

  let lifecycle = context.createSessionLifecycleState();
  if (context.historyInitialized !== false) {
    lifecycle = { ...lifecycle, historyFetch: { ...lifecycle.historyFetch, initialized: true }, freshness: "fresh" };
  }
  const paneState = {
    get threadId() { return context.selectedId || ""; },
    set threadId(v) { context.selectedId = v || null; },
    get bindingEpoch() { return context.selectionVersion ?? 1; },
    set bindingEpoch(v) { context.selectionVersion = v; },
    get bindingToken() { return context.selectionToken || ""; },
    set bindingToken(v) { context.selectionToken = v; },
    get creating() { return context.creating === true; },
    set creating(v) { context.creating = v === true; },
    get thread() { return context.thread ?? null; },
    set thread(v) { context.thread = v ?? null; },
    get turns() { return context.turns; },
    set turns(next) {
      if (isMapLike(next) && isMapLike(context.turns) && next !== context.turns) {
        context.turns.clear();
        for (const [k, v] of next.entries()) context.turns.set(k, v);
      } else if (next) {
        context.turns = next;
      }
    },
    get transcriptEvents() { return context.transcriptEvents; },
    set transcriptEvents(next) {
      if (isMapLike(next) && isMapLike(context.transcriptEvents) && next !== context.transcriptEvents) {
        context.transcriptEvents.clear();
        for (const [k, v] of next.entries()) context.transcriptEvents.set(k, v);
      } else if (next) context.transcriptEvents = next;
    },
    get turnVersions() { return context.turnVersions; },
    get itemVersions() { return context.itemVersions; },
    get turnFieldVersions() { return context.turnFieldVersions; },
    get partialItems() { return context.partialItems; },
    set partialItems(next) {
      if (isSetLike(next) && isSetLike(context.partialItems) && next !== context.partialItems) {
        context.partialItems.clear();
        for (const v of next.values()) context.partialItems.add(v);
      } else if (next) context.partialItems = next;
    },
    get sessionPlan() { return context.sessionPlan ?? null; },
    set sessionPlan(v) { context.sessionPlan = v ?? null; },
    get claudeOrder() { return context.claudeHistoryOrder ?? null; },
    set claudeOrder(v) { context.claudeHistoryOrder = v ?? null; },
    claudeOrderVersion: 0,
    get historyCursor() { return context.historyCursor ?? null; },
    set historyCursor(v) { context.historyCursor = v ?? null; },
    get lifecycle() { return lifecycle; },
    set lifecycle(v) { lifecycle = v; },
    get historyInitialized() { return lifecycle.historyFetch.initialized; },
    get historyError() { return lifecycle.historyFetch.error; },
    get transcriptChecking() { return lifecycle.freshness === "stale"; },
    get threadMissing() { return context.isSessionMissing(lifecycle); },
    get threadMissingChecking() { return context.isSessionMissingChecking(lifecycle); },
    get historyLoading() { return context.historyLoading === true; },
    set historyLoading(v) { context.historyLoading = v === true; },
    get historyLoadingOlder() { return context.historyLoadingOlder === true; },
    set historyLoadingOlder(v) { context.historyLoadingOlder = v === true; },
    get historyLoadingTurnId() { return context.historyLoadingTurnId ?? null; },
    set historyLoadingTurnId(v) { context.historyLoadingTurnId = v ?? null; },
    get historyLoadingVersion() { return context.historyLoadingVersion ?? -1; },
    set historyLoadingVersion(v) { context.historyLoadingVersion = v; },
    get historyAutoFailed() { return context.historyAutoFailed === true; },
    set historyAutoFailed(v) { context.historyAutoFailed = v === true; },
    get latestHistoryReadFailed() { return context.latestHistoryReadFailed === true; },
    set latestHistoryReadFailed(v) { context.latestHistoryReadFailed = v === true; },
    get followMessages() { return context.followMessages !== false; },
    set followMessages(v) { context.followMessages = v !== false; },
    get historyScrollTop() { return context.historyScrollTop ?? 0; },
    set historyScrollTop(v) { context.historyScrollTop = v ?? 0; },
    get messageVersion() { return context.messageVersion ?? 0; },
    set messageVersion(v) { context.messageVersion = v; },
    get threadReadVersion() { return context.threadReadVersion ?? 0; },
    set threadReadVersion(v) { context.threadReadVersion = v; },
    get threadReadFailed() { return context.threadReadFailed === true; },
    set threadReadFailed(v) { context.threadReadFailed = v === true; },
    get statusVersion() { return context.statusVersion ?? 0; },
    set statusVersion(v) { context.statusVersion = v; },
    get tokenUsageVersion() { return context.tokenUsageVersion ?? 0; },
    set tokenUsageVersion(v) { context.tokenUsageVersion = v; },
    get goalVersion() { return context.goalVersion ?? 0; },
    set goalVersion(v) { context.goalVersion = v; },
    get queueVersion() { return context.queueVersion ?? 0; },
    set queueVersion(v) { context.queueVersion = v; },
    get questionVersion() { return context.questionVersion ?? 0; },
    set questionVersion(v) { context.questionVersion = v; },
    get fastModeVersion() { return context.fastModeVersion ?? 0; },
    set fastModeVersion(v) { context.fastModeVersion = v; },
    readMarkVersion: 0,
    passiveReadPending: false,
    get knownTurnCount() { return context.knownTurnCount ?? null; },
    set knownTurnCount(v) { context.knownTurnCount = v ?? null; },
    get sideHistoryVersion() { return context.sideHistoryVersion ?? null; },
    set sideHistoryVersion(v) { context.sideHistoryVersion = v ?? null; },
    get notifiedStatus() { return context.notifiedStatus ?? null; },
    set notifiedStatus(v) { context.notifiedStatus = v ?? null; },
    get notifiedPassiveTurnId() { return context.notifiedPassiveTurnId ?? null; },
    set notifiedPassiveTurnId(v) { context.notifiedPassiveTurnId = v ?? null; },
    get notifiedPassiveStartedAtMs() { return context.notifiedPassiveStartedAtMs ?? null; },
    set notifiedPassiveStartedAtMs(v) { context.notifiedPassiveStartedAtMs = v ?? null; },
    get notifiedTokenUsage() { return context.notifiedTokenUsage ?? null; },
    set notifiedTokenUsage(v) { context.notifiedTokenUsage = v ?? null; },
    get notifiedGoal() { return context.notifiedGoal ?? null; },
    set notifiedGoal(v) { context.notifiedGoal = v ?? null; },
    get notifiedQueue() { return context.notifiedQueue ?? null; },
    set notifiedQueue(v) { context.notifiedQueue = v ?? null; },
    get notifiedQueueEdits() { return context.notifiedQueueEdits ?? null; },
    set notifiedQueueEdits(v) { context.notifiedQueueEdits = v ?? null; },
    get notifiedQueueRevision() { return context.notifiedQueueRevision ?? null; },
    set notifiedQueueRevision(v) { context.notifiedQueueRevision = v ?? null; },
    get queueSnapshotVersion() { return context.queueSnapshotVersion ?? null; },
    set queueSnapshotVersion(v) { context.queueSnapshotVersion = v ?? null; },
    get retiredQueueEpochs() { return context.retiredQueueEpochs || (context.retiredQueueEpochs = new Set()); },
    set retiredQueueEpochs(v) { context.retiredQueueEpochs = v; },
    get notifiedQuestions() { return context.notifiedQuestions ?? null; },
    set notifiedQuestions(v) { context.notifiedQuestions = v ?? null; },
    get notifiedFastMode() { return context.notifiedFastMode ?? null; },
    set notifiedFastMode(v) { context.notifiedFastMode = v ?? null; },
    pendingRenderDirty: false,
  };
  const callbacks = typeof context.createMainSessionPanelCallbacks === "function"
    ? context.createMainSessionPanelCallbacks() : {};
  let dataController = null;
  const pane = {
    id: "main-single-source-test",
    mode: "main",
    disposed: false,
    streamKeyPrefix: "pane:main-single-source-test:",
    state: paneState,
    get threadId() { return context.selectedId || ""; },
    get bindingEpoch() { return context.selectionVersion ?? 1; },
    get bindingToken() { return context.selectionToken || ""; },
    isVisible: () => true,
    setFollowMessages(v) { paneState.followMessages = v !== false; },
    setHistoryScrollTop(v) { paneState.historyScrollTop = Number.isFinite(v) ? v : 0; },
    setSessionPlan(v) { paneState.sessionPlan = v ?? null; },
    setClaudeOrder(ids) { paneState.claudeOrder = Array.isArray(ids) ? [...ids] : null; },
    bumpMessageVersion(v = null) {
      paneState.messageVersion = Number.isFinite(v) ? v : paneState.messageVersion + 1;
      return paneState.messageVersion;
    },
    setThreadReadState({ version, failed, bumpVersion = false } = {}) {
      if (bumpVersion) paneState.threadReadVersion += 1;
      else if (Number.isFinite(version)) paneState.threadReadVersion = version;
      if (typeof failed === "boolean") paneState.threadReadFailed = failed;
    },
    setThread(next) { paneState.thread = next ?? null; return paneState.thread; },
    setTurns(next) { paneState.turns = next; return paneState.turns; },
    patchThread(patch, { threadId = null, syncLive = true, broadcast = true } = {}) {
      const targetId = threadId || context.selectedId || "";
      if (!patch || typeof patch !== "object" || !paneState.thread || paneState.thread.id !== targetId) return false;
      paneState.thread = { ...paneState.thread, ...patch };
      if (syncLive) dataController.mirrorThreadMetaToLiveStore?.({ broadcast });
      return true;
    },
    applyQueueSnapshot: (messages, edits, snapshot = null, opts = undefined) =>
      dataController.applyQueueSnapshot(messages, edits, snapshot, opts),
    reloadQueue: () => dataController.reloadQueue(),
    setHistoryState({ initialized, checking, error, cursor, loading, loadingOlder, loadingTurnId, loadingVersion, autoFailed, latestReadFailed } = {}) {
      if (initialized === true) lifecycle = { ...lifecycle, historyFetch: { ...lifecycle.historyFetch, initialized: true } };
      else if (initialized === false) lifecycle = { ...lifecycle, historyFetch: { ...lifecycle.historyFetch, initialized: false } };
      if (checking === true) lifecycle = { ...lifecycle, freshness: "stale" };
      else if (checking === false) lifecycle = { ...lifecycle, freshness: "fresh" };
      if (typeof error === "string") lifecycle = { ...lifecycle, historyFetch: { ...lifecycle.historyFetch, error } };
      if (cursor !== undefined) paneState.historyCursor = cursor ?? null;
      if (typeof loading === "boolean") paneState.historyLoading = loading;
      if (typeof loadingOlder === "boolean") paneState.historyLoadingOlder = loadingOlder;
      if (loadingTurnId !== undefined) paneState.historyLoadingTurnId = loadingTurnId ?? null;
      if (Number.isFinite(loadingVersion)) paneState.historyLoadingVersion = loadingVersion;
      if (typeof autoFailed === "boolean") paneState.historyAutoFailed = autoFailed;
      if (typeof latestReadFailed === "boolean") paneState.latestHistoryReadFailed = latestReadFailed;
    },
    abortReads: reason => dataController.abortReads(reason),
    hasInFlightRead: () => dataController.hasInFlightRead(),
    getInFlightReadState: () => dataController.getInFlightReadState(),
    reloadThread: opts => dataController.reloadThread(opts),
    loadHistory: (older = false, itemsTurnId = null, opts = undefined) => dataController.loadHistory(older, itemsTurnId, opts),
    scheduleReload: delay => dataController.scheduleReload(delay),
    syncLiveStore: opts => dataController.syncLiveStore(opts),
    renderMessages: keep => context.renderMessages?.(keep),
    scheduleMessages: keep => context.scheduleMessages?.(keep),
    updateComposer: () => context.updateComposer?.(),
    handleBusEvent(packet) {
      if (!packet || typeof packet !== "object") return;
      if (packet.kind === "event") {
        dataController.handleEvent(packet.event, packet.params, {
          nativeError: packet.nativeError ?? null,
          ingestResult: packet.ingestResult ?? null,
          editHandoff: packet.editHandoff ?? null,
        });
      } else if (packet.kind === "reverted") {
        if (callbacks.onReverted?.(packet, pane) === true) return;
        dataController.abortReads("会话已回退");
        paneState.turns.clear();
        paneState.transcriptEvents.clear();
        paneState.partialItems.clear();
        paneState.historyCursor = null;
        paneState.claudeOrder = null;
        paneState.knownTurnCount = null;
        dataController.dispatchLifecycle({ type: "MARK_STALE" });
        context.renderMessages?.(false);
        dataController.scheduleReload();
      } else if (packet.kind === "queueChanged") {
        dataController.handleQueueChanged(packet.params);
      } else if (packet.kind === "reload") {
        if (callbacks.onBusReload) callbacks.onBusReload(packet, pane);
        else context.scheduleReload?.();
      } else if (packet.kind === "resync") {
        if (callbacks.onBusResync) callbacks.onBusResync(packet.params, pane);
      } else if (packet.kind === "scheduledMessages") {
        dataController.handleScheduledMessagesChanged(packet.params);
      } else if (packet.kind === "anchoredCompaction") {
        dataController.handleAnchoredCompaction(packet.params, { applied: packet.applied === true });
      }
    },
    async handleReceiptResult(packet) {
      if (!packet || typeof packet !== "object") return;
      const id = context.selectedId || "";
      const runReload = () => (typeof context.reloadThread === "function" ? context.reloadThread() : dataController.reloadThread());
      if (packet.kind === "send_settled") {
        if (packet.action === "editMessage" && packet.completed) {
          if (!packet.editHandoff || packet.editHandoff.needsFullSelect) {
            await context.selectThread?.(id, { closeSidebar: false, force: true });
          } else {
            await runReload();
          }
        } else if (packet.action === "editMessage" && !packet.completed && packet.editFailedAfterRevert) {
          await context.selectThread?.(id, { closeSidebar: false, force: true });
        } else if (!packet.queued) {
          await runReload();
        }
      } else if (packet.kind === "send_404_confirmed") {
        await runReload();
      } else if (packet.kind === "queue_completed") {
        if (packet.action === "steerQueued") await runReload();
        else await dataController.reloadQueue();
      } else if (packet.kind === "queue_failed" && ["pauseQueued", "resumeQueued"].includes(packet.action)) {
        await dataController.reloadQueue();
      } else if (packet.kind === "steer_404_confirmed") {
        context.renderMessages?.();
      }
    },
    dispose() { dataController.dispose(); },
  };
  dataController = context.createSessionDataController({
    paneId: pane.id,
    paneMode: "main",
    fixedThreadId: null,
    getThreadId: () => context.selectedId || "",
    getBindingEpoch: () => context.selectionVersion ?? 1,
    ownerScope: context.privateInputScope(context.session),
    getOwnerScope: () => context.privateInputScope(context.session),
    allowPoll: false,
    recordDiagnostics: false,
    streamKeyPrefix: pane.streamKeyPrefix,
    state: paneState,
    getMessagesEl: () => null,
    isDisposed: () => pane.disposed,
    isVisible: () => true,
    isScopeValid: () => true,
    isActiveThread: () => context.isActiveThread(),
    onRenderMessages: keep => context.renderMessages?.(keep),
    onScheduleMessages: keep => context.scheduleMessages?.(keep),
    onStreamItemUpdate: () => context.scheduleMessages?.(),
    onSyncHistoryButtons() {},
    onSyncTabState() {},
    onSyncPresence() {},
    onSyncSubagentMetaBar() {},
    onThreadLoaded() {},
    onUpdateComposer: () => context.updateComposer?.(),
    onUpdateContextUsage: () => context.updateContextUsage?.(),
    onRenderGoalStatus: () => context.renderGoalStatus?.(),
    onRenderQueueArea: () => context.renderQueueArea?.(),
    onRequestsChanged: () => context.renderApprovals?.(),
    onAsyncQuestionsChanged: () => context.renderApprovals?.(),
    onScheduledMessagesChanged: () => { if (context.selectedId) void context.reloadScheduledMessages?.(context.selectedId, { force: true }); },
    onMarkVisibleRead: () => { void context.markVisibleThreadRead?.(); },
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
    onEventApplied: callbacks.onEventApplied ? (event, params, detail) => callbacks.onEventApplied(event, params, detail, pane) : null,
  });
  context.getMainConversationPane = () => pane;
  context.getSubscribedConversationPanes = (tid, { includeMain = true } = {}) =>
    includeMain && (!tid || tid === context.selectedId) ? [pane] : [];
  context.dispatchToSubscribedPanes = (tid, handler, options = {}) => {
    const deliveredPanes = [];
    const errors = [];
    if (typeof handler !== "function") return { deliveredPanes, mainDelivered: false, errors };
    const panes = context.getSubscribedConversationPanes(tid, options);
    const seen = options.dispatched instanceof Set ? options.dispatched : new Set();
    for (const target of panes) {
      if (!target || target.disposed || seen.has(target)) continue;
      seen.add(target);
      handler(target);
      deliveredPanes.push(target);
    }
    return { deliveredPanes, mainDelivered: deliveredPanes.includes(pane), errors };
  };
  return { pane, dataController };
}

export const app = remoteSource.corpus;

export const currentModelCatalogCacheVersion = Number(app.match(/const modelCatalogCacheVersion = (\d+)/)[1]);

export const channels = await readFile(new URL("../../assets/harness/channels.js", import.meta.url), "utf8");

export const diagnostics = await readFile(new URL("../../assets/harness/diagnostics.js", import.meta.url), "utf8");

export const platform = await readFile(new URL("../../assets/harness/platform.js", import.meta.url), "utf8");

export const eventsClient = await readFile(new URL("../../assets/harness/events-client.js", import.meta.url), "utf8");

export const sessionTools = await readFile(new URL("../../assets/harness/session-tools.js", import.meta.url), "utf8");

export const sessionFiles = await readFile(new URL("../../assets/harness/session-files.js", import.meta.url), "utf8");

export const sessionMenuSource = await readFile(new URL("../../assets/harness/session-menu.js", import.meta.url), "utf8");

export const workspaceOpenInSource = await readFile(new URL("../../assets/harness/features/session/open-in.js", import.meta.url), "utf8");

export const popupSource = await readFile(new URL("../../assets/harness/ui/popup.js", import.meta.url), "utf8");

export const markdownRendererSource = await readFile(new URL("../../assets/harness/markdown-renderer.js", import.meta.url), "utf8");

export const devServerSource = await readFile(new URL("../dev-harness.mjs", import.meta.url), "utf8");

export const markdownSource = await readFile(new URL("../../assets/harness/markdown.js", import.meta.url), "utf8");

// 旧回归用例只加载待测函数；补齐来自真实页面源码的后端上下文，默认仍使用 Codex。
export const backendHelpers = ((sourceSection("function ava", "function new") + "\n" + sourceSection("function applySessionCatalog(")) + (sourceSection("function rememberPer", "let modelsRetryAt =") + "\n" + sourceSection("async function loadI"))
  + (sourceSection("function claudeThrea", "function pri") + "\n" + sourceSection("function claudeC", "function thr") + "\n" + sourceSection("function newChatBack")) + sourceSection("const NEW_DRAFT_KEY =", "function snapshotDraft(")
  + sourceSection("function modelContext(", "function syncBackendModels("))
  + (sourceSection("function conversationBackend(", "function privateInputScope(") + sourceSection("function sessionFilterValue("));

export const vm = {
  ...nodeVm,
  createContext(context = {}, options) {
    for (const [key, value] of Object.entries({
      creating: false, creationBackend: "codex", creationProject: "", selectedId: null, thread: null,
      creationInstanceId: "codex:local", sessionInstanceRequest: null,
      sessionTypes: [{ id: "codex", label: "Codex" }, { id: "claude", label: "Claude" }],
      sessionInstances: [{ id: "codex:local", backend: "codex", label: "Codex · 本机", ready: true, legacyDefault: true },
        { id: "claude:wsl:test", backend: "claude", label: "Claude · WSL · test", ready: true, legacyDefault: true }],
      drafts: new Map(), attachmentDrafts: new Map(), retiredSendPayloads: new WeakSet(),
      draftPermissionChoices: new Map(), draftPermissionBackends: new Map(),
      deleteDraft() {},
      inputDraftEmpty: draft => !draft?.text && !draft?.skills?.length && !draft?.fileMentions?.length
        && !draft?.inlineQuotes?.length && !draft?.attachments?.length && !draft?.quotes?.length
        && !draft?.goalMode && !draft?.scheduledAtMs && !draft?.permissionMode,
      session: null, stream: null, EventSource: { OPEN: 1 }, modelsScope: "codex", modelLoadError: "",
      modelDefaults: {}, modelChoiceVersion: 0, goalVersion: 0, notifiedGoal: null,
      renderClaudeControlNotices() {},
      selectionVersion: 0, modelChoiceVersion: 0,
      claudePendingSetting: () => null,
      selectedDraftFast: false, remoteFastState: null, remoteFastWriting: null, fastModeVersion: 0,
      remoteFastWrites: new Map(),
      draftPermissionChoices: new Map(), permissionSelections: new Map(), permissionWrites: new Map(),
      instancePermissionCatalogs: new Map(), instancePermissionReads: new Map(),
      permissionLabel, permissionModeKnown, permissionOptions, $: () => null,
      rememberedNewChatSettings: () => ({}), newClaudePermissionMode: () => "",
      remoteFastKey: () => "", updateRemoteFast() {}, rememberRemoteFastPreference() {},
      reconcileRemoteFastPreference: value => value,
      messageImageMediaReads: new WeakMap(), messageImageRefreshes: new Map(), messageImageReadSequence: 0,
      syncBackendModels() {}, setConnection() {},
      claudeUsageState: null, resetClaudeUsage() {}, syncClaudeUsage() {}, fitClaudeUsageTip() {},
      resetComposerMetrics() {}, syncComposerMetrics() {}, fitComposerMetrics() {}, normalizeComposerMetrics: () => null,
      syncClientUnreadBadge() {}, startClientUnreadBadgePolling() {}, stopClientUnreadBadgePolling() {},
      promptOptimizationSettingsDialog: null,
      getPromptOptimizationSettingsDialog: () => null,
      syncWorkspaceSidePanelState() {},
      workspaceSidePanel: false,
      appearance: { sessionTypes: { codex: true, claude: false }, sessionFilter: "all" },
      skillCatalogs: new Map(), skillScopeKey: scope => `context:${scope}`,
      transcriptEvents: new Map(), claudeHistoryOrder: null, sessionPlan: null, turnFieldVersions: new Map(),
    })) if (!Object.hasOwn(context, key)) context[key] = value;
    context.appearance.sessionTypes ??= { codex: true, claude: false };
    context.appearance.sessionFilter ??= "all";
    const result = nodeVm.createContext(context, options);
    nodeVm.runInContext(backendHelpers, result);
    nodeVm.runInContext(sourceSection("function compactionInProgress(", "function compactionQueueSendReason("), result);
    nodeVm.runInContext((sourceSection("function retireNativeHistoryTurns(", "function pru") + "\n" + sourceSection("function orderCl", "function mer")), result);
    return result;
  },
};


export const jsonResponse = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
});


// 在单个模块内截取源码片段；省略 end 表示截取到该模块末尾。跨模块片段须分段截取。
export function sourceSection(start, end) {
  return remoteSource.section(start, end);
}


export function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}


export function withMockDom(run) {
  const previousDocument = globalThis.document;
  const makeEl = tag => {
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      textContent: "",
      innerHTML: "",
      children: [],
      attributes: {},
      dataset: {},
      classList: {
        add(...names) { node.className = [node.className, ...names].filter(Boolean).join(" "); },
        contains(name) { return node.className.split(/\s+/u).includes(name); }
      },
      append(...items) {
        for (const item of items) {
          if (item == null) continue;
          node.children.push(typeof item === "string" ? { nodeType: 3, textContent: item } : item);
        }
      },
      replaceChildren(...items) {
        node.children = [];
        node.append(...items);
      },
      setAttribute(name, value) { node.attributes[name] = String(value); },
      getAttribute(name) { return node.attributes[name] ?? null; },
    };
    return node;
  };
  globalThis.document = {
    createElement: tag => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
  };
  try {
    return run();
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
}


export function collectText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (node.nodeType === 3) return node.textContent || "";
  if (node.children?.length) return node.children.map(collectText).join("");
  return node.textContent || "";
}


export function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) findNodes(child, predicate, out);
  return out;
}


export function elementMock() {
  const node = { tagName: "DIV", children: [], append(...items) {
    for (const item of items) node.children.push(typeof item === "string" ? { nodeType: 3, textContent: item } : item);
  } };
  return node;
}

export const settle = () => new Promise(resolve => setImmediate(resolve));
