import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHarnessModuleLoader, withHarnessMocks } from "../harness-esm-loader.mjs";
import * as realComposerRules from "../../assets/harness/features/composer/composer-rules.js";
import * as realLocalInputs from "../../assets/harness/local-inputs.js";

const activeHarnessCleanups = [];
afterEach(() => {
  while (activeHarnessCleanups.length) {
    const cleanup = activeHarnessCleanups.pop();
    try { cleanup(); } catch {}
  }
});

let harnessInstanceSeq = 0;

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: key => (store.has(String(key)) ? store.get(String(key)) : null),
    setItem: (key, value) => { store.set(String(key), String(value)); },
    removeItem: key => { store.delete(String(key)); },
    clear: () => { store.clear(); },
  };
}

async function createEditHandoffHarness({
  threadId,
  backend = "codex",
  turns = [],
  olderCursor = null,
  historyInitialized = true,
  capabilities = { messageEdit: true, messageEditHistory: true, messageEditModelSettings: true },
  sessionConfig = null,
  apiHandler = null,
} = {}) {
  const instanceTag = ++harnessInstanceSeq;
  let ridSeq = 0;
  const selectCalls = [];
  const reloadCalls = [];
  const renderSnapshots = [];
  const sidebarCalls = [];
  const notices = [];
  const copiedTexts = [];
  const recoveredInputs = [];
  let copySucceeds = true;
  const removedLiveStores = [];
  const removedCaches = [];
  const domSections = new Map();
  let renderCount = 0;
  let scheduleCount = 0;

  const makeEl = (tag, className = "", text = "") => {
    const tokens = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const el = {
      tagName: tag.toUpperCase(), className, textContent: text, value: "", rows: 0, id: "",
      hidden: false, disabled: false, readOnly: false, children: [], attrs: {}, dataset: {},
      parentNode: null,
      style: { height: "" },
      classList: {
        toggle(name, force) {
          const next = force === undefined ? !tokens.has(name) : Boolean(force);
          if (next) tokens.add(name); else tokens.delete(name);
          return next;
        },
        contains(name) { return tokens.has(name); },
      },
      append(...nodes) {
        for (const node of nodes) {
          if (node && typeof node === "object") node.parentNode = el;
          el.children.push(node);
        }
      },
      insertBefore(node, ref) {
        if (!node) return node;
        if (node.parentNode) node.remove?.();
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx >= 0) el.children.splice(idx, 0, node);
        else el.children.push(node);
        if (typeof node === "object") node.parentNode = el;
        return node;
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
      },
      setAttribute(k, v) { el.attrs[k] = String(v); },
      removeAttribute(k) { delete el.attrs[k]; },
      focus() {},
    };
    return el;
  };

  const threadObj = {
    id: threadId,
    backend,
    status: { type: "idle" },
    editHistoryHead: "head-initial",
    messageEditReady: true,
    editableMessage: turns.length
      ? { turnId: turns.at(-1).id, messageId: turns.at(-1).items?.[0]?.id }
      : null,
    requests: [],
    queuedMessages: [],
    queuedEdits: [],
    capabilities,
  };

  const turnsMap = new Map(turns.map(turn => [turn.id, structuredClone(turn)]));
  const transcriptEventsMap = new Map();
  const partialItemsSet = new Set();
  const turnVersionsMap = new Map();
  const itemVersionsMap = new Map();
  const turnFieldVersionsMap = new Map();
  const renderedItemsMap = new Map();
  const renderedActivitiesMap = new Map();

  let selectedId = threadId;
  let selectionVersion = 1;
  let selectionToken = "sel-tok-1";
  let creating = false;
  let thread = threadObj;
  let sessionPlan = null;
  let claudeHistoryOrder = null;
  let historyLoading = false;
  let historyLoadingOlder = false;
  let historyLoadingTurnId = null;
  let historyLoadingVersion = -1;
  let historyAutoFailed = false;
  let latestHistoryReadFailed = false;
  let followMessages = true;
  let historyScrollTop = 0;
  let messageVersion = 0;
  let threadReadVersion = 0;
  let threadReadFailed = false;
  let statusVersion = 0;
  let tokenUsageVersion = 0;
  let goalVersion = 0;
  let queueVersion = 0;
  let questionVersion = 0;
  let fastModeVersion = 0;
  let knownTurnCount = null;
  let sideHistoryVersion = null;
  let notifiedStatus = { type: "idle" };
  let notifiedPassiveTurnId = null;
  let notifiedPassiveStartedAtMs = null;
  let notifiedTokenUsage = null;
  let notifiedGoal = null;
  let notifiedQueue = null;
  let notifiedQueueEdits = [];
  let notifiedQueueRevision = null;
  let queueSnapshotVersion = null;
  let retiredQueueEpochs = new Set();
  let notifiedQuestions = [];
  let notifiedFastMode = null;

  let customReadCache = { get: async () => null, put: async () => {}, remove: async () => {} };
  const readCacheProxy = {
    get: (...args) => customReadCache.get?.(...args),
    put: (...args) => customReadCache.put?.(...args),
    remove: (...args) => customReadCache.remove?.(...args),
  };

  let activeSubmitCapture = null;
  let outerPaneRegistry = null;

  // 隔离一份真实 live-store.js 实例，外层 loader 对其 removeLiveThreadStore 记账并透传全部真实方法。
  const liveStoreInnerLoader = createHarnessModuleLoader({
    mocks: {
      "features/appearance/theme.js": {
        appearance: { liveThreadCacheLimit: 8 },
        liveThreadCacheDefault: 4,
        liveThreadCacheMin: 1,
        liveThreadCacheMax: 20,
      },
      "core/pane-registry.js": {
        isProtectedLiveThread: id => (outerPaneRegistry ? outerPaneRegistry.isProtectedLiveThread(id) : Boolean(id && id === selectedId)),
      },
      "features/conversation/history-state.js": {
        completedItem: item => Boolean(item && (
          ["completed", "failed", "interrupted", "declined", "cancelled", "canceled"].includes(item.status)
          || item.remoteItemCompleted === true || item.completed === true
        )),
        storedTranscriptEventTypes: new Set(["contextCompaction", "modelChanged"]),
      },
    },
  });
  activeHarnessCleanups.push(() => liveStoreInnerLoader.dispose());
  const realLiveStoreMod = await liveStoreInnerLoader.importModule("features/conversation/live-store.js");
  const liveStoreProxy = {
    ...realLiveStoreMod,
    removeLiveThreadStore(scope, id) {
      removedLiveStores.push({ scope, id });
      return realLiveStoreMod.removeLiveThreadStore(scope, id);
    },
  };

  let sentDisplayMod = null;
  let messageEditMod = null;
  let pendingMod = null;

  const hooks = {
    scheduleReload() {},
    rememberTranscript() {},
    renderMessages: null,
    scheduleMessages: null,
    reloadThread: null,
    resolvePending: null,
  };

  const memorySessionStorage = createMemoryStorage();
  const mockEventSource = { OPEN: 1, CONNECTING: 0, CLOSED: 2 };
  const loader = createHarnessModuleLoader({
    globals: {
      document: { hidden: false, querySelectorAll: () => [] },
      sessionStorage: memorySessionStorage,
      window: { dispatchEvent() {} },
      CustomEvent: class CustomEvent { constructor(type) { this.type = type; } },
      EventSource: mockEventSource,
    },
    mocks: {
      "ui/dom.js": {
        $: () => ({ focus() {}, querySelector: () => null, value: "" }),
        element: makeEl,
        button: (text, label, onclick, className) => { const el = makeEl("button", className, text); el.onclick = onclick; return el; },
      },
      "ui/button.js": {
        BUTTON_HEIGHTS: { sm: 32, md: 36, lg: 40 },
        BUTTON_MIN_WIDTHS: { sm: 48, md: 54, lg: 60 },
        BUTTON_SIZES: ["sm", "md", "lg"],
        BUTTON_VARIANTS: ["secondary", "primary", "text", "danger", "danger-soft", "accent"],
        applyButton: node => node,
        createButton: ({ label, className, onClick }) => { const el = makeEl("button", className, label); el.onclick = onClick || null; return el; },
        setButtonLabel: (node, label) => { if (node) node.textContent = label; },
        setButtonLoading: (node, loading, opts = {}) => { node.disabled = Boolean(loading || opts.disabled); },
      },
      "ui/clipboard.js": {
        copyText: async text => { copiedTexts.push(text); return copySucceeds; },
        copyRichContent: async () => copySucceeds,
        serializeRichSkillSelection: () => "",
        readClipboardText: async () => "",
        readClipboardContent: async () => null,
        copyImage: async () => copySucceeds,
      },
      "ui/icons.js": {
        icon: name => makeEl("span", `ui-icon-${name}`),
        promptOptimizationIcon: () => makeEl("span", "ui-icon-prompt-optimize"),
        productLogo: () => makeEl("span", "ui-logo"),
        productLogoSrc: () => "",
        syncProductLogos() {},
        syncSessionActiveAnimations() {},
        installSessionActiveAnimationSync() {},
      },
      "ui/notice.js": {
        notice: (msg, isError = false) => { notices.push({ msg, isError }); },
        syncNoticeOwner() {},
      },
      "ui/scroll-follow.js": {
        initTrackedScroll() {},
        isElementLayoutVisible: () => true,
        markTrackedScrollHidden() {},
        restoreTrackedScrollPosition() {},
        setTrackedScrollFollow() {},
        setTrackedScrollRestoring() {},
      },
      "platform.js": { isAndroidContainer: () => false },
      "channels.js": {
        handleRemoteChannelEvent: () => false,
        remoteChannelRoutes: [],
        setRemoteChannelMeasurements() {},
        remoteMediaCandidates: p => (p ? [p] : []),
        remoteMediaUrl: p => p || "",
      },
      "diagnostics.js": { receiveDiagnosticRequest() {}, recordDiagnostic() {} },
      "format.js": { formatDurationMs: v => String(v) },
      "markdown.js": {
        isMarkdownRendererReady: () => true,
        waitForMarkdownRenderer: async () => {},
        stripGoalSentinelForDisplay: v => v,
      },
      "background-tasks.js": {
        preserveBackgroundTaskSnapshot: v => v,
        updateSessionMenuAria() {},
      },
      "local-inputs.js": {
        ...realLocalInputs,
        stagedImageUrl: img => img?.url || realLocalInputs.stagedImageUrl(img),
      },
      "recovery-store.js": { recoveryStorageMessage: e => String(e?.message || e) },
      "core/util.js": { randomId: () => `edit-rid-${++ridSeq}` },
      "core/stores.js": {
        readCache: readCacheProxy,
        transcriptCache: {
          get: () => null,
          put() {},
          remove: (dev, id) => { removedCaches.push({ dev, id }); },
          takeView: () => null,
        },
        recoveryStore: {
          activate: async () => {},
          put: async () => {},
          remove: async () => {},
          delete: async () => {},
        },
      },
      "features/api.js": {
        api: async (path, payload) => (apiHandler ? await apiHandler(path, payload) : { ok: true }),
        receiptResultState: r => r?.state || "completed",
        operationErrorState: () => "failed",
      },
      "features/main-navigation.js": { isElvesClient: () => true },
      "features/shell-state.js": { sessionMenu: null, sessionTools: null },
      "features/settings/shared-state.js": { sharedSettingsState: { settings: {} } },
      "features/approval-state.js": {
        blockingRequestState: () => ({ generation: 0 }),
        replaceAsyncQuestions() {},
        replaceBlockingRequests() {},
      },
      "features/approval-requests.js": {
        mergeBlockingRequestsRead: (_id, reqs) => reqs || [],
        applyBlockingRequestsSnapshot() {},
        invalidateBlockingRequests() {},
        syncAsyncQuestionsInBlockingState() {},
      },
      "features/conversation/compaction.js": {
        compactionLocked: () => false,
        compactionVersion: 0,
        currentCompaction: () => null,
        normalizeCompaction: v => v,
        reconcileCompaction() {},
        checkPendingCompactionReceipt() {},
        receiveCompactionLifecycle() {},
      },
      "features/conversation/event-sync.js": {
        pendingPassiveReadThreadId: null,
        pendingOpenReadVersion: null,
        setPendingPassiveReadThreadId: v => v,
        setPendingOpenReadVersion: v => v,
        scheduleReload: (...args) => hooks.scheduleReload(...args),
        scheduleSidebarRefresh() {},
      },
      "features/conversation/selection-state.js": { syncThreadHash() {} },
      "features/conversation/stream-pacer.js": {
        clearStreamPacer() {},
        flushMainStreamPacer() {},
        flushStreamPacer() {},
        seedStreamPacerFromTurns() {},
      },
      "features/conversation/transcript-events.js": {
        enrichTurnTranscriptEvents: value => value,
        mergeItemProjection: (prev, next) => ({ ...(prev || {}), ...(next || {}) }),
        mergeRemoteImageProjection: (_prev, _snap, item) => item,
        mergeTranscriptEvents() {},
        mergeTranscriptEventEntry: (targetMap, entry) => {
          if (!targetMap || typeof entry?.turnId !== "string" || typeof entry?.item?.id !== "string") return false;
          if (!["contextCompaction", "modelChanged"].includes(entry.item.type)) return false;
          targetMap.set(`${entry.turnId}:${entry.item.id}`, { turnId: entry.turnId, item: entry.item, beforeItemId: entry.beforeItemId ?? null });
          return true;
        },
        refreshTranscriptEvents() {},
        replaceTranscriptEvents() {},
      },
      "features/conversation/transcript.js": {
        cancelPendingTranscriptPersist() {},
        rememberTranscript: (...args) => hooks.rememberTranscript(...args),
        resetMessages() {},
      },
      "features/conversation/fork.js": {
        openForkResult: async () => {},
        validForkResult: () => true,
      },
      "features/conversation/live-store.js": liveStoreProxy,
      "features/conversation/receipt-context.js": {
        receiptStorageKey: `elves-pending-${instanceTag}`,
        receiptBelongsHere: () => true,
        receiptInView: r => !r?.payload?.threadId || r.payload.threadId === selectedId,
        receiptOwnerKey: p => (p?.threadId ? `thread:${p.threadId}` : ""),
        receiptSurface: "main",
        captureReceiptOwner: payload => ({ payload }),
        beginReceiptActivity: () => {
          if (activeSubmitCapture) {
            const capture = activeSubmitCapture;
            activeSubmitCapture = null;
            let resolveDone;
            const donePromise = new Promise(resolve => { resolveDone = resolve; });
            capture(donePromise);
            return () => { resolveDone(); };
          }
          return () => {};
        },
        receiptActivityForThread: () => null,
        receiptNotice: (_cur, msg, isError = false) => { notices.push({ msg, isError }); },
        syncReceiptActivity() {},
      },
      "features/composer/drafts.js": {
        rememberDraft() {},
        recoveryGeneration: 1,
        recoveryScope: "dev-1",
        setRecoveryScope() {},
        smallInputStorageRecord: () => null,
        snapshotDraft: () => ({ text: "", skills: [], attachments: [], goalMode: null }),
        submittedDrafts: new WeakMap(),
      },
      "features/composer/draft-restore.js": {
        clearSubmittedDraft() {},
        recoverFailedInput: async record => { recoveredInputs.push(record); },
        restorePrivateInputs: async () => {},
      },
      "features/composer/composer-rules.js": {
        ...realComposerRules,
        isAppleTouchShortcutPlatform: () => false,
        isTouchOnlyShortcutEnvironment: () => false,
        normalizeSendShortcut: () => "enter",
        resolveSendShortcutAction: () => "send",
      },
      "features/composer/file-mentions.js": { isMentionOwnedByInlineFileMentions: () => false },
      "features/composer/model-choice.js": { currentModelId: () => "" },
      "features/composer/model-catalog.js": {
        reconcileRemoteFastPreference: v => v,
        rememberRemoteFastPreference() {},
      },
      "features/composer/metrics.js": { updateContextUsage() {} },
      "features/composer/new-chat-settings.js": { selectCreatedThread: async () => {} },
      "features/composer/prompt-editor.js": {
        focusPromptEditor() {},
        promptPlainText: el => el?.value || el?.textContent || "",
        resizeEditorInput() {},
        writePromptContent() {},
      },
      "features/composer/scheduled-message.js": {
        applyScheduledMessageWithdrawal: async () => {},
        reloadScheduledMessages: async () => {},
        retireScheduledMessageRead() {},
      },
      "features/composer/send-state.js": { sending: null },
      "features/composer/skills.js": { refreshSkillCatalog: async () => {} },
      "features/quotes/render.js": {
        closeQuotePreviewPopover() {},
        renderComposerQuotesBar: () => null,
      },
      "features/messages/media-state.js": {
        messageImageReadSequence: 0,
        setMessageImageReadSequence: v => v,
      },
      "features/messages/subagents.js": { isSubagentItem: () => false },
      "features/messages/user-content.js": {
        messageCopyText: item => (item.content || []).filter(p => p.type === "text").map(p => p.text).join("\n") || item.text || "",
        messageEditText: item => (item.content || []).filter(p => p.type === "text").map(p => p.text).join("\n") || item.text || "",
        textContent: item => (item.content || []).filter(p => p.type === "text").map(p => p.text).join("\n") || item.text || "",
        markVisibleThreadRead: async () => {},
      },
      "features/queue/queue.js": {
        applyQueueReorderResult() {},
        confirmQueuedSteerDisplay() {},
        reconcileQueuedEditRecovery() {},
        reloadQueue: async () => {},
      },
      "features/queue/queued-edit-recovery.js": { checkQueuedMessageEdit: async () => null },
      "features/queue/queued-edit.js": {
        applyWithdrawnQueuedMessageDraft() {},
        completeQueuedEditAction() {},
        finishQueuedMessageEdit() {},
      },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        getPaneEditingQueuedMessage: () => null,
        pendingSteer: null,
        queuedActionBusy: new Set(),
        queuedEditActions: new Set(["beginQueuedEdit", "editQueued", "cancelQueuedEdit"]),
        queuedEditById: () => null,
        queuedEdits: new Map(),
        queueMessageDisplayPrompt: m => m?.text || "",
        queueMessageIdentity: m => m?.clientUserMessageId || m?.id,
        queueMessageQuotes: m => m?.quotes || [],
        queueMessageText: m => m?.text || "",
        queueSnapshotRemovedMessage: () => false,
        setPendingSteer: v => v,
        syncEditableMessageMetadata() {},
      },
      "features/goal/composer.js": {
        goalComposerStorageRecord: v => v,
        validGoalComposerDraft: () => false,
      },
      "features/goal/composer-submission.js": {
        applyGoalComposerReceipt: async () => "done",
        updateGoalComposerPending() {},
      },
      "features/goal/state.js": {
        antigravityUnsupportedGoalControl: () => "",
        goalComposerAction: () => false,
        goalComposerRecoveries: new Map(),
        goalReceiptOutcome: () => null,
        goalSubmissionState: () => null,
        hydrateGoalComposerRecord: v => v,
      },
      "features/session/action-capabilities.js": {
        threadSentMessageEditAllowed: () => thread?.messageEditReady === true,
      },
      "features/session/capabilities.js": {
        antigravityThreadId: id => backend === "antigravity" && id === threadId,
        backendAvailable: () => true,
        backendConnected: () => true,
        claudeThreadId: id => backend === "claude" && id === threadId,
        isActiveThread: () => ["active", "inProgress", "running"].includes(thread?.status?.type || thread?.status),
        normalizeRelatedView: v => v,
        panePollingEnabled: () => false,
        privateInputScope: s => s?.device?.id || "",
        threadActionReadOnly: () => false,
        threadReadOnly: () => false,
      },
      "features/session/connection.js": {
        refreshConnectedSession: async () => {},
        setConnection() {},
      },
      "features/session/instances.js": { threadLocation: () => "local" },
      "features/session/related.js": {
        applyRelatedThreadMetadata() {},
        clearMissingThreadSelection: async () => {},
        isMissingThreadError: () => false,
        retireNativeSideThreads() {},
        sideThreadExpired: () => false,
      },
      "features/session/related-state.js": {
        relatedMenuTimer: null,
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        setRelatedMenuTimer: v => v,
        setRelatedSessionView: v => v,
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/session/thread-display.js": {
        rememberBackgroundThreadDisplay() {},
        rememberThreadDisplay() {},
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/thread-deletion.js": { applyThreadDeletion() {} },
      "features/sidebar/list-state.js": {
        applySidebarThreadOutcome() {},
        applySidebarThreadQueue() {},
        applySidebarThreadReadState() {},
        applySidebarThreadStarted() {},
        applySidebarThreadStatus() {},
        applySidebarThreadTitle() {},
        sidebarDeferredReadRefreshIds: new Set(),
        sidebarPriorityRefreshSuppressions: new Map(),
        sidebarReadRefreshSuppressions: new Map(),
      },
    },
  });

  // 真实加载核心状态、单源数据流、历史合并、实时事件、编辑与回执模块
  activeHarnessCleanups.push(() => loader.dispose());
  const coreStateMod = await loader.importModule("core/state.js");
  const coreActionsMod = await loader.importModule("core/actions.js");
  const paneRegistryMod = await loader.importModule("core/pane-registry.js");
  outerPaneRegistry = paneRegistryMod;
  const connectionStateMod = await loader.importModule("features/session/connection-state.js");
  const threadCacheMod = await loader.importModule("features/session/thread-cache.js");
  const sessionModelMod = await loader.importModule("features/conversation/session-model.js");
  const historyStateMod = await loader.importModule("features/conversation/history-state.js");
  const pendingStateMod = await loader.importModule("features/conversation/pending-state.js");
  const receiptRegistryMod = await loader.importModule("features/conversation/receipt-registry.js");
  const pendingStoreMod = await loader.importModule("features/conversation/pending-store.js");
  sentDisplayMod = await loader.importModule("features/queue/sent-display.js");
  messageEditMod = await loader.importModule("features/messages/message-edit.js");
  const historyMod = await loader.importModule("features/conversation/history.js");
  const sessionReaderMod = await loader.importModule("features/conversation/session-reader.js");
  const eventsMod = await loader.importModule("features/conversation/events.js");
  const windowedTranscriptMod = await loader.importModule("features/conversation/windowed-transcript.js");
  const windowController = windowedTranscriptMod.createWindowedTranscriptController();
  pendingMod = await loader.importModule("features/conversation/pending.js");

  coreStateMod.setSession(
    sessionConfig || { device: { id: "dev-1", createdAtMs: 1 }, capabilities: { queueSendRecovery: true, messageEditModelSettings: true } }
  );
  coreStateMod.setConnected(true);
  coreStateMod.setBusy(false);
  coreStateMod.setStopping(false);
  coreStateMod.setPageLeaving(false);
  coreStateMod.setNativeConnectionVersion(1);
  threadCacheMod.setReadScope(null);

  const isMapLike = v => Boolean(v && typeof v.get === "function" && typeof v.set === "function" && typeof v.entries === "function");
  const isSetLike = v => Boolean(v && typeof v.add === "function" && typeof v.has === "function" && typeof v.values === "function" && typeof v.set !== "function");

  let lifecycle = sessionModelMod.createSessionLifecycleState();
  if (historyInitialized !== false) {
    lifecycle = { ...lifecycle, historyFetch: { ...lifecycle.historyFetch, initialized: true }, freshness: "fresh" };
  }

  const paneState = {
    get threadId() { return selectedId || ""; },
    set threadId(v) { selectedId = v || null; },
    get bindingEpoch() { return selectionVersion; },
    set bindingEpoch(v) { selectionVersion = v; },
    get bindingToken() { return selectionToken; },
    set bindingToken(v) { selectionToken = v; },
    get creating() { return creating === true; },
    set creating(v) { creating = v === true; },
    get thread() { return thread; },
    set thread(v) { thread = v ?? null; },
    get turns() { return turnsMap; },
    set turns(next) {
      if (isMapLike(next) && next !== turnsMap) {
        turnsMap.clear();
        for (const [k, v] of next.entries()) turnsMap.set(k, v);
      }
    },
    get transcriptEvents() { return transcriptEventsMap; },
    set transcriptEvents(next) {
      if (isMapLike(next) && next !== transcriptEventsMap) {
        transcriptEventsMap.clear();
        for (const [k, v] of next.entries()) transcriptEventsMap.set(k, v);
      }
    },
    get turnVersions() { return turnVersionsMap; },
    get itemVersions() { return itemVersionsMap; },
    get turnFieldVersions() { return turnFieldVersionsMap; },
    get renderedItems() { return renderedItemsMap; },
    get renderedTurns() { return domSections; },
    get renderedActivities() { return renderedActivitiesMap; },
    get partialItems() { return partialItemsSet; },
    set partialItems(next) {
      if (isSetLike(next) && next !== partialItemsSet) {
        partialItemsSet.clear();
        for (const v of next.values()) partialItemsSet.add(v);
      }
    },
    get sessionPlan() { return sessionPlan; },
    set sessionPlan(v) { sessionPlan = v ?? null; },
    get claudeOrder() { return claudeHistoryOrder; },
    set claudeOrder(v) { claudeHistoryOrder = v ?? null; },
    claudeOrderVersion: 0,
    get lifecycle() { return lifecycle; },
    set lifecycle(v) { lifecycle = v; },
    get historyInitialized() { return lifecycle.historyFetch.initialized; },
    get historyError() { return lifecycle.historyFetch.error; },
    get transcriptChecking() { return lifecycle.freshness === "stale"; },
    get threadMissing() { return sessionModelMod.isSessionMissing(lifecycle); },
    get threadMissingChecking() { return sessionModelMod.isSessionMissingChecking(lifecycle); },
    get historyLoading() { return historyLoading; },
    set historyLoading(v) { historyLoading = v === true; },
    get historyLoadingOlder() { return historyLoadingOlder; },
    set historyLoadingOlder(v) { historyLoadingOlder = v === true; },
    get historyLoadingTurnId() { return historyLoadingTurnId; },
    set historyLoadingTurnId(v) { historyLoadingTurnId = v ?? null; },
    get historyLoadingVersion() { return historyLoadingVersion; },
    set historyLoadingVersion(v) { historyLoadingVersion = v; },
    get historyAutoFailed() { return historyAutoFailed; },
    set historyAutoFailed(v) { historyAutoFailed = v === true; },
    get latestHistoryReadFailed() { return latestHistoryReadFailed; },
    set latestHistoryReadFailed(v) { latestHistoryReadFailed = v === true; },
    get followMessages() { return followMessages; },
    set followMessages(v) { followMessages = v !== false; },
    get historyScrollTop() { return historyScrollTop; },
    set historyScrollTop(v) { historyScrollTop = v ?? 0; },
    get messageVersion() { return messageVersion; },
    set messageVersion(v) { messageVersion = v; },
    get threadReadVersion() { return threadReadVersion; },
    set threadReadVersion(v) { threadReadVersion = v; },
    get threadReadFailed() { return threadReadFailed; },
    set threadReadFailed(v) { threadReadFailed = v === true; },
    get statusVersion() { return statusVersion; },
    set statusVersion(v) { statusVersion = v; },
    get tokenUsageVersion() { return tokenUsageVersion; },
    set tokenUsageVersion(v) { tokenUsageVersion = v; },
    get goalVersion() { return goalVersion; },
    set goalVersion(v) { goalVersion = v; },
    get queueVersion() { return queueVersion; },
    set queueVersion(v) { queueVersion = v; },
    get questionVersion() { return questionVersion; },
    set questionVersion(v) { questionVersion = v; },
    get fastModeVersion() { return fastModeVersion; },
    set fastModeVersion(v) { fastModeVersion = v; },
    readMarkVersion: 0,
    passiveReadPending: false,
    get knownTurnCount() { return knownTurnCount; },
    set knownTurnCount(v) { knownTurnCount = v ?? null; },
    get sideHistoryVersion() { return sideHistoryVersion; },
    set sideHistoryVersion(v) { sideHistoryVersion = v ?? null; },
    get notifiedStatus() { return notifiedStatus; },
    set notifiedStatus(v) { notifiedStatus = v ?? null; },
    get notifiedPassiveTurnId() { return notifiedPassiveTurnId; },
    set notifiedPassiveTurnId(v) { notifiedPassiveTurnId = v ?? null; },
    get notifiedPassiveStartedAtMs() { return notifiedPassiveStartedAtMs; },
    set notifiedPassiveStartedAtMs(v) { notifiedPassiveStartedAtMs = v ?? null; },
    get notifiedTokenUsage() { return notifiedTokenUsage; },
    set notifiedTokenUsage(v) { notifiedTokenUsage = v ?? null; },
    get notifiedGoal() { return notifiedGoal; },
    set notifiedGoal(v) { notifiedGoal = v ?? null; },
    get notifiedQueue() { return notifiedQueue; },
    set notifiedQueue(v) { notifiedQueue = v ?? null; },
    get notifiedQueueEdits() { return notifiedQueueEdits; },
    set notifiedQueueEdits(v) { notifiedQueueEdits = v ?? null; },
    get notifiedQueueRevision() { return notifiedQueueRevision; },
    set notifiedQueueRevision(v) { notifiedQueueRevision = v ?? null; },
    get queueSnapshotVersion() { return queueSnapshotVersion; },
    set queueSnapshotVersion(v) { queueSnapshotVersion = v ?? null; },
    get retiredQueueEpochs() { return retiredQueueEpochs; },
    set retiredQueueEpochs(v) { retiredQueueEpochs = v; },
    get notifiedQuestions() { return notifiedQuestions; },
    set notifiedQuestions(v) { notifiedQuestions = v ?? null; },
    get notifiedFastMode() { return notifiedFastMode; },
    set notifiedFastMode(v) { notifiedFastMode = v ?? null; },
    pendingRenderDirty: false,
  };

  const defaultRenderMessages = () => {
    renderCount += 1;
    const displayed = sentDisplayMod.withSentMessageDisplays();
    const edit = messageEditMod.editingMessage;
    // 模拟 history-view.js 复用未变轮次 DOM section 节点
    const seen = new Set();
    for (const t of displayed) {
      if (!domSections.has(t.id)) domSections.set(t.id, { turnId: t.id, nodeToken: Symbol(t.id) });
      seen.add(t.id);
    }
    for (const key of [...domSections.keys()]) if (!seen.has(key)) domSections.delete(key);
    renderSnapshots.push({
      turns: Array.from(displayed, t => ({
        id: t.id,
        status: t.status,
        sectionRef: domSections.get(t.id),
        items: Array.from(t.items || [], item => ({
          id: item.id,
          type: item.type,
          clientId: item.clientId,
          remoteConfirmedInput: Boolean(item.remoteConfirmedInput),
          editing: Boolean(edit && edit.threadId === selectedId && edit.messageId === item.id),
          text: Array.from(item.content || []).filter(p => p.type === "text").map(p => p.text).join("\n") || item.text || "",
          contentTypes: Array.from(item.content || [], p => p.type),
          fileAttachments: Array.from(item.fileAttachments || []),
          remoteImages: Array.from(item.remoteImages || []),
        })),
      })),
      editing: Boolean(edit),
    });
  };
  hooks.renderMessages = defaultRenderMessages;
  hooks.scheduleMessages = () => {
    scheduleCount += 1;
    hooks.renderMessages();
  };
  hooks.resolvePending = (...args) => pendingMod.resolvePending(...args);

  let dataController = null;
  const callbacks = historyMod.createMainSessionPanelCallbacks();
  const pane = {
    id: `main-edit-handoff-${instanceTag}`,
    mode: "main",
    disposed: false,
    streamKeyPrefix: `pane:main-edit-handoff-${instanceTag}:`,
    state: paneState,
    windowController,
    composer: { state: { selectedModel: "", selectedEffort: "", quotedReferences: [], selectedInlineQuotes: [] } },
    get threadId() { return selectedId || ""; },
    get bindingEpoch() { return selectionVersion; },
    get bindingToken() { return selectionToken; },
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
    patchThread(patch, { threadId: targetTid = null, syncLive = true, broadcast = true } = {}) {
      const targetId = targetTid || selectedId || "";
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
      if (cursor !== undefined) windowController.setOlderCursor(cursor ?? null);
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
    renderMessages: keep => hooks.renderMessages(keep),
    scheduleMessages: keep => hooks.scheduleMessages(keep),
    updateComposer() {},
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
        windowController.setOlderCursor(null);
        paneState.claudeOrder = null;
        paneState.knownTurnCount = null;
        dataController.dispatchLifecycle({ type: "MARK_STALE" });
        hooks.renderMessages(false);
        dataController.scheduleReload();
      } else if (packet.kind === "queueChanged") {
        dataController.handleQueueChanged(packet.params);
      } else if (packet.kind === "reload") {
        if (callbacks.onBusReload) callbacks.onBusReload(packet, pane);
        else hooks.scheduleReload();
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
      const id = selectedId || "";
      const runReload = () => hooks.reloadThread();
      if (packet.kind === "send_settled") {
        if (packet.action === "editMessage" && packet.completed) {
          if (!packet.editHandoff || packet.editHandoff.needsFullSelect) {
            selectCalls.push({ id, opts: { closeSidebar: false, force: true } });
          } else {
            await runReload();
          }
        } else if (packet.action === "editMessage" && !packet.completed && packet.editFailedAfterRevert) {
          selectCalls.push({ id, opts: { closeSidebar: false, force: true } });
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
        hooks.renderMessages();
      }
    },
    dispose() { dataController?.dispose(); },
  };

  dataController = sessionReaderMod.createSessionDataController({
    paneId: pane.id,
    paneMode: "main",
    fixedThreadId: null,
    getThreadId: () => selectedId || "",
    getBindingEpoch: () => selectionVersion,
    ownerScope: coreStateMod.session?.device?.id || "",
    getOwnerScope: () => coreStateMod.session?.device?.id || "",
    allowPoll: false,
    recordDiagnostics: false,
    streamKeyPrefix: pane.streamKeyPrefix,
    state: paneState,
    windowController,
    getMessagesEl: () => null,
    isDisposed: () => pane.disposed,
    isVisible: () => true,
    isScopeValid: () => true,
    isActiveThread: () => ["active", "inProgress", "running"].includes(thread?.status?.type || thread?.status),
    onRenderMessages: keep => hooks.renderMessages(keep),
    onScheduleMessages: keep => hooks.scheduleMessages(keep),
    onStreamItemUpdate: () => hooks.scheduleMessages(),
    onSyncHistoryButtons() {},
    onSyncTabState() {},
    onSyncPresence() {},
    onSyncSubagentMetaBar() {},
    onThreadLoaded() {},
    onUpdateComposer() {},
    onUpdateContextUsage() {},
    onRenderGoalStatus() {},
    onRenderQueueArea() {},
    onRequestsChanged() {},
    onAsyncQuestionsChanged() {},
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

  paneRegistryMod.registerMainConversationPane(pane);

  let inFlightDirectReads = 0;
  const readHistoryPage = async (older = false, _ver = null, itemsTurnId = null) => {
    inFlightDirectReads += 1;
    try {
      if (inFlightDirectReads === 1) return await pane.loadHistory(older, itemsTurnId);
      // 模拟测试并发重叠的独立历史请求（例如编辑前发起的旧读取尚未返回，同时静默 reload 发出新读取），
      // 仍走同一真实生产 createSessionDataController + applyHistoryPageToState。
      const cbs = historyMod.createMainSessionPanelCallbacks();
      const peer = sessionReaderMod.createSessionDataController({
        paneId: `${pane.id}:overlap-${inFlightDirectReads}`,
        paneMode: "main",
        fixedThreadId: null,
        getThreadId: () => selectedId || "",
        getBindingEpoch: () => selectionVersion,
        ownerScope: coreStateMod.session?.device?.id || "",
        getOwnerScope: () => coreStateMod.session?.device?.id || "",
        allowPoll: false,
        recordDiagnostics: false,
        streamKeyPrefix: pane.streamKeyPrefix,
        state: pane.state,
        windowController,
        getMessagesEl: () => null,
        isDisposed: () => pane.disposed,
        isVisible: () => true,
        isScopeValid: () => true,
        isActiveThread: () => ["active", "inProgress", "running"].includes(thread?.status?.type || thread?.status),
        onRenderMessages: keep => hooks.renderMessages(keep),
        onScheduleMessages: keep => hooks.scheduleMessages(keep),
        onStreamItemUpdate: () => hooks.scheduleMessages(),
        onSyncHistoryButtons() {},
        onSyncTabState() {},
        onSyncPresence() {},
        onSyncSubagentMetaBar() {},
        onThreadLoaded() {},
        onUpdateComposer() {},
        onUpdateContextUsage() {},
        onRenderGoalStatus() {},
        onRenderQueueArea() {},
        onRequestsChanged() {},
        onAsyncQuestionsChanged() {},
        onBeforeApplyHistoryPage: cbs.onBeforeApplyHistoryPage || null,
        getProtectedTurnIds: cbs.getProtectedTurnIds || null,
        onEphemeral: cbs.onEphemeral || null,
        onLatestPageSnapshot: cbs.onLatestPageSnapshot || null,
        onAfterHistoryPage: cbs.onAfterHistoryPage || null,
        onMissingThread: cbs.onMissingThread || null,
        isRecoverySilent: cbs.isRecoverySilent || null,
        onHistoryReadFailed: cbs.onHistoryReadFailed || null,
      });
      return await peer.loadHistory(older, itemsTurnId);
    } finally {
      inFlightDirectReads -= 1;
    }
  };

  hooks.reloadThread = async () => {
    reloadCalls.push({ threadId: selectedId, transcriptChecking: paneState.transcriptChecking });
    if (apiHandler) {
      await readHistoryPage(false, selectionVersion);
    }
  };

  coreActionsMod.registerActions({
    applyQueuedSendResult: () => false,
    closeComposerMenus() {},
    loadSidebar: async (arg, opts) => { sidebarCalls.push({ arg, opts }); },
    messageEditor: (...args) => messageEditMod.messageEditor(...args),
    mutate: (...args) => pendingMod.mutate(...args),
    receive: (...args) => eventsMod.receive(...args),
    receiveSharedSettings() {},
    reloadThread: (...args) => hooks.reloadThread(...args),
    renderApprovals() {},
    renderMessages: (...args) => hooks.renderMessages(...args),
    renderQueueArea() {},
    renderSidebar() {},
    requireAuthentication() {},
    resolvePending: (...args) => hooks.resolvePending(...args),
    scheduleMessages: (...args) => hooks.scheduleMessages(...args),
    selectThread: async (id, opts) => { selectCalls.push({ id, opts }); },
    updateComposer() {},
  });

  pane.setHistoryState({ initialized: historyInitialized, cursor: olderCursor });
  hooks.renderMessages();

  activeHarnessCleanups.push(() => {
    pane.disposed = true;
    pane.dispose();
    receiptRegistryMod.clearReceiptRegistry();
  });

  const context = {
    get turns() { return turnsMap; },
    get thread() { return thread; },
    set thread(v) { thread = v; },
    get selectedId() { return selectedId; },
    set selectedId(v) { selectedId = v; },
    get selectionVersion() { return selectionVersion; },
    set selectionVersion(v) { selectionVersion = v; },
    get selectionToken() { return selectionToken; },
    set selectionToken(v) { selectionToken = v; },
    get connected() { return coreStateMod.getConnected(); },
    set connected(v) { coreStateMod.setConnected(Boolean(v)); },
    get readScope() { return threadCacheMod.readScope; },
    set readScope(v) { threadCacheMod.setReadScope(v); },
    get readCache() { return customReadCache; },
    set readCache(v) { customReadCache = v; },
    get EventSource() { return globalThis.EventSource; },
    set EventSource(v) { globalThis.EventSource = v; },
    get stream() { return connectionStateMod.stream; },
    set stream(v) { connectionStateMod.setStream(v); },
    get scheduleReload() { return hooks.scheduleReload; },
    set scheduleReload(fn) { hooks.scheduleReload = fn; },
    get rememberTranscript() { return hooks.rememberTranscript; },
    set rememberTranscript(fn) { hooks.rememberTranscript = fn; },
    get renderMessages() { return hooks.renderMessages; },
    set renderMessages(fn) { hooks.renderMessages = fn; },
    get reloadThread() { return hooks.reloadThread; },
    set reloadThread(fn) { hooks.reloadThread = fn; },
    get resolvePending() { return hooks.resolvePending; },
    set resolvePending(fn) { hooks.resolvePending = fn; },
    beginMessageEdit: (...args) => messageEditMod.beginMessageEdit(...args),
    messageEditor: (...args) => messageEditMod.messageEditor(...args),
    updateMessageEditor: (...args) => messageEditMod.updateMessageEditor(...args),
    applyAcceptedMessageEdit: (...args) => messageEditMod.applyAcceptedMessageEdit(...args),
    setEditingMessage: (...args) => messageEditMod.setEditingMessage(...args),
    registerTranscriptPersistCanceler: (...args) => messageEditMod.registerTranscriptPersistCanceler(...args),
    async submitMessageEdit() {
      const edit = messageEditMod.editingMessage;
      if (!edit) return;
      const form = edit.form || messageEditMod.messageEditor();
      let finishPromise = null;
      activeSubmitCapture = promise => { finishPromise = promise; };
      try {
        form.onsubmit({ preventDefault() {} });
      } finally {
        activeSubmitCapture = null;
      }
      if (finishPromise) {
        await finishPromise;
        await Promise.resolve();
      }
    },
    receive: (...args) => eventsMod.receive(...args),
    savePending: (...args) => pendingStoreMod.savePending(...args),
    withSentMessageDisplays: (...args) => sentDisplayMod.withSentMessageDisplays(...args),
    currentClaudeHistoryOrder: () => historyStateMod.currentClaudeHistoryOrder(),
    readHistoryPage,
  };

  return {
    context,
    pane,
    selectCalls,
    reloadCalls,
    renderSnapshots,
    sidebarCalls,
    notices,
    copiedTexts,
    recoveredInputs,
    setCopySucceeds: value => { copySucceeds = Boolean(value); },
    removedLiveStores,
    removedCaches,
    domSections,
    get renderCount() { return renderCount; },
    get scheduleCount() { return scheduleCount; },
    getEditing: () => messageEditMod.editingMessage,
    getPending: () => pendingStateMod.pending,
    getOlderCursor: () => pane.windowController.olderCursor,
  };
}

async function withProseMirrorPrompt(fn) {
  return withHarnessMocks({
    "ui/dom.js": { element: () => ({}) },
    "ui/icons.js": { icon: () => ({}) },
    "features/composer/skill-catalog.js": { goalComposerIcon: () => ({}) },
    "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "10:00" },
  }, async loader => {
    const pmVendor = await loader.importModule("vendor/prosemirror.esm.js");
    const pmPrompt = await loader.importModule("features/composer/prosemirror-prompt.js");
    return fn(pmPrompt, pmVendor);
  });
}

async function createClaudeSlashMenuHarness({ loadSkillChoices: customLoadSkillChoices = null } = {}) {
  function element(tag, className = "", text = "") {
    const el = {
      tagName: String(tag || "").toUpperCase(),
      className,
      textContent: text,
      children: [],
      dataset: {},
      attributes: {},
      hidden: false,
      inert: false,
      disabled: false,
      style: { setProperty() {} },
      scrollTop: 0,
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute(key, value) { this.attributes[key] = value; },
      getAttribute(key) { return this.attributes[key] ?? null; },
      removeAttribute(key) { delete this.attributes[key]; },
      addEventListener() {},
      removeEventListener() {},
      getBoundingClientRect: () => ({ top: 300, left: 0, right: 400, bottom: 340, width: 400, height: 40 }),
      contains(target) {
        if (target === el) return true;
        return this.children.some(child => child && typeof child.contains === "function" && child.contains(target));
      },
      querySelector(selector) {
        for (const child of this.children) {
          if (selector.startsWith(".") ? String(child.className || "").split(" ").includes(selector.slice(1)) : child.id === selector.slice(1)) return child;
          const nested = child.querySelector?.(selector);
          if (nested) return nested;
        }
        return null;
      },
      scrollIntoView() {},
      focus() {},
      blur() {},
      classList: { add() {}, remove() {}, toggle() {} },
    };
    return el;
  }

  const prompt = Object.assign(element("div"), {
    value: "/",
    selectionStart: 1,
    selectionEnd: 1,
    setRangeText(text, start, end) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
      this.selectionStart = this.selectionEnd = start + text.length;
    },
  });
  const form = element("form");
  const menu = Object.assign(element("div"), { hidden: true });
  const modelMenu = Object.assign(element("div"), { hidden: true });
  const modelBtn = element("button");
  const addBtn = element("button");
  const optimizeBtn = Object.assign(element("button"), { disabled: false });
  const projectSelect = { value: "project-a" };
  const doc = {
    activeElement: prompt,
    body: element("body"),
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  };

  let creating = true;
  let creationBackend = "claude";
  let creationInstanceId = "claude:wsl:test";
  let selectedId = null;
  let selectedSkills = [];
  let selectedGoal = null;
  let selectedScheduledAt = null;
  let observedSuppressedSlash = null;
  let skillMenuOverlay = null;
  let renderedEntries = [];
  let renderedActiveIndex = 0;
  let skillCatalogMod = null;

  const skillVisibleName = skill => {
    const raw = String(skill?.name || "").trim();
    if (!raw) return "";
    return raw.split(/[-_]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(" ");
  };
  const skillIdentity = skill => `${skill.name}\0${skill.path}`;

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: { innerHeight: 800, innerWidth: 1200, dispatchEvent() {} },
      navigator: { onLine: true },
    },
    mocks: {
      "attachments.js": { composerLocalInputsSupported: () => true },
      "display-labels.js": { formatReasoningEffortLabel: v => String(v || "") },
      "core/overlay-coordinator.js": {
        closeOverlaysForOwner() {},
        pathContainsNode: (path, node) => Array.isArray(path) && path.includes(node),
        registerOverlay(config) {
          if (config?.kind === "skill-menu") skillMenuOverlay = config;
          return () => { if (skillMenuOverlay === config) skillMenuOverlay = null; };
        },
      },
      "core/pane-registry.js": {
        conversationPaneFromNode: () => null,
        getConversationPanesForThread: () => [],
        getMainConversationPane: () => pane,
        getMainPaneComposer: () => null,
        getMainPaneRef: name => (name === "projectSelect" ? projectSelect : null),
        readMainSessionState: () => ({
          creating,
          selectedId,
          thread: selectedId ? { id: selectedId } : null,
        }),
      },
      "core/util.js": { randomId: () => "goal-id" },
      "ui/datetime.js": { activeDateTimePicker: null, closeDateTimePicker() {} },
      "ui/dom.js": { $: () => null, element, button: (text, _label, onclick, className) => Object.assign(element("button", className, text), { onclick }) },
      "ui/file-icons.js": { applyWorkspaceFileIcon() {} },
      "ui/icons.js": {
        icon: () => element("span"),
        promptOptimizationIcon: () => element("span"),
        productLogo: () => element("span"),
        productLogoSrc: () => "",
        syncProductLogos() {},
        syncSessionActiveAnimations() {},
        installSessionActiveAnimationSync() {},
      },
      "ui/menu-parts.js": {
        createMenuEmpty: (msg, cls) => element("div", cls, msg),
        createMenuGroup: (_title, cls) => {
          if (cls === "skill-options") {
            renderedEntries = [];
            renderedActiveIndex = 0;
          }
          return element("div", cls);
        },
        createMenuItem: opts => {
          const isCmd = String(opts?.className || "").includes("slash-command-option");
          let entry;
          if (isCmd) {
            const type = opts.label === "提示词优化" ? "promptOptimize"
              : opts.label === "目标" ? "goal"
              : "compact";
            entry = { type, name: opts.label, description: opts.description || "", enabled: !opts.disabled };
          } else {
            const matched = (skillCatalogMod?.skillChoices || []).find(s => skillVisibleName(s) === opts.label) || null;
            entry = { type: "skill", skill: matched, name: opts.label, description: opts.description || "", enabled: !opts.disabled };
          }
          const idx = renderedEntries.length;
          renderedEntries.push(entry);
          if (opts?.selected) renderedActiveIndex = idx;
          return Object.assign(element("button", opts?.className || "", opts?.label || ""), { onclick: opts?.action });
        },
        createMenuSearch: () => element("input"),
        shouldShowMenuSearch: () => false,
      },
      "ui/notice.js": { notice() {} },
      "ui/popup.js": {
        activePopup: null,
        closePopup() {},
        openPopup() {},
        renderPopup() {},
        togglePopup() {},
      },
      "features/api.js": { api: async () => ({ ok: true }) },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/receipt-context.js": { receiptActivityForThread: () => null },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/state.js": { editingQueuedMessage: null, getPaneEditingQueuedMessage: () => null },
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => true,
        claudeCommandSupported: () => true,
        claudeCompactMenuVisible: () => true,
      },
      "features/session/capabilities.js": {
        backendCapability: () => true,
        backendConnected: () => true,
        claudeNativeQueue: () => true,
        isAntigravity: () => creationBackend === "antigravity",
        isClaude: () => creationBackend === "claude",
        privateInputScope: s => s?.device?.id || "",
        queueCapability: () => true,
        temporarySideThread: () => false,
        threadReadOnly: () => false,
      },
      "features/session/instances.js": {
        activeInstanceId: () => creationInstanceId,
        sessionInstanceEnabled: () => true,
        threadInstanceConfirmed: () => true,
      },
      "features/shell-state.js": { sessionTools: null },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/composer/claude-usage.js": { claudeUsageState: { tip: null }, closeClaudeUsageTip() {} },
      "features/composer/composer-rules.js": {
        ...realComposerRules,
        evaluateSlashSuppression(sup, query, opts) {
          const result = realComposerRules.evaluateSlashSuppression(sup, query, opts);
          if (!prompt.editHistory?.composing) observedSuppressedSlash = result.nextSuppressed;
          return result;
        },
        recordSlashSuppression(sup, next) {
          const updated = realComposerRules.recordSlashSuppression(sup, next);
          observedSuppressedSlash = updated;
          return updated;
        },
      },
      "features/composer/creation-state.js": { creationProject: "project-a" },
      "features/composer/drafts.js": { scheduledMessageDrafts: new Map() },
      "features/composer/file-mentions.js": {
        MAX_FILE_MENTIONS: 16,
        normalizeFileMentionPath: v => String(v || ""),
        parseFileMentionPath: v => ({ path: String(v || ""), isDirHint: false }),
      },
      "features/composer/metrics.js": {
        closeContextUsageTip() {},
        compactUsageDescription: () => "",
        contextUsage: () => null,
        contextUsageTip: null,
      },
      "features/composer/model-catalog.js": {
        modelContextKey: () => "",
        modelForId: () => null,
        readModelCatalogForInstance: () => null,
      },
      "features/composer/new-chat-settings.js": { rememberNewChatSettings() {} },
      "features/composer/options-state.js": {
        defaultModelEffort: "",
        modelLoadError: "",
        models: [],
        modelsLoadedAt: 0,
        modelsPromise: null,
      },
      "features/composer/prompt-editor.js": {
        focusPromptEditor() { return true; },
      focusPromptEnd() {},
      requestPromptEndFocus() {},
      skillToken: s => s?.name || "",
      promptTokenPlacements: () => [],
      promptSkillPlacements: () => [],
      promptFileMentionPlacements: () => [],
      promptSlashSegmentStart: () => 0,
      ensureScheduledPromptSpacing() {},
      replacePromptRange() {},
      invalidateEditorHeightCache() {},
      resizeComposerInput() {},
      serializePromptSelectionForClipboard: () => "",
      blurPromptForApproval() {},
      syncPromptTrailingBreak() {},
      promptBoundaryOffset: () => 0,
      resolvePromptSelectionRange: () => null,
      promptTokensBeforeBoundary: () => new Set(),
      forgetPromptCanonicalText() {},
      restorePromptCanonicalContent() {},
        insertPmFileMentionAtRange: () => null,
        insertPmGoalAtSlash: () => false,
        insertPmSkillAtSlash: () => null,
        promptPlainText: node => node?.value || "",
        promptSelection: node => ({ start: node?.selectionStart ?? 0, end: node?.selectionEnd ?? 0, startTokens: new Set(), endTokens: new Set() }),
        promptSlashSnapshot: node => (node ? {
          value: String(node.value ?? ""),
          selectionStart: node.selectionStart,
          selectionEnd: node.selectionEnd,
          minStart: Number.isFinite(node._minStart) ? node._minStart : 0,
        } : null),
        skillIdentity,
        skillNodeKey: skill => skillIdentity(skill),
        skillVisibleName,
        syncPmSkillMentions() {},
        syncSelectedSkillsFromPrompt() {},
        writePromptContent(node, text) { node.value = text; },
      },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "10:00" },
      "features/composer/skills.js": {
        ensureAntigravityCommandCatalog() {},
        syncPaneSkills() {},
      },
    },
  });

  activeHarnessCleanups.push(() => loader.dispose());
  const coreStateMod = await loader.importModule("core/state.js");
  const coreActionsMod = await loader.importModule("core/actions.js");
  skillCatalogMod = await loader.importModule("features/composer/skill-catalog.js");
  const skillContextMod = await loader.importModule("features/composer/skill-context.js");
  const menuControllerMod = await loader.importModule("features/composer/session-menu-controller.js");

  coreStateMod.setSession({
    device: { id: "device" },
    capabilities: { claudeSessions: true, projectlessCreation: true },
  });
  coreStateMod.setSidebar({ projects: [{ id: "project-a", roots: ["E:/project-a"] }] });
  coreStateMod.setConnected(true);
  coreStateMod.setNativeConnectionVersion(1);
  skillCatalogMod.setGlobalSkillChoices([{ name: "codex-only", path: "C:/codex/SKILL.md", scope: "user" }]);
  skillCatalogMod.setGlobalSkillsLoadedAt(Date.now());
  skillCatalogMod.setGlobalSkillEpoch("epoch");

  coreActionsMod.registerActions({
    closeComposerMenus: () => { menu.hidden = true; },
    loadModels: async () => {},
    loadPaneSkillChoices: async (...args) => (customLoadSkillChoices ? customLoadSkillChoices(...args) : undefined),
    loadSkillChoices: async (...args) => (customLoadSkillChoices ? customLoadSkillChoices(...args) : undefined),
  });

  const pane = {
    id: "main",
    primaryMain: true,
    visible: true,
    bindingEpoch: 1,
    root: element("div"),
    isActiveThread: () => false,
    capabilities: { allowCreating: true, allowFork: true, fullGoalControls: true, allowEdit: true, queuedEdit: true },
  };
  const lifecycleAbort = new AbortController();
  const controller = menuControllerMod.createSessionMenuController({
    pane,
    capabilities: pane.capabilities,
    getThreadId: () => selectedId,
    isCreating: () => creating === true,
    getDraftKey: () => (creating ? "new" : (selectedId || "")),
    dom: {
      form,
      prompt,
      addBtn,
      optimizeBtn,
      modelBtn,
      modelMenu,
      skillMenu: menu,
      contextInfoBtn: null,
      claudeUsageBtn: null,
      projectSelect,
      skillMenuId: "skill-menu",
    },
    state: {
      get selectedSkills() { return selectedSkills; },
      set selectedSkills(v) { selectedSkills = v; },
      get selectedGoal() { return selectedGoal; },
      set selectedGoal(v) { selectedGoal = v; },
      get selectedScheduledAt() { return selectedScheduledAt; },
      set selectedScheduledAt(v) { selectedScheduledAt = v; },
      sending: false,
      stopping: false,
      compactingSubmit: false,
    },
    attachments: {
      list: () => [],
      canAddLocalInputs: () => false,
      chooseLocalInputs: async () => {},
      canAddImages: () => false,
      chooseImages() {},
    },
    lifecycleAbort,
    isDisposed: () => false,
    isReadOnly: () => false,
    activeThread: () => (selectedId ? { id: selectedId, backend: creationBackend } : null),
    activePaneBackend: () => creationBackend,
    activePaneInstanceId: () => creationInstanceId,
    goalComposerReason: () => "",
    effectiveModelId: () => "",
    effectiveEffort: () => "",
    canTakeFocus: () => true,
    rememberDraft() {},
    updateComposer() {},
    triggerCompaction() {},
    activateOptimization() {},
  });

  activeHarnessCleanups.push(() => {
    lifecycleAbort.abort();
    controller.dispose();
  });

  const context = {
    document: doc,
    get creating() { return creating; },
    set creating(v) { creating = Boolean(v); },
    get creationBackend() { return creationBackend; },
    set creationBackend(v) { creationBackend = v; },
    get creationInstanceId() { return creationInstanceId; },
    set creationInstanceId(v) { creationInstanceId = v; },
    get selectedId() { return selectedId; },
    set selectedId(v) { selectedId = v; },
    get skillScope() { return skillCatalogMod.skillScope; },
    set skillScope(v) { skillCatalogMod.setSkillScope(v); },
    get skillChoices() { return skillCatalogMod.skillChoices; },
    set skillChoices(v) { skillCatalogMod.setSkillChoices(v); },
    get skillIndex() { return renderedActiveIndex; },
    activeSkillCatalogContext: () => skillContextMod.resolveSkillTargetContext({
      creating,
      threadId: selectedId,
      thread: selectedId ? { id: selectedId } : null,
      backend: creationBackend,
      instanceId: creationInstanceId,
      projectId: projectSelect.value,
    }),
    slashMenuEntries() {
      renderedEntries = [];
      controller.renderSkillMenu();
      return [...renderedEntries];
    },
    updateSkillMenu: () => controller.updateSkillMenu(),
    handleSlashKeydown: event => controller.handleSlashKeydown(event),
    closeSessionSkillMenu: () => controller.closeSkillMenu(),
    recordEscapedSlash: () => {
      if (skillMenuOverlay && !menu.hidden) {
        skillMenuOverlay.close("escape", { preventDefault() {} });
      }
    },
    resetSlashSuppression: () => {
      observedSuppressedSlash = null;
      controller.resetSlashSuppression();
    },
    getSuppressedSlash: () => observedSuppressedSlash,
    triggerSkillsUpdated: (scope = "") => controller.onSkillsUpdated(scope),
  };

  return {
    context,
    prompt,
    menu,
    pane,
    coreStateMod,
    skillCatalogMod,
    skill: name => ({ name, command: name, path: `claude-skill:${name}`, backend: "claude", scope: "native" }),
  };
}



