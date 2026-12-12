import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "../harness-esm-loader.mjs";
import { sessionStatusPresentation } from "../../assets/harness/session-status.js";

let cachedModelCatalogCacheVersion = null;
async function readCurrentModelCatalogCacheVersion() {
  if (cachedModelCatalogCacheVersion !== null) return cachedModelCatalogCacheVersion;
  const doc = { querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {} };
  await withHarnessMocks(
    { "ui/dom.js": { $: () => null, $$: () => [], el: () => ({}), element: () => ({}), button: () => ({}) } },
    async loader => {
      const mod = await loader.importModule("features/composer/options-state.js");
      cachedModelCatalogCacheVersion = mod.modelCatalogCacheVersion;
    },
    { globals: { document: doc, window: { addEventListener: () => {}, removeEventListener: () => {} } } }
  );
  return cachedModelCatalogCacheVersion;
}

const noop = () => {};
const asyncNoop = async () => {};
const activeCleanups = [];

function registerCleanup(fn) {
  activeCleanups.push(fn);
  return fn;
}

afterEach(async () => {
  while (activeCleanups.length) {
    const fn = activeCleanups.pop();
    try { await fn(); } catch {}
  }
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function settle() {
  return new Promise(resolve => setImmediate(resolve));
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(extraHeaders || {}) },
  });
}

function createMemoryStorage(initial = {}) {
  const records = new Map(Object.entries(initial));
  return {
    records,
    get length() { return records.size; },
    key(index) { return [...records.keys()][index] ?? null; },
    getItem(key) { return records.has(String(key)) ? records.get(String(key)) : null; },
    setItem(key, value) { records.set(String(key), String(value)); },
    removeItem(key) { records.delete(String(key)); },
    clear() { records.clear(); },
  };
}