test("历史消息编辑原位切换（Antigravity）：早到 item/updated 同帧裁剪旧编辑框，零双渲染零清屏且保留前序轮次 DOM 节点", async () => {
  const id = "antigravity-11111111-2222-4333-8444-555555555555";
  let resolveEditHttp;
  let editPayload;
  let backendTurns = [
    { id: "agy-t1", status: "completed", items: [
      { id: "agy-u1", type: "userMessage", content: [{ type: "text", text: "第一轮问题" }] },
      { id: "agy-a1", type: "agentMessage", status: "completed", text: "第一轮回复" },
    ] },
    { id: "agy-t2", status: "failed", items: [
      { id: "agy-u2", type: "userMessage", content: [{ type: "text", text: "旧问题" }],
        messageMetadata: { turnId: "agy-t2", messageId: "agy-u2", editable: true } },
    ] },
  ];
  const h = await createEditHandoffHarness({
    threadId: id,
    backend: "antigravity",
    turns: backendTurns,
    capabilities: { messageEdit: true, messageEditHistory: false, messageEditRevertsFiles: true, messageEditModelSettings: true },
    apiHandler: async (path, payload) => {
      if (path === "/api/action/editMessage") {
        editPayload = payload;
        return await new Promise(resolve => { resolveEditHttp = resolve; });
      }
      if (path === "/api/read/history") {
        return { ok: true, threadId: id, data: [...backendTurns].reverse().map(t => structuredClone(t)),
          turnIds: backendTurns.map(t => t.id), nextCursor: null, backend: "antigravity" };
      }
      if (path.startsWith("/api/receipts/")) {
        return { requestId: path.split("/").at(-1), state: "completed",
          result: { ok: true, confirmed: true, threadId: id, turnId: "agy-t3", clientUserMessageId: editPayload.clientUserMessageId, deliveryState: "accepted" } };
      }
      return { ok: true };
    },
  });
  const { context } = h;
  const initialTurn1Section = h.domSections.get("agy-t1");
  assert.ok(initialTurn1Section, "初始化应渲染编辑位置之前的第一轮 DOM 节点");

  // 1) 进入编辑并提交
  context.beginMessageEdit(id, context.turns.get("agy-t2").items[0]);
  h.getEditing().text = "编辑后的新问题";
  const submitting = context.submitMessageEdit();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.ok(editPayload?.clientUserMessageId, "AGY 提交请求应已发出并携带 clientUserMessageId");

  // 2) 中间回退事件、turn/started(items:[]) 以及 transcriptChecking=true 时的缓存校验重读均不得闪空编辑框
  backendTurns = [backendTurns[0]];
  context.receive({ method: "remote/threadReverted", params: { threadId: id } });
  assert.equal(h.selectCalls.length, 0, "本页编辑进行中收到 remote/threadReverted 不得调用 selectThread 清屏");
  assert.ok(h.getEditing(), "remote/threadReverted 后行内编辑框必须保留");

  backendTurns.push({ id: "agy-t3", status: "inProgress", items: [] });
  context.receive({ method: "turn/started", params: { threadId: id, turnId: "agy-t3", turn: { id: "agy-t3", status: "inProgress", items: [] } } });
  h.pane.setHistoryState({ checking: true });
  await context.readHistoryPage(false, context.selectionVersion);
  assert.equal(context.turns.has("agy-t2"), true, "在途编辑时 pruneCachedHistory 不得提前删除编辑框所在轮次（防止闪成空白）");
  assert.ok(h.getEditing(), "在途重读后行内编辑框仍须保持可见");

  // 3) 原生 item/updated(userMessage) 先于 HTTP 200 到达：同帧完成原位替换，零双渲染、零清屏
  const newUserItem = {
    id: "agy-u3", type: "userMessage", clientId: editPayload.clientUserMessageId,
    content: [{ type: "text", text: "编辑后的新问题" }],
  };
  backendTurns[1].items.push(newUserItem);
  context.receive({ method: "item/updated", params: { threadId: id, turnId: "agy-t3", item: structuredClone(newUserItem) } });
  const afterItemUpdated = h.renderSnapshots.at(-1);
  assert.equal(h.getEditing(), null, "原生编辑消息到达同帧应退出编辑态");
  assert.deepEqual(afterItemUpdated.turns.map(t => t.id), ["agy-t1", "agy-t3"], "同帧仅保留编辑前轮次与新轮次，旧编辑轮立即移除");
  assert.strictEqual(afterItemUpdated.turns[0].sectionRef, initialTurn1Section, "编辑位置之前轮次的 DOM 节点必须原地复用、不被销毁重建");
  assert.equal(afterItemUpdated.turns[1].items[0].text, "编辑后的新问题");
  // 验证全程任何一帧从未出现“新气泡 + 旧编辑框并存”的双渲染
  const doubleRenderFrames = h.renderSnapshots.filter(snap =>
    snap.turns.some(t => t.items.some(i => i.editing))
    && snap.turns.some(t => t.id === "agy-t3" && t.items.some(i => i.type === "userMessage")));
  assert.equal(doubleRenderFrames.length, 0, "任何渲染帧均不得同时出现新消息气泡与旧编辑框");

  // 4) 随后 HTTP 200 与 resolvePending 幂等收尾：只做静默 reloadThread，全程零 selectThread
  resolveEditHttp({
    state: "completed",
    result: { ok: true, edited: true, confirmed: true, threadId: id, turnId: "agy-t3",
      clientUserMessageId: editPayload.clientUserMessageId, deliveryState: "accepted", item: newUserItem },
  });
  await submitting;
  assert.equal(h.selectCalls.length, 0, "全程禁止调用 selectThread(force: true) 清屏");
  assert.ok(h.reloadCalls.length >= 1, "收尾应改用静默 reloadThread 对齐服务端元数据");
  assert.deepEqual([...context.turns.keys()], ["agy-t1", "agy-t3"]);
  assert.strictEqual(h.domSections.get("agy-t1"), initialTurn1Section, "静默同步后第一轮 DOM 节点仍保持原地未重建");
});