class FakeNode {
  constructor(tag = "div", className = "", text = "") {
    this.tagName = String(tag || "div").toUpperCase();
    this.tag = String(tag || "div").toLowerCase();
    this.className = className;
    this.children = [];
    this.parentNode = null;
    this.parentElement = null;
    this.parent = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = {
      setProperty(k, v) { this[k] = String(v); },
      removeProperty(k) { delete this[k]; },
      getPropertyValue(k) { return this[k] || ""; },
    };
    this.hidden = false;
    this.disabled = false;
    this.inert = false;
    this.value = "";
    this.title = "";
    this.id = "";
    this.type = "";
    this.isConnected = true;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.listeners = new Map();
    this._text = text ? String(text) : "";
  }
  get text() { return this._text; }
  set text(v) { this.textContent = v; }
  get textContent() {
    return this._text + (this.children.length ? this.children.map(c => c.textContent || "").join("") : "");
  }
  set textContent(v) {
    this.children = [];
    this._text = v == null ? "" : String(v);
  }
  get firstElementChild() { return this.children[0] || null; }
  get childElementCount() { return this.children.length; }
  get classList() {
    const n = this;
    return {
      add(...ls) { const s = new Set(n.className.split(/\s+/).filter(Boolean)); ls.forEach(x => x && s.add(x)); n.className = [...s].join(" "); },
      remove(...ls) { const s = new Set(n.className.split(/\s+/).filter(Boolean)); ls.forEach(x => s.delete(x)); n.className = [...s].join(" "); },
      toggle(x, f) { const s = new Set(n.className.split(/\s+/).filter(Boolean)); const on = f === undefined ? !s.has(x) : Boolean(f); if (on) s.add(x); else s.delete(x); n.className = [...s].join(" "); return on; },
      contains(x) { return n.className.split(/\s+/).includes(x); },
    };
  }
  append(...items) {
    for (const item of items) {
      if (item == null || item === false) continue;
      const node = typeof item === "string" || typeof item === "number" ? { nodeType: 3, textContent: String(item) } : item;
      if (node.parentNode && Array.isArray(node.parentNode.children)) {
        const idx = node.parentNode.children.indexOf(node);
        if (idx >= 0) node.parentNode.children.splice(idx, 1);
      }
      node.parentNode = this;
      node.parentElement = this;
      node.parent = this;
      this.children.push(node);
    }
  }
  prepend(...items) {
    for (const item of [...items].reverse()) {
      if (item == null || item === false) continue;
      const node = typeof item === "string" || typeof item === "number" ? { nodeType: 3, textContent: String(item) } : item;
      node.parentNode = this;
      node.parentElement = this;
      node.parent = this;
      this.children.unshift(node);
    }
  }
  after(...items) {
    const p = this.parentNode || this.parent;
    if (!p || !Array.isArray(p.children)) return;
    let idx = p.children.indexOf(this);
    if (idx < 0) return;
    for (const item of items) {
      if (item == null || item === false) continue;
      const node = typeof item === "string" || typeof item === "number" ? { nodeType: 3, textContent: String(item) } : item;
      node.parentNode = p;
      node.parentElement = p;
      node.parent = p;
      p.children.splice(++idx, 0, node);
    }
  }
  before(...items) {
    const p = this.parentNode || this.parent;
    if (!p || !Array.isArray(p.children)) return;
    let idx = p.children.indexOf(this);
    if (idx < 0) return;
    for (const item of items) {
      if (item == null || item === false) continue;
      const node = typeof item === "string" || typeof item === "number" ? { nodeType: 3, textContent: String(item) } : item;
      node.parentNode = p;
      node.parentElement = p;
      node.parent = p;
      p.children.splice(idx++, 0, node);
    }
  }
  remove() {
    const p = this.parentNode || this.parent;
    if (!p || !Array.isArray(p.children)) return;
    const idx = p.children.indexOf(this);
    if (idx >= 0) p.children.splice(idx, 1);
    this.parentNode = null;
    this.parentElement = null;
    this.parent = null;
  }
  replaceChildren(...items) {
    for (const old of [...this.children]) {
      old.parentNode = null;
      old.parentElement = null;
      old.parent = null;
    }
    this.children = [];
    this._text = "";
    this.append(...items);
  }
  setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === "id") this.id = String(v); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  hasAttribute(k) { return this.attributes.has(k); }
  removeAttribute(k) { this.attributes.delete(k); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(ev) {
    for (const fn of this.listeners.get(ev?.type) || []) fn(ev);
    return true;
  }
  focus() {}
  blur() {}
  contains(target) {
    if (target === this) return true;
    return this.children.some(c => c && typeof c.contains === "function" && c.contains(target));
  }
  closest(sel) {
    const parts = String(sel || "").split(",").map(s => s.trim()).filter(Boolean);
    const matches = (node, s) => {
      if (!node || node.nodeType === 3) return false;
      if (s === "[hidden]") return Boolean(node.hidden) || node.hasAttribute?.("hidden");
      if (s === "[inert]") return Boolean(node.inert) || node.hasAttribute?.("inert");
      if (s.startsWith("#")) return node.id === s.slice(1);
      if (s.startsWith(".")) return node.classList.contains(s.slice(1));
      return node.tagName === s.toUpperCase();
    };
    let cur = this;
    while (cur) {
      if (parts.some(p => matches(cur, p))) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  getBoundingClientRect() { return { left: 0, top: 0, right: 120, bottom: 32, width: 120, height: 32 }; }
  querySelectorAll(sel) {
    const parts = String(sel || "").split(",").map(s => s.trim()).filter(Boolean);
    const match = (node, s) => {
      if (!node || node.nodeType === 3) return false;
      if (s.startsWith("#")) return node.id === s.slice(1);
      if (s.startsWith(".")) return node.classList.contains(s.slice(1));
      return node.tagName === s.toUpperCase();
    };
    const out = [];
    const walk = node => {
      for (const c of node.children || []) {
        if (parts.some(p => match(c, p))) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

const makeEl = (tag = "div", cls = "", text = "") => new FakeNode(tag, cls, text);
const makeBtn = (text = "", label = "", action = noop, cls = "") => {
  const n = makeEl("button", cls, text);
  if (label) n.setAttribute("aria-label", label);
  n.onclick = action;
  n.action = action;
  n.label = text;
  n.aria = label;
  return n;
};
const makeIcon = name => makeEl("svg", String(name || ""));

function createPaneRegistryStub(mainState, { mainPane = null, refs = {}, composer = null, attachments = null } = {}) {
  const resolvedAttachments = attachments || {
    snapshot: () => [],
    clear: noop,
    restore: noop,
    set: noop,
    hasAttachments: () => false,
    isLoading: () => false,
  };
  const pane = mainPane || {
    id: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    bindingEpoch: 1,
    state: mainState,
    refs,
    composer,
    attachments: resolvedAttachments,
    abortReads: noop,
    hasInFlightRead: () => Boolean(mainState.threadRequest || mainState.historyRequest),
    setThreadReadState(patch = {}) {
      if (patch.bumpVersion) mainState.threadReadVersion = (mainState.threadReadVersion || 0) + 1;
      if ("threadReadFailed" in patch) mainState.threadReadFailed = patch.threadReadFailed;
      if ("latestHistoryReadFailed" in patch) mainState.latestHistoryReadFailed = patch.latestHistoryReadFailed;
    },
    setHistoryState(patch = {}) {
      Object.assign(mainState, patch);
    },
    setThread(next) {
      mainState.thread = next;
    },
    syncLiveStore: noop,
    resetNotifiedSnapshots: noop,
    rebind({ threadId = null, creating = false, initialThread = null, relatedView = null } = {}) {
      mainState.selectionVersion = (mainState.selectionVersion || 0) + 1;
      this.bindingEpoch = mainState.selectionVersion;
      mainState.selectedId = typeof threadId === "string" && threadId ? threadId : null;
      mainState.creating = creating === true;
      mainState.thread = initialThread ?? null;
      mainState.relatedView = relatedView ?? null;
      return {
        bindingEpoch: mainState.selectionVersion,
        bindingToken: `bind-${mainState.selectionVersion}`,
        threadId: mainState.selectedId || "",
      };
    },
    applyRequestsSnapshot(state, { threadId, syncAsyncQuestions = false } = {}) {
      if (!mainState.thread || mainState.thread.id !== threadId) return false;
      const incoming = Array.isArray(state?.requests) ? state.requests : [];
      if (syncAsyncQuestions) {
        mainState.thread.requests = incoming.slice();
        mainState.notifiedQuestions = incoming.filter(r => r?.method === "remote/requestUserInputAsync");
      } else {
        const asyncReqs = (mainState.thread.requests || []).filter(r => r?.method === "remote/requestUserInputAsync");
        mainState.thread.requests = [...incoming.filter(r => r?.method !== "remote/requestUserInputAsync"), ...asyncReqs];
      }
      return true;
    },
    reloadThread: asyncNoop,
    loadHistory: asyncNoop,
    updateComposer: noop,
    renderApprovals: noop,
    renderMessages: noop,
    scheduleMessages: noop,
    rememberDraft: noop,
    restoreDraft: noop,
    syncTabState: noop,
  };
  return {
    pane,
    mock: {
      abortAllPaneReads: noop,
      canMainPaneTakeFocus: () => true,
      canPaneTakeFocus: () => true,
      cancelPaneOptimizationsForThread: noop,
      clearAllPaneAttachments: noop,
      clearPaneDispatchErrors: noop,
      closeAllPaneMenus: noop,
      closeAllSidePaneMenus: noop,
      conversationPaneFromNode: () => null,
      dispatchToSubscribedPanes: noop,
      disposeAllConversationPanes: noop,
      getAllRegisteredConversationPanes: () => [pane],
      getConversationPanesForThread: id => (mainState.selectedId === id ? [pane] : []),
      getFocusedConversationPane: () => pane,
      getLastActiveWritablePane: () => pane,
      getMainConversationPane: () => pane,
      getMainPaneAttachments: () => pane.attachments || resolvedAttachments,
      getMainPaneComposer: () => pane.composer || composer,
      getMainPaneRef: ref => pane.refs?.[ref] ?? refs[ref] ?? null,
      getPaneDispatchErrors: () => [],
      getProtectedLiveThreadIds: () => new Set(),
      getSideConversationPanes: () => [],
      getSubscribedConversationPanes: () => [pane],
      isProtectedLiveThread: () => false,
      isWorkspaceVisible: () => true,
      notifyAllPanesModelsUpdated: noop,
      notifyAllPanesSkillsUpdated: noop,
      notifyAllPanesWorkspaceVisibility: noop,
      notifySidePanesApprovalChanged: noop,
      notifySidePanesCompactionChanged: noop,
      notifySidePanesConnectionChanged: noop,
      notifySidePanesMarkdownRefresh: noop,
      notifySidePanesModelsUpdated: noop,
      notifySidePanesReceiptChanged: noop,
      notifySidePanesSkillsUpdated: noop,
      notifySidePanesThemeOrLayoutChanged: noop,
      notifySidePanesVisibilityChanged: noop,
      readMainComposerState: () => ({
        selectedSkills: mainState.selectedSkills || [],
        selectedGoal: mainState.selectedGoal ?? null,
        selectedScheduledAt: mainState.selectedScheduledAt ?? null,
        sending: Boolean(mainState.sending),
      }),
      readMainSessionState: () => mainState,
      refitAllPaneMenus: noop,
      refitAllSidePaneMenus: noop,
      registerConversationPane: noop,
      registerMainConversationPane: noop,
      reportPaneHandlerError: noop,
      setFocusedConversationPane: noop,
      setMainConversationPane: noop,
      setWorkspaceVisible: noop,
      syncAllSidePanePresences: noop,
      unregisterConversationPane: noop,
      unregisterMainConversationPane: noop,
    },
  };
}

function createCommonBaseMocks({
  doc = null,
  paneRegMock = null,
  api = asyncNoop,
  notice = noop,
  extra = {},
} = {}) {
  const domEl = doc ? (sel => doc.querySelector?.(sel) ?? null) : () => null;
  const base = {
    "attachments.js": {
      LONG_PASTE_TEXT_THRESHOLD: 10000,
      attachmentsFromQueuedMessage: () => [],
      attachmentsFromRemoteImages: () => [],
      bindMediaPreviewDismiss: noop,
      bindMessageVideos: noop,
      closeActiveMediaPreviews: noop,
      composerLocalInputsSupported: () => false,
      createComposerAttachmentsController: () => ({
        root: null,
        snapshot: () => [], payload: () => [], imagesPayload: () => [], localInputsPayload: () => [],
        hasAttachments: () => false, isLoading: () => false, isConvertingStagedImages: () => false,
        stagedImageConversionNote: () => "", canInlineStagedImages: () => false, count: () => 0,
        setDisabled: noop, inlineStagedImages: asyncNoop, pasteFromContextMenu: asyncNoop,
        handleLocalPasteShortcut: noop, handleLocalPaste: () => false, handleImagePaste: () => false,
        shouldFoldPastedText: () => false, foldPastedTextToAttachment: asyncNoop,
        render: noop, clear: noop, restore: noop, addFiles: asyncNoop, addPasteItems: asyncNoop, dispose: noop,
      }),
      fitMediaPreview: noop,
      loadAttachmentThumbnail: async () => "",
      mediaPreviewContainsPoint: () => false,
      openVideoPreview: noop,
      renderMessageFileAttachment: () => makeEl("div"),
      renderQueuedMessageAttachments: noop,
      retryOriginalImage: asyncNoop,
      safeInlineImageSource: s => String(s || ""),
      setVideoPreviewObserver: noop,
      videoPreviewMarkup: () => "",
    },
    "background-tasks.js": {
      backgroundTaskCount: () => null,
      normalizeBackgroundTasks: () => [],
      preserveBackgroundTaskSnapshot: v => v,
      taskNoticeText: () => "",
      updateSessionMenuAria: noop,
      visibleTaskTurn: () => null,
      watchTaskList: () => noop,
    },
    "channels.js": {
      WORKSPACE_READ_ENDPOINTS: [],
      WORKSPACE_READ_ENDPOINT_BY_PATH: new Map(),
      activateRemoteChannels: noop,
      applyChannelConfiguration: noop,
      ChannelEventMerger: class {},
      clearRemoteChannels: noop,
      createChannelEventStream: () => null,
      decodeWsBinaryJsonFrame: async () => null,
      handleRemoteChannelEvent: () => false,
      measurementsExcludingOrigin: () => [],
      observeChannelConfiguration: () => noop,
      prepareRemoteTunnelAccess: asyncNoop,
      raceRemoteRead: asyncNoop,
      remoteChannelRoutes: () => [],
      remoteMediaCandidates: p => [p],
      remoteMediaUrl: p => p,
      requestReadOverWs: async () => null,
      requestRemote: asyncNoop,
      sendRemoteMessage: asyncNoop,
      setReadOverWsBridge: noop,
      setRemoteChannelMeasurements: noop,
      validateRemoteReceipt: v => v,
    },
    "diagnostics.js": {
      configureAndroidDiagnostics: noop,
      diagnosticLocation: () => ({}),
      exportAndroidDiagnostics: asyncNoop,
      newDiagnosticRequestId: () => "diag-1",
      receiveDiagnosticRequest: noop,
      recordDiagnostic: noop,
      sendAndroidDiagnostics: asyncNoop,
      setDiagnosticSink: noop,
      traceDiagnosticRequest: () => ({ response: noop, finish: noop }),
    },
    "markdown.js": {
      bindLocalFileReferences: noop,
      captureReadingAnchor: () => null,
      clearScrollShrinkBuffer: noop,
      createWidthScrollAnchor: () => ({ capture: noop, restore: noop, dispose: noop }),
      decayScrollShrinkBufferOnUserScroll: noop,
      getScrollShrinkBufferPx: () => 0,
      isMarkdownRendererReady: () => true,
      markdown: t => String(t || ""),
      markdownBlocks: t => String(t || ""),
      noteScrollShrinkBaseline: () => null,
      prepareMessageImage: noop,
      releaseMermaidBlocks: noop,
      renderMermaidBlocks: noop,
      restoreReadingAnchor: noop,
      settleMessageImage: noop,
      settlePendingFileReference: noop,
      settleScrollAfterContentChange: noop,
      stabilizeStreamingMarkdown: t => String(t || ""),
      stripGoalSentinelForDisplay: t => String(t || ""),
      waitForMarkdownRenderer: asyncNoop,
      warmMarkdownRenderer: noop,
      withStableMessageLayout: (_root, change) => change?.(),
    },
    "platform.js": {
      desktopWindowBridge: () => null,
      getAndroidAppInfo: async () => ({}),
      getAndroidNotificationSettings: async () => null,
      installAndroidClickHapticFeedback: noop,
      isAndroidContainer: () => false,
      openAndroidBrowser: asyncNoop,
      openAndroidNotificationSystemSettings: asyncNoop,
      performAndroidHapticFeedback: noop,
      postPlatformMessage: noop,
      requestAndroidNotificationPermission: asyncNoop,
      setAndroidNotificationSettings: asyncNoop,
      subscribeAndroidAmbientLight: () => noop,
      subscribeAndroidNotificationSettings: () => noop,
      syncAndroidSystemBars: noop,
    },
    "pwa.js": {
      beginPwaForegroundWork: () => noop,
      getPwaCacheState: () => ({}),
      isPwaStandalone: () => false,
      prepareZrokInterstitialCookie: asyncNoop,
      retryPwaCache: asyncNoop,
    },
    "ui/button.js": {
      BUTTON_HEIGHTS: {},
      BUTTON_MIN_WIDTHS: {},
      BUTTON_SIZES: {},
      BUTTON_VARIANTS: {},
      applyButton: (node, opts = {}) => { if (node && opts.label != null) node.textContent = opts.label; return node; },
      createButton: ({ label = "", accessibleLabel = "", onClick = noop, className = "" } = {}) =>
        makeBtn(label, accessibleLabel, onClick, className),
      setButtonLabel: (node, label) => { if (node) node.textContent = label; },
      setButtonLoading: noop,
    },
    "ui/clipboard.js": {
      copyImage: asyncNoop,
      copyRichContent: asyncNoop,
      copyText: asyncNoop,
      readClipboardContent: async () => null,
      readClipboardText: async () => "",
      serializeRichSkillSelection: () => null,
    },
    "ui/datetime.js": {
      DATETIME_HEIGHTS: {},
      DATETIME_MODES: {},
      DATETIME_SIZES: {},
      DATETIME_TRIGGER_MODES: {},
      activeDateTimePicker: null,
      closeDateTimePicker: noop,
      createDateTimePicker: () => makeEl("input"),
      fitDateTimePicker: noop,
      isDateTimeOwnedPopup: () => false,
      openDateTimePicker: noop,
      setDateTimeBounds: noop,
      setDateTimeInvalid: noop,
      setDateTimePresets: noop,
      setDateTimeRange: noop,
      setDateTimeValue: noop,
    },
    "ui/dialog.js": {
      bindDialogBackdropClose: noop,
      confirmAction: async () => true,
      createModalDialog: () => ({ dialog: makeEl("dialog"), body: makeEl("div"), foot: makeEl("div"), closeButton: makeBtn(), open: noop, requestClose: noop }),
      openSettingsPrompt: async () => null,
    },
    "ui/dom.js": { $: domEl, button: makeBtn, element: makeEl },
    "ui/icons.js": {
      icon: makeIcon,
      installSessionActiveAnimationSync: noop,
      productLogo: makeIcon,
      productLogoSrc: () => "",
      promptOptimizationIcon: makeIcon,
      syncProductLogos: noop,
      syncSessionActiveAnimations: noop,
    },
    "ui/input.js": {
      INPUT_HEIGHTS: {},
      INPUT_SIZES: {},
      INPUT_WIDTHS: {},
      applyActionInput: noop,
      applySearchInput: noop,
      applyTextInput: noop,
      applyTextarea: noop,
      applyUnitInput: noop,
      createActionInput: () => makeEl("div"),
      createSearchInput: () => makeEl("input"),
      createTextInput: () => makeEl("input"),
      createTextarea: () => makeEl("textarea"),
      createUnitInput: () => makeEl("input"),
    },
    "ui/notice.js": { notice, syncNoticeOwner: noop },
    "ui/popup.js": {
      activePopup: null,
      cancelPendingPopup: () => false,
      closeAppMenus: noop,
      closePopup: noop,
      contextMenuPointerPosition: () => ({ x: 0, y: 0 }),
      fitPopup: noop,
      hasPendingPopup: () => false,
      isKeyboardContextMenuEvent: () => false,
      openDeferredPopup: () => noop,
      openPopup: noop,
      pendingPopup: null,
      registerAppMenuCloser: noop,
      registerSelectCommitter: noop,
      renderPopup: noop,
      resolveContextMenuPopupOptions: () => ({}),
      setActivePopup: noop,
      togglePopup: noop,
    },
    "ui/select.js": {
      selectControl: () => makeEl("button"),
      setSelectOptions: noop,
      setSelectValue: (c, v) => { if (c) c.value = v; },
    },
    "ui/tooltip.js": {
      HOVER_POPUP_DELAY_MS: 300,
      composerTooltips: { update: noop, hide: noop },
      dismissPinnedRichTooltip: noop,
      installComposerTooltips: noop,
      installRichHoverTooltip: noop,
      setComposerTooltips: noop,
      sideTooltipPoint: () => ({ x: 0, y: 0 }),
    },
    "core/pane-registry.js": paneRegMock || createPaneRegistryStub({}).mock,
    "features/api.js": {
      api,
      operationErrorState: error => {
        const state = error?.operationState || error?.approvalState;
        if (error?.outcomeUnknown === true) return state === "pending" ? "pending" : "unknown";
        if (error?.notSubmitted === true || error?.notSent === true || state === "failed") return "failed";
        if (state === "pending" || state === "unknown") return state;
        return Number.isInteger(error?.code) && error.code >= 400 && error.code < 500 && error.code !== 408 ? "failed" : "unknown";
      },
      promoteReadPriority: noop,
      receiptResultState: receipt => (
        receipt?.result?.outcomeUnknown === true || (receipt?.state === "failed" && receipt.result?.ok === true)
          ? "unknown"
          : (["pending", "unknown", "failed", "completed"].includes(receipt?.state) ? receipt.state : "unknown")
      ),
    },
    "features/main-navigation.js": {
      isElvesClient: () => false,
      showConversationPage: noop,
    },
    "features/settings/shared.js": {
      receiveSharedSettings: noop,
      refreshSharedSettings: asyncNoop,
      saveSharedSettings: asyncNoop,
      syncSharedSettings: noop,
    },
  };
  const partialMockDefaults = {
    "features/queue/state.js": () => ({
      editingQueuedMessage: null, setEditingQueuedMessage: noop,
      getPaneEditingQueuedMessage: () => null, setPaneEditingQueuedMessage: noop,
      clearPaneEditingQueuedMessages: noop, editingQueuedPanesForEdit: () => [],
      queuedEdits: new Map(),
      queuedEditActions: new Set(["beginQueuedEdit", "editQueued", "cancelQueuedEdit", "dismissQueuedEdit"]),
      queuedEditChecks: new Map(), queuedEditCheckVersion: 0, setQueuedEditCheckVersion: noop,
      validQueuedMessageEdit: () => false, restoreQueuedEdits: noop, queuedEditFingerprint: async () => "",
      syncEditableMessageMetadata: noop, queueDrag: null, queueReorder: null, queueReorders: new Map(),
      setQueueDrag: noop, getQueueReorderFor: () => null, setQueueReorderFor: noop,
      clearQueueReorders: noop, setQueueReorder: noop, pendingSteer: null, setPendingSteer: noop,
      queuedActionBusy: new Set(), hasQueuedActionBusyForThread: () => false,
      sameQueueOrder: (l, r) => l.length === r.length && l.every((id, i) => id === r[i]),
      moveQueueItem: ids => ids, moveQueueDrag: noop, scrollQueueDrag: noop,
      queueSnapshotIsVersioned: () => false, queueMessageIdentity: m => m?.id || "",
      queueSnapshotRemovedMessage: () => false, queueMessageText: m => m?.text || "",
      queueMessageQuotes: () => [], queueMessageDisplayPrompt: m => m?.text || "",
      queuedEditChain: () => [], queuedEditById: () => null, queuedEditContainsMessage: () => false,
      sanitizeQueuedEdit: v => v, queuedEditAttachmentKeys: () => [],
    }),
    "features/composer/skill-catalog.js": () => ({
      catalogCacheMs: 600000, catalogRefreshAheadMs: 60000, catalogRetryMs: 10000,
      catalogFallbackMs: 7 * 24 * 60 * 60 * 1000,
      skillCatalogs: new Map(), skillScopeAliases: new Map(), skillCatalogRequests: new Map(),
      skillCatalogHydrating: new Map(), skillCatalogPendingPromotions: new Set(),
      skillCatalogRetryAt: new Map(), skillCatalogFailures: new Map(),
      globalSkillChoices: [], globalSkillsLoadedAt: 0, setGlobalSkillChoices: noop, setGlobalSkillsLoadedAt: noop,
      skillCatalogRevision: 0, globalSkillEpoch: "", globalSkillsInvalidated: false,
      setSkillCatalogRevision: noop, setGlobalSkillEpoch: noop, setGlobalSkillsInvalidated: noop,
      appliedSkillCatalog: null, appliedGlobalSkills: null, setAppliedSkillCatalog: noop, setAppliedGlobalSkills: noop,
      catalogRefreshTimer: null, setCatalogRefreshTimer: noop, setSelectedSkills: noop,
      skillChoices: [], skillIndex: 0, skillLoadVersion: 0, skillScope: "",
      setSkillIndex: noop, setSkillChoices: noop, setSkillLoadVersion: noop, setSkillScope: noop,
      skillLoading: null, setSkillLoading: noop, skillRenderVersion: 0, messageSkillLoadScope: "",
      setSkillRenderVersion: noop, setMessageSkillLoadScope: noop,
      compactCommandMatches: () => false, promptOptimizationCommandMatches: () => false,
      compactCommandIcon: makeIcon, promptOptimizationCommandIcon: makeIcon, goalComposerIcon: makeIcon,
      moveSlashIndex: () => 0, catalogFresh: () => false, catalogUsable: () => false,
      catalogNeedsRefresh: () => false, stopCatalogRefresh: noop, validCachedSkill: () => true,
      parseSkillScope: () => ({}), skillCwdKey: v => String(v || ""), skillScopeKey: v => String(v || ""),
      skillCatalogFresh: () => false, skillCatalogUsable: () => false, skillCatalogNeedsRefresh: () => false,
      projectSkillCatalogRecord: r => r, readSkillsForScope: () => [], skillCatalogPending: () => false,
    }),
    "features/session/capabilities.js": () => ({
      claudeThreadId: id => String(id || "").startsWith("claude-"),
      antigravityThreadId: id => String(id || "").startsWith("agy-") || String(id || "").startsWith("antigravity-"),
      activeBackend: () => "codex", isClaude: () => false, isAntigravity: () => false,
      claudeNativeQueue: () => false, queueCapability: () => true,
      backendAvailableFor: () => true, backendAvailable: () => true,
      isTransportConnected: () => true, backendConnected: () => true, anyBackendConnected: () => true,
      approvalsAllowed: () => true, backendCapability: () => true,
      conversationBackend: () => "codex",
      privateInputScope: v => JSON.stringify([v?.device?.id || "device", v?.device?.createdAtMs || 0]),
      validRelatedThreadId: v => typeof v === "string" && v.length > 0,
      normalizeRelatedView: v => v || null,
      subagentsEnabled: () => true, sideThreadsEnabled: () => true,
      panePollingEnabled: () => false, serviceSideThread: () => false, temporarySideThread: () => false,
      threadForkAllowed: () => true, threadForkHistoryAllowed: () => true,
      syncAntigravityForkCapability: noop, syncAntigravitySideCapability: noop, syncAntigravityGoalCapability: noop,
      threadOwnedElsewhere: () => false, threadReadOnly: () => false,
      threadReadOnlyApartFromOwnership: () => false, threadActionReadOnly: () => false,
      threadReadOnlyMessage: () => "", isActiveThread: () => false, isComputerUseActive: () => false,
    }),
    "features/composer/options-state.js": () => ({
      draftPermissionChoices: new Map(), draftPermissionBackends: new Map(),
      permissionSelections: new Map(), permissionWrites: new Map(),
      instancePermissionCatalogs: new Map(), instancePermissionReads: new Map(),
      rememberPermissionSelection: noop, rememberInstancePermissionCatalog: noop,
      modelsRetryAt: 0, setModelsRetryAt: noop, setSelectedModel: noop, setSelectedEffort: noop,
      setModelChoiceVersion: noop, selectedDraftFast: false, remoteFastState: null, remoteFastWriting: null,
      setSelectedDraftFast: noop, setRemoteFastState: noop, setRemoteFastWriting: noop,
      remoteFastWrites: new Map(), modelCatalogByKey: new Map(),
      ensureModelCatalogEntry: () => ({ models: [], defaults: {}, loadedAt: 0, retryAt: 0, promise: null, needsRevalidate: false, loadError: "" }),
      syncMainModelCatalogMirror: noop, clearModelCatalogEntries: noop, removeModelCatalogEntry: noop,
      resetMainModelCatalogMirror: noop, markModelCatalogEntriesStale: noop,
      models: [], modelsPromise: null, modelsLoadedAt: 0, modelsNeedsRevalidate: false,
      setModels: noop, setModelsPromise: noop, setModelsLoadedAt: noop, setModelsNeedsRevalidate: noop,
      modelCatalogCacheVersion: 8, minDisplayableModelCatalogVersion: 7,
      modelSettingsVersion: 0, modelSettingsVersionByKey: new Map(),
      getModelSettingsVersion: () => 0, bumpModelSettingsVersion: () => 1,
      invalidateModelSettings: noop,
      modelDefaults: {}, setModelDefaults: noop, modelsScope: "codex", modelLoadError: "",
      setModelsScope: noop, setModelLoadError: noop, defaultModelEffort: () => "",
    }),
    "core/state.js": () => ({
      app: null, session: null, getSidebar: () => null, setSession: noop, setSidebar: noop,
      getConnected: () => true, getBusy: () => false, setConnected: noop,
      getTransportConnected: () => true, setTransportConnected: noop, setBusy: noop,
      getNativeConnectionVersion: () => 1, setNativeConnectionVersion: noop,
      getPageLeaving: () => false, setPageLeaving: noop, getStopping: () => false, setStopping: noop,
      coreStateStore: { getState: () => ({}), subscribe: () => noop },
      syncCoreStateStore: noop, updateConnectionState: noop, getCoreState: () => ({}),
      getCoreStateRevision: () => 0, subscribeCoreState: () => noop,
      subscribeCoreStateSelector: () => noop, batchCoreState: fn => fn(), resetCoreStateStore: noop,
    }),
    "features/goal/state.js": () => ({
      antigravityUnsupportedGoalControl: () => false,
      goalStatusView: () => ({ label: "", className: "" }),
      formatGoalDuration: () => "", goalDurationSeconds: () => 0,
      goalSupportsLiveTimer: () => false, stopGoalLiveTimer: noop, stopGoalLiveTimerFor: noop,
      registerGoalLiveTimer: noop, unregisterGoalLiveTimer: noop, syncGoalLiveTimer: noop,
      editableGoalStatuses: ["active", "paused", "blocked", "budgetLimited", "usageLimited"],
      validGoalEditPayload: () => false, goalEditPendings: new Map(),
      goalEditDrafts: new Map(), goalEditReceiptRequests: new Map(), goalEditPollTimers: new Map(),
      goalEditPending: null, goalEditReceiptRequest: null, goalEditPollTimer: null, goalEditDraft: null,
      goalEditPendingFor: () => null, goalEditDraftFor: () => null, goalEditReceiptRequestFor: () => null,
      clearAllGoalEditState: noop, assignGoalEditPending: noop, setGoalEditDraftFor: noop,
      setGoalEditDraft: noop, setGoalEditReceiptRequestFor: noop, setGoalEditReceiptRequest: noop,
      setGoalEditPollTimerFor: noop, setGoalEditPollTimer: noop, setGoalEditPendingFor: noop,
      setGoalEditPending: noop, goalEditBaseline: () => null, sameGoalEditBaseline: () => true,
      fitGoalEditor: noop, updateGoalDurationView: noop, updateGoalLiveView: noop,
      setSelectedGoal: noop, goalComposerAction: () => false, goalSubmissionState: () => null,
      hydrateGoalComposerRecord: v => v, goalComposerRecoveries: new Map(),
      goalComposerPlaceholder: "", unfinishedGoal: () => false, goalCommandMatches: () => false,
      goalRecordThreadId: r => r?.payload?.threadId || null, goalReceiptOutcome: () => null,
      goalComposerReceiptMessage: () => "",
    }),
    "features/conversation/history-state.js": () => ({
      historyLoadFrame: null, setHistoryLoadFrame: noop,
      recentHistoryPage: null, setRecentHistoryPage: noop,
      messageFrame: null, setMessageFrame: noop,
      transcriptEventTypes: new Set(["modelChanged", "modelRerouted", "contextCompaction", "goalCompleted"]),
      storedTranscriptEventTypes: new Set(),
      threadInlineError: () => null, setThreadInlineError: noop,
      clearThreadInlineError: noop, clearAllThreadInlineErrors: noop,
      updateScrollControl: noop, syncHistoryButtons: noop, historyLoadButton: () => makeEl("button"),
      visibleMessageAnchor: () => null, renderTurnPlanTitle: () => "", renderTurnPlan: () => makeEl("div"),
      legacySentDisplayTurn: () => false, orderClaudeHistoryTurns: ids => ids,
      isKnownUnloadedHistoryTurn: () => false, currentClaudeHistoryOrder: () => [],
      claudeHistoryCursor: () => null, mergeLiveText: (_s, l) => l,
      normalizeDisplayedUserMessage: v => v, normalizeDisplayedTurnItems: v => v,
      completedItem: () => false,
    }),
    "features/session/instances.js": () => ({
      sessionInstances: [], sessionInstanceRequest: null,
      setSessionInstances: noop, setSessionInstanceRequest: noop,
      sessionTypes: [], setSessionTypes: noop,
      availableSessionInstances: () => [], installedSessionInstances: () => [],
      conversationInstanceId: () => "codex:local", activeInstanceId: () => "codex:local",
      threadInstanceConfirmed: () => true, sessionInstanceEnabled: () => true,
      enabledInstanceIds: () => ["codex:local"], migrateSessionInstances: p => p,
      reportClaudeRecapDefaults: noop, newChatBackendOptions: () => [],
      threadLocation: () => "", creationLocationText: () => "",
    }),
    "features/composer/metrics.js": () => ({
      contextUsageTip: null, composerMetricsState: null, setComposerMetricsState: noop,
      composerMetricsNumber: () => null, composerMetricsHasTurn: () => false,
      composerRequestDuration: () => null, composerRequestDurationDetail: () => null,
      normalizeComposerMetrics: () => null, composerMetricsCompact: () => "",
      composerMetricsDuration: () => "", composerMetricsCacheCountdown: () => "",
      composerMetricNumber: () => null, composerMetricsContext: () => null,
      resetComposerMetrics: noop, fitComposerMetrics: noop,
      composerMetricsLatestTurn: () => null, composerMetricsTurnTimings: () => null,
      composerMetricsTurnDuration: () => null, composerMetricsDetail: () => null,
      composerMetricsTimingSummary: () => "", renderComposerMetrics: noop,
      tokenCount: v => String(v ?? ""), contextUsage: () => null,
      closeContextUsageTip: noop, fitContextUsageTip: noop,
      updateContextUsageFor: noop, updateContextUsage: noop,
      mountContextUsageFor: noop, mountContextUsage: noop, compactUsageDescription: () => "",
    }),
    "features/composer/file-mentions.js": () => ({
      MAX_FILE_MENTIONS: 32, normalizeFileMentionPath: v => String(v || ""),
      parseFileMentionPath: v => ({ path: String(v || ""), isDir: false }),
      normalizeAbsoluteFileMentionPath: v => String(v || ""),
      fileMentionDisplayKey: p => String(p || ""), formatFileMentionToken: p => `@${p}`,
      extractInlineFileMentionPaths: () => [], computeFileMentionDisplayMap: () => new Map(),
      normalizeFileMentionEntry: e => e, serializeFileMentionDraftEntry: e => e,
      sameFileMentionsList: () => true, isMentionOwnedByInlineFileMentions: () => false,
    }),
    "features/appearance/theme.js": () => ({
      appearance: {}, setAppearance: noop, defaultAppearance: () => ({}), readAppearance: () => ({}),
      localAppearance: v => v || {}, legacySharedAppearance: () => ({}),
      systemAppearanceTheme: () => "dark", currentFileReadingFontSize: () => 13,
      currentAutomaticThemeLightLux: () => 10, ambientLightStatus: { supported: false, lux: null },
      setAmbientLightStatus: noop, syncAppearanceThemeControls: null, setSyncAppearanceThemeControls: noop,
      remoteBackground: { dataUrl: "", name: "" }, setRemoteBackground: noop,
      hasKnownCustomRemoteBackground: () => false, rememberCustomRemoteBackgroundPresence: noop,
      clearThemeDiagnosticTimers: noop, observeThemeLight: noop,
    }),
    "features/conversation/pending-state.js": () => ({
      validSkillSelection: () => true, validQueuedImageSources: () => true,
      pending: null, setPending: noop, pendingSendRequest: null, setPendingSendRequest: noop,
      reportMutationError: noop, acceptedSendItem: () => null,
      confirmPendingSend: asyncNoop, sendNotDelivered: asyncNoop,
    }),
    "features/session/thread-display.js": () => ({
      syncRelatedModelDisplay: noop, rememberThreadDisplay: noop,
      rememberBackgroundThreadDisplay: noop, prefetchReadViews: asyncNoop, restoreReadViews: asyncNoop,
    }),
    "features/shell-state.js": () => ({
      announceAppReady: noop, messagesResizeObserver: null, setMessagesResizeObserver: noop,
      messagesWidthAnchor: null, setMessagesWidthAnchor: noop,
      composerScroll: null, setComposerScroll: noop, taskPlanScroll: null, setTaskPlanScroll: noop,
      desktopSidebarOpen: true, sidebarLayoutCleanup: null, closeMobileSidebar: noop,
      setDesktopSidebarOpen: noop, setSidebarLayoutCleanup: noop, setCloseMobileSidebar: noop,
      sessionTools: null, setSessionTools: noop, sessionMenu: null, syncRelatedSidebarLayout: null,
      setSyncRelatedSidebarLayout: noop, setSessionMenu: noop, workspaceOpenIn: null, setWorkspaceOpenIn: noop,
    }),
    "features/composer/send-state.js": () => ({
      threadOwnershipRetry: null, setThreadOwnershipRetry: noop,
      sending: null, setSending: noop, sendSyncSatisfied: () => false,
      composerDiagnosticState: "", setComposerDiagnosticState: noop,
      claudeGiveUpDelayMs: 180000, pendingFeedbackTimer: null, setPendingFeedbackTimer: noop,
      pendingFeedbackReady: r => Boolean(r && r.state === "unknown" || r?.receiptState === "unknown"),
      clearPendingFeedbackTimer: noop, queuedEditHasOriginalImages: () => false,
      prepareClaudeProjectCreation: asyncNoop,
    }),
    "core/overlay-coordinator.js": () => ({
      WORKSPACE_READER_SELECTOR: ".workspace-reader",
      eventPathNodes: () => [], pathContainsNode: () => false, pathMatchesSelector: () => false,
      resolveOverlayOwnerPaneId: () => null, resolvePaneFromEvent: () => null,
      registerOverlay: noop, unregisterOverlay: noop,
      dismissOverlaysOutside: noop, dismissUnfocusedOverlays: noop,
      closeOverlaysForOwner: noop, handleOverlayEscape: () => false,
      getOpenOverlaySnapshot: () => [],
    }),
    "features/approval-deck.js": () => ({
      closeApprovalDeckOverlays: noop, closeAllApprovalDeckOverlays: noop,
      restoreAllComposerFocusApprovalDecks: noop,
      cancelQuestionAutoAdvance: noop, cancelAllQuestionAutoAdvance: noop,
      getApprovalPanelMode: () => "expanded", hasActiveApprovalRequests: () => false,
      expandComposerForApprovalEditing: noop, setApprovalPanelMode: noop,
      collectExistingApprovalCards: () => new Map(), resetApprovalPanelState: noop,
      applyCompactApprovalDeck: (root, cards) => { root?.replaceChildren?.(...cards); },
    }),
    "features/approval-state.js": () => ({
      setApprovalSignature: noop, disconnectApprovalResizeObserver: noop,
      blockingRequestStates: new Map(), approvalReplies: new Map(), approvalDrafts: new Map(),
      questionDrafts: new Map(), questionReplyReceipts: new Map(), questionReceiptChecks: new Map(),
      restoreQuestionReceipts: noop, blockingRequestState: () => ({ epoch: 0, sourceVersion: 0, generation: 0 }),
      requestsSnapshotIsVersioned: () => false, replaceBlockingRequests: noop,
      approvalReplyKey: (id, r) => `${id}:${r?.id || ""}`, blockingApprovalIdentity: () => "",
      blockingApprovalDraftKey: () => "", blockingApprovalDraft: () => null,
      replaceAsyncQuestions: noop, setQuestionReceipt: noop,
      renderCommandApproval: noop, observeApprovalCommands: noop,
      mcpToolApprovalPresentation: () => ({}), renderMcpToolApproval: noop,
      updateBlockingApprovalControls: noop,
    }),
    "features/conversation/compaction.js": () => ({
      compactionVersion: 0, compactions: new Map(),
      restoreCompactions: noop, normalizeCompaction: v => v,
      currentCompaction: () => ({ state: "idle" }), compactionLocked: () => false,
      compactionInProgress: () => false, compactionQueueSendReason: () => "",
      persistCompactions: noop, reconcileCompaction: noop, renderCompactionBanner: noop,
      checkPendingCompactionReceipt: noop, resolveCompactionReceipt: asyncNoop,
      compactionModelChoice: () => null, compactContextForThread: asyncNoop,
      receiveCompactionLifecycle: noop, manuallyUnlockCompaction: asyncNoop,
    }),
    "features/sidebar/deletion-state.js": () => ({
      threadDeletions: new Map(), threadDeletionChecks: new Set(), threadDeletionPollTimers: new Map(),
      threadDeletionStorageKey: "elves-thread-deletions", restoreThreadDeletions: noop,
      threadDeletionKey: id => id, threadDeleted: () => false, threadDeletionLocked: () => false,
      setThreadDeletion: noop, filterDeletedSidebar: v => v,
      clearThreadDeletionPoll: noop, clearAllThreadDeletionPolls: noop,
    }),
    "features/sidebar/list-state.js": () => ({
      collapsed: new Set(), search: "", setSearch: noop, sidebarVersion: 0, setSidebarVersion: noop,
      projectVisibleThreadCounts: new Map(), collapsedSidebarSections: new Set(),
      recentLimit: 40, setRecentLimit: noop,
      sidebarReadRefreshSuppressions: new Set(), sidebarDeferredReadRefreshIds: new Set(),
      sidebarClearableRetryState: { timer: null, attempts: 0 }, cancelSidebarClearableRetry: noop,
      sidebarPriorityRefreshSuppressions: new Map(), sidebarFilterDeviceId: null, setSidebarFilterDeviceId: noop,
      sidebarRequest: null, setSidebarRequest: noop, mergeIncompleteSidebar: (_p, c) => c,
      applySidebarThreadOwnership: noop, BILLING_EXCLUSION_PHRASES: [], RATE_LIMIT_SIGNAL_PHRASES: [],
      normalizeRateLimitText: v => String(v || ""), normalizeTurnOutcome: v => v,
      applySidebarThreadOutcome: noop, applySidebarThreadStarted: noop, applySidebarThreadStatus: noop,
      applySidebarThreadReadState: noop, applySidebarThreadTitle: () => false,
      applySidebarThreadBackgroundTasks: noop, sidebarSideActiveQueues: new Map(),
      sidebarActiveQueueFromSnapshot: () => null, applySidebarThreadQueue: noop,
      clientUnreadBadgeTimer: null, clientUnreadBadgeRequest: null,
      setClientUnreadBadgeTimer: noop, setClientUnreadBadgeRequest: noop,
      sidebarThreadActive: () => false, clientUnreadThreadCount: () => 0,
      sidebarTimestamp: () => 0, sidebarUpdatedAt: () => 0, sidebarRecentDateGroups: () => [],
      markSidebarThreadReadLocally: noop, sidebarAttentionState: () => "idle",
      sidebarScheduledLabel: () => "", sidebarWaitingLabel: () => "",
    }),
    "features/conversation/receipt-context.js": () => ({
      receiptSurfaceForLocation: () => "web", receiptSurface: "web",
      receiptStorageKey: "elves-pending", goalReceiptStorageKey: "elves-goal-composer-recoveries",
      clearStoredReceipts: noop, receiptBelongsHere: () => true,
      receiptOwnerKey: () => "main", receiptInView: () => true,
      captureReceiptOwner: () => ({}), receiptNotice: noop,
      receiptActivityForPayload: () => null, receiptActivityForThread: () => null,
      syncReceiptActivity: noop, syncReceiptNotices: noop,
      beginReceiptActivity: noop, clearReceiptActivity: noop,
    }),
    "features/conversation/live-store.js": () => ({
      currentLiveThreadLimit: () => 4, isFingerprintItemCompleted: () => false,
      cloneTurnShallow: t => t, cloneTurnsMap: m => new Map(m),
      isLiveStoreActive: () => false, touchLiveThreadStore: noop, pruneLiveThreadStores: noop,
      getLiveThreadStore: () => null, putLiveThreadStore: noop, takeLiveThreadView: () => null,
      markLiveThreadStale: noop, removeLiveThreadStore: noop, clearLiveThreadStores: noop,
      liveThreadStoreCount: () => 0, liveThreadMatchesFingerprint: () => false,
      preserveUnchangedHistoryItems: (_p, items) => items,
    }),
    "features/conversation/session-model.js": () => ({
      getSessionSubscriberErrors: () => [], clearSessionSubscriberErrors: noop,
      createSessionLifecycleState: () => ({ availability: "active" }),
      isEphemeralSideSession: () => false, resolveAvailabilityFromThread: () => "active",
      isSessionMissing: () => false, isSessionMissingChecking: () => false,
      isSessionExpired: () => false, isSessionClosed: () => false,
      isSessionHardEnded: () => false, isSessionEnded: () => false,
      canSessionAcceptEvents: () => true, canSessionReadHistory: () => true,
      isSessionReadOnlyByLifecycle: () => false, resolveSessionBodyPlaceholder: () => "",
      resolveSessionComposerMode: () => "normal", applySideIdleReleasedToThread: t => t,
      reduceSessionLifecycle: c => c, acquireSessionLease: noop, releaseSessionLease: noop,
      getSessionLeaseCount: () => 0, getSessionLeaseOwners: () => [],
      isMissingThreadErrorForSession: () => false, mergeThreadMetaEvent: t => t,
      isVersionedQueueSnapshot: () => false, evaluateQueueSnapshot: () => ({ accept: true }),
      hasRicherQueueAttachments: () => false, hasRicherQueueEditAttachments: () => false,
      isQueueMessageUnconfirmed: () => false, sameVisibleQueueMessages: () => true,
      sameVisibleQueueEdits: () => true, reconcileThreadReadSnapshot: l => l,
      stripLiveThreadFields: t => t, subscribeSessionStore: () => noop,
      publishSessionStoreUpdate: noop,
    }),
    "ui/mobile-screen.js": () => ({
      PANEL_EXIT_RATIO: 0.35, PANEL_EXIT_MIN_DURATION_MS: 120,
      MOBILE_SCREEN_ENTER_DURATION_MS: 200, MOBILE_SCREEN_EXIT_DURATION_MS: 180,
      MOBILE_SCREEN_DURATION_MS: 200, MOBILE_SCREEN_FALLBACK_MS: 320, MOBILE_SCREEN_ENTER_FALLBACK_MS: 320,
      MOBILE_SCREEN_VISIBLE_CLASS: "mobile-screen-visible", MOBILE_SCREEN_ROUTE_KEYS: [],
      clearMobileScreenRoutes: s => ({ ...(s && typeof s === "object" ? s : {}) }),
      stripRelatedReturnToParent: s => s,
      acquireWorkspaceInertLock: () => noop, releaseWorkspaceInertLock: noop,
      cancelMobileScreenExit: noop, enterMobileScreen: noop,
      exitMobileScreen: (panel, opts = {}) => { if (opts.remove) panel?.remove?.(); opts.onFinish?.(); return { active: false }; },
      hasTopModalOrPopup: () => false, restoreMobileScreenFocus: noop, trapMobileScreenTabFocus: () => noop,
    }),
    "session-files.js": () => ({
      displayWorkspacePath: v => String(v || ""), displayWorkspaceName: v => String(v || ""),
      workspaceBranchLabel: () => "", setWorkspaceBranch: asyncNoop,
      createWorkspaceBranch: asyncNoop, createWorkspaceRepository: asyncNoop,
      createWorkspaceLocation: asyncNoop, validRichFilePreview: () => false,
      compactSpreadsheetWidths: v => v, renderRichFilePreview: () => makeEl("div"),
      mountPreviewControlsScroll: noop, mountSessionFiles: () => ({ dispose: noop }),
    }),
    "features/settings/shared-state.js": () => ({
      defaultSharedSettings: () => ({}),
      sharedSettingsState: {},
      subscribeSharedSettings: () => noop,
      notifySharedSettings: noop,
      sharedSettingsWritable: () => true,
    }),
    "features/composer/drafts.js": () => ({
      drafts: new Map(), skillDrafts: new Map(), fileMentionDrafts: new Map(),
      inlineQuoteDrafts: new Map(), attachmentDrafts: new Map(), quoteDrafts: new Map(),
      goalDrafts: new Map(), scheduledAtDrafts: new Map(), scheduledMessageDrafts: new Map(),
      queueAnchorDrafts: new Map(), normalizeQueueInsertBeforeIds: v => v || [],
      sameQueueInsertBeforeIds: () => true, draftWrites: new Map(), failedInputRecoveries: new Map(),
      recoveryGeneration: 0, recoveryScope: null, draftStorageError: "", setRecoveryGeneration: noop, setRecoveryScope: noop,
      submittedDrafts: new Map(), NEW_DRAFT_KEY: "$new",
      isNewDraftKey: k => k === "$new", newDraftKey: () => "$new",
      validFileMentionSelection: () => true, validInlineQuoteSelection: () => true,
      snapshotDraft: () => ({ text: "" }), draftKey: () => "main", storedDraft: () => null,
      draftKeyBackend: () => "codex", storeDraft: noop, deleteDraft: noop,
      inputDraftEmpty: () => true, threadHasUnsentDraft: () => false,
      persistInputDraft: noop, restoreSmallInputRecoveries: noop, smallInputStorageRecord: v => v,
      persistSmallInputRecoveries: noop, ordinaryInputRecord: v => v, rememberDraft: noop,
      persistQueuedEditDraft: noop, persistQueuedEdits: noop, rememberQueuedMessageEdit: noop,
      matchingDraft: () => false,
    }),
    "features/composer/model-identity.js": () => ({
      modelForId: () => null, modelIdentityMatches: () => false,
    }),
    "features/messages/message-edit.js": () => ({
      editingMessage: null, setEditingMessage: noop,
      registerTranscriptPersistCanceler: noop, registerMessageEditRecovery: noop,
      abortIdleMessageEdit: noop, noteLocalMessageEditStarted: noop,
      noteLocalEditReverted: noop, noteLocalMessageEditFailed: noop,
      clearCompletedLocalEditReverts: noop, settleLocalEditRevertAfterApply: noop,
      consumeLocalEditRevertEcho: () => false, markMessageEditApplied: noop,
      isMessageEditApplied: () => false, isLocalMessageEditInFlight: () => false,
      prepareHistoryPageEditHandoff: noop, applyAcceptedMessageEdit: noop,
      beginMessageEdit: noop, cancelMessageEdit: noop, applyMessageEditProgress: noop,
      updateMessageEditor: noop, messageEditor: () => null,
      applyAgyOnboardingFailure: noop, queuedEditSubmittingAction: () => null,
    }),
    "features/session/related.js": () => ({
      relatedViewForThread: () => null, syncRelatedSessionLayout: noop,
      finishRelatedSessionExit: noop, prepareRelatedSessionExit: () => null,
      animateRelatedSessionExit: noop, applyRelatedThreadMetadata: noop,
      rememberTransientHistory: noop, handleTransientHistoryPop: () => false,
      scheduleRelatedSessionCheck: noop, isMissingThreadError: () => false,
      sideThreadExpired: () => false, clearMissingThreadSelection: noop,
      resetRelatedSessions: noop, loadRelatedThreads: asyncNoop, adoptRelatedMenu: noop,
      retireNativeSideThreads: noop, openRelatedThread: asyncNoop, returnToParentSession: asyncNoop,
      createDesktopSideThread: asyncNoop, handleSideThreadShortcut: () => false,
      showSideCreation: noop, updateSideCreationStatus: noop, dismissSideCreation: noop,
      requestSideCreationBack: noop, ownsRelatedOperation: () => true,
      restoreRelatedOperations: noop, scheduleRelatedOperationCheck: noop,
      runRelatedOperation: asyncNoop, renderRelatedOperationStatus: noop,
    }),
    "diagnostics.js": () => ({
      configureAndroidDiagnostics: noop, diagnosticLocation: () => ({}),
      exportAndroidDiagnostics: asyncNoop, newDiagnosticRequestId: () => "diag-1",
      receiveDiagnosticRequest: noop, recordDiagnostic: noop,
      sendAndroidDiagnostics: asyncNoop, setDiagnosticSink: noop,
      traceDiagnosticRequest: () => ({ response: noop, finish: noop }),
    }),
    "channels.js": () => ({ ...base["channels.js"] }),
    "features/approval-requests.js": () => ({
      applyBlockingRequestsSnapshot: noop, mergeBlockingRequestsRead: noop,
      syncAsyncQuestionsInBlockingState: noop, invalidateBlockingRequests: noop,
      submitBlockingRequest: asyncNoop, recoverQuestionReceipts: asyncNoop,
      submitAsyncQuestion: asyncNoop,
    }),
    "features/composer/composer.js": () => ({
      syncPendingFeedbackTimer: noop, updateComposer: noop,
      buildMainComposerGuardSnapshot: () => ({}), evaluateMainComposerGuards: () => ({}),
      canScheduleMainComposerMessage: () => true, canSendMainComposerMessage: () => true,
      canStartMainComposerGoal: () => true, mountComposerScroll: noop, syncComposerMetrics: noop,
    }),
    "features/composer/creation-state.js": () => ({
      newChatModels: new Map(), codexCreationDefaultsState: null, setCodexCreationDefaultsState: noop,
      creationProject: "", setCreationProject: noop, creationBackend: "codex", assignCreationBackend: noop,
      creationInstanceId: "codex:local", setCreationInstanceId: noop,
      creationBranchRead: null, creationBranchSnapshot: null,
      setCreationBranchRead: noop, setCreationBranchSnapshot: noop,
      newChatProjectOptions: () => [], syncNewChatProjectPicker: noop, resetNewChatBranch: noop,
    }),
    "features/composer/draft-restore.js": () => ({
      clearPrivateInputs: noop, restorePrivateInputs: asyncNoop, recoverFailedInput: noop,
      restoreDraft: noop, restoreQueuedMessageEdit: noop, clearSubmittedDraft: noop,
    }),
    "format.js": () => ({
      formatTokenCount: v => String(v ?? "—"),
      formatExactTokenCount: v => String(v ?? "—"),
      formatDuration: v => String(v ?? ""),
      formatDurationMs: v => String(v ?? ""),
      formatQuotaResetCompact: () => "",
      formatQuotaResetDetailed: () => "",
      formatDateTime: () => "",
      formatDate: () => "",
      formatTimeOnly: () => "",
      formatDateTimeLocalInput: () => "",
      formatResponsiveDateTimeParts: () => ({ date: "", time: "" }),
      formatScheduledTime: () => "",
      formatMessageTimestamp: () => "",
    }),
    "features/composer/model-catalog.js": () => ({
      modelContext: () => ({ backend: "codex", instanceId: "codex:local", projectId: "" }),
      modelContextKey: () => "codex:local", syncBackendModels: noop,
      readModelCatalogForInstance: () => null, claudePendingSetting: () => null,
      rememberRemoteFastPreference: noop, reconcileRemoteFastPreference: value => value,
      modelForId: () => null, modelIdentityMatches: () => false,
    }),
    "features/composer/model-choice.js": () => ({
      currentModelId: () => "", currentModel: () => null, currentEffort: () => "", remoteFastKey: () => "",
    }),
    "features/composer/new-chat.js": () => ({
      changeCreationProject: noop, changeCreationBackend: noop,
      setCreationBackend: noop, resetComposerOptions: noop,
    }),
    "features/composer/scheduled-message.js": () => ({
      scheduledMessagesSupported: () => false, evaluateMainScheduleGuard: () => ({ ok: false }),
      getScheduledMessageDialog: () => null, openScheduledMessagePicker: noop,
      openScheduledMessageEditor: noop, applyScheduledMessageWithdrawal: noop,
      submitScheduledMessage: asyncNoop, cancelScheduledMessage: asyncNoop,
      retireScheduledMessageRead: noop, reloadScheduledMessages: asyncNoop, renderScheduledMessages: noop,
    }),
    "features/composer/skills.js": () => ({
      subscribeSkillCatalog: () => noop, scheduleCatalogRefresh: noop, refreshCachedCatalogs: noop,
      loadSkillChoices: asyncNoop, loadPaneSkillChoices: asyncNoop, refreshSkillCatalog: noop,
      syncBackendSkills: noop, syncPaneSkills: noop, ensureAntigravityCommandCatalog: asyncNoop,
    }),
    "features/conversation/event-sync.js": () => ({
      pendingPassiveReadThreadId: null, pendingOpenReadVersion: null,
      setPendingPassiveReadThreadId: noop,
      setPendingOpenReadVersion: noop, resetNotifiedPassiveState: noop,
      scheduleReload: noop, scheduleSidebarRefresh: noop,
    }),
    "features/conversation/history.js": () => ({
      loadHistory: asyncNoop, applyHistoryPageToState: noop, retireNativeHistoryTurns: noop,
      pruneCachedHistory: noop, mergeHistoryTurn: noop, reloadThread: asyncNoop,
      retireMissingEphemeralTranscript: noop, historyPlaceholder: () => "",
      scheduleHistoryLoad: noop, createMainSessionPanelCallbacks: () => ({}),
    }),
    "features/conversation/history-view.js": () => ({
      scheduleMessages: noop, scheduleStreamItemUpdate: noop, scheduleStreamItemUpdateFor: noop,
      flushStreamingTick: noop, flushStreamingTickFor: noop, flushPendingStreamItemsFor: noop,
      syncMessagesEmptyState: noop, renderMessages: noop, restoreTranscript: noop,
    }),
    "features/conversation/receipt-registry.js": () => ({
      allReceipts: () => [], receiptById: () => null, receiptForPayload: () => null,
      reserveReceipt: () => null, syncReceiptView: noop, syncReceiptSelection: noop,
      installReceipt: noop, removeReceipt: noop, retryReceipt: asyncNoop,
      stopReceiptChecks: noop, clearReceiptRegistry: noop,
    }),
    "features/conversation/selection-state.js": () => ({
      selectionController: null, setSelectionController: noop,
      suppressAutomaticNewChat: false, setSuppressAutomaticNewChat: noop,
      relatedReturnTranscript: null, setRelatedReturnTranscript: noop,
      relatedSelectionVersion: 0, setRelatedSelectionVersion: noop,
      selectedThreadProjectId: () => "", syncThreadHash: noop, syncNewChatHash: noop,
      welcomeNode: () => makeEl("div"),
    }),
    "features/conversation/stream-pacer.js": () => ({
      prefersReducedMotion: () => true, installStreamPacer: noop, setStreamPacerTickHandler: noop,
      registerStreamPacerListener: noop, unregisterStreamPacerListener: noop,
      seedStreamPacerFromTurns: noop, syncStreamText: noop, feedStreamText: noop,
      flushStreamPacer: noop, flushMainStreamPacer: noop, clearStreamPacer: noop,
      dropStreamPacerKey: noop, pruneStreamPacer: noop, streamPacerRenderState: () => null,
      stepStreamPacerForTest: noop,
    }),
    "features/conversation/transcript.js": () => ({
      resetMessages: noop, flushPendingTranscriptPersists: asyncNoop,
      cancelPendingTranscriptPersist: noop, rememberTranscript: noop,
    }),
    "features/conversation/transcript-events.js": () => ({
      replaceTranscriptEvents: noop, mergeTranscriptEventEntry: noop, mergeTranscriptEvents: noop,
      compactionAfterTurn: () => null, enrichTurnTranscriptEvents: v => v,
      refreshTranscriptEvents: noop, mergeRemoteImageProjection: (p, i) => ({ ...p, ...i }),
      mergeItemProjection: (p, i) => ({ ...p, ...i }),
      storedTranscriptEventTypes: new Set(), transcriptEventTypes: new Set(),
    }),
    "features/messages/activity-state.js": () => ({
      renderedActivities: new Map(), registerActivityMap: noop, unregisterActivityMap: noop,
      finalMessageIndex: () => -1, claudeTurnAwaitingStart: () => false,
      activityPresentation: () => ({}), updateActivitySummary: noop,
      WORK_SUMMARY_MIN_DWELL_MS: 0, WORK_SUMMARY_IDLE_GAP_MS: 0,
      flushCommandGroupTransitions: noop, stopActivityTimer: noop, syncActivityTimer: noop,
      workGroupSummary: () => "", revealActivityItem: noop,
    }),
    "features/messages/item-presentation.js": () => ({
      transcriptModelName: m => m, renderTranscriptEventLine: () => makeEl("div"),
      renderTranscriptEvent: () => makeEl("div"), claudeToolPresentation: () => ({}),
      antigravityToolPresentation: () => ({}), genericToolPresentation: () => ({}),
      reasoningPreviewText: () => "", reconcileChildren: noop,
    }),
    "features/messages/media.js": () => ({
      messageImage: () => makeEl("img"), resolvePendingFileReferencesInRoot: noop,
      setMarkdown: noop, installMarkdownRefresh: noop,
      renderImageViewGroup: () => makeEl("div"), renderImageViewItem: () => makeEl("div"),
    }),
    "features/messages/media-state.js": () => ({
      messageImageMediaReads: new WeakMap(), messageImageRefreshes: new Map(),
      abortMessageImageRefreshes: noop,
      messageImageReadSequence: 0, setMessageImageReadSequence: noop,
      markdownRenderVersion: 0, setMarkdownRenderVersion: noop, openImagePreview: noop,
      messageImageOwner: () => "", currentMessageImageOwner: () => "",
      itemMediaReadVersion: () => 0, remoteImagesMediaVersion: () => 0,
      assetMediaReadVersion: () => 0, scheduleMermaidBlocks: noop,
    }),
    "features/messages/user-content.js": () => ({
      readMarkRequests: new Map(), textContent: () => "", userDisplayContent: () => "",
      messageEditText: () => "", messageCopyText: () => "", userMessageHasSkills: () => false,
      userMessageSkillOptions: () => [], loadMessageSkillChoices: async () => [],
      markVisibleThreadRead: asyncNoop,
    }),
    "features/queue/queue.js": () => ({
      queueDisplayMessages: () => [], applyQueueReorderResult: noop, finishQueueDrag: noop,
      reconcileQueuedEditRecovery: noop, applyQueueSnapshot: noop, applyQueueRead: noop,
      reloadQueue: asyncNoop, applyQueuedSendResult: noop, isQueuedSendResult: () => false,
      confirmQueuedSteerDisplay: noop, renderQueueArea: noop,
    }),
    "features/queue/queued-edit.js": () => ({
      buildDraftFromQueuedPayload: () => ({ text: "" }), mergeOrdinaryDrafts: (a, b) => b || a,
      applyWithdrawnQueuedMessageDraft: noop, restoreUnfinishedQueuedMessageEdit: noop,
      beginQueuedMessageEdit: asyncNoop, finishQueuedMessageEdit: asyncNoop,
      completeQueuedEditAction: noop, submitQueuedMessageEdit: asyncNoop,
      undoQueuedMessageEdit: asyncNoop, maybeEditLastQueuedMessageFromKeydown: () => false,
    }),
    "features/queue/sent-display.js": () => ({
      sentMessageDisplays: new Map(), retiredSendPayloads: new Set(),
      rememberSendDisplay: noop, clearSentMessageDisplays: noop, settleSentMessageDisplays: noop,
      sentMessageDisplayFor: () => null, confirmSendDisplay: noop,
      confirmedSendDisplayFor: () => null, reconcileSentMessageDisplays: () => false,
      reconcileConfirmedInputOrder: v => v, withSentMessageDisplays: v => v, finishSendDisplay: noop,
    }),
    "features/quotes/render.js": () => ({
      closeQuotePreviewPopover: noop, locateQuoteTarget: noop, openQuotePreviewPopover: noop,
      renderComposerQuotesBar: noop, renderMessageQuotesBar: noop,
    }),
    "features/quotes/toolbar.js": () => ({
      hideMobileScreenDock: noop, syncMobileQuoteDock: noop, notifyQuoteAdded: noop,
      applyCandidateQuote: noop, resolveContextMenuQuoteAction: () => null,
      dismissQuoteSelectionOverlays: noop, installQuoteSelectionController: noop,
    }),
    "features/session/connection.js": () => ({
      readConnectionSession: async () => null, syncConnectionState: async () => true,
      refreshConnectedSession: asyncNoop, setConnection: noop,
      CONNECTION_FLUCTUATION_GRACE_MS: 6000, CONNECTION_OFFLINE_GRACE_MS: 30000,
      clearConnectionGrace: noop, syncConnectionForActiveBackend: noop,
      beginConnectionGrace: () => false, installChannelConfigurationObserver: noop,
    }),
    "features/session/login.js": () => ({
      showLogin: noop, requireAuthentication: noop,
      showConnectionRecovery: noop, handleInitialConnectionError: noop,
    }),
    "features/session/side-panel.js": () => ({
      applyWorkspaceWindowMode: noop, installSessionWindowTitleSync: noop,
      requestSideComposerFocus: noop, syncRequestedSideInput: noop,
      installSidePanelMessageListener: noop, syncSideThreadPresence: noop,
      syncPaneSidePresence: noop, releasePaneSidePresence: noop,
    }),
    "features/sidebar/list.js": () => ({
      threadMenuOptions: () => [], projectMenuOptions: () => [], syncClientUnreadBadge: noop,
      stopClientUnreadBadgePolling: noop, startClientUnreadBadgePolling: noop,
      loadSidebar: asyncNoop, installSidebarPrioritySortSync: noop,
      isRecentPriorityPendingState: () => false, reconcileRecentPriorityStatusState: noop,
      recentPriorityMenuOptions: () => [], renderSidebar: noop, flushDeferredSidebarRender: noop,
    }),
    "core/stores.js": () => ({
      recoveryStore: { observe: async () => null, put: asyncNoop, remove: asyncNoop },
      transcriptCache: { get: () => null, put: noop, remove: noop },
      readCache: { activate: asyncNoop, get: async () => null, put: asyncNoop, remove: asyncNoop },
    }),
    "features/notifications.js": () => ({
      pendingNotificationOpen: null, setPendingNotificationOpen: noop,
      drainPendingNotificationOpen: noop, installNotificationOpenListener: noop,
    }),
    "features/composer/scheduled-state.js": () => ({
      setSelectedScheduledAt: noop, scheduledTimeLabel: () => "",
    }),
    "features/session/connection-state.js": () => ({
      initialAuthenticationRequired: false, restoreAuthenticationRequirement: noop,
      setAuthenticationRequired: noop, remoteLoginClientId: "client-1",
      loginPageCleanup: null, setLoginPageCleanup: noop, connectionErrorMessage: "",
      sessionRequest: null, setSessionRequest: noop, connectionPollVersion: 0, setConnectionPollVersion: noop,
      sessionRecoveryReads: new WeakMap(), connectionCycleVersion: 0, setConnectionCycleVersion: noop,
      connectionRtt: null, setConnectionRtt: noop, connectionLatencyVersion: 0, setConnectionLatencyVersion: noop,
      connectionLatencyFloor: 0, setConnectionLatencyFloor: noop,
      connectionRouteSignature: "", setConnectionRouteSignature: noop,
      connectionLatencyRefresh: null, setConnectionLatencyRefresh: noop,
      channelRtts: new Map(), connectionRttDescription: () => "", cancelConnectionProbe: noop,
      currentChannelMeasurements: () => [], markMessageChannelUnavailable: noop,
      renderConnectionIndicator: noop, stream: null, setStream: noop,
      connectionReconnecting: false, setConnectionReconnecting: noop,
      connectionOfflineGraceTimer: null, setConnectionOfflineGraceTimer: noop,
      connectionGraceDeadline: 0, setConnectionGraceDeadline: noop,
      connectionGraceExpireHandler: null, setConnectionGraceExpireHandler: noop,
      connectionFastProbeTimer: null, setConnectionFastProbeTimer: noop,
      connectionFastProbeStep: 0, setConnectionFastProbeStep: noop,
      connectionOfflinePending: false, setConnectionOfflinePending: noop,
      foregroundReadsRetired: false, setForegroundReadsRetired: noop,
      connectionWasReconnectingBeforeHide: false, setConnectionWasReconnectingBeforeHide: noop,
      networkAuthority: null, setPendingNetworkProbeCancel: noop, cancelPendingNetworkProbeTimer: noop,
      isNativeAuthorityProtected: () => false, syncNativeHoldOverride: noop,
      isNetworkOnline: () => true, setNetworkAuthority: noop, clearNetworkAuthority: noop,
      noteHttpNetworkReachable: noop, sidebarTimer: null, setSidebarTimer: noop,
      refreshTimer: null, setRefreshTimer: noop, streamRetry: null, setStreamRetry: noop,
      streamBackoff: 1000, setStreamBackoff: noop,
      connectionPollPending: false, setConnectionPollPending: noop,
      connectionRecoveryRequest: null, setConnectionRecoveryRequest: noop,
      recoveryErrorSilenceDepth: 0, connecting: false, setConnecting: noop,
      setRefreshRequest: noop, foregroundReadGeneration: 0, setForegroundReadGeneration: noop,
      withRecoveryErrorSilence: fn => fn(), refreshAll: asyncNoop, recordRuntimeDiagnostic: noop,
    }),
    "features/session/related-state.js": () => ({
      relatedSessionView: null, setRelatedSessionView: noop,
      relatedBackPending: false, setRelatedBackPending: noop,
      relatedExitTransition: null, setRelatedExitTransition: noop,
      sideCreationView: null, setSideCreationView: noop,
      relatedMenuTimer: null, relatedOperationTimer: null, relatedSessionCheckTimer: null,
      setRelatedOperationTimer: noop, setRelatedSessionCheckTimer: noop, setRelatedMenuTimer: noop,
      transientHistoryView: null, restoringTransientHistory: null,
      setTransientHistoryView: noop, setRestoringTransientHistory: noop,
      relatedThreadViews: new Map(), relatedThreadOperations: new Map(),
      threadSubagentCapabilities: new Map(), threadSideCapabilities: new Map(),
      syncRelatedMenuCapabilities: noop,
      relatedHistoryKey: "elvesRelatedSession", relatedOperationStorageKey: "elves-related-operations",
      sideCreationHistoryKey: "elvesSideCreation", conversationHistoryKey: "elvesConversationPosition",
      relatedNavigationOwner: "test-owner",
      syncSideThreadUnread: noop, sessionMenuIsOpen: () => false,
      conversationHistoryPosition: s => s?.elvesConversationPosition ?? 0,
      stopRelatedSessionTimers: noop, persistRelatedOperations: noop,
      relatedOperationKey: r => r?.id || "",
      rememberRelatedView: (id, kind, parent, title, extra) => ({ threadId: id, kind, parentThreadId: parent, title, ...extra }),
      clearRelatedThreadViews: noop,
    }),
    "features/session/thread-cache.js": () => ({
      threadDisplays: new Map(), readScope: null, readGeneration: 0, readingPositionTimer: null,
      setReadScope: noop, setReadGeneration: noop,
      threadEphemeralState: () => false, discardPersistentThreadDisplay: noop,
      persistentThreadDisplayAllowed: () => true, cacheDisplayData: noop,
      threadDisplayKey: id => id, currentThreadDisplay: () => null,
      workspaceViewCache: { get: () => null, set: noop, delete: noop, clear: noop },
      relatedMenuCache: { get: () => null, set: noop, delete: noop, clear: noop },
      validModelCatalogSnapshot: () => false, normalizeCachedModelCatalog: v => v,
      modelCatalogCacheKey: k => k, hasPersistentModelCatalogReader: () => false,
      captureModelCatalogRestoreState: () => ({}), restoreCachedModelCatalogEntry: noop,
      applyCachedModelCatalog: noop, peekCachedModelCatalog: () => null,
      rememberCachedModelCatalog: noop, removeCachedModelCatalog: noop,
      clearCachedModelCatalogs: noop, markCachedModelCatalogStale: noop,
      invalidateModelCatalog: noop, readCachedModelCatalog: async () => null,
      warmCachedModelCatalogs: noop, readCachedInstanceModels: () => null,
      optionalCachedRead: v => v, readingPosition: () => null,
      rememberReadingPosition: noop, scheduleReadingPosition: noop,
      cachedReadingPosition: () => null, sidebarSnapshot: v => v, clearReadViews: noop,
    }),
    "features/composer/prompt-editor.js": () => ({
      effortLabels: {}, skillIdentity: s => s?.name || "", sameSkills: (l, r) => JSON.stringify(l) === JSON.stringify(r),
      skillNodeKey: s => s?.name || "", skillVisibleName: s => s?.name || "",
      promptDomText: p => p?.value || "", promptPlainText: p => p?.value || "",
      syncPromptTrailingBreak: noop, promptBoundaryOffset: () => 0,
      resolvePromptSelectionRange: () => null, promptSelection: () => ({ start: 0, end: 0 }),
      promptTokensBeforeBoundary: () => [], setPromptSelection: noop,
      focusPromptEnd: noop, requestPromptEndFocus: noop, syncRequestedPromptEndFocus: noop,
      skillToken: s => makeEl("span", "skill-token", s?.name || ""),
      promptTokenPlacements: () => [], promptSkillPlacements: () => [], promptFileMentionPlacements: () => [],
      promptSlashSegmentStart: () => -1, promptSlashSnapshot: () => null,
      writePromptContent: (el, value) => { if (el) el._text = String(value ?? ""); }, ensureScheduledPromptSpacing: noop,
      syncSelectedSkillsFromPrompt: noop, replacePromptRange: noop,
      composerPrompt: text => String(text ?? ""),
      serializeComposerPromptParts: text => ({ prompt: text, skills: [], fileMentions: [], inlineQuotes: [], inlineQuotesWithRanges: [] }),
      invalidateEditorHeightCache: noop, resizeEditorInput: noop, resizeComposerInput: noop,
      serializePromptSelectionForClipboard: () => "", focusPromptEditor: noop, blurPromptForApproval: noop,
      clampInlinePos: v => v, createFileMentionChipElement: () => makeEl("span"),
      createInlineQuoteChipElement: () => makeEl("span"), destroyProseMirrorPrompt: noop,
      getPromptPmView: () => null, insertPmFileMentionAtCaret: noop, insertPmFileMentionAtRange: noop,
      insertPmGoalAtSlash: noop, insertPmInlineQuoteAtCaret: noop, insertPmInlineQuoteAtRange: noop,
      insertPmSkillAtSlash: noop, mountProseMirrorPrompt: () => ({ destroy: noop }),
      pastePmCodexSkills: noop, pastePmInlineMentions: noop,
      pmFileMentionNodeKey: () => "", pmInlineQuoteNodeKey: () => "",
      removePmInlineQuoteById: noop, resolvePmDocRange: () => null, syncPmSkillMentions: noop,
    }),
    "features/quotes/model.js": () => ({
      MAX_QUOTES: 5, MAX_INLINE_QUOTES: 10, MAX_INLINE_QUOTE_CHARS: 60,
      MAX_SINGLE_QUOTE_CHARS: 4000, MAX_TOTAL_QUOTE_CHARS: 12000, MAX_QUOTE_PREVIEW_CHARS: 120,
      isGoalSlashPrompt: () => false, isLeadingSlashSkillPrompt: () => false,
      normalizeQuoteNewlines: v => String(v || ""), cleanQuoteBody: v => String(v || ""),
      sanitizeSingleLine: v => String(v || ""), normalizeWorkspaceRelativePath: v => String(v || ""),
      normalizeMentionPathForCompare: v => String(v || ""), isMentionOwnedByWorkspaceQuotes: () => false,
      quoteBaseName: v => String(v || ""), quoteIconName: () => "quote",
      quoteRoleLabel: () => "", quoteShortLabel: () => "", quotePreviewText: () => "",
      normalizeQuoteInput: v => v, isInlineQuoteCandidate: () => false,
      formatInlineQuoteToken: () => "", normalizeInlineQuoteEntry: v => v,
      serializeInlineQuoteDraftEntry: v => v, sameInlineQuotesList: () => true,
      splitQuotesByPlacement: () => ({ inline: [], cards: [] }),
      reconcileInlineQuotesForPlainEdit: () => [], sameQuoteSignature: () => true,
      totalQuoteChars: () => 0, addQuoteToList: l => l, sameQuotesList: () => true,
      serializeQuotesPayload: () => [], formatQuoteBlockMarkdown: () => "",
      formatQuotesForCopy: () => "", extractEditableQuotesFromItem: () => [],
    }),
  };
  const result = { ...base };
  for (const [key, value] of Object.entries(extra || {})) {
    result[key] = partialMockDefaults[key] ? { ...partialMockDefaults[key](), ...value } : value;
  }
  return result;
}

// ======================== 夹具 1：connectionRecoveryHarness（原生 ESM） ========================

async function connectionRecoveryHarness({ useRealTransport = false } = {}) {
  const probes = [], sidebarReads = [], frames = [], receiptChecks = [], writes = [];
  const threadReads = [], historyReads = [], notices = [], scheduledReloads = [];
  const intervals = new Map(), timers = new Map(), sockets = [], calls = [], pendingFetches = [], catalogReads = [], refreshes = [];
  const listeners = new Map(), docListeners = new Map();
  const pendingWrite = new AbortController();
  const connectionIndicator = makeEl("button");
  const modelSettingsNode = makeEl("div"); modelSettingsNode.hidden = true;
  const threadTitleNode = makeEl("h1");
  const threadPathNode = makeEl("span");
  const question = {
    id: "existing-question", method: "item/tool/requestUserInput",
    params: { questions: [{ id: "existing-field", question: "断线期间已生成的问题" }] },
  };
  const snapshot = (overrides = {}) => ({
    device: { id: "device-a", createdAtMs: 1 }, serviceConnected: true, ...overrides,
  });
  const makeStream = () => ({ readyState: 1, transport: "shared", close() { this.readyState = 2; } });
  let routeReady = false, intervalId = 0, timerSeq = 0, now = 1000, networkReady = false, sessionReply = null;
  let customFetch = null;
  let customWebSocket = null;
  const navigatorMock = { onLine: true };
  const locationMock = new URL("http://recovery.example:39399/");

  const mainState = {
    selectedId: "main",
    selectionVersion: 1,
    creating: false,
    thread: { id: "main", title: "原会话", requests: [], queuedMessages: [] },
    turns: new Map(),
    historyInitialized: true,
    historyLoading: false,
    historyError: "",
    transcriptChecking: false,
    threadReadFailed: false,
    latestHistoryReadFailed: false,
    threadReadVersion: 0,
    threadRequest: null,
    historyRequest: null,
    messageVersion: 0,
    statusVersion: 0,
    tokenUsageVersion: 0,
    questionVersion: 0,
    goalVersion: 0,
    compactionVersion: 0,
    queueVersion: 0,
    followMessages: true,
  };

  const domMap = new Map([
    ["#connection-state", connectionIndicator],
    ["#model-settings", modelSettingsNode],
    ["#thread-title", threadTitleNode],
    ["#thread-path", threadPathNode],
  ]);
  const doc = {
    hidden: false,
    body: makeEl("body"),
    documentElement: makeEl("html"),
    activeElement: null,
    createElement: tag => makeEl(tag),
    querySelector: sel => domMap.get(sel) || null,
    querySelectorAll: () => [],
    addEventListener(name, fn) {
      if (!docListeners.has(name)) docListeners.set(name, new Set());
      docListeners.get(name).add(fn);
      listeners.set(name, fn);
    },
    removeEventListener(name, fn) { docListeners.get(name)?.delete(fn); },
  };
  const winListeners = new Map();
  const win = {
    location: locationMock,
    navigator: navigatorMock,
    addEventListener(name, fn) {
      if (!winListeners.has(name)) winListeners.set(name, new Set());
      winListeners.get(name).add(fn);
      listeners.set(name, fn);
    },
    removeEventListener(name, fn) { winListeners.get(name)?.delete(fn); },
  };

  const addTimer = (callback, delay, interval = false) => {
    const id = ++timerSeq;
    timers.set(id, { callback, at: now + delay, delay, interval });
    if (interval) intervals.set(id, callback);
    return id;
  };
  const delTimer = id => { timers.delete(id); intervals.delete(id); };

  const paneReg = createPaneRegistryStub(mainState);
  let customReloadThread = null;
  let customLoadSidebar = null;
  let customRefreshAll = null;

  class FakeDate extends Date {
    static now() { return now; }
  }
  class DefaultWebSocket {
    constructor() { sockets.push({ socket: this, time: now }); }
    addEventListener() {}
    close() {}
  }

  const defaultFetch = (url, options = {}) => {
    if (customFetch) return customFetch(url, options);
    const path = new URL(url, locationMock.href).pathname;
    calls.push({ path, time: now, method: options.method });
    assert.equal(options.method, "GET", "恢复探测不能发送写请求");
    if (networkReady) {
      if (path === "/api/session") return sessionReply ? sessionReply.promise : Promise.resolve(jsonResponse(snapshot()));
      return Promise.resolve(jsonResponse({
        ok: true, schemaVersion: 1, deviceId: "device-a",
        serverId: "12345678-1234-1234-1234-123456789abc", token: "a".repeat(64),
        expiresAtMs: now + 3600000, origins: [locationMock.origin],
      }));
    }
    const result = deferred();
    pendingFetches.push({ path, ...result });
    options.signal?.addEventListener("abort", () => result.reject(options.signal.reason), { once: true });
    return result.promise;
  };

  const mockApi = async (path, payload, _requestId, signal, options) => {
    if (!useRealTransport && path === "/api/session") {
      const probe = { ...deferred(), options, signal };
      probes.push(probe);
      signal?.addEventListener?.("abort", () => {
        probe.reject(Object.assign(new DOMException("Aborted", "AbortError"), { connectionProbeAborted: true }));
      }, { once: true });
      const latest = await probe.promise;
      routeReady = true;
      return latest;
    }
    assert.equal(routeReady, true, "线路尚未探测恢复时不得提前消耗当前线程读取");
    assert.equal(path, "/api/read/thread");
    const read = { ...deferred(), signal, payload };
    threadReads.push(read);
    return read.promise;
  };

  const sharedMockOverrides = {
    "core/stores.js": {
      readCache: { get: async () => null, put: asyncNoop },
      recoveryStore: { observe: async () => ({}) },
      transcriptCache: { get: () => null, put: noop, remove: noop },
    },
    "features/approval-deck.js": { cancelAllQuestionAutoAdvance: noop },
    "features/approval-requests.js": {
      mergeBlockingRequestsRead: noop,
      recoverQuestionReceipts: asyncNoop,
      syncAsyncQuestionsInBlockingState: noop,
    },
    "features/approval-state.js": {
      blockingRequestState: () => ({ generation: 0 }),
      questionDrafts: new Map([["existing-question", "保留未提交回答"]]),
      replaceAsyncQuestions: noop,
      replaceBlockingRequests: noop,
    },
    "features/appearance/theme.js": { syncAppearanceThemeControls: noop },
    "features/composer/claude-usage.js": { resetClaudeUsage: noop, syncClaudeUsage: noop },
    "features/composer/composer.js": { clearPendingFeedbackTimer: noop, syncComposerMetrics: noop },
    "features/composer/draft-restore.js": {
      restorePrivateInputs: asyncNoop,
      restoreSmallInputRecoveries: noop,
    },
    "features/composer/metrics.js": { closeContextUsageTip: noop, resetComposerMetrics: noop },
    "features/composer/models.js": {
      loadModels: async () => { catalogReads.push("models"); },
    },
    "features/composer/prompt-editor.js": {
      focusPromptEditor: () => false,
      promptSelection: () => null,
    },
    "features/composer/scheduled-message.js": {
      reloadScheduledMessages: async id => { scheduledReloads.push(id); },
      retireScheduledMessageRead: noop,
    },
    "features/composer/skill-catalog.js": {
      messageSkillLoadScope: null,
      setMessageSkillLoadScope: noop,
      skillLoading: false,
      skillScope: null,
      stopCatalogRefresh: noop,
    },
    "features/composer/skills.js": {
      refreshCachedCatalogs: noop,
      refreshSkillCatalog: async () => { catalogReads.push("skills"); },
    },
    "features/conversation/compaction.js": {
      checkPendingCompactionReceipt: noop,
      compactionLocked: () => false,
      compactionVersion: 0,
      currentCompaction: () => ({ state: "idle" }),
      normalizeCompaction: v => v,
      receiveCompactionLifecycle: noop,
      reconcileCompaction: noop,
    },
    "features/conversation/event-sync.js": {
      scheduleReload: noop,
      scheduleSidebarRefresh: noop,
      setPendingOpenReadVersion: noop,
    },
    "features/conversation/history-state.js": {
      clearAllThreadInlineErrors: noop,
      clearThreadInlineError: noop,
      legacySentDisplayTurn: () => null,
      syncHistoryButtons: noop,
      visibleMessageAnchor: () => null,
    },
    "features/conversation/history.js": {
      applyHistoryPageToState: noop,
      reloadThread: () => (customReloadThread ? customReloadThread() : paneReg.pane.reloadThread()),
    },
    "features/conversation/live-store.js": {
      cloneTurnsMap: m => new Map(m),
      getLiveThreadStore: () => null,
      liveThreadMatchesFingerprint: () => false,
      putLiveThreadStore: noop,
      removeLiveThreadStore: noop,
    },
    "features/conversation/pending.js": {
      mutate: async (...args) => { writes.push(args); assert.fail("恢复连接不得自动重新派发写操作"); },
      resolvePending: async () => { receiptChecks.push("original-receipt"); },
    },
    "features/conversation/stream-pacer.js": {
      clearStreamPacer: noop,
      flushStreamPacer: noop,
      seedStreamPacerFromTurns: noop,
    },
    "features/conversation/transcript-events.js": {
      enrichTurnTranscriptEvents: v => v,
      mergeTranscriptEvents: noop,
      refreshTranscriptEvents: noop,
      replaceTranscriptEvents: noop,
    },
    "features/conversation/transcript.js": {
      flushPendingTranscriptPersists: noop,
      rememberTranscript: noop,
    },
    "features/goal/state.js": {
      restoreGoalComposerDrafts: noop,
      stopGoalLiveTimer: noop,
      syncGoalLiveTimer: noop,
    },
    "features/goal/status.js": { resumePendingGoalEditReceipts: noop },
    "features/messages/activity-state.js": {
      stopActivityTimer: noop,
      syncActivityTimer: noop,
    },
    "features/messages/media-state.js": {
      messageImageReadSequence: 0,
      setMessageImageReadSequence: noop,
    },
    "features/messages/message-edit.js": {
      syncEditableMessageMetadata: noop,
    },
    "features/notifications.js": {
      drainPendingNotificationOpen: noop,
    },
    "features/queue/queue.js": {
      finishQueueDrag: noop,
    },
    "features/queue/sent-display.js": {
      confirmedSendDisplayFor: () => null,
      reconcileSentMessageDisplays: () => false,
    },
    "features/queue/state.js": {
      queueSnapshotRemovedMessage: () => false,
    },
    "features/session/capabilities.js": {
      antigravityThreadId: () => false,
      backendAvailable: s => Boolean(s?.serviceConnected !== false),
      backendConnected: () => true,
      claudeThreadId: () => false,
      isTransportConnected: () => true,
      normalizeRelatedView: v => v,
      panePollingEnabled: () => false,
      privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
      threadActionReadOnly: () => false,
      threadReadOnly: () => false,
    },
    "features/session/login.js": {
      handleInitialConnectionError: noop,
      requireAuthentication: () => { assert.fail("网络恢复不能清除授权"); },
      showConnectionRecovery: noop,
    },
    "features/session/related-state.js": {
      relatedExitTransition: null,
      relatedHistoryKey: "related",
      relatedSessionView: null,
      stopRelatedSessionTimers: noop,
    },
    "features/session/related.js": {
      applyRelatedThreadMetadata: noop,
      isMissingThreadError: () => false,
      scheduleRelatedOperationCheck: noop,
      scheduleRelatedSessionCheck: noop,
      sideThreadExpired: () => false,
    },
    "features/session/thread-cache.js": {
      currentThreadDisplay: () => mainState.thread,
      rememberReadingPosition: noop,
    },
    "features/session/thread-display.js": {
      rememberBackgroundThreadDisplay: noop,
      rememberThreadDisplay: noop,
      restoreReadViews: asyncNoop,
    },
    "features/shell-state.js": {
      sessionMenu: null,
      sessionTools: null,
    },
    "features/shell.js": {
      applyWorkspaceWindowMode: noop,
      installSessionWindowTitleSync: noop,
      shell: noop,
    },
    "features/sidebar/deletion-state.js": {
      threadDeleted: () => false,
      threadDeletionLocked: () => false,
    },
    "features/sidebar/list.js": {
      flushDeferredSidebarRender: noop,
      loadSidebar: async (_payload, options) => {
        if (customLoadSidebar) return customLoadSidebar(_payload, options);
        sidebarReads.push(options);
        if (!useRealTransport) assert.equal(routeReady, true, "线路尚未探测恢复时不得提前读取侧栏");
      },
      renderSidebar: noop,
      startClientUnreadBadgePolling: noop,
      stopClientUnreadBadgePolling: noop,
      syncClientUnreadBadge: noop,
    },
    "features/sidebar/list-state.js": {
      applySidebarThreadTitle: () => false,
      recentPrioritySelectionSuppressions: new Set(),
      setSidebarRequest: noop,
      sidebarReadRefreshSuppressions: new Set(),
      sidebarRequest: null,
    },
    "features/conversation/selection-state.js": {
      selectionController: null,
      setSelectionController: noop,
      syncThreadHash: noop,
    },
  };

  let channelsMod = null;
  let createStreamOverride = null;
  const mocks = createCommonBaseMocks({
    doc,
    paneRegMock: paneReg.mock,
    api: mockApi,
    notice: msg => notices.push(msg),
    extra: {
      ...sharedMockOverrides,
      "events-client.js": {
        createRemoteEventStream: () => {
          if (createStreamOverride) return createStreamOverride();
          return useRealTransport ? channelsMod.createChannelEventStream() : makeStream();
        },
        sharedEventsAvailable: () => !useRealTransport,
      },
    },
  });

  if (useRealTransport) {
    // 传输恢复模式加载真实 channels.js + features/api.js + features/session/connection.js
    delete mocks["channels.js"];
    delete mocks["features/api.js"];
  }

  const globals = {
    document: doc,
    window: win,
    location: locationMock,
    navigator: navigatorMock,
    EventSource: { OPEN: 1, CLOSED: 2 },
    localStorage: createMemoryStorage(),
    sessionStorage: createMemoryStorage(),
    setTimeout: (cb, delay) => addTimer(cb, delay || 0, false),
    clearTimeout: delTimer,
    setInterval: (cb, delay) => {
      if (!useRealTransport) assert.equal(delay, 15000, "沿用既有连接轮询周期");
      return addTimer(cb, delay, true);
    },
    clearInterval: delTimer,
  };
  if (useRealTransport) {
    Object.assign(globals, {
      Date: FakeDate,
      performance: { now: () => now },
      fetch: defaultFetch,
      WebSocket: function WebSocketProxy(...args) {
        const Ctor = customWebSocket || DefaultWebSocket;
        return new Ctor(...args);
      },
    });
  }

  const loader = createHarnessModuleLoader({ mocks, globals });
  registerCleanup(() => loader.dispose());

  // 注入非传输模式的受控 readConnectionSession：对 connectionRecoveryHarness 精确控制 probes 队列
  // 注意：为保持真实 syncConnectionState 逻辑完整，在非传输模式下直接加载真实 connection.js 并通过 api.js 拦截 /api/session！
  const [
    stateMod,
    actionsMod,
    connStateMod,
    connMod,
    lifecycleMod,
    pageLifecycleMod,
    eventsMod,
    pendingStateMod,
    draftsMod,
    approvalStateMod,
    selectionStateMod,
    apiMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/session/connection-state.js"),
    loader.importModule("features/session/connection.js"),
    loader.importModule("features/session/lifecycle.js"),
    loader.importModule("features/session/page-lifecycle.js"),
    loader.importModule("features/conversation/events.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/approval-state.js"),
    loader.importModule("features/conversation/selection-state.js"),
    loader.importModule("features/api.js"),
  ]);
  if (useRealTransport) {
    channelsMod = await loader.importModule("channels.js");
  }

  // 初始化共享真实状态
  stateMod.setSession(snapshot());
  stateMod.setConnected(false);
  stateMod.setPageLeaving(false);
  connStateMod.setStream(makeStream());
  connStateMod.setStreamBackoff(1000);
  pendingStateMod.setPending({ id: "original-write", state: "unknown", controller: pendingWrite });
  draftsMod.drafts.set("main", "保留普通草稿");

  const reloadThreadReal = async () => {
    if (customRefreshAll && useRealTransport) {
      refreshes.push("read");
      return;
    }
    const id = mainState.selectedId;
    if (!id) return;
    // 与真实 reloadThread 一致：并行发起 /api/read/thread 与历史补读，且线程读取失败时记录 threadReadFailed。
    historyReads.push(id);
    try {
      const result = await mockApi("/api/read/thread", { threadId: id });
      if (result?.thread) {
        mainState.thread = result.thread;
        mainState.threadReadFailed = false;
        mainState.transcriptChecking = false;
      }
      frames.push((mainState.thread?.requests || []).map(r => r.id));
    } catch (error) {
      mainState.threadReadFailed = true;
      throw error;
    }
  };
  paneReg.pane.reloadThread = reloadThreadReal;

  actionsMod.registerActions({
    loadSidebar: (...args) => sharedMockOverrides["features/sidebar/list.js"].loadSidebar(...args),
    reloadThread: () => (useRealTransport ? (refreshes.push("read"), Promise.resolve()) : reloadThreadReal()),
    renderApprovals: () => frames.push((mainState.thread?.requests || []).map(r => r.id)),
    reconnectChangedAuthorization: async () => { receiptChecks.push("authorization-changed"); },
    resolvePending: async () => { receiptChecks.push("original-receipt"); },
    selectThread: asyncNoop,
    showWelcome: noop,
    scheduleMessages: noop,
    updateComposer: noop,
    syncSharedSettings: noop,
    loadModels: async () => { catalogReads.push("models"); },
    renderMessages: noop,
    renderSidebar: noop,
    mutate: async (...args) => { writes.push(args); assert.fail("恢复连接不得自动重新派发写操作"); },
    receive: event => eventsMod.receive(event),
  });

  // 挂载真实页面生命周期监听（visibilitychange / beforeunload / pagehide / pageshow / online）
  pageLifecycleMod.installPageLifecycle();
  connectionIndicator.onclick = () => lifecycleMod.refreshConnectionFromIndicator();

  const context = {
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get connected() { return stateMod.getConnected(); },
    set connected(v) { stateMod.setConnected(v); },
    get pageLeaving() { return stateMod.getPageLeaving(); },
    set pageLeaving(v) { stateMod.setPageLeaving(v); },
    get nativeConnectionVersion() { return stateMod.getNativeConnectionVersion(); },
    set nativeConnectionVersion(v) { stateMod.setNativeConnectionVersion(v); },
    get connectionCycleVersion() { return connStateMod.connectionCycleVersion; },
    set connectionCycleVersion(v) { connStateMod.setConnectionCycleVersion(v); },
    get connectionPollVersion() { return connStateMod.connectionPollVersion; },
    set connectionPollVersion(v) { connStateMod.setConnectionPollVersion(v); },
    get stream() { return connStateMod.stream; },
    set stream(v) { connStateMod.setStream(v); },
    get refreshRequest() { return connStateMod.refreshRequest ?? null; },
    get thread() { return mainState.thread; },
    set thread(v) { mainState.thread = v; },
    get selectedId() { return mainState.selectedId; },
    set selectedId(v) { mainState.selectedId = v; },
    get transcriptChecking() { return mainState.transcriptChecking; },
    set transcriptChecking(v) { mainState.transcriptChecking = v; },
    get pending() { return pendingStateMod.pending; },
    set pending(v) { pendingStateMod.setPending(v); },
    get drafts() { return draftsMod.drafts; },
    get questionDrafts() { return approvalStateMod.questionDrafts; },
    get document() { return doc; },
    get navigator() { return navigatorMock; },
    get connect() { return lifecycleMod.connect; },
    get fetch() { return defaultFetch; },
    set fetch(fn) { customFetch = fn; },
    get WebSocket() { return customWebSocket || DefaultWebSocket; },
    set WebSocket(ctor) { customWebSocket = ctor; },
    openStream: opts => {
      connStateMod.setStream(null);
      connStateMod.setStreamRetry(null);
      lifecycleMod.ensureStream(opts);
      // 立即执行 ensureStream 排队的 0ms 定时器，使 openStream 同步建立流对象
      for (const [id, item] of [...timers]) {
        if (!item.interval && item.at <= now) {
          timers.delete(id);
          item.callback();
        }
      }
    },
    ensureStream: opts => lifecycleMod.ensureStream(opts),
    startConnectionPoll: id => lifecycleMod.startConnectionPoll(id),
    stopConnectionPoll: () => lifecycleMod.stopConnectionPoll(),
    readConnectionSession: (...args) => connMod.readConnectionSession(...args),
    refreshConnectionFromIndicator: () => lifecycleMod.refreshConnectionFromIndicator(),
    probeConnectionRecovery: opts => lifecycleMod.probeConnectionRecovery(opts),
    receive: ev => eventsMod.receive(ev),
    api: (...args) => apiMod.api(...args),
    requestRemote: (...args) => channelsMod.requestRemote(...args),
    raceRemoteRead: (...args) => channelsMod.raceRemoteRead(...args),
    clearRemoteChannels: () => channelsMod?.clearRemoteChannels?.(),
  };

  const recover = source => {
    if (source === "open") {
      context.openStream();
      return context.stream.onopen();
    }
    if (source === "resync" || source === "reconnected") {
      return context.receive({ method: `remote/${source}`, params: { serviceConnected: true } });
    }
    if (source === "resume") {
      stateMod.setPageLeaving(true);
      const pageshowListeners = [...(winListeners.get("pageshow") || [])];
      return Promise.all(pageshowListeners.map(fn => fn()));
    }
    if (source === "online") {
      const onlineListeners = [...(winListeners.get("online") || [])];
      return Promise.all(onlineListeners.map(fn => fn({ isTrusted: true })));
    }
    assert.equal(source, "manual");
    return connectionIndicator.onclick();
  };

  const completeRead = index => threadReads[index].resolve({
    thread: { id: "main", title: "原会话", cwd: "", requests: [question], queuedMessages: [] },
  });

  const flush = async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve(); };
  const advance = async target => {
    for (;;) {
      const next = [...timers].filter(([, item]) => item.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, item] = next;
      now = item.at;
      timers.delete(id);
      if (item.interval) timers.set(id, { ...item, at: now + item.delay });
      item.callback();
      await flush();
    }
    now = target;
    await flush();
  };

  const fire = name => {
    for (const cb of [...(winListeners.get(name) || [])]) cb({ isTrusted: true });
    for (const cb of [...(docListeners.get(name) || [])]) cb({ isTrusted: true });
  };

  const establishCooldown = async () => {
    context.openStream();
    await flush();
    const probe = context.readConnectionSession().catch(error => error);
    await flush();
    await advance(11000);
    const discovery = context.api("/api/channels").catch(error => error);
    await flush();
    await advance(16000);
    await probe;
    await advance(17000);
    pendingFetches.find(item => item.path === "/api/channels").reject(new TypeError("network unavailable"));
    await discovery;
    await flush();
    assert.equal(sockets.length, 1);
    networkReady = true;
  };

  const dispose = () => {
    try { context.stream?.close?.(); } catch {}
    try { context.stopConnectionPoll(); } catch {}
    try { context.clearRemoteChannels(); } catch {}
    timers.clear();
    intervals.clear();
    loader.dispose();
  };
  registerCleanup(dispose);

  return {
    context, probes, sidebarReads, frames, receiptChecks, writes, threadReads, historyReads, notices,
    pendingWrite, question, snapshot, recover, completeRead, listeners, indicator: connectionIndicator,
    calls, sockets, catalogReads, refreshes, flush, advance, establishCooldown, fire,
    setNetworkReady: () => { networkReady = true; },
    holdSession: () => (sessionReply = deferred()),
    json: value => jsonResponse(value),
    dispose,
    poll: () => {
      const callback = intervals.get(lifecycleMod.connect.poll);
      assert.equal(typeof callback, "function");
      return callback();
    },
  };
}

function transportRecoveryHarness() {
  return connectionRecoveryHarness({ useRealTransport: true });
}

// ======================== 夹具 2：sideCreationNavigationHarness（原生 ESM） ========================

async function sideCreationNavigationHarness() {
  const creationReply = deferred();
  const writes = [], menuChanges = [], preparedStates = [], notices = [];
  const disk = createMemoryStorage();
  const popListeners = [];
  const locationMock = new URL("https://remote.test/#thread=main");

  const body = makeEl("body");
  const workspace = makeEl("main", "workspace");
  const prompt = makeEl("div", "prompt-editor");
  prompt.value = "M 的未发送草稿";
  const messagesNode = makeEl("section");
  const projectSelect = makeEl("select");
  const projectSelectSlot = makeEl("div");
  const threadTitle = makeEl("h1");
  const threadPath = makeEl("span");
  const modelSettings = makeEl("div"); modelSettings.hidden = true;
  const domMap = new Map([
    [".workspace", workspace],
    ["#prompt", prompt],
    ["#messages", messagesNode],
    ["#project-select", projectSelect],
    ["#project-select-slot", projectSelectSlot],
    ["#thread-title", threadTitle],
    ["#thread-path", threadPath],
    ["#model-settings", modelSettings],
  ]);

  const historyEntries = [{ state: { keep: { source: "unrelated" }, elvesConversationPosition: 4 }, url: locationMock.href }];
  let position = 0, backCalls = 0, sequence = 0, attachments = [{ name: "main.png" }], sidebarOpen = false;
  const historyMock = {
    get state() { return historyEntries[position].state; },
    pushState(state, _title, url) {
      locationMock.href = new URL(url, locationMock.href).href;
      historyEntries.splice(++position, Infinity, { state: structuredClone(state), url: locationMock.href });
    },
    replaceState(state, _title, url) {
      locationMock.href = new URL(url, locationMock.href).href;
      historyEntries[position] = { state: structuredClone(state), url: locationMock.href };
    },
    back() {
      backCalls++;
      if (!position) return;
      locationMock.href = historyEntries[--position].url;
      for (const listener of [...popListeners]) listener({ state: historyMock.state });
    },
  };

  const doc = {
    body,
    hidden: false,
    activeElement: null,
    documentElement: makeEl("html"),
    createElement: tag => makeEl(tag),
    getElementById: () => null,
    querySelector: sel => domMap.get(sel) || null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
  };
  const win = {
    location: locationMock,
    history: historyMock,
    addEventListener(name, fn) { if (name === "popstate") popListeners.push(fn); },
    removeEventListener(name, fn) {
      if (name === "popstate") {
        const idx = popListeners.indexOf(fn);
        if (idx >= 0) popListeners.splice(idx, 1);
      }
    },
  };

  const mainState = {
    selectedId: "main",
    selectionVersion: 1,
    selectionToken: "main-selection",
    creating: false,
    thread: { id: "main", title: "M" },
    turns: new Map(),
    transcriptEvents: new Map(),
    historyInitialized: true,
    historyLoading: false,
    olderCursor: null,
    threadRequest: null,
    historyRequest: null,
    threadReadFailed: false,
    latestHistoryReadFailed: false,
    transcriptChecking: false,
    historyError: "",
    threadReadVersion: 0,
    tokenUsageVersion: 0,
    statusVersion: 0,
    questionVersion: 0,
    goalVersion: 0,
    compactionVersion: 0,
    queueVersion: 0,
    messageVersion: 0,
    selectedSkills: [{ name: "M-skill", path: "/M/SKILL.md" }],
    selectedGoal: null,
  };

  const paneAttachments = {
    snapshot: () => structuredClone(attachments),
    restore: value => { attachments = structuredClone(value || []); },
    set: value => { attachments = structuredClone(value || []); },
    setAttachments: value => { attachments = structuredClone(value || []); },
    clear: () => { attachments = []; },
    hasAttachments: () => attachments.length > 0,
    isLoading: () => false,
  };

  const paneReg = createPaneRegistryStub(mainState, {
    refs: { prompt, messages: messagesNode, projectSelect, projectSelectSlot },
    attachments: paneAttachments,
  });
  const threadUpdates = [];
  const origPaneSetThread = paneReg.pane.setThread;
  paneReg.pane.setThread = next => {
    threadUpdates.push(next);
    origPaneSetThread(next);
  };
  paneReg.mock.dispatchToSubscribedPanes = (threadId, handler) => {
    handler({
      ...paneReg.pane,
      handleBusEvent(payload) {
        if (payload?.event?.method === "thread/name/updated"
            && typeof payload.params?.name === "string"
            && mainState.thread?.id === threadId) {
          mainState.thread.title = payload.params.name;
        }
      },
    });
  };
  const sideTimers = new Map();
  let sideTimerSeq = 0;

  let customMarkVisibleThreadRead = asyncNoop;
  let customCurrentModelId = null;
  let customCurrentEffort = null;
  let customSubagentsEnabled = null;
  let customLoadSidebar = null;
  let customReloadThread = null;
  let customApi = null;
  let customUpdateComposer = null;
  let customRememberTranscript = noop;
  let customPrepareRelatedSessionExit = null;
  let customApplySidebarThreadTitle = () => false;
  let customDiscardPersistentThreadDisplay = noop;
  let customReturnToParentSession = null;
  let customRetireNativeSideThreads = null;
  const readCacheOverride = {
    get: async () => null,
    put: asyncNoop,
  };
  let sessionToolsRef = null;
  const sessionMenuRef = {
    isOpen: () => false,
    isSuspended: () => false,
    close: noop,
    resume: noop,
    invalidate: () => false,
    removeThread: noop,
    updateContext: noop,
    updateSideThread: (parent, item) => menuChanges.push({ parent, item }),
    canCreateSideThread: () => true,
  };

  const mocks = createCommonBaseMocks({
    doc,
    paneRegMock: paneReg.mock,
    notice: msg => notices.push(msg),
    api: async (path, payload, ...rest) => {
      if (customApi) return customApi(path, payload, ...rest);
      assert.equal(path, "/api/read/thread");
      return { thread: { id: payload.threadId, title: payload.threadId, requests: [], transcriptEvents: [] } };
    },
    extra: {
      "core/stores.js": {
        readCache: readCacheOverride,
        recoveryStore: { observe: async () => null, put: asyncNoop, remove: asyncNoop },
        transcriptCache: { get: () => null, put: noop, remove: noop },
      },
      "core/util.js": { randomId: () => `operation-${++sequence}` },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock: () => { workspace.inert = true; return () => { workspace.inert = false; }; },
        clearMobileScreenRoutes: s => ({ ...(s && typeof s === "object" ? s : {}) }),
        enterMobileScreen: noop,
        exitMobileScreen: (panel, opts = {}) => { if (opts.remove) panel?.remove?.(); opts.onFinish?.(); return { active: false }; },
        hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: () => { workspace.inert = false; },
        trapMobileScreenTabFocus: () => noop,
      },
      "features/composer/model-choice.js": {
        currentModelId: () => (customCurrentModelId ? customCurrentModelId() : (mainState.thread?.model || "")),
        currentEffort: () => (customCurrentEffort ? customCurrentEffort() : (mainState.thread?.reasoningEffort || "")),
      },
      "features/composer/new-chat.js": { resetComposerOptions: noop },
      "features/composer/prompt-editor.js": {
        focusPromptEnd: noop,
        requestPromptEndFocus: noop,
        sameSkills: (l, r) => JSON.stringify(l) === JSON.stringify(r),
        serializeComposerPromptParts: text => ({ prompt: text, skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
        syncRequestedPromptEndFocus: noop,
        syncSelectedSkillsFromPrompt: noop,
      },
      "features/composer/selected-skills.js": { renderSelectedSkills: noop },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
      "features/composer/scheduled-state.js": { setSelectedScheduledAt: noop },
      "features/composer/send-state.js": { pendingFeedbackReady: () => false },
      "features/composer/skill-catalog.js": {
        catalogUsable: () => false,
        setGlobalSkillChoices: noop,
        setGlobalSkillEpoch: noop,
        setGlobalSkillsInvalidated: noop,
        setGlobalSkillsLoadedAt: noop,
        setSelectedSkills: v => { mainState.selectedSkills = Array.isArray(v) ? v : []; },
        validCachedSkill: () => false,
      },
      "features/conversation/compaction.js": {
        compactionLocked: () => false,
        currentCompaction: () => null,
        receiveCompactionLifecycle: noop,
        reconcileCompaction: noop,
      },
      "features/conversation/event-sync.js": {
        scheduleReload: noop,
        scheduleSidebarRefresh: noop,
        setPendingOpenReadVersion: noop,
      },
      "features/conversation/history-state.js": {
        clearThreadInlineError: noop,
        recentHistoryPage: null,
        setRecentHistoryPage: noop,
      },
      "features/conversation/history-view.js": {
        restoreTranscript: () => null,
        syncMessagesEmptyState: noop,
      },
      "features/conversation/history.js": {
        historyPlaceholder: () => makeEl("p"),
      },
      "features/conversation/live-store.js": {
        removeLiveThreadStore: noop,
      },
      "features/conversation/pending-state.js": {
        validSkillSelection: s => s,
      },
      "features/conversation/transcript-events.js": {
        enrichTurnTranscriptEvents: v => v,
        mergeTranscriptEvents: noop,
        refreshTranscriptEvents: noop,
        replaceTranscriptEvents: noop,
      },
      "features/conversation/transcript.js": {
        rememberTranscript: () => customRememberTranscript(),
        resetMessages: noop,
      },
      "features/goal/state.js": {
        goalComposerAction: () => false,
        setSelectedGoal: v => { mainState.selectedGoal = v; },
        stopGoalLiveTimer: noop,
        stopGoalLiveTimerFor: noop,
      },
      "features/messages/message-edit.js": {
        cancelMessageEdit: noop,
        syncEditableMessageMetadata: noop,
      },
      "features/messages/user-content.js": {
        markVisibleThreadRead: (...args) => customMarkVisibleThreadRead(...args),
      },
      "features/queue/queue.js": {
        applyQueueRead: noop,
      },
      "features/queue/sent-display.js": {
        reconcileSentMessageDisplays: () => false,
        settleSentMessageDisplays: noop,
      },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        getPaneEditingQueuedMessage: () => null,
        pendingSteer: null,
        queuedEdits: new Map(),
        sanitizeQueuedEdit: v => v,
      },
      "features/quotes/render.js": { closeQuotePreviewPopover: noop },
      "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays: noop },
      "features/session/side-panel.js": {
        requestSideComposerFocus: noop,
        syncRequestedSideInput: () => prompt.focus(),
        syncSideThreadPresence: noop,
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/mobile-drawer.js": {
        closeMobileSidebar: () => { sidebarOpen = false; },
      },
      "features/sidebar/list-state.js": {
        applySidebarThreadTitle: (...args) => customApplySidebarThreadTitle(...args),
        recentPrioritySelectionSuppressions: new Set(),
        sidebarReadRefreshSuppressions: new Set(),
      },
      "features/sidebar/list.js": {
        loadSidebar: (...args) => (customLoadSidebar ? customLoadSidebar(...args) : Promise.resolve()),
        renderSidebar: noop,
      },
      "features/sidebar/read-state.js": {
        syncSideThreadUnread: noop,
      },
      "features/approval-requests.js": {
        mergeBlockingRequestsRead: noop,
      },
      "features/approval-state.js": {
        blockingRequestState: () => ({ generation: 0 }),
      },
    },
  });

  const loader = createHarnessModuleLoader({
    mocks,
    globals: {
      document: doc,
      window: win,
      location: locationMock,
      history: historyMock,
      EventSource: { OPEN: 1, CLOSED: 2 },
      sessionStorage: disk,
      localStorage: createMemoryStorage(),
      matchMedia: query => ({ matches: String(query || "").includes("min-width") }),
      setTimeout: fn => { const id = ++sideTimerSeq; sideTimers.set(id, fn); return id; },
      clearTimeout: id => { sideTimers.delete(id); },
    },
  });
  registerCleanup(() => { sideTimers.clear(); loader.dispose(); });

  const [
    stateMod,
    actionsMod,
    relatedStateMod,
    relatedMod,
    selStateMod,
    selMod,
    draftsMod,
    draftRestoreMod,
    optStateMod,
    capMod,
    threadCacheMod,
    threadDisplayMod,
    notifMod,
    eventsMod,
    shellStateMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/session/related-state.js"),
    loader.importModule("features/session/related.js"),
    loader.importModule("features/conversation/selection-state.js"),
    loader.importModule("features/conversation/selection.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/composer/draft-restore.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/session/capabilities.js"),
    loader.importModule("features/session/thread-cache.js"),
    loader.importModule("features/session/thread-display.js"),
    loader.importModule("features/notifications.js"),
    loader.importModule("features/conversation/events.js"),
    loader.importModule("features/shell-state.js"),
  ]);
  shellStateMod.setSessionMenu(sessionMenuRef);
  shellStateMod.setSessionTools(null);
  shellStateMod.setCloseMobileSidebar(() => { sidebarOpen = false; });

  stateMod.setSession({
    device: { id: "creation-device", createdAtMs: 1 },
    capabilities: { serviceSideThreads: true, serviceSubagents: true },
  });
  stateMod.setConnected(true);
  stateMod.setPageLeaving(false);

  draftsMod.drafts.set("other", "C 的原有草稿");
  draftsMod.skillDrafts.set("other", [{ name: "C-skill", path: "/C/SKILL.md" }]);
  draftsMod.attachmentDrafts.set("other", [{ name: "other.png" }]);

  // 挂上真实 popstate 处理器（与原 harness 一致）
  popListeners.push(event => {
    if (relatedMod.handleTransientHistoryPop(event)) return;
    if (!stateMod.session) return;
    const id = new URLSearchParams(locationMock.hash.slice(1)).get("thread");
    const view = capMod.normalizeRelatedView(event.state?.[relatedStateMod.relatedHistoryKey], id);
    if (id && id !== mainState.selectedId) void selMod.selectThread(id, { fromHistory: true, relatedView: view });
  });

  const realReloadThread = async () => {
    if (customReloadThread) return customReloadThread();
    const id = mainState.selectedId;
    if (!id) return;
    const res = await mocks["features/api.js"].api("/api/read/thread", { threadId: id });
    if (res?.thread && mainState.selectedId === id) {
      mainState.thread = res.thread;
      threadDisplayMod.rememberThreadDisplay(res.thread);
      if (customUpdateComposer) customUpdateComposer();
    }
  };
  paneReg.pane.reloadThread = realReloadThread;

  actionsMod.registerActions({
    closeComposerMenus: noop,
    loadSidebar: (...args) => (customLoadSidebar ? customLoadSidebar(...args) : Promise.resolve()),
    mutate: async (action, payload, options) => {
      writes.push({ action, payload, options });
      return await creationReply.promise;
    },
    reloadThread: realReloadThread,
    renderApprovals: noop,
    renderMessages: noop,
    renderSidebar: noop,
    retryConnectionRecovery: noop,
    scheduleMessages: noop,
    selectThread: (id, opts) => selMod.selectThread(id, opts),
    showWelcome: opts => selMod.showWelcome(opts),
    updateComposer: () => {
      if (customUpdateComposer) customUpdateComposer();
      else prompt.disabled = capMod.threadReadOnly();
    },
  });

  // 监测 preparedStates：当进入 created-side 且 sideCreationView 尚未解除时记录
  const origSelectThread = selMod.selectThread;
  const wrappedSelectThread = async (id, opts = {}) => {
    if (opts?.relatedView?.threadId === "created-side") {
      preparedStates.push({ view: relatedStateMod.sideCreationView, inert: workspace.inert });
    }
    return origSelectThread(id, opts);
  };
  actionsMod.registerActions({ selectThread: wrappedSelectThread });

  const context = {
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get sidebar() { return stateMod.getSidebar(); },
    set sidebar(v) { stateMod.setSidebar(v); },
    get connected() { return stateMod.getConnected(); },
    set connected(v) { stateMod.setConnected(v); },
    get pageLeaving() { return stateMod.getPageLeaving(); },
    set pageLeaving(v) { stateMod.setPageLeaving(v); },
    get selectedId() { return mainState.selectedId; },
    set selectedId(v) { mainState.selectedId = v; },
    get thread() { return mainState.thread; },
    set thread(v) { mainState.thread = v; },
    get creating() { return mainState.creating; },
    set creating(v) { mainState.creating = v; },
    get transcriptChecking() { return mainState.transcriptChecking; },
    set transcriptChecking(v) { mainState.transcriptChecking = v; },
    get relatedSessionView() { return relatedStateMod.relatedSessionView; },
    set relatedSessionView(v) { relatedStateMod.setRelatedSessionView(v); },
    get relatedThreadViews() { return relatedStateMod.relatedThreadViews; },
    get relatedThreadOperations() { return relatedStateMod.relatedThreadOperations; },
    get sideCreationView() { return relatedStateMod.sideCreationView; },
    get permissionWrites() { return optStateMod.permissionWrites; },
    get drafts() { return draftsMod.drafts; },
    get skillDrafts() { return draftsMod.skillDrafts; },
    get attachmentDrafts() { return draftsMod.attachmentDrafts; },
    get selectedSkills() { return mainState.selectedSkills; },
    set selectedSkills(v) { mainState.selectedSkills = v; },
    get location() { return locationMock; },
    get history() { return historyMock; },
    get document() { return doc; },
    get sessionMenu() { return shellStateMod.sessionMenu; },
    get sessionTools() { return shellStateMod.sessionTools; },
    set sessionTools(v) {
      const normalized = v ? { updateContext: noop, hideMobileOverlays: noop, ...v } : null;
      sessionToolsRef = normalized;
      shellStateMod.setSessionTools(normalized);
    },
    get readScope() { return threadCacheMod.readScope; },
    set readScope(v) { threadCacheMod.setReadScope(v); },
    get readCache() { return readCacheOverride; },
    get threadDisplays() { return threadCacheMod.threadDisplays; },
    $: sel => domMap.get(sel) || null,
    privateInputScope: v => capMod.privateInputScope(v),
    relatedOperationKey: r => relatedStateMod.relatedOperationKey(r),
    rememberRelatedView: (id, kind, parentThreadId, name = "", extra = {}) => {
      const normalized = capMod.normalizeRelatedView({
        scope: capMod.privateInputScope(stateMod.session),
        threadId: id,
        kind,
        parentThreadId,
        openedFromThreadId: extra.openedFromThreadId ?? parentThreadId,
        name,
        ephemeral: extra.ephemeral === true,
      }, id);
      if (normalized) relatedStateMod.relatedThreadViews.set(id, normalized);
      return normalized;
    },
    get threadUpdates() { return threadUpdates; },
    composerAttachmentSnapshot: () => paneAttachments.snapshot(),
    setComposerAttachments: v => paneAttachments.set(v),
    rememberDraft: () => draftsMod.rememberDraft(),
    rememberThreadDisplay: (...args) => threadDisplayMod.rememberThreadDisplay(...args),
    currentThreadDisplay: (...args) => threadCacheMod.currentThreadDisplay(...args),
    selectThread: wrappedSelectThread,
    showWelcome: (...args) => selMod.showWelcome(...args),
    startNewChat: (...args) => selMod.startNewChat(...args),
    openRelatedThread: (...args) => relatedMod.openRelatedThread(...args),
    adoptRelatedMenu: (...args) => relatedMod.adoptRelatedMenu(...args),
    retireNativeSideThreads: (...args) => (customRetireNativeSideThreads ? customRetireNativeSideThreads(...args) : relatedMod.retireNativeSideThreads(...args)),
    runRelatedOperation: (...args) => relatedMod.runRelatedOperation(...args),
    requestSideCreationBack: () => relatedMod.requestSideCreationBack(),
    returnToParentSession: () => (customReturnToParentSession ? customReturnToParentSession() : relatedMod.returnToParentSession()),
    receive: ev => eventsMod.receive(ev),
    openNotificationThread: id => {
      notifMod.setPendingNotificationOpen(id);
      notifMod.drainPendingNotificationOpen();
    },
    set markVisibleThreadRead(fn) { customMarkVisibleThreadRead = fn; },
    set currentModelId(fn) { customCurrentModelId = fn; },
    set currentEffort(fn) { customCurrentEffort = fn; },
    set subagentsEnabled(fn) { customSubagentsEnabled = fn; },
    set loadSidebar(fn) { customLoadSidebar = fn; },
    set reloadThread(fn) { customReloadThread = fn; },
    set api(fn) { customApi = fn; },
    set updateComposer(fn) { customUpdateComposer = fn; },
    set rememberTranscript(fn) { customRememberTranscript = fn; },
    set prepareRelatedSessionExit(fn) { customPrepareRelatedSessionExit = fn; },
    set applySidebarThreadTitle(fn) { customApplySidebarThreadTitle = fn; },
    set discardPersistentThreadDisplay(fn) { customDiscardPersistentThreadDisplay = fn; },
    set returnToParentSessionFn(fn) { customReturnToParentSession = fn; },
    set retireNativeSideThreadsFn(fn) { customRetireNativeSideThreads = fn; },
    // 通过真实 scheduleRelatedOperationCheck / receipt 流程执行真实 finishRelatedOperation
    async finishRelatedOperationViaReceipt(record, result) {
      const prevApi = customApi;
      customApi = async (path) => {
        if (path === `/api/receipts/${record.id}`) {
          return { state: "completed", result };
        }
        return prevApi ? prevApi(path) : { ok: true };
      };
      try {
        relatedMod.scheduleRelatedOperationCheck();
        for (const [id, cb] of [...sideTimers]) {
          sideTimers.delete(id);
          cb();
        }
        await settle();
        await settle();
      } finally {
        customApi = prevApi;
      }
    },
  };

  // 允许单测关闭 subagentsEnabled
  const origOpenRelatedThread = relatedMod.openRelatedThread;
  context.openRelatedThread = async (item, kind, parentThreadId, opts) => {
    if (kind === "subagent" && customSubagentsEnabled && !customSubagentsEnabled()) {
      stateMod.setSession({ ...stateMod.session, capabilities: { ...stateMod.session.capabilities, serviceSubagents: false } });
    }
    return origOpenRelatedThread(item, kind, parentThreadId, opts);
  };

  const result = {
    ok: true,
    parentThreadId: "main",
    threadId: "created-side",
    thread: { id: "created-side", title: "S", viewKind: "side", sideHistoryVersion: 1, parentThreadId: "main" },
  };
  const start = () => {
    const promise = relatedMod.runRelatedOperation("createSideThread");
    const record = [...relatedStateMod.relatedThreadOperations.values()][0];
    const view = relatedStateMod.sideCreationView;
    return { promise, record, view };
  };

  return {
    context, workspace, prompt, body, historyEntries, writes, menuChanges, preparedStates, notices,
    disk, start, settle, loader, relatedStateMod, relatedMod, threadCacheMod, threadDisplayMod, stateMod, selMod,
    get backCalls() { return backCalls; },
    openSidebar: () => { sidebarOpen = true; },
    isSidebarOpen: () => sidebarOpen,
    async complete(operation) {
      creationReply.resolve(result);
      await operation.promise;
      await settle();
    },
  };
}

// ======================== 夹具 3：approvalAreaHarness（原生 ESM，文档流 .composer-dock-stage） ========================

async function approvalAreaHarness({
  queueContext = null,
  anchorHeight = 84,
  viewport = { offsetTop: 0, height: 900 },
  qaOverlap = true,
  inDockStage = true,
} = {}) {
  const styles = new Map();
  const stageClasses = new Set();
  if (inDockStage) stageClasses.add("composer-dock-stage");
  if (qaOverlap) stageClasses.add("is-qa-overlap");
  const queueEl = queueContext
    ? {
        hidden: queueContext.hidden === true,
        getBoundingClientRect: () => ({ height: queueContext.height ?? 0 }),
      }
    : null;
  const anchorEl = {
    getBoundingClientRect: () => ({ height: anchorHeight }),
  };
  const composerArea = {
    querySelector: selector => (selector === ".composer-anchor" ? anchorEl : null),
  };
  const stage = {
    classList: {
      contains: cls => stageClasses.has(cls),
      add: cls => stageClasses.add(cls),
      remove: cls => stageClasses.delete(cls),
      toggle: (cls, force) => {
        const next = force === undefined ? !stageClasses.has(cls) : Boolean(force);
        if (next) stageClasses.add(cls);
        else stageClasses.delete(cls);
        return next;
      },
    },
    closest: selector => (selector === ".composer-area" ? composerArea : null),
    querySelector: selector => (selector === ".composer-context" ? queueEl : null),
  };
  const root = {
    isConnected: true,
    parentElement: stage,
    childElementCount: 1,
    style: {
      setProperty: (key, value) => styles.set(key, value),
      removeProperty: key => styles.delete(key),
    },
  };
  const win = { visualViewport: viewport, innerHeight: 900, addEventListener: noop };
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/popup.js": { activePopup: null, fitPopup: noop },
      "core/pane-registry.js": {
        closeAllPaneMenus: noop,
        getAllRegisteredConversationPanes: () => [],
        getMainPaneComposer: () => null,
        getMainPaneRef: ref => (ref === "approvalArea" ? root : null),
        refitAllPaneMenus: noop,
      },
      "features/composer/claude-usage.js": { fitClaudeUsageTip: noop },
      "features/composer/metrics.js": { closeContextUsageTip: noop, fitComposerMetrics: noop, fitContextUsageTip: noop },
      "features/goal/state.js": { fitGoalEditor: noop },
    },
    globals: { window: win },
  });
  registerCleanup(() => loader.dispose());
  const { fitApprovalArea } = await loader.importModule("features/composer/composer-menus.js");
  return {
    context: { window: win },
    root,
    stage,
    queueEl,
    anchorEl,
    styles,
    fit: () => fitApprovalArea(),
  };
}

// ======================== 夹具 4：sharedOrdinaryDraftHarness（原生 ESM） ========================

function sharedOrdinaryDraftHarness(initial = null) {
  const empty = () => ({ text: "", skills: [], attachments: [], goalMode: null });
  const disk = new Map(initial ? [["main", structuredClone(initial)]] : []);
  const writes = [];
  const scope = '["shared-device",1]';

  const page = async (name, loadedDraft = null) => {
    const loaded = structuredClone(loadedDraft || empty());
    const prompt = makeEl("div", "prompt-editor");
    prompt.value = loaded.text;
    const mainState = {
      selectedId: "main",
      creating: false,
      thread: { id: "main" },
      selectedSkills: loaded.skills,
      selectedGoal: loaded.goalMode,
    };
    let currentAttachments = loaded.attachments;
    const paneReg = createPaneRegistryStub(mainState, {
      refs: { prompt },
      attachments: {
        snapshot: () => currentAttachments.map(image => ({ ...image })),
        restore: v => { currentAttachments = (v || []).map(image => ({ ...image })); },
        clear: () => { currentAttachments = []; },
        hasAttachments: () => currentAttachments.length > 0,
        isLoading: () => false,
      },
    });
    const doc = {
      hidden: false,
      activeElement: null,
      body: makeEl("body"),
      documentElement: makeEl("html"),
      querySelector: sel => (sel === "#prompt" ? prompt : null),
      querySelectorAll: () => [],
      addEventListener: noop,
      removeEventListener: noop,
    };

    const recoveryStore = {
      async put(owner, records) {
        assert.equal(owner, scope);
        for (const record of records) {
          assert.ok(["draft", "queue-edit"].includes(record.kind));
          const value = structuredClone(record.value);
          disk.set(record.kind === "queue-edit" ? `$queue-edit:${record.id}` : record.id, value);
          writes.push({ page: name, kind: record.kind, value });
        }
      },
      async remove(owner, kind, key) {
        assert.equal(owner, scope);
        assert.ok(["draft", "queue-edit"].includes(kind));
        disk.delete(kind === "queue-edit" ? `$queue-edit:${key}` : key);
        writes.push({ page: name, kind: kind === "draft" ? "remove" : "remove-queue-edit" });
      },
    };

    const mocks = createCommonBaseMocks({
      doc,
      paneRegMock: paneReg.mock,
      notice: () => { assert.fail("内存恢复存储不应报错"); },
      extra: {
        "core/stores.js": {
          readCache: { get: async () => null, put: asyncNoop },
          recoveryStore,
          transcriptCache: { get: () => null, put: noop, remove: noop },
        },
        "core/util.js": { randomId: () => `${name}-changed-goal` },
        "events-client.js": { createRemoteEventStream: () => null, sharedEventsAvailable: () => false },
        "features/composer/creation-state.js": { creationBackend: () => "codex", creationInstanceId: () => "", creationProject: () => "" },
        "features/composer/options-state.js": { draftPermissionBackends: new Map(), draftPermissionChoices: new Map() },
        "features/composer/prompt-editor.js": {
          sameSkills: (l, r) => JSON.stringify(l) === JSON.stringify(r),
          serializeComposerPromptParts: text => ({ prompt: text, skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
          syncSelectedSkillsFromPrompt: noop,
        },
        "features/composer/skill-catalog.js": { stopCatalogRefresh: noop },
        "features/composer/metrics.js": { closeContextUsageTip: noop },
        "features/conversation/pending-state.js": { validSkillSelection: s => s },
        "features/conversation/transcript.js": { rememberTranscript: noop },
        "features/goal/state.js": {
          goalComposerAction: () => false,
          restoreGoalComposerDrafts: noop,
          setSelectedGoal: v => { mainState.selectedGoal = v; },
          stopGoalLiveTimer: noop,
        },
        "features/messages/activity-state.js": { stopActivityTimer: noop },
        "features/queue/queue.js": { finishQueueDrag: noop },
        "features/queue/state.js": {
          editingQueuedMessage: null,
          getPaneEditingQueuedMessage: () => null,
          queuedEdits: new Map(),
          sanitizeQueuedEdit: v => v,
        },
        "features/session/capabilities.js": {
          backendAvailable: () => true,
          privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
        },
        "features/session/connection-state.js": {
          cancelConnectionProbe: noop,
          clearPendingFeedbackTimer: noop,
          connecting: null,
          connectionCycleVersion: 0,
          connectionPollPending: null,
          connectionPollVersion: 0,
          connectionReconnecting: false,
          foregroundReadGeneration: 0,
          initialAuthenticationRequired: false,
          isNetworkOnline: () => true,
          networkAuthority: { generation: 0 },
          noteHttpNetworkReachable: noop,
          recordRuntimeDiagnostic: noop,
          refreshAll: asyncNoop,
          refreshTimer: null,
          renderConnectionIndicator: noop,
          sessionRecoveryReads: new WeakMap(),
          sessionRequest: null,
          setAuthenticationRequired: noop,
          setConnecting: noop,
          setConnectionFastProbeStep: noop,
          setConnectionFastProbeTimer: noop,
          setConnectionPollPending: noop,
          setConnectionPollVersion: noop,
          setConnectionRecoveryRequest: noop,
          setConnectionWasReconnectingBeforeHide: noop,
          setForegroundReadGeneration: noop,
          setForegroundReadsRetired: noop,
          setRefreshRequest: noop,
          setRefreshTimer: noop,
          setSidebarTimer: noop,
          setStream: noop,
          setStreamBackoff: noop,
          setStreamRetry: noop,
          sidebarTimer: null,
          stream: null,
          streamBackoff: 1000,
          streamRetry: null,
          withRecoveryErrorSilence: fn => fn(),
        },
        "features/session/connection.js": {
          CONNECTION_FLUCTUATION_GRACE_MS: 6000,
          beginConnectionGrace: () => false,
          clearConnectionGrace: noop,
          readConnectionSession: asyncNoop,
          setConnection: noop,
          syncConnectionState: async () => false,
        },
        "features/session/login.js": { showConnectionRecovery: noop },
        "features/session/related-state.js": { stopRelatedSessionTimers: noop },
        "features/session/related.js": { scheduleRelatedOperationCheck: noop, scheduleRelatedSessionCheck: noop },
        "features/session/thread-cache.js": { rememberReadingPosition: noop, threadEphemeralState: () => false },
        "features/session/thread-display.js": { restoreReadViews: asyncNoop },
        "features/shell-state.js": { sessionMenu: null, sessionTools: null },
        "features/shell.js": { applyWorkspaceWindowMode: noop, installSessionWindowTitleSync: noop, shell: noop },
        "features/sidebar/deletion-state.js": { threadDeleted: () => false },
        "features/sidebar/list-state.js": { setSidebarRequest: noop, sidebarRequest: null },
        "features/sidebar/list.js": { loadSidebar: asyncNoop, stopClientUnreadBadgePolling: noop },
        "features/conversation/selection-state.js": { selectionController: null, setSelectionController: noop },
        "features/conversation/history-state.js": { clearAllThreadInlineErrors: noop, syncHistoryButtons: noop },
        "features/composer/composer.js": { clearPendingFeedbackTimer: noop },
        "features/composer/scheduled-message.js": { retireScheduledMessageRead: noop },
        "features/notifications.js": { drainPendingNotificationOpen: noop },
        "features/approval-requests.js": { recoverQuestionReceipts: asyncNoop },
        "features/conversation/pending.js": { resolvePending: asyncNoop },
        "features/composer/draft-restore.js": { restorePrivateInputs: asyncNoop, restoreSmallInputRecoveries: noop },
      },
    });

    const loader = createHarnessModuleLoader({
      mocks,
      globals: { document: doc, window: { addEventListener: noop, removeEventListener: noop }, location: new URL("https://remote.test/") },
    });
    registerCleanup(() => loader.dispose());

    const [stateMod, draftsMod, lifecycleMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/composer/drafts.js"),
      loader.importModule("features/session/lifecycle.js"),
    ]);

    stateMod.setSession({ device: { id: "shared-device", createdAtMs: 1 } });
    draftsMod.setRecoveryScope(scope);
    if (loadedDraft) {
      draftsMod.drafts.set("main", loaded.text);
      draftsMod.skillDrafts.set("main", loaded.skills);
      draftsMod.attachmentDrafts.set("main", loaded.attachments);
      if (loaded.goalMode) draftsMod.goalDrafts.set("main", loaded.goalMode);
    }

    const context = {
      get drafts() { return draftsMod.drafts; },
      get selectedSkills() { return mainState.selectedSkills; },
      set selectedSkills(v) { mainState.selectedSkills = v; },
      get selectedGoal() { return mainState.selectedGoal; },
      set selectedGoal(v) { mainState.selectedGoal = v; },
      get currentAttachments() { return currentAttachments; },
      set currentAttachments(v) { currentAttachments = v; },
      rememberDraft: () => draftsMod.rememberDraft(),
      suspendPage: () => lifecycleMod.suspendPage(),
    };
    const settled = () => Promise.all([...draftsMod.draftWrites.values()].map(write => write.promise));
    const input = async value => {
      prompt.value = value;
      draftsMod.rememberDraft();
      await settled();
    };
    return { context, prompt, input, settled };
  };

  return { disk, writes, page, empty };
}

// ======================== 夹具 5：threadDisplayCacheHarness & cachedControlsHarness（原生 ESM） ========================

async function threadDisplayCacheHarness() {
  const persisted = [];
  const mainState = {
    selectedId: "main",
    creating: false,
    thread: null,
  };
  const paneReg = createPaneRegistryStub(mainState);
  const mocks = createCommonBaseMocks({
    paneRegMock: paneReg.mock,
    extra: {
      "core/stores.js": {
        readCache: {
          get: async () => null,
          put: async (scope, kind, id, value) => {
            persisted.push({ scope, kind, id, value: structuredClone(value) });
          },
        },
        recoveryStore: { observe: async () => null },
        transcriptCache: { get: () => null, put: noop, remove: noop },
      },
      "features/composer/metrics.js": { contextUsage: () => null, normalizeComposerMetrics: () => null },
      "features/composer/options-state.js": {
        minDisplayableModelCatalogVersion: 8,
        modelCatalogCacheVersion: await readCurrentModelCatalogCacheVersion(),
        modelsLoadedAt: 0,
        modelsPromise: null,
        modelsScope: null,
        setModelDefaults: noop,
        setModels: noop,
        setModelsLoadedAt: noop,
        setModelsNeedsRevalidate: noop,
        setModelsScope: noop,
      },
      "features/composer/skill-catalog.js": {
        catalogUsable: () => false,
        setGlobalSkillChoices: noop,
        setGlobalSkillEpoch: noop,
        setGlobalSkillsInvalidated: noop,
        setGlobalSkillsLoadedAt: noop,
        validCachedSkill: () => false,
      },
      "features/messages/item-presentation.js": { transcriptModelName: m => m },
      "features/queue/sent-display.js": {
        confirmedSendDisplayFor: () => null,
        reconcileSentMessageDisplays: () => false,
        sentMessageDisplays: new Map(),
      },
      "features/session/capabilities.js": {
        conversationBackend: () => "codex",
        normalizeRelatedView: () => null,
        privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
        validRelatedThreadId: value => typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value),
      },
      "features/session/related-state.js": {
        relatedHistoryKey: "related",
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
    },
  });

  const loader = createHarnessModuleLoader({ mocks });
  registerCleanup(() => loader.dispose());
  const [stateMod, cacheMod, displayMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/session/thread-cache.js"),
    loader.importModule("features/session/thread-display.js"),
  ]);
  stateMod.setSession({ device: { id: "display-device", createdAtMs: 1 } });
  cacheMod.setReadScope(JSON.stringify(["display-device", 1]));

  const context = {
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get selectedId() { return mainState.selectedId; },
    set selectedId(v) { mainState.selectedId = v; },
    get thread() { return mainState.thread; },
    set thread(v) { mainState.thread = v; },
    rememberThreadDisplay: (...args) => displayMod.rememberThreadDisplay(...args),
    rememberBackgroundThreadDisplay: (...args) => displayMod.rememberBackgroundThreadDisplay(...args),
    currentThreadDisplay: (...args) => cacheMod.currentThreadDisplay(...args),
  };
  return { context, persisted, loader, stateMod, cacheMod, displayMod };
}