test("历史消息编辑原位切换（Codex）：编辑较早轮次时 HTTP 先确认即原位展示（保留原附件）、屏蔽迟到旧历史复活并刷新分页游标", async () => {
  const id = "codex-history-edit-atomic";
  let resolveStaleRead;
  let historyReadSeq = 0;
  let editPayload;
  const preservedImg = { type: "image", url: "/api/images/abc" };
  const preservedSkill = { type: "skill", name: "demo-skill", path: "/skills/demo" };
  const preservedFile = { kind: "file", name: "spec.md", path: "docs/spec.md" };
  const h = await createEditHandoffHarness({
    threadId: id,
    backend: "codex",
    olderCursor: "cursor-before-t4",
    turns: [
      { id: "t4", status: "completed", items: [
        { id: "u4", type: "userMessage",
          content: [{ type: "text", text: "旧第4轮" }, preservedImg, preservedSkill],
          fileAttachments: [preservedFile],
          remoteImages: [{ source: "local.png", url: "/api/images/abc" }],
          messageMetadata: { turnId: "t4", messageId: "u4", editable: true } },
        { id: "a4", type: "agentMessage", status: "completed", text: "旧第4轮回复" },
      ] },
      { id: "t5", status: "completed", items: [
        { id: "u5", type: "userMessage", content: [{ type: "text", text: "旧第5轮" }] },
      ] },
      { id: "t6", status: "completed", items: [
        { id: "u6", type: "userMessage", content: [{ type: "text", text: "旧第6轮" }] },
      ] },
    ],
    apiHandler: async (path, payload) => {
      if (path === "/api/action/editMessage") {
        editPayload = payload;
        return {
          state: "completed",
          result: { ok: true, confirmed: true, threadId: id, turnId: "t4-new",
            clientUserMessageId: payload.clientUserMessageId, deliveryState: "accepted", status: "inProgress" },
        };
      }
      if (path === "/api/read/history") {
        historyReadSeq += 1;
        if (historyReadSeq === 1) {
          // 模拟在编辑确认前就发出的迟到历史读取（稍后带回已被回退的 t4/t5/t6）
          return await new Promise(resolve => { resolveStaleRead = resolve; });
        }
        return {
          ok: true, threadId: id,
          data: [
            { id: "t4-new", status: "inProgress", items: [] },
            { id: "t3", status: "completed", items: [{ id: "u3", type: "userMessage", content: [{ type: "text", text: "第3轮" }] }] },
            { id: "t2", status: "completed", items: [{ id: "u2", type: "userMessage", content: [{ type: "text", text: "第2轮" }] }] },
          ],
          nextCursor: "cursor-before-t2",
        };
      }
      return { ok: true };
    },
  });
  const { context } = h;

  // 发起一个在编辑确认前的旧读取，稍后让它迟到返回
  const staleReadPromise = context.readHistoryPage(false, context.selectionVersion);
  await Promise.resolve();

  // 编辑分页首轮 t4（HTTP 200 先于 item/updated 返回）
  context.beginMessageEdit(id, context.turns.get("t4").items[0]);
  h.getEditing().text = "修改后的第4轮";
  await context.submitMessageEdit();

  // 1) 确认瞬间原位裁掉 t4/t5/t6，并立刻展示带原附件的已确认新消息（零清屏）
  assert.equal(h.selectCalls.length, 0, "Codex 编辑成功不得调用 selectThread 清屏");
  assert.equal(context.turns.has("t4"), false);
  assert.equal(context.turns.has("t5"), false);
  assert.equal(context.turns.has("t6"), false);
  const confirmedDisplaySnap = h.renderSnapshots.find(snap =>
    snap.turns.some(t => t.id === "t4-new" && t.items.some(i => i.remoteConfirmedInput)));
  assert.ok(confirmedDisplaySnap, "HTTP 200 先于原生到达时须在同一帧以已确认投影展示新发送正文");
  const confirmedItem = confirmedDisplaySnap.turns.find(t => t.id === "t4-new").items[0];
  assert.equal(confirmedItem.text, "修改后的第4轮");
  assert.deepEqual(confirmedItem.contentTypes, ["text", "image", "skill"], "确认投影须保留原图片与 Skill 节点");
  assert.equal(confirmedItem.fileAttachments.length, 1, "确认投影须保留原文件附件");
  assert.equal(confirmedItem.remoteImages.length, 1, "确认投影须保留原 remoteImages");

  // 2) 静默 reloadThread 拉回 [t2, t3, t4-new] 并准确刷新分页游标为 cursor-before-t2
  assert.deepEqual([...context.turns.keys()], ["t2", "t3", "t4-new"]);
  assert.equal(h.getOlderCursor(), "cursor-before-t2", "编辑裁掉首轮后静默重读必须同步刷新 olderCursor");

  // 3) 迟到旧历史读取返回已被回退的 t4/t5/t6 时，不得复活已删旧轮次
  resolveStaleRead({
    ok: true, threadId: id,
    data: [
      { id: "t6", status: "completed", items: [] },
      { id: "t5", status: "completed", items: [] },
      { id: "t4", status: "completed", items: [] },
    ],
    nextCursor: "cursor-before-t4",
  });
  await staleReadPromise;
  assert.equal(context.turns.has("t4"), false, "迟到历史不得复活已被编辑回退的 t4");
  assert.equal(context.turns.has("t5"), false, "迟到历史不得复活已被编辑回退的 t5");
  assert.equal(context.turns.has("t6"), false, "迟到历史不得复活已被编辑回退的 t6");

  // 4) 原生 userMessage 随后到达时按 clientId 无感去重接替，仅展示一条用户消息
  context.receive({
    method: "item/updated",
    params: {
      threadId: id, turnId: "t4-new",
      item: { id: "u4-native", type: "userMessage", clientId: editPayload.clientUserMessageId,
        content: [{ type: "text", text: "修改后的第4轮" }, preservedImg, preservedSkill] },
    },
  });
  const finalUserItems = h.renderSnapshots.at(-1).turns.find(t => t.id === "t4-new").items.filter(i => i.type === "userMessage");
  assert.equal(finalUserItems.length, 1, "原生消息到达后须与已确认投影无缝去重，只保留一条气泡");
  assert.equal(finalUserItems[0].id, "u4-native");
});