async function cachedControlsHarness() {
  const persisted = [];
  const goal = makeEl("section");
  const queue = makeEl("section");
  const mainState = {
    selectedId: "main",
    creating: false,
    thread: null,
    turns: new Map(),
  };
  const paneReg = createPaneRegistryStub(mainState, { refs: { goalArea: goal, queuedArea: queue } });
  const doc = {
    hidden: false,
    body: makeEl("body"),
    documentElement: makeEl("html"),
    createElement: tag => makeEl(tag),
    querySelector: sel => (sel === "#goal-area" ? goal : sel === "#queued-area" ? queue : null),
    querySelectorAll: () => [],
  };

  const mocks = createCommonBaseMocks({
    doc,
    paneRegMock: paneReg.mock,
    extra: {
      "core/stores.js": {
        readCache: {
          get: async () => null,
          put: async (scope, kind, id, value) => { persisted.push({ scope, kind, id, value: structuredClone(value) }); },
        },
        recoveryStore: { observe: async () => null },
        transcriptCache: { get: () => null, put: noop, remove: noop },
      },
      "features/composer/composer.js": { syncPendingFeedbackTimer: noop },
      "features/composer/drafts.js": { recoveryGeneration: 0 },
      "features/composer/metrics.js": { contextUsage: () => null, normalizeComposerMetrics: () => null },
      "features/composer/options-state.js": {
        minDisplayableModelCatalogVersion: 8,
        modelCatalogCacheVersion: await readCurrentModelCatalogCacheVersion(),
        modelsLoadedAt: 0,
        modelsPromise: null,
        modelsScope: null,
        setModelDefaults: noop,
        setModels: noop,
        setModelsLoadedAt: noop,
        setModelsNeedsRevalidate: noop,
        setModelsScope: noop,
      },
      "features/composer/send-state.js": { pendingFeedbackReady: () => true },
      "features/composer/send-timing.js": { beginSendTiming: noop, observeSendTimingQueue: noop },
      "features/composer/skill-catalog.js": {
        catalogUsable: () => false,
        setGlobalSkillChoices: noop,
        setGlobalSkillEpoch: noop,
        setGlobalSkillsInvalidated: noop,
        setGlobalSkillsLoadedAt: noop,
        validCachedSkill: () => false,
      },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/event-sync.js": { scheduleReload: noop },
      "features/conversation/live-store.js": { getLiveThreadStore: () => null },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: noop },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: noop,
        captureReceiptOwner: () => ({}),
        receiptActivityForThread: () => null,
        receiptNotice: noop,
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/messages/item-presentation.js": { transcriptModelName: m => m },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/queued-edit.js": { beginQueuedMessageEdit: asyncNoop, finishQueuedMessageEdit: asyncNoop },
      "features/session/capabilities.js": {
        backendConnected: () => true,
        conversationBackend: () => "codex",
        isActiveThread: () => {
          const st = mainState.thread?.status;
          const t = typeof st === "string" ? st : st?.type;
          return ["active", "running", "inProgress"].includes(t);
        },
        isClaude: () => false,
        normalizeRelatedView: () => null,
        privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
        threadReadOnly: () => false,
        validRelatedThreadId: value => typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value),
      },
      "features/session/instances.js": { conversationInstanceId: () => "codex:local" },
      "features/session/related-state.js": {
        relatedHistoryKey: "related",
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/list-state.js": { applySidebarThreadQueue: noop },
    },
  });

  const loader = createHarnessModuleLoader({
    mocks,
    globals: { document: doc, window: { addEventListener: noop, removeEventListener: noop } },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, cacheMod, displayMod, goalStatusMod, queueMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/session/thread-cache.js"),
    loader.importModule("features/session/thread-display.js"),
    loader.importModule("features/goal/status.js"),
    loader.importModule("features/queue/queue.js"),
  ]);

  stateMod.setSession({ device: { id: "display-device", createdAtMs: 1 } });
  stateMod.setConnected(true);
  cacheMod.setReadScope(JSON.stringify(["display-device", 1]));

  const goalController = goalStatusMod.createGoalStatusController({
    root: goal,
    pane: paneReg.pane,
    capabilities: { fullGoalControls: true },
    getThreadId: () => mainState.selectedId,
    activeThread: () => mainState.thread,
    isReadOnly: () => false,
    isDisposed: () => false,
  });

  const display = {
    id: "main",
    model: "test-model",
    ephemeral: false,
    goal: { objective: "已有目标立即显示", status: "active", createdAt: 1 },
    queuedMessages: [{ id: "queued-a", text: "已有排队消息", clientUserMessageId: "client-a", createdAt: 1 }],
  };
  const render = () => {
    goalController.render();
    queueMod.renderQueueArea(queue);
  };
  const context = {
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get selectedId() { return mainState.selectedId; },
    set selectedId(v) { mainState.selectedId = v; },
    get thread() { return mainState.thread; },
    set thread(v) { mainState.thread = v; },
    rememberThreadDisplay: (...args) => displayMod.rememberThreadDisplay(...args),
    rememberBackgroundThreadDisplay: (...args) => displayMod.rememberBackgroundThreadDisplay(...args),
    currentThreadDisplay: (...args) => cacheMod.currentThreadDisplay(...args),
  };
  return { context, persisted, goal, queue, display, render };
}

// ======================== 夹具 6：delayFeedbackHarness（原生 ESM） ========================

async function delayFeedbackHarness() {
  let now = 100000, nextTimer = 0;
  const timers = new Map(), notices = [];
  const disk = createMemoryStorage();
  const area = makeEl("div");
  const approvalArea = makeEl("div");
  const mainState = {
    selectedId: "main",
    selectionVersion: 1,
    creating: false,
    thread: null,
    sending: null,
  };
  const paneReg = createPaneRegistryStub(mainState, { refs: { pendingArea: area, approvalArea } });
  const doc = {
    hidden: false,
    body: makeEl("body"),
    documentElement: makeEl("html"),
    activeElement: null,
    createElement: tag => makeEl(tag),
    querySelector: sel => (sel === "#pending-area" ? area : sel === "#approval-area" ? approvalArea : null),
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
  };
  class FakeDate extends Date { static now() { return now; } }

  let customReloadThread = asyncNoop;
  let customReceiptResponse = null;
  let customRenderApprovals = null;

  const mocks = createCommonBaseMocks({
    doc,
    paneRegMock: paneReg.mock,
    notice: (message, error = false) => notices.push({ message, error }),
    api: async path => {
      if (customReceiptResponse && path.startsWith("/api/receipts/")) {
        const res = customReceiptResponse;
        customReceiptResponse = null;
        return res;
      }
      assert.fail(`显示提示不能查询回执: ${path}`);
    },
    extra: {
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop },
        recoveryStore: { observe: async () => null },
        transcriptCache: { get: () => null, put: noop, remove: noop },
      },
      "core/util.js": { randomId: () => "delay-id-1" },
      "features/approval-deck.js": {
        applyCompactApprovalDeck: (root, cards) => { root.replaceChildren(...cards); },
        collectExistingApprovalCards: () => new Map(),
      },
      "features/approval-requests.js": {
        recoverQuestionReceipts: asyncNoop,
        submitAsyncQuestion: asyncNoop,
        submitBlockingRequest: asyncNoop,
      },
      "features/claude-notices.js": {
        claudePlanOptionLabel: v => v,
        claudeRewindDialogText: () => "",
        renderClaudeControlNotices: noop,
      },
      "features/composer/composer-menus.js": { fitApprovalArea: noop },
      "features/composer/model-identity.js": { modelIdentityMatches: () => true },
      "features/composer/send-state.js": {
        pendingFeedbackReady: record => record?.state === "unknown" || record?.receiptState === "unknown",
      },
      "features/conversation/live-store.js": { removeLiveThreadStore: noop },
      "features/conversation/pending.js": {
        resolvePending: () => assert.fail("显示提示不能查询回执"),
      },
      "features/conversation/receipt-context.js": {
        captureReceiptOwner: () => ({}),
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
        receiptNotice: (_record, message, error = false) => notices.push({ message, error }),
      },
      "features/goal/composer-submission.js": {
        manuallyResolveGoalComposer: asyncNoop,
        renderGoalComposerRecovery: noop,
      },
      "features/goal/state.js": {
        goalComposerAction: (_action, payload) => payload?.goalMode === true,
        goalComposerRecoveries: new Map(),
        goalRecordThreadId: record => record.payload.threadId,
      },
      "features/goal/status.js": {
        createGoalStatusController: () => ({ render: noop }),
      },
      "features/messages/media.js": {
        resolvePendingFileReferencesInRoot: noop,
        setMarkdown: (el, text) => { el.textContent = text; },
      },
      "features/messages/message-edit.js": { editingMessage: null, setEditingMessage: noop },
      "features/queue/queue.js": {
        finishQueueDrag: noop,
        reconcileQueuedEditRecovery: noop,
      },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        getPaneEditingQueuedMessage: () => null,
        queueDrag: null,
        queuedEditActions: new Set(["beginQueuedEdit", "editQueued", "cancelQueuedEdit", "dismissQueuedEdit"]),
      },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false,
        approvalsAllowed: () => true,
        backendConnected: () => true,
        claudeNativeQueue: () => false,
        claudeThreadId: () => false,
        conversationBackend: () => "codex",
        isAntigravity: () => false,
        isClaude: () => false,
        normalizeRelatedView: v => v,
        privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
        sideThreadsEnabled: () => true,
        subagentsEnabled: () => true,
        threadOwnedElsewhere: () => false,
        threadReadOnly: () => false,
        validRelatedThreadId: () => true,
      },
      "features/session/instances.js": {
        conversationInstanceId: () => "codex:local",
        sessionInstanceEnabled: () => true,
      },
      "features/session/thread-cache.js": { currentThreadDisplay: () => mainState.thread },
      "features/sidebar/deletion-state.js": {
        threadDeleted: () => false,
        threadDeletionLocked: () => false,
      },
      "ui/mobile-screen.js": {
        acquireWorkspaceInertLock: () => noop,
        clearMobileScreenRoutes: noop,
        enterMobileScreen: noop,
        exitMobileScreen: noop,
        hasTopModalOrPopup: () => false,
        releaseWorkspaceInertLock: noop,
        trapMobileScreenTabFocus: () => noop,
      },
    },
  });

  const loader = createHarnessModuleLoader({
    mocks,
    globals: {
      Date: FakeDate,
      document: doc,
      window: { addEventListener: noop, removeEventListener: noop, innerWidth: 1280, innerHeight: 800 },
      sessionStorage: disk,
      localStorage: createMemoryStorage(),
      setTimeout: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, at: now + delay }); return id; },
      clearTimeout: id => timers.delete(id),
    },
  });
  registerCleanup(() => loader.dispose());

  const [
    stateMod,
    actionsMod,
    pendingStateMod,
    pendingStoreMod,
    compactionMod,
    relatedStateMod,
    relatedMod,
    approvalStateMod,
    approvalsMod,
    composerMod,
    auxCtrlMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/conversation/pending-store.js"),
    loader.importModule("features/conversation/compaction.js"),
    loader.importModule("features/session/related-state.js"),
    loader.importModule("features/session/related.js"),
    loader.importModule("features/approval-state.js"),
    loader.importModule("features/approvals.js"),
    loader.importModule("features/composer/composer.js"),
    loader.importModule("features/composer/session-aux-controller.js"),
  ]);

  stateMod.setSession({
    device: { id: "device-a", createdAtMs: 1 },
    capabilities: { compactionQueueSend: true },
    allowApprovals: true,
  });
  stateMod.setConnected(true);
  stateMod.setPageLeaving(false);

  const auxController = auxCtrlMod.createSessionAuxController({
    pane: paneReg.pane,
    capabilities: { allowCreating: true, queuedEdit: true, allowEdit: true, fullGoalControls: true },
    getThreadId: () => mainState.selectedId,
    isCreating: () => false,
    getOwnerScope: () => JSON.stringify([stateMod.session?.device?.id, stateMod.session?.device?.createdAtMs]),
    getDraftKey: () => mainState.selectedId,
    dom: {
      prompt: makeEl("div"),
      queuedArea: makeEl("div"),
      scheduledArea: makeEl("div"),
      goalArea: makeEl("div"),
      pendingArea: area,
      approvalArea,
      metricsNode: makeEl("div"),
    },
    state: { sending: false, sendingPayload: null, selectedGoal: null },
    attachments: { isLoading: () => false },
    isDisposed: () => false,
    isScopeValid: () => true,
    isMissing: () => false,
    isReadOnly: () => false,
    activeThread: () => mainState.thread,
    activePaneBackend: () => "codex",
    activePaneInstanceId: () => "codex:local",
    getPendingReceipt: () => pendingStateMod.pending,
    canTakeFocus: () => true,
    draftSnapshot: () => ({ text: "" }),
    rememberDraft: noop,
    restoreDraft: noop,
    updateComposer: noop,
  });

  actionsMod.registerActions({
    applyQueuedSendResult: noop,
    closeComposerMenus: noop,
    mutate: asyncNoop,
    reloadThread: () => customReloadThread(),
    renderApprovals: () => (customRenderApprovals ? customRenderApprovals() : approvalsMod.renderApprovals()),
    renderMessages: noop,
    renderQueueArea: noop,
    renderQueuedEditRecoveryControls: node => node.append({ label: "查回执" }),
    renderSidebar: noop,
    resolvePending: () => assert.fail("显示提示不能查询回执"),
    retryConnectionRecovery: noop,
    scheduleMessages: noop,
    selectThread: asyncNoop,
    showWelcome: noop,
    updateComposer: () => context.updateComposer(),
  });

  const context = {
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get selectedId() { return mainState.selectedId; },
    set selectedId(v) { mainState.selectedId = v; },
    get selectionVersion() { return mainState.selectionVersion; },
    set selectionVersion(v) { mainState.selectionVersion = v; },
    get pageLeaving() { return stateMod.getPageLeaving(); },
    set pageLeaving(v) { stateMod.setPageLeaving(v); },
    get document() { return doc; },
    get pending() { return pendingStateMod.pending; },
    set pending(v) { pendingStateMod.setPending(v); },
    get thread() { return mainState.thread; },
    set thread(v) { mainState.thread = v; },
    get compactions() { return compactionMod.compactions; },
    get relatedThreadOperations() { return relatedStateMod.relatedThreadOperations; },
    get questionReplyReceipts() { return approvalStateMod.questionReplyReceipts; },
    get approvalReplies() { return approvalStateMod.approvalReplies; },
    element: makeEl,
    button: makeBtn,
    privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
    relatedOperationKey: record => relatedStateMod.relatedOperationKey(record),
    savePending: record => pendingStoreMod.savePending(record),
    compactionLocked: id => compactionMod.compactionLocked(id),
    receiveCompactionLifecycle: (ev, params) => compactionMod.receiveCompactionLifecycle(ev, params),
    updateBlockingApprovalControls: (card, key) => approvalStateMod.updateBlockingApprovalControls(card, key),
    renderApprovals: () => (customRenderApprovals ? customRenderApprovals() : approvalsMod.renderApprovals()),
    set renderApprovalsFn(fn) { customRenderApprovals = fn; },
    set reloadThread(fn) { customReloadThread = fn; },
    // 通过真实 resolveCompactionReceipt -> api("/api/receipts/...") 走真实 applyCompactionReceipt
    async applyCompactionReceipt(id, receiptId, receipt) {
      const cur = compactionMod.compactions.get(id);
      if (cur) cur.receiptId = receiptId;
      customReceiptResponse = receipt;
      await compactionMod.resolveCompactionReceipt(id);
    },
    updateComposer() {
      auxController.renderPendingArea();
      composerMod.syncPendingFeedbackTimer();
    },
  };

  const advance = async milliseconds => {
    const target = now + milliseconds;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      now = next[1].at;
      timers.delete(next[0]);
      next[1].callback();
      await Promise.resolve();
    }
    now = target;
  };
  const pending = action => {
    const record = {
      id: `receipt-${action}`,
      action,
      deviceId: "device-a",
      time: now,
      payload: { threadId: "main", messageId: "q", editId: "edit", ...(action === "setGoal" ? { goalMode: true } : {}) },
      draft: { text: "保留草稿" },
    };
    pendingStoreMod.savePending(record);
    context.updateComposer();
    return record;
  };
  return { context, timers, notices, area, approvalArea, advance, pending, now: () => now };
}

// ======================== 夹具 7：initialPageHarness（原生 ESM） ========================

async function initialPageHarness({ readOnly = false, suppress = false } = {}) {
  const sidebarRead = deferred();
  const writes = [];
  const latest = {
    device: { id: "initial-device", createdAtMs: 1 },
    readOnly,
    capabilities: { projectlessCreation: true },
  };
  const locationMock = new URL("https://remote.test/");
  const historyEntries = [{ state: {}, url: locationMock.href }];
  const historyMock = {
    get state() { return historyEntries[0].state; },
    pushState(state, _t, url) { locationMock.href = new URL(url, locationMock.href).href; historyEntries[0] = { state, url: locationMock.href }; },
    replaceState(state, _t, url) { locationMock.href = new URL(url, locationMock.href).href; historyEntries[0] = { state, url: locationMock.href }; },
  };
  const prompt = makeEl("div", "prompt-editor");
  const threadTitle = makeEl("h1");
  const projectSlot = makeEl("div");
  const messagesNode = makeEl("section");
  const domMap = new Map([
    ["#prompt", prompt],
    ["#thread-title", threadTitle],
    ["#project-select-slot", projectSlot],
    ["#project-select", makeEl("select")],
    ["#messages", messagesNode],
    ["#thread-path", makeEl("span")],
    ["#model-settings", Object.assign(makeEl("div"), { hidden: true })],
  ]);
  const doc = {
    hidden: false,
    body: makeEl("body"),
    documentElement: makeEl("html"),
    activeElement: null,
    createElement: tag => makeEl(tag),
    querySelector: sel => domMap.get(sel) || null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
  };
  const mainState = {
    selectedId: null,
    selectionVersion: 1,
    selectionToken: "init",
    creating: false,
    thread: null,
    turns: new Map(),
    transcriptEvents: new Map(),
    selectedSkills: [],
    selectedGoal: null,
  };
  const paneReg = createPaneRegistryStub(mainState, {
    refs: { prompt, messages: messagesNode, projectSelect: domMap.get("#project-select"), projectSelectSlot: projectSlot },
  });

  let stateModRef = null;
  const mocks = createCommonBaseMocks({
    doc,
    paneRegMock: paneReg.mock,
    extra: {
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop },
        recoveryStore: { observe: async () => null },
        transcriptCache: { get: () => null, put: noop, remove: noop },
      },
      "events-client.js": { createRemoteEventStream: () => ({ readyState: 1, close: noop }), sharedEventsAvailable: () => true },
      "features/approval-requests.js": { mergeBlockingRequestsRead: noop, recoverQuestionReceipts: asyncNoop },
      "features/composer/composer.js": { clearPendingFeedbackTimer: noop },
      "features/composer/new-chat.js": { resetComposerOptions: noop },
      "features/composer/prompt-editor.js": {
        focusPromptEnd: noop,
        requestPromptEndFocus: noop,
        sameSkills: (l, r) => JSON.stringify(l) === JSON.stringify(r),
        serializeComposerPromptParts: text => ({ prompt: text, skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
        syncRequestedPromptEndFocus: noop,
        syncSelectedSkillsFromPrompt: noop,
      },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop, retireScheduledMessageRead: noop },
      "features/composer/scheduled-state.js": { setSelectedScheduledAt: noop },
      "features/composer/selected-skills.js": { renderSelectedSkills: noop },
      "features/composer/skill-catalog.js": {
        setSelectedSkills: v => { mainState.selectedSkills = Array.isArray(v) ? v : []; },
        stopCatalogRefresh: noop,
      },
      "features/composer/metrics.js": { closeContextUsageTip: noop },
      "features/conversation/compaction.js": { reconcileCompaction: noop },
      "features/conversation/event-sync.js": { setPendingOpenReadVersion: noop },
      "features/conversation/history-state.js": {
        clearAllThreadInlineErrors: noop,
        clearThreadInlineError: noop,
        setRecentHistoryPage: noop,
        syncHistoryButtons: noop,
      },
      "features/conversation/history-view.js": { restoreTranscript: () => null, syncMessagesEmptyState: noop },
      "features/conversation/history.js": { historyPlaceholder: () => makeEl("p") },
      "features/conversation/live-store.js": { removeLiveThreadStore: noop },
      "features/conversation/pending.js": { resolvePending: asyncNoop },
      "features/conversation/pending-state.js": { validSkillSelection: s => s },
      "features/conversation/transcript.js": { rememberTranscript: noop, resetMessages: noop },
      "features/goal/state.js": {
        goalComposerAction: () => false,
        restoreGoalComposerDrafts: noop,
        setSelectedGoal: v => { mainState.selectedGoal = v; },
        stopGoalLiveTimer: noop,
        stopGoalLiveTimerFor: noop,
      },
      "features/messages/activity-state.js": { stopActivityTimer: noop },
      "features/messages/message-edit.js": { cancelMessageEdit: noop },
      "features/messages/user-content.js": { markVisibleThreadRead: asyncNoop },
      "features/notifications.js": { drainPendingNotificationOpen: noop },
      "features/queue/queue.js": { applyQueueRead: noop, finishQueueDrag: noop },
      "features/queue/sent-display.js": { settleSentMessageDisplays: noop },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        getPaneEditingQueuedMessage: () => null,
        queuedEdits: new Map(),
        sanitizeQueuedEdit: v => v,
      },
      "features/quotes/render.js": { closeQuotePreviewPopover: noop },
      "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays: noop },
      "features/session/connection.js": {
        CONNECTION_FLUCTUATION_GRACE_MS: 6000,
        beginConnectionGrace: () => false,
        clearConnectionGrace: noop,
        readConnectionSession: async () => latest,
        setConnection: noop,
        syncConnectionState: async () => true,
      },
      "features/session/login.js": { showConnectionRecovery: noop },
      "features/session/related-state.js": {
        relatedExitTransition: null,
        relatedHistoryKey: "related",
        relatedNavigationOwner: "initial-owner",
        relatedSessionView: null,
        stopRelatedSessionTimers: noop,
      },
      "features/session/related.js": {
        dismissSideCreation: noop,
        finishRelatedSessionExit: noop,
        scheduleRelatedOperationCheck: noop,
        scheduleRelatedSessionCheck: noop,
      },
      "features/session/side-panel.js": { syncSideThreadPresence: noop },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => mainState.thread,
        rememberReadingPosition: noop,
        threadEphemeralState: () => false,
      },
      "features/session/thread-display.js": { rememberThreadDisplay: noop, restoreReadViews: asyncNoop },
      "features/shell-state.js": { sessionMenu: null, sessionTools: null },
      "features/shell.js": {
        applyWorkspaceWindowMode: () => { assert.equal(stateModRef.session, latest); },
        installSessionWindowTitleSync: noop,
        shell: () => {
          threadTitle.textContent = "远程会话";
          projectSlot.hidden = true;
          updateComposer();
        },
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/list-state.js": { setSidebarRequest: noop, sidebarRequest: null },
      "features/sidebar/list.js": { loadSidebar: () => sidebarRead.promise, renderSidebar: noop, stopClientUnreadBadgePolling: noop },
      "features/sidebar/mobile-drawer.js": { closeMobileSidebar: noop },
    },
  });

  const updateComposer = () => {
    prompt.disabled = readOnly || (!mainState.creating && !mainState.selectedId);
  };

  const loader = createHarnessModuleLoader({
    mocks,
    globals: {
      document: doc,
      window: { location: locationMock, history: historyMock, addEventListener: noop, removeEventListener: noop },
      location: locationMock,
      history: historyMock,
      EventSource: { OPEN: 1, CLOSED: 2 },
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      matchMedia: query => ({ matches: String(query || "").includes("min-width") }),
      setInterval: () => 1,
      clearInterval: noop,
      setTimeout: () => 1,
      clearTimeout: noop,
    },
  });
  let lifecycleModRef = null;
  registerCleanup(() => {
    try { lifecycleModRef?.stopConnectionPoll?.(); } catch {}
    loader.dispose();
  });

  const [stateMod, actionsMod, selStateMod, selMod, draftsMod, lifecycleMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/conversation/selection-state.js"),
    loader.importModule("features/conversation/selection.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/session/lifecycle.js"),
  ]);
  stateModRef = stateMod;
  lifecycleModRef = lifecycleMod;
  selStateMod.setSuppressAutomaticNewChat(suppress);

  actionsMod.registerActions({
    applyQueuedSendResult: noop,
    closeComposerMenus: noop,
    loadModels: asyncNoop,
    loadPaneSkillChoices: asyncNoop,
    loadSidebar: () => sidebarRead.promise,
    loadSkillChoices: asyncNoop,
    mutate: async (...args) => { writes.push(args); },
    receive: noop,
    receiveSharedSettings: noop,
    reconnectChangedAuthorization: asyncNoop,
    refreshSharedSettings: asyncNoop,
    refreshSkillCatalog: asyncNoop,
    reloadThread: asyncNoop,
    renderApprovals: noop,
    renderMessages: noop,
    renderQueueArea: noop,
    renderSidebar: noop,
    requireAuthentication: noop,
    resolvePending: asyncNoop,
    retryConnectionRecovery: noop,
    saveSharedSettings: asyncNoop,
    scheduleMessages: noop,
    selectThread: (id, opts) => selMod.selectThread(id, opts),
    shell: () => {
      threadTitle.textContent = "远程会话";
      projectSlot.hidden = true;
      updateComposer();
    },
    showWelcome: opts => selMod.showWelcome(opts),
    startNewChat: (p, opts) => selMod.startNewChat(p, opts),
    syncSharedSettings: noop,
    updateComposer,
  });

  const context = {
    get creating() { return mainState.creating; },
    set creating(v) { mainState.creating = v; },
    get selectedId() { return mainState.selectedId; },
    set selectedId(v) { mainState.selectedId = v; },
    get drafts() { return draftsMod.drafts; },
    $: sel => domMap.get(sel) || null,
    connectPage: () => lifecycleMod.connect(),
  };

  return { context, prompt, sidebarRead, writes, settle };
}

// ======================== 测试用例（1 ~ 38） ========================

for (const source of ["online", "manual"])
  test(`${source}通过真实HTTP和事件线路绕过30秒网络退避，成功前仍禁止普通请求`, async () => {
    const h = await transportRecoveryHarness(), pending = h.context.pending;
    try {
      await h.establishCooldown();
      const before = h.calls.length, reply = h.holdSession();
      if (source === "online") h.fire("online");
      else void h.indicator.onclick();
      await h.flush();
      assert.equal(h.calls.length, before + 1);
      assert.equal(h.calls.at(-1).path, "/api/session");
      assert.equal(h.calls.at(-1).time, 17000, "不能等到47000毫秒的旧退避截止时间");
      assert.equal(h.indicator.textContent, "连接中断", "静默探测期间应保持当前状态显示，不切换为正在探测…");
      assert.equal(h.indicator.disabled, true);
      assert.equal(h.indicator.attributes.get("aria-busy"), "true");
      assert.equal(h.catalogReads.length, 0);
      await assert.rejects(h.context.requestRemote("/api/read/thread", { method: "POST" }, r => r.json()),
        error => error.notSubmitted === true);
      const duplicate = h.indicator.onclick();
      h.fire("online"); await h.flush();
      assert.equal(h.calls.length, before + 1, "点击与在线事件合并为一次探测");
      reply.resolve(h.json(h.snapshot())); await duplicate; await h.flush();
      assert.equal(h.sockets.length, 2, "探测成功后事件通道立即重新握手");
      assert.equal(h.sockets[1].time, 17000);
      assert.equal(h.indicator.disabled, false);
      assert.equal(h.context.pending, pending);
      assert.equal(h.pendingWrite.signal.aborted, false);
      assert.equal(h.context.drafts.get("main"), "保留普通草稿");
      assert.equal(h.writes.length, 0);
    } finally { h.dispose(); }
  });


for (const [status, headers] of [[429, {}], [429, { "Retry-After": "60" }], [503, { "Retry-After": "60" }]])
  test(`手动探测保留HTTP ${status}及${headers["Retry-After"] || "默认"}限流等待`, async () => {
    const h = await transportRecoveryHarness();
    try {
      h.context.fetch = async () => {
        h.calls.push("limited");
        return jsonResponse({ message: "limited" }, status, headers);
      };
      await assert.rejects(h.context.raceRemoteRead("/api/session", { method: "GET" }, response => {
        if (!response.ok) throw new Error("limited");
        return response.json();
      }, () => {}));
      await h.indicator.onclick();
      assert.equal(h.calls.length, 1, "手动点击不能越过服务端限流");
      assert.match(h.notices.at(-1), /服务暂时限制请求/);
      assert.equal(h.indicator.disabled, false);
    } finally { h.dispose(); }
  });


test("显式点击在浏览器offline标记尚未更新时仍执行只读探测", async () => {
  const h = await transportRecoveryHarness();
  try {
    await h.establishCooldown();
    h.context.navigator.onLine = false;
    const before = h.calls.length, reply = h.holdSession(), probe = h.indicator.onclick();
    await h.flush();
    assert.equal(h.calls.length, before + 1);
    assert.equal(h.calls.at(-1).path, "/api/session");
    assert.equal(h.indicator.disabled, true);
    reply.reject(new TypeError("network unavailable"));
    await probe;
    assert.equal(h.indicator.disabled, false);
    assert.equal(h.writes.length, 0);
  } finally { h.dispose(); }
});


test("手动探测失败会释放按钮，下次点击仍能越过网络退避，迟到页面结果不弹提示", async () => {
  const h = await transportRecoveryHarness();
  try {
    await h.establishCooldown();
    const first = h.holdSession(), failed = h.indicator.onclick();
    await h.flush();
    first.reject(new TypeError("network unavailable")); await failed;
    assert.equal(h.indicator.disabled, false);
    assert.equal(h.notices.length, 1);
    const count = h.calls.length, second = h.holdSession(), recovered = h.indicator.onclick();
    await h.flush();
    assert.equal(h.calls.length, count + 1);
    h.context.pageLeaving = true;
    second.reject(new TypeError("late failure")); await recovered;
    assert.equal(h.notices.length, 1, "已离开页面不得弹出旧请求错误");
    assert.equal(h.context.pending.id, "original-write");
    assert.equal(h.pendingWrite.signal.aborted, false);
  } finally { h.dispose(); }
});


for (const phase of ["connecting", "retrying", "open"])
  test(`成功探测处理${phase}事件通道，只重新建立过时握手或解除旧退避`, async () => {
    const h = await transportRecoveryHarness();
    try {
      h.context.openStream(); await h.flush();
      const original = h.sockets[0].socket;
      if (phase === "retrying") original.onerror();
      if (phase === "open") {
        // 本例只验证传输层与手动探测，避免初次 onopen 同时派发独立会话读取。
        h.context.stream.onopen = () => {};
        original.onopen();
      }
      h.setNetworkReady();
      await h.indicator.onclick(); await h.flush();
      assert.equal(h.sockets.length, phase === "open" ? 1 : 2);
      assert.ok(h.sockets.every(entry => entry.time === 1000), "成功探测后不得等待旧重试或握手超时");
      if (phase === "retrying") {
        h.sockets.at(-1).socket.onopen(); await h.flush();
        await h.advance(2000);
        assert.equal(h.sockets.length, 2, "已恢复的连接不能被外层旧重试计时器再次关闭");
      }
      assert.equal(h.writes.length, 0);
    } finally { h.dispose(); }
  });


test("手动恢复退役旧onopen探测，旧取消错误不覆盖新连接或弹出提示", async () => {
  const h = await transportRecoveryHarness();
  try {
    h.context.openStream(); await h.flush();
    h.sockets[0].socket.onopen(); await h.flush();
    assert.equal(h.calls.filter(call => call.path === "/api/session").length, 1);
    // 生产代码对同网络代次 <1000ms 的在途 /api/session 直接复用；推进时钟至 2000ms（初始 1000ms）使旧 onopen 探测达到滞留退役阈值。
    await h.advance(2000);
    h.setNetworkReady();
    await h.indicator.onclick(); await h.flush();
    assert.equal(h.calls.filter(call => call.path === "/api/session").length, 2);
    assert.equal(h.context.connected, true);
    assert.deepEqual(h.notices, []);
    assert.equal(h.indicator.disabled, false);
  } finally { h.dispose(); }
});


test("HTTP探测成功但WebSocket构造失败时保留新退避，不递归重连", async () => {
  const h = await transportRecoveryHarness();
  let attempts = 0;
  try {
    h.context.WebSocket = class { constructor() { attempts++; throw new Error("socket unavailable"); } };
    h.context.openStream(); await h.flush();
    assert.equal(attempts, 1);
    h.setNetworkReady();
    await h.indicator.onclick(); await h.flush();
    assert.equal(attempts, 2);
    assert.equal(h.indicator.disabled, false);
    assert.equal(h.context.connected, false);
  } finally { h.dispose(); }
});


test("准备导航但仍停留原页面时，beforeunload 不关闭实时连接或连接轮询", async () => {
  const h = await connectionRecoveryHarness(), original = h.context.stream;
  h.context.connected = true;
  h.context.startConnectionPoll("device-a");
  const poll = h.context.connect.poll;
  h.listeners.get("beforeunload")();
  assert.equal(h.context.pageLeaving, false, "准备导航不等于原文档已经离开");
  assert.equal(h.context.stream, original);
  assert.equal(original.readyState, 1);
  assert.equal(h.context.connect.poll, poll);
  assert.equal(h.pendingWrite.signal.aborted, false);
});