test("历史消息编辑原位切换（Claude）：Frame 1 回退截断护住编辑框，Frame 2 含新 clientId 同帧切换；单轮编辑不闪出空会话占位", async () => {
  // 场景 A：多轮会话，Frame 1（回退后仅剩 t1）必须跳过，Frame 2（含新 clientId）立即原位接替
  const idA = "claude-edit-multi";
  let resolveEditA;
  let payloadA;
  const hA = await createEditHandoffHarness({
    threadId: idA,
    backend: "claude",
    turns: [
      { id: "c-t1", _nativeUserId: "nu-1", status: "completed", items: [
        { id: "c-u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] },
        { id: "c-a1", type: "agentMessage", status: "completed", text: "第一轮答复" },
      ] },
      { id: "c-t2", _nativeUserId: "nu-2", status: "completed", items: [
        { id: "c-u2", type: "userMessage", content: [{ type: "text", text: "第二轮原文" }],
          messageMetadata: { turnId: "c-t2", messageId: "c-u2", editable: true } },
      ] },
      { id: "c-t3", _nativeUserId: "nu-3", status: "completed", items: [
        { id: "c-u3", type: "userMessage", content: [{ type: "text", text: "第三轮" }] },
      ] },
    ],
    apiHandler: async (path, payload) => {
      if (path === "/api/action/editMessage") {
        payloadA = payload;
        return await new Promise(resolve => { resolveEditA = resolve; });
      }
      if (path === "/api/read/history") {
        return { ok: true, threadId: idA, turnIds: ["c-t1", "c-t2-new"], nextCursor: null,
          data: [
            { id: "c-t2-new", _nativeUserId: "nu-2-new", status: "inProgress",
              items: [{ id: "c-u2-new", type: "userMessage", clientId: payloadA.clientUserMessageId, content: [{ type: "text", text: "第二轮修改后" }] }] },
            { id: "c-t1", _nativeUserId: "nu-1", status: "completed",
              items: [{ id: "c-u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
          ] };
      }
      if (path.startsWith("/api/receipts/")) {
        return { requestId: path.split("/").at(-1), state: "completed",
          result: { ok: true, confirmed: true, threadId: idA, messageId: payloadA.clientUserMessageId,
            clientUserMessageId: payloadA.clientUserMessageId, deliveryState: "accepted" } };
      }
      return { ok: true };
    },
  });
  const t1SectionA = hA.domSections.get("c-t1");
  hA.context.beginMessageEdit(idA, hA.context.turns.get("c-t2").items[0]);
  hA.getEditing().text = "第二轮修改后";
  const submitA = hA.context.submitMessageEdit();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.ok(payloadA?.clientUserMessageId, "提交请求应已发出并携带 clientUserMessageId");

  // Frame 1：回退后仅剩 c-t1，不含新 clientId -> 必须跳过，编辑框与 c-t1 保持可见
  hA.context.receive({
    method: "claude/history/updated",
    params: {
      threadId: idA,
      thread: { id: idA, status: { type: "idle" }, queuedMessages: [], queuedEdits: [] },
      turnIds: ["c-t1"],
      turns: [{ id: "c-t1", _nativeUserId: "nu-1", status: "completed",
        items: [{ id: "c-u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] }],
    },
  });
  assert.ok(hA.getEditing(), "Frame 1 未包含新消息时不得卸载编辑框");
  assert.equal(hA.context.turns.has("c-t2"), true, "Frame 1 不得提前删空编辑框所在轮次");

  // Frame 2：携带匹配 clientId 的新轮次 c-t2-new -> 同帧原子退出编辑、裁掉旧 c-t2/c-t3 并展示 [c-t1, c-t2-new]
  hA.context.receive({
    method: "claude/history/updated",
    params: {
      threadId: idA,
      thread: { id: idA, status: { type: "active" }, queuedMessages: [], queuedEdits: [] },
      turnIds: ["c-t1", "c-t2-new"],
      turns: [
        { id: "c-t2-new", _nativeUserId: "nu-2-new", status: "inProgress",
          items: [{ id: "c-u2-new", type: "userMessage", clientId: payloadA.clientUserMessageId,
            content: [{ type: "text", text: "第二轮修改后" }] }] },
        { id: "c-t1", _nativeUserId: "nu-1", status: "completed",
          items: [{ id: "c-u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
      ],
    },
  });
  assert.equal(hA.getEditing(), null, "Frame 2 到达同帧须立即关闭编辑框");
  assert.deepEqual([...hA.context.turns.keys()], ["c-t1", "c-t2-new"]);
  assert.strictEqual(hA.domSections.get("c-t1"), t1SectionA, "Frame 2 接替期间第一轮 DOM 节点必须原地保留");

  resolveEditA({
    state: "completed",
    result: { ok: true, confirmed: true, threadId: idA, messageId: payloadA.clientUserMessageId,
      clientUserMessageId: payloadA.clientUserMessageId, deliveryState: "accepted" },
  });
  await submitA;
  assert.equal(hA.selectCalls.length, 0, "Claude Frame 2 接替后 HTTP 收尾不得触发 selectThread 清屏");

  // 场景 B：单轮会话编辑，HTTP 200（无 turnId）先于 Frame 2 返回 -> 立即以已确认投影维持 1 条消息，不闪空会话
  const idB = "claude-edit-single";
  let payloadB;
  const hB = await createEditHandoffHarness({
    threadId: idB,
    backend: "claude",
    turns: [
      { id: "only-t1", _nativeUserId: "nu-only", status: "completed", items: [
        { id: "only-u1", type: "userMessage", content: [{ type: "text", text: "唯一旧问题" }],
          messageMetadata: { turnId: "only-t1", messageId: "only-u1", editable: true } },
      ] },
    ],
    apiHandler: async (path, payload) => {
      if (path === "/api/action/editMessage") {
        payloadB = payload;
        return {
          state: "completed",
          result: { ok: true, confirmed: true, threadId: idB, messageId: payload.clientUserMessageId,
            clientUserMessageId: payload.clientUserMessageId, deliveryState: "accepted" },
        };
      }
      if (path === "/api/read/history") {
        // 模拟 CLI 尚未落盘新消息的瞬间（空页）
        return { ok: true, threadId: idB, turnIds: [], data: [], nextCursor: null };
      }
      return { ok: true };
    },
  });
  hB.context.beginMessageEdit(idB, hB.context.turns.get("only-t1").items[0]);
  hB.getEditing().text = "唯一新问题";
  await hB.context.submitMessageEdit();
  assert.equal(hB.selectCalls.length, 0, "单轮编辑成功不得清屏重选");
  const snapAfterHttp = hB.renderSnapshots.at(-1);
  assert.equal(snapAfterHttp.turns.length, 1, "单轮编辑后即使历史暂为空页也必须维持 1 条已确认新消息，不闪出“此会话暂无消息。”");
  assert.equal(snapAfterHttp.turns[0].items[0].text, "唯一新问题");
  // 随后 Frame 2 到达，按 clientId 无缝接替且零重复
  hB.context.receive({
    method: "claude/history/updated",
    params: {
      threadId: idB,
      thread: { id: idB, status: { type: "active" }, queuedMessages: [], queuedEdits: [] },
      turnIds: ["only-t1-new"],
      turns: [{ id: "only-t1-new", _nativeUserId: "nu-only-new", status: "inProgress",
        items: [{ id: "only-u1-new", type: "userMessage", clientId: payloadB.clientUserMessageId,
          content: [{ type: "text", text: "唯一新问题" }] }] }],
    },
  });
  const snapAfterFrame2 = hB.renderSnapshots.at(-1);
  assert.equal(snapAfterFrame2.turns.length, 1);
  assert.equal(snapAfterFrame2.turns[0].id, "only-t1-new");
  assert.equal(snapAfterFrame2.turns[0].items.length, 1, "Frame 2 到达后不得与已确认投影重复展示");
});


test("历史消息编辑边界保护：404 sendState 恢复走原位接替、复用同 turnId 清旧项、切离会话不串染、未初始化冷启动安全兜底", async () => {
  // 1) 404 回执 -> /api/read/sendState 核对确认时，已初始化会话走原位接替 + reloadThread（零 selectThread）
  const id = "antigravity-22222222-3333-4444-8555-666666666666";
  const h = await createEditHandoffHarness({
    threadId: id,
    backend: "antigravity",
    turns: [
      { id: "t1", status: "completed", items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "前序问题" }] }] },
      { id: "t2", status: "completed", items: [
        { id: "u2", type: "userMessage", content: [{ type: "text", text: "旧问题" }],
          messageMetadata: { turnId: "t2", messageId: "u2", editable: true } },
        { id: "a2", type: "agentMessage", status: "completed", text: "旧回答" },
      ] },
    ],
    apiHandler: async path => {
      if (path.startsWith("/api/receipts/")) throw Object.assign(new Error("not found"), { code: 404 });
      if (path === "/api/read/sendState") {
        return { ok: true, confirmed: true, threadId: id, clientUserMessageId: "cid-404",
          deliveryState: "accepted", messageId: "native-u3", turnId: "t3" };
      }
      if (path === "/api/read/history") {
        return { ok: true, threadId: id, turnIds: ["t1", "t3"], nextCursor: null,
          data: [
            { id: "t3", status: "inProgress", items: [{ id: "native-u3", type: "userMessage", clientId: "cid-404", content: [{ type: "text", text: "404 核对后的新问题" }] }] },
            { id: "t1", status: "completed", items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "前序问题" }] }] },
          ] };
      }
      return { ok: true };
    },
  });
  h.context.beginMessageEdit(id, h.context.turns.get("t2").items[0]);
  h.getEditing().text = "404 核对后的新问题";
  h.getEditing().clientUserMessageId = "cid-404";
  const rec = {
    id: "rcpt-404", action: "editMessage", deviceId: "dev-1", selectionToken: "sel-tok-1",
    operationScope: "dev-1", time: Date.now() - 6000,
    payload: { threadId: id, turnId: "t2", messageId: "u2", prompt: "404 核对后的新问题", clientUserMessageId: "cid-404" },
  };
  h.context.savePending(rec);
  await h.context.resolvePending(rec);
  assert.equal(h.selectCalls.length, 0, "已初始化会话经 404 sendState 恢复后同样不得 selectThread 清屏");
  assert.equal(h.reloadCalls.length, 1, "应改用静默 reloadThread 同步最新历史");
  assert.equal(h.getEditing(), null);
  assert.deepEqual([...h.context.turns.keys()], ["t1", "t3"]);

  // 2) 后端复用与原轮次相同 turnId 时，必须丢弃旧分支回答项，仅保留新消息
  const hReuse = await createEditHandoffHarness({
    threadId: "codex-reuse-turn",
    backend: "codex",
    turns: [
      { id: "t1", status: "completed", items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
      { id: "t2", status: "completed", items: [
        { id: "u2-old", type: "userMessage", content: [{ type: "text", text: "旧问题" }] },
        { id: "a2-old", type: "agentMessage", status: "completed", text: "必须清除的旧回答" },
      ] },
    ],
  });
  const reuseResult = hReuse.context.applyAcceptedMessageEdit({
    threadId: "codex-reuse-turn", turnId: "t2", messageId: "u2-old",
    prompt: "同ID新问题", clientUserMessageId: "cid-reuse",
    result: { ok: true, confirmed: true, threadId: "codex-reuse-turn", turnId: "t2",
      clientUserMessageId: "cid-reuse", deliveryState: "accepted" },
  });
  assert.equal(reuseResult.applied, true);
  assert.equal(hReuse.context.turns.get("t2").items.length, 0, "复用同 turnId 时必须清除旧轮次遗留回答项");
  const reuseSnap = hReuse.renderSnapshots.at(-1);
  assert.equal(reuseSnap.turns.find(t => t.id === "t2").items.length, 1);
  assert.equal(reuseSnap.turns.find(t => t.id === "t2").items[0].text, "同ID新问题");

  // 3) 用户已切离到会话 B 时，会话 A 的编辑确认不得串染会话 B 的正文与状态
  const hSwitch = await createEditHandoffHarness({
    threadId: "thread-B",
    backend: "codex",
    turns: [{ id: "b-t1", status: "completed", items: [{ id: "b-u1", type: "userMessage", content: [{ type: "text", text: "B 的消息" }] }] }],
  });
  const switchRes = hSwitch.context.applyAcceptedMessageEdit({
    threadId: "thread-A", turnId: "a-t2", messageId: "a-u2",
    prompt: "A 的新消息", clientUserMessageId: "cid-a",
    result: { ok: true, confirmed: true, threadId: "thread-A", turnId: "a-t3", clientUserMessageId: "cid-a", deliveryState: "accepted" },
  });
  assert.equal(switchRes.applied, false);
  assert.deepEqual([...hSwitch.context.turns.keys()], ["b-t1"], "切离会话后不得修改当前前台会话 B 的 turns");
  assert.ok(hSwitch.removedLiveStores.some(item => item.id === "thread-A"), "后台会话编辑确认应清理目标会话旧 liveStore");

  // 4) 冷启动尚未初始化历史（!historyInitialized）时，安全退回 needsFullSelect: true
  const hCold = await createEditHandoffHarness({
    threadId: "thread-cold",
    backend: "codex",
    historyInitialized: false,
    turns: [],
  });
  const coldRes = hCold.context.applyAcceptedMessageEdit({
    threadId: "thread-cold", turnId: "t1", messageId: "u1",
    prompt: "新问题", clientUserMessageId: "cid-cold",
    result: { ok: true, confirmed: true, threadId: "thread-cold", turnId: "t2", clientUserMessageId: "cid-cold", deliveryState: "accepted" },
  });
  assert.equal(coldRes.applied, false);
  assert.equal(coldRes.needsFullSelect, true, "历史尚未初始化时必须保留 selectThread 兜底路径");
});


test("历史消息编辑第 1 轮审查回归：晚到回退回声、readHistoryPage 命中新轮、Claude 退役保护、回退失败与分页顺序", async () => {
  // P0-1：Claude 热会话 HTTP 200 先于 SSE remote/threadReverted 到达 -> 吸收单次回声（保留新气泡、零清屏），但后续外部真回退照常触发 selectThread
  const idEcho = "claude-hot-echo";
  let echoScheduledReloads = 0;
  let echoPayload;
  const hEcho = await createEditHandoffHarness({
    threadId: idEcho,
    backend: "claude",
    turns: [
      { id: "h-t1", _nativeUserId: "nu-h1", status: "completed", items: [{ id: "h-u1", type: "userMessage", content: [{ type: "text", text: "前序问题" }] }] },
      { id: "h-t2", _nativeUserId: "nu-h2", status: "completed", items: [
        { id: "h-u2", type: "userMessage", content: [{ type: "text", text: "旧热会话问题" }],
          messageMetadata: { turnId: "h-t2", messageId: "h-u2", editable: true } },
      ] },
    ],
    apiHandler: async (path, payload) => {
      if (path === "/api/action/editMessage") {
        echoPayload = payload;
        return { state: "completed", result: { ok: true, confirmed: true, threadId: idEcho,
          messageId: payload.clientUserMessageId, clientUserMessageId: payload.clientUserMessageId, deliveryState: "accepted" } };
      }
      if (path === "/api/read/history") {
        return { ok: true, threadId: idEcho, turnIds: ["h-t1"], data: [
          { id: "h-t1", _nativeUserId: "nu-h1", status: "completed", items: [{ id: "h-u1", type: "userMessage", content: [{ type: "text", text: "前序问题" }] }] },
        ], nextCursor: null };
      }
      return { ok: true };
    },
  });
  hEcho.context.scheduleReload = () => { echoScheduledReloads += 1; };
  hEcho.context.beginMessageEdit(idEcho, hEcho.context.turns.get("h-t2").items[0]);
  hEcho.getEditing().text = "热会话修改后";
  await hEcho.context.submitMessageEdit();
  assert.equal(hEcho.selectCalls.length, 0);
  // 晚到的本次编辑 remote/threadReverted 回声：不触发 selectThread，且保留已确认新气泡
  hEcho.context.receive({ method: "remote/threadReverted", params: { threadId: idEcho } });
  assert.equal(hEcho.selectCalls.length, 0, "晚到的本地编辑回退回声不得触发 selectThread 清屏");
  assert.equal(echoScheduledReloads, 1, "吸收回声后应触发静默 scheduleReload");
  const afterEchoDisplay = hEcho.context.withSentMessageDisplays();
  assert.equal(afterEchoDisplay.some(t => t.items.some(i => i.clientId === echoPayload.clientUserMessageId)), true,
    "吸收本地编辑回退回声时必须保留刚确认的新消息气泡");
  // 回声凭证已被一次性消费：紧接着再收到其他端发起的真实 remote/threadReverted 必须正常触发 selectThread
  hEcho.context.receive({ method: "remote/threadReverted", params: { threadId: idEcho } });
  assert.equal(hEcho.selectCalls.length, 1, "一次性凭证消费后，其他端真实回退必须正常重载");

  // P0-2：readHistoryPage 命中含完整回复与终态的 confirmedTurn 时，不得推高版本号丢弃权威快照字段
  const idHist = "claude-hist-confirmed";
  let resolveHistEdit;
  let histPayload;
  let histReceiptResolved = 0;
  const hHist = await createEditHandoffHarness({
    threadId: idHist,
    backend: "claude",
    turns: [
      { id: "p-t1", _nativeUserId: "nu-p1", status: "completed", items: [{ id: "p-u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
      { id: "p-t2", _nativeUserId: "nu-p2", status: "completed", items: [
        { id: "p-u2", type: "userMessage", content: [{ type: "text", text: "旧第二轮" }],
          messageMetadata: { turnId: "p-t2", messageId: "p-u2", editable: true } },
      ] },
    ],
    apiHandler: async (path, payload) => {
      if (path === "/api/action/editMessage") {
        histPayload = payload;
        return await new Promise(resolve => { resolveHistEdit = resolve; });
      }
      if (path === "/api/read/history") {
        return {
          ok: true, threadId: idHist, turnIds: ["p-t1", "p-t2-new"], nextCursor: null,
          data: [
            {
              id: "p-t2-new", _nativeUserId: "nu-p2-new", _nativePreviewBasis: "a".repeat(64),
              status: "completed", itemsComplete: true, startedAt: 1700000100000,
              items: [
                { id: "p-u2-new", type: "userMessage", clientId: histPayload.clientUserMessageId, content: [{ type: "text", text: "新第二轮" }] },
                { id: "p-a2-new", type: "agentMessage", status: "completed", text: "服务端已完成的完整答复" },
              ],
            },
            { id: "p-t1", _nativeUserId: "nu-p1", status: "completed", items: [{ id: "p-u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
          ],
        };
      }
      if (path.startsWith("/api/receipts/")) {
        histReceiptResolved += 1;
        return { requestId: path.split("/").at(-1), state: "completed",
          result: { ok: true, confirmed: true, threadId: idHist, clientUserMessageId: histPayload.clientUserMessageId, deliveryState: "accepted" } };
      }
      return { ok: true };
    },
  });
  hHist.context.beginMessageEdit(idHist, hHist.context.turns.get("p-t2").items[0]);
  hHist.getEditing().text = "新第二轮";
  const histSubmit = hHist.context.submitMessageEdit();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await hHist.context.readHistoryPage(false, hHist.context.selectionVersion);
  assert.equal(hHist.getEditing(), null, "readHistoryPage 命中新消息后应立即退出编辑态");
  assert.deepEqual([...hHist.context.turns.keys()], ["p-t1", "p-t2-new"]);
  const mergedNewTurn = hHist.context.turns.get("p-t2-new");
  assert.equal(mergedNewTurn.status, "completed", "不得用硬编码 inProgress 覆盖服务端已终态 status");
  assert.equal(mergedNewTurn._nativeUserId, "nu-p2-new", "必须完整保留 _nativeUserId");
  assert.equal(mergedNewTurn.items.length, 2, "必须完整保留服务端返回的回复项，不得被高版本骨架丢弃");
  assert.equal(mergedNewTurn.items[1].text, "服务端已完成的完整答复");
  assert.equal(mergedNewTurn.startedAt, 1700000100000, "不得用本地 Date.now() 覆盖服务端 startedAt");
  assert.ok(histReceiptResolved >= 1, "readHistoryPage 命中新消息后应唤醒在途回执核对");
  resolveHistEdit({ state: "completed", result: { ok: true, confirmed: true, threadId: idHist,
    clientUserMessageId: histPayload.clientUserMessageId, deliveryState: "accepted" } });
  await histSubmit;
  assert.equal(hHist.selectCalls.length, 0);

  // P0-3 + P2-3：Claude 在途编辑期发生 readHistoryPage（尚未包含新消息）时，retireNativeHistoryTurns 与 pruneCachedHistory 不得提前蒸发编辑框或后续旧轮
  const idRetire = "claude-retire-protect";
  let resolveRetireEdit;
  const hRetire = await createEditHandoffHarness({
    threadId: idRetire,
    backend: "claude",
    turns: [
      { id: "r-t1", _nativeUserId: "nu-r1", status: "completed", items: [{ id: "r-u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
      { id: "r-t2", _nativeUserId: "nu-r2", status: "completed", items: [
        { id: "r-u2", type: "userMessage", content: [{ type: "text", text: "第二轮编辑中" }],
          messageMetadata: { turnId: "r-t2", messageId: "r-u2", editable: true } },
      ] },
      { id: "r-t3", _nativeUserId: "nu-r3", status: "completed", items: [{ id: "r-u3", type: "userMessage", content: [{ type: "text", text: "第三轮" }] }] },
    ],
    apiHandler: async path => {
      if (path === "/api/action/editMessage") return await new Promise(resolve => { resolveRetireEdit = resolve; });
      if (path === "/api/read/history") {
        // 回退后新消息未落盘：turnIds 仅剩 r-t1
        return { ok: true, threadId: idRetire, turnIds: ["r-t1"], nextCursor: null,
          data: [{ id: "r-t1", _nativeUserId: "nu-r1", status: "completed", items: [{ id: "r-u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] }] };
      }
      return { ok: true };
    },
  });
  hRetire.context.beginMessageEdit(idRetire, hRetire.context.turns.get("r-t2").items[0]);
  hRetire.getEditing().text = "修改后";
  const retireSubmit = hRetire.context.submitMessageEdit();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  hRetire.pane.setHistoryState({ checking: true });
  await hRetire.context.readHistoryPage(false, hRetire.context.selectionVersion);
  assert.deepEqual([...hRetire.context.turns.keys()], ["r-t1", "r-t2", "r-t3"],
    "在途编辑未确认前，retireNativeHistoryTurns 与 pruneCachedHistory 必须同时护住编辑轮及后续旧轮");
  assert.equal(hRetire.getEditing()?.reverted, true, "检测到原编辑轮已不在服务端 turnIds 时应记录 reverted=true");
  // P1-1：若此时后端在回退后发送失败（报错不含“历史已回退”字样），仍须自动退出幽灵编辑态并触发刷新
  resolveRetireEdit({ state: "failed", result: { ok: false, message: "上游模型拒绝请求 (400)" } });
  await retireSubmit;
  assert.equal(hRetire.getEditing(), null, "已观测到回退后发送失败，必须自动退出幽灵编辑态");
  assert.equal(hRetire.selectCalls.length, 1, "已回退后发送失败应刷新会话清理失效旧分支");

  // P1-2 + P2-1：cutIndex < 0 安全退回 needsFullSelect: true；切离会话时同步取消延迟写盘与清理 readCache
  let persistedCanceled = [];
  let readCacheRemoved = [];
  const hCut = await createEditHandoffHarness({
    threadId: "codex-cut-miss",
    backend: "codex",
    turns: [{ id: "t4", status: "completed", items: [{ id: "u4", type: "userMessage", content: [{ type: "text", text: "第4轮" }] }] }],
  });
  hCut.context.registerTranscriptPersistCanceler(tid => { persistedCanceled.push(tid); });
  hCut.context.readScope = "scope-1";
  hCut.context.readCache = { remove: async (scope, kind, tid) => { readCacheRemoved.push({ scope, kind, tid }); } };
  const cutRes = hCut.context.applyAcceptedMessageEdit({
    threadId: "codex-cut-miss", turnId: "t2-not-in-window", messageId: "u2",
    prompt: "新内容", clientUserMessageId: "cid-cut",
    result: { ok: true, confirmed: true, threadId: "codex-cut-miss", turnId: "t2-new", clientUserMessageId: "cid-cut", deliveryState: "accepted" },
  });
  assert.equal(cutRes.applied, false);
  assert.equal(cutRes.needsFullSelect, true, "原编辑轮不在当前窗口时必须安全退回 needsFullSelect 避免污染 pruneCachedHistory");
  assert.equal(hCut.context.turns.has("t2-new"), false, "不得把 t2-new 尾插到未知旧轮之后");

  hCut.context.applyAcceptedMessageEdit({
    threadId: "other-thread-bg", turnId: "o1", messageId: "ou1",
    prompt: "后台完成", clientUserMessageId: "cid-bg",
    result: { ok: true, confirmed: true, threadId: "other-thread-bg", turnId: "o2", clientUserMessageId: "cid-bg", deliveryState: "accepted" },
  });
  assert.deepEqual(persistedCanceled, ["other-thread-bg"], "切离会话时必须取消 60ms 延迟写盘任务");
  assert.equal(readCacheRemoved.filter(r => r.tid === "other-thread-bg").length, 2, "切离会话时须清理 transcript 与 thread readCache");

  // P1-3：Codex 首轮编辑后，若 reloadThread 尚未包含新建的 inProgress 尾部轮 t4-new，t4-new 必须排在历史末尾且刷新 olderCursor
  const hOrder = await createEditHandoffHarness({
    threadId: "codex-order-tail",
    backend: "codex",
    olderCursor: "cursor-before-t4",
    turns: [{ id: "t4-new", status: "inProgress", items: [] }],
    apiHandler: async path => {
      if (path === "/api/read/history") {
        return {
          ok: true, threadId: "codex-order-tail", nextCursor: "cursor-before-t2",
          data: [
            { id: "t3", status: "completed", items: [{ id: "u3", type: "userMessage", content: [{ type: "text", text: "第3轮" }] }] },
            { id: "t2", status: "completed", items: [{ id: "u2", type: "userMessage", content: [{ type: "text", text: "第2轮" }] }] },
          ],
        };
      }
      return { ok: true };
    },
  });
  await hOrder.context.readHistoryPage(false, hOrder.context.selectionVersion);
  assert.deepEqual([...hOrder.context.turns.keys()], ["t2", "t3", "t4-new"],
    "firstShared < 0 时新建进行中的 t4-new 必须留在历史末尾，不得倒排到第 2 轮之前");
  assert.equal(hOrder.getOlderCursor(), "cursor-before-t2", "仅有未落盘尾部新轮时同样必须刷新 olderCursor");

  // P1-4：Claude Frame 2 接替时同步置 followMessages=true、先 renderMessages 再 rememberTranscript，且 editingMessage===null 时仍按回执护住 Frame 1 并唤醒 Frame 2
  const idFollow = "claude-follow-check";
  const eventsOrder = [];
  let wakeCount = 0;
  const hFollow = await createEditHandoffHarness({
    threadId: idFollow,
    backend: "claude",
    turns: [
      { id: "f-t1", _nativeUserId: "nu-f1", status: "completed", items: [{ id: "f-u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
      { id: "f-t2", _nativeUserId: "nu-f2", status: "completed", items: [{ id: "f-u2", type: "userMessage", content: [{ type: "text", text: "第二轮" }] }] },
    ],
  });
  const origRender = hFollow.context.renderMessages;
  hFollow.context.renderMessages = () => { eventsOrder.push("render"); origRender(); };
  hFollow.context.rememberTranscript = () => { eventsOrder.push(`remember:${hFollow.pane.state.followMessages}`); };
  hFollow.context.resolvePending = async () => { wakeCount += 1; };
  hFollow.pane.setFollowMessages(false);
  // 模拟切走切回后 editingMessage===null，但 editMessage 回执仍在途
  hFollow.context.savePending({
    id: "rcpt-f2", action: "editMessage", deviceId: "dev-1", selectionToken: "sel-tok-1", operationScope: "dev-1",
    payload: { threadId: idFollow, turnId: "f-t2", messageId: "f-u2", prompt: "新第二轮", clientUserMessageId: "cid-f2" },
  });
  // Frame 1（仅剩 f-t1）：即使 editingMessage===null 也不得提前删空 f-t2
  hFollow.context.receive({
    method: "claude/history/updated",
    params: { threadId: idFollow, thread: { id: idFollow, queuedMessages: [], queuedEdits: [] }, turnIds: ["f-t1"],
      turns: [{ id: "f-t1", _nativeUserId: "nu-f1", status: "completed", items: [{ id: "f-u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] }] },
  });
  assert.equal(hFollow.context.turns.has("f-t2"), true, "回执在途即使无本地编辑框也须跳过 Frame 1 截断");
  // Frame 2（不传 turnIds 验证兜底清理 + 携带匹配 clientId）
  eventsOrder.length = 0;
  hFollow.pane.setClaudeOrder(["f-t1", "f-t2"]);
  hFollow.context.receive({
    method: "claude/history/updated",
    params: { threadId: idFollow, thread: { id: idFollow, status: { type: "active" }, queuedMessages: [], queuedEdits: [] },
      turns: [
        { id: "f-t2-new", _nativeUserId: "nu-f2-new", status: "inProgress",
          items: [{ id: "f-u2-new", type: "userMessage", clientId: "cid-f2", content: [{ type: "text", text: "新第二轮" }] }] },
        { id: "f-t1", _nativeUserId: "nu-f1", status: "completed", items: [{ id: "f-u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
      ] },
  });
  assert.equal(hFollow.pane.state.followMessages, true, "Frame 2 接替必须恢复 followMessages=true");
  assert.deepEqual(eventsOrder, ["render", "remember:true"], "Frame 2 接替须先同步 renderMessages 再 rememberTranscript");
  assert.equal(wakeCount, 1, "Frame 2 到达须立即唤醒 resolvePending");
  assert.equal(hFollow.context.currentClaudeHistoryOrder().includes("f-t2"), false, "缺 params.turnIds 时同样须从 claudeHistoryOrder 剔除旧轮 f-t2");
});


test("历史消息编辑第 2 轮审查回归：在途分页中间帧早退、窗口外 cutIndex 清理、needsFullSelect 闭环与重连回声清理", async () => {
  // R2-P1-1：Codex 编辑分页首轮 t4 期间收到未确认中间帧 [t3, t2, t1] 时直接早退，绝不倒插到编辑框下方
  const idEarly = "codex-inflight-early-return";
  let resolveEarlyEdit;
  const hEarly = await createEditHandoffHarness({
    threadId: idEarly,
    backend: "codex",
    olderCursor: "cursor-before-t4",
    turns: [
      { id: "t4", status: "completed", items: [
        { id: "u4", type: "userMessage", content: [{ type: "text", text: "旧第4轮" }],
          messageMetadata: { turnId: "t4", messageId: "u4", editable: true } },
      ] },
      { id: "t5", status: "completed", items: [{ id: "u5", type: "userMessage", content: [{ type: "text", text: "旧第5轮" }] }] },
    ],
    apiHandler: async (path, payload) => {
      if (path === "/api/action/editMessage") {
        return await new Promise(resolve => { resolveEarlyEdit = () => resolve({
          state: "completed",
          result: { ok: true, confirmed: true, threadId: idEarly, turnId: "t4-new",
            clientUserMessageId: payload.clientUserMessageId, deliveryState: "accepted" },
        }); });
      }
      if (path === "/api/read/history") {
        // 截断后的中间页（尚无 t4-new）
        return {
          ok: true, threadId: idEarly, nextCursor: null,
          data: [
            { id: "t3", status: "completed", items: [{ id: "u3", type: "userMessage", content: [{ type: "text", text: "第3轮" }] }] },
            { id: "t2", status: "completed", items: [{ id: "u2", type: "userMessage", content: [{ type: "text", text: "第2轮" }] }] },
          ],
        };
      }
      return { ok: true };
    },
  });
  hEarly.context.beginMessageEdit(idEarly, hEarly.context.turns.get("t4").items[0]);
  hEarly.getEditing().text = "新第4轮";
  const earlySubmit = hEarly.context.submitMessageEdit();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await hEarly.context.readHistoryPage(false, hEarly.context.selectionVersion);
  assert.deepEqual([...hEarly.context.turns.keys()], ["t4", "t5"],
    "编辑在途收到未确认中间分页时必须早退，绝不把更早历史倒插到编辑框下方");
  assert.equal(hEarly.getEditing()?.reverted, true, "完整历史（nextCursor=null）已不含原编辑轮时应记 reverted=true");
  resolveEarlyEdit();
  await earlySubmit;
  assert.deepEqual([...hEarly.context.turns.keys()], ["t2", "t3", "t4-new"], "确认后静默重读顺序应为 [t2, t3, t4-new]");

  // R2-P1-2 + R2-P2-1：prepareHistoryPageEditHandoff 遇到 cutIndex < 0 时彻底清空旧窗口轮次并同步 inProgress 活跃态
  const idWin = "antigravity-window-out";
  const hWin = await createEditHandoffHarness({
    threadId: idWin,
    backend: "antigravity",
    turns: [
      { id: "old-t4", status: "completed", items: [{ id: "ou4", type: "userMessage", content: [{ type: "text", text: "旧4" }] }] },
      { id: "old-t5", status: "completed", items: [{ id: "ou5", type: "userMessage", content: [{ type: "text", text: "旧5" }] }] },
    ],
    apiHandler: async path => {
      if (path === "/api/read/history") {
        return {
          ok: true, threadId: idWin, turnIds: ["t1", "t2-new"], nextCursor: null,
          data: [
            { id: "t2-new", status: "inProgress", items: [{ id: "u2-new", type: "userMessage", clientId: "cid-win", content: [{ type: "text", text: "窗口外编辑新消息" }] }] },
            { id: "t1", status: "completed", items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
          ],
        };
      }
      return { ok: true };
    },
  });
  hWin.context.thread.lastTurnOutcome = { kind: "failed" };
  hWin.context.savePending({
    id: "rcpt-win", action: "editMessage", deviceId: "dev-1", selectionToken: "sel-tok-1", operationScope: "dev-1",
    payload: { threadId: idWin, turnId: "t2-offscreen", messageId: "u2-off", prompt: "窗口外编辑新消息", clientUserMessageId: "cid-win" },
  });
  await hWin.context.readHistoryPage(false, hWin.context.selectionVersion);
  assert.deepEqual([...hWin.context.turns.keys()], ["t1", "t2-new"],
    "cutIndex < 0 时 prepareHistoryPageEditHandoff 必须清理不在权威列表的旧窗口轮次 old-t4/old-t5");
  assert.equal(hWin.context.thread.status.type, "active", "命中 inProgress 新轮时应同步活跃态");
  assert.equal(hWin.context.thread.lastTurnOutcome, null, "命中 inProgress 新轮时应清除旧失败角标");

  // R2-P1-3：events.js 遇到 cutIndex < 0 时消费 needsFullSelect 触发一次 selectThread 且不渲染脏中间帧；二次确认不重复清屏
  const idLoop = "codex-needs-full-select";
  const hLoop = await createEditHandoffHarness({
    threadId: idLoop,
    backend: "codex",
    turns: [
      { id: "stale-t4", status: "completed", items: [{ id: "su4", type: "userMessage", content: [{ type: "text", text: "旧4" }] }] },
    ],
  });
  const rendersBefore = hLoop.renderCount;
  hLoop.context.savePending({
    id: "rcpt-loop", action: "editMessage", deviceId: "dev-1", selectionToken: "sel-tok-1", operationScope: "dev-1",
    payload: { threadId: idLoop, turnId: "t2-missing", messageId: "u2-missing", prompt: "新问题", clientUserMessageId: "cid-loop" },
  });
  hLoop.context.receive({
    method: "item/updated",
    params: {
      threadId: idLoop, turnId: "t2-new",
      item: { id: "u2-new", type: "userMessage", clientId: "cid-loop", content: [{ type: "text", text: "新问题" }] },
    },
  });
  assert.equal(hLoop.selectCalls.length, 1, "events.js 遇到 needsFullSelect 必须立即触发一次 selectThread");
  assert.equal(hLoop.renderCount, rendersBefore, "needsFullSelect 时不得先把乱序中间帧渲染上屏");
  // 紧接着 HTTP 200 二次进入 applyAcceptedMessageEdit：因已登记幂等，绝不触发第二次 selectThread 清屏
  const secondHandoff = hLoop.context.applyAcceptedMessageEdit({
    threadId: idLoop, turnId: "t2-missing", messageId: "u2-missing", prompt: "新问题", clientUserMessageId: "cid-loop",
    result: { ok: true, confirmed: true, threadId: idLoop, turnId: "t2-new", clientUserMessageId: "cid-loop", deliveryState: "accepted" },
  });
  assert.equal(secondHandoff.needsFullSelect, false, "二次确认路径不得重复返回 needsFullSelect 导致二次清屏");

  // R2-P1-4：刷新恢复后的 resolvePending 同样受一次性回声保护，且 remote/reconnected 后立刻清掉未消费凭证不误吞外部真回退
  const idReload = "claude-reload-echo";
  const hReload = await createEditHandoffHarness({
    threadId: idReload,
    backend: "claude",
    turns: [
      { id: "rl-t1", _nativeUserId: "nu-rl1", status: "completed", items: [{ id: "rl-u1", type: "userMessage", content: [{ type: "text", text: "前序" }] }] },
      { id: "rl-t2", _nativeUserId: "nu-rl2", status: "completed", items: [{ id: "rl-u2", type: "userMessage", content: [{ type: "text", text: "旧问" }] }] },
    ],
  });
  // 模拟刷新后未调用 noteLocalMessageEditStarted，直接由 resolvePending 确认编辑
  hReload.context.applyAcceptedMessageEdit({
    threadId: idReload, turnId: "rl-t2", messageId: "rl-u2", prompt: "刷新恢复后新问", clientUserMessageId: "cid-rl",
    result: { ok: true, confirmed: true, threadId: idReload, clientUserMessageId: "cid-rl", deliveryState: "accepted" },
  });
  // 紧随其后晚到的本次回退回声：应被补建的凭证一次性吸收，不触发 selectThread 且保留新气泡
  hReload.context.receive({ method: "remote/threadReverted", params: { threadId: idReload } });
  assert.equal(hReload.selectCalls.length, 0, "刷新后恢复的编辑同样应吸收紧随其后晚到的回退回声");
  assert.equal(hReload.context.withSentMessageDisplays().some(t => t.items.some(i => i.clientId === "cid-rl")), true);

  // 重连场景：确认后尚未收到回声就触发 remote/reconnected -> 立即失效旧凭证，随后外部回退必须正常触发 selectThread
  hReload.context.turns.set("rl-t3", { id: "rl-t3", status: "completed", items: [{ id: "rl-u3", type: "userMessage", content: [{ type: "text", text: "第三轮" }] }] });
  hReload.context.applyAcceptedMessageEdit({
    threadId: idReload, turnId: "rl-t3", messageId: "rl-u3", prompt: "第三轮修改", clientUserMessageId: "cid-rl-2",
    result: { ok: true, confirmed: true, threadId: idReload, clientUserMessageId: "cid-rl-2", deliveryState: "accepted" },
  });
  hReload.context.EventSource = { OPEN: 1 };
  hReload.context.stream = { readyState: 1 };
  hReload.context.receive({ method: "remote/reconnected", params: { serviceConnected: true } });
  hReload.context.receive({ method: "remote/threadReverted", params: { threadId: idReload } });
  assert.equal(hReload.selectCalls.length, 1, "SSE 重连后旧未消费回声凭证必须失效，不得误吞外部真实回退");
});


test("历史消息编辑第 3 轮审查回归：Codex 窗口外护住前序、Claude 首轮投影置尾、复用同 turnId 事件路径清旧项、无编辑框回退失败刷新与 reload 异常护回声", async () => {
  // R3-P1-1：Codex（无 turnIds）在 cutIndex < 0 时，pageTurnIds 护住本页合法前序轮 T1，且 messageVersion 同步推进
  const idCodexPage = "codex-r3-page-keep";
  const hCodexPage = await createEditHandoffHarness({
    threadId: idCodexPage,
    backend: "codex",
    turns: [
      { id: "T1", status: "completed", items: [{ id: "U1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
      { id: "T9-stale", status: "completed", items: [{ id: "U9", type: "userMessage", content: [{ type: "text", text: "残留旧轮" }] }] },
    ],
    apiHandler: async path => {
      if (path === "/api/read/history") {
        return {
          ok: true, threadId: idCodexPage, nextCursor: null,
          data: [
            { id: "T2-new", status: "inProgress", items: [{ id: "U2-new", type: "userMessage", clientId: "cid-r3-1", content: [{ type: "text", text: "新第二轮" }] }] },
            { id: "T1", status: "completed", items: [{ id: "U1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
          ],
        };
      }
      return { ok: true };
    },
  });
  hCodexPage.context.savePending({
    id: "rcpt-r3-1", action: "editMessage", deviceId: "dev-1", selectionToken: "sel-tok-1", operationScope: "dev-1",
    payload: { threadId: idCodexPage, turnId: "T2-missing", messageId: "U2", prompt: "新第二轮", clientUserMessageId: "cid-r3-1" },
  });
  await hCodexPage.context.readHistoryPage(false, hCodexPage.context.selectionVersion);
  assert.deepEqual([...hCodexPage.context.turns.keys()], ["T1", "T2-new"],
    "Codex cutIndex < 0 时必须保留本页合法前序轮 T1 并清理不在本页的残留旧轮 T9-stale");
  assert.ok(hCodexPage.pane.state.messageVersion >= (hCodexPage.pane.state.turnVersions.get("T9-stale") || 0),
    "删除旧轮写入 turnVersions 后必须同步推进 messageVersion 维持全局不变量");

  // R3-P1-2：Claude > 4 轮会话编辑分页首轮（cutIndex === 0）且 HTTP 响应无 turnId 时，补回更早 [T1, T2] 后新气泡必须位于末尾而非倒插顶部
  const idClaudeTail = "claude-r3-tail-order";
  const hClaudeTail = await createEditHandoffHarness({
    threadId: idClaudeTail,
    backend: "claude",
    olderCursor: "2",
    turns: [
      { id: "T3", _nativeUserId: "nu-3", status: "completed", items: [
        { id: "U3", type: "userMessage", content: [{ type: "text", text: "旧第3轮" }],
          messageMetadata: { turnId: "T3", messageId: "U3", editable: true } },
      ] },
      { id: "T4", _nativeUserId: "nu-4", status: "completed", items: [{ id: "U4", type: "userMessage", content: [{ type: "text", text: "旧第4轮" }] }] },
    ],
    apiHandler: async (path, payload) => {
      if (path === "/api/action/editMessage") {
        return { state: "completed", result: { ok: true, confirmed: true, threadId: idClaudeTail,
          messageId: payload.clientUserMessageId, clientUserMessageId: payload.clientUserMessageId, deliveryState: "accepted" } };
      }
      if (path === "/api/read/history") {
        // 补回前两轮但新消息尚未落盘
        return {
          ok: true, threadId: idClaudeTail, turnIds: ["T1", "T2"], nextCursor: null,
          data: [
            { id: "T2", _nativeUserId: "nu-2", status: "completed", items: [{ id: "U2", type: "userMessage", content: [{ type: "text", text: "第2轮" }] }] },
            { id: "T1", _nativeUserId: "nu-1", status: "completed", items: [{ id: "U1", type: "userMessage", content: [{ type: "text", text: "第1轮" }] }] },
          ],
        };
      }
      return { ok: true };
    },
  });
  hClaudeTail.context.beginMessageEdit(idClaudeTail, hClaudeTail.context.turns.get("T3").items[0]);
  hClaudeTail.getEditing().text = "编辑后的第3轮";
  await hClaudeTail.context.submitMessageEdit();
  const tailSnap = hClaudeTail.renderSnapshots.at(-1);
  assert.deepEqual(tailSnap.turns.map(t => t.items[0].text), ["第1轮", "第2轮", "编辑后的第3轮"],
    "编辑分页首轮无 turnId 时，补回更早历史后新气泡必须位于末尾，不得倒插到第 1 轮之前");

  // R3-P1-3：后端复用同 turnId 且 events.js 先收到 item/updated(U2-new) 写到旧轮上时，必须清掉旧问旧答与旧终态
  const idReuseEvent = "codex-r3-reuse-via-event";
  const hReuseEvent = await createEditHandoffHarness({
    threadId: idReuseEvent,
    backend: "codex",
    turns: [
      { id: "T1", status: "completed", items: [{ id: "U1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
      { id: "T2", status: "completed", error: { message: "旧错误" }, plan: [{ step: "旧计划", status: "completed" }],
        items: [
          { id: "U2-old", type: "userMessage", content: [{ type: "text", text: "旧问题" }],
            messageMetadata: { turnId: "T2", messageId: "U2-old", editable: true } },
          { id: "A2-old", type: "agentMessage", status: "completed", text: "旧回答" },
        ] },
    ],
  });
  hReuseEvent.context.savePending({
    id: "rcpt-reuse-ev", action: "editMessage", deviceId: "dev-1", selectionToken: "sel-tok-1", operationScope: "dev-1",
    payload: { threadId: idReuseEvent, turnId: "T2", messageId: "U2-old", prompt: "复用同ID新问题", clientUserMessageId: "cid-reuse-ev" },
  });
  hReuseEvent.context.receive({
    method: "item/updated",
    params: {
      threadId: idReuseEvent, turnId: "T2",
      item: { id: "U2-new", type: "userMessage", clientId: "cid-reuse-ev", content: [{ type: "text", text: "复用同ID新问题" }] },
    },
  });
  const rebuiltT2 = hReuseEvent.context.turns.get("T2");
  assert.equal(rebuiltT2.status, "inProgress", "复用同 turnId 经事件到达时必须重建为 inProgress，不得保留旧 completed");
  assert.equal(rebuiltT2.error, undefined, "不得保留旧轮 error");
  assert.equal(rebuiltT2.plan, undefined, "不得保留旧轮 plan");
  assert.deepEqual(Array.from(rebuiltT2.items, i => i.id), ["U2-new"], "必须清除旧轮 U2-old 与 A2-old，仅留新 U2-new");
  assert.equal(hReuseEvent.context.thread.status.type, "active", "复用同 turnId 确认后须进入活跃态");

  // R3-P1-4：切走切回（editingMessage===null）在途拦截过 remote/threadReverted 后若发送失败，必须刷新清掉失效旧分支
  const idBgFail = "codex-r3-bg-revert-fail";
  let resolveBgFail;
  const hBgFail = await createEditHandoffHarness({
    threadId: idBgFail,
    backend: "codex",
    turns: [
      { id: "T1", status: "completed", items: [{ id: "U1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
      { id: "T2", status: "completed", items: [
        { id: "U2", type: "userMessage", content: [{ type: "text", text: "旧第二轮" }],
          messageMetadata: { turnId: "T2", messageId: "U2", editable: true } },
      ] },
    ],
    apiHandler: async path => {
      if (path === "/api/action/editMessage") return await new Promise(resolve => { resolveBgFail = resolve; });
      return { ok: true };
    },
  });
  hBgFail.context.beginMessageEdit(idBgFail, hBgFail.context.turns.get("T2").items[0]);
  hBgFail.getEditing().text = "将失败的新问题";
  const bgFailPromise = hBgFail.context.submitMessageEdit();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  // 模拟切走又迅速切回导致 editingMessage 被清空，随后在途拦截了 remote/threadReverted
  hBgFail.context.setEditingMessage(null);
  hBgFail.context.receive({ method: "remote/threadReverted", params: { threadId: idBgFail } });
  assert.equal(hBgFail.selectCalls.length, 0);
  // 随后发送失败（错误信息不含“历史已回退”字样）
  resolveBgFail({ state: "failed", result: { ok: false, message: "upstream 500 error" } });
  await bgFailPromise;
  assert.equal(hBgFail.selectCalls.length, 1, "即使 editingMessage 已为空，在途拦截过回退后失败也必须触发 selectThread 清理失效旧分支");

  // R3-P2-1：mutate 成功但紧随其后的 reloadThread 抛错时，不得误删刚建立的一次性回声凭证
  const idReloadErr = "claude-r3-reload-throws";
  let errCid;
  const hReloadErr = await createEditHandoffHarness({
    threadId: idReloadErr,
    backend: "claude",
    turns: [
      { id: "E1", _nativeUserId: "nu-e1", status: "completed", items: [{ id: "EU1", type: "userMessage", content: [{ type: "text", text: "第一轮" }] }] },
      { id: "E2", _nativeUserId: "nu-e2", status: "completed", items: [
        { id: "EU2", type: "userMessage", content: [{ type: "text", text: "旧第二轮" }],
          messageMetadata: { turnId: "E2", messageId: "EU2", editable: true } },
      ] },
    ],
    apiHandler: async (path, payload) => {
      if (path === "/api/action/editMessage") {
        errCid = payload.clientUserMessageId;
        return { state: "completed", result: { ok: true, confirmed: true, threadId: idReloadErr,
          messageId: payload.clientUserMessageId, clientUserMessageId: payload.clientUserMessageId, deliveryState: "accepted" } };
      }
      return { ok: true };
    },
  });
  hReloadErr.context.reloadThread = async () => { throw new Error("network blip"); };
  hReloadErr.context.beginMessageEdit(idReloadErr, hReloadErr.context.turns.get("E2").items[0]);
  hReloadErr.getEditing().text = "已提交但 reload 偶发报错";
  await hReloadErr.context.submitMessageEdit();
  // 晚到的本次回退回声必须仍被保留的凭证吸收，绝不清屏或误删新气泡
  hReloadErr.context.receive({ method: "remote/threadReverted", params: { threadId: idReloadErr } });
  assert.equal(hReloadErr.selectCalls.length, 0, "reloadThread 偶发报错不得误删已提交编辑的一次性回声凭证");
  assert.equal(hReloadErr.context.withSentMessageDisplays().some(t => t.items.some(i => i.clientId === errCid)), true,
    "reloadThread 偶发报错后晚到回声仍须保留已确认新气泡");
});


test("消息队列同时展示图片与文件芯片及多附件计数，编辑取回通过权威回执补全缺失图片并保留视频暂存预览", async () => {
  const { attachmentsFromQueuedMessage, renderQueuedMessageAttachments } = await import("../../assets/harness/attachments.js");
  const { hasRicherQueueAttachments, hasRicherQueueEditAttachments } = await import("../../assets/harness/features/conversation/session-model.js");

  // 1) 构造轻量 DOM 环境验证 renderQueuedMessageAttachments 同时展示图片缩略图、+N 计数与文件名称芯片
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const makeNode = tag => {
    const attrs = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      className: "",
      children: [],
      textContent: "",
      title: "",
      alt: "",
      dataset: {},
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      append(...items) {
        for (const item of items) {
          if (item && typeof item === "object") this.children.push(item);
        }
      },
      querySelector(sel) {
        const cls = sel.startsWith(".") ? sel.slice(1) : null;
        const walk = list => {
          for (const child of list) {
            if (cls ? child.className.split(/\s+/).includes(cls) : child.tagName.toLowerCase() === sel.toLowerCase()) return child;
            const nested = walk(child.children || []);
            if (nested) return nested;
          }
          return null;
        };
        return walk(this.children);
      }
    };
    return node;
  };
  globalThis.location = { origin: "http://127.0.0.1:45223", href: "http://127.0.0.1:45223/" };
  globalThis.document = {
    createElement: tag => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag)
  };
  try {
    const imgUrl1 = `/api/images/${"1".repeat(64)}`;
    const imgUrl2 = `/api/images/${"2".repeat(64)}`;
    const mixedMessage = {
      id: "q-mixed",
      remoteImages: [
        { source: "C:\\Users\\u\\.elves\\desktop-input-files\\h\\u\\0\\a.png", url: imgUrl1, mime: "image/png" },
        { source: "C:\\Users\\u\\.elves\\desktop-input-files\\h\\u\\1\\b.png", url: imgUrl2, mime: "image/png" }
      ],
      context: {
        imageAttachments: [
          { src: "C:\\Users\\u\\.elves\\desktop-input-files\\h\\u\\0\\a.png", name: "a.png" },
          { src: "C:\\Users\\u\\.elves\\desktop-input-files\\h\\u\\1\\b.png", name: "b.png" }
        ],
        fileAttachments: [
          { kind: "file", name: "demo.mp4", size: 2048, source: "a".repeat(64), staged: { id: "11111111-1111-4111-8111-111111111111", index: 0, entries: 1 } },
          { kind: "folder", name: "docs", size: 4096, source: "b".repeat(64) }
        ]
      }
    };
    const rendered = renderQueuedMessageAttachments(mixedMessage);
    assert.ok(rendered, "混合附件队列项必须渲染附件容器");
    assert.equal(rendered.getAttribute("aria-label"), "4 个附件");
    assert.ok(rendered.querySelector(".queued-message-attachment"), "必须渲染图片缩略图");
    assert.equal(rendered.querySelector(".queued-message-attachment-count")?.textContent, "+1", "多图必须显示紧凑 +N 计数");
    assert.equal(rendered.querySelector(".queued-message-file-name")?.textContent, "demo.mp4", "有图时不能隐藏文件附件且须展示首项名称");
    assert.equal(rendered.querySelector(".queued-message-file-count")?.textContent, "+1", "多文件必须显示紧凑 +N 计数");

    // 无 remoteImages 的旧事件降级：仍应显示图片占位芯片，不能完全空白
    const fallbackRendered = renderQueuedMessageAttachments({
      id: "q-fallback",
      context: {
        imageAttachments: [{ src: "C:\\Users\\u\\shot.png", name: "shot.png" }]
      }
    });
    assert.ok(fallbackRendered?.querySelector(".queued-message-image-fallback"), "缺 remoteImages 时须降级展示图片芯片而非空白");

    // 2) attachmentsFromQueuedMessage 保留单槽视频的 staged 引用，且多图与文件全部还原
    const restored = await attachmentsFromQueuedMessage(mixedMessage);
    assert.equal(restored.length, 4);
    assert.equal(restored[0].kind, "remote-file");
    assert.deepEqual(restored[0].staged, { id: "11111111-1111-4111-8111-111111111111", index: 0, entries: 1 },
      "队列视频文件取回编辑须保留单槽 staged 元信息供视频封面预览");
    assert.equal(restored[1].kind, "remote-folder");
    assert.equal(restored[1].staged, undefined);
    assert.equal(restored[2].kind, "remote");
    assert.equal(restored[3].kind, "remote");
  } finally {
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
  }

  // 3) 同 revision 附件补全判定
  const staleMsg = {
    id: "m1",
    context: { imageAttachments: [{ src: "C:\\a.png", name: "a.png" }] }
  };
  const richMsg = {
    id: "m1",
    remoteImages: [{ source: "C:\\a.png", url: `/api/images/${"c".repeat(64)}`, mime: "image/png" }],
    context: { imageAttachments: [{ src: "C:\\a.png", name: "a.png" }] }
  };
  assert.equal(hasRicherQueueAttachments([staleMsg], [richMsg]), true, "同版本快照补齐 remoteImages 时应允许原位增强");
  assert.equal(hasRicherQueueAttachments([richMsg], [staleMsg]), false, "缺少 remoteImages 的快照绝不能覆盖已有完整快照");
  assert.equal(hasRicherQueueAttachments([richMsg], [richMsg]), false, "附件无增益时保持 ignore");
  assert.equal(hasRicherQueueEditAttachments(
    [{ editId: "e1", message: staleMsg }],
    [{ editId: "e1", message: richMsg }]
  ), true, "同版本 queuedEdits 补齐 remoteImages 时应允许增强");

  // 4) 用户要求（2026-12-09）：排队消息取回直接作为普通草稿，removeQueued(returnDraft: true) 返回的权威 draft
  //    同时无损还原 staged-image 图片与 staged 视频/文件附件并直接写入普通草稿（零只读锁）。
  const restoredDraft = await withHarnessMocks({
    "attachments.js": { attachmentsFromQueuedMessage: async () => [] },
    "local-inputs.js": { isLocalInput: entry => entry?.kind === "file" || entry?.kind === "folder" },
    "ui/notice.js": { notice() {} },
    "ui/popup.js": { closePopup() {} },
    "core/actions.js": { closeComposerMenus() {}, mutate: async () => ({}), updateComposer() {} },
    "core/pane-registry.js": {
      getConversationPanesForThread: () => [],
      getMainConversationPane: () => null,
      getMainPaneAttachments: () => null,
      getMainPaneRef: () => null,
      readMainComposerState: () => ({}),
      readMainSessionState: () => ({}),
    },
    "core/state.js": { getBusy: () => false, getConnected: () => true, session: null, getStopping: () => false },
    "features/conversation/receipt-context.js": {
      beginReceiptActivity: () => () => {},
      captureReceiptOwner: payload => ({ payload }),
      receiptActivityForThread: () => null,
    },
    "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
    "features/composer/draft-restore.js": { restoreDraft() {} },
    "features/composer/file-mentions.js": { MAX_FILE_MENTIONS: 16 },
    "features/composer/input-content.js": {
      queuedMessageInputDraft: msg => ({ text: msg.text || "", skills: [], fileMentions: [], inlineQuotes: [], quotes: [] }),
    },
    "features/composer/drafts.js": {
      inputDraftEmpty: () => false,
      normalizeQueueInsertBeforeIds: () => [],
      persistQueuedEditDraft() {},
      persistQueuedEdits() {},
      recoveryGeneration: 1,
      snapshotDraft: () => ({}),
      storeDraft() {},
      storedDraft: () => null,
    },
    "features/composer/options-state.js": { setSelectedEffort() {}, setSelectedModel() {} },
    "features/composer/prompt-optimization-state.js": {
      cancelPromptOptimizationForScope() {},
      promptOptimizationScopeKey: () => "",
    },
    "features/composer/prompt-editor.js": {
      focusPromptEditor() {},
      resizeComposerInput() {},
      resizeEditorInput() {},
    },
    "features/conversation/pending-state.js": { pending: null, reportMutationError() {} },
    "features/messages/message-edit.js": { editingMessage: null },
    "features/quotes/model.js": { MAX_INLINE_QUOTES: 16, MAX_QUOTES: 16 },
    "features/queue/sent-display.js": { confirmedSendDisplayFor: () => null },
    "features/queue/state.js": {
      editingQueuedMessage: null,
      editingQueuedPanesForEdit: () => [],
      getPaneEditingQueuedMessage: () => null,
      hasQueuedActionBusyForThread: () => false,
      queuedActionBusy: new Set(),
      queuedEditById: () => null,
      queuedEdits: new Map(),
      setEditingQueuedMessage() {},
      setPaneEditingQueuedMessage() {},
      validQueuedMessageEdit: () => false,
    },
    "features/session/capabilities.js": {
      backendConnected: () => true,
      privateInputScope: () => "",
      threadReadOnly: () => false,
    },
    "features/session/instances.js": {
      activeInstanceId: () => "",
      conversationInstanceId: () => "",
      sessionInstanceEnabled: () => true,
    },
    "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
  }, async loader => {
    const queuedEditMod = await loader.importModule("features/queue/queued-edit.js");
    const authDraft = {
      prompt: "看截图和视频",
      skills: [],
      images: [{
        name: "a.png",
        mime: "image/png",
        size: 1234,
        staged: { id: "11111111-1111-4111-8111-111111111111", index: 0, entries: 1 }
      }],
      files: [
        {
          kind: "file",
          name: "demo.mp4",
          size: 5678,
          staged: { id: "22222222-2222-4222-8222-222222222222", index: 0, entries: 1 }
        },
        {
          kind: "file",
          name: "doc.txt",
          size: 10,
          staged: { id: "22222222-2222-4222-8222-222222222222", index: 1, entries: 1 }
        }
      ]
    };
    return queuedEditMod.buildDraftFromQueuedPayload(authDraft);
  });
  assert.equal(restoredDraft.text, "看截图和视频");
  assert.equal(restoredDraft.attachments.length, 3, "取回普通草稿须同时还原图片、视频与文件附件");
  assert.equal(restoredDraft.attachments[0].kind, "staged-image", "服务端重暂存图片应还原为可直接预览和普通发送的 staged-image");
  assert.equal(restoredDraft.attachments[1].kind, "file");
  assert.equal(restoredDraft.attachments[1].staged.id, "22222222-2222-4222-8222-222222222222", "视频保留暂存槽位用于普通草稿封面预览与播放");
  assert.equal(restoredDraft.attachments[2].name, "doc.txt");
});


test("UI-006: Slash 多词查询、CamelHumps 分词打分与内联标签边界对齐 Codex App", async () => {
  const rules = await import(new URL("../../assets/harness/features/composer/composer-rules.js", import.meta.url));
  const promptOf = (value, cursor = value.length) => ({ value, selectionStart: cursor, selectionEnd: cursor });

  // 1) readSlashQuery 合法触发（单行空格、连写、分隔符、中文、已有前文与尾空格）
  assert.deepEqual(rules.readSlashQuery(promptOf("/")), { query: "", raw: "", hasTrailingSpace: false, start: 0, end: 1 });
  assert.deepEqual(rules.readSlashQuery(promptOf("解释 /")), { query: "", raw: "", hasTrailingSpace: false, start: 3, end: 4 });
  assert.deepEqual(rules.readSlashQuery(promptOf("/open ")), { query: "open", raw: "open ", hasTrailingSpace: true, start: 0, end: 6 });
  assert.deepEqual(rules.readSlashQuery(promptOf("/open item")), { query: "open item", raw: "open item", hasTrailingSpace: false, start: 0, end: 10 });
  assert.deepEqual(rules.readSlashQuery(promptOf("/openItem")), { query: "openitem", raw: "openItem", hasTrailingSpace: false, start: 0, end: 9 });
  assert.deepEqual(rules.readSlashQuery(promptOf("/plugin:open-item")), { query: "plugin:open-item", raw: "plugin:open-item", hasTrailingSpace: false, start: 0, end: 17 });
  assert.deepEqual(rules.readSlashQuery(promptOf("/提示词 优化")), { query: "提示词 优化", raw: "提示词 优化", hasTrailingSpace: false, start: 0, end: 7 });
  assert.deepEqual(rules.readSlashQuery(promptOf("请帮我 /open item 然后继续", 14)), { query: "open item", raw: "open item", hasTrailingSpace: false, start: 4, end: 14 });

  // 2) readSlashQuery 拦截边界（/ 后首空白、双空格、额外 /、换行、标点、路径、非折叠选区、超长/超词）
  for (const invalid of [
    "/ ", "1 / 2", "A / B", "/open  ", "/open  item", "/open\nitem",
    "/usr/local/bin", "/review src/app.js", "docs/open item", "https://a.com/open",
    "/open, hello", "/open（说明）", "/open?", `/${"a".repeat(81)}`, "/a b c d e f g h i"
  ]) {
    assert.equal(rules.readSlashQuery(promptOf(invalid)), null, `不应触发 Slash 查询: ${JSON.stringify(invalid)}`);
  }
  assert.equal(rules.readSlashQuery({ value: "/open item", selectionStart: 1, selectionEnd: 5 }), null, "非折叠选区不触发");

  // 3) minStart 截断保护（不跨光标前最后一个内联标签误匹配前文 `/`）
  assert.equal(rules.readSlashQuery(promptOf("/old item"), { minStart: 5 }), null, "不得跨内联标签匹配芯片前的 /old");
  assert.deepEqual(
    rules.readSlashQuery(promptOf("前文/open item"), { minStart: 2 }),
    { query: "open item", raw: "open item", hasTrailingSpace: false, start: 2, end: 12 },
    "紧跟内联标签后的 /open item 应按新段首正常触发"
  );

  // 4) CamelHumps 词界匹配与组内得分优先级
  const openItem = { names: ["Open Item", "open-item", "open-item"], description: "Open selected item" };
  const openItemDetails = { names: ["Open Item Details", "open-item-details", "open-item-details"], description: "Inspect details" };
  const descOnly = { names: ["Foo Bar", "foo-bar", "foo-bar"], description: "Helper to open item quickly" };
  const createReadme = { names: ["Create Readme", "create-readme", "create-readme"], description: "Create a README.md file for the project" };
  const superpowersDebug = { names: ["Superpowers: Systematic Debugging", "superpowers:systematic-debugging"], description: "Systematic debugging workflow" };

  for (const q of ["open", "OPEN", "open ", "open item", "openItem", "openitem", "open-item", "open_item", "op it", "oi", "opit"]) {
    const s1 = rules.scoreSlashCandidate(q, openItem);
    const s2 = rules.scoreSlashCandidate(q, openItemDetails);
    assert.ok(s1 > 0, `Open Item 必须匹配查询 ${JSON.stringify(q)}`);
    assert.ok(s1 > s2, `Open Item 应优先于 Open Item Details（query=${q}, s1=${s1}, s2=${s2}）`);
  }
  assert.ok(
    rules.scoreSlashCandidate("open item", openItemDetails) > rules.scoreSlashCandidate("open item", descOnly),
    "名称命中得分必须高于仅描述连续子串命中"
  );
  assert.ok(rules.scoreSlashCandidate("open item", descOnly) > 0, "描述连续子串兜底仍可命中");
  assert.equal(rules.scoreSlashCandidate("openItem", descOnly), 0, "描述不做去空格跨词模糊匹配");
  assert.equal(rules.scoreSlashCandidate("open item 无关参数", openItem), 0, "带无关参数时不误匹配名称");
  for (const q of ["create readme", "createReadme", "createreadme", "cr", "cr re", "README"]) {
    assert.ok(rules.scoreSlashCandidate(q, createReadme) > 0, `Create Readme 应命中 ${JSON.stringify(q)}`);
  }
  assert.ok(rules.scoreSlashCandidate("superpowers debug", superpowersDebug) > 0, "跨冒号命名空间多词前缀匹配");
  assert.ok(rules.scoreSlashCandidate("ssd", superpowersDebug) > 0, "三词首字母缩写匹配");
});


test("UI-006: Slash 抑制状态（Esc 退格恢复与 Claude/Antigravity 插入防复弹）及菜单排序", async () => {
  const rules = await import(new URL("../../assets/harness/features/composer/composer-rules.js", import.meta.url));
  const promptOf = (value, cursor = value.length) => ({ value, selectionStart: cursor, selectionEnd: cursor });

  // 1) Esc 抑制：同起点追加保持收起，退格删短或离开起点自动恢复
  const esc = { reason: "escaped", start: 0, queryRaw: "open", scope: "s1" };
  let r = rules.evaluateSlashSuppression(esc, rules.readSlashQuery(promptOf("/open ")), { promptText: "/open ", scope: "s1" });
  assert.equal(r.blocked, true, "Esc 后继续输入空格应保持抑制");
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("/open item")), { promptText: "/open item", scope: "s1" });
  assert.equal(r.blocked, true, "Esc 后继续追加单词应保持抑制");
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("/ope")), { promptText: "/ope", scope: "s1" });
  assert.equal(r.blocked, false, "退格将查询删短时应自动解除 Esc 抑制");
  assert.equal(r.nextSuppressed, null);

  // 2) Claude / Antigravity committed 抑制：原位插入 `/open-item ` 后防止 selectionchange 和参数输入复弹
  const committed = { reason: "committed", start: 0, prefix: "/open-item ", scope: "s1" };
  r = rules.evaluateSlashSuppression(committed, rules.readSlashQuery(promptOf("/open-item ")), { promptText: "/open-item ", scope: "s1" });
  assert.equal(r.blocked, true, "刚插入 `/open-item ` 触发 selectionchange 不得复弹");
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("/open-item 123")), { promptText: "/open-item 123", scope: "s1" });
  assert.equal(r.blocked, true, "在已插入命令后继续输入参数不得复弹");
  // 先输入含 `/` 参数（query=null）再退回 `/open-item ` 依然不复弹
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("/open-item src/a.js")), { promptText: "/open-item src/a.js", scope: "s1" });
  assert.ok(r.nextSuppressed, "含 `/` 参数期间应保留已提交命令抑制");
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("/open-item ")), { promptText: "/open-item ", scope: "s1" });
  assert.equal(r.blocked, true, "删回 `/open-item ` 依然不复弹");
  // 在后方另起新的 `/` 正常触发
  const secondSlash = rules.readSlashQuery(promptOf("/open-item 123 /create"));
  r = rules.evaluateSlashSuppression(r.nextSuppressed, secondSlash, { promptText: "/open-item 123 /create", scope: "s1" });
  assert.equal(r.blocked, false, "同一输入后续新起的 `/` 不受前一条已提交命令抑制");
  // 退格破坏 `/open-item ` 前缀后解除抑制
  r = rules.evaluateSlashSuppression(committed, rules.readSlashQuery(promptOf("/open-item")), { promptText: "/open-item", scope: "s1" });
  assert.equal(r.blocked, false, "删掉命令尾空格修改命令本身后自动恢复联想");
  assert.equal(r.nextSuppressed, null);
  // 切换会话 scope 自动失效
  r = rules.evaluateSlashSuppression(committed, rules.readSlashQuery(promptOf("/open-item ")), { promptText: "/open-item ", scope: "s2" });
  assert.equal(r.blocked, false, "切换会话/草稿时自动清理抑制状态");

  // 3) 端到端整合菜单采集与排序（使用真实 readSlashQuery + skillVisibleName + 真实控制器抑制逻辑）
  const h = await createClaudeSlashMenuHarness(), c = h.context;
  c.skillScope = c.activeSkillCatalogContext().scope;
  c.skillChoices = [
    { ...h.skill("alpha-helper"), description: "Shortcut to open item view" },
    { ...h.skill("open-item-details"), description: "Inspect item details" },
    { ...h.skill("open-item"), description: "Open target item" },
    { ...h.skill("create-readme"), description: "Create a README.md file for the project" }
  ];
  for (const input of ["/open item", "/openItem", "/openitem", "/op it", "/oi"]) {
    h.prompt.value = input; h.prompt.selectionStart = h.prompt.selectionEnd = input.length;
    const names = Array.from(c.slashMenuEntries(), entry => entry.skill?.name).filter(Boolean);
    assert.equal(names[0], "open-item", `输入 ${input} 时 Open Item 必须排首位，实际为 ${JSON.stringify(names)}`);
    assert.equal(names[1], "open-item-details", `输入 ${input} 时 Open Item Details 应排第二，实际为 ${JSON.stringify(names)}`);
  }
  // 提示词优化命令也支持多词空格与连写搜索
  for (const input of ["/prompt optimize", "/promptOptimize", "/promptoptimize"]) {
    h.prompt.value = input; h.prompt.selectionStart = h.prompt.selectionEnd = input.length;
    assert.deepEqual(Array.from(c.slashMenuEntries(), entry => entry.type), ["promptOptimize"], `内置命令应命中 ${input}`);
  }
});


test("UI-006 审查修复回归：NBSP/越界光标/DP最优性与性能/词界/抑制状态机与控制器全链路", async () => {
  const rules = await import(new URL("../../assets/harness/features/composer/composer-rules.js", import.meta.url));
  const promptOf = (value, cursor = value.length) => ({ value, selectionStart: cursor, selectionEnd: cursor });

  // 1) NBSP (\u00A0) 等长归一化 + cursor 越界 clamp + `+` 字符支持 + 超长前缀窗口 O(1)
  assert.deepEqual(
    rules.readSlashQuery(promptOf("/open\u00A0item")),
    { query: "open item", raw: "open item", hasTrailingSpace: false, start: 0, end: 10 },
    "contenteditable NBSP 空格必须与普通空格等价解析"
  );
  assert.deepEqual(
    rules.readSlashQuery(promptOf("/open\u00A0")),
    { query: "open", raw: "open ", hasTrailingSpace: true, start: 0, end: 6 },
    "尾部 NBSP 必须识别为 hasTrailingSpace"
  );
  assert.deepEqual(
    rules.readSlashQuery(promptOf("/c++")),
    { query: "c++", raw: "c++", hasTrailingSpace: false, start: 0, end: 4 },
    "`+` 与 SLASH_SEPARATOR_RE 对齐，可作为合法查询字符"
  );
  assert.deepEqual(
    rules.readSlashQuery({ value: "/open-item ", selectionStart: 12, selectionEnd: 12 }),
    { query: "open-item", raw: "open-item ", hasTrailingSpace: true, start: 0, end: 11 },
    "cursor 超出 value.length 时必须 clamp 到 value.length，避免 start 错位为 1 击穿抑制"
  );
  const longLead = `${"x".repeat(5000)} /open item`;
  assert.deepEqual(
    rules.readSlashQuery(promptOf(longLead)),
    { query: "open item", raw: "open item", hasTrailingSpace: false, start: 5001, end: 5011 },
    "超长正文尾部 O(1) 扫描窗口仍精确命中"
  );
  assert.equal(rules.readSlashQuery(promptOf(`${"x".repeat(5000)} /${"a".repeat(81)}`)), null, "超长正文尾部超过 80 字符的查询必须返回 null");

  // 2) DP 最优性与时间复杂度（scoreOrderedTokenPrefixMatch & scoreAcronymTokenMatch）
  assert.equal(
    rules.scoreSlashField("a-bx-x-b-c", "a b c"),
    31790,
    "有序多词前缀 DP 必须选出全精确解 a,b,c 而非被错误剪枝截断为 a,bx,c"
  );
  const t0 = performance.now();
  const worstTarget = "x-a-".repeat(24) + "end";
  const worstQuery = "a-".repeat(12).slice(0, -1);
  assert.ok(rules.scoreSlashField(worstTarget, worstQuery) >= 2000, "最坏重复词用例必须命中且保底 >= 2000");
  assert.ok(performance.now() - t0 < 50, "有序多词前缀 DP 复杂度必须为 O(|Q|*|T|)，不得指数爆炸");

  assert.ok(
    rules.scoreSlashField("my-app-my-api", "ma") > 24000,
    "词首缩写 DP 必须将 firstIdx=0 奖励纳入转移比较，优先匹配首词对"
  );
  assert.ok(
    rules.scoreSlashField("open-item-xray-o-item-xray", "oix") > 24000,
    "词首缩写 DP 不得因后方单字精确匹配吞掉 3000+ 首词分"
  );

  // 3) 词中子串不遮蔽后方词首、字母数字/Unicode 词界、纯分隔符保护、多词前缀高于非首词紧凑子串、描述不抢排名
  assert.ok(
    rules.scoreSlashField("bitem-item", "item") > 35000,
    "词中子串 b[item] 不得遮蔽后方词首 [item]"
  );
  assert.ok(
    rules.scoreSlashField("copilot-open", "op") > 35000,
    "词中子串 c[op]ilot 不得遮蔽后方词首 [op]en"
  );
  assert.ok(rules.scoreSlashField("v2api", "v a") > 0 && rules.scoreSlashField("v2api", "va") > 0, "字母↔数字边界统一拆词");
  assert.ok(rules.scoreSlashField("HTTP2Server", "h2s") > 0, "连续大写+数字+驼峰支持缩写匹配");
  assert.ok(rules.scoreSlashField("gpt5codex", "gpt c") > 0, "数字后接小写字母支持多词匹配");
  assert.equal(rules.scoreSlashField("überTest", "b"), rules.scoreSlashField("uberTest", "b"), "非 ASCII 拉丁字母后不得误判为词首");
  assert.equal(rules.scoreSlashField("open-item", "-"), 0, "纯分隔符查询不得泛化命中中间连字符");
  assert.equal(rules.scoreSlashDescription("Create a README.md file.", "."), 0, "纯分隔符查询不得泛化命中描述句号");
  assert.ok(
    rules.scoreSlashField("open-item-view", "op it") > rules.scoreSlashField("foo-opit", "op it"),
    "首词起连续多词前缀必须优先于非首词紧凑子串"
  );
  const farGapTarget = `open-${"mid-".repeat(85)}item`;
  assert.ok(rules.scoreSlashField(farGapTarget, "open item") >= 2000, "超多跳词名称命中必须保底 >= 2000 严高于描述兜底");
  assert.ok(rules.scoreSlashField(farGapTarget, "oi") >= 2000, "超多跳词缩写命中必须保底 >= 2000 严高于描述兜底");

  // 4) evaluateSlashSuppression & recordSlashSuppression 复合抑制状态机边界
  let sup = rules.recordSlashSuppression(null, { reason: "committed", start: 0, prefix: "/open-item ", scope: "s1" });
  // 4a) 前文补字 / 定时发送插入前导空格 -> 自动重定位 start，继续抑制不复弹
  let r = rules.evaluateSlashSuppression(sup, rules.readSlashQuery(promptOf("请帮我 /open-item 123")), { promptText: "请帮我 /open-item 123", scope: "s1" });
  assert.equal(r.blocked, true, "前文补字后已提交命令自动重定位，续写参数不复弹");
  sup = r.nextSuppressed;
  r = rules.evaluateSlashSuppression(sup, rules.readSlashQuery(promptOf(" /open-item\u00A0123")), { promptText: " /open-item\u00A0123", scope: "s1" });
  assert.equal(r.blocked, true, "定时前导空格 + NBSP 仍保持已提交命令抑制");
  // 4b) 光标移入已提交命令名内部 -> 不阻塞，允许用户修改命令名恢复联想
  r = rules.evaluateSlashSuppression(sup, rules.readSlashQuery(promptOf(" /open-item 123", 7)), { promptText: " /open-item 123", scope: "s1" });
  assert.equal(r.blocked, false, "光标移入命令名内部（/open-|item ）必须解除阻塞允许重新联想");
  assert.ok(r.nextSuppressed, "光标移入内部但未破坏原文时保留 committed 记录");
  // 4c) 多条 committed 与 escaped 共存互不覆盖
  sup = rules.recordSlashSuppression(null, { reason: "committed", start: 0, prefix: "/open-item ", scope: "s1" });
  sup = rules.recordSlashSuppression(sup, { reason: "committed", start: 15, prefix: "/create-readme ", scope: "s1" });
  sup = rules.recordSlashSuppression(sup, { reason: "escaped", start: 34, queryRaw: "foo", scope: "s1" });
  const multiText = "/open-item 123 /create-readme 456 /foo";
  assert.equal(rules.evaluateSlashSuppression(sup, rules.readSlashQuery(promptOf(multiText, 14)), { promptText: multiText, scope: "s1" }).blocked, true, "第一条 committed 移回仍抑制");
  assert.equal(rules.evaluateSlashSuppression(sup, rules.readSlashQuery(promptOf(multiText, 33)), { promptText: multiText, scope: "s1" }).blocked, true, "第二条 committed 仍抑制");
  assert.equal(rules.evaluateSlashSuppression(sup, rules.readSlashQuery(promptOf(multiText, 38)), { promptText: multiText, scope: "s1" }).blocked, true, "后方 escaped 与前两条 committed 共存");
  // 4d) Esc 后 ArrowLeft 路过 `/ope|n` 不闪弹，输入 `,` / 双空格后退格仍抑制，真正删短原文才恢复
  const escOnly = { reason: "escaped", start: 0, queryRaw: "open", scope: "s1" };
  r = rules.evaluateSlashSuppression(escOnly, rules.readSlashQuery(promptOf("/open", 4)), { promptText: "/open", scope: "s1" });
  assert.equal(r.blocked, true, "Esc 后按 ArrowLeft 移到 /ope|n 但原文未删短时不得沿途闪弹");
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("/open,")), { promptText: "/open,", scope: "s1" });
  assert.ok(r.nextSuppressed, "Esc 后输入逗号导致 query=null 时原文仍在，须保留 Esc 抑制");
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("/open")), { promptText: "/open", scope: "s1" });
  assert.equal(r.blocked, true, "退格删掉逗号回到 /open 依然保持抑制");
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("/ope")), { promptText: "/ope", scope: "s1" });
  assert.equal(r.blocked, false, "真正把原文删短为 /ope 后解除抑制");
  assert.equal(r.nextSuppressed, null);

  // 5) ProseMirror 多段落文档下 docTokenPlacements / readPmSlashSnapshot（\uFFFC 投影）的坐标系对齐与末尾标签截断
  await withProseMirrorPrompt((pmPrompt, pmVendor) => {
    const multiDoc = pmPrompt.buildDocFromParts("a\nb\n/op", [{ name: "k1", path: "/skills/k1/SKILL.md", _offset: 6 }]);
    const placements = pmPrompt.docTokenPlacements(multiDoc);
    assert.equal(pmPrompt.docToPlainText(multiDoc), "a\nb\n/op");
    assert.equal(placements.length, 1);
    assert.equal(placements[0].offset, 6, "docTokenPlacements 必须计入多段落换行，与 docToPlainText 严格同坐标系");
    const multiState = pmVendor.EditorState.create({ doc: multiDoc, selection: pmVendor.TextSelection.atEnd(multiDoc) });
    const multiSnap = pmPrompt.readPmSlashSnapshot(multiState);
    assert.equal(multiSnap.minStart, 6, "readPmSlashSnapshot 应通过 \\uFFFC 投影精准截断在芯片之后(6)，防止跨芯片匹配 /o");
    const tailDoc = pmPrompt.buildDocFromParts("/old ", [{ name: "k1", path: "/skills/k1/SKILL.md", _offset: 5 }]);
    const tailState = pmVendor.EditorState.create({ doc: tailDoc, selection: pmVendor.TextSelection.atEnd(tailDoc) });
    const tailSnapshot = pmPrompt.readPmSlashSnapshot(tailState);
    assert.equal(tailSnapshot.minStart, 5, "文末内联标签仍须被 \\uFFFC 投影截断，不得跨芯片匹配前面的 /old");
  });

  // 6) 控制器级回归：IME 组合态、查询变更重置 skillIndex、Shift+Enter、Antigravity 原位插入防复弹、失焦刷新不误清、/fork 已统一移除
  const h = await createClaudeSlashMenuHarness(), c = h.context;
  c.skillScope = c.activeSkillCatalogContext().scope;
  c.skillChoices = [
    h.skill("alpha-helper"),
    h.skill("open-item-details"),
    h.skill("open-item"),
    h.skill("create-readme")
  ];
  h.prompt.value = "/"; h.prompt.selectionStart = h.prompt.selectionEnd = 1;
  c.updateSkillMenu();
  assert.equal(h.menu.hidden, false);
  // 下移高亮到第 3 项，再变更查询为 `/open item`，skillIndex 必须复位到 0（排首位的 Open Item）
  c.handleSlashKeydown({ key: "ArrowDown", preventDefault() {} });
  c.handleSlashKeydown({ key: "ArrowDown", preventDefault() {} });
  assert.equal(c.skillIndex, 2);
  h.prompt.value = "/open item"; h.prompt.selectionStart = h.prompt.selectionEnd = 10;
  c.updateSkillMenu();
  assert.equal(c.skillIndex, 0, "查询变更重排后必须重置 skillIndex 为 0，防止按 Enter 误选旧索引项");
  // Shift+Enter 不得被斜杠菜单拦截消费
  let shiftPrevented = false;
  assert.equal(c.handleSlashKeydown({ key: "Enter", shiftKey: true, preventDefault() { shiftPrevented = true; } }), false);
  assert.equal(shiftPrevented, false, "Shift+Enter 应留给编辑器换行");
  // Esc 抑制后失焦触发后台 onSkillsUpdated 不得清空 suppressedSlash
  c.recordEscapedSlash();
  c.closeSessionSkillMenu();
  assert.ok(c.getSuppressedSlash());
  c.document.activeElement = null;
  h.prompt.value = "/open item, extra"; h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  c.triggerSkillsUpdated();
  assert.ok(c.getSuppressedSlash(), "失焦状态下后台 onSkillsUpdated 不得调用抑制状态机误清 suppressedSlash");
  // IME 组合态不得触发菜单或清除抑制
  c.document.activeElement = h.prompt;
  h.prompt.editHistory = { composing: true, commit() {} };
  h.prompt.value = "/open you'hua"; h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  c.updateSkillMenu();
  assert.equal(h.menu.hidden, true, "IME 组合态期间菜单必须保持收起");
  assert.ok(c.getSuppressedSlash(), "IME 组合态临时拼音串不得破坏 Esc 抑制");
  h.prompt.editHistory = { composing: false, commit() {} };
  // Antigravity 原位插入 `/open-item ` 防复弹 + resetSlashSuppression 清理
  c.resetSlashSuppression();
  c.creationBackend = "antigravity";
  c.creationInstanceId = "antigravity:local";
  c.skillScope = c.activeSkillCatalogContext().scope;
  c.skillChoices = [{
    name: "open-item", command: "open-item", path: "antigravity-skill:open-item",
    backend: "antigravity", scope: "native", description: "Open item"
  }];
  h.prompt.value = "/open item"; h.prompt.selectionStart = h.prompt.selectionEnd = 10;
  c.updateSkillMenu();
  assert.equal(h.menu.hidden, false);
  c.handleSlashKeydown({ key: "Enter", preventDefault() {} });
  assert.equal(h.prompt.value, "/open-item ", "Antigravity 选中应原位插入 /open-item ");
  assert.equal(h.menu.hidden, true);
  c.updateSkillMenu();
  assert.equal(h.menu.hidden, true, "Antigravity 插入后 selectionchange / updateSkillMenu 不得复弹");
  // 输入区 `/fork` 已统一移除，即使会话开放回复分支能力也不再产出 fork 项
  c.resetSlashSuppression();
  c.creating = false; c.selectedId = "main"; c.threadForkAllowed = () => true; c.forkAvailable = () => true;
  h.prompt.value = "/fork"; h.prompt.selectionStart = h.prompt.selectionEnd = 5;
  const forkEntry = c.slashMenuEntries().find(item => item.type === "fork");
  assert.equal(forkEntry, undefined, "输入区斜杠菜单已统一移除 /fork，不得再生成 fork 项");
});


test("UI-006 二轮审查排漏回归：芯片后边界抑制、同名多命令保序配对、Esc 锚定防漂移、冷启动通知、符号字面收紧与 Unicode/迭代 DP", async () => {
  const rules = await import("../../assets/harness/features/composer/composer-rules.js");
  const promptOf = (value, cursor = value.length) => ({ value, selectionStart: cursor, selectionEnd: cursor });

  // P1-1: 非空白正文紧接内联标签后起 `/`（如 `请用[Skill]/open`）在 ProseMirror 快照和抑制状态机中识别为合法起界
  const chipSnap = await withProseMirrorPrompt((pmPrompt, pmVendor) => {
    const chipDoc = pmPrompt.buildDocFromParts("请用/open", [{ name: "k-chip", path: "/skills/k-chip/SKILL.md", _offset: 2 }]);
    const chipState = pmVendor.EditorState.create({ doc: chipDoc, selection: pmVendor.TextSelection.atEnd(chipDoc) });
    return pmPrompt.readPmSlashSnapshot(chipState);
  });
  assert.equal(chipSnap.value, "请用/open");
  assert.equal(chipSnap.minStart, 2);
  assert.equal(chipSnap.tokenOffsets?.has(2), true, "readPmSlashSnapshot 必须暴露内联标签偏移集合 tokenOffsets");
  let chipEsc = { reason: "escaped", start: 2, queryRaw: "open", tailLen: 0, scope: "s1" };
  let r = rules.evaluateSlashSuppression(
    chipEsc,
    rules.readSlashQuery(promptOf("请用/open item"), { minStart: 2 }),
    { promptText: "请用/open item", boundaryOffsets: chipSnap.tokenOffsets, scope: "s1" }
  );
  assert.equal(r.blocked, true, "非空白正文紧接芯片后起 /open 按 Esc 追加文本必须保持抑制");
  assert.ok(r.nextSuppressed, "芯片边界下的 Esc 抑制不得在追加字符时被错误清零");
  // 若在芯片后插入非空白 `x` 变为 `请用[Skill]x/open`，芯片仍在 offset 2，offset 3 不是合法斜杠边界
  r = rules.evaluateSlashSuppression(
    chipEsc,
    null,
    { promptText: "请用x/open", boundaryOffsets: chipSnap.tokenOffsets, scope: "s1" }
  );
  assert.equal(r.nextSuppressed, null, "芯片后插入非空白字符破坏原起界时必须解除旧 Esc 抑制");

  // P1-2: 多条相同 committed 命令在前文批量粘贴或删除时按 1-to-1 保序最小代价配对，绝不碰撞丢失
  let dupSup = rules.recordSlashSuppression(null, { reason: "committed", start: 0, prefix: "/open-item ", scope: "s1" });
  dupSup = rules.recordSlashSuppression(dupSup, { reason: "committed", start: 11, prefix: "/open-item ", scope: "s1" });
  const pastedText = "prefix1 /open-item /open-item "; // 位置从 [0, 11] 整体平移至 [8, 19]
  r = rules.evaluateSlashSuppression(dupSup, rules.readSlashQuery(promptOf(pastedText, 19)), { promptText: pastedText, scope: "s1" });
  assert.equal(r.blocked, true, "批量粘贴 8 字符后第一条同名命令仍须保持抑制");
  assert.deepEqual(r.nextSuppressed.committed.map(item => item.start), [8, 19], "两条同名命令必须精确 1-to-1 重定位为 [8, 19] 而非双双碰撞合并到 8");
  dupSup = r.nextSuppressed;
  r = rules.evaluateSlashSuppression(dupSup, rules.readSlashQuery(promptOf(pastedText, pastedText.length)), { promptText: pastedText, scope: "s1" });
  assert.equal(r.blocked, true, "批量粘贴后第二条同名命令同样必须保持抑制");
  // 再批量删除前文 8 字符回到 `/open-item /open-item `（位置 [0, 11]）
  const shrunkText = "/open-item /open-item ";
  r = rules.evaluateSlashSuppression(dupSup, rules.readSlashQuery(promptOf(shrunkText, shrunkText.length)), { promptText: shrunkText, scope: "s1" });
  assert.equal(r.blocked, true, "批量删除前文后第二条同名命令仍须保持抑制");
  assert.deepEqual(r.nextSuppressed.committed.map(item => item.start), [0, 11], "批量删除前文后两条同名命令必须精确还原为 [0, 11] 而非碰撞丢失");
  dupSup = r.nextSuppressed;
  assert.equal(
    rules.evaluateSlashSuppression(dupSup, rules.readSlashQuery(promptOf(shrunkText, 11)), { promptText: shrunkText, scope: "s1" }).blocked,
    true,
    "批量删除前文后第一条同名命令仍须保持抑制"
  );
  // 删除其中一条后，仅保留剩余一条
  r = rules.evaluateSlashSuppression(dupSup, rules.readSlashQuery(promptOf("/open-item ", 11)), { promptText: "/open-item ", scope: "s1" });
  assert.equal(r.nextSuppressed.committed.length, 1);
  assert.equal(r.nextSuppressed.committed[0].start, 0);

  // P1-3: Esc 抑制采用尾部锚定长度，杜绝 `/open /open` 退格漂移，同时支持空 `/` 前文插字重定位
  const dupEsc = { reason: "escaped", start: 0, queryRaw: "open", tailLen: 6, scope: "s1" }; // 原文 "/open /open"
  r = rules.evaluateSlashSuppression(dupEsc, rules.readSlashQuery(promptOf("/ope /open", 4)), { promptText: "/ope /open", scope: "s1" });
  assert.equal(r.blocked, false, "/open /open 退格第一条为 /ope 后必须解除第一条抑制");
  assert.equal(r.nextSuppressed, null, "第一条被删改后 Esc 抑制必须清空，绝不能漂移到第二条 /open");
  const emptySlashEsc = { reason: "escaped", start: 6, queryRaw: "", tailLen: 0, scope: "s1" }; // 原文 "hello /"
  r = rules.evaluateSlashSuppression(emptySlashEsc, rules.readSlashQuery(promptOf("hello! /")), { promptText: "hello! /", scope: "s1" });
  assert.equal(r.blocked, true, "空 `/` 在前文插字变成 `hello! /` 后应按 tailLen 重定位保持抑制");
  assert.equal(r.nextSuppressed.start, 7);
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("hello! /open")), { promptText: "hello! /open", scope: "s1" });
  assert.equal(r.blocked, true, "空 `/` 重定位后继续追加字母仍保持抑制");
  // 先追加后缀更新 tailLen，再在前文插字仍精确重定位
  let appendEsc = { reason: "escaped", start: 0, queryRaw: "open", tailLen: 0, scope: "s1" };
  r = rules.evaluateSlashSuppression(appendEsc, rules.readSlashQuery(promptOf("/open item")), { promptText: "/open item", scope: "s1" });
  assert.equal(r.blocked, true);
  assert.equal(r.nextSuppressed.tailLen, 5, "同起点追加输入必须刷新 tailLen");
  r = rules.evaluateSlashSuppression(r.nextSuppressed, rules.readSlashQuery(promptOf("hi /open item")), { promptText: "hi /open item", scope: "s1" });
  assert.equal(r.blocked, true, "刷新 tailLen 后再在前文插字仍精确保持 Esc 抑制");
  assert.equal(r.nextSuppressed.start, 3);

  // P1-4: loadSkillChoices 冷启动命中新鲜缓存后必须广播 notifyAllPanesSkillsUpdated(scope)
  const notifiedScopes = [];
  await withHarnessMocks({
    "core/actions.js": { loadModels: async () => {}, scheduleMessages() {}, updateComposer() {} },
    "core/pane-registry.js": {
      getConversationPanesForThread: () => [],
      getMainPaneComposer: () => null,
      notifyAllPanesSkillsUpdated: scope => notifiedScopes.push(scope),
      notifySidePanesSkillsUpdated: scope => notifiedScopes.push(`side:${scope}`),
      readMainSessionState: () => ({ selectionVersion: 1, creating: false, selectedId: "t1", thread: { id: "t1" } }),
    },
    "core/state.js": { getConnected: () => true, getPageLeaving: () => false, session: { id: "s1", device: { id: "owner-1" } }, getSidebar: () => null },
    "core/stores.js": {
      readCache: {
        get: async (_owner, kind, key) => {
          if (kind !== "skills") return null;
          if (key === "global") return { data: [], loadedAt: Date.now(), epoch: "e1", invalidated: false };
          return { data: [{ name: "open-item", path: "/s/open-item" }], globalPaths: [], loadedAt: Date.now(), epoch: "e1" };
        },
      },
    },
    "core/util.js": { randomId: () => "skill-rnd-1" },
    "features/api.js": { api: async () => { throw new Error("新鲜缓存命中时不应发远端 api 请求"); }, promoteReadPriority() {} },
    "features/composer/model-catalog.js": { modelContextKey: () => "" },
    "features/composer/options-state.js": {
      modelDefaults: null,
      modelsLoadedAt: 0,
      modelsNeedsRevalidate: false,
      modelsPromise: null,
      modelsRetryAt: 0,
      modelsScope: "codex",
      setModelDefaults() {},
    },
    "features/composer/skill-context.js": {
      isSkillTargetWritable: () => true,
      resolveSkillTargetContext: () => ({ scope: "thread:t1", payload: { threadId: "t1", backend: "codex" } }),
    },
    "features/session/capabilities.js": {
      backendConnected: () => true,
      isAntigravity: () => false,
      isClaude: () => false,
      privateInputScope: () => "owner-1",
      syncAntigravityForkCapability() {},
      syncAntigravityGoalCapability() {},
      syncAntigravitySideCapability() {},
      threadReadOnly: () => false,
    },
    "features/session/instances.js": {
      activeInstanceId: () => "",
      sessionInstanceEnabled: () => true,
    },
    "features/session/thread-cache.js": {
      cacheDisplayData() {},
      optionalCachedRead: promise => promise,
      readScope: "owner-1",
    },
    "ui/dom.js": { $: () => null, element: () => ({}), button: () => ({}) },
    "ui/icons.js": {
      icon: () => ({}),
      promptOptimizationIcon: () => ({}),
      productLogo: () => ({}),
      productLogoSrc: () => "",
      syncProductLogos() {},
      syncSessionActiveAnimations() {},
      installSessionActiveAnimationSync() {},
    },
  }, async loader => {
    const skillCatalogMod = await loader.importModule("features/composer/skill-catalog.js");
    const skillsMod = await loader.importModule("features/composer/skills.js");
    skillCatalogMod.setGlobalSkillEpoch("e1");
    skillCatalogMod.setGlobalSkillsLoadedAt(Date.now());
    await skillsMod.loadSkillChoices("thread:t1", { threadId: "t1", backend: "codex" });
    skillCatalogMod.stopCatalogRefresh();
  }, { globals: { document: { hidden: false }, navigator: { onLine: true } } });
  assert.deepEqual(notifiedScopes, ["thread:t1"], "loadSkillChoices 命中新鲜缓存后必须通知所有已挂载面板刷新斜杠菜单");

  // P1-5: 前导符号、连续多符号或尾部 `+` 仅走字面匹配，杜绝退化为单字母误命中
  assert.equal(rules.scoreSlashField("create-readme", "c++"), 0, "/c++ 不得退化为 /c 误命中 create-readme");
  assert.equal(rules.scoreSlashField("create-readme", "c+"), 0, "/c+ 不得退化为 /c 误命中 create-readme");
  assert.equal(rules.scoreSlashField("open-item", "-o"), 0, "/-o 不得退化为 /o 误命中 open-item");
  assert.equal(rules.scoreSlashField("open-item", "+open"), 0, "/+open 不得退化为 /open 误命中 open-item");
  assert.equal(rules.scoreSlashField("open-item", "o---"), 0, "/o--- 不得退化为 /o 误命中 open-item");
  assert.equal(rules.scoreSlashField("open-item", "open..."), 0, "/open... 不得退化为 /open 误命中 open-item");
  assert.equal(rules.scoreSlashField("environment", ".env"), 0, "/.env 不得退化为 /env 误命中 environment");
  assert.ok(rules.scoreSlashField("c++-guide", "c++") >= 44000, "/c++ 必须精确前缀命中 c++-guide");
  assert.ok(rules.scoreSlashField("learn-c++", "c++") >= 30000, "/c++ 必须命中词首 learn-c++");
  assert.ok(rules.scoreSlashField(".env-helper", ".env") >= 44000, "/.env 必须精确前缀命中 .env-helper");
  assert.ok(rules.scoreSlashField("open-item", "open-") >= 42000, "输入中途的单个尾连字符 /open- 仍须匹配 open-item");

  // P2-2: Unicode NFD 规范化、土耳其 İ 小写长度漂移防护、超长词列迭代 DP 防栈溢出
  assert.deepEqual(rules.tokenizeSlashText("cafe\u0301Test"), ["café", "test"], "NFD 组合音标规范化后须保持在所属词内并正确按驼峰分词");
  assert.ok(rules.scoreSlashField("cafe\u0301-helper", "café") >= 44000, "NFD 目标名与 NFC 查询须等价前缀命中");
  assert.ok(rules.scoreSlashField("İfoo-bar", "bar") > 35000, "toLowerCase() 引起长度变化时不得错位丢失后方词首分");
  const hugeTarget = `${"a-".repeat(2000)}z`;
  const hugeT0 = performance.now();
  assert.ok(rules.scoreSlashField(hugeTarget, "a a") >= 2000, "2000 词目标运行迭代多词 DP 不得栈溢出");
  assert.ok(rules.scoreSlashField(hugeTarget, "aa") >= 2000, "2000 词目标运行迭代缩写 DP 不得栈溢出");
  assert.ok(performance.now() - hugeT0 < 100, "2000 词目标迭代 DP 必须快速完成");

  // P2-4: 同一编辑器两处相同 `/open` 间跳转必须重置 skillIndex；验证优化写回/恢复重置 Slash 抑制、跨 realm Set 兼容与异步目录失败防串态
  const h = await createClaudeSlashMenuHarness(), c = h.context;
  c.skillScope = c.activeSkillCatalogContext().scope;
  c.skillChoices = [h.skill("open-alpha"), h.skill("open-beta"), h.skill("open-gamma")];
  h.prompt.value = "/open /open";
  h.prompt.selectionStart = h.prompt.selectionEnd = 5;
  c.updateSkillMenu();
  c.handleSlashKeydown({ key: "ArrowDown", preventDefault() {} });
  assert.equal(c.skillIndex, 1);
  h.prompt.selectionStart = h.prompt.selectionEnd = 11;
  c.updateSkillMenu();
  assert.equal(c.skillIndex, 0, "光标跳转到正文中另一处相同 /open 起点时必须重置高亮索引为 0");

  // 1) 真实执行 session-send-controller.js：提示词优化应用结果与恢复原文均须经 writeOptimizationContent 写回各宿主并触发 onInputReset()
  let inputResetCalls = 0;
  let hostWriteCalls = [];
  const optPrompt = { value: "原提示词 /open", disabled: false, closest: () => null };
  const optBtn = {
    hidden: false,
    disabled: false,
    dataset: {},
    title: "",
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, v); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
  };
  await withHarnessMocks({
    "ui/notice.js": { notice() {}, syncNoticeOwner() {} },
    "features/api.js": {
      api: async (url, payload) => {
        if (url === "/api/action/optimizePrompt") {
          return { state: "completed", result: { state: "completed", text: `优化后：${payload.input}`, totalTokens: 12 } };
        }
        return { ok: true };
      },
      operationErrorState: () => null,
      receiptResultState: () => null,
      promoteReadPriority() {},
      readTurnIndex: async () => ({}),
      readTurnsAround: async () => ({}),
      hydrateToolOutput: async () => ({}),
    },
    "features/composer/prompt-editor.js": {
      composerPrompt: () => optPrompt,
      focusPromptEditor() { return true; },
      focusPromptEnd() {},
      requestPromptEndFocus() {},
      skillToken: s => s?.name || "",
      promptTokenPlacements: () => [],
      promptSkillPlacements: () => [],
      promptFileMentionPlacements: () => [],
      promptSlashSegmentStart: () => 0,
      ensureScheduledPromptSpacing() {},
      replacePromptRange() {},
      invalidateEditorHeightCache() {},
      resizeComposerInput() {},
      serializePromptSelectionForClipboard: () => "",
      blurPromptForApproval() {},
      syncPromptTrailingBreak() {},
      promptBoundaryOffset: () => 0,
      resolvePromptSelectionRange: () => null,
      promptTokensBeforeBoundary: () => new Set(),
      forgetPromptCanonicalText() {},
      restorePromptCanonicalContent() {},
      promptPlainText: node => String(node?.value ?? ""),
      promptSelection: () => ({ start: 0, end: 0 }),
      resizeEditorInput() {},
      sameSkills: (a, b) => JSON.stringify(a) === JSON.stringify(b),
      setPromptSelection() {},
      syncSelectedSkillsFromPrompt() {},
      writePromptContent(node, text) {
        hostWriteCalls.push(text);
        node.value = text;
      },
      skillIdentity: s => `${s.name}\0${s.path}`,
      skillNodeKey: s => `${s.name}\0${s.path}`,
      skillVisibleName: s => s?.name || "",
      effortLabels: {},
      clampInlinePos: (_d, p) => p,
      createFileMentionChipElement: () => ({}),
      createInlineQuoteChipElement: () => ({}),
      createSkillChipElement: () => ({}),
      destroyProseMirrorPrompt() {},
      getPromptPmView: () => null,
      insertPmFileMentionAtCaret: () => null,
      insertPmFileMentionAtRange: () => null,
      insertPmGoalAtSlash: () => false,
      insertPmInlineQuoteAtCaret: () => null,
      insertPmInlineQuoteAtRange: () => null,
      insertPmSkillAtSlash: () => null,
      mountProseMirrorPrompt: () => null,
      pastePmCodexSkills: () => false,
      pastePmInlineMentions: () => false,
      pmFileMentionNodeKey: f => String(f?.path || ""),
      pmInlineQuoteNodeKey: q => String(q?.id || ""),
      removePmInlineQuoteById: () => false,
      resolvePmDocRange: () => null,
      syncPmSkillMentions() {},
      promptDomText: node => String(node?.value ?? ""),
      promptHasContent: node => Boolean(node?.value),
      promptSlashSnapshot: () => null,
      serializeComposerPromptParts: (text, skills = [], goalMode = null, scheduledAt = null, fileMentions = [], inlineQuotes = []) => ({
        text: String(text || ""), skills, goalMode, scheduledAt, fileMentions, inlineQuotes,
      }),
      syncRequestedPromptEndFocus() {},
      syncPromptEmptyClasses() {},
    },
  }, async loader => {
    const coreActionsMod = await loader.importModule("core/actions.js");
    coreActionsMod.registerActions(Object.fromEntries(coreActionsMod.ACTION_NAMES.map(name => [name, async () => {}])));
    const coreStateMod = await loader.importModule("core/state.js");
    coreStateMod.setConnected(true);
    coreStateMod.setSession({
      transport: "desktop",
      readOnly: false,
      device: { id: "dev-opt", createdAtMs: 1 },
      capabilities: { promptOptimization: true, promptOptimizationSettings: true },
    });
    const sendMod = await loader.importModule("features/composer/session-send-controller.js");
    const optState = {
      selectedSkills: [],
      selectedFileMentions: [],
      selectedInlineQuotes: [],
      selectedGoal: null,
      selectedScheduledAt: null,
      sending: false,
      stopping: false,
      compactingSubmit: false,
    };
    const ctrl = sendMod.createSessionSendController({
      pane: { id: "main", primaryMain: true, visible: true, state: { turns: new Map() }, capabilities: { allowCreating: false } },
      getThreadId: () => "t-opt",
      isCreating: () => false,
      getOwnerScope: () => "dev-opt",
      getDraftKey: () => "t-opt",
      dom: { prompt: optPrompt, optimizeBtn: optBtn, fastBtn: {}, ownershipRetryBtn: {}, ownershipReleaseBtn: {}, permissionsBtn: {}, projectSelect: null },
      state: optState,
      attachments: { list: () => [], snapshot: () => [], clear() {}, set() {} },
      isDisposed: () => false,
      isScopeValid: () => true,
      isReadOnly: () => false,
      activeThread: () => ({ id: "t-opt", backend: "codex" }),
      activePaneBackend: () => "codex",
      activePaneInstanceId: () => "codex:local",
      effectiveModelId: () => "gpt-5",
      effectiveEffort: () => "medium",
      canTakeFocus: () => true,
      updateComposer() {},
      renderPendingArea() {},
      loadScheduledMessages: async () => {},
      onInputReset: () => { inputResetCalls += 1; },
    });
    await ctrl.activateOptimization();
    assert.equal(optPrompt.value, "优化后：原提示词 /open", "提示词优化结果应写回输入区");
    assert.equal(inputResetCalls, 1, "提示词优化写入新文本时必须调用 onInputReset() 重置 Slash 抑制");
    await ctrl.activateOptimization();
    assert.equal(optPrompt.value, "原提示词 /open", "再次点击优化按钮应恢复原提示词");
    assert.equal(inputResetCalls, 2, "提示词优化恢复原文时必须调用 onInputReset() 重置 Slash 抑制");
    assert.deepEqual(hostWriteCalls, ["优化后：原提示词 /open", "原提示词 /open"]);
    ctrl.dispose();
  }, {
    globals: {
      document: {
        hidden: false,
        activeElement: null,
        documentElement: { style: {} },
        createElement: () => ({ style: {} }),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
      },
      window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
      matchMedia: () => ({ matches: false }),
      localStorage: createMemoryStorage(),
      navigator: { onLine: true, userAgent: "" },
    },
  });

  // 2) 真实执行 prosemirror-prompt.js：plainOffsetToPmPos 对 afterTokens 使用 duck-typing (.has)，兼容跨 realm 伪 Set
  await withHarnessMocks({}, async loader => {
    const pmMod = await loader.importModule("features/composer/prosemirror-prompt.js");
    const skill = { name: "demo", path: "C:/skills/demo/SKILL.md" };
    const doc = pmMod.buildDocFromParts("hello", [skill], null, null, [], []);
    const key = pmMod.pmSkillNodeKey(skill);
    const crossRealmHas = { has: k => k === key };
    const crossRealmEmpty = { has: () => false };
    assert.equal(crossRealmHas instanceof Set, false);
    const posAfter = pmMod.plainOffsetToPmPos(doc, 0, crossRealmHas);
    const posBefore = pmMod.plainOffsetToPmPos(doc, 0, crossRealmEmpty);
    assert.equal(posAfter, posBefore + 1, "非 instanceof Set 的跨 realm Set-like 对象应正确控制落位在原子节点之后");
  }, {
    globals: {
      document: { documentElement: { style: {} }, createElement: () => ({ style: {} }), querySelector: () => null, querySelectorAll: () => [] },
    },
  });

  // 3) 真实执行 session-menu-controller.js：异步目录加载失败回调须校验 owner、bindingEpoch 与最新 skillCatalogUsable
  const menuText = node => {
    let out = node?.textContent || "";
    for (const ch of node?.children || []) out += menuText(ch);
    return out;
  };
  for (const scenario of ["valid", "ownerChanged", "epochChanged", "becameUsable"]) {
    let rejectLoad = null;
    const mh = await createClaudeSlashMenuHarness({
      loadSkillChoices: () => new Promise((_, rej) => { rejectLoad = rej; }),
    });
    const scope = mh.context.activeSkillCatalogContext().scope;
    mh.skillCatalogMod.skillCatalogs.delete(scope);
    mh.prompt.value = "/open";
    mh.prompt.selectionStart = mh.prompt.selectionEnd = 5;
    mh.context.updateSkillMenu();
    assert.ok(rejectLoad, `${scenario}: 目录未就绪时应发起异步加载`);
    if (scenario === "ownerChanged") {
      mh.coreStateMod.setSession({ device: { id: "device-other" }, capabilities: { claudeSessions: true, projectlessCreation: true } });
    } else if (scenario === "epochChanged") {
      mh.pane.bindingEpoch += 1;
    } else if (scenario === "becameUsable") {
      mh.skillCatalogMod.skillCatalogs.set(scope, { data: [mh.skill("open-ready")], loadedAt: Date.now(), epoch: "epoch", stale: false });
    }
    rejectLoad(new Error("目录接口超时"));
    await Promise.resolve();
    await Promise.resolve();
    const rendered = menuText(mh.menu);
    if (scenario === "valid") {
      assert.match(rendered, /目录接口超时/, "同 owner/同 epoch 且仍不可用时应渲染加载失败文案");
    } else {
      assert.doesNotMatch(rendered, /目录接口超时/, `${scenario} 场景下过期异步失败回调不得覆盖菜单`);
    }
  }
});

test("Antigravity 首次 CLI 引导失败提示：桌面端提供一键打开终端与备选复制，远程端屏蔽终端按钮并展示命令块与复制", async () => {
  const id = "antigravity-9916ee52-53fc-4d77-b009-2cc9dc198ef4";
  const onboardingCmd = "wsl.exe -d wsl-elves-us -u elves-test --cd ~ --exec /bin/bash -lc /home/elves-test/.local/bin/agy";
  const makeTurns = () => [
    {
      id: "agy-t1",
      status: "completed",
      items: [
        {
          id: "agy-u1",
          type: "userMessage",
          content: [{ type: "text", text: "旧问题" }],
          messageMetadata: { turnId: "agy-t1", messageId: "agy-u1", editable: true },
        },
        { id: "agy-a1", type: "agentMessage", status: "completed", text: "旧回复" },
      ],
    },
  ];

  // 1) Windows 本机桌面端：覆盖直接 HTTP 409 notSubmitted 路径、无冗余失败恢复横幅、在途发送禁用、剪贴板失败展开命令、状态并存、断线回执恢复与重试清理
  const launchCalls = [];
  let failLaunch = false;
  let resolveSlowLaunch = null;
  let editMode = "http409";
  const desktop = await createEditHandoffHarness({
    threadId: id,
    backend: "antigravity",
    turns: makeTurns(),
    capabilities: { messageEdit: true, messageEditHistory: false, messageEditRevertsFiles: true, messageEditModelSettings: true },
    sessionConfig: {
      transport: "desktop",
      device: { id: "dev-desktop", createdAtMs: 1 },
      capabilities: {
        queueSendRecovery: true,
        messageEditModelSettings: true,
        workspaceOpenIn: true,
        agyOnboardingTerminal: true,
      },
    },
    apiHandler: async (path, payload) => {
      if (path === "/api/action/editMessage") {
        if (editMode === "http409") {
          throw Object.assign(new Error("当前 Antigravity 实例（WSL wsl-elves-us）尚未完成首次 CLI 引导，无法执行编辑。"), {
            code: 409,
            notSubmitted: true,
            errorCode: "agyOnboardingRequired",
            onboardingCommand: onboardingCmd,
            instanceLabel: "WSL wsl-elves-us",
          });
        }
        if (editMode === "receiptFailed") {
          return {
            state: "failed",
            result: {
              ok: false,
              code: 409,
              notSent: true,
              errorCode: "agyOnboardingRequired",
              onboardingCommand: onboardingCmd,
              instanceLabel: "WSL wsl-elves-us",
              message: "当前 Antigravity 实例（WSL wsl-elves-us）尚未完成首次 CLI 引导，无法执行编辑。",
            },
          };
        }
        return {
          state: "completed",
          result: { ok: true, edited: true, threadId: id, turnId: "agy-t1-v2", messageId: "agy-u1-v2", clientUserMessageId: payload.clientUserMessageId },
        };
      }
      if (path.startsWith("/api/receipts/")) {
        return {
          requestId: path.slice("/api/receipts/".length),
          state: "failed",
          result: {
            ok: false,
            code: 409,
            notSent: true,
            errorCode: "agyOnboardingRequired",
            onboardingCommand: onboardingCmd,
            instanceLabel: "WSL wsl-elves-us",
            message: "异步回执确认未完成首次引导",
          },
        };
      }
      if (path === "/api/workspace/open-agy-onboarding") {
        launchCalls.push(payload);
        if (resolveSlowLaunch === "wait") {
          return await new Promise(resolve => { resolveSlowLaunch = resolve; });
        }
        if (failLaunch) throw new Error("无法启动可见终端");
        return { ok: true, launched: true, foreground: true, message: "已在终端启动 Antigravity CLI（WSL wsl-elves-us）" };
      }
      return { ok: true };
    },
  });
  desktop.context.beginMessageEdit(id, desktop.context.turns.get("agy-t1").items[0]);
  const desktopForm = desktop.context.messageEditor();
  assert.equal(desktopForm.children.length, 2, "未发生引导错误时保持原有 [input, actions] DOM 结构");
  desktop.getEditing().text = "修改后的问题";
  await desktop.context.submitMessageEdit();
  const edit = desktop.getEditing();
  assert.ok(edit && edit.onboarding, "收到直接 HTTP 409 agyOnboardingRequired 后须保持行内编辑态并进入引导提示态");
  assert.equal(desktop.recoveredInputs.length, 0, "保留行内引导态时不得写入冗余失败恢复记录");
  assert.equal(edit.onboardingBox.parentNode, desktopForm, "引导提示区须独立挂载在编辑器内而不挤压底部按钮行");
  assert.equal(edit.status.hidden, true, "正常引导态下底部状态文本为空隐藏");
  assert.equal(edit.hint.hidden, true, "引导提示区可见时文件回退提示须让位隐藏");
  assert.equal(edit.onboardingOpenBtn.hidden, false, "桌面端须展示打开终端完成引导按钮");
  assert.equal(edit.onboardingCopyBtn.hidden, false, "桌面端须提供备选复制命令按钮");
  assert.equal(edit.onboardingCopyBtn.classList.contains("ui-button--text"), true, "桌面端备选复制按钮须切为 text 样式");
  assert.equal(edit.onboardingCmd.hidden, true, "桌面端正常态默认隐藏冗长命令块");

  // 桌面端剪贴板写入失败时自动展开命令块，供用户手动选字复制
  desktop.setCopySucceeds(false);
  await edit.onboardingCopyBtn.onclick();
  assert.equal(edit.onboardingCmd.hidden, false, "剪贴板写入失败时桌面端须自动展开命令块");
  assert.equal(edit.onboardingCmd.textContent, onboardingCmd);
  desktop.setCopySucceeds(true);
  edit.onboarding.revealCommand = false;
  desktop.context.updateMessageEditor();
  assert.equal(edit.onboardingCmd.hidden, true);

  // 引导区可见时叠加断线/不可用态，底部状态文本仍须正常展示且 aria-describedby 并联两个可见节点
  desktop.context.connected = false;
  desktop.context.updateMessageEditor();
  assert.equal(edit.status.hidden, false, "引导区可见时断线等不可用原因不得被静默吞掉");
  assert.match(edit.status.textContent, /会话状态已变化/);
  assert.ok(edit.input.attrs["aria-describedby"].includes(edit.onboardingBox.id));
  assert.ok(edit.input.attrs["aria-describedby"].includes(edit.status.id));
  desktop.context.connected = true;
  desktop.context.updateMessageEditor();

  // 打开终端请求在途期间必须禁用行内发送按钮并阻止并发提交
  resolveSlowLaunch = "wait";
  edit.onboardingOpenBtn.onclick();
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  assert.equal(edit.onboarding.launching, true);
  assert.equal(edit.send.disabled, true, "打开终端请求在途期间必须禁用行内发送按钮");
  resolveSlowLaunch({ ok: true, launched: true, foreground: true, message: "已在终端启动 Antigravity CLI（WSL wsl-elves-us）" });
  resolveSlowLaunch = null;
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.deepEqual(structuredClone(launchCalls), [{ threadId: id }], "点击打开终端按钮须仅传 threadId 调用 /api/workspace/open-agy-onboarding");
  assert.match(edit.onboardingText.textContent, /已在终端启动 Antigravity CLI/, "启动成功后须更新引导提示文案");
  assert.equal(edit.send.disabled, false, "终端启动请求完成后恢复发送按钮可用");

  // 打开终端失败时自动展开命令块兜底
  failLaunch = true;
  edit.onboardingOpenBtn.onclick();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.equal(edit.onboardingCmd.hidden, false, "打开终端失败时须自动展开命令块作为兜底");
  assert.equal(edit.onboardingCmd.textContent, onboardingCmd);
  await edit.onboardingCopyBtn.onclick();
  assert.deepEqual(desktop.copiedTexts, [onboardingCmd, onboardingCmd], "点击复制命令须复制精确引导命令");

  // 断线转 pendingFeedback 异步 resolvePending 收到 agyOnboardingRequired 回执时，先清 pending 再立即挂载引导区并解锁编辑器
  edit.onboarding = null;
  desktop.context.updateMessageEditor();
  assert.equal(edit.onboardingBox.parentNode, null);
  const pendingRec = {
    id: "req-agy-onboard-1",
    action: "editMessage",
    deviceId: "dev-desktop",
    recoveryScope: "dev-desktop",
    selectionToken: desktop.context.selectionToken,
    payload: {
      threadId: id,
      turnId: "agy-t1",
      messageId: "agy-u1",
      clientUserMessageId: edit.clientUserMessageId,
      prompt: "修改后的问题",
    },
    receiptState: "checking",
  };
  desktop.context.savePending(pendingRec);
  await desktop.context.resolvePending(pendingRec);
  assert.equal(desktop.getEditing(), edit, "异步回执确认未完成首次引导时不得关闭原行内编辑器");
  assert.ok(edit.onboarding, "异步回执收敛后须恢复行内引导状态");
  assert.equal(edit.onboardingBox.parentNode, desktopForm, "异步回执清除 pending 后须当场把引导区挂载回编辑框 DOM");
  assert.equal(edit.onboardingBox.hidden, false, "异步回执恢复后的引导区须可见");
  assert.equal(edit.onboardingOpenBtn.hidden, false, "异步回执恢复后的桌面端打开终端按钮须可见");
  assert.equal(edit.input.readOnly, false, "异步回执恢复后输入框须立即解除只读锁定");
  assert.equal(edit.send.disabled, false, "异步回执恢复后发送按钮须立即恢复可用");
  assert.equal(desktop.recoveredInputs.length, 0, "异步回执原地展示引导区时不得写入冗余失败恢复记录");

  // 引导完成后重新点发送：立即清空引导态并卸载引导区节点
  editMode = "ok";
  await desktop.context.submitMessageEdit();
  assert.equal(edit.onboardingBox.parentNode, null, "重试提交后须卸载引导提示区 DOM");

  // 2) 远程网页 / 手机端：屏蔽打开终端按钮，直接展示命令块与复制按钮，且同样不产生冗余失败恢复横幅
  const remote = await createEditHandoffHarness({
    threadId: id,
    backend: "antigravity",
    turns: makeTurns(),
    capabilities: { messageEdit: true, messageEditHistory: false, messageEditRevertsFiles: true, messageEditModelSettings: true },
    sessionConfig: {
      transport: "remote",
      device: { id: "dev-mobile", createdAtMs: 1 },
      capabilities: {
        queueSendRecovery: true,
        messageEditModelSettings: true,
        workspaceOpenIn: false,
        agyOnboardingTerminal: false,
      },
    },
    apiHandler: async path => {
      if (path === "/api/action/editMessage") {
        return {
          state: "failed",
          result: {
            ok: false,
            code: 409,
            notSent: true,
            errorCode: "agyOnboardingRequired",
            onboardingCommand: onboardingCmd,
            instanceLabel: "WSL wsl-elves-us",
            message: "当前 Antigravity 实例尚未完成首次 CLI 引导",
          },
        };
      }
      return { ok: true };
    },
  });
  remote.context.beginMessageEdit(id, remote.context.turns.get("agy-t1").items[0]);
  remote.context.messageEditor();
  remote.getEditing().text = "远程修改后的问题";
  await remote.context.submitMessageEdit();
  const remoteEdit = remote.getEditing();
  assert.equal(remote.recoveredInputs.length, 0, "远程端回执失败留在行内引导态时也不得写冗余失败恢复横幅");
  assert.equal(remoteEdit.onboardingOpenBtn.hidden, true, "远程/手机端严禁展示打开本机终端按钮");
  assert.equal(remoteEdit.onboardingCopyBtn.classList.contains("ui-button--secondary"), true, "远程端复制命令按钮须保持 secondary 样式");
  assert.equal(remoteEdit.onboardingCmd.hidden, false, "远程/手机端须直接展示宿主机引导命令块");
  assert.equal(remoteEdit.onboardingCmd.textContent, onboardingCmd);
  assert.equal(remoteEdit.onboardingCopyBtn.hidden, false, "远程/手机端须展示复制命令按钮");
  await remoteEdit.onboardingCopyBtn.onclick();
  assert.deepEqual(remote.copiedTexts, [onboardingCmd]);
});