test("发送状态诊断区分未读完整、回执和压缩锁定，只在状态变化时记录计数", async () => {
  const events = [], receipt = { id: "original-write" };
  const host = makeEl("div", "composer-host");
  const messagesEl = makeEl("div", "messages");
  let activeFlag = false;
  let backendMode = "codex";
  let pendingReceipt = null;
  let compactionState = { state: "idle" };
  let compactionSendReason = "";
  let modelsLoadedAtValue = 0;
  const pane = {
    id: "main",
    primaryMain: true,
    visible: true,
    bindingEpoch: 1,
    root: host,
    capabilities: { allowCreating: false, writable: true, queuedEdit: false, claudeUsage: false, recordDiagnostics: true },
    state: {
      selectedId: "main",
      creating: false,
      thread: null,
      turns: new Map(),
      selectionVersion: 1,
    },
    get threadId() { return this.state.selectedId; },
    refs: { composerHost: host, messages: messagesEl },
    isActiveThread: () => activeFlag,
    syncTabState: noop,
    sendMessage: asyncNoop,
    stopGeneration: asyncNoop,
  };
  const fakeDoc = {
    activeElement: null,
    body: makeEl("body"),
    documentElement: makeEl("html"),
    createElement: tag => {
      const el = makeEl(tag);
      if (String(tag).toLowerCase() === "canvas") {
        el.getContext = () => ({ font: "", measureText: s => ({ width: String(s || "").length * 8 }) });
      }
      return el;
    },
    createTextNode: text => ({ nodeType: 3, textContent: String(text ?? "") }),
    addEventListener: noop,
    removeEventListener: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const fakeWin = {
    addEventListener: noop,
    removeEventListener: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };

  await withHarnessMocks(
    createCommonBaseMocks({
      doc: fakeDoc,
      paneRegMock: createPaneRegistryStub(pane.state, { mainPane: pane }).mock,
      extra: {
        "session-files.js": { createWorkspaceBranch: asyncNoop },
        "core/overlay-coordinator.js": { registerOverlay: () => noop },
        "core/state.js": {
          getConnected: () => true,
          getPageLeaving: () => false,
          session: { device: { id: "device-a" } },
          getSidebar: () => null,
        },
        "features/approval-deck.js": {
          cancelQuestionAutoAdvance: noop,
          closeApprovalDeckOverlays: noop,
          expandComposerForApprovalEditing: () => false,
          getApprovalPanelMode: () => "card",
          hasActiveApprovalRequests: () => false,
          resetApprovalPanelState: noop,
          setApprovalPanelMode: noop,
        },
        "features/conversation/compaction.js": {
          compactionInProgress: () => compactionState.state === "running",
          compactionLocked: () => ["pending", "running", "unknown"].includes(compactionState.state),
          compactionQueueSendReason: () => compactionSendReason,
          currentCompaction: () => compactionState,
        },
        "features/conversation/receipt-context.js": {
          receiptActivityForPayload: () => null,
          receiptActivityForThread: () => null,
        },
        "features/conversation/session-model.js": {
          isSessionMissing: () => false,
          resolveSessionComposerMode: () => ({ action: "send", queueMode: false }),
        },
        "features/goal/state.js": {
          antigravityUnsupportedGoalControl: () => false,
          goalComposerPlaceholder: () => "",
        },
        "features/messages/media-state.js": { openImagePreview: noop },
        "features/messages/message-edit.js": { editingMessage: null, queuedEditSubmittingAction: () => null },
        "features/queue/queued-edit.js": { maybeEditLastQueuedMessageFromKeydown: () => false, undoQueuedMessageEdit: asyncNoop },
        "features/queue/state.js": {
          editingQueuedMessage: null,
          getPaneEditingQueuedMessage: () => null,
          setPaneEditingQueuedMessage: noop,
        },
        "features/session/action-capabilities.js": {
          antigravityCommandSupported: () => false,
          claudeCommandSupported: () => false,
        },
        "features/session/capabilities.js": {
          activeBackend: () => backendMode,
          backendCapability: () => true,
          backendConnected: () => true,
          claudeNativeQueue: () => false,
          conversationBackend: () => backendMode,
          privateInputScope: () => "device-a",
          queueCapability: () => true,
          threadReadOnly: () => false,
          threadReadOnlyMessage: () => "",
        },
        "features/session/connection-state.js": {
          recordRuntimeDiagnostic: (name, fields) => events.push({ name, fields }),
          stream: { readyState: 1 },
        },
        "features/session/instances.js": {
          activeInstanceId: () => `${backendMode}:local`,
          conversationInstanceId: () => `${backendMode}:local`,
          newChatBackendOptions: () => [],
          sessionInstanceEnabled: () => true,
          threadInstanceConfirmed: () => true,
        },
        "features/session/related-state.js": { relatedSessionView: null },
        "features/session/related.js": { sideThreadExpired: () => false },
        "features/session/thread-cache.js": { currentThreadDisplay: () => pane.state.thread },
        "features/shell-state.js": { sessionMenu: null, sessionTools: null },
        "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
        "features/composer/claude-usage.js": { mountClaudeUsage: () => ({ render: noop, dispose: noop }) },
        "features/composer/composer.js": {
          mountComposerScroll: () => ({ expand: noop, dispose: noop }),
          syncComposerMetrics: noop,
        },
        "features/composer/creation-state.js": {
          creationBackend: () => backendMode,
          creationInstanceId: () => `${backendMode}:local`,
          creationProject: () => "",
          newChatProjectOptions: () => [],
          setCreationBackend: noop,
          setCreationInstanceId: noop,
          setCreationProject: noop,
        },
        "features/composer/drafts.js": { draftKey: () => "main", rememberDraft: noop },
        "features/composer/file-mentions.js": { normalizeFileMentionPath: p => p },
        "features/composer/model-catalog.js": {
          applyModelCatalogForContext: noop,
          effectiveModelCatalogForContext: () => ({
            models: [],
            loadedAt: modelsLoadedAtValue,
            retryAt: 0,
            promise: null,
            defaults: {},
          }),
          modelContext: () => ({}),
          modelContextKey: () => `${backendMode}:local`,
        },
        "features/composer/model-choice.js": {
          availableModelRows: () => [],
          currentEffort: () => "medium",
          currentModel: () => null,
          currentModelId: () => "",
          effortChoicesForModel: () => [],
          fastEnabledForModel: () => false,
          fastModeControlsForModel: () => ({ supported: false, enabled: false }),
          modelButtonLabel: () => "模型",
          modelTitleForMenu: () => "模型",
          resolveComposerEffortSelection: () => "medium",
          supportsModelFastMode: () => false,
        },
        "features/composer/options-state.js": {
          get modelsLoadedAt() { return modelsLoadedAtValue; },
          permissionSelections: new Map(),
          permissionWrites: new Map(),
          remoteFastState: null,
          remoteFastWriting: false,
          selectedDraftFast: null,
          selectedEffort: null,
          selectedModel: null,
        },
        "features/composer/prompt-editor.js": {
          blurPromptForApproval: noop,
          clearPromptEditor: noop,
          destroyProseMirrorPrompt: noop,
          focusPromptEditor: noop,
          getPromptPmView: () => null,
          insertPromptFileMention: noop,
          insertPromptGoal: noop,
          insertPromptInlineQuote: noop,
          insertPromptSkill: noop,
          mountProseMirrorPrompt: () => ({ view: { state: { doc: { textContent: "" } } }, destroy: noop }),
          pastePromptCodexSkills: noop,
          pastePromptInlineMentions: noop,
          promptPlainText: el => String(el?._text ?? ""),
          registerPromptEditorHandlers: noop,
          resizeEditorInput: noop,
          resolvePromptSelectionRange: () => null,
          sameSkills: () => true,
          serializeComposerPromptParts: text => ({ prompt: text, skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
          serializePromptSelectionForClipboard: () => null,
          setPromptSelection: noop,
          syncPromptContent: (el, value) => { if (el) el._text = String(value ?? ""); },
          syncSelectedSkillsFromPrompt: noop,
        },
        "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "" },
        "features/composer/selected-skills.js": { renderSelectedSkills: noop },
        "features/composer/session-aux-controller.js": {
          createSessionAuxController: () => new Proxy({
            renderGoalStatus: noop,
            renderPendingArea: noop,
            renderQueueArea: noop,
            renderScheduledArea: noop,
            renderApprovals: noop,
            syncMetrics: noop,
            fitApprovalArea: noop,
            syncPendingFeedbackTimer: noop,
            dispose: noop,
          }, { get: (t, p) => (p in t ? t[p] : noop) }),
        },
        "features/composer/session-menu-controller.js": {
          createSessionMenuController: () => new Proxy({
            closeAll: noop,
            closeSkillMenu: noop,
            updateSkillMenu: noop,
            closeFileMentionMenu: noop,
            updateFileMentionMenu: noop,
            refitMenus: noop,
            dispose: noop,
          }, { get: (t, p) => (p in t ? t[p] : noop) }),
        },
        "features/composer/session-send-controller.js": {
          createSessionSendController: () => new Proxy({
            isFastWriting: () => false,
            isSending: () => false,
            isStopping: () => false,
            hasPendingReceipt: () => Boolean(pendingReceipt),
            currentPendingReceipt: () => pendingReceipt,
            isReceiptSending: () => false,
            getPendingReceipt: () => pendingReceipt,
            send: asyncNoop,
            stop: asyncNoop,
            rememberDraft: noop,
            clearSubmittedInput: noop,
            dispose: noop,
          }, { get: (t, p) => (p in t ? t[p] : noop) }),
        },
        "features/composer/skill-catalog.js": {
          availableSkillsForContext: () => [],
          setSelectedSkills: noop,
        },
        "features/conversation/pending-state.js": {
          get pending() { return pendingReceipt; },
        },
        "features/quotes/model.js": {
          quoteConflictReason: () => "",
          splitQuotesByPlacement: () => ({ blockQuotes: [], inlineQuotes: [] }),
        },
        "features/quotes/render.js": {
          renderQuoteChipStrip: noop,
        },
        "features/settings/shared-state.js": {
          sharedSettingsState: { settings: {} },
        },
      },
    }),
    async loader => {
      const { createSessionComposer } = await loader.importModule("features/composer/session-composer.js");
      const composer = createSessionComposer(pane, pane.capabilities, { deferInitialUpdate: true });
      const promptEl = composer.refs.prompt;
      const sendBtn = composer.refs.sendBtn;
      promptEl.value = "不应进入日志的私人正文";
      const update = () => composer.updateComposer();

      update();
      assert.equal(sendBtn.disabled, true);
      assert.equal(events.at(-1).fields.blockedBy, "thread-not-loaded");
      pane.state.thread = { id: "main" };
      update();
      assert.equal(sendBtn.disabled, false);
      assert.equal(events.at(-1).fields.blockedBy, "ready");
      promptEl.value += "继续编辑";
      update();
      assert.equal(events.length, 2, "普通输入不得逐键刷日志");
      pendingReceipt = receipt;
      update();
      assert.equal(sendBtn.disabled, true);
      assert.equal(events.at(-1).fields.blockedBy, "pending-receipt");
      assert.equal(pendingReceipt, receipt, "记录诊断不能解除未知回执锁");
      pendingReceipt = null;
      compactionState = { state: "unknown" };
      compactionSendReason = "等待原压缩回执";
      update();
      assert.equal(sendBtn.disabled, true);
      assert.equal(events.at(-1).fields.blockedBy, "compaction-unknown");
      compactionState = { state: "running", nativeConfirmed: true };
      compactionSendReason = "";
      update();
      assert.equal(sendBtn.disabled, false, "已确认压缩且可排队时不能因诊断改动禁用发送");
      assert.equal(events.at(-1).fields.blockedBy, "ready");
      backendMode = "claude";
      activeFlag = false;
      modelsLoadedAtValue = 0;
      update();
      assert.equal(events.at(-1).fields.blockedBy, "claude-models");
      pane.state.thread.model = "history-model";
      update();
      assert.equal(sendBtn.disabled, false, "历史已知当前模型时，完整目录尚未加载也可续发");
      assert.equal(JSON.stringify(events).includes("私人正文"), false);
      assert.ok(events.every(({ fields }) => Number.isInteger(fields.draftChars) && fields.attachmentCount === 0));
      composer.dispose?.();
    },
    { globals: { document: fakeDoc, window: fakeWin, matchMedia: fakeWin.matchMedia } }
  );
});


for (const source of ["visibility", "cancelled-navigation", "pagehide-visible", "pagehide-pageshow"])
  test(`${source}通过实际生命周期事件恢复读取，保留草稿与未知回执`, async () => {
    const h = await connectionRecoveryHarness(), pending = h.context.pending;
    h.context.connected = true;
    h.context.startConnectionPoll("device-a");
    if (source === "cancelled-navigation") h.fire("beforeunload");
    if (source.startsWith("pagehide")) h.fire("pagehide");
    h.context.document.hidden = true;
    h.fire("visibilitychange");
    h.context.document.hidden = false;
    if (source === "pagehide-pageshow") h.fire("pageshow");
    else h.fire("visibilitychange");
    await settle();
    assert.equal(h.context.pageLeaving, false);
    assert.equal(h.probes.length, 1, "恢复后必须实际发起连接读取，不能只恢复界面可见性");
    h.probes[0].resolve(h.snapshot());
    await settle();
    assert.equal(h.threadReads.length, 1);
    assert.equal(h.historyReads.length, 1);
    h.completeRead(0);
    await settle();
    assert.equal(h.context.thread.requests[0].id, h.question.id);
    assert.equal(h.context.pending, pending);
    assert.equal(h.pendingWrite.signal.aborted, false);
    assert.equal(h.context.drafts.get("main"), "保留普通草稿");
    assert.equal(h.context.questionDrafts.get(h.question.id), "保留未提交回答");
    assert.equal(h.writes.length, 0);
  });


for (const source of ["open", "resync", "reconnected", "resume", "online", "manual"])
  test(`${source}恢复先完成连接探测，再自动读出原问题，未决写和草稿保持`, async () => {
    const h = await connectionRecoveryHarness(), pending = h.context.pending;
    const recovery = h.recover(source);
    await settle();
    assert.equal(h.probes.length, 1);
    assert.equal(h.threadReads.length, 0, "探测尚未完成时不得先派发当前会话读取");
    assert.equal(h.historyReads.length, 0, "探测尚未完成时不得先消耗历史刷新机会");
    assert.equal(h.sidebarReads.length, 0);
    assert.equal(h.context.refreshRequest, null);
    assert.deepEqual(h.context.thread.requests, []);
    h.probes[0].resolve(h.snapshot());
    await settle();
    assert.equal(h.context.connected, true);
    assert.equal(h.threadReads.length, 1);
    assert.equal(h.historyReads.length, 1);
    h.completeRead(0);
    await recovery;
    await settle();
    assert.equal(h.context.thread.requests[0].id, h.question.id);
    assert.equal(h.frames.some(ids => ids.includes(h.question.id)), true);
    assert.equal(h.context.pending, pending);
    assert.equal(h.context.pending.state, "unknown");
    assert.equal(h.pendingWrite.signal.aborted, false);
    assert.equal(h.context.drafts.get("main"), "保留普通草稿");
    assert.equal(h.context.questionDrafts.get(h.question.id), "保留未提交回答");
    assert.equal(h.writes.length, 0);
    assert.equal(h.notices.length, 0);
  });


for (const [label, invalidate, latest] of [
  ["旧事件流", context => { context.stream = { readyState: 1 }; }],
  ["旧原生连接代次", context => { ++context.nativeConnectionVersion; }],
  ["旧连接周期", context => { ++context.connectionCycleVersion; }],
  ["旧轮询代次", context => { ++context.connectionPollVersion; }],
  ["已离开页面", context => { context.pageLeaving = true; }],
  ["设备授权已更换", context => { context.session = { device: { id: "device-b", createdAtMs: 1 } }; }],
  ["同设备授权范围已更换", () => {}, { device: { id: "device-a", createdAtMs: 2 } }],
])
  test(`${label}的探测结果不得派生当前会话或历史读取`, async () => {
    const h = await connectionRecoveryHarness(), pending = h.context.pending;
    h.context.connected = true;
    h.recover("online");
    await settle();
    assert.equal(h.probes.length, 1);
    invalidate(h.context);
    h.probes[0].resolve(h.snapshot(latest));
    await settle();
    assert.equal(h.threadReads.length, 0);
    assert.equal(h.historyReads.length, 0);
    assert.equal(h.sidebarReads.length, 0);
    assert.equal(h.context.pending, pending);
    assert.equal(h.context.drafts.get("main"), "保留普通草稿");
    assert.equal(h.writes.length, 0);
  });


for (const [label, source, prepare, latest] of [
  ["WS仍在连接时手动刷新", "manual", context => { context.stream.readyState = 0; }, {}],
  ["原生尚未就绪时open核对原回执", "open", () => {}, { serviceConnected: false }],
])
  test(`${label}只要session探测已应用就允许补读原问题`, async () => {
    const h = await connectionRecoveryHarness(), pending = h.context.pending;
    prepare(h.context);
    const recovery = h.recover(source);
    await settle();
    assert.equal(h.probes.length, 1);
    assert.equal(h.threadReads.length, 0);
    assert.equal(h.historyReads.length, 0);
    h.probes[0].resolve(h.snapshot(latest));
    await settle();
    assert.equal(h.context.connected, false);
    assert.equal(h.threadReads.length, 1, "已应用session结果后不得额外用WS或原生状态封锁读取");
    assert.equal(h.historyReads.length, 1);
    if (source === "open")
      assert.deepEqual(h.receiptChecks, ["original-receipt"], "原回执核对不等待原生ready或全文读取完成");
    h.completeRead(0);
    await recovery;
    await settle();
    assert.equal(h.context.thread.requests[0].id, h.question.id);
    assert.equal(h.context.pending, pending);
    assert.equal(h.context.drafts.get("main"), "保留普通草稿");
    assert.equal(h.context.questionDrafts.get(h.question.id), "保留未提交回答");
    assert.equal(h.writes.length, 0);
  });


test("open探测被冷却拒绝后，既有轮询恢复连接会补出原问题，连续在线轮询不重复读全文", async () => {
  const h = await connectionRecoveryHarness(), pending = h.context.pending;
  const opened = h.recover("open");
  await settle();
  const unavailable = Object.assign(new Error("所有线路仍在冷却"), { notSubmitted: true });
  h.probes[0].reject(unavailable);
  await opened;
  assert.equal(h.context.connected, false);
  assert.equal(h.threadReads.length, 0);
  assert.equal(h.historyReads.length, 0);
  assert.equal(h.sidebarReads.length, 0);
  h.context.startConnectionPoll("device-a");
  const restored = h.poll();
  await settle();
  assert.equal(h.probes.length, 2);
  h.probes[1].resolve(h.snapshot());
  await settle();
  assert.equal(h.context.connected, true);
  assert.equal(h.threadReads.length, 1);
  assert.equal(h.historyReads.length, 1);
  h.completeRead(0);
  await restored;
  await settle();
  assert.equal(h.context.thread.requests[0].id, h.question.id);
  assert.equal(h.frames.some(ids => ids.includes(h.question.id)), true);
  for (let index = 2; index < 4; index++) {
    const online = h.poll();
    await settle();
    assert.equal(h.probes.length, index + 1);
    h.probes[index].resolve(h.snapshot());
    await online;
  }
  assert.equal(h.threadReads.length, 1, "持续在线的轮询只更新连接与侧栏，不重复读取全文");
  assert.equal(h.historyReads.length, 1);
  assert.equal(h.context.pending, pending);
  assert.equal(h.context.pending.state, "unknown");
  assert.equal(h.pendingWrite.signal.aborted, false);
  assert.equal(h.context.drafts.get("main"), "保留普通草稿");
  assert.equal(h.context.questionDrafts.get(h.question.id), "保留未提交回答");
  assert.equal(h.writes.length, 0);
});


test("连接一直在线但只恢复旧消息、会话设置缺失时，既有轮询自动补读并保留草稿", async () => {
  const h = await connectionRecoveryHarness();
  h.context.connected = true;
  h.context.thread = null;
  h.context.transcriptChecking = true;
  h.context.startConnectionPoll("device-a");
  const poll = h.poll();
  await settle();
  h.probes[0].resolve(h.snapshot());
  await poll;
  await settle();
  assert.equal(h.threadReads.length, 1, "连接成功不能掩盖当前会话设置仍未取得");
  assert.equal(h.historyReads.length, 1);
  h.completeRead(0);
  await settle();
  assert.equal(h.context.thread.id, "main");
  assert.equal(h.context.drafts.get("main"), "保留普通草稿");
  assert.equal(h.writes.length, 0);
});


test("恢复补读失败后下次在线探测重试读取，成功后停止补读而不重发消息", async () => {
  const h = await connectionRecoveryHarness(), pending = h.context.pending;
  h.context.connected = true;
  h.context.startConnectionPoll("device-a");
  h.recover("online");
  await settle();
  h.probes[0].resolve(h.snapshot());
  await settle();
  assert.equal(h.threadReads.length, 1);
  h.threadReads[0].reject(Object.assign(new Error("暂时无法读取会话设置"), { code: 503 }));
  await settle();
  const retry = h.poll();
  await settle();
  h.probes[1].resolve(h.snapshot());
  await retry;
  await settle();
  assert.equal(h.threadReads.length, 2, "首次恢复失败后不能永远只刷新连接和侧栏");
  h.completeRead(1);
  await settle();
  const settled = h.poll();
  await settle();
  h.probes[2].resolve(h.snapshot());
  await settled;
  assert.equal(h.threadReads.length, 2, "成功后不增加持续全文轮询");
  assert.equal(h.context.pending, pending);
  assert.equal(h.pendingWrite.signal.aborted, false);
  assert.equal(h.writes.length, 0);
});


test("再次点击当前会话也提交已读，不能被同会话快速返回路径跳过", async () => {
  const h = await sideCreationNavigationHarness(), reads = [];
  h.context.markVisibleThreadRead = async (...args) => reads.push(args);
  h.context.thread = { id: "main", title: "M", status: { type: "idle" }, hasUnreadTurn: true };
  await h.context.selectThread("main");
  assert.equal(reads.length, 1);
  assert.equal(reads[0][0], "main");
  assert.equal(reads[0][1].opened, true);
});


test("PC 打开侧边会话交给右侧标签，不切换主会话、不改主草稿和历史", async () => {
  const h = await sideCreationNavigationHarness(), opened = [];
  const beforeHistory = JSON.stringify(h.historyEntries), beforeDraft = h.prompt.value;
  h.context.sessionTools = { openSideThread: item => { opened.push(item); return true; } };
  let ready = false;
  await h.context.openRelatedThread({ id: "side-one", title: "侧边一" }, "side", "main",
    { onViewReady: () => { ready = true; } });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].id, "side-one");
  assert.equal(h.context.selectedId, "main");
  assert.equal(h.context.relatedSessionView, null);
  assert.equal(h.prompt.value, beforeDraft);
  assert.equal(JSON.stringify(h.historyEntries), beforeHistory);
  assert.equal(ready, true);
});


test("侧边关联读取不完整时保留持久标签，完整列表才确认已移除", async () => {
  const h = await sideCreationNavigationHarness(), c = h.context, closed = [];
  const scope = c.privateInputScope(c.session);
  c.sessionTools = { closeThread: id => closed.push(id) };
  c.relatedThreadViews.set("saved", { scope, threadId: "saved", kind: "side",
    parentThreadId: "main", ephemeral: false });
  c.relatedThreadViews.set("temporary", { scope, threadId: "temporary", kind: "side",
    parentThreadId: "main", ephemeral: true });
  c.adoptRelatedMenu({ threadId: "main", subagents: [], sideThreads: [], sideThreadsComplete: false });
  await settle();
  assert.deepEqual(closed, ["temporary"]);
  closed.length = 0;
  c.adoptRelatedMenu({ threadId: "main", subagents: [], sideThreads: [], sideThreadsComplete: true });
  await settle();
  assert.ok(closed.includes("saved"));
});


test("关联列表和名称事件同步侧边标签标题，不依赖当前选中的会话", async () => {
  const h = await sideCreationNavigationHarness(), c = h.context, titles = [];
  c.sessionTools = { updateThreadTitle: (...values) => titles.push(values), closeThread: noop };
  c.adoptRelatedMenu({ threadId: "main", subagents: [], sideThreads: [
    { id: "side-a", title: "列表中的新名称", ephemeral: true }
  ] });
  assert.deepEqual(titles, [["side-a", "列表中的新名称", "related"]]);
  c.receive({ method: "thread/name/updated", params: { threadId: "side-a", name: "命名事件的新名称" } });
  assert.deepEqual(titles.at(-1), ["side-a", "命名事件的新名称"]);
  assert.equal(c.selectedId, "main");
  c.selectedId = "side-a"; c.thread = { id: "side-a", viewKind: "side", title: "旧名称" };
  c.receive({ method: "thread/name/updated", params: { threadId: "side-a", name: "当前侧边新名称" } });
  assert.equal(c.thread.title, "当前侧边新名称");
  assert.deepEqual(titles.at(-1), ["side-a", "当前侧边新名称"], "名称变化立即同步已打开标签，不依赖运行状态变化");
});


test("临时侧边关闭回执确认后清理对应标签，未确认关闭时保留", async () => {
  const h = await sideCreationNavigationHarness(), c = h.context, closed = [];
  c.sessionTools = { closeThread: (...values) => closed.push(values) };
  const record = { id: "close-temporary", action: "closeSideThread", parentThreadId: "main",
    threadId: "temporary-side", scope: c.privateInputScope(c.session), state: "pending" };
  c.relatedThreadOperations.set(c.relatedOperationKey(record), record);
  c.selectedId = "other";
  // 未确认关闭（closed: false）时，回执检查拒绝按成功处理并保留标签
  await c.finishRelatedOperationViaReceipt(record, { ok: true, threadId: record.threadId,
    parentThreadId: "main", closed: false });
  assert.equal(closed.length, 0);
  assert.equal(record.state, "unknown");
  assert.equal(record.terminalUnknown, true);
  assert.match(record.message || "", /回执内容无效/);
  assert.equal(c.relatedThreadOperations.has(c.relatedOperationKey(record)), true);
  // 确认关闭（closed: true, ephemeral: true）后清理对应标签且不切换主会话
  record.state = "pending";
  c.relatedThreadOperations.set(c.relatedOperationKey(record), record);
  await c.finishRelatedOperationViaReceipt(record, { ok: true, threadId: record.threadId,
    parentThreadId: "main", closed: true, ephemeral: true });
  assert.deepEqual(closed, [["temporary-side", "side", null]]);
  assert.equal(c.selectedId, "other");
});


test("确认关闭侧边会话时关闭同文档标签，手机整页查看中则返回主会话", async () => {
  const h = await sideCreationNavigationHarness(), c = h.context, closed = [];
  c.selectedId = "main";
  c.sessionTools = { closeThread: (...args) => closed.push(args) };
  await c.retireNativeSideThreads(["temporary-side"]);
  assert.deepEqual(closed, [["temporary-side", "side", null]], "同文档侧边标签同步卸载");
  assert.equal(c.selectedId, "main", "主会话视图不变");
  // 手机整页查看该侧边时先标记为只读已关闭，再自动返回父会话
  c.selectedId = "temporary-side";
  c.relatedSessionView = { threadId: c.selectedId, kind: "side", parentThreadId: "main",
    ephemeral: true, scope: c.privateInputScope(c.session) };
  c.thread = { id: c.selectedId, viewKind: "side" };
  c.threadUpdates.length = 0;
  await c.retireNativeSideThreads(["temporary-side"]);
  const closedSnapshot = c.threadUpdates.find(item => item?.id === "temporary-side");
  assert.equal(closedSnapshot?.sideThreadClosed, true);
  assert.equal(closedSnapshot?.readOnly, true);
  assert.equal(c.selectedId, "main");
});


test("菜单失败快照保留上次持久侧边行，临时侧边不由旧快照复活", async () => {
  const snapshots = [];
  let now = 10000;
  const loadQueue = [
    { ok: true, threadId: "main", completedSubagentCount: 0, sideThreads: [{ id: "saved", ephemeral: false }, { id: "temporary", ephemeral: true }], sideThreadsComplete: true, subagents: [] },
    { ok: true, threadId: "main", completedSubagentCount: 0, sideThreads: [{ id: "new", ephemeral: false }], sideThreadsComplete: false, subagents: [] },
    { ok: true, threadId: "main", completedSubagentCount: 0, sideThreads: [], sideThreadsComplete: true, subagents: [] },
  ];
  await withHarnessMocks(
    {
      "platform.js": { isAndroidContainer: () => false },
      "ui/position.js": { menuHorizontalLeft: () => 0 },
      "ui/icons.js": { icon: makeIcon },
      "format.js": { formatDurationMs: () => "1s" },
      "session-status.js": { normalizeSessionStatus: () => null, sessionStatusPresentation: () => ({ state: "idle", label: "" }) },
      "background-tasks.js": { backgroundTaskCount: () => null, normalizeBackgroundTasks: () => [], updateSessionMenuAria: noop },
    },
    async loader => {
      const { mountSessionMenu } = await loader.importModule("session-menu.js");
      const menuApi = mountSessionMenu({
        trigger: makeEl("button"),
        getContext: () => ({
          deviceId: "dev", cacheScope: "scope", threadId: "main", connected: true,
          subagentsEnabled: true, sideThreadsEnabled: true, relatedScope: "dev:1",
        }),
        load: async () => loadQueue.shift(),
        onData: data => snapshots.push(Array.from(data.sideThreads, item => item.id)),
        openChanges: noop, openFiles: noop, openBrowser: noop,
      });
      await menuApi.refresh({ background: true });
      assert.deepEqual(snapshots.at(-1), ["saved", "temporary"]);
      now += 3000;
      await menuApi.refresh({ background: true });
      assert.deepEqual(snapshots.at(-1), ["new", "saved"]);
      now += 3000;
      await menuApi.refresh({ background: true });
      assert.deepEqual(snapshots.at(-1), []);
      menuApi.dispose();
    },
    {
      globals: {
        Date: class extends Date { static now() { return now; } },
        window: { addEventListener: noop, removeEventListener: noop, innerWidth: 1200, innerHeight: 800 },
        document: {
          body: makeEl("body"), hidden: false, activeElement: null,
          createElement: tag => makeEl(tag), addEventListener: noop, removeEventListener: noop,
          querySelector: () => null, querySelectorAll: () => [],
        },
        matchMedia: () => ({ matches: false }),
        setInterval: () => 1, clearInterval: noop, setTimeout: () => 1, clearTimeout: noop,
      },
    }
  );
});


test("持久侧边关闭的迟到回执绑定原主会话，关闭隐藏标签不操作当前会话", async () => {
  const h = await sideCreationNavigationHarness(), c = h.context, calls = [];
  const record = { id: "close-record", action: "closeSideThread", parentThreadId: "main",
    threadId: "saved-side", scope: c.privateInputScope(c.session), state: "pending" };
  c.relatedThreadOperations.set(c.relatedOperationKey(record), record);
  c.selectedId = "other";
  c.sessionTools = { closeThread: (...values) => calls.push(values) };
  await c.finishRelatedOperationViaReceipt(record, { ok: true, threadId: "saved-side", parentThreadId: "main",
    closed: true, ephemeral: false, historyRetained: true });
  assert.deepEqual(calls, [["saved-side", "side", "main"]]);
  assert.equal(c.selectedId, "other");

  // 真实 mountSessionTools 验证 closeThread 绑定原主会话上下文且更换授权后拒绝应用旧关闭回执
  const workspace = makeEl("div", "workspace");
  const body = makeEl("body");
  body.append(workspace);
  let ctxState = {
    threadId: "main", deviceId: "device", connected: true, readOnly: false,
    cwd: "E:/repo", backend: "codex", instanceId: "codex:local",
  };
  let disposedPaneCount = 0;
  await withHarnessMocks(
    createCommonBaseMocks({
      extra: {
        "session-files.js": { mountSessionFiles: () => ({ updateContext: noop, openFile: noop, dispose: noop }) },
        "file-viewer.js": { mountFileViewer: () => ({ openFile: noop, dispose: noop }) },
        "ui/position.js": { menuHorizontalLeft: () => 0 },
        "format.js": { formatDurationMs: () => "1s" },
      },
    }),
    async loader => {
      const { mountSessionTools } = await loader.importModule("session-tools.js");
      const tools = mountSessionTools({
        workspace,
        trigger: makeEl("button"),
        getContext: () => ({ ...ctxState }),
        beforeOpen: noop,
        request: async () => ({}),
        mountConversationPane: () => ({
          id: `side-pane-${disposedPaneCount + 1}`,
          root: makeEl("div"),
          open: noop,
          setVisible: noop,
          setConnection: noop,
          updateTitle: noop,
          focusComposer: noop,
          dispose: () => { disposedPaneCount += 1; },
        }),
      });
      tools.openSideThread({ id: "saved-side", title: "持久侧边", parentThreadId: "main" });
      ctxState = { ...ctxState, threadId: "other" };
      tools.updateContext();
      tools.openSideThread({ id: "other-side", title: "另一侧边", parentThreadId: "other" });
      assert.equal(disposedPaneCount, 0);
      // 关闭原主会话 main 的隐藏标签 saved-side，不影响当前 other 上下文
      tools.closeThread("saved-side", "side", "main");
      assert.equal(disposedPaneCount, 1);
      // 更换授权后、尚未 updateContext 清空旧 contexts 前调用 closeThread("other-side", "side", "other")
      // 必须命中 authorizationKey !== authorizationIdentity() 跨授权守卫，不得关闭旧授权标签
      ctxState = { ...ctxState, deviceId: "new-device" };
      const beforeGuard = disposedPaneCount;
      tools.closeThread("other-side", "side", "other");
      assert.equal(disposedPaneCount, beforeGuard, "跨授权调用 closeThread 必须命中授权守卫");
      // updateContext 切换授权后，旧主会话的关闭回执同样不得误关当前新授权的同名标签
      tools.updateContext();
      tools.openSideThread({ id: "saved-side", title: "新授权侧边", parentThreadId: "other" });
      const before = disposedPaneCount;
      tools.closeThread("saved-side", "side", "main");
      assert.equal(disposedPaneCount, before, "更换授权后不得应用旧关闭回执");
      tools.dispose();
    },
    {
      globals: {
        document: {
          body, hidden: false, activeElement: null, documentElement: makeEl("html"),
          createElement: tag => makeEl(tag), addEventListener: noop, removeEventListener: noop,
          querySelector: () => null, querySelectorAll: () => [],
        },
        window: {
          innerWidth: 1280, innerHeight: 800,
          addEventListener: noop, removeEventListener: noop,
          matchMedia: query => ({ matches: String(query || "").includes("min-width"), addEventListener: noop, removeEventListener: noop }),
        },
        matchMedia: query => ({ matches: String(query || "").includes("min-width") }),
        localStorage: createMemoryStorage(),
        sessionStorage: createMemoryStorage(),
      },
    }
  );
});


test("菜单及正文打开子智能体交给右侧只读标签，不切换主会话、草稿和历史", async () => {
  const h = await sideCreationNavigationHarness(), opened = [];
  const beforeHistory = JSON.stringify(h.historyEntries), beforeDraft = h.prompt.value;
  h.context.sessionTools = {
    openSubagent: (item, options) => { opened.push({ item, options }); return true; },
    openSideThread: () => assert.fail("子智能体不能被当成可写侧边会话"),
  };
  let ready = false;
  await h.context.openRelatedThread({ id: "agent-one", name: "子智能体一", ephemeral: true }, "subagent", "main",
    { onViewReady: () => { ready = true; } });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].item.id, "agent-one");
  assert.equal(opened[0].item.ephemeral, true);
  assert.equal(opened[0].options.reveal, true);
  assert.equal(h.context.selectedId, "main");
  assert.equal(h.context.relatedSessionView, null);
  assert.equal(h.prompt.value, beforeDraft);
  assert.equal(JSON.stringify(h.historyEntries), beforeHistory);
  assert.equal(ready, true);
  h.context.subagentsEnabled = () => false;
  await h.context.openRelatedThread({ id: "agent-two" }, "subagent", "main");
  assert.equal(opened.length, 1, "能力关闭后不能打开子智能体标签");
});


test("新建侧边继承主会话尚未发送的模型和深度，创建后更改主会话不改原请求", async () => {
  const h = await sideCreationNavigationHarness();
  h.context.thread.model = "parent-previous";
  h.context.thread.reasoningEffort = "low";
  h.context.currentModelId = () => "parent-selected";
  h.context.currentEffort = () => "xhigh";
  const operation = h.start();
  assert.equal(h.writes.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.writes[0].payload)),
    { threadId: "main", model: "parent-selected", reasoningEffort: "xhigh" });
  h.context.currentModelId = () => "later-choice";
  await h.complete(operation);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].payload.model, "parent-selected");
});


test("侧边创建等待主会话权限保存，重复点击仅创建一次", async () => {
  const h = await sideCreationNavigationHarness();
  let finish;
  h.context.permissionWrites.set("main", { scope: h.context.privateInputScope(h.context.session),
    completion: new Promise(resolve => { finish = resolve; }) });
  const first = h.start(), second = h.start();
  assert.equal(h.writes.length, 0);
  assert.equal(h.context.relatedThreadOperations.size, 0);
  finish(true);
  await h.settle();
  assert.equal(h.writes.length, 1);
  await h.complete(first);
  await second.promise;
});


test("等待主会话权限期间保存失败或切换会话，不创建侧边也不留待核对操作", async () => {
  for (const changedThread of [false, true]) {
    const h = await sideCreationNavigationHarness();
    let finish;
    h.context.permissionWrites.set("main", { scope: h.context.privateInputScope(h.context.session),
      completion: new Promise(resolve => { finish = resolve; }) });
    const operation = h.start();
    if (changedThread) h.context.selectedId = "other";
    finish(changedThread);
    await operation.promise;
    assert.equal(h.writes.length, 0);
    assert.equal(h.context.relatedThreadOperations.size, 0);
    assert.equal(h.context.sideCreationView, null);
  }
});


test("PC 新建侧边直接显示右侧等待标签，成功沿用原回执且主会话始终可操作", async () => {
  const h = await sideCreationNavigationHarness(), opened = [];
  let closed = 0;
  h.context.sessionTools = {
    openSideCreation: () => ({ update() {}, close: () => closed++ }),
    openSideThread: item => { opened.push(item); return true; },
  };
  const operation = h.start();
  assert.ok(operation.view.dock);
  assert.equal(h.workspace.inert, false);
  assert.equal(h.body.children.length, 0);
  assert.equal(h.historyEntries.length, 1);
  await h.context.runRelatedOperation("createSideThread");
  assert.equal(h.writes.length, 1, "同一待确认创建不能重复派发");
  h.prompt.value = "等待期间继续编辑的主会话草稿";
  await h.complete(operation);
  assert.equal(h.context.selectedId, "main");
  assert.equal(h.prompt.value, "等待期间继续编辑的主会话草稿");
  assert.equal(h.historyEntries.length, 1);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].id, "created-side");
  assert.equal(closed, 1);
  assert.equal(h.context.sideCreationView, null);
  assert.equal(operation.record.autoOpen, true);
});


test("PC 关闭新建等待标签后，迟到成功只登记侧边关系，不强行再打开", async () => {
  const h = await sideCreationNavigationHarness(), opened = [];
  let dismiss;
  h.context.sessionTools = {
    openSideCreation: options => { dismiss = options.onClose; return { update() {}, close() {} }; },
    openSideThread: item => { opened.push(item); return true; },
  };
  const operation = h.start();
  dismiss();
  assert.equal(operation.record.autoOpen, false);
  assert.equal(h.context.sideCreationView, null);
  assert.equal(h.context.relatedThreadOperations.size, 1);
  await h.complete(operation);
  assert.equal(opened.length, 0);
  assert.equal(h.context.relatedThreadViews.get("created-side").parentThreadId, "main");
  assert.equal(h.context.selectedId, "main");
  assert.equal(h.backCalls, 0);
  assert.equal(h.writes.length, 1);
});


test("PC 只隐藏等待面板时仍登记并接替创建结果，保留面板隐藏状态", async () => {
  const h = await sideCreationNavigationHarness(), opened = [];
  h.context.sessionTools = {
    openSideCreation: () => ({ isVisible: () => false, update() {}, close() {} }),
    openSideThread: (item, options) => { opened.push({ item, options }); return true; },
  };
  const operation = h.start();
  await h.complete(operation);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].options.reveal, false);
  assert.equal(operation.record.autoOpen, true, "只隐藏面板不能取消原创建操作的接替");
  assert.equal(h.context.selectedId, "main");
  assert.equal(h.writes.length, 1);
});


test("新建侧边快捷键兼容 Ctrl+Alt+S 与 Cmd+Option+S，手机、只读与子智能体面板不触发", async () => {
  const calls = [];
  let targetPane = null;
  let desktopMatch = true;
  let readOnlyFlag = false;
  let canCreateFlag = true;
  const mainState = { creating: false, selectedId: "main", thread: { id: "main" } };
  const paneReg = createPaneRegistryStub(mainState);
  paneReg.mock.conversationPaneFromNode = () => targetPane;

  await withHarnessMocks(
    createCommonBaseMocks({
      paneRegMock: paneReg.mock,
      extra: {
        "core/state.js": { getConnected: () => true, getPageLeaving: () => false, session: { device: { id: "d1" }, capabilities: { serviceSideThreads: true } }, getSidebar: () => null },
        "core/stores.js": { readCache: { get: async () => null }, transcriptCache: { remove: noop } },
        "core/util.js": { randomId: () => "op-shortcut" },
        "ui/mobile-screen.js": {
          acquireWorkspaceInertLock: () => noop, clearMobileScreenRoutes: noop, enterMobileScreen: noop,
          exitMobileScreen: noop, hasTopModalOrPopup: () => false, releaseWorkspaceInertLock: noop, trapMobileScreenTabFocus: () => noop,
        },
        "features/composer/model-choice.js": { currentEffort: () => "", currentModelId: () => "" },
        "features/composer/options-state.js": { permissionWrites: new Map() },
        "features/composer/send-state.js": { pendingFeedbackReady: () => false },
        "features/conversation/live-store.js": { removeLiveThreadStore: noop },
        "features/conversation/selection-state.js": {
          relatedSelectionVersion: 0, setRelatedReturnTranscript: noop, setRelatedSelectionVersion: noop,
          setSuppressAutomaticNewChat: noop, syncThreadHash: noop,
        },
        "features/messages/user-content.js": { markVisibleThreadRead: asyncNoop },
        "features/session/capabilities.js": {
          antigravityThreadId: () => false, normalizeRelatedView: v => v, privateInputScope: () => "d1",
          sideThreadsEnabled: () => true, subagentsEnabled: () => true, threadOwnedElsewhere: () => false,
          threadReadOnly: () => readOnlyFlag, validRelatedThreadId: () => true,
        },
        "features/session/side-panel.js": { requestSideComposerFocus: noop },
        "features/shell-state.js": {
          sessionMenu: { canCreateSideThread: () => canCreateFlag, updateSideThread: noop, removeThread: noop },
          sessionTools: null,
        },
        "features/sidebar/read-state.js": { syncSideThreadUnread: noop },
      },
    }),
    async loader => {
      const [actionsMod, relatedMod] = await Promise.all([
        loader.importModule("core/actions.js"),
        loader.importModule("features/session/related.js"),
      ]);
      actionsMod.registerActions({
        closeComposerMenus: noop,
        mutate: async action => { calls.push(action); return { ok: true, threadId: "created", parentThreadId: "main" }; },
        reloadThread: asyncNoop, renderMessages: noop, renderSidebar: noop,
        retryConnectionRecovery: noop, selectThread: asyncNoop, showWelcome: noop, updateComposer: noop,
      });
      const key = changes => ({
        key: "s", code: "KeyS", ctrlKey: true, altKey: true, metaKey: false,
        preventDefault() { this.defaultPrevented = true; }, ...changes,
      });
      const windows = key();
      assert.equal(relatedMod.handleSideThreadShortcut(windows), true);
      assert.equal(windows.defaultPrevented, true);
      await settle();
      // 每次创建前清空已挂起操作，允许下一轮快捷键独立验证
      const relatedStateMod = await loader.importModule("features/session/related-state.js");
      relatedStateMod.relatedThreadOperations.clear();
      assert.equal(relatedMod.handleSideThreadShortcut(key({ ctrlKey: false, metaKey: true, key: "ß" })), true);
      await settle();
      relatedStateMod.relatedThreadOperations.clear();
      for (const changes of [{ repeat: true }, { isComposing: true }, { shiftKey: true }, { altKey: false },
        { getModifierState: () => true }, { code: "KeyA", key: "a" }])
        assert.equal(relatedMod.handleSideThreadShortcut(key(changes)), false);
      desktopMatch = false;
      assert.equal(relatedMod.handleSideThreadShortcut(key()), false);
      desktopMatch = true;
      readOnlyFlag = true;
      assert.equal(relatedMod.handleSideThreadShortcut(key()), false);
      readOnlyFlag = false;
      canCreateFlag = false;
      assert.equal(relatedMod.handleSideThreadShortcut(key()), false);
      canCreateFlag = true;
      assert.equal(calls.length, 2);
      // 同文档可写侧边面板允许触发创建；只读子智能体面板不得获得创建写入能力
      targetPane = { mode: "subagent" };
      assert.equal(relatedMod.handleSideThreadShortcut(key()), false, "只读子智能体面板不响应新建侧边快捷键");
      targetPane = { mode: "side" };
      assert.equal(relatedMod.handleSideThreadShortcut(key()), true, "同文档可写侧边面板直接触发主会话创建");
      await settle();
      assert.equal(calls.length, 3);
    },
    {
      globals: {
        document: { hidden: false, querySelector: () => null, documentElement: makeEl("html"), body: makeEl("body") },
        window: { addEventListener: noop, removeEventListener: noop },
        matchMedia: () => ({ matches: desktopMatch }),
        sessionStorage: createMemoryStorage(),
      },
    }
  );
});


test("隐藏的侧边标签即使请求打开确认也不标记已读，显示后沿用原确认流程", async () => {
  const calls = [], readNotified = [], synced = [];
  const doc = { hidden: false, documentElement: makeEl("html") };
  const pane = {
    threadId: "side-a",
    disposed: false, visible: false,
    state: {
      thread: { id: "side-a", hasUnreadTurn: true }, historyInitialized: true, historyError: "",
      transcriptChecking: false, followMessages: true, messageVersion: 1,
    },
    callbacks: { onThreadRead: id => readNotified.push(id) },
    syncTabState: force => synced.push(force),
    markThreadReadLocally: ({ threadId, expectedMessageVersion } = {}) => {
      if (pane.disposed || pane.threadId !== threadId || pane.state.thread?.id !== threadId) return false;
      if (expectedMessageVersion !== null && expectedMessageVersion !== pane.state.messageVersion) return false;
      const hadUnread = pane.state.thread.hasUnreadTurn === true;
      pane.state.thread = { ...pane.state.thread, hasUnreadTurn: false };
      pane.syncTabState(true);
      return hadUnread;
    },
  };
  await withHarnessMocks(
    createCommonBaseMocks({
      paneRegMock: createPaneRegistryStub({
        selectedId: "main", thread: { id: "main" }, historyInitialized: true,
        historyError: "", transcriptChecking: false, followMessages: true, messageVersion: 1,
      }).mock,
      extra: {
        "core/state.js": { getConnected: () => true, session: { device: { id: "fixture-device" } }, getSidebar: () => null },
        "features/session/capabilities.js": { isActiveThread: () => false, threadActionReadOnly: () => false },
        "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
        "features/sidebar/list-state.js": {
          readMarkRequests: new Map(),
          recentPrioritySelectionSuppressions: new Set(),
          sidebarReadRefreshSuppressions: new Set(),
        },
        "features/sidebar/read-state.js": {
          markSidebarThreadReadLocally: noop,
          syncSideThreadUnread: noop,
        },
        "features/shell-state.js": { sessionMenu: { markSideThreadRead: noop } },
      },
    }),
    async loader => {
      const [actionsMod, userContentMod] = await Promise.all([
        loader.importModule("core/actions.js"),
        loader.importModule("features/messages/user-content.js"),
      ]);
      actionsMod.registerActions({
        mutate: async (...args) => { calls.push(args); return { ok: true }; },
        renderSidebar: noop,
      });
      await userContentMod.markVisibleThreadRead("side-a", { opened: true, pane });
      assert.equal(calls.length, 0);
      assert.equal(pane.state.thread.hasUnreadTurn, true);
      pane.visible = true;
      await userContentMod.markVisibleThreadRead("side-a", { pane });
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], "markRead");
      assert.equal(pane.state.thread.hasUnreadTurn, false);
      assert.deepEqual(readNotified, ["side-a"]);
      assert.deepEqual(synced, [true]);
    },
    { globals: { document: doc, window: { addEventListener: noop, removeEventListener: noop }, setTimeout: () => 1 } }
  );
});


test("页面可见性监听同步主页面与所有同文档侧边面板租约，手机侧边输入框延迟聚焦一次", async () => {
  const handlers = new Map(), focused = [], presenceCalls = [];
  const doc = {
    hidden: false,
    documentElement: makeEl("html"),
    querySelector: () => null,
    addEventListener: (name, fn) => handlers.set(name, fn),
  };
  const prompt = {
    isConnected: true, isContentEditable: true, disabled: false,
    closest: () => null, focus: options => focused.push(options.preventScroll),
  };
  const mainState = {
    selectedId: "side-a",
    selectionVersion: 1,
    thread: { id: "side-a", viewKind: "side", serviceSide: true },
    creating: false,
  };
  const sessionObj = { device: { id: "d1" }, readOnly: false, capabilities: { sideIdleRelease: true } };
  let syncSidePresenceHook = noop;
  const sidePaneReg = createPaneRegistryStub(mainState, { refs: { prompt } });
  sidePaneReg.mock.syncAllSidePanePresences = leaving => syncSidePresenceHook(leaving);
  await withHarnessMocks(
    createCommonBaseMocks({
      doc,
      paneRegMock: sidePaneReg.mock,
      api: async (path, payload) => { presenceCalls.push({ path, payload }); return { ok: true }; },
      extra: {
        "core/state.js": { getConnected: () => true, getPageLeaving: () => false, session: sessionObj },
        "core/util.js": { randomId: () => "view-1" },
        "features/composer/prompt-editor.js": { focusPromptEnd: () => false, focusPromptEditor: p => p?.focus?.({ preventScroll: true }) },
        "features/session/capabilities.js": {
          backendConnected: () => true,
          privateInputScope: () => "scope",
          threadReadOnly: () => sessionObj.readOnly,
        },
      },
    }),
    async loader => {
      const sidePanelMod = await loader.importModule("features/session/side-panel.js");
      syncSidePresenceHook = leaving => sidePanelMod.syncPaneSidePresence("pane-1", {
        threadId: "pane-side-1",
        thread: { id: "pane-side-1", serviceSide: true },
        visible: !leaving,
      });
      sidePanelMod.installSidePanelMessageListener();
      sidePanelMod.syncPaneSidePresence("pane-1", { threadId: "pane-side-1", thread: { id: "pane-side-1", serviceSide: true }, visible: true });
      presenceCalls.length = 0;
      // 页面可见性与 pagehide/pageshow 同步主页面与全部同文档侧边面板租约
      handlers.get("visibilitychange")();
      handlers.get("pagehide")();
      handlers.get("pageshow")();
      assert.ok(presenceCalls.some(c => c.payload.threadId === "side-a" && c.payload.visible === true));
      assert.ok(presenceCalls.some(c => c.payload.threadId === "side-a" && c.payload.visible === false));
      assert.ok(presenceCalls.some(c => c.payload.threadId === "pane-side-1" && c.payload.visible === false));
      assert.ok(presenceCalls.some(c => c.payload.threadId === "pane-side-1" && c.payload.visible === true));
      // 手机整页侧边延迟聚焦：只读或过期不聚焦，中途交互取消聚焦，解锁后仅聚焦一次
      sessionObj.readOnly = true;
      sidePanelMod.requestSideComposerFocus("side-a");
      sidePanelMod.syncRequestedSideInput();
      assert.equal(focused.length, 0, "只读时不聚焦");
      sessionObj.readOnly = false;
      mainState.thread.sideThreadExpired = true;
      sidePanelMod.requestSideComposerFocus("side-a");
      sidePanelMod.syncRequestedSideInput();
      assert.equal(focused.length, 0, "已过期时不聚焦");
      mainState.thread.sideThreadExpired = false;
      sidePanelMod.requestSideComposerFocus("side-a");
      handlers.get("pointerdown")();
      sidePanelMod.syncRequestedSideInput();
      assert.equal(focused.length, 0, "异步等待期间的新输入意图取消旧聚焦");
      sidePanelMod.requestSideComposerFocus("side-a");
      prompt.disabled = true; sidePanelMod.syncRequestedSideInput();
      prompt.disabled = false; sidePanelMod.syncRequestedSideInput();
      sidePanelMod.syncRequestedSideInput();
      assert.deepEqual(focused, [true], "手机只在输入框可编辑后聚焦一次");
    },
    {
      globals: {
        document: doc,
        window: { addEventListener: (name, fn) => handlers.set(name, fn) },
        setTimeout: () => 1,
        clearTimeout: noop,
      },
    }
  );
});


test("侧边查看租约只为可见页面与同文档可见面板续期，隐藏、切换与旧授权停止续租", async () => {
  let now = 1000, idSeq = 0, scope = "scope-a";
  const timers = new Map(), calls = [];
  const doc = { hidden: false, documentElement: makeEl("html") };
  const mainState = {
    selectedId: "side-a",
    thread: { id: "side-a", serviceSide: true },
    creating: false,
  };
  class FakeDate extends Date { static now() { return now; } }
  await withHarnessMocks(
    createCommonBaseMocks({
      doc,
      paneRegMock: createPaneRegistryStub(mainState).mock,
      api: async (path, payload) => { calls.push({ path, payload }); return { ok: true }; },
      extra: {
        "core/state.js": {
          getConnected: () => true,
          getPageLeaving: () => false,
          session: { device: { id: "device" }, capabilities: { sideIdleRelease: true } },
        },
        "core/util.js": { randomId: () => `page-id-${++idSeq}` },
        "features/composer/prompt-editor.js": { focusPromptEnd: () => false, focusPromptEditor: p => p?.focus?.({ preventScroll: true }) },
        "features/session/capabilities.js": {
          backendConnected: () => true,
          privateInputScope: () => scope,
          threadReadOnly: () => false,
        },
      },
    }),
    async loader => {
      const sidePanelMod = await loader.importModule("features/session/side-panel.js");
      // 1) 同文档多面板租约：隐藏面板不续租，可见后独立 viewId 续租并支持释放
      const sideThreadA = { id: "pane-side-1", serviceSide: true };
      sidePanelMod.syncPaneSidePresence("pane-1", { threadId: "pane-side-1", thread: sideThreadA, visible: false });
      assert.equal(calls.length, 0, "隐藏的同文档侧边面板不能延长查看租约");
      sidePanelMod.syncPaneSidePresence("pane-1", { threadId: "pane-side-1", thread: sideThreadA, visible: true });
      assert.equal(calls[0].payload.threadId, "pane-side-1");
      assert.equal(calls[0].payload.visible, true);
      sidePanelMod.releasePaneSidePresence("pane-1");
      assert.equal(calls[1].payload.visible, false);
      calls.length = 0;
      // 2) 主页面/手机整页侧边租约：可见续租、后台/切换/换授权/离页停止续租
      sidePanelMod.syncSideThreadPresence(); assert.equal(calls[0].payload.visible, true);
      sidePanelMod.syncSideThreadPresence(); assert.equal(calls.length, 1, "普通重绘不重复发送心跳");
      assert.equal([...timers.values()][0].delay, 30000);
      now += 30000; [...timers.values()][0].callback(); assert.equal(calls.length, 2);
      doc.hidden = true; sidePanelMod.syncSideThreadPresence();
      assert.equal(calls.at(-1).payload.visible, false); assert.equal(timers.size, 0);
      doc.hidden = false; sidePanelMod.syncSideThreadPresence();
      mainState.selectedId = "side-b"; mainState.thread = { id: "side-b", serviceSide: true }; sidePanelMod.syncSideThreadPresence();
      assert.equal(calls.at(-2).payload.threadId, "side-a"); assert.equal(calls.at(-2).payload.visible, false);
      assert.equal(calls.at(-1).payload.threadId, "side-b");
      const previous = calls.length; scope = "scope-b"; sidePanelMod.syncSideThreadPresence();
      assert.equal(calls.length, previous + 1, "新授权不能代替旧授权提交隐藏旧页面");
      assert.ok(calls.every((call, index) => call.path === "/api/read/sidePresence"
        && call.payload.sequence === index + 1));
      sidePanelMod.syncSideThreadPresence(true); assert.equal(calls.at(-1).payload.visible, false); assert.equal(timers.size, 0);
    },
    {
      globals: {
        Date: FakeDate,
        document: doc,
        clearTimeout: token => timers.delete(token),
        setTimeout: (callback, delay) => { const token = {}; timers.set(token, { callback, delay }); return token; },
      },
    }
  );
});


test("主会话和侧边的完整请求快照同步审批与异步问答，旧快照不恢复已处理请求", async () => {
  const paneNotified = [], refreshes = [];
  const row = { id: "side-a", hasUnreadTurn: false, priority: { active: true, attentionState: "active" } };
  const other = { id: "other-main", hasUnreadTurn: false, priority: { active: false, attentionState: "idle" } };
  const mainState = {
    creating: false,
    selectedId: row.id,
    followMessages: true,
    questionVersion: 0,
    notifiedQuestions: null,
    thread: { ...row, status: { type: "active" }, requests: [] },
  };
  const paneReg = createPaneRegistryStub(mainState);
  paneReg.mock.notifySidePanesApprovalChanged = id => paneNotified.push(id);
  const sidebarObj = { recent: [row, other], pinnedThreads: [{ ...row }], projects: [{ threads: [{ ...row }] }] };

  await withHarnessMocks(
    createCommonBaseMocks({
      paneRegMock: paneReg.mock,
      extra: {
        "core/state.js": {
          getConnected: () => true,
          getPageLeaving: () => false,
          session: { device: { id: "device" } },
          getSidebar: () => sidebarObj,
        },
        "features/session/capabilities.js": {
          antigravityThreadId: () => false,
          privateInputScope: () => "device",
          threadReadOnly: () => false,
        },
        "features/sidebar/deletion-state.js": { threadDeleted: () => false },
        "features/conversation/receipt-context.js": {
          captureReceiptOwner: () => ({}),
          receiptNotice: noop,
        },
      },
    }),
    async loader => {
      const [actionsMod, reqMod, listStateMod] = await Promise.all([
        loader.importModule("core/actions.js"),
        loader.importModule("features/approval-requests.js"),
        loader.importModule("features/sidebar/list-state.js"),
      ]);
      actionsMod.registerActions({
        renderSidebar: () => refreshes.push(true),
        renderApprovals: () => refreshes.push(true),
        reloadThread: asyncNoop,
        updateComposer: noop,
      });
      const snapshot = requestsRevision => ({ requestsEpoch: "native-epoch", requestsRevision });
      const approval = { id: "approve", method: "item/commandExecution/requestApproval" };
      const question = { id: "ask", method: "remote/requestUserInputAsync" };
      reqMod.applyBlockingRequestsSnapshot(row.id, [approval, question], snapshot(1));
      assert.equal(mainState.thread.requests.length, 2);
      assert.equal(mainState.notifiedQuestions[0].id, question.id);
      assert.equal(listStateMod.sidebarAttentionState(row), "waiting");
      assert.equal(sessionStatusPresentation(mainState.thread).state, "approval");
      assert.equal(paneNotified.at(-1), row.id, "请求快照变化立即广播到同文档侧边面板");
      assert.equal(listStateMod.sidebarAttentionState(sidebarObj.pinnedThreads[0]), "waiting");
      assert.equal(listStateMod.sidebarAttentionState(sidebarObj.projects[0].threads[0]), "waiting");
      mainState.thread.hasUnreadTurn = false;
      assert.equal(sessionStatusPresentation(mainState.thread).state, "approval", "正文已读不能消除审批、问答提醒");
      reqMod.applyBlockingRequestsSnapshot(row.id, [question], snapshot(2));
      assert.equal(sessionStatusPresentation(mainState.thread).state, "reply", "审批处理后自动露出仍未回答的提问");
      const late = { id: row.id, requests: [approval, question], ...snapshot(1) };
      reqMod.mergeBlockingRequestsRead(row.id, late, 0);
      assert.deepEqual(Array.from(late.requests, request => request.id), [question.id]);
      mainState.thread.priority = { active: true, attentionState: "waiting" };
      reqMod.applyBlockingRequestsSnapshot(row.id, [], snapshot(3));
      assert.equal(mainState.thread.requests.length, 0);
      assert.equal(mainState.notifiedQuestions.length, 0);
      assert.equal(listStateMod.sidebarAttentionState(row), "active");
      reqMod.applyBlockingRequestsSnapshot(other.id, [question], snapshot(1));
      assert.equal(listStateMod.sidebarAttentionState(other), "waiting", "后台主会话的问答立即提醒");
      assert.equal(mainState.thread.id, row.id);
      reqMod.applyBlockingRequestsSnapshot(other.id, [], snapshot(2));
      assert.equal(listStateMod.sidebarAttentionState(other), "idle");
      reqMod.applyBlockingRequestsSnapshot(row.id, [question], snapshot(4));
      reqMod.invalidateBlockingRequests(row.id, question.id, true);
      assert.equal(mainState.thread.requests.length, 0, "原生 resolved 也移除完整快照中的异步问答");
      reqMod.mergeBlockingRequestsRead(row.id, { ...row, requests: [question], ...snapshot(4) }, 0);
      assert.equal(mainState.thread.requests.length, 0, "相同版本的迟到读取不恢复已处理问答");
      assert.ok(refreshes.length >= 5);
    },
    { globals: { document: { hidden: false, documentElement: makeEl("html") } } }
  );
});


test("审批面板变化同步主侧栏，并支持按 target 隔离渲染同文档侧边面板审批区", async () => {
  const calls = [], root = makeEl("div"), paneRoot = makeEl("div");
  const mainState = {
    selectedId: "main",
    creating: false,
    thread: { id: "main", requests: [] },
  };
  const paneReg = createPaneRegistryStub(mainState, { refs: { approvalArea: root } });
  const doc = {
    hidden: false,
    body: makeEl("body"),
    documentElement: makeEl("html"),
    createElement: tag => makeEl(tag),
    querySelector: sel => (sel === "#approval-area" ? root : null),
    querySelectorAll: () => [],
  };
  await withHarnessMocks(
    createCommonBaseMocks({
      doc,
      paneRegMock: paneReg.mock,
      extra: {
        "core/state.js": { getConnected: () => true, session: { device: { id: "device" } } },
        "features/approval-deck.js": {
          applyCompactApprovalDeck: (r, cards) => r.replaceChildren(...cards),
          collectExistingApprovalCards: () => new Map(),
        },
        "features/approval-requests.js": {
          recoverQuestionReceipts: asyncNoop,
          submitAsyncQuestion: asyncNoop,
          submitBlockingRequest: asyncNoop,
        },
        "features/claude-notices.js": { claudePlanOptionLabel: v => v, claudeRewindDialogText: () => "" },
        "features/composer/composer-menus.js": { fitApprovalArea: noop },
        "features/composer/send-state.js": { pendingFeedbackReady: () => false },
        "features/composer/composer.js": { syncPendingFeedbackTimer: noop },
        "features/messages/media.js": { resolvePendingFileReferencesInRoot: noop, setMarkdown: noop },
        "features/session/capabilities.js": {
          approvalsAllowed: () => true,
          backendConnected: () => true,
          isAntigravity: () => mainState.thread?.backend === "antigravity",
          isClaude: () => false,
          threadReadOnly: () => false,
        },
      },
    }),
    async loader => {
      const [actionsMod, approvalsMod] = await Promise.all([
        loader.importModule("core/actions.js"),
        loader.importModule("features/approvals.js"),
      ]);
      actionsMod.registerActions({
        renderSidebar: () => calls.push("sidebar"),
        renderQueueArea: () => calls.push("queue"),
        reloadThread: asyncNoop,
        updateComposer: noop,
      });
      approvalsMod.renderApprovals();
      assert.deepEqual(calls, ["sidebar"]);
      approvalsMod.renderApprovals();
      assert.deepEqual(calls, ["sidebar"], "无变化时跳过重复侧栏重绘");
      mainState.thread.backend = "antigravity";
      mainState.thread.requests = [{ id: "form", method: "item/tool/requestUserInput", params: { nativeForm: true } }];
      approvalsMod.renderApprovals();
      assert.deepEqual(calls.slice(-2), ["queue", "sidebar"]);
      mainState.thread.requests = [];
      approvalsMod.renderApprovals();
      assert.deepEqual(calls.slice(-2), ["queue", "sidebar"]);
      const beforePane = calls.length;
      approvalsMod.renderApprovals({ root: paneRoot, thread: { id: "side-a", requests: [] } });
      assert.equal(calls.length, beforePane, "渲染侧边面板审批区不影响主会话队列与侧栏签名");
      assert.equal(typeof paneRoot._paneApprovalSignature, "string");
    },
    { globals: { document: doc, window: { addEventListener: noop, removeEventListener: noop } } }
  );
});


test("同文档侧边面板九状态与执行判断沿用原生状态，排队占位和等待用户不显示执行中", async () => {
  await withHarnessMocks(
    createCommonBaseMocks(),
    async loader => {
      const { sidebarAttentionState } = await loader.importModule("features/sidebar/list-state.js");
      const runningFor = (thread, connected = true) => {
        const status = thread.status?.status || thread.status;
        const type = typeof status === "string" ? status : status?.type;
        const attention = sidebarAttentionState(thread);
        return connected && thread.sideThreadClosed !== true
          && ["active", "inProgress", "running"].includes(type) && attention !== "waiting";
      };
      assert.equal(runningFor({ id: "side-a", status: { type: "active" } }), true);
      assert.equal(runningFor({ id: "side-a", status: { type: "idle" }, queuedMessages: [{ text: "尚未执行" }] }), false);
      assert.equal(runningFor({ id: "side-a", status: { type: "pending" } }), false);
      assert.equal(runningFor({ id: "side-a", status: { type: "running" } }), true);
      assert.equal(runningFor({ id: "side-a", status: { type: "active", activeFlags: ["waitingOnApproval"] } }), false);
      assert.equal(runningFor({ id: "side-a", status: "active" }), true);
      assert.equal(runningFor({ id: "side-a", status: "active" }, false), false);
      assert.equal(runningFor({ id: "side-a", status: "active", sideThreadClosed: true }), false);
      assert.equal(sessionStatusPresentation({ id: "side-a", hasUnreadTurn: false, priority: { attentionState: "unread" } }).state, "idle",
        "明确的已读状态优先于尚未更新的 priority");
      assert.equal(sessionStatusPresentation({ id: "side-a", hasUnreadTurn: true }).state, "unread");
      assert.equal(sessionStatusPresentation({ id: "side-a", hasUnreadTurn: true, requests: [{ method: "item/commandExecution/requestApproval" }] }).state, "approval");
    }
  );
});


// ======================== 测试用例（39 ~ 82） ========================

test("自动进入新建页保留用户已经展开的侧栏，显式新建仍关闭侧栏", async () => {
  const h = await sideCreationNavigationHarness();
  h.context.selectedId = null;
  h.context.thread = null;
  h.openSidebar();
  h.context.showWelcome({ startNew: true });
  await h.settle();
  assert.equal(h.context.creating, true);
  assert.equal(h.isSidebarOpen(), true, "自动初始化不能覆盖用户较新的展开操作");
  await h.context.startNewChat("", { focus: false });
  assert.equal(h.isSidebarOpen(), false, "用户明确点击新建时仍按原交互关闭侧栏");
});


test("切换会话等待缓存时重新展开侧栏，迟到缓存不得再关闭", async () => {
  const h = await sideCreationNavigationHarness(), cache = deferred();
  h.context.readScope = "cache-scope";
  h.context.readCache.get = () => cache.promise;
  h.openSidebar();
  const navigation = h.context.selectThread("other");
  await h.settle();
  h.openSidebar();
  cache.resolve(null);
  await navigation;
  assert.equal(h.context.selectedId, "other");
  assert.equal(h.isSidebarOpen(), true);
  assert.equal(h.prompt.value, "C 的原有草稿");
  assert.equal(h.writes.length, 0);
});


test("显式新建等待项目读取时重新展开侧栏，迟到读取不得再关闭", async () => {
  const h = await sideCreationNavigationHarness(), sidebarRead = deferred();
  h.context.loadSidebar = () => sidebarRead.promise;
  h.openSidebar();
  const creating = h.context.startNewChat(undefined, { focus: false });
  await h.settle();
  h.openSidebar();
  h.context.sidebar = { projects: [], recent: [], pinnedThreads: [] };
  sidebarRead.resolve();
  await creating;
  assert.equal(h.context.creating, true);
  assert.equal(h.isSidebarOpen(), true);
});


test("通知切换在侧边创建回执未到时立即解除面板，并保留两端草稿和原事务", async () => {
  const h = await sideCreationNavigationHarness(), { context, workspace, prompt, historyEntries, disk, relatedStateMod } = h;
  const creationKey = relatedStateMod.sideCreationHistoryKey;
  const posKey = relatedStateMod.conversationHistoryKey;
  const operation = h.start();
  assert.equal(workspace.inert, true);
  assert.equal(h.body.children.includes(operation.view.panel), true);
  context.openNotificationThread("other");
  await h.settle();
  assert.equal(context.selectedId, "other");
  assert.equal(prompt.value, "C 的原有草稿");
  assert.equal(prompt.disabled, false);
  assert.equal(workspace.inert, false, "创建回执未到时 C 就必须解除 inert，不能等收尾才关面板");
  assert.equal(context.sideCreationView, null);
  assert.equal(h.body.children.includes(operation.view.panel), false);
  assert.equal(operation.record.autoOpen, false);
  assert.equal(context.relatedThreadOperations.size, 1, "关闭面板不能取消或丢弃原创建事务");
  assert.equal(JSON.parse(disk.getItem(relatedStateMod.relatedOperationStorageKey))[0].autoOpen, false);
  assert.equal(context.drafts.get("main"), "M 的未发送草稿");
  assert.equal(context.skillDrafts.get("main")[0].name, "M-skill");
  assert.equal(context.attachmentDrafts.get("main")[0].name, "main.png");
  assert.equal(context.selectedSkills[0].name, "C-skill");
  assert.equal(context.composerAttachmentSnapshot()[0].name, "other.png");
  assert.equal(historyEntries.length, 3);
  for (const entry of historyEntries) {
    assert.equal(entry.state[creationKey], undefined, "不能把创建标记留在原条目或复制到 C");
    assert.deepEqual(entry.state.keep, { source: "unrelated" });
  }
  assert.equal(historyEntries[1].state[posKey], 4);
  assert.equal(historyEntries[2].state[posKey], 5);
  assert.equal(h.backCalls, 0);
  assert.equal(h.writes.length, 1);
  await h.complete(operation);
});


test("同一会话只有缓存历史但缺少设置时，再次选择会话会补读而非直接返回", async () => {
  const h = await sideCreationNavigationHarness(), before = h.prompt.value;
  h.context.thread = null;
  h.context.transcriptChecking = true;
  let reads = 0;
  h.context.reloadThread = async () => { reads++; h.context.thread = { id: "main", title: "M" }; };
  await h.context.selectThread("main");
  assert.equal(reads, 1);
  assert.equal(h.prompt.value, before);
  assert.equal(h.writes.length, 0);
});


test("侧边创建迟到回执只登记原父关系，不回退通知会话或覆盖继续编辑的草稿", async () => {
  const h = await sideCreationNavigationHarness(), { context, prompt } = h, operation = h.start();
  context.openNotificationThread("other");
  await h.settle();
  prompt.value = "C 在等待期间继续编辑";
  context.setComposerAttachments([{ name: "C-new.png" }]);
  context.rememberDraft();
  await h.complete(operation);
  assert.equal(h.backCalls, 0, "迟到成功不能借用创建页返回动作回退当前历史");
  assert.equal(context.location.hash, "#thread=other");
  assert.equal(context.selectedId, "other");
  assert.equal(prompt.value, "C 在等待期间继续编辑");
  assert.equal(context.drafts.get("other"), prompt.value);
  assert.equal(context.drafts.get("main"), "M 的未发送草稿");
  assert.equal(context.composerAttachmentSnapshot()[0].name, "C-new.png");
  assert.equal(context.attachmentDrafts.get("other")[0].name, "C-new.png");
  assert.equal(context.selectedSkills[0].name, "C-skill");
  assert.equal(context.sideCreationView, null);
  assert.equal(context.relatedSessionView, null);
  assert.equal(context.relatedThreadOperations.size, 0);
  assert.equal(context.relatedThreadViews.get("created-side").parentThreadId, "main");
  assert.equal(context.relatedThreadViews.get("created-side").kind, "side");
  assert.deepEqual(h.menuChanges.map(change => [change.parent, change.item.id]), [["main", "created-side"]]);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].options.receiptId, operation.record.id);
});


test("正常侧边创建仍保留 preparedView 过渡并自动进入新侧边", async () => {
  const h = await sideCreationNavigationHarness(), { context, workspace, relatedStateMod } = h, operation = h.start();
  await h.complete(operation);
  assert.equal(context.selectedId, "created-side");
  assert.equal(context.location.hash, "#thread=created-side");
  assert.equal(context.relatedSessionView.kind, "side");
  assert.equal(context.relatedSessionView.parentThreadId, "main");
  assert.equal(h.preparedStates[0].view, operation.view, "正常成功进入 S 时应保留面板到 onViewReady");
  assert.equal(h.preparedStates[0].inert, true);
  assert.equal(operation.record.autoOpen, true, "正常自动打开不能被误判为用户取消");
  assert.equal(context.sideCreationView, null);
  assert.equal(workspace.inert, false);
  assert.equal(h.historyEntries.length, 2, "成功使用创建页条目，不额外增加一层历史");
  assert.equal(context.history.state[relatedStateMod.sideCreationHistoryKey], undefined);
  assert.equal(h.backCalls, 0);
  assert.equal(h.writes.length, 1);
});


test("侧边创建主动返回仍后退一次，迟到成功只登记关系且保留父会话草稿", async () => {
  const h = await sideCreationNavigationHarness(), { context, workspace, prompt } = h, operation = h.start();
  context.requestSideCreationBack();
  assert.equal(h.backCalls, 1);
  assert.equal(context.sideCreationView, null);
  assert.equal(workspace.inert, false);
  assert.equal(operation.record.autoOpen, false);
  assert.equal(context.selectedId, "main");
  assert.equal(prompt.value, "M 的未发送草稿");
  await h.complete(operation);
  assert.equal(h.backCalls, 1);
  assert.equal(context.selectedId, "main");
  assert.equal(context.location.hash, "#thread=main");
  assert.equal(prompt.value, "M 的未发送草稿");
  assert.equal(context.relatedThreadViews.get("created-side").parentThreadId, "main");
  assert.equal(h.writes.length, 1);
});


test("离开创建父会话仅清理本页本记录的历史键，不删除其他记录或其他页面的标记", async () => {
  for (const mismatch of [{ owner: "other-page" }, { requestId: "other-operation" }]) {
    const h = await sideCreationNavigationHarness(), { context, relatedStateMod } = h, operation = h.start();
    const creationKey = relatedStateMod.sideCreationHistoryKey;
    const foreign = { ...context.history.state[creationKey], ...mismatch };
    context.history.replaceState({ ...context.history.state, [creationKey]: foreign }, "", context.location.href);
    context.openNotificationThread("other");
    await h.settle();
    assert.equal(context.sideCreationView, null);
    assert.equal(h.workspace.inert, false);
    assert.deepEqual(context.history.state[creationKey], foreign);
    assert.deepEqual(context.history.state.keep, { source: "unrelated" });
    await h.complete(operation);
    assert.equal(h.backCalls, 0);
    assert.equal(context.selectedId, "other");
  }
});


test("文档流 .composer-dock-stage 问答覆盖态（is-qa-overlap）忽略队列高度且 --approval-lift 固定 0px", async () => {
  const h = await approvalAreaHarness({ queueContext: { height: 36, hidden: false }, qaOverlap: true });
  h.fit();
  // visibleHeight=900, reserve=min(180, round(900*0.34))=180, available=900-84-0-180-40=596
  assert.equal(h.styles.get("--approval-lift"), "0px");
  assert.equal(h.styles.get("--approval-available-height"), "596px");
});


test("文档流 .composer-dock-stage 普通权限审批避让可见队列高度，隐藏或零高度队列不扣减", async () => {
  const h = await approvalAreaHarness({ queueContext: { height: 60, hidden: false }, qaOverlap: false });
  h.fit();
  assert.equal(h.styles.get("--approval-lift"), "0px");
  assert.equal(h.styles.get("--approval-available-height"), "536px");
  h.queueEl.hidden = true;
  h.fit();
  assert.equal(h.styles.get("--approval-available-height"), "596px");
  h.queueEl.hidden = false;
  h.queueEl.getBoundingClientRect = () => ({ height: 0 });
  h.fit();
  assert.equal(h.styles.get("--approval-available-height"), "596px");
});


test("文档流 .composer-dock-stage 随 visualViewport 与 innerHeight 动态收窄并保留正文阅读空间", async () => {
  const h = await approvalAreaHarness({ queueContext: null, qaOverlap: true });
  h.fit();
  assert.equal(h.styles.get("--approval-lift"), "0px");
  assert.equal(h.styles.get("--approval-available-height"), "596px");
  h.context.window.visualViewport = { offsetTop: 120, height: 400 };
  h.fit();
  // visibleHeight=400, reserve=min(180, round(400*0.34))=136, available=max(120, 400-84-0-136-40)=140
  assert.equal(h.styles.get("--approval-lift"), "0px");
  assert.equal(h.styles.get("--approval-available-height"), "140px");
  h.context.window.visualViewport = null;
  h.context.window.innerHeight = 600;
  h.fit();
  // visibleHeight=600, reserve=min(180, round(600*0.34))=180, available=600-84-0-180-40=296
  assert.equal(h.styles.get("--approval-lift"), "0px");
  assert.equal(h.styles.get("--approval-available-height"), "296px");
});


test("权限审批切换为问答覆盖态后立刻释放队列扣减，队列增高时仅普通审批继续扣减", async () => {
  const queueBox = { height: 36 };
  const h = await approvalAreaHarness({ queueContext: queueBox, qaOverlap: false });
  h.queueEl.getBoundingClientRect = () => queueBox;
  h.fit();
  assert.equal(h.styles.get("--approval-lift"), "0px");
  assert.equal(h.styles.get("--approval-available-height"), "560px");
  queueBox.height = 177;
  h.fit();
  assert.equal(h.styles.get("--approval-available-height"), "419px");
  h.stage.classList.add("is-qa-overlap");
  h.fit();
  assert.equal(h.styles.get("--approval-lift"), "0px");
  assert.equal(h.styles.get("--approval-available-height"), "596px");
});


test("无内容、无父节点或非 .composer-dock-stage 宿主时不写布局，极小视口保持 120px 最小可用高度", async () => {
  const h = await approvalAreaHarness({
    queueContext: { height: 80, hidden: false },
    viewport: { offsetTop: 200, height: 220 },
    qaOverlap: false,
  });
  h.fit();
  assert.equal(h.styles.get("--approval-available-height"), "120px");
  assert.equal(h.styles.get("--approval-lift"), "0px");
  h.styles.clear();
  h.root.childElementCount = 0;
  h.fit();
  assert.equal(h.styles.size, 0);
  h.root.childElementCount = 1;
  h.root.parentElement = null;
  h.fit();
  assert.equal(h.styles.size, 0);
  h.root.parentElement = { classList: { contains: () => false } };
  h.fit();
  assert.equal(h.styles.size, 0);
});


test("同scope旧空稿页面卸载或切换不删除另一页已持久化的新稿", async () => {
  for (const leaving of ["unload", "switch"]) {
    const shared = sharedOrdinaryDraftHarness(), a = await shared.page("A"), b = await shared.page("B");
    await a.input("QUEUE_EDIT_UNSENT_AFTER_REFRESH_保留");
    assert.equal(b.context.drafts.has("main"), false);
    if (leaving === "unload") b.context.suspendPage();
    else b.context.rememberDraft();
    await b.settled();
    assert.equal(shared.disk.get("main")?.text, "QUEUE_EDIT_UNSENT_AFTER_REFRESH_保留", leaving);
    assert.equal(shared.writes.some(write => write.page === "B"), false, leaving);
    assert.equal(a.prompt.value, "QUEUE_EDIT_UNSENT_AFTER_REFRESH_保留");
  }
});


test("同scope旧非空稿页面未编辑时卸载或切换不覆盖另一页的新稿", async () => {
  const original = { text: "两页最初共同恢复的原稿", skills: [], attachments: [], goalMode: null };
  for (const leaving of ["unload", "switch"]) {
    const shared = sharedOrdinaryDraftHarness(original), a = await shared.page("A", original), b = await shared.page("B", original);
    await a.input("A后来编辑的新稿");
    if (leaving === "unload") b.context.suspendPage();
    else b.context.rememberDraft();
    await b.settled();
    assert.equal(shared.disk.get("main")?.text, "A后来编辑的新稿", leaving);
    assert.equal(shared.writes.some(write => write.page === "B"), false, leaving);
    assert.equal(b.prompt.value, original.text);
  }
});


test("同scope页面主动清空自己的普通草稿仍删除持久记录，卸载不重复保存", async () => {
  const original = { text: "用户准备主动清空的草稿", skills: [], attachments: [], goalMode: null };
  const shared = sharedOrdinaryDraftHarness(original), b = await shared.page("B", original);
  await b.input("");
  assert.equal(shared.disk.has("main"), false);
  assert.deepEqual(shared.writes, [{ page: "B", kind: "remove" }]);
  b.context.suspendPage();
  await b.settled();
  assert.equal(shared.writes.length, 1);
});


test("普通输入及Skill位置、附件和目标模式的实际改动继续持久化，未改动离开不重写", async () => {
  const shared = sharedOrdinaryDraftHarness(), a = await shared.page("A");
  await a.input("普通输入");
  assert.equal(shared.disk.get("main").text, "普通输入");
  a.context.selectedSkills = [{ name: "chosen", path: "/test/SKILL.md", _offset: 0 }];
  a.context.rememberDraft(); await a.settled();
  a.context.selectedSkills = [{ ...a.context.selectedSkills[0], _offset: 2 }];
  a.context.rememberDraft(); await a.settled();
  assert.equal(shared.disk.get("main").skills[0]._offset, 2);
  a.context.currentAttachments = [{ kind: "inline", name: "draft.png", mime: "image/png",
    dataUrl: "data:image/png;base64,ZHJhZnQ=", size: 5 }];
  a.context.rememberDraft(); await a.settled();
  assert.equal(shared.disk.get("main").attachments[0].dataUrl, a.context.currentAttachments[0].dataUrl);
  a.context.selectedGoal = "goal-draft";
  a.context.rememberDraft(); await a.settled();
  assert.equal(shared.disk.get("main").goalMode, "goal-draft");
  const count = shared.writes.length;
  a.context.rememberDraft(); a.context.suspendPage(); await a.settled();
  assert.equal(shared.writes.length, count);
});


test("队列内容不变时，运行状态切换仍立即刷新重试和引导按钮", async () => {
  const { context, queue, display, render } = await cachedControlsHarness();
  display.queuedMessages[0].pausedReason = "消息已暂停";
  display.queuedMessages[0].submission = { status: "queued" };
  context.rememberThreadDisplay(display);
  context.thread = { ...display, status: { type: "idle" } };
  const action = () => queue.querySelector(".queued-steer-button");
  render();
  assert.equal(action().children[1].textContent, "重试");
  const initial = queue.firstElementChild;
  render();
  assert.equal(queue.firstElementChild, initial, "状态未变时仍复用已有队列区域");
  context.thread.status = { type: "active" };
  render();
  assert.notEqual(queue.firstElementChild, initial);
  assert.equal(action().children[1].textContent, "引导");
  assert.equal(action().children[0].className, "steer");
  context.thread.status = { type: "idle" };
  render();
  assert.equal(action().children[1].textContent, "重试");
  assert.equal(action().children[0].className, "retry");
  assert.equal(context.thread.queuedMessages[0].pausedReason, "消息已暂停");
});


test("会话尚未返回时立即渲染缓存目标和队列，相同内容不重建区域", async () => {
  const { context, goal, queue, display, render } = await cachedControlsHarness();
  context.rememberThreadDisplay(display);
  render();
  assert.equal(context.thread, null, "展示缓存不能伪装为已读取的实时会话");
  assert.equal(goal.hidden, false);
  assert.equal(goal.querySelector(".goal-preview").textContent, display.goal.objective);
  assert.equal(queue.querySelector(".queued-message-text").textContent, display.queuedMessages[0].text);
  assert.equal(queue.querySelector(".queued-steer-button").disabled, true);
  assert.equal(goal.querySelector(".goal-edit-button").disabled, true);
  const previousGoal = goal.firstElementChild, previousQueue = queue.firstElementChild;
  render();
  assert.equal(goal.firstElementChild, previousGoal);
  assert.equal(queue.firstElementChild, previousQueue);
  context.thread = structuredClone(display);
  render();
  assert.equal(queue.querySelector(".queued-steer-button").disabled, false);
  assert.equal(goal.querySelector(".goal-edit-button").disabled, false);
});


test("详情缺少队列字段时保留展示，确认空队列和空目标后不能复活旧缓存", async () => {
  const { context, goal, queue, display, render } = await cachedControlsHarness();
  context.rememberThreadDisplay(display);
  context.thread = { id: "main", model: "fresh-model" };
  context.rememberThreadDisplay();
  render();
  assert.equal(context.currentThreadDisplay().model, "fresh-model");
  assert.equal(goal.hidden, false);
  assert.equal(queue.hidden, false);
  context.thread = { id: "main", goal: null, queuedMessages: [] };
  context.rememberThreadDisplay();
  render();
  assert.equal(goal.hidden, true);
  assert.equal(queue.hidden, true);
  context.thread = null;
  render();
  assert.equal(goal.hidden, true);
  assert.equal(queue.hidden, true);
});


test("查看侧边期间更新父会话缓存，返回时显示最新目标与队列", async () => {
  const { context, goal, queue, display, render } = await cachedControlsHarness();
  context.rememberThreadDisplay(display);
  context.selectedId = "side";
  context.thread = { id: "side", ephemeral: true };
  context.rememberBackgroundThreadDisplay({ method: "thread/queue/changed" }, {
    threadId: "main", queuedMessages: [{ id: "queued-b", text: "后台新增排队消息" }],
  });
  context.rememberBackgroundThreadDisplay({ method: "thread/goal/updated" }, {
    threadId: "main", goal: { ...display.goal, objective: "后台修改后的目标", status: "paused" },
  });
  assert.equal(context.currentThreadDisplay().id, "side");
  context.selectedId = "main"; context.thread = null;
  render();
  assert.equal(goal.querySelector(".goal-preview").textContent, "后台修改后的目标");
  assert.equal(queue.querySelector(".queued-message-text").textContent, "后台新增排队消息");
  context.selectedId = "side";
  context.rememberBackgroundThreadDisplay({ method: "thread/goal/cleared" }, { threadId: "main" });
  context.rememberBackgroundThreadDisplay({ method: "thread/queue/changed" }, { threadId: "main", queuedMessages: [] });
  context.selectedId = "main";
  render();
  assert.equal(goal.hidden, true);
  assert.equal(queue.hidden, true);
});


test("后台迟到的旧队列事件不能覆盖已清空的较新展示快照", async () => {
  const { context, display } = await cachedControlsHarness();
  context.rememberThreadDisplay({ ...display, queuedMessages: [],
    queueSnapshotVersion: { queueEpoch: "native-a", queueRevision: 20 } });
  context.selectedId = "side";
  for (const version of [{ queueEpoch: "native-a", queueRevision: 19 }, {}])
    context.rememberBackgroundThreadDisplay({ method: "thread/queue/changed" }, {
      threadId: "main", queuedMessages: display.queuedMessages, ...version,
    });
  context.selectedId = "main";
  assert.equal(context.currentThreadDisplay().queuedMessages.length, 0);
});


test("后台会话收到上下文用量事件同步更新缓存，当前会话先即时刷新上下文环", async () => {
  const { context, display } = await cachedControlsHarness();
  context.rememberThreadDisplay({
    ...display,
    tokenUsage: { modelContextWindow: 1_048_576, last: { totalTokens: 100_000 } },
  });
  context.selectedId = "side";
  context.thread = { id: "side", ephemeral: true };
  context.rememberBackgroundThreadDisplay({ method: "thread/tokenUsage/updated" }, {
    threadId: "main",
    tokenUsage: { modelContextWindow: 1_048_576, last: { totalTokens: 350_818 } },
  });
  context.selectedId = "main";
  context.thread = null;
  assert.equal(context.currentThreadDisplay().tokenUsage.last.totalTokens, 350_818, "切回后台会话时应立即读到最新上下文占用");

  // 当前会话收到 thread/tokenUsage/updated 时，即使后续 updateComposer 抛错，上下文环也须在之前已刷新。
  const calls = [];
  const mainState = {
    selectedId: "main",
    creating: false,
    lifecycle: { availability: "active" },
    thread: { id: "main", status: { type: "active" }, tokenUsage: { modelContextWindow: 1_048_576, last: { totalTokens: 100_000 } } },
    turns: new Map(),
    transcriptEvents: new Map(),
    messageVersion: 0,
    statusVersion: 0,
    tokenUsageVersion: 0,
    notifiedTokenUsage: null,
    itemVersions: new Map(),
    turnVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
  };
  const paneReg = createPaneRegistryStub(mainState);
  Object.defineProperty(paneReg.pane, "threadId", { get: () => mainState.selectedId, enumerable: true });
  paneReg.pane.updateContextUsage = () => calls.push(["updateContextUsage", mainState.thread.tokenUsage?.last?.totalTokens]);
  paneReg.pane.updateComposer = () => { calls.push(["updateComposer"]); throw new Error("boom"); };
  paneReg.mock.dispatchToSubscribedPanes = (_threadId, handler) => handler(paneReg.pane);
  const mocks = createCommonBaseMocks({
    paneRegMock: paneReg.mock,
    extra: {
      "channels.js": { handleRemoteChannelEvent: () => false },
      "diagnostics.js": { receiveDiagnosticRequest: noop },
      "core/stores.js": { readCache: { get: async () => null, put: asyncNoop }, transcriptCache: { get: () => null, put: noop, remove: noop } },
      "features/approval-state.js": { blockingRequestState: () => ({ epoch: 0, sourceVersion: 0 }) },
      "features/composer/metrics.js": {
        updateContextUsage: () => calls.push(["updateContextUsage", mainState.thread.tokenUsage?.last?.totalTokens]),
      },
      "features/composer/model-catalog.js": { rememberRemoteFastPreference: noop },
      "features/composer/options-state.js": { rememberPermissionSelection: noop },
      "features/composer/send-state.js": { sending: null },
      "features/composer/skills.js": { refreshSkillCatalog: noop },
      "features/composer/scheduled-message.js": { retireScheduledMessageRead: noop },
      "features/conversation/compaction.js": { receiveCompactionLifecycle: noop },
      "features/conversation/event-sync.js": { scheduleSidebarRefresh: noop },
      "features/conversation/live-store.js": { markLiveThreadStale: noop, removeLiveThreadStore: noop },
      "features/conversation/stream-pacer.js": { flushStreamPacer: noop },
      "features/conversation/pending-state.js": { acceptedSendItem: null },
      "features/conversation/receipt-context.js": { receiptActivityForThread: () => null },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/transcript.js": { cancelPendingTranscriptPersist: noop, rememberTranscript: noop },
      "features/messages/subagents.js": { isSubagentItem: () => false },
      "features/queue/sent-display.js": { clearSentMessageDisplays: noop, retiredSendPayloads: new Set() },
      "features/session/capabilities.js": { backendAvailable: () => true, privateInputScope: () => "scope" },
      "features/session/connection-state.js": { stream: null, withRecoveryErrorSilence: fn => fn() },
      "features/session/connection.js": { refreshConnectedSession: asyncNoop, setConnection: noop },
      "features/session/related-state.js": { relatedMenuTimer: null, relatedSessionView: null, setRelatedMenuTimer: noop },
      "features/session/related.js": { retireNativeSideThreads: noop },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => mainState.thread,
        readScope: "scope",
        threadDisplayKey: id => id,
        threadDisplays: new Map(),
      },
      "features/session/thread-display.js": {
        rememberBackgroundThreadDisplay: noop,
        rememberThreadDisplay: v => calls.push(["remember", (v || mainState.thread)?.tokenUsage?.last?.totalTokens]),
      },
      "features/shell-state.js": { sessionMenu: { invalidate: () => null }, sessionTools: null },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/list-state.js": { recentPrioritySelectionSuppressions: new Set(), sidebarReadRefreshSuppressions: new Set() },
      "features/sidebar/thread-deletion.js": { applyThreadDeletion: noop },
    },
  });
  await withHarnessMocks(
    mocks,
    async loader => {
      const [stateMod, actionsMod, historyMod, readerMod, eventsMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/conversation/history.js"),
        loader.importModule("features/conversation/session-reader.js"),
        loader.importModule("features/conversation/events.js"),
      ]);
      stateMod.setSession({ device: { id: "device" } });
      stateMod.setConnected(true);
      actionsMod.registerActions({
        updateComposer: () => { calls.push(["updateComposer"]); throw new Error("boom"); },
        scheduleMessages: noop,
        renderSidebar: noop,
      });
      const mainCallbacks = historyMod.createMainSessionPanelCallbacks();
      const dataCtrl = readerMod.createSessionDataController({
        paneId: "main",
        paneMode: "main",
        getThreadId: () => mainState.selectedId,
        getBindingEpoch: () => 1,
        getOwnerScope: () => "scope",
        state: mainState,
        getMessagesEl: () => makeEl("div"),
        isDisposed: () => false,
        isVisible: () => true,
        isScopeValid: () => true,
        isActiveThread: () => true,
        ...mainCallbacks,
        onEventApplied: (event, params, detail) => mainCallbacks.onEventApplied(event, params, detail, paneReg.pane),
        onUpdateContextUsage: () => calls.push(["updateContextUsage", mainState.thread.tokenUsage?.last?.totalTokens]),
        onUpdateComposer: () => { calls.push(["updateComposer"]); throw new Error("boom"); },
      });
      paneReg.pane.handleBusEvent = packet => {
        if (packet?.kind === "event") {
          dataCtrl.handleEvent(packet.event, packet.params, {
            nativeError: packet.nativeError ?? null,
            ingestResult: packet.ingestResult ?? null,
            editHandoff: packet.editHandoff ?? null,
          });
        }
      };
      assert.throws(() => eventsMod.receive({
        method: "thread/tokenUsage/updated",
        params: { threadId: "main", tokenUsage: { modelContextWindow: 1_048_576, last: { totalTokens: 350_818 } } },
      }), /boom/);
      assert.deepEqual(calls, [
        ["remember", 350_818],
        ["updateContextUsage", 350_818],
        ["updateComposer"],
      ]);
    },
    { globals: { document: { documentElement: makeEl("html"), querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, addEventListener: noop, removeEventListener: noop }, window: { addEventListener: noop, removeEventListener: noop } } }
  );
});


test("快速操作完成不出现额外回执提示，也不留下延时刷新", async () => {
  const h = await delayFeedbackHarness();
  const record = h.pending("steerQueued");
  assert.equal(h.area.children.length, 0);
  assert.equal(h.timers.size, 0);
  await h.advance(100);
  h.context.savePending(null);
  h.context.updateComposer();
  assert.equal(h.timers.size, 0);
  await h.advance(9000);
  assert.equal(h.area.children.length, 0);
  assert.equal(record.draft.text, "保留草稿");
  assert.deepEqual(h.notices, []);
});


test("各操作正常在途不按时长提醒，只有结果未知才显示，原草稿与回执锁保持", async () => {
  for (const action of ["send", "create", "editMessage", "setPermissions", "forkThread", "setGoal",
    "steerQueued", "removeQueued", "reorderQueued", "beginQueuedEdit", "editQueued", "cancelQueuedEdit", "dismissQueuedEdit"]) {
    const h = await delayFeedbackHarness(), record = h.pending(action);
    for (const state of [undefined, "pending"]) {
      record.receiptState = state;
      await h.advance(300000);
      h.context.updateComposer();
      assert.equal(h.area.children.length, 0, action);
      assert.equal(h.timers.size, 0);
    }
    record.receiptState = "unknown";
    h.context.updateComposer();
    assert.equal(h.area.children.length, 1, action);
    assert.match(h.area.children[0].textContent, /^正在确认/);
    assert.equal(h.context.pending, record, "展示不能解除未知回执锁");
    assert.equal(record.draft.text, "保留草稿");
    assert.equal(h.timers.size, 0, "只重绘一次，没有新增轮询");
    assert.deepEqual(h.notices, []);
  }
});


test("侧边操作和压缩在途保持静默，真实未知才在原会话显示（删除核对已收口至侧栏行菜单）", async () => {
  for (const kind of ["side-create", "side-close", "compact"]) {
    const h = await delayFeedbackHarness(), record = { id: kind, time: h.now(), state: "pending",
      deviceId: "device-a", threadId: "main" };
    if (kind.startsWith("side")) {
      Object.assign(record, {
        parentThreadId: "main", scope: h.context.privateInputScope(h.context.session),
        action: kind === "side-create" ? "createSideThread" : "closeSideThread",
      });
      h.context.relatedThreadOperations.set(h.context.relatedOperationKey(record), record);
    }
    else h.context.compactions.set("main", Object.assign(record, { receiptId: "compact-receipt" }));
    h.context.updateComposer();
    assert.equal(h.area.children.length, 0, kind);
    assert.equal(h.timers.size, 0, kind);
    await h.advance(300000);
    h.context.updateComposer();
    assert.equal(h.area.children.length, 0, kind);
    record.state = "unknown";
    h.context.updateComposer();
    assert.equal(h.area.children.length, 1, kind);
    assert.match(h.area.children[0].text, /^正在确认.+结果。$/);
    assert.equal(h.timers.size, 0, kind);
  }
});


test("切换、离开页面或更换授权后旧定时器不能显示迟到提示", async () => {
  for (const change of ["selection", "authorization", "page", "hidden"]) {
    const h = await delayFeedbackHarness(), record = h.pending("steerQueued");
    if (change === "selection") ++h.context.selectionVersion;
    else if (change === "authorization") h.context.session.device.createdAtMs = 2;
    else if (change === "page") h.context.pageLeaving = true;
    else h.context.document.hidden = true;
    await h.advance(8000);
    assert.equal(h.area.children.length, 0, change);
    assert.equal(h.timers.size, 0, change);
    assert.equal(h.context.pending, record);
  }
});


test("明确失败在五秒内立即提示，已确认压缩不继续显示未确认横幅", async () => {
  const h = await delayFeedbackHarness();
  h.context.compactions.set("main", { state: "pending", receiptId: "compact-receipt", time: h.now() });
  h.context.updateComposer();
  await h.context.applyCompactionReceipt("main", "compact-receipt", {
    state: "failed", result: { message: "压缩请求明确失败" },
  });
  assert.deepEqual(h.notices, [{ message: "压缩请求明确失败", error: true }]);
  assert.equal(h.timers.size, 0);
  h.context.compactions.set("main", { state: "pending", receiptId: "other", time: h.now(), acknowledged: true });
  h.context.updateComposer();
  await h.advance(5000);
  assert.equal(h.area.children.length, 0);
});


test("压缩完成的回执和实时事件静默解除锁定，失败仍给出错误提示", async () => {
  const h = await delayFeedbackHarness();
  h.context.compactions.set("main", { state: "pending", receiptId: "compact-receipt", time: h.now() });
  await h.context.applyCompactionReceipt("main", "compact-receipt", {
    state: "completed", result: { compaction: { state: "idle", turnId: "turn", itemId: "compact" } },
  });
  assert.equal(h.context.compactionLocked("main"), false);
  assert.deepEqual(h.notices, []);
  for (const source of ["manual", "automatic"]) {
    h.context.compactions.set("main", { state: "running", turnId: "turn", itemId: "compact" });
    h.context.receiveCompactionLifecycle({ method: "item/completed" }, {
      threadId: "main", turnId: "turn",
      item: { type: "contextCompaction", id: "compact", source, completed: true, status: "completed" },
    });
    assert.equal(h.context.compactionLocked("main"), false);
    assert.deepEqual(h.notices, []);
  }
  h.context.compactions.set("main", { state: "running", turnId: "turn", itemId: "compact" });
  h.context.receiveCompactionLifecycle({ method: "turn/completed" }, {
    threadId: "main", turn: { id: "turn", status: "completed", items: [] },
  });
  assert.equal(h.context.compactionLocked("main"), false);
  assert.deepEqual(h.notices, []);
  h.context.compactions.set("main", { state: "running", turnId: "turn", itemId: "compact" });
  h.context.receiveCompactionLifecycle({ method: "item/completed" }, {
    threadId: "main", turnId: "turn",
    item: { type: "contextCompaction", id: "compact", completed: true, status: "failed" },
  });
  assert.deepEqual(h.notices, [{ message: "上下文压缩失败，请查看原生会话。", error: true }]);
  // 同一失败压缩紧接着随 turn/completed 到达时，不得重复弹出第二次失败提示。
  h.context.receiveCompactionLifecycle({ method: "turn/completed" }, {
    threadId: "main",
    turn: {
      id: "turn", status: "failed",
      items: [{ type: "contextCompaction", id: "compact", completed: true, status: "failed" }],
    },
  });
  assert.equal(h.notices.length, 1);

  // 普通轮次内早先已完成的自动压缩，在同轮后续因其他原因（如 ACP 进程退出）失败时，不得误报压缩失败。
  h.notices.length = 0;
  h.context.compactions.delete("main");
  h.context.receiveCompactionLifecycle({ method: "turn/completed" }, {
    threadId: "main",
    turn: {
      id: "agy-turn-1", status: "failed",
      items: [
        { type: "userMessage", id: "u-1" },
        { type: "contextCompaction", id: "agy-local-compact-2123", source: "automatic", status: "completed", completed: true },
        { type: "commandExecution", id: "cmd-1", status: "completed" },
      ],
    },
  });
  assert.equal(h.context.compactionLocked("main"), false);
  assert.deepEqual(h.notices, []);

  // 进行中且尚未收到条目终态的压缩随所属轮次失败结束时，仍须提示压缩失败。
  h.context.compactions.set("main", { state: "running", turnId: "compact-turn", itemId: "compact-in-flight" });
  h.context.receiveCompactionLifecycle({ method: "turn/completed" }, {
    threadId: "main",
    turn: { id: "compact-turn", status: "failed", items: [] },
  });
  assert.equal(h.context.compactionLocked("main"), false);
  assert.deepEqual(h.notices, [{ message: "上下文压缩失败，请查看原生会话。", error: true }]);

  // 漏掉 item/completed 时，turn/completed 中明确 status:"failed" 的压缩项仍须提示失败。
  h.notices.length = 0;
  h.context.compactions.delete("main");
  h.context.receiveCompactionLifecycle({ method: "turn/completed" }, {
    threadId: "main",
    turn: {
      id: "compact-turn-2", status: "failed",
      items: [{ type: "contextCompaction", id: "compact-missed", completed: true, status: "failed" }],
    },
  });
  assert.deepEqual(h.notices, [{ message: "上下文压缩失败，请查看原生会话。", error: true }]);
});


test("手动压缩入队回执解除请求占位，迟到回执不覆盖已确认的真实压缩", async () => {
  for (const running of [false, true]) {
    const h = await delayFeedbackHarness();
    let reloads = 0;
    h.context.reloadThread = async () => ++reloads;
    h.context.compactions.set("main", { state: running ? "running" : "pending",
      nativeConfirmed: running, receiptId: "compact-receipt", time: h.now() });
    await h.context.applyCompactionReceipt("main", "compact-receipt", {
      state: "completed", result: { deliveryState: "queued", queuedMessages: [{ id: "compact", action: "compact" }] },
    });
    assert.equal(h.context.compactionLocked("main"), running);
    assert.equal(reloads, 1);
    assert.deepEqual(h.notices, []);
  }
});


test("问答只在结果未知时增加说明，正常等待保留提交按钮状态及原回答回执", async () => {
  for (const skip of [false, true]) {
    const h = await delayFeedbackHarness(), key = JSON.stringify(["device-a", "main", "question"]);
    const request = { id: "question", method: "remote/requestUserInputAsync", params: { questions: [{ id: "field", question: "问题" }] } };
    const record = { id: "answer-receipt", deviceId: "device-a", threadId: "main",
      requestId: "question", state: "pending", time: h.now(), skip };
    h.context.questionReplyReceipts.set(key, record);
    h.context.thread = { id: "main", requests: [request] };
    h.context.renderApprovals(); h.context.updateComposer();
    const card = h.approvalArea;
    assert.equal(card.querySelector(".async-question-status").textContent, "");
    assert.match(card.querySelectorAll("button").find(node => /中…$/.test(node.textContent)).textContent,
      skip ? /^跳过中/ : /^提交中/);
    await h.advance(300000);
    h.context.renderApprovals();
    assert.equal(card.querySelector(".async-question-status").textContent, "");
    record.state = "unknown";
    h.context.renderApprovals();
    assert.match(card.querySelector(".async-question-status").textContent, /^正在确认.+结果。$/);
    assert.equal(h.context.questionReplyReceipts.get(key), record);
  }
});


test("审批等待期间保留控件锁，确实未知才增加核对入口，不解除原授权状态", async () => {
  const h = await delayFeedbackHarness(), key = "approval", card = h.context.element("section");
  card.append(h.context.button("允许一次", "允许一次", () => assert.fail("不能重新提交")));
  const record = { deviceId: "device-a", threadId: "main", state: "pending", time: h.now() };
  h.context.approvalReplies.set(key, record);
  h.context.renderApprovalsFn = () => h.context.updateBlockingApprovalControls(card, key);
  h.context.renderApprovals(); h.context.updateComposer();
  assert.equal(card.querySelector("button").disabled, true);
  assert.equal(card.querySelector(".remote-approval-reply-status"), null);
  await h.advance(300000);
  h.context.renderApprovals();
  assert.equal(card.querySelector(".remote-approval-reply-status"), null);
  record.state = "unknown";
  h.context.renderApprovals();
  assert.match(card.querySelector(".remote-approval-reply-status").children[0].textContent, /^正在确认操作结果。$/);
  assert.equal(card.querySelector("button").disabled, true);
  assert.equal(h.context.approvalReplies.get(key), record);
});


test("目标队列缓存按授权隔离，临时侧边仅留内存，缓存不携带审批和权限", async () => {
  const { context, persisted } = await threadDisplayCacheHarness();
  context.rememberThreadDisplay({ id: "main", goal: { objective: "目标", status: "paused" },
    queuedMessages: [{ id: "q", text: "排队" }], requests: [{ id: "approval" }],
    readOnly: false, status: { type: "active" } });
  const saved = context.currentThreadDisplay();
  assert.equal(saved.requests, undefined);
  assert.equal(saved.readOnly, undefined);
  assert.equal(saved.status, undefined);
  assert.equal(persisted[0].value.queuedMessages[0].text, "排队");
  context.rememberThreadDisplay({ id: "side", ephemeral: true, goal: null, queuedMessages: [] });
  assert.equal(persisted.length, 1);
  context.session = { device: { id: "other-device", createdAtMs: 2 } };
  assert.equal(context.currentThreadDisplay(), null);
});


test("从侧边返回时不等待父会话网络响应，迟到侧边详情不能覆盖父会话缓存", async () => {
  const h = await sideCreationNavigationHarness(), { context } = h;
  const reads = [], frames = [];
  context.thread = { id: "main", title: "M", goal: { objective: "主目标", status: "paused" },
    queuedMessages: [{ id: "main-q", text: "主会话排队" }] };
  context.rememberTranscript = () => context.rememberThreadDisplay();
  context.prepareRelatedSessionExit = () => null;
  context.updateComposer = () => frames.push(structuredClone(context.currentThreadDisplay()));
  context.api = (path, payload) => {
    const pending = deferred(); reads.push({ path, payload, ...pending }); return pending.promise;
  };
  const view = context.rememberRelatedView("side", "side", "main", "侧边", { ephemeral: true });
  const opening = context.selectThread("side", { relatedView: view });
  await h.settle();
  const returning = context.returnToParentSession();
  await h.settle();
  assert.equal(context.selectedId, "main");
  assert.equal(context.thread, null);
  assert.equal(frames.at(-1).goal.objective, "主目标");
  assert.equal(frames.at(-1).queuedMessages[0].text, "主会话排队");
  assert.deepEqual(reads.map(read => read.payload.threadId), ["side", "main"]);
  reads[1].resolve({ thread: { id: "main", title: "M", goal: null, queuedMessages: [] } });
  await returning;
  reads[0].resolve({ thread: { id: "side", title: "迟到侧边", goal: { objective: "不能覆盖", status: "active" },
    queuedMessages: [{ id: "side-q", text: "不能覆盖" }] } });
  await opening;
  assert.equal(context.selectedId, "main");
  assert.equal(context.currentThreadDisplay().goal, null);
  assert.equal(context.currentThreadDisplay().queuedMessages.length, 0);
});


test("没有内存记录时先恢复本地展示缓存，再等待会话网络刷新", async () => {
  const h = await sideCreationNavigationHarness(), { context } = h;
  const response = deferred(), frames = [];
  context.selectedId = "other"; context.thread = { id: "other" };
  context.readScope = context.privateInputScope(context.session);
  context.readCache.get = async (_scope, kind, id) => kind === "thread" && id === "main"
    ? { id: "main", ephemeral: false, model: "cached-model",
      goal: { objective: "本地保存的目标", status: "paused" },
      queuedMessages: [{ id: "disk-q", text: "本地保存的排队消息" }] } : null;
  context.updateComposer = () => frames.push(structuredClone(context.currentThreadDisplay()));
  context.api = () => response.promise;
  const opening = context.selectThread("main");
  await h.settle();
  assert.equal(context.thread, null);
  assert.equal(frames.at(-1).goal.objective, "本地保存的目标");
  assert.equal(frames.at(-1).queuedMessages[0].text, "本地保存的排队消息");
  response.resolve({ thread: { id: "main", title: "M", goal: null, queuedMessages: [] } });
  await opening;
  assert.equal(context.currentThreadDisplay().goal, null);
  assert.equal(context.currentThreadDisplay().queuedMessages.length, 0);
});


test("模型目录统一保存 Fast 档位、实例限制和缓存身份，Ultra 遵循实例开关", async () => {
  const writes = [];
  const doc = {
    querySelector: () => Object.assign(makeEl("div"), { hidden: true }),
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
  };
  const paneReg = createPaneRegistryStub({ selectedId: null, creating: false, thread: null });
  const mocks = createCommonBaseMocks({
    doc,
    paneRegMock: paneReg.mock,
    api: async path => {
      assert.equal(path, "/api/read/models");
      return {
        defaultModel: "gpt-6.1-sol",
        defaultReasoningEffort: "xhigh",
        ultraReasoningEnabled: false,
        fastModeAvailability: { available: true },
        fastModelAliases: { "API别名": "gpt-6.1-sol" },
        data: [{
          model: "gpt-6.1-sol",
          requestModel: "gpt-6.1-sol",
          serviceTiers: [{ id: "priority" }],
          fastModeSupported: true,
          supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }, { reasoningEffort: "max" }, { reasoningEffort: "ultra" }],
        }],
      };
    },
    extra: {
      "features/composer/model-catalog.js": {
        modelContext: () => ({ backend: "codex", instanceId: "codex:local", projectId: "" }),
        modelContextKey: () => "codex:local",
      },
      "features/composer/skills.js": { scheduleCatalogRefresh: noop },
      "features/session/capabilities.js": { privateInputScope: () => "device-a" },
      "features/session/instances.js": { activeInstanceId: () => "codex:local", sessionInstanceEnabled: () => true },
      "features/session/thread-cache.js": {
        cacheDisplayData: (...args) => writes.push(args),
        rememberCachedModelCatalog: (key, snapshot, opts) => writes.push(["models", key, snapshot, opts]),
        readScope: "device-a",
      },
    },
  });
  await withHarnessMocks(
    mocks,
    async loader => {
      const [stateMod, actionsMod, optStateMod, modelsMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/composer/options-state.js"),
        loader.importModule("features/composer/models.js"),
      ]);
      actionsMod.registerActions({ updateComposer: noop, scheduleMessages: noop });
      stateMod.setSession({ device: { id: "device-a" } });
      const models = await modelsMod.loadModels(true);
      assert.deepEqual(Array.from(models[0].supportedReasoningEfforts, effort => effort.reasoningEffort), ["xhigh", "max"]);
      assert.equal(writes[0][2].version, optStateMod.modelCatalogCacheVersion);
      assert.equal(optStateMod.modelDefaults.reasoningEffort, "xhigh");
      assert.equal(writes[0][2].models[0].serviceTiers[0].id, "priority");
      assert.equal(writes[0][2].models[0].fastModeSupported, true);
      assert.equal(writes[0][2].models[0].requestModel, "gpt-6.1-sol");
      assert.equal(writes[0][2].defaults.fastModeAvailability.available, true);
      assert.equal(writes[0][2].defaults.fastModelAliases["API别名"], "gpt-6.1-sol");
      assert.equal(writes[0][2].defaults.fastModeOwner,
        JSON.stringify(["device-a", "codex:local", stateMod.getNativeConnectionVersion()]));
    },
    { globals: { document: doc, window: { addEventListener: noop, removeEventListener: noop } } }
  );
});


test("模型目录恢复保留 Fast 元数据，缺失 Fast 或 Ultra 过滤的旧目录重新读取", async () => {
  const currentModelCatalogCacheVersion = await readCurrentModelCatalogCacheVersion();
  const owner = JSON.stringify(["device-a", "codex:local", 1]);
  for (const version of [undefined, 1, 2, 3, currentModelCatalogCacheVersion]) {
    const modelCatalog = {
      version,
      loadedAt: Date.now(),
      defaults: {
        fastModeAvailability: { available: true },
        fastModeOwner: owner,
        fastModelAliases: { "API别名": "gpt-6.1-sol" },
      },
      models: [{
        model: "gpt-6.1-sol",
        requestModel: "gpt-6.1-sol",
        serviceTiers: [{ id: "priority" }],
        fastModeSupported: true,
        supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }],
      }],
    };
    const paneReg = createPaneRegistryStub({ selectedId: null, creating: false, thread: null });
    const locationMock = new URL("https://remote.test/");
    const mocks = createCommonBaseMocks({
      paneRegMock: paneReg.mock,
      extra: {
        "core/stores.js": {
          readCache: {
            activate: asyncNoop,
            get: async (_scope, kind) => (kind === "models" ? modelCatalog : null),
          },
          recoveryStore: { observe: async () => null },
          transcriptCache: { get: () => null, put: noop, remove: noop },
        },
        "features/composer/metrics.js": { contextUsage: () => null, normalizeComposerMetrics: () => null },
        "features/composer/model-catalog.js": {
          modelContext: () => ({ backend: "codex", instanceId: "codex:local", projectId: "" }),
          modelContextKey: () => "codex:local",
        },
        "features/composer/skill-catalog.js": {
          catalogUsable: () => true,
        },
        "features/session/capabilities.js": {
          privateInputScope: () => "device-a",
          threadEphemeralState: () => false,
        },
        "features/session/instances.js": {
          activeInstanceId: () => "codex:local",
          sessionInstanceEnabled: () => true,
        },
      },
    });
    await withHarnessMocks(
      mocks,
      async loader => {
        const [stateMod, optStateMod, displayMod] = await Promise.all([
          loader.importModule("core/state.js"),
          loader.importModule("features/composer/options-state.js"),
          loader.importModule("features/session/thread-display.js"),
        ]);
        const sess = { device: { id: "device-a" } };
        stateMod.setSession(sess);
        await displayMod.restoreReadViews(sess);
        assert.equal(optStateMod.models.length, version === currentModelCatalogCacheVersion ? 1 : 0);
        if (version === currentModelCatalogCacheVersion) {
          assert.equal(optStateMod.modelDefaults.fastModeAvailability.available, true);
          assert.equal(optStateMod.modelDefaults.fastModeOwner, owner);
          assert.equal(optStateMod.modelDefaults.fastModelAliases["API别名"], "gpt-6.1-sol");
          assert.equal(optStateMod.models[0].serviceTiers[0].id, "priority");
          assert.equal(optStateMod.models[0].requestModel, "gpt-6.1-sol");
        }
      },
      { globals: { location: locationMock, window: { location: locationMock, addEventListener: noop, removeEventListener: noop } } }
    );
  }
});


test("Fast 环境暂不可读时复用目录重试，不清空模型；普通目录失败保留最后已确认能力", async () => {
  const calls = [], delays = [], state = { now: 1000, available: null, fail: false };
  const doc = {
    hidden: false,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
  };
  const paneReg = createPaneRegistryStub({ selectedId: null, creating: false, thread: null });
  const mocks = createCommonBaseMocks({
    doc,
    paneRegMock: paneReg.mock,
    api: async path => {
      calls.push(path);
      if (state.fail) throw Error("目录临时不可读");
      return {
        data: [{ model: "gpt-6.1-sol", serviceTiers: [{ id: "priority" }] }],
        fastModeAvailability: { available: state.available },
      };
    },
    extra: {
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop },
        recoveryStore: { observe: async () => null },
        transcriptCache: { get: () => null, put: noop, remove: noop },
      },
      "core/util.js": { randomId: () => "id-1" },
      "features/composer/model-catalog.js": {
        modelContext: () => ({ backend: "codex", instanceId: "codex:local", projectId: "" }),
        modelContextKey: () => "codex:local",
      },
      "features/composer/skill-context.js": {
        isSkillTargetWritable: () => false,
        resolveSkillTargetContext: () => null,
      },
      "features/session/capabilities.js": { privateInputScope: () => "device-a" },
      "features/session/instances.js": { activeInstanceId: () => "codex:local", sessionInstanceEnabled: () => true },
      "features/session/thread-cache.js": {
        cacheDisplayData: noop,
        optionalCachedRead: v => v,
        readScope: "device-a",
      },
    },
  });
  await withHarnessMocks(
    mocks,
    async loader => {
      const [stateMod, actionsMod, optStateMod, skillCatalogMod, modelsMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/composer/options-state.js"),
        loader.importModule("features/composer/skill-catalog.js"),
        loader.importModule("features/composer/models.js"),
      ]);
      actionsMod.registerActions({ updateComposer: noop, scheduleMessages: noop });
      stateMod.setSession({ device: { id: "device-a" }, runtime: { revision: 1 } });
      stateMod.setConnected(true);
      stateMod.setPageLeaving(false);
      const retryMs = skillCatalogMod.catalogRetryMs;
      await modelsMod.loadModels(true);
      assert.equal(optStateMod.models.length, 1);
      assert.equal(optStateMod.modelsRetryAt, 1000 + retryMs);
      assert.equal(delays.at(-1), retryMs, "Fast 失败沿用目录调度器稍后重试");
      await modelsMod.loadModels();
      assert.deepEqual(calls, ["/api/read/models"]);
      state.available = true;
      state.now = 1000 + retryMs;
      await modelsMod.loadModels();
      assert.equal(calls.length, 2);
      assert.equal(optStateMod.modelDefaults.fastModeAvailability.available, true);
      assert.equal(optStateMod.modelsRetryAt, 0);
      state.fail = true;
      await assert.rejects(modelsMod.loadModels(true), /临时不可读/);
      assert.equal(optStateMod.modelDefaults.fastModeAvailability.available, true);
      assert.equal(optStateMod.models[0].serviceTiers[0].id, "priority");
    },
    {
      globals: {
        Date: class extends Date { static now() { return state.now; } },
        document: doc,
        navigator: { onLine: true },
        window: { addEventListener: noop, removeEventListener: noop },
        setTimeout: (_cb, delay) => { delays.push(delay); return 1; },
        clearTimeout: noop,
      },
    }
  );
});


test("首次连接及恢复新建页时，慢侧栏不能阻塞标题、项目区、输入和已有草稿", async () => {
  {
    const h = await initialPageHarness();
    h.context.drafts.set("$new", "尚未发送的新建草稿");
    const connection = h.context.connectPage();
    await h.settle();
    assert.equal(h.context.creating, true);
    assert.equal(h.context.$("#thread-title").textContent, "新建会话");
    assert.equal(h.context.$("#project-select-slot").hidden, false);
    assert.equal(h.prompt.disabled, false);
    assert.equal(h.prompt.value, "尚未发送的新建草稿");
    h.context.selectedId = "newer-selection";
    h.context.creating = false;
    h.context.$("#thread-title").textContent = "用户后来选择的会话";
    h.sidebarRead.resolve();
    await connection;
    assert.equal(h.context.selectedId, "newer-selection");
    assert.equal(h.context.$("#thread-title").textContent, "用户后来选择的会话");
    assert.equal(h.writes.length, 0, "初始化只能恢复页面，不能实际新建或发送会话");
  }
});


test("初始只读设备及明确禁止自动新建时保留欢迎页约束", async () => {
  for (const options of [{ readOnly: true }, { suppress: true }]) {
    const h = await initialPageHarness(options);
    const connection = h.context.connectPage();
    await h.settle();
    assert.equal(h.context.creating, false);
    assert.equal(h.context.$("#project-select-slot").hidden, true);
    assert.equal(h.prompt.disabled, true);
    h.sidebarRead.resolve();
    await connection;
    assert.equal(h.writes.length, 0);
  }
});


test("服务连接变化后，旧模型读取晚到不能覆盖新目录", async () => {
  const reads = [];
  const doc = {
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
  };
  const paneReg = createPaneRegistryStub({ selectedId: null, creating: false, thread: null });
  const mocks = createCommonBaseMocks({
    doc,
    paneRegMock: paneReg.mock,
    api: (_path, payload) => {
      const response = deferred();
      reads.push({ response, payload });
      return response.promise;
    },
    extra: {
      "features/composer/model-catalog.js": {
        modelContext: () => ({ backend: "codex", instanceId: "codex:local", projectId: "" }),
        modelContextKey: () => "codex:local",
      },
      "features/composer/skills.js": { scheduleCatalogRefresh: noop },
      "features/session/capabilities.js": { privateInputScope: () => "model-device" },
      "features/session/instances.js": { activeInstanceId: () => "codex:local", sessionInstanceEnabled: () => true },
      "features/session/thread-cache.js": { cacheDisplayData: noop, readScope: "model-device" },
    },
  });
  await withHarnessMocks(
    mocks,
    async loader => {
      const [stateMod, actionsMod, optStateMod, modelsMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/composer/options-state.js"),
        loader.importModule("features/composer/models.js"),
      ]);
      actionsMod.registerActions({ updateComposer: noop, scheduleMessages: noop });
      stateMod.setSession({ device: { id: "model-device" } });
      const oldRead = modelsMod.loadModels(true);
      await settle();
      stateMod.setNativeConnectionVersion(stateMod.getNativeConnectionVersion() + 1);
      optStateMod.clearModelCatalogEntries();
      optStateMod.setModelsPromise(null);
      const newRead = modelsMod.loadModels(true);
      await settle();
      reads[1].response.resolve({ data: [{ model: "service-model" }], defaultModel: "service-model" });
      await newRead;
      reads[0].response.resolve({ data: [{ model: "old-connection-model" }], defaultModel: "old-connection-model" });
      await oldRead;
      assert.equal(optStateMod.models[0].model, "service-model");
      assert.equal(optStateMod.modelDefaults.model, "service-model");
      assert.equal(reads[1].payload.forceReload, true);
    },
    { globals: { document: doc, window: { addEventListener: noop, removeEventListener: noop } } }
  );
});


test("Claude 会话图标使用品牌色，间距仅由列表 gap 提供", () => {
  const sheet = loadHarnessCss();
  const entries = sheet.getDeclarationEntries(".thread-link > .claude-session-icon");
  assert.ok(sheet.hasDeclaration(".thread-link > .claude-session-icon", "color", "#d97757"));
  assert.equal(
    entries.some(entry => entry.prop === "margin" || entry.prop === "margin-right"),
    false,
  );
});


test("Claude 类型跟随已有会话身份，能力与 Codex 分开且新建共用单一草稿", async () => {
  const mainState = {
    selectedId: null,
    creating: true,
    thread: null,
  };
  const paneReg = createPaneRegistryStub(mainState);
  const mocks = createCommonBaseMocks({
    paneRegMock: paneReg.mock,
    extra: {
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop },
        recoveryStore: { observe: async () => null, put: asyncNoop, remove: asyncNoop },
        transcriptCache: { get: () => null, put: noop, remove: noop },
      },
      "features/composer/prompt-editor.js": {
        sameSkills: () => true,
        serializeComposerPromptParts: () => ({ prompt: "", skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
      },
      "features/session/instances.js": {
        activeInstanceId: () => "claude:local",
        sessionInstanceEnabled: () => true,
      },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => mainState.thread,
        readScope: "scope",
        threadDisplays: new Map(),
      },
      "features/session/thread-display.js": { rememberThreadDisplay: noop },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
    },
  });
  await withHarnessMocks(
    mocks,
    async loader => {
      const [stateMod, creationMod, capMod, catalogMod, draftsMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("features/composer/creation-state.js"),
        loader.importModule("features/session/capabilities.js"),
        loader.importModule("features/composer/model-catalog.js"),
        loader.importModule("features/composer/drafts.js"),
      ]);
      stateMod.setSession({
        capabilities: { claudeSessions: true, goalComposer: true },
        claudeAllowApprovals: true,
      });
      creationMod.assignCreationBackend("claude");
      creationMod.setCreationProject("shared-project");
      assert.equal(capMod.activeBackend(), "claude");
      assert.equal(catalogMod.modelContext().projectId, "shared-project");
      assert.equal(capMod.subagentsEnabled(), false);
      assert.equal(capMod.sideThreadsEnabled(), false);
      assert.equal(draftsMod.newDraftKey("shared-project", "claude"), "$new");
      assert.equal(draftsMod.newDraftKey("shared-project", "codex"), "$new");
      mainState.creating = false;
      creationMod.assignCreationBackend("codex");
      mainState.selectedId = "claude-01234567-89ab-4cde-8fab-0123456789ab";
      assert.equal(capMod.activeBackend(), "claude");
      assert.equal(capMod.approvalsAllowed(), true);
      mainState.selectedId = "codex-existing";
      assert.equal(capMod.activeBackend(), "codex");
    },
    {
      globals: {
        document: { querySelector: () => null, querySelectorAll: () => [], addEventListener: noop, removeEventListener: noop },
        window: { addEventListener: noop, removeEventListener: noop },
      },
    }
  );
});
