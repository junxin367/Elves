import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "../harness-esm-loader.mjs";

const noop = () => {};
const asyncNoop = async () => {};
const platformMock = {
  isAndroidContainer: () => false,
  desktopWindowBridge: () => null,
  performAndroidHapticFeedback: noop,
  installAndroidClickHapticFeedback: noop,
  postPlatformMessage: noop,
  syncAndroidSystemBars: noop,
  subscribeAndroidAmbientLight: () => noop,
  getAndroidAppInfo: async () => null,
  getAndroidNotificationSettings: async () => null,
  openAndroidBrowser: asyncNoop,
  setAndroidNotificationSettings: asyncNoop,
  requestAndroidNotificationPermission: asyncNoop,
  openAndroidNotificationSystemSettings: asyncNoop,
  subscribeAndroidNotificationSettings: () => noop,
};
const backgroundTasksMock = {
  normalizeBackgroundTasks: () => [],
  backgroundTaskCount: () => 0,
  taskNoticeText: () => "",
  visibleTaskTurn: () => null,
  preserveBackgroundTaskSnapshot: v => v,
  updateSessionMenuAria: noop,
  watchTaskList: () => noop,
};
const channelsMock = {
  WORKSPACE_READ_ENDPOINTS: [],
  WORKSPACE_READ_ENDPOINT_BY_PATH: new Map(),
  prepareRemoteTunnelAccess: asyncNoop,
  clearRemoteChannels: noop,
  remoteChannelRoutes: () => [],
  setRemoteChannelMeasurements: noop,
  remoteMediaCandidates: p => [p],
  remoteMediaUrl: p => p,
  validateRemoteReceipt: v => v,
  requestRemote: async () => ({}),
  sendRemoteMessage: async () => ({}),
  raceRemoteRead: async () => ({}),
  activateRemoteChannels: noop,
  observeChannelConfiguration: () => noop,
  applyChannelConfiguration: noop,
  handleRemoteChannelEvent: noop,
  ChannelEventMerger: class {},
  decodeWsBinaryJsonFrame: async () => null,
  measurementsExcludingOrigin: () => [],
  setReadOverWsBridge: noop,
  requestReadOverWs: async () => null,
  createChannelEventStream: () => null,
};
const popupNoopMock = {
  activePopup: null,
  setActivePopup: noop,
  pendingPopup: null,
  hasPendingPopup: () => false,
  cancelPendingPopup: noop,
  openDeferredPopup: noop,
  closeAppMenus: noop,
  registerAppMenuCloser: noop,
  registerSelectCommitter: noop,
  closePopup: noop,
  isKeyboardContextMenuEvent: () => false,
  contextMenuPointerPosition: () => ({}),
  resolveContextMenuPopupOptions: () => ({}),
  togglePopup: noop,
  openPopup: noop,
  renderPopup: noop,
  fitPopup: noop,
};
function createPaneRegistryMock(overrides = {}) {
  return {
    getPaneDispatchErrors: () => [],
    clearPaneDispatchErrors: noop,
    reportPaneHandlerError: noop,
    registerMainConversationPane: noop,
    unregisterMainConversationPane: noop,
    getMainConversationPane: () => null,
    getMainPaneRef: () => null,
    getMainPaneAttachments: () => null,
    getMainPaneComposer: () => null,
    readMainComposerState: () => ({}),
    readMainSessionState: () => ({ selectedId: null, creating: false, thread: null }),
    registerConversationPane: noop,
    unregisterConversationPane: noop,
    getSideConversationPanes: () => [],
    getConversationPanesForThread: () => [],
    getSubscribedConversationPanes: () => [],
    dispatchToSubscribedPanes: noop,
    isProtectedLiveThread: () => false,
    getProtectedLiveThreadIds: () => new Set(),
    setFocusedConversationPane: noop,
    getFocusedConversationPane: () => null,
    getLastActiveWritablePane: () => null,
    canPaneTakeFocus: () => true,
    canMainPaneTakeFocus: () => true,
    conversationPaneFromNode: () => null,
    closeAllPaneMenus: noop,
    closeAllSidePaneMenus: noop,
    refitAllPaneMenus: noop,
    refitAllSidePaneMenus: noop,
    notifySidePanesMarkdownRefresh: noop,
    isWorkspaceVisible: () => true,
    notifyAllPanesWorkspaceVisibility: noop,
    notifyAllPanesModelsUpdated: noop,
    notifySidePanesModelsUpdated: noop,
    notifyAllPanesSkillsUpdated: noop,
    notifySidePanesSkillsUpdated: noop,
    cancelPaneOptimizationsForThread: noop,
    notifySidePanesReceiptChanged: noop,
    notifySidePanesApprovalChanged: noop,
    notifySidePanesCompactionChanged: noop,
    notifySidePanesThemeOrLayoutChanged: noop,
    syncAllSidePanePresences: noop,
    notifySidePanesConnectionChanged: noop,
    notifySidePanesVisibilityChanged: noop,
    getAllRegisteredConversationPanes: () => [],
    clearAllPaneAttachments: noop,
    abortAllPaneReads: noop,
    disposeAllConversationPanes: noop,
    ...overrides,
  };
}
function createIconsMock(iconFn) {
  return {
    productLogoSrc: () => "",
    syncProductLogos: noop,
    productLogo: () => iconFn("logo"),
    promptOptimizationIcon: () => iconFn("promptOptimize"),
    icon: iconFn,
    syncSessionActiveAnimations: noop,
    installSessionActiveAnimationSync: noop,
  };
}
function createCapabilitiesMock(overrides = {}) {
  return {
    claudeThreadId: () => false,
    antigravityThreadId: () => false,
    activeBackend: () => "codex",
    isClaude: () => false,
    isAntigravity: () => false,
    claudeNativeQueue: () => false,
    queueCapability: () => true,
    backendAvailableFor: () => true,
    backendAvailable: () => true,
    isTransportConnected: () => true,
    backendConnected: () => true,
    anyBackendConnected: () => true,
    approvalsAllowed: () => true,
    backendCapability: () => true,
    conversationBackend: () => "codex",
    privateInputScope: s => s?.device?.id || s?.scope || "",
    validRelatedThreadId: () => false,
    normalizeRelatedView: () => null,
    subagentsEnabled: () => true,
    sideThreadsEnabled: () => true,
    panePollingEnabled: () => false,
    serviceSideThread: () => false,
    temporarySideThread: () => false,
    threadForkAllowed: () => false,
    threadForkHistoryAllowed: () => false,
    syncAntigravityForkCapability: noop,
    syncAntigravitySideCapability: noop,
    syncAntigravityGoalCapability: noop,
    threadOwnedElsewhere: () => false,
    threadReadOnly: () => false,
    threadReadOnlyApartFromOwnership: () => false,
    threadActionReadOnly: () => false,
    threadReadOnlyMessage: () => "",
    isActiveThread: () => true,
    isComputerUseActive: () => false,
    ...overrides,
  };
}
function createRelatedMock(overrides = {}) {
  return {
    relatedViewForThread: () => null,
    syncRelatedSessionLayout: noop,
    finishRelatedSessionExit: noop,
    prepareRelatedSessionExit: noop,
    animateRelatedSessionExit: noop,
    applyRelatedThreadMetadata: noop,
    rememberTransientHistory: noop,
    handleTransientHistoryPop: noop,
    scheduleRelatedSessionCheck: noop,
    isMissingThreadError: () => false,
    sideThreadExpired: () => false,
    clearMissingThreadSelection: asyncNoop,
    resetRelatedSessions: noop,
    loadRelatedThreads: asyncNoop,
    adoptRelatedMenu: noop,
    retireNativeSideThreads: asyncNoop,
    openRelatedThread: asyncNoop,
    returnToParentSession: asyncNoop,
    createDesktopSideThread: noop,
    handleSideThreadShortcut: noop,
    showSideCreation: noop,
    updateSideCreationStatus: noop,
    dismissSideCreation: noop,
    requestSideCreationBack: noop,
    ownsRelatedOperation: () => false,
    restoreRelatedOperations: noop,
    scheduleRelatedOperationCheck: noop,
    runRelatedOperation: asyncNoop,
    renderRelatedOperationStatus: noop,
    ...overrides,
  };
}
const deletionStateNoopMock = {
  threadDeletions: new Map(),
  threadDeletionChecks: new Set(),
  threadDeletionPollTimers: new Map(),
  threadDeletionStorageKey: "elves-thread-deletions",
  restoreThreadDeletions: noop,
  threadDeletionKey: id => id,
  threadDeleted: () => false,
  threadDeletionLocked: () => false,
  setThreadDeletion: noop,
  filterDeletedSidebar: v => v,
  clearThreadDeletionPoll: noop,
  clearAllThreadDeletionPolls: noop,
};
const sentDisplayNoopMock = {
  sentMessageDisplays: new Map(),
  retiredSendPayloads: new WeakSet(),
  rememberSendDisplay: noop,
  clearSentMessageDisplays: noop,
  settleSentMessageDisplays: noop,
  sentMessageDisplayFor: () => null,
  confirmSendDisplay: noop,
  confirmedSendDisplayFor: () => false,
  reconcileSentMessageDisplays: noop,
  reconcileConfirmedInputOrder: () => false,
  withSentMessageDisplays: turns => turns,
  finishSendDisplay: noop,
};
const activeCleanups = [];

afterEach(() => {
  while (activeCleanups.length) {
    const cleanup = activeCleanups.pop();
    try { cleanup(); } catch {}
  }
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeDomNode {
  constructor(tag, className = "", text = "") {
    this.tag = String(tag || "div").toLowerCase();
    this.tagName = this.tag.toUpperCase();
    this.nodeType = 1;
    this.id = "";
    this.name = "";
    this.type = "";
    this.value = "";
    this.checked = false;
    this.indeterminate = false;
    this.hidden = false;
    this.disabled = false;
    this.inert = false;
    this.open = false;
    this.tabIndex = -1;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.title = "";
    this.dataset = {};
    this.style = {
      setProperty(k, v) { this[k] = v; },
      removeProperty(k) { delete this[k]; },
    };
    this.attributes = new Map();
    this.listeners = new Map();
    this.children = [];
    this.childNodes = [];
    this.events = [];
    this.parentElement = null;
    this.isConnected = this.tag === "body";
    this._className = String(className || "");
    this._text = String(text ?? "");
    if (this._text) this.childNodes.push({ nodeType: 3, textContent: this._text, parentElement: this });
    this.onclick = null;
    this.onkeydown = null;
    this.onchange = null;
    this.oninput = null;
    this.onclose = null;
    this.ontoggle = null;
    this.classList = {
      add: (...names) => {
        const set = new Set(this._className.split(/\s+/).filter(Boolean));
        for (const n of names) if (n) set.add(n);
        this._className = [...set].join(" ");
      },
      remove: (...names) => {
        const set = new Set(this._className.split(/\s+/).filter(Boolean));
        for (const n of names) set.delete(n);
        this._className = [...set].join(" ");
      },
      contains: n => this._className.split(/\s+/).filter(Boolean).includes(n),
      toggle: (n, force) => {
        const set = new Set(this._className.split(/\s+/).filter(Boolean));
        if (force ?? !set.has(n)) set.add(n); else set.delete(n);
        this._className = [...set].join(" ");
        return set.has(n);
      },
    };
  }
  get className() { return this._className; }
  set className(v) { this._className = String(v || ""); }
  get firstChild() { return this.children[0] || null; }
  get textContent() {
    if (this.childNodes.length) return this.childNodes.map(c => c.textContent ?? "").join("");
    return this._text;
  }
  set textContent(v) {
    this._text = String(v ?? "");
    this.children = [];
    this.childNodes = this._text ? [{ nodeType: 3, textContent: this._text, parentElement: this }] : [];
  }
  setConnected(state) {
    this.isConnected = state;
    for (const c of this.children) c.setConnected?.(state);
  }
  append(...items) {
    for (const item of items) {
      if (item == null) continue;
      const n = typeof item === "string" ? { nodeType: 3, textContent: item, parentElement: this } : item;
      if (n.parentElement) {
        n.parentElement.children = n.parentElement.children.filter(c => c !== n);
        n.parentElement.childNodes = n.parentElement.childNodes.filter(c => c !== n);
      }
      n.parentElement = this;
      this.childNodes.push(n);
      if (n.nodeType === 1) {
        this.children.push(n);
        n.setConnected?.(this.isConnected);
      }
    }
  }
  prepend(...items) {
    const first = this.childNodes[0] || null;
    for (const item of items) {
      if (item == null) continue;
      const n = typeof item === "string" ? { nodeType: 3, textContent: item, parentElement: this } : item;
      if (first) this.insertBefore(n, first);
      else this.append(n);
    }
  }
  replaceChildren(...items) {
    for (const c of this.children) {
      c.parentElement = null;
      c.setConnected?.(false);
    }
    this.children = [];
    this.childNodes = [];
    this._text = "";
    this.replaceChildrenCount = (this.replaceChildrenCount || 0) + 1;
    this.append(...items);
  }
  insertBefore(item, before) {
    const idx = this.childNodes.indexOf(before);
    if (idx < 0) {
      this.append(item);
      return item;
    }
    if (item.parentElement) {
      item.parentElement.children = item.parentElement.children.filter(c => c !== item);
      item.parentElement.childNodes = item.parentElement.childNodes.filter(c => c !== item);
    }
    item.parentElement = this;
    this.childNodes.splice(idx, 0, item);
    if (item.nodeType === 1) {
      this.children = this.childNodes.filter(c => c.nodeType === 1);
      item.setConnected?.(this.isConnected);
    }
    return item;
  }
  before(item) { this.parentElement?.insertBefore(item, this); }
  removeChild(item) {
    this.children = this.children.filter(c => c !== item);
    this.childNodes = this.childNodes.filter(c => c !== item);
    if (item) {
      item.parentElement = null;
      item.setConnected?.(false);
    }
  }
  remove() { this.parentElement?.removeChild(this); }
  replaceWith(next) {
    if (this.parentElement) {
      this.parentElement.insertBefore(next, this);
      this.remove();
    }
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(event) {
    this.events.push(event);
    for (const fn of this.listeners.get(event.type) || []) fn.call(this, event);
    if (event.type === "change") this.onchange?.(event);
    if (event.type === "input") this.oninput?.(event);
    if (event.type === "click") this.onclick?.(event);
    return true;
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
    if (k === "id") this.id = String(v);
    if (k === "tabindex") this.tabIndex = Number(v);
    if (k === "title") this.title = String(v);
  }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) {
    this.attributes.delete(k);
    if (k === "tabindex") this.tabIndex = -1;
    if (k === "title") this.title = "";
  }
  hasAttribute(k) { return this.attributes.has(k); }
  contains(target) { return this === target || this.children.some(c => c.contains?.(target)); }
  closest() { return null; }
  focus() { if (this._doc) this._doc.activeElement = this; }
  blur() { if (this._doc?.activeElement === this) this._doc.activeElement = null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 600, right: 320, bottom: 600 }; }
  click() {
    if (this.disabled) return;
    const ev = { type: "click", target: this, preventDefault() {}, stopPropagation() {} };
    this.onclick?.(ev);
    for (const fn of this.listeners.get("click") || []) fn.call(this, ev);
  }
  showModal() { this.open = true; }
  close(returnValue = "") {
    if (!this.open) return;
    this.returnValue = returnValue;
    this.open = false;
    this.onclose?.();
    for (const fn of this.listeners.get("close") || []) fn();
  }
  querySelectorAll(selector) {
    const out = [];
    const visit = n => {
      for (const c of n.children || []) {
        out.push(c);
        visit(c);
      }
    };
    visit(this);
    return out.filter(node => selector.split(",").some(part => {
      const p = part.trim();
      if (p.startsWith(".")) return node.classList.contains(p.slice(1));
      if (p.startsWith("#")) return node.id === p.slice(1);
      if (p.includes(".")) {
        const [tag, ...classes] = p.split(".");
        return (!tag || node.tag === tag) && classes.every(cls => node.classList.contains(cls));
      }
      return node.tag === p;
    }));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function createFakeElement(tag, className = "", text = "", doc = null) {
  const node = new FakeDomNode(tag, className, text);
  node._doc = doc;
  return node;
}

function createFakeButton(text, label, action, className = "", doc = null) {
  const node = createFakeElement("button", className, text, doc);
  node.setAttribute("aria-label", label);
  node.title = label;
  node.onclick = action || null;
  return node;
}

function createMockDocument() {
  const doc = {
    activeElement: null,
    hidden: false,
    body: null,
    head: null,
    documentElement: null,
    createElement: tag => createFakeElement(tag, "", "", doc),
    createTextNode: text => ({ nodeType: 3, textContent: String(text), setConnected() {}, contains: () => false }),
    addEventListener: noop,
    removeEventListener: noop,
    getElementById: id => doc.body.querySelector(`#${id}`) || doc.head.querySelector(`#${id}`) || null,
    querySelector: sel => doc.body.querySelector(sel),
    querySelectorAll: sel => doc.body.querySelectorAll(sel),
  };
  doc.body = createFakeElement("body", "", "", doc);
  doc.head = createFakeElement("head", "", "", doc);
  doc.documentElement = createFakeElement("html", "", "", doc);
  return doc;
}

function createLinkedReceiptActivity(getState) {
  const active = new Set();
  const sync = () => {
    const st = getState();
    if (!st) return;
    const nextBusy = [...active].some(item => item.kind !== "stop");
    const nextStopping = [...active].some(item => item.kind === "stop");
    st.setBusy(nextBusy);
    st.setStopping(nextStopping);
  };
  return {
    beginReceiptActivity(payload, kind = "write") {
      const token = { threadId: payload?.threadId || "", kind };
      active.add(token);
      sync();
      const finish = () => { if (active.delete(token)) sync(); };
      finish.hasOtherBusy = () => [...active].some(item =>
        item !== token && item.kind !== "stop" && item.threadId === token.threadId);
      return finish;
    },
    receiptActivityForThread(tid) {
      const matched = [...active].filter(item => item.threadId === tid);
      return {
        busy: matched.some(item => item.kind !== "stop"),
        stopping: matched.some(item => item.kind === "stop"),
        sending: null,
      };
    },
  };
}

function permissionRecord(id, settings, revision = "r1") {
  return {
    instanceId: id,
    backend: id.startsWith("claude:") ? "claude" : "codex",
    path: "/isolated/config",
    revision,
    settings,
    supportedModes: ["manual", "acceptEdits", "plan"],
  };
}

async function createPermissionSettingsHarness(apiHandler) {
  const doc = createMockDocument();
  const element = (tag, className = "", text = "") => createFakeElement(tag, className, text, doc);
  const button = (text, label, action, className = "") => createFakeButton(text, label, action, className, doc);
  let activePopup = null;
  const opened = [], refreshed = [];
  const popupMock = {
    activePopup: null,
    closePopup: () => { activePopup = null; popupMock.activePopup = null; },
    openPopup: (node, options) => {
      opened.push({ node, ...options });
      activePopup = { trigger: node };
      popupMock.activePopup = activePopup;
    },
    togglePopup: node => {
      opened.push({ node });
      activePopup = activePopup?.trigger === node ? null : { trigger: node };
      popupMock.activePopup = activePopup;
    },
    refreshPopup: node => refreshed.push(node),
    renderPopup: noop,
    fitPopup: noop,
    setActivePopup: noop,
    pendingPopup: null,
    hasPendingPopup: () => false,
    cancelPendingPopup: noop,
    openDeferredPopup: noop,
    closeAppMenus: noop,
    registerAppMenuCloser: noop,
    isKeyboardContextMenuEvent: () => false,
    contextMenuPointerPosition: () => ({}),
    resolveContextMenuPopupOptions: () => ({}),
    registerSelectCommitter: noop,
  };

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { element, button, $: (sel, root = doc.body) => root?.querySelector?.(sel) ?? null },
      "ui/icons.js": { icon: name => { const n = element("span", "ui-icon"); n.dataset.icon = name; return n; } },
      "ui/popup.js": popupMock,
    },
    globals: {
      document: doc,
      window: { innerWidth: 1200, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
    },
  });
  activeCleanups.push(() => loader.dispose());

  const selectMod = await loader.importModule("ui/select.js");
  const permMod = await loader.importModule("permissions.js");
  const page = element("section");
  page.isConnected = true;
  doc.body.append(page);
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex" },
    { id: "claude:wsl:fixture", backend: "claude", label: "Claude · fixture" },
  ];
  let scope = "device-a", readOnly = false;
  const settings = permMod.mountInstancePermissions({
    page,
    element,
    selectControl: selectMod.selectControl,
    setSelectOptions: selectMod.setSelectOptions,
    setSelectValue: selectMod.setSelectValue,
    api: apiHandler,
    getInstances: () => instances,
    readOnly: () => readOnly,
    authorizationScope: () => scope,
  });
  const find = predicate => {
    const visit = node => (predicate(node) ? node : node.children?.map(visit).find(Boolean));
    return visit(page);
  };
  return {
    settings,
    page,
    instances,
    get: id => find(node => node.id === id),
    save: () => find(node => node.textContent === "保存" || node.textContent === "正在保存…" || node.textContent === "保存中…"),
    status: () => find(node => node.className === "appearance-hint permission-settings-status"),
    choose(id) { selectMod.commitSelectValue(this.get("permission-instance"), id); },
    edit(name, value) { selectMod.commitSelectValue(this.get(`permission-global-${name}`), value); },
    revoke() { scope = "device-b"; },
    setReadOnly() { readOnly = true; },
  };
}

async function createInstructionSettingsHarness(apiHandler) {
  const doc = createMockDocument();
  const element = (tag, className = "", text = "") => createFakeElement(tag, className, text, doc);
  const button = (text, label, action, className = "") => createFakeButton(text, label, action, className, doc);
  const popupMock = {
    activePopup: null,
    closePopup: noop,
    openPopup: noop,
    togglePopup: noop,
    refreshPopup: noop,
    renderPopup: noop,
    fitPopup: noop,
    setActivePopup: noop,
    pendingPopup: null,
    hasPendingPopup: () => false,
    cancelPendingPopup: noop,
    openDeferredPopup: noop,
    closeAppMenus: noop,
    registerAppMenuCloser: noop,
    isKeyboardContextMenuEvent: () => false,
    contextMenuPointerPosition: () => ({}),
    resolveContextMenuPopupOptions: () => ({}),
    registerSelectCommitter: noop,
  };
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        element,
        button,
        $: (sel, root) => root?.nodes?.get(sel) ?? root?.querySelector?.(sel) ?? null,
      },
      "ui/icons.js": { icon: name => element("span", "ui-icon", name) },
      "ui/popup.js": popupMock,
      "ui/dialog.js": { confirmAction: async () => true },
      "features/api.js": { api: apiHandler },
      "features/session/capabilities.js": { privateInputScope: () => "instruction-device" },
      "features/session/instance-catalog.js": { loadSessionInstances: () => apiHandler("/api/settings/environments") },
    },
    globals: {
      document: doc,
      window: { innerWidth: 1200, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
    },
  });
  activeCleanups.push(() => loader.dispose());

  const coreStateMod = await loader.importModule("core/state.js");
  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "instruction-device" } });
  coreStateMod.setSidebar({ projects: [] });
  const selectMod = await loader.importModule("ui/select.js");
  const remoteSettingsMod = await loader.importModule("features/settings/remote-settings.js");
  return {
    element,
    selectMod,
    mountRemoteSettings: remoteSettingsMod.mountRemoteSettings,
  };
}

test("AGY 正文子代理卡片带 agentThreadId 时可点击打开，合并保留 ID 与已核对终态且允许续跑唤醒", async () => {
  const parentId = "antigravity-027a2c7f-9939-46e3-a555-607bfd5db7c7";
  const childId = "antigravity-agent-027a2c7f-9939-46e3-a555-607bfd5db7c7__945a55fc-4560-4180-8d04-304de672710a";
  const opened = [];
  const doc = createMockDocument();
  const makeNode = (tag = "div", className = "", text = "") => createFakeElement(tag, className, text, doc);

  const mainState = {
    selectedId: parentId,
    creating: false,
    selectionVersion: 1,
    thread: { id: parentId, backend: "antigravity", capabilities: { subagents: true } },
    turns: new Map(),
    turnVersions: new Map(),
    itemVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
    transcriptEvents: new Map(),
    historyInitialized: true,
    historyLoading: false,
    olderCursor: null,
    historyVersion: 1,
    tokenUsageVersion: 1,
    fastModeVersion: 1,
    goalVersion: 1,
    queueVersion: 1,
    liveState: null,
    sideHistoryVersion: 0,
  };
  const paneRegistryMock = createPaneRegistryMock({
    readMainSessionState: () => mainState,
  });

  await withHarnessMocks(
    {
      "background-tasks.js": backgroundTasksMock,
      "ui/button.js": { createButton: ({ label, onClick }) => createFakeButton(label, label, onClick, "", doc) },
      "ui/dom.js": { element: makeNode, button: createFakeButton, $: () => null },
      "ui/icons.js": { icon: name => makeNode("span", "ui-icon", name) },
      "ui/notice.js": { notice: noop },
      "core/actions.js": {
        renderApprovals: noop,
        renderMessages: noop,
        renderSidebar: noop,
        resolvePending: noop,
        scheduleMessages: noop,
        selectThread: asyncNoop,
        updateComposer: noop,
      },
      "core/pane-registry.js": paneRegistryMock,
      "core/stores.js": { transcriptCache: null },
      "core/util.js": { randomId: () => "id-1" },
      "features/appearance/theme.js": {
        appearance: { liveThreadCacheLimit: 4 },
        liveThreadCacheDefault: 4,
        liveThreadCacheMin: 1,
        liveThreadCacheMax: 20,
      },
      "features/composer/draft-restore.js": { recoverFailedInput: asyncNoop },
      "features/composer/metrics.js": { updateContextUsage: noop },
      "features/composer/model-catalog.js": { reconcileRemoteFastPreference: noop },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
      "features/composer/send-state.js": { sending: null },
      "features/conversation/event-sync.js": {
        pendingOpenReadVersion: 0,
        pendingPassiveReadThreadId: null,
        scheduleReload: noop,
        setPendingOpenReadVersion: noop,
        setPendingPassiveReadThreadId: noop,
      },
      "features/conversation/selection-state.js": { syncThreadHash: noop },
      "features/conversation/transcript.js": {
        cancelPendingTranscriptPersist: noop,
        rememberTranscript: noop,
        resetMessages: noop,
      },
      "features/conversation/pending-state.js": { acceptedSendItem: () => null },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/messages/media.js": { messageImageMediaReads: new WeakMap() },
      "features/messages/message-edit.js": {
        abortIdleMessageEdit: noop,
        applyAcceptedMessageEdit: noop,
        editingMessage: null,
        isLocalMessageEditInFlight: () => false,
        noteLocalEditReverted: noop,
        prepareHistoryPageEditHandoff: () => ({}),
        setEditingMessage: noop,
      },
      "features/messages/user-content.js": { markVisibleThreadRead: asyncNoop },
      "features/queue/queue.js": { reconcileQueuedEditRecovery: noop },
      "features/queue/sent-display.js": {
        reconcileConfirmedInputOrder: () => false,
        reconcileSentMessageDisplays: noop,
      },
      "features/queue/state.js": {
        pendingSteer: null,
        setPendingSteer: noop,
        syncEditableMessageMetadata: noop,
      },
      "features/session/connection-state.js": {
        recoveryErrorSilenceDepth: 0,
        refreshTimer: null,
        setRefreshTimer: noop,
      },
      "features/session/instances.js": { threadLocation: () => "" },
      "features/session/related.js": createRelatedMock({
        openRelatedThread: async (item, kind, parent) => { opened.push({ item, kind, parent }); },
      }),
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => mainState.thread,
        discardPersistentThreadDisplay: noop,
        threadDisplayKey: id => id,
        threadDisplays: new Map(),
        threadEphemeralState: () => false,
      },
      "features/session/thread-display.js": { rememberThreadDisplay: noop },
      "features/sidebar/deletion-state.js": deletionStateNoopMock,
    },
    async loader => {
      const coreStateMod = await loader.importModule("core/state.js");
      coreStateMod.setConnected(true);
      coreStateMod.setSession({ device: { id: "local-dev", createdAtMs: 1 }, capabilities: {} });
      const creationStateMod = await loader.importModule("features/composer/creation-state.js");
      creationStateMod.assignCreationBackend("antigravity");
      const relatedStateMod = await loader.importModule("features/session/related-state.js");
      relatedStateMod.setRelatedSessionView(null);

      const historyStateMod = await loader.importModule("features/conversation/history-state.js");
      const subagentsMod = await loader.importModule("features/messages/subagents.js");
      const transcriptEventsMod = await loader.importModule("features/conversation/transcript-events.js");
      const liveStoreMod = await loader.importModule("features/conversation/live-store.js");
      const historyMod = await loader.importModule("features/conversation/history.js");

      // 1) 无 agentThreadId 时不可点击；收到回填后的 agentThreadId 时同节点立即升级为可点击按钮并支持键盘 Enter/Space 打开
      const unbound = {
        id: "agy-tool-call_1",
        type: "collabAgentToolCall",
        source: "antigravity",
        tool: "spawn_agent",
        displayName: "Frontend Stream Render Auditor",
        displayStatus: "active",
        status: "inProgress",
      };
      const node = subagentsMod.renderSubagentItem(unbound, null, true);
      assert.equal(node.onclick, null);
      assert.equal(node.getAttribute("role"), "status");
      assert.equal(historyStateMod.completedItem(unbound), false);

      const bound = { ...unbound, agentThreadId: childId };
      subagentsMod.renderSubagentItem(bound, node, true);
      assert.equal(typeof node.onclick, "function");
      assert.equal(node.tabIndex, 0);
      assert.equal(node.getAttribute("role"), "button");
      assert.equal(node.title || "", "", "子智能体卡片不再设置原生 title，避免悬停弹出默认提示框");
      assert.equal(node.getAttribute("aria-label"), "Frontend Stream Render Auditor，开始工作，查看会话");
      node.click();
      let prevented = 0;
      node.onkeydown({ key: "Enter", preventDefault() { prevented++; } });
      node.onkeydown({ key: " ", preventDefault() { prevented++; } });
      assert.equal(prevented, 2);
      assert.equal(opened.length, 3);
      assert.deepEqual(JSON.parse(JSON.stringify(opened[0])), {
        item: { id: childId, name: "Frontend Stream Render Auditor", status: "active", running: true },
        kind: "subagent",
        parent: parentId,
      });

      // 禁用子代理或已处于子代理视图时，卡片必须不可点击且带 disabled 样式
      mainState.thread = { id: parentId, backend: "antigravity", capabilities: { subagents: false } };
      subagentsMod.renderSubagentItem(bound, node, true);
      assert.equal(node.onclick, null);
      assert.equal(node.classList.contains("subagent-item-disabled"), true);
      assert.equal(node.getAttribute("aria-disabled"), "true");
      mainState.thread = { id: parentId, backend: "antigravity", capabilities: { subagents: true } };
      relatedStateMod.setRelatedSessionView({ kind: "subagent", threadId: childId });
      subagentsMod.renderSubagentItem(bound, node, true);
      assert.equal(node.onclick, null);
      relatedStateMod.setRelatedSessionView(null);

      // 1b) 主面板 ctx.mode="main" 必须保持可点击与键盘激活；side/subagent/未知 mode 与关联整页必须禁止嵌套打开
      const grandchildId = "antigravity-agent-parent-1__child-2";
      const mainCtx = { mode: "main", threadId: parentId };
      opened.length = 0;
      const mainNode = subagentsMod.renderSubagentItem(bound, null, true, mainCtx);
      assert.equal(typeof mainNode.onclick, "function", "主面板传入 ctx.mode=main 时正文子智能体卡片必须可点击");
      assert.equal(typeof mainNode.onkeydown, "function");
      assert.equal(mainNode.tabIndex, 0);
      assert.equal(mainNode.getAttribute("role"), "button");
      assert.equal(mainNode.getAttribute("aria-label"), "Frontend Stream Render Auditor，开始工作，查看会话");
      mainNode.click();
      let mainPrevented = 0;
      mainNode.onkeydown({ key: "Enter", preventDefault() { mainPrevented++; } });
      mainNode.onkeydown({ key: " ", preventDefault() { mainPrevented++; } });
      assert.equal(mainPrevented, 2);
      assert.equal(opened.length, 3);
      assert.deepEqual(JSON.parse(JSON.stringify(opened[0])), {
        item: { id: childId, name: "Frontend Stream Render Auditor", status: "active", running: true },
        kind: "subagent",
        parent: parentId,
      });

      // 主面板内多目标、自引用或处于手机关联整页（relatedSessionView 非空）时仍须禁止打开
      const completedBound = { ...bound, displayStatus: "completed", status: "completed" };
      const multiTargetNode = subagentsMod.renderSubagentItem(
        { ...completedBound, receiverThreadIds: [childId, grandchildId] },
        null,
        false,
        mainCtx,
      );
      assert.equal(multiTargetNode.onclick, null);
      assert.equal(multiTargetNode.getAttribute("role"), null);
      const selfRefNode = subagentsMod.renderSubagentItem({ ...unbound, agentThreadId: parentId }, null, false, mainCtx);
      assert.equal(selfRefNode.onclick, null);
      assert.equal(selfRefNode.getAttribute("role"), "status");
      // ctx={ mode: "main" } 缺失 threadId 键时须回退 selectedId，仍能过滤对当前主会话的自引用
      const missingTidSelfRef = subagentsMod.renderSubagentItem({ ...unbound, agentThreadId: parentId }, null, false, { mode: "main" });
      assert.equal(missingTidSelfRef.onclick, null);
      relatedStateMod.setRelatedSessionView({ kind: "subagent", threadId: childId });
      subagentsMod.renderSubagentItem(bound, mainNode, true, mainCtx);
      assert.equal(mainNode.onclick, null);
      assert.equal(mainNode.onkeydown, null);
      assert.equal(mainNode.getAttribute("role"), "status");
      assert.equal(mainNode.getAttribute("tabindex"), null);
      relatedStateMod.setRelatedSessionView(null);
      // 退出关联整页回到主会话后，同一节点原地重绘必须完整恢复点击、键盘与无障碍属性
      subagentsMod.renderSubagentItem(bound, mainNode, true, mainCtx);
      assert.equal(typeof mainNode.onclick, "function", "退出关联整页后同一主节点须恢复 onclick");
      assert.equal(typeof mainNode.onkeydown, "function", "退出关联整页后同一主节点须恢复 onkeydown");
      assert.equal(mainNode.tabIndex, 0);
      assert.equal(mainNode.getAttribute("role"), "button");
      assert.equal(mainNode.getAttribute("aria-label"), "Frontend Stream Render Auditor，开始工作，查看会话");

      // 同文档侧边面板（side）、只读子智能体面板（subagent）及缺少 mode 的上下文必须禁止嵌套打开；
      // 同时即使主会话切换 rebind 期间 thread 暂为 null，非主面板卡片也不得误加 subagent-item-disabled 置灰残留
      const prevThread = mainState.thread;
      mainState.thread = null;
      for (const blockedCtx of [
        { mode: "side", threadId: "side-thread-1" },
        { mode: "subagent", threadId: childId },
        { threadId: parentId },
      ]) {
        const activeNestedCard = { ...unbound, agentThreadId: grandchildId };
        const activeBlockedNode = subagentsMod.renderSubagentItem(activeNestedCard, null, true, blockedCtx);
        assert.equal(activeBlockedNode.onclick, null, `ctx=${JSON.stringify(blockedCtx)} 不得绑定点击`);
        assert.equal(activeBlockedNode.onkeydown, null, `ctx=${JSON.stringify(blockedCtx)} 不得绑定键盘打开`);
        assert.equal(activeBlockedNode.getAttribute("role"), "status");
        assert.equal(activeBlockedNode.getAttribute("tabindex"), null);
        assert.equal(activeBlockedNode.classList.contains("subagent-item-disabled"), false, `非主面板 ctx=${JSON.stringify(blockedCtx)} 不得受主会话暂态空 thread 影响而置灰`);
        assert.equal(activeBlockedNode.getAttribute("aria-disabled"), null);
        assert.equal(activeBlockedNode.getAttribute("aria-label"), "Frontend Stream Render Auditor，开始工作");

        const completedNestedCard = { ...completedBound, agentThreadId: grandchildId };
        const completedBlockedNode = subagentsMod.renderSubagentItem(completedNestedCard, null, false, blockedCtx);
        assert.equal(completedBlockedNode.onclick, null, `ctx=${JSON.stringify(blockedCtx)} 已完成卡片不得绑定点击`);
        assert.equal(completedBlockedNode.onkeydown, null);
        assert.equal(completedBlockedNode.getAttribute("role"), null);
        assert.equal(completedBlockedNode.getAttribute("tabindex"), null);
        assert.equal(completedBlockedNode.classList.contains("subagent-item-disabled"), false);
        assert.equal(completedBlockedNode.getAttribute("aria-disabled"), null);
        assert.equal(completedBlockedNode.getAttribute("aria-label"), "Frontend Stream Render Auditor，已完成");
      }
      mainState.thread = prevThread;

      // 2) completedItem 对 AGY collabAgentToolCall 严格以真实 displayStatus 为准，不受父轮 remoteItemCompleted 或旧 completedAtMs 干扰
      assert.equal(historyStateMod.completedItem({ ...bound, remoteItemCompleted: true, completedAtMs: 2000 }), false);
      const reconciled = {
        ...bound,
        displayStatus: "completed",
        status: "completed",
        completedAtMs: 5000,
      };
      assert.equal(historyStateMod.completedItem(reconciled), true);

      // 3) mergeItemProjection 即使遇到显式 agentThreadId: null / "" 也保留已绑定 ID，并阻止无 ID 或 fromTurnCompleted 回退终态
      for (const nullish of [undefined, null, "", "   "]) {
        const incoming = { ...unbound, completedAtMs: 2000 };
        if (nullish !== undefined) incoming.agentThreadId = nullish;
        const merged = transcriptEventsMod.mergeItemProjection(reconciled, incoming);
        assert.equal(merged.agentThreadId, childId);
        assert.equal(merged.displayStatus, "completed");
        assert.equal(merged.status, "completed");
      }
      const mergedTurnCompletedStale = transcriptEventsMod.mergeItemProjection(reconciled, {
        ...bound,
        displayStatus: "active",
        status: "inProgress",
      }, { fromTurnCompleted: true });
      assert.equal(mergedTurnCompletedStale.agentThreadId, childId);
      assert.equal(mergedTurnCompletedStale.displayStatus, "completed");
      assert.equal(mergedTurnCompletedStale.status, "completed");

      // 4) 真实后端 item/updated 携带同一 agentThreadId 续跑唤醒时允许从 completed 切回 active 且不继承旧 completedAtMs
      const reactivated = transcriptEventsMod.mergeItemProjection(reconciled, {
        ...bound,
        displayStatus: "active",
        status: "inProgress",
      });
      assert.equal(reactivated.agentThreadId, childId);
      assert.equal(reactivated.displayStatus, "active");
      assert.equal(reactivated.status, "inProgress");
      assert.equal(reactivated.completedAtMs, undefined);
      assert.equal(historyStateMod.completedItem(reactivated), false);

      // 5) mergeHistoryTurn 全路径校验：
      // 5a) live 为活跃态（含旧 remoteItemCompleted）合并服务端已核对终态快照 -> 升级为 completed，绝不被活态卡死
      mainState.turns.set("t1", { id: "t1", status: "completed", items: [{ ...bound, remoteItemCompleted: true }] });
      mainState.itemVersions.set("t1:agy-tool-call_1", 10);
      const upgraded = historyMod.mergeHistoryTurn({ id: "t1", status: "completed", items: [reconciled] }, 5);
      assert.equal(upgraded.items[0].displayStatus, "completed");
      assert.equal(upgraded.items[0].agentThreadId, childId);

      // 5b) live 已核对终态合并迟到活跃态快照 -> 保持 completed 与 agentThreadId
      mainState.turns.set("t1", { id: "t1", status: "completed", items: [reconciled] });
      const preserved = historyMod.mergeHistoryTurn({ id: "t1", status: "completed", items: [unbound] }, 5);
      assert.equal(preserved.items[0].displayStatus, "completed");
      assert.equal(preserved.items[0].agentThreadId, childId);

      // 5c) active -> active 合并（非 newer 且非 streaming）也经由 mergeItemProjection 保留已绑定 agentThreadId
      mainState.turns.set("t1", { id: "t1", status: "completed", items: [bound] });
      mainState.itemVersions.set("t1:agy-tool-call_1", 2);
      const keptIdActive = historyMod.mergeHistoryTurn({ id: "t1", status: "completed", items: [{ ...unbound, agentThreadId: null }] }, 5);
      assert.equal(keptIdActive.items[0].agentThreadId, childId);
      assert.equal(keptIdActive.items[0].displayStatus, "active");

      // 6) liveThreadMatchesFingerprint 检测 agentThreadId 回填与 displayStatus 变化
      const store = {
        hydrated: true,
        syncState: "live",
        knownTurnCount: 1,
        turns: new Map([["t1", { id: "t1", status: "completed", items: [unbound] }]]),
      };
      const fpBound = {
        historyFingerprint: {
          turnCount: 1,
          latestTurnId: "t1",
          latestTurnStatus: "completed",
          latestItemCount: 1,
          incompleteItemCount: 1,
          latestItemId: "agy-tool-call_1",
          latestItemStatus: "inProgress",
          latestItemContentLen: 0,
          subagentStates: [{ id: "agy-tool-call_1", status: "inProgress", displayStatus: "active", agentThreadId: childId, agents: [] }],
        },
      };
      assert.equal(liveStoreMod.liveThreadMatchesFingerprint(store, fpBound), false, "服务端已回填 agentThreadId 时指纹必须判不匹配以触发静默校准");
      store.turns.set("t1", { id: "t1", status: "completed", items: [bound] });
      assert.equal(liveStoreMod.liveThreadMatchesFingerprint(store, fpBound), true);
      const fpCompleted = {
        historyFingerprint: {
          ...fpBound.historyFingerprint,
          incompleteItemCount: 0,
          latestItemStatus: "completed",
          subagentStates: [{ id: "agy-tool-call_1", status: "completed", displayStatus: "completed", agentThreadId: childId, agents: [] }],
        },
      };
      assert.equal(liveStoreMod.liveThreadMatchesFingerprint(store, fpCompleted), false, "服务端已核对 completed 时指纹必须判不匹配");
    },
    { globals: { document: doc, window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop } } }
  );

  // 7) 校验样式表含可点击卡片指针、hover、active 与 focus-visible 规范态
  const sheet = loadHarnessCss();
  assert.equal(sheet.hasDeclaration(".subagent-item[role=button]:not(.subagent-item-disabled)", "cursor", "pointer"), true);
  assert.equal(sheet.hasDeclaration(".subagent-item[role=button]:not(.subagent-item-disabled):not(.failed):hover", "color", "var(--text)"), true);
  assert.equal(sheet.hasDeclaration(".subagent-item[role=button]:not(.subagent-item-disabled):active", "opacity", /^0?\.75$/), true);
  assert.equal(sheet.hasDeclaration(".subagent-item[role=button]:not(.subagent-item-disabled):focus-visible", "outline", "1px solid var(--focus-ring)"), true);
  assert.equal(sheet.hasDeclaration(".subagent-item[role=button]:not(.subagent-item-disabled):focus-visible", "outline-offset", "-1px"), true);
});


test("实例设置加载防挤压与缓存优先静默更新：冷启动纯骨架、持久化快照秒开锁写、无变化零重建、手动重读保留内容", async () => {
  const persistedStore = new Map();
  let getDelayMs = 0;
  const makePersistedReadCache = () => ({
    async get(scope, kind, id) {
      if (getDelayMs > 0) await new Promise(resolve => setTimeout(resolve, getDelayMs));
      const raw = persistedStore.get(JSON.stringify([scope, kind, id]));
      return raw ? JSON.parse(raw) : null;
    },
    async put(scope, kind, id, value) {
      persistedStore.set(JSON.stringify([scope, kind, id]), JSON.stringify(value));
    },
    async remove(scope, kind, id) {
      persistedStore.delete(JSON.stringify([scope, kind, id]));
    },
  });

  const makeSnapshot = (todo = true, rev = "rev-1") => ({
    ok: true,
    instanceId: "codex:local",
    backend: "codex",
    settingsEpoch: "ep-1",
    instanceRevision: 1,
    path: "/home/codex/config.toml",
    revision: rev,
    preferenceRevision: "pref-1",
    readOnly: false,
    readOnlyReason: "",
    updated: false,
    capabilities: {},
    capabilityError: "",
    extraSettings: [],
    models: [{ model: "m1", displayName: "Model One", supportedReasoningEfforts: [{ reasoningEffort: "high" }], hiddenByInstance: false }],
    settings: {
      todo, memories: false, memoriesAllowTools: true, multiAgent: true, goals: false,
      persistentSideThreads: false, ultraReasoningEnabled: false, hiddenModelIds: [],
    },
    connection: { mode: "account", email: "alice@example.com", plan: "Pro", apiName: "", apiUrl: "", canConfigureApi: false },
    websocket: { state: "official", enabled: true, canToggle: false, message: "官方 WebSocket" },
  });

  async function createSessionHost(apiHandler) {
    const doc = createMockDocument();
    const element = (tag, className = "", text = "") => createFakeElement(tag, className, text, doc);
    const button = (text, label, action, className = "") => createFakeButton(text, label, action, className, doc);
    const instances = [{
      id: "codex:local", backend: "codex", label: "Codex", ready: true,
      environmentId: "local", distribution: "", user: "", home: "/home/codex", executable: "codex.exe",
    }];
    const loader = createHarnessModuleLoader({
      mocks: {
        "ui/clipboard.js": { copyText: asyncNoop },
        "ui/dom.js": { element, button, $: (sel, root = doc.body) => root?.querySelector?.(sel) ?? null },
        "ui/dialog.js": {
          confirmAction: async () => true,
          createModalDialog: () => element("dialog"),
          openSettingsPrompt: () => null,
        },
        "ui/icons.js": { icon: name => element("span", "ui-icon", name) },
        "ui/notice.js": { notice: noop },
        "core/actions.js": {
          loadModels: async () => [],
          refreshSkillCatalog: asyncNoop,
          updateComposer: noop,
        },
        "core/pane-registry.js": {
          getAllRegisteredConversationPanes: () => [],
          readMainComposerState: () => ({}),
        },
        "core/stores.js": { readCache: makePersistedReadCache() },
        "features/api.js": { api: apiHandler },
        "features/session/capabilities.js": { privateInputScope: s => s?.scope || "" },
        "features/session/instances.js": {
          activeInstanceId: () => "codex:local",
          availableSessionInstances: () => instances,
          sessionInstances: instances,
          sessionInstanceEnabled: () => true,
        },
        "features/session/instance-catalog.js": {
          loadSessionInstances: async () => instances,
          setInstanceDisplay: asyncNoop,
        },
        "features/session/thread-cache.js": { invalidateModelCatalog: noop },
        "features/composer/options-state.js": {
          selectedEffort: "",
          setSelectedEffort: noop,
        },
        "features/settings/shared-state.js": {
          sharedSettingsWritable: s => !!s && !s.readOnly,
          sharedSettingsState: { epoch: "ep-1", instanceRevision: 1 },
          subscribeSharedSettings: () => noop,
        },
        "features/settings/instance-api-settings.js": {
          mountInstanceApiSettings: () => ({ dispose: noop }),
        },
      },
      globals: {
        document: doc,
        window: { innerWidth: 1200, innerHeight: 800, visualViewport: null, addEventListener: noop, removeEventListener: noop },
        localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
      },
    });
    activeCleanups.push(() => loader.dispose());

    const coreStateMod = await loader.importModule("core/state.js");
    coreStateMod.setConnected(true);
    coreStateMod.setSession({ scope: "local", readOnly: false });
    const { mountInstanceSettingsPage } = await loader.importModule("features/settings/instance-settings.js");
    const page = element("div", "appearance-settings-page");
    doc.body.append(page);
    const mounted = mountInstanceSettingsPage({ page, section: "general" });
    activeCleanups.push(() => mounted.dispose());
    return { page, mounted };
  }

  // 1) 冷启动无缓存：接入方式整行纯骨架（无实字“接入方式”混搭）、正文纯骨架、底栏不重复显示“正在读取实例设置…”
  let resolveCold;
  const h1 = await createSessionHost(() => new Promise(resolve => { resolveCold = resolve; }));
  const coldShow = h1.mounted.show();
  await new Promise(resolve => setTimeout(resolve, 10));
  const identityRow1 = h1.page.querySelector(".instance-identity-row");
  const identityCopy1 = h1.page.querySelector(".instance-identity-copy");
  const identityLabel1 = h1.page.querySelector(".instance-identity-label");
  const status1 = h1.page.querySelector(".instance-settings-status");
  assert.equal(identityRow1.hidden, false, "冷启动首读时接入方式行应保留占位高度");
  assert.ok(identityCopy1?.classList?.contains("appearance-field-copy--compact"), "接入方式行必须挂载 appearance-field-copy--compact 36px 紧凑槽位防止提示显隐引起行高跳动");
  assert.ok(identityLabel1.querySelector(".ui-skel-line"), "接入方式行左侧在骨架态必须为骨架条而非实字“接入方式”");
  assert.ok(h1.page.querySelector(".instance-settings-content").querySelectorAll(".ui-skel").length >= 4, "正文应渲染纯骨架");
  assert.equal(status1.textContent, "", "已有骨架屏时底栏不得重复显示“正在读取实例设置…”");

  resolveCold(makeSnapshot(true, "rev-1"));
  await coldShow;
  assert.equal(identityLabel1.textContent, "接入方式");
  assert.equal(persistedStore.size, 1, "真实配置核对确认后应写入 instance-settings 持久缓存");
  h1.mounted.dispose();

  const findById = (root, id) => {
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (node.id === id) return node;
      for (const c of node.children || []) stack.push(c);
    }
    return null;
  };

  // 2) 重开/刷新命中持久化快照：后端未返回前立即渲染真实控件并锁定只读、不显示骨架、不显示重复“正在读取…”，
  //    后台静默核对结果一致时零重建直接解锁同一控件节点；手动“重新读取”保留既有内容并点亮锁宽 Loading + 顶边扫描线。
  let resolveRevalidate, resolveManual;
  let calls = 0;
  const h2 = await createSessionHost(() => {
    calls += 1;
    if (calls === 1) return new Promise(resolve => { resolveRevalidate = resolve; });
    return new Promise(resolve => { resolveManual = resolve; });
  });
  const warmShow = h2.mounted.show();
  await new Promise(resolve => setTimeout(resolve, 15));
  const todoSwitchBefore = findById(h2.page, "settings-general-todo");
  assert.ok(todoSwitchBefore, "命中持久化快照应立即渲染真实控件而不退回骨架屏");
  assert.equal(todoSwitchBefore.disabled, true, "后台静默核对完成前持久快照必须保持只读锁写");
  assert.equal(h2.page.querySelector(".instance-settings-status").textContent, "", "静默核对期底栏不重复显示“正在读取实例设置…”");
  assert.equal(h2.page.querySelector(".ui-revalidating-host").classList.contains("is-revalidating"), false, "静默核对不置灰正文");

  resolveRevalidate(makeSnapshot(true, "rev-1"));
  await warmShow;
  const todoSwitchAfter = findById(h2.page, "settings-general-todo");
  assert.strictEqual(todoSwitchAfter, todoSwitchBefore, "静默核对内容无变化时应复用原控件节点不重建 DOM");
  assert.equal(todoSwitchAfter.disabled, false, "核对确认后应立即解锁写入");

  // 手动“重新读取”：保留当前内容，按钮锁宽 Loading + 顶部 2px 扫描线
  const reloadBtn = h2.page.querySelector(".instance-settings-actions").querySelector("button");
  reloadBtn.click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h2.page.querySelector(".ui-revalidating-host").classList.contains("is-revalidating"), true, "手动重读时保留旧内容并展示重检态");
  assert.equal(reloadBtn.getAttribute("aria-busy"), "true", "手动重读按钮应进入锁宽 Loading");
  assert.strictEqual(findById(h2.page, "settings-general-todo"), todoSwitchAfter, "手动重读不得清空既有设置卡片");
  resolveManual(makeSnapshot(true, "rev-1"));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h2.page.querySelector(".ui-revalidating-host").classList.contains("is-revalidating"), false);
  assert.equal(reloadBtn.getAttribute("aria-busy"), "false");
  h2.mounted.dispose();

  // 3) 持久化读取慢于实时接口时，迟到持久快照绝不覆盖更新的实时配置
  getDelayMs = 30;
  const h3 = await createSessionHost(async () => makeSnapshot(false, "rev-2"));
  await h3.mounted.show();
  await new Promise(resolve => setTimeout(resolve, 45));
  const todoSwitch3 = findById(h3.page, "settings-general-todo");
  assert.equal(todoSwitch3.checked, false, "实时接口先返回时迟到旧持久快照绝不能倒退覆盖");
  assert.equal(todoSwitch3.disabled, false);
  h3.mounted.dispose();
});


test("权限页、定时任务、文件/变更、指令、远程会话与提示词优化弹窗加载防挤压与纯骨架契约", async () => {
  // 1) 权限页运行时：冷启动纯骨架且底栏不重复显示“正在读取实例权限…”；保存期按钮保持“保存”宽度 + aria-busy
  let resolveRead, resolveSave;
  const h = await createPermissionSettingsHarness((path, body) => {
    if (body?.operation === "save") return new Promise(resolve => { resolveSave = resolve; });
    return new Promise(resolve => { resolveRead = resolve; });
  });
  const showPromise = h.settings.show();
  const findAll = (root, pred) => {
    const out = [];
    const visit = n => { if (!n) return; if (pred(n)) out.push(n); for (const c of n.children || []) visit(c); };
    visit(root);
    return out;
  };
  assert.ok(findAll(h.page, n => (n.className || "").includes("ui-skel")).length >= 4, "权限页首读应渲染纯骨架行");
  assert.equal(h.status().textContent, "", "权限页已有骨架时底栏不重复显示“正在读取实例权限…”");
  resolveRead(permissionRecord("codex:local", { approvalPolicy: "on-request", sandboxMode: "workspace-write" }));
  await showPromise;

  h.edit("approvalPolicy", "never");
  const saveBtn = h.save();
  const savePromise = saveBtn.onclick();
  assert.equal(saveBtn.textContent, "保存", "权限页保存按钮在加载期应保持原宽度文案“保存”而非改为“正在保存…”");
  assert.equal(saveBtn.getAttribute("aria-busy"), "true");
  assert.equal(saveBtn.disabled, true);
  resolveSave(permissionRecord("codex:local", { approvalPolicy: "never", sandboxMode: "workspace-write" }, "r2"));
  await savePromise;
  assert.equal(saveBtn.getAttribute("aria-busy"), "false");

  // 2) 全站加载防挤压真实模块运行时与样式契约核对
  const sheet = loadHarnessCss();
  assert.ok(sheet.getKeyframes("ui-shimmer").length > 0);
  assert.ok(sheet.getKeyframes("ui-scanbar").length > 0);
  assert.equal(sheet.hasDeclaration(".ui-revalidating-host.is-revalidating > .ui-revalidating-bar", "opacity", "1"), true);
  assert.equal(sheet.hasDeclaration(".session-files-meta-bar", "display", "flex"), true);
  assert.equal(sheet.hasDeclaration(".session-files-meta-bar", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".instruction-skeleton-overlay", "position", "absolute"), true);

  // 2.1 recovery-store.js: readCacheKinds 须登记 "instance-settings" 持久缓存类型
  {
    const { createReadCache } = await import("../../assets/harness/recovery-store.js");
    const rc = createReadCache({ indexedDB: null });
    await assert.rejects(() => rc.list("scope-a", "unknown-kind"), /缓存类型无效/);
    await assert.rejects(() => rc.list("scope-a", "instance-settings"), /所属授权已变化/, "instance-settings 须通过 readCacheKinds 校验");
  }

  // 2.2 instance-api-settings.js + conversation-naming.js + remote-settings.js + prompt-optimization.js 运行时骨架与按钮锁宽 Loading
  {
    const doc = createMockDocument();
    const el = (tag, className = "", text = "") => createFakeElement(tag, className, text, doc);
    const btn = (text, label, action, className = "") => createFakeButton(text, label, action, className, doc);
    const loadingCalls = [];
    let resolveApiRead, resolveNamingSave, resolveRemoteSave, resolvePromptOptRead, resolvePromptOptSave;
    const sharedState = {
      ready: true,
      revision: 1,
      epoch: "e1",
      settings: {
        conversationNaming: { enabled: true, instanceId: "codex:local", model: "gpt-5", maxTitleChars: 24, systemPrompt: "请简短命名", refreshEnabled: true },
        promptOptimization: {
          enabled: true, instanceId: "codex:local", model: "gpt-5", reasoningEffort: "medium",
          style: "concise", includeRecentContext: true,
          prompts: { concise: "精简提示", structured: "结构化", coding: "编程" },
        },
      },
    };
    const instRecord = {
      id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true,
      environmentId: "local", user: "u", legacyDefault: true,
    };
    await withHarnessMocks(
      {
        "platform.js": platformMock,
        "ui/dom.js": { element: el, button: btn, $: (sel, scope) => (scope || doc.body).querySelector?.(sel) ?? null },
        "ui/icons.js": createIconsMock(n => el("span", "ui-icon", n)),
        "ui/button.js": {
          applyButton: b => b,
          createButton: (tx, opts = {}) => {
            const b = el("button", opts.className || "", typeof tx === "string" ? tx : (tx?.label || ""));
            if (typeof tx === "object" && tx?.onClick) b.onclick = tx.onClick;
            return b;
          },
          setButtonLoading: (b, loading, opts) => {
            loadingCalls.push({ id: b?.id || b?.textContent, btn: b, loading: !!loading, opts });
            if (b) {
              b.setAttribute("aria-busy", String(!!loading));
              if (opts && "disabled" in opts) b.disabled = !!opts.disabled;
            }
          },
        },
        "ui/input.js": {
          ...(await import("../../assets/harness/ui/input.js")),
          applyUnitInput: () => ({ setError: noop, sync: noop }),
          createTextInput: () => el("input"),
        },
        "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
        "ui/popup.js": popupNoopMock,
        "ui/select.js": {
          selectControl: (id, ariaLabel = "", opts = [], val = "") => {
            const s = el("button", "ui-select");
            s.id = id;
            s.options = opts || [];
            s.value = val != null && val !== "" ? String(val) : String(opts?.[0]?.value ?? "");
            s.setAttribute("aria-label", ariaLabel);
            return s;
          },
          setSelectOptions: (s, opts, val) => { if (s) { s.options = opts || []; s.value = val != null && val !== "" ? String(val) : String(opts?.[0]?.value ?? ""); } },
          setSelectValue: (s, val) => { if (s) s.value = String(val ?? ""); },
        },
        "ui/switch.js": {
          applySwitch: s => { s.type = "checkbox"; return s; },
          createSwitch: () => el("input", "ui-switch"),
          setSwitchState: (s, opts) => { if (s && opts) { if ("checked" in opts) s.checked = !!opts.checked; if ("disabled" in opts) s.disabled = !!opts.disabled; } },
        },
        "ui/dialog.js": { ...(await import("../../assets/harness/ui/dialog.js")), confirmAction: async () => true },
        "ui/menu-parts.js": { ...(await import("../../assets/harness/ui/menu-parts.js")), configureModelMenuWidth: noop },
        "core/pane-registry.js": createPaneRegistryMock(),
        "features/api.js": {
          operationErrorState: () => "failed",
          receiptResultState: () => "completed",
          promoteReadPriority: noop,
          readTurnIndex: async () => ({}),
          readTurnsAround: async () => ({}),
          hydrateToolOutput: async () => ({}),
          api: (path, body) => {
            if (path === "/api/settings/instance-api" || path === "/api/settings/api") {
              return new Promise(resolve => { resolveApiRead = resolve; });
            }
            if (path === "/api/settings/instructions") {
              if (body?.operation === "save" || body?.content != null) {
                return new Promise(resolve => { resolveRemoteSave = resolve; });
              }
              return Promise.resolve({ ok: true, instanceId: "codex:local", path: "~/.codex/AGENTS.md", content: "orig", lineEnding: "\n", revision: "r1" });
            }
            if (path === "/api/settings/environments") {
              return Promise.resolve({ ok: true, environments: [{ id: "local", user: "u", executables: { codex: "codex" } }], instances: [instRecord] });
            }
            if (path === "/api/settings/prompt-optimization") {
              return new Promise(resolve => { resolvePromptOptRead = resolve; });
            }
            if (path === "/api/read/models") {
              return Promise.resolve({ data: [{ model: "gpt-5", id: "gpt-5", displayName: "GPT-5", reasoningEfforts: ["medium"] }] });
            }
            if (path === "/api/settings/conversation-naming") {
              return Promise.resolve({ ok: true, defaults: { systemPrompt: "请简短命名" } });
            }
            return Promise.resolve({ ok: true });
          },
        },
        "features/settings/shared-settings.js": {
          sharedSettingsState: sharedState,
          refreshSharedSettings: async () => sharedState,
          subscribeSharedSettings: () => noop,
          saveSharedSettings: () => new Promise(resolve => {
            if (!resolveNamingSave) resolveNamingSave = resolve;
            else resolvePromptOptSave = resolve;
          }),
          saveSharedSettingsPatch: async () => sharedState,
        },
        "features/session/instances.js": {
          availableSessionInstances: () => [instRecord],
          installedSessionInstances: () => [instRecord],
          sessionInstanceEnabled: () => true,
          instanceDisplayName: () => "Codex",
        },
        "features/session/instance-catalog.js": { loadSessionInstances: async () => [instRecord] },
        "features/session/thread-cache.js": { readCachedInstanceModels: () => [{ id: "gpt-5", displayName: "GPT-5" }] },
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(n => [n, asyncNoop])));
        const stateMod = await loader.importModule("core/state.js");
        stateMod.setSession({
          device: { id: "d1", createdAtMs: 1 }, readOnly: false,
          capabilities: { conversationNamingMessages: true, sharedSettings: true, promptOptimization: true, promptOptimizationSettings: true },
        });
        stateMod.setConnected(true);

        // (a) instance-api-settings.js：首读纯骨架、双预留错误位、无冗余“正在读取当前实例 API 设置…”
        const apiMod = await loader.importModule("features/settings/instance-api-settings.js");
        const apiHost = el("div");
        doc.body.append(apiHost);
        const apiView = apiMod.mountInstanceApiSettings({
          container: apiHost,
          instanceId: "codex:local",
          instanceLabel: "Codex",
          backend: "codex",
        });
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(apiHost.querySelector(".instance-api-skeleton-form"), "API 设置首读须渲染 .instance-api-skeleton-form");
        const reservedErrors = apiHost.querySelectorAll(".instance-api-field-error").filter(n => n.classList.contains("is-reserved"));
        assert.ok(reservedErrors.length >= 2, `表单与骨架均须预留 .instance-api-field-error.is-reserved，实际 ${reservedErrors.length}`);
        assert.equal(apiHost.textContent.includes("正在读取当前实例 API 设置…"), false, "首读骨架期间不得重复显示“正在读取当前实例 API 设置…”");
        apiView?.dispose?.();

        // (b) conversation-naming.js：保存期间调用 setButtonLoading(save, true)
        const [sharedStateMod, namingMod] = await Promise.all([
          loader.importModule("features/settings/shared-state.js"),
          loader.importModule("features/settings/conversation-naming.js"),
        ]);
        Object.assign(sharedStateMod.sharedSettingsState, {
          ready: true,
          revision: 1,
          epoch: "e1",
          settings: structuredClone(sharedState.settings),
        });
        const namingHost = el("div");
        namingHost.isConnected = true;
        doc.body.append(namingHost);
        const namingView = namingMod.mountConversationNaming(namingHost);
        await namingView.show?.();
        await new Promise(resolve => setImmediate(resolve));
        const lenInput = namingHost.querySelectorAll("input").find(i => i.type === "number" || i.getAttribute("inputmode") === "numeric");
        if (lenInput) {
          lenInput.value = "32";
          lenInput.oninput?.();
        }
        const namingSaveBtn = namingHost.querySelectorAll("button").find(b => b.textContent.trim() === "保存");
        loadingCalls.length = 0;
        const namingSaveP = namingSaveBtn?.onclick?.();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(
          loadingCalls.some(c => c.btn === namingSaveBtn && c.loading === true),
          true,
          "conversation-naming.js 保存中须调用 setButtonLoading(save, true)"
        );
        resolveNamingSave?.(sharedState);
        await namingSaveP;
        namingView?.dispose?.();

        // (c) remote-settings.js：保存全局指令期间调用 setButtonLoading(save, true)
        const remoteMod = await loader.importModule("features/settings/remote-settings.js");
        const remoteDialog = el("div");
        remoteDialog.isConnected = true;
        const instSel = el("select"); instSel.id = "instruction-instance";
        const pathNode = el("span"); pathNode.id = "instruction-path";
        const contentInput = el("textarea"); contentInput.id = "instruction-content";
        const skelNode = el("div"); skelNode.id = "instruction-skeleton";
        const statusNode = el("p", "", "默认说明"); statusNode.id = "instruction-status";
        const remoteSaveBtn = el("button", "", "保存"); remoteSaveBtn.id = "instruction-save";
        const remoteReloadBtn = el("button", "", "重新读取"); remoteReloadBtn.id = "instruction-reload";
        remoteDialog.append(instSel, pathNode, contentInput, skelNode, statusNode, remoteSaveBtn, remoteReloadBtn);
        doc.body.append(remoteDialog);
        const remoteView = remoteMod.mountRemoteSettings(remoteDialog, {
          loadInstances: async () => ({
            environments: [{ id: "local", user: "u", executables: { codex: "codex" } }],
            instances: [instRecord],
          }),
          preferredInstance: () => "codex:local",
        });
        await remoteView.show("instructions");
        contentInput.value = "updated instruction";
        contentInput.oninput?.();
        loadingCalls.length = 0;
        const remoteSaveP = remoteSaveBtn.onclick?.();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(
          loadingCalls.some(c => c.btn === remoteSaveBtn && c.loading === true),
          true,
          "remote-settings.js 保存中须调用 setButtonLoading(save, true)"
        );
        resolveRemoteSave?.({ ok: true, instanceId: "codex:local", content: "updated instruction", lineEnding: "\n", revision: "r2" });
        await remoteSaveP;
        remoteView?.dispose?.();

        // (d) prompt-optimization.js：首读骨架 .prompt-optimization-settings-skeleton 与保存期 setButtonLoading(save, true)
        const poMod = await loader.importModule("features/composer/prompt-optimization.js");
        const poOpenP = poMod.openPromptOptimizationSettings();
        await new Promise(resolve => setImmediate(resolve));
        const poDialog = doc.body.querySelector("dialog");
        assert.ok(poDialog?.querySelector(".prompt-optimization-settings-skeleton"), "提示词优化弹窗首读须渲染 .prompt-optimization-settings-skeleton");
        resolvePromptOptRead?.({
          ok: true,
          styles: [{ id: "concise", label: "精简", defaultPrompt: "精简提示" }],
          defaults: {
            instanceId: "codex:local", model: "gpt-5", reasoningEffort: "medium", style: "concise", includeRecentContext: true,
            prompts: { concise: "精简提示", structured: "结构化", coding: "编程" },
          },
        });
        await poOpenP;
        await new Promise(resolve => setImmediate(resolve));
        const poArea = poDialog.querySelector("textarea");
        if (poArea) {
          poArea.value = "修改后的模板";
          poArea.oninput?.();
          poArea.dispatchEvent?.({ type: "input" });
        }
        const poSaveBtn = poDialog.querySelectorAll("button").find(b => b.textContent.includes("保存"));
        loadingCalls.length = 0;
        const poSaveP = poSaveBtn?.onclick?.();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(
          loadingCalls.some(c => c.btn === poSaveBtn && c.loading === true),
          true,
          "prompt-optimization.js 保存中须调用 setButtonLoading(save, true)"
        );
        resolvePromptOptSave?.(sharedState);
        await poSaveP;
        poDialog?.close?.();
      },
      {
        globals: {
          document: doc,
          window: { innerWidth: 1200, innerHeight: 800, addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true, matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }) },
          matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
          CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
          location: new URL("http://127.0.0.1:45222/"),
          history: { state: null, pushState: noop, replaceState: noop },
          localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
          sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
        },
      }
    );
  }

  // 2.3 appearance/dialog.js: .instruction-editor-wrap 须包含 #instruction-skeleton 与 #instruction-content
  {
    const doc = createMockDocument();
    const el = (tag, className = "", text = "") => createFakeElement(tag, className, text, doc);
    let capturedHtml = "";
    const screen = el("div");
    Object.defineProperty(screen, "innerHTML", { get: () => capturedHtml, set: v => { capturedHtml = String(v ?? ""); }, configurable: true });
    const fakeNode = () => {
      const n = el("div");
      n.querySelector = () => fakeNode();
      n.querySelectorAll = () => [];
      n.closest = () => {
        const p = el("div");
        const first = el("span");
        p.append(first);
        p.firstElementChild = first;
        return p;
      };
      return n;
    };
    const nodesBySel = new Map();
    const getNode = sel => { if (!nodesBySel.has(sel)) nodesBySel.set(sel, fakeNode()); return nodesBySel.get(sel); };
    screen.querySelector = sel => getNode(sel);
    screen.querySelectorAll = () => [];
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = tag => {
      const node = origCreate(tag);
      if (String(tag).toLowerCase() === "canvas") node.getContext = () => ({ font: "", measureText: t => ({ width: String(t || "").length * 8 }) });
      return node;
    };
    await withHarnessMocks(
      {
        "ui/dom.js": { $: sel => getNode(sel), element: el, button: () => fakeNode() },
        "ui/button.js": { applyButton: b => b, createButton: () => fakeNode(), setButtonLoading: noop },
        "ui/icons.js": { icon: name => el("span", "ui-icon", name) },
        "ui/input.js": { ...(await import("../../assets/harness/ui/input.js")), applyUnitInput: () => ({ setError: noop, sync: noop }), createTextInput: () => fakeNode() },
        "ui/motion.js": { MOTION_EXIT_FALLBACK_MS: 200, prefersReducedMotion: () => true, waitForMotionEnd: () => null },
        "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
        "ui/popup.js": popupNoopMock,
        "ui/select.js": { selectControl: () => fakeNode(), setSelectOptions: noop, setSelectValue: noop },
        "ui/segmented.js": { createSegmented: () => ({ root: fakeNode(), setValue: noop, setDisabled: noop }) },
        "ui/switch.js": { createSwitch: () => fakeNode(), setSwitchState: noop },
        "ui/tooltip.js": { dismissPinnedRichTooltip: noop },
        "ui/dialog.js": { ...(await import("../../assets/harness/ui/dialog.js")), confirmAction: async () => true },
        "diagnostics.js": { exportAndroidDiagnostics: asyncNoop, sendAndroidDiagnostics: asyncNoop, recordDiagnostic: noop, diagnosticLocation: () => "" },
        "permissions.js": { mountInstancePermissions: () => ({ refresh: asyncNoop, dispose: noop }) },
        "platform.js": platformMock,
        "pwa.js": { getPwaCacheState: () => ({ status: "idle" }), retryPwaCache: asyncNoop },
        "core/pane-registry.js": createPaneRegistryMock(),
        "features/api.js": { api: async () => ({ ok: true }) },
        "features/appearance/apply.js": { applyAppearance: noop, mountAutomaticThemeLightSetting: () => noop, setAppearanceThemeMode: noop, syncRemoteBackground: asyncNoop },
        "features/conversation/live-store.js": { pruneLiveThreadStores: noop },
        "features/composer/options-state.js": { rememberInstancePermissionCatalog: noop },
        "features/session/capabilities.js": createCapabilitiesMock(),
        "features/session/instance-catalog.js": { renderSessionInstances: noop },
        "features/session/instances.js": { availableSessionInstances: () => [], installedSessionInstances: () => [] },
        "features/settings/remote-settings.js": { mountRemoteSettings: () => ({ refresh: asyncNoop, dispose: noop }) },
        "features/settings/conversation-naming.js": { mountConversationNaming: () => ({ refresh: asyncNoop, dispose: noop }) },
        "features/settings/mcp-settings.js": { mountMcpSettings: () => ({ refresh: asyncNoop, dispose: noop }) },
        "features/settings/skills-settings.js": { mountSkillsSettings: () => ({ refresh: asyncNoop, dispose: noop }) },
        "features/settings/instance-settings-cache.js": { settingsEnvironments: async () => [], settingsPageCache: () => ({ get: () => null, set: noop, clear: noop }) },
        "features/settings/instance-settings.js": {
          instanceSettingPages: [{ id: "types", section: "general", pageId: "appearance-types-page" }],
          mountInstanceSettingsPage: () => ({ show: asyncNoop, refresh: asyncNoop, dispose: noop, showApiSettings: () => false }),
          mountShortcuts: () => ({ refresh: noop, dispose: noop }),
          readRememberedSettingsInstance: () => "",
          settingsNavigation: [{ id: "personal", label: "个人", items: [{ id: "customization", label: "外观" }] }],
        },
        "features/shell-state.js": { sessionMenu: null },
        "features/sidebar/list-state.js": { projectVisibleThreadCounts: () => new Map() },
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(n => [n, asyncNoop])));
        const stateMod = await loader.importModule("core/state.js");
        stateMod.setSession({
          device: { id: "d1", createdAtMs: 1 }, readOnly: false,
          capabilities: { conversationNamingMessages: true, sharedSettings: true, promptOptimization: true, promptOptimizationSettings: true },
        });
        stateMod.setConnected(true);
        const dialogMod = await loader.importModule("features/appearance/dialog.js");
        const dispose = dialogMod.mountSettingsPage(screen, { onBack: noop, onBeforeBack: () => true });
        try {
          assert.match(capturedHtml, /class="instruction-editor-wrap"[\s\S]*id="instruction-skeleton"[\s\S]*id="instruction-content"/);
        } finally {
          if (typeof dispose === "function") dispose();
          else dispose?.dispose?.();
        }
      },
      {
        globals: {
          document: doc,
          window: { innerWidth: 1200, innerHeight: 800, addEventListener: noop, removeEventListener: noop, matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), getComputedStyle: () => ({ getPropertyValue: () => "" }), requestAnimationFrame: cb => { cb(); return 1; }, cancelAnimationFrame: noop },
          ResizeObserver: class { observe() {} disconnect() {} },
          MutationObserver: class { observe() {} disconnect() {} },
          location: new URL("http://127.0.0.1:45222/"),
          history: { state: null, pushState: noop, replaceState: noop },
          localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
          sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
        },
      }
    );
  }

  // 2.4 changes-views.js + changes-pages.js + changes-store.js + scheduled-tasks.js + session-files.js + remote-access.js 运行时纯骨架校验
  {
    const doc = createMockDocument();
    const el = (tag, className = "", text = "") => createFakeElement(tag, className, text, doc);
    const btn = (text, label, action, className = "") => createFakeButton(text, label, action, className, doc);
    await withHarnessMocks(
      {
        "ui/dom.js": { $: (sel, scope) => (scope || doc.body).querySelector?.(sel) ?? null, element: el, button: btn },
        "ui/icons.js": createIconsMock(n => el("span", "ui-icon", n)),
        "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      },
      async loader => {
        const { createChangesViews } = await loader.importModule("session-tools/changes-views.js");
        const detail = el("div"), detailControls = el("div"), diffStats = el("div"),
          wrapButton = el("button"), wrapButtonSkel = el("span"), detailNotice = el("p"),
          fileList = el("div"), changesStatus = el("p");
        wrapButtonSkel.hidden = true;
        const views = createChangesViews({
          dom: {
            detail, detailControls, diffStats, wrapButton, wrapButtonSkel, detailNotice,
            fileList, changesStatus,
            rootLocation: { set: noop }, detailLocation: { set: noop },
            sectionLabel: el("span"), detailTitle: el("span"), detailPath: el("span"),
            detailMeta: el("span"), openFileButton: el("button"),
          },
          store: {
            state: {
              project: null, displayedProject: null, selectedFile: null, detailRecord: null,
              wrapLines: false, filter: "",
            },
            saveDetailScroll: noop,
          },
          hooks: { onSelectFile: noop, onOpenFile: noop, onToggleWrap: noop },
        });
        views.showDetailSkeleton();
        assert.equal(detailControls.hidden, false, "showDetailSkeleton 应保持工具栏占位");
        assert.equal(wrapButtonSkel.hidden, false, "showDetailSkeleton 须展示右侧换行按钮骨架块");
        assert.equal(wrapButton.hidden, true);
        assert.ok(detail.querySelector(".session-tools-diff-skeleton"), "showDetailSkeleton 须渲染 .session-tools-diff-skeleton");
        assert.equal(detailNotice.textContent.includes("正在读取文件差异…"), false, "骨架期间不得显示“正在读取文件差异…”");
      },
      { globals: { document: doc, window: { addEventListener: noop, removeEventListener: noop } } }
    );
  }
});


test("参考 Codex App：编辑排队消息 A 期间其余排队项编辑按钮保持可用，栈内已取回项从队列隐藏", async () => {
  const msgA = { id: "q-a", text: "消息 A", clientUserMessageId: "c-a", createdAt: 100 };
  const msgB = { id: "q-b", text: "消息 B", clientUserMessageId: "c-b", createdAt: 200 };
  const msgC = { id: "q-c", text: "消息 C", clientUserMessageId: "c-c", createdAt: 300 };
  const doc = createMockDocument();
  const element = (tag, className = "", text = "") => createFakeElement(tag, className, text, doc);
  const button = (text, label, action, className = "") => createFakeButton(text, label, action, className, doc);
  const began = [];
  const mainState = {
    selectedId: "t1",
    creating: false,
    thread: { id: "t1", backend: "codex", queuedMessages: [msgA, msgB, msgC], capabilities: {} },
  };
  const root = element("div", "queued-area");

  await withHarnessMocks(
    {
      "attachments.js": { renderQueuedMessageAttachments: () => null },
      "diagnostics.js": {
        diagnosticLocation: () => "",
        recordDiagnostic: noop,
        setDiagnosticSink: noop,
        newDiagnosticRequestId: () => "diag-1",
        traceDiagnosticRequest: asyncNoop,
        exportAndroidDiagnostics: asyncNoop,
        sendAndroidDiagnostics: asyncNoop,
        receiveDiagnosticRequest: noop,
        configureAndroidDiagnostics: noop,
      },
      "platform.js": platformMock,
      "ui/dom.js": {
        element,
        button,
        $: (sel, scope) => scope?.querySelector?.(sel) ?? null,
      },
      "ui/icons.js": createIconsMock(name => element("svg", name)),
      "ui/notice.js": { notice: noop },
      "ui/popup.js": popupNoopMock,
      "core/pane-registry.js": createPaneRegistryMock({
        getMainPaneRef: key => (key === "queuedArea" ? root : null),
        readMainSessionState: () => mainState,
      }),
      "features/composer/drafts.js": { recoveryGeneration: 1 },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: noop, validQueuedImageSources: Array.isArray, validSkillSelection: Array.isArray },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => noop,
        captureReceiptOwner: payload => ({ payload }),
        receiptActivityForThread: () => null,
        receiptNotice: noop,
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/queue/queued-edit.js": {
        beginQueuedMessageEdit: (tid, msg) => { began.push([tid, msg.id]); },
        finishQueuedMessageEdit: noop,
      },
      "features/queue/sent-display.js": sentDisplayNoopMock,
      "features/session/capabilities.js": createCapabilitiesMock({ privateInputScope: () => "dev" }),
      "features/session/thread-cache.js": { currentThreadDisplay: () => mainState.thread },
      "features/sidebar/deletion-state.js": deletionStateNoopMock,
      "features/messages/message-edit.js": {
        editingMessage: null,
        setEditingMessage: noop,
      },
    },
    async loader => {
      const coreStateMod = await loader.importModule("core/state.js");
      coreStateMod.setConnected(true);
      coreStateMod.setBusy(false);
      coreStateMod.setStopping(false);
      coreStateMod.setSession({ device: { id: "dev" } });
      const queueStateMod = await loader.importModule("features/queue/state.js");
      const queueMod = await loader.importModule("features/queue/queue.js");

      // 编辑消息按钮对所有待发普通排队项可用，不受旧编辑栈限制；仅在存在同会话排队在途操作或历史编辑中时禁用
      queueStateMod.setEditingQueuedMessage(null);
      queueMod.renderQueueArea(root);
      let rows = root.querySelectorAll(".queued-message");
      assert.deepEqual(rows.map(r => r.dataset.messageId), ["q-a", "q-b", "q-c"]);
      const editOptionB = rows[1].querySelector(".queued-menu-button").menuOptions[0];
      assert.equal(editOptionB.label, "编辑消息");
      assert.equal(editOptionB.disabled, false, "待发普通排队消息的编辑消息按钮应保持可用");
      editOptionB.action();
      assert.deepEqual(began, [["t1", "q-b"]]);

      // 存在同会话队列在途操作时禁用「编辑消息」
      queueStateMod.queuedActionBusy.add("t1:q-a");
      root.dataset.queueSignature = "";
      queueMod.renderQueueArea(root);
      rows = root.querySelectorAll(".queued-message");
      assert.equal(rows[1].querySelector(".queued-menu-button").menuOptions[0].disabled, true);
      queueStateMod.queuedActionBusy.clear();
    },
    { globals: { document: doc, window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop } } }
  );

  // 历史消息编辑中时禁用「编辑消息」
  await withHarnessMocks(
    {
      "attachments.js": { renderQueuedMessageAttachments: () => null },
      "diagnostics.js": {
        diagnosticLocation: () => "",
        recordDiagnostic: noop,
        setDiagnosticSink: noop,
        newDiagnosticRequestId: () => "diag-1",
        traceDiagnosticRequest: asyncNoop,
        exportAndroidDiagnostics: asyncNoop,
        sendAndroidDiagnostics: asyncNoop,
        receiveDiagnosticRequest: noop,
        configureAndroidDiagnostics: noop,
      },
      "platform.js": platformMock,
      "ui/dom.js": { element, button, $: (sel, scope) => scope?.querySelector?.(sel) ?? null },
      "ui/icons.js": createIconsMock(name => element("svg", name)),
      "ui/notice.js": { notice: noop },
      "ui/popup.js": popupNoopMock,
      "core/pane-registry.js": createPaneRegistryMock({
        getMainPaneRef: key => (key === "queuedArea" ? root : null),
        readMainSessionState: () => mainState,
      }),
      "features/composer/drafts.js": { recoveryGeneration: 1 },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: noop, validQueuedImageSources: Array.isArray, validSkillSelection: Array.isArray },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => noop,
        captureReceiptOwner: payload => ({ payload }),
        receiptActivityForThread: () => null,
        receiptNotice: noop,
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/queue/queued-edit.js": { beginQueuedMessageEdit: noop, finishQueuedMessageEdit: noop },
      "features/queue/sent-display.js": sentDisplayNoopMock,
      "features/session/capabilities.js": createCapabilitiesMock({ privateInputScope: () => "dev" }),
      "features/session/thread-cache.js": { currentThreadDisplay: () => mainState.thread },
      "features/sidebar/deletion-state.js": deletionStateNoopMock,
      "features/messages/message-edit.js": { editingMessage: { id: "hist-1" } },
    },
    async loader => {
      const coreStateMod = await loader.importModule("core/state.js");
      coreStateMod.setConnected(true);
      coreStateMod.setBusy(false);
      coreStateMod.setStopping(false);
      coreStateMod.setSession({ device: { id: "dev" } });
      const queueMod = await loader.importModule("features/queue/queue.js");
      const root2 = element("div", "queued-area");
      queueMod.renderQueueArea(root2);
      assert.equal(root2.querySelectorAll(".queued-message")[0].querySelector(".queued-menu-button").menuOptions[0].disabled, true);
    },
    { globals: { document: doc, window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop } } }
  );
});


test("排队消息取回即普通草稿：连续取回 A→B 经 removeQueued(returnDraft: true) 换行合并且不丢原草稿，失败不破坏当前草稿", async () => {
  const prompt = { value: "原普通草稿", focus() {} };
  const calls = [], notices = [], stored = new Map();
  let currentAttachments = [];
  stored.set("t1", { text: "原普通草稿", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null });
  const msgA = { id: "q-a", text: "第一条原文", clientUserMessageId: "c-a", createdAt: 100 };
  const msgB = { id: "q-b", text: "第二条原文", clientUserMessageId: "c-b", createdAt: 200 };
  let failRemoveB = false;
  const imgA = { kind: "inline", name: "a.png", mime: "image/png", dataUrl: "data:image/png;base64,AQID", size: 3 };
  let coreStateMod = null;
  const composerState = { selectedModel: "gpt-orig", selectedEffort: "high" };
  const receiptActivity = createLinkedReceiptActivity(() => coreStateMod);

  await withHarnessMocks(
    {
      "attachments.js": { attachmentsFromQueuedMessage: async () => [] },
      "local-inputs.js": { isLocalInput: entry => entry?.kind === "file" || entry?.kind === "folder" },
      "ui/notice.js": { notice: (text, error) => notices.push({ text, error: !!error }) },
      "ui/popup.js": { closePopup: noop },
      "core/actions.js": {
        closeComposerMenus: noop,
        updateComposer: noop,
        mutate: async (action, payload) => {
          calls.push({ action, payload });
          if (action === "removeQueued" && payload.messageId === "q-b" && failRemoveB) {
            throw new Error("取回 B 失败");
          }
          if (payload.messageId === "q-a") {
            return {
              ok: true, messageId: "q-a", queuedMessages: [msgB], queuedEdits: [],
              draft: { prompt: "第一条原文", skills: [], images: [imgA], files: [] },
            };
          }
          return {
            ok: true, messageId: "q-b", queuedMessages: [], queuedEdits: [],
            draft: { prompt: "第二条原文", skills: [], images: [], files: [] },
          };
        },
      },
      "core/pane-registry.js": createPaneRegistryMock({
        getMainConversationPane: () => ({ threadId: "t1", applyQueueSnapshot: noop, reloadQueue: asyncNoop }),
        getMainPaneAttachments: () => ({ isLoading: () => false }),
        getMainPaneComposer: () => ({ state: composerState }),
        readMainComposerState: () => composerState,
        getMainPaneRef: key => (key === "prompt" ? prompt : null),
        readMainSessionState: () => ({
          selectedId: "t1", creating: false, selectionVersion: 1, queueVersion: 1,
          thread: { id: "t1", backend: "codex", queuedMessages: [msgA, msgB], queuedEdits: [] },
        }),
      }),
      "features/conversation/receipt-context.js": {
        captureReceiptOwner: payload => ({ payload }),
        ...receiptActivity,
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/composer/draft-restore.js": {
        restoreDraft: tid => {
          const saved = stored.get(tid);
          prompt.value = saved?.text || "";
          currentAttachments = (saved?.attachments || []).map(a => ({ ...a }));
        },
      },
      "features/composer/file-mentions.js": { MAX_FILE_MENTIONS: 32, normalizeFileMentionEntry: v => v },
      "features/composer/input-content.js": {
        queuedMessageInputDraft: msg => ({ text: msg.text || "", skills: [], fileMentions: [], inlineQuotes: [], quotes: [] }),
      },
      "features/composer/drafts.js": {
        inputDraftEmpty: draft => !draft || (!String(draft.text || "").trim() && !(draft.skills?.length) && !(draft.fileMentions?.length) && !(draft.inlineQuotes?.length) && !(draft.attachments?.length) && !(draft.quotes?.length)),
        normalizeQueueInsertBeforeIds: v => (Array.isArray(v) ? v : []),
        persistQueuedEditDraft: noop,
        persistQueuedEdits: noop,
        recoveryGeneration: 1,
        snapshotDraft: () => ({
          text: prompt.value, skills: [], fileMentions: [], inlineQuotes: [],
          attachments: currentAttachments.map(a => ({ ...a })), quotes: [], goalMode: null, scheduledAtMs: null,
        }),
        storedDraft: tid => stored.get(tid) || { text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null },
        storeDraft: (tid, draft) => stored.set(tid, structuredClone(draft)),
      },
      "features/composer/prompt-optimization-state.js": {
        cancelPromptOptimizationForScope: noop,
        promptOptimizationScopeKey: () => "",
      },
      "features/composer/prompt-editor.js": {
        composerPrompt: () => "",
        focusPromptEditor: noop,
        resizeComposerInput: noop,
        resizeEditorInput: noop,
      },
      "features/conversation/pending-state.js": {
        pending: null,
        reportMutationError: error => notices.push({ text: error.message, error: true }),
        validQueuedImageSources: Array.isArray,
        validSkillSelection: Array.isArray,
      },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/quotes/model.js": { MAX_INLINE_QUOTES: 10, MAX_QUOTES: 5, normalizeInlineQuoteEntry: v => v },
      "features/queue/sent-display.js": { confirmedSendDisplayFor: () => false },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false,
        backendConnected: () => true,
        claudeThreadId: () => false,
        privateInputScope: s => s?.device?.id || "",
        threadReadOnly: () => false,
      },
      "features/session/instances.js": {
        activeInstanceId: () => "codex:local",
        conversationInstanceId: () => "codex:local",
        sessionInstanceEnabled: () => true,
      },
      "features/sidebar/deletion-state.js": deletionStateNoopMock,
    },
    async loader => {
      coreStateMod = await loader.importModule("core/state.js");
      coreStateMod.setConnected(true);
      coreStateMod.setBusy(false);
      coreStateMod.setStopping(false);
      coreStateMod.setSession({ device: { id: "dev-1" }, capabilities: { queuedWithdrawDraft: true } });

      const optionsStateMod = await loader.importModule("features/composer/options-state.js");
      optionsStateMod.setSelectedModel("gpt-orig");
      optionsStateMod.setSelectedEffort("high");

      const queueStateMod = await loader.importModule("features/queue/state.js");
      const queuedEditMod = await loader.importModule("features/queue/queued-edit.js");

      // 1) 取回 A：走 removeQueued(returnDraft: true)，与“原普通草稿”安全换行合并且保持 editingQueuedMessage 为 null
      assert.equal(await queuedEditMod.beginQueuedMessageEdit("t1", msgA), true);
      assert.equal(calls.at(-1).action, "removeQueued");
      assert.equal(calls.at(-1).payload.returnDraft, true);
      assert.equal(queueStateMod.editingQueuedMessage, null, "取回后不得进入受限 editingQueuedMessage 状态");
      assert.equal(prompt.value, "原普通草稿\n第一条原文");
      assert.equal(currentAttachments[0].name, "a.png");

      // 2) 取回 B 失败时原草稿保持完整不受影响
      failRemoveB = true;
      assert.equal(await queuedEditMod.beginQueuedMessageEdit("t1", msgB), false);
      assert.equal(prompt.value, "原普通草稿\n第一条原文");
      assert.equal(currentAttachments.length, 1);

      // 3) 再次取回 B 成功：继续合并到普通草稿，原模型与思考深度不受影响，Ctrl+Z 不再触发 cancelQueuedEdit
      failRemoveB = false;
      assert.equal(await queuedEditMod.beginQueuedMessageEdit("t1", msgB), true);
      assert.equal(prompt.value, "原普通草稿\n第一条原文\n第二条原文");
      assert.equal(await queuedEditMod.undoQueuedMessageEdit(), false, "普通草稿走标准编辑区撤销，不再回插队列");
      assert.equal(composerState.selectedModel, "gpt-orig");
      assert.equal(composerState.selectedEffort, "high");
    },
    { globals: { document: createMockDocument(), window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop } } }
  );
});


test("参考 Codex App：空输入按上键取回最后一条可编辑排队消息，跳过压缩项和已接收项，并校验 shell.js 快捷键接线", async () => {
  const began = [];
  const msgNormal1 = { id: "q-1", text: "第一条", clientUserMessageId: "c-1", createdAt: 100 };
  const msgNormal2 = { id: "q-2", text: "第二条", clientUserMessageId: "c-2", createdAt: 200 };
  const msgCompact = { id: "q-3", action: "compact", clientUserMessageId: "c-3", createdAt: 300 };
  const msgAccepted = { id: "q-4", text: "已发送", remoteDeliveryState: "accepted", clientUserMessageId: "c-4", createdAt: 400 };
  const draft = { text: "", skills: [], attachments: [], goalMode: null, scheduledAtMs: null };
  const prompt = { disabled: false, value: "", focus() {} };
  const mainState = {
    creating: false,
    selectedId: "t1",
    selectionVersion: 1,
    queueVersion: 1,
    thread: { id: "t1", backend: "codex", queuedMessages: [msgNormal1, msgNormal2, msgCompact, msgAccepted], capabilities: {} },
  };
  let coreStateMod = null;
  const composerState = { selectedModel: "gpt-orig", selectedEffort: "high" };
  const receiptActivity = createLinkedReceiptActivity(() => coreStateMod);

  await withHarnessMocks(
    {
      "attachments.js": { attachmentsFromQueuedMessage: async () => [] },
      "local-inputs.js": { isLocalInput: () => false },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { closePopup: noop },
      "core/actions.js": {
        closeComposerMenus: noop,
        updateComposer: noop,
        mutate: async (action, payload) => {
          began.push([payload.threadId, payload.messageId, action]);
          return { ok: true, messageId: payload.messageId, queuedMessages: [], queuedEdits: [], draft: { prompt: "第二条", skills: [], images: [], files: [] } };
        },
      },
      "core/pane-registry.js": {
        getConversationPanesForThread: () => [],
        getMainConversationPane: () => ({ threadId: "t1", applyQueueSnapshot: noop, reloadQueue: asyncNoop }),
        getMainPaneAttachments: () => ({ isLoading: () => false }),
        getMainPaneRef: key => (key === "prompt" ? prompt : null),
        readMainComposerState: () => ({}),
        readMainSessionState: () => mainState,
      },
      "features/conversation/receipt-context.js": {
        captureReceiptOwner: payload => ({ payload }),
        ...receiptActivity,
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/composer/draft-restore.js": { restoreDraft: noop },
      "features/composer/file-mentions.js": { MAX_FILE_MENTIONS: 32, normalizeFileMentionEntry: v => v },
      "features/composer/input-content.js": {
        queuedMessageInputDraft: msg => ({ text: msg.text || "", skills: [], fileMentions: [], inlineQuotes: [], quotes: [] }),
      },
      "features/composer/drafts.js": {
        inputDraftEmpty: d => !d || (!String(d.text || "").trim() && !(d.skills?.length) && !(d.attachments?.length) && !d.goalMode && !d.scheduledAtMs),
        normalizeQueueInsertBeforeIds: v => (Array.isArray(v) ? v : []),
        persistQueuedEditDraft: noop,
        persistQueuedEdits: noop,
        recoveryGeneration: 1,
        snapshotDraft: () => draft,
        storedDraft: () => ({ text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null }),
        storeDraft: noop,
      },
      "features/composer/options-state.js": { setSelectedEffort: noop, setSelectedModel: noop },
      "features/composer/prompt-optimization-state.js": { cancelPromptOptimizationForScope: noop, promptOptimizationScopeKey: () => "" },
      "features/composer/prompt-editor.js": { composerPrompt: () => "", focusPromptEditor: noop, resizeComposerInput: noop, resizeEditorInput: noop },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: noop, validQueuedImageSources: Array.isArray, validSkillSelection: Array.isArray },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/quotes/model.js": { MAX_INLINE_QUOTES: 10, MAX_QUOTES: 5, normalizeInlineQuoteEntry: v => v },
      "features/queue/sent-display.js": { confirmedSendDisplayFor: () => false },
      "features/session/capabilities.js": {
        backendConnected: () => true,
        privateInputScope: () => "dev-1",
        threadReadOnly: () => false,
      },
      "features/session/instances.js": {
        activeInstanceId: () => "codex:local",
        conversationInstanceId: () => "codex:local",
        sessionInstanceEnabled: () => true,
      },
      "features/sidebar/deletion-state.js": deletionStateNoopMock,
    },
    async loader => {
      coreStateMod = await loader.importModule("core/state.js");
      coreStateMod.setConnected(true);
      coreStateMod.setBusy(false);
      coreStateMod.setStopping(false);
      coreStateMod.setSession({ device: { id: "dev-1" }, capabilities: { queuedWithdrawDraft: true } });
      const queueStateMod = await loader.importModule("features/queue/state.js");
      const { maybeEditLastQueuedMessageFromKeydown } = await loader.importModule("features/queue/queued-edit.js");

      // 空输入跳过末尾的 accepted 与 compact，取回 q-2
      assert.equal(maybeEditLastQueuedMessageFromKeydown(), true);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(began, [["t1", "q-2", "removeQueued"]]);

      // 非空输入不触发
      draft.text = "已有内容";
      assert.equal(maybeEditLastQueuedMessageFromKeydown(), false);
      draft.text = "";

      // 已在编辑排队消息时不触发
      queueStateMod.setEditingQueuedMessage({ editId: "e-1", state: "editing" });
      assert.equal(maybeEditLastQueuedMessageFromKeydown(), false);
      queueStateMod.setEditingQueuedMessage(null);

      // Claude 无 remoteQueue 能力时不触发
      mainState.thread.backend = "claude";
      mainState.thread.capabilities = { remoteQueue: false };
      assert.equal(maybeEditLastQueuedMessageFromKeydown(), false);
    },
    { globals: { document: createMockDocument(), window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop } } }
  );

  // 真实校验 shell.js、composer-editor-bindings.js 与 prosemirror-prompt.js 的快捷键与空历史撤销接线
  {
    // (a) shell.js 须向 createSessionPanel 传入 mountComposer: createSessionComposer
    const sDoc = createMockDocument();
    const el = (t, c = "", tx = "") => createFakeElement(t, c, tx, sDoc);
    const btn = (tx, lb, cb, c = "") => createFakeButton(tx, lb, cb, c, sDoc);
    const fakeCreateSessionComposer = function fakeCreateSessionComposer() {};
    let capturedPanelOpts = null;
    const domBySel = new Map();
    const getSel = sel => {
      if (!domBySel.has(sel)) { const d = el("div"); d.id = sel.replace(/^#/, ""); domBySel.set(sel, d); }
      return domBySel.get(sel);
    };
    const noopProxy = () => new Proxy({}, { get: () => noop });
    await withHarnessMocks(
      {
        "attachments.js": { ...(await import("../../assets/harness/attachments.js")), openVideoPreview: noop },
        "background-tasks.js": { ...(await import("../../assets/harness/background-tasks.js")), watchTaskList: () => ({ value: () => ({ supported: true, items: [], reason: "" }), dispose: noop, observe: noop }) },
        "channels.js": channelsMock,
        "platform.js": platformMock,
        "session-menu.js": { mountSessionMenu: () => noopProxy() },
        "ui/clipboard.js": { ...(await import("../../assets/harness/ui/clipboard.js")), copyText: async () => true },
        "ui/dialog.js": { ...(await import("../../assets/harness/ui/dialog.js")), confirmAction: async () => true },
        "ui/dom.js": { $: sel => getSel(sel), element: el, button: btn },
        "ui/input.js": { ...(await import("../../assets/harness/ui/input.js")), applySearchInput: () => ({ sync: noop, dispose: noop }) },
        "ui/motion.js": { ...(await import("../../assets/harness/ui/motion.js")), canAnimateMotion: () => false, waitForMotionEnd: () => null },
        "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
        "ui/popup.js": popupNoopMock,
        "ui/select.js": { ...(await import("../../assets/harness/ui/select.js")), setSelectOptions: noop },
        "features/api.js": { operationErrorState: () => "failed", receiptResultState: () => "completed", promoteReadPriority: noop, readTurnIndex: async () => ({}), readTurnsAround: async () => ({}), hydrateToolOutput: async () => ({}), api: async () => ({ ok: true }) },
        "features/main-navigation.js": { mainNavigationItems: [], disposeMainNavigation: noop, mountMainNavigation: noop, isElvesClient: () => true, showConversationPage: () => true },
        "features/composer/session-composer.js": { createSessionComposer: fakeCreateSessionComposer },
        "features/conversation/conversation-pane.js": {
          createSessionPanel: opts => {
            capturedPanelOpts = opts;
            return new Proxy({ id: "main", mode: "main", state: { turns: new Map(), selectedId: null, creating: false }, widthAnchor: { preserve: fn => fn?.(), invalidate: noop, dispose: noop }, refs: new Proxy({}, { get: () => el("div") }), elements: { messages: getSel("#messages") } }, { get: (t, p) => (p in t ? t[p] : noop) });
          },
        },
        "features/conversation/history.js": { createMainSessionPanelCallbacks: () => ({}), loadHistory: asyncNoop, mergeHistoryTurn: () => null, reloadThread: asyncNoop, historyPlaceholder: () => null, scheduleHistoryLoad: noop },
        "features/session/lazy-session-tools.js": { mountLazySessionTools: () => noopProxy() },
        "features/session/lifecycle.js": { disconnect: noop, refreshConnectionFromIndicator: noop },
        "features/session/login.js": { showLogin: noop },
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(n => [n, asyncNoop])));
        const stateMod = await loader.importModule("core/state.js");
        stateMod.setSession({ transport: "desktop", readOnly: false, device: { id: "d1", createdAtMs: 1 }, capabilities: {} });
        stateMod.setConnected(true);
        const shellMod = await loader.importModule("features/shell.js");
        shellMod.shell();
        assert.equal(capturedPanelOpts?.mountComposer, fakeCreateSessionComposer, "shell.js 须向主面板接入 mountComposer: createSessionComposer");
      },
      {
        globals: {
          document: sDoc,
          window: { innerWidth: 1200, innerHeight: 800, addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true, matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), getComputedStyle: () => ({ getPropertyValue: () => "" }) },
          CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
          matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
          getComputedStyle: () => ({ getPropertyValue: () => "" }),
          requestAnimationFrame: cb => { cb(); return 1; }, cancelAnimationFrame: noop,
          location: new URL("http://127.0.0.1:45222/"), history: { state: null, pushState: noop, replaceState: noop },
          ResizeObserver: class { observe() {} disconnect() {} }, MutationObserver: class { observe() {} disconnect() {} },
          localStorage: { getItem: () => null, setItem: noop, removeItem: noop }, sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
        },
      }
    );

    // (b) composer-editor-bindings.js: onUndoAtEmptyHistory 受 capabilities.queuedEdit 门控并调用 undoQueuedMessageEdit(pane)；ArrowUp 调用 maybeEditLastQueuedMessageFromKeydown(pane)
    const bDoc = createMockDocument();
    const bEl = (t, c = "", tx = "") => createFakeElement(t, c, tx, bDoc);
    const undoCalls = [], arrowUpCalls = [];
    let capturedPmHooks = null;
    await withHarnessMocks(
      {
        "attachments.js": { ...(await import("../../assets/harness/attachments.js")) },
        "platform.js": platformMock,
        "ui/clipboard.js": { ...(await import("../../assets/harness/ui/clipboard.js")), copyRichContent: async () => true, copyText: async () => true },
        "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
        "ui/popup.js": popupNoopMock,
        "features/approval-deck.js": { expandComposerForApprovalEditing: noop },
        "features/messages/message-edit.js": { editingMessage: null },
        "features/queue/queued-edit.js": {
          maybeEditLastQueuedMessageFromKeydown: p => { arrowUpCalls.push(p); return true; },
          undoQueuedMessageEdit: async p => { undoCalls.push(p); return true; },
        },
        "features/shell-state.js": { ...(await import("../../assets/harness/features/shell-state.js")), sessionTools: null },
        "features/composer/prompt-edit-history.js": {
          configurePromptEditor: (_prompt, hooks) => { capturedPmHooks = hooks?.pmHooks || hooks; return noop; },
        },
        "features/composer/prompt-editor.js": {
          composerPrompt: () => "", focusPromptEditor: noop, pastePmCodexSkills: noop, pastePmInlineMentions: noop,
          promptPlainText: () => "", promptSelection: () => ({ start: 0, end: 0 }), removePmInlineQuoteById: noop,
          resolvePromptSelectionRange: () => null, serializePromptSelectionForClipboard: () => null,
          skillIdentity: s => s?.name || "", syncSelectedSkillsFromPrompt: noop,
        },
        "features/composer/new-chat.js": { changeCreationBackend: noop, changeCreationProject: noop },
        "features/composer/permissions.js": { changeComposerPermissions: noop, loadInstancePermissionCatalog: asyncNoop },
        "features/composer/skill-catalog.js": { globalSkillChoices: [], skillCatalogs: new Map(), skillChoices: [] },
        "features/composer/warm.js": { warmSessionOnInput: noop },
        "features/quotes/render.js": { openQuotePreviewPopover: noop },
        "features/quotes/toolbar.js": { syncMobileQuoteDock: noop },
        "features/composer/composer-view-model.js": { SILENT_KEY_BLOCKED_STATES: new Set() },
      },
      async loader => {
        const { bindComposerEditor } = await loader.importModule("features/composer/composer-editor-bindings.js");
        const fakePane = { id: "main-pane", mode: "main", primaryMain: true, visible: true, state: { thread: { id: "t1" } } };
        const runBind = queuedEdit => {
          capturedPmHooks = null;
          const ac = new AbortController();
          bindComposerEditor({
            pane: fakePane,
            capabilities: { queuedEdit, writable: true },
            options: {},
            refs: {
              form: bEl("form"), prompt: bEl("div"), permissionsBtn: null, backendSelect: null, projectSelect: null,
              sendBtn: bEl("button"), skillMenu: Object.assign(bEl("div"), { hidden: true }),
              fileMentionMenu: Object.assign(bEl("div"), { hidden: true }),
              modelMenu: Object.assign(bEl("div"), { hidden: true }),
            },
            state: { selectedSkills: [], selectedFileMentions: [], selectedInlineQuotes: [], quotedReferences: [] },
            attachments: { addFiles: asyncNoop, addImages: asyncNoop, handleLocalPasteShortcut: () => false },
            menuController: {
              handleKeydown: () => false, handleSlashKeydown: () => false, handleFileMentionKeydown: () => false,
              updateSkillMenu: noop, updateFileMentionMenu: noop,
              cancelComposedSlashSelection: noop, cancelComposedAtSelection: noop,
              finishComposedSlashSelection: () => false, finishComposedAtSelection: () => false,
            },
            sendController: {
              rememberDraft: noop, sendMessage: asyncNoop, activeQuoteConflict: () => "",
              resolveSubmitBlockState: () => ({ blockedBy: "ready" }),
            },
            lifecycleAbort: ac,
            isDisposed: () => false, isReadOnly: () => false, isPromptReadOnly: () => false,
            isCreating: () => false, getThreadId: () => "t1", activeThread: () => ({ id: "t1" }),
            activePaneBackend: () => "codex", activePaneInstanceId: () => "codex:local",
            getOwnerScope: () => "d1", getDraftKey: () => "t1",
            currentSendShortcutMode: () => "enter", updateSessionComposer: noop, syncQuotesBar: noop,
          });
          return ac;
        };

        const ac1 = runBind(true);
        capturedPmHooks.onUndoAtEmptyHistory();
        assert.deepEqual(undoCalls, [fakePane], "queuedEdit=true 时空历史撤销必须调用 undoQueuedMessageEdit(pane)");
        const upEvent = { key: "ArrowUp", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, preventDefault: noop };
        capturedPmHooks.onKeydown({}, upEvent);
        assert.deepEqual(arrowUpCalls, [fakePane], "ArrowUp 必须调用 maybeEditLastQueuedMessageFromKeydown(pane)");
        ac1.abort();

        undoCalls.length = 0;
        const ac2 = runBind(false);
        capturedPmHooks.onUndoAtEmptyHistory();
        assert.equal(undoCalls.length, 0, "queuedEdit=false 时不得触发 undoQueuedMessageEdit");
        ac2.abort();
      },
      { globals: { document: bDoc, window: { addEventListener: noop, removeEventListener: noop } } }
    );

    // (c) prosemirror-prompt.js: keydown Ctrl+Z 与 beforeinput historyUndo 空历史触发 onUndoAtEmptyHistory，且 repeat 不触发
    const pmDoc = createMockDocument();
    const pmPromptEl = createFakeElement("div", "prompt-editor", "", pmDoc);
    pmDoc.body.append(pmPromptEl);
    let capturedViewProps = null;
    let emptyUndoHits = 0;
    const realPm = await import("../../assets/harness/vendor/prosemirror.esm.js");
    await withHarnessMocks(
      {
        "vendor/prosemirror.esm.js": {
          ...realPm,
          undo: () => false,
          redo: () => false,
          EditorView: class FakeEditorView {
            constructor(_mount, props) {
              capturedViewProps = props;
              this.state = props.state;
              this.dom = createFakeElement("div", "ProseMirror", "", pmDoc);
              this.composing = false;
              this.hasFocus = () => true;
            }
            dispatch(tr) { this.state = this.state.apply(tr); }
            updateState(next) { this.state = next; }
            setProps() {}
            focus() {}
            destroy() {}
          },
        },
        "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      },
      async loader => {
        const pmMod = await loader.importModule("features/composer/prosemirror-prompt.js");
        const realDateNow = Date.now;
        let fakeNow = 10_000;
        Date.now = () => fakeNow;
        try {
          pmMod.mountProseMirrorPrompt(pmPromptEl, { onUndoAtEmptyHistory: () => { emptyUndoHits += 1; } });
          const fakeView = { state: capturedViewProps.state, dispatch: noop, composing: false };
          const kdHandled = capturedViewProps.handleDOMEvents.keydown(fakeView, {
            key: "z", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, preventDefault: noop,
          });
          assert.equal(kdHandled, true);
          assert.equal(emptyUndoHits, 1, "空历史 Ctrl+Z 非长按须触发 onUndoAtEmptyHistory");
          // 长按 repeat=true 不得再次触发
          capturedViewProps.handleDOMEvents.keydown(fakeView, {
            key: "z", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: true, isComposing: false, preventDefault: noop,
          });
          assert.equal(emptyUndoHits, 1, "长按 Ctrl+Z repeat=true 不得触发 onUndoAtEmptyHistory");
          // 超过 80ms 防双触发窗后 beforeinput(historyUndo) 应正常触发
          fakeNow += 120;
          const biHandled = capturedViewProps.handleDOMEvents.beforeinput(fakeView, {
            inputType: "historyUndo", isComposing: false, preventDefault: noop,
          });
          assert.equal(biHandled, true);
          assert.equal(emptyUndoHits, 2, "beforeinput(historyUndo) 空历史须触发 onUndoAtEmptyHistory");
          pmMod.destroyProseMirrorPrompt(pmPromptEl);
        } finally {
          Date.now = realDateNow;
        }
      },
      { globals: { document: pmDoc, window: { addEventListener: noop, removeEventListener: noop } } }
    );
  }
});


test("参考 Codex App：跨窗口结束底层排队编辑时直接剥离不打断栈顶，持久恢复优先选栈顶", async () => {
  const editA = {
    threadId: "t1", editId: "edit-a", deviceId: "dev", state: "editing", recoveryScope: "scope-1",
    message: { id: "q-a" }, originalText: "A 原文", text: "A 冲突稿", skills: [], attachments: [],
    backup: { text: "", skills: [], attachments: [], goalMode: null }, previousEdit: null,
  };
  const editB = {
    threadId: "t1", editId: "edit-b", deviceId: "dev", state: "editing", recoveryScope: "scope-1",
    message: { id: "q-b" }, originalText: "B 原文", text: "B 正在写", skills: [], attachments: [],
    backup: { text: "A 冲突稿", skills: [], attachments: [], goalMode: null }, previousEdit: editA,
  };

  // 1) reconcileQueuedEditRecovery：服务端仅剩 edit-b，底层 edit-a 已被另一端结束 -> 直接剥离 edit-a 且不生成冲突恢复，edit-b 不受影响
  const removed = [];
  const mainState = {
    selectedId: "t1",
    creating: false,
    thread: { id: "t1", queuedEdits: [{ editId: "edit-b", state: "editing" }] },
  };
  await withHarnessMocks(
    {
      "attachments.js": { attachmentsFromQueuedMessage: async () => [], renderQueuedMessageAttachments: () => null },
      "diagnostics.js": {
        diagnosticLocation: () => "",
        recordDiagnostic: noop,
        setDiagnosticSink: noop,
        newDiagnosticRequestId: () => "diag-1",
        traceDiagnosticRequest: asyncNoop,
        exportAndroidDiagnostics: asyncNoop,
        sendAndroidDiagnostics: asyncNoop,
        receiveDiagnosticRequest: noop,
        configureAndroidDiagnostics: noop,
      },
      "local-inputs.js": { isLocalInput: () => false },
      "platform.js": platformMock,
      "ui/dom.js": { $: () => ({ value: "B 正在写" }), button: createFakeButton, element: createFakeElement },
      "ui/icons.js": createIconsMock(name => createFakeElement("span", "ui-icon", name)),
      "ui/notice.js": { notice: msg => assert.fail(msg) },
      "ui/popup.js": popupNoopMock,
      "core/pane-registry.js": createPaneRegistryMock({
        getMainPaneRef: () => ({ value: "B 正在写" }),
        readMainSessionState: () => mainState,
      }),
      "features/composer/draft-restore.js": { restoreDraft: noop },
      "features/composer/drafts.js": {
        inputDraftEmpty: () => false,
        normalizeQueueInsertBeforeIds: v => (Array.isArray(v) ? v : []),
        persistQueuedEditDraft: async (e, rm) => { if (rm) removed.push(e.editId); },
        persistQueuedEdits: noop,
        recoveryGeneration: 1,
        snapshotDraft: () => ({ text: "B 正在写" }),
        storeDraft: noop,
        storedDraft: () => null,
      },
      "features/composer/file-mentions.js": { MAX_FILE_MENTIONS: 32, normalizeFileMentionEntry: v => v },
      "features/composer/input-content.js": { queuedMessageInputDraft: () => ({}) },
      "features/composer/options-state.js": { setSelectedEffort: noop, setSelectedModel: noop },
      "features/composer/prompt-editor.js": { composerPrompt: () => "", focusPromptEditor: noop, resizeComposerInput: noop, resizeEditorInput: noop },
      "features/composer/prompt-optimization-state.js": { cancelPromptOptimizationForScope: noop, promptOptimizationScopeKey: () => "" },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: noop, validQueuedImageSources: Array.isArray, validSkillSelection: Array.isArray },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => noop,
        captureReceiptOwner: payload => ({ payload }),
        receiptActivityForThread: () => null,
        receiptNotice: noop,
        receiptBelongsHere: () => true,
        receiptOwnerKey: () => "",
        receiptInView: () => true,
        receiptActivityForPayload: () => null,
        syncReceiptActivity: noop,
        syncReceiptNotices: noop,
        clearReceiptActivity: noop,
        clearStoredReceipts: noop,
        receiptSurface: "desktop",
        receiptStorageKey: "elves-pending",
        goalReceiptStorageKey: "elves-goal-composer-recoveries",
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/quotes/model.js": { MAX_INLINE_QUOTES: 10, MAX_QUOTES: 5, normalizeInlineQuoteEntry: v => v },
      "features/queue/sent-display.js": sentDisplayNoopMock,
      "features/session/capabilities.js": createCapabilitiesMock({ privateInputScope: () => "scope-1" }),
      "features/session/instances.js": {
        activeInstanceId: () => "codex:local",
        conversationInstanceId: () => "codex:local",
        sessionInstanceEnabled: () => true,
      },
      "features/session/thread-cache.js": { currentThreadDisplay: () => mainState.thread },
      "features/sidebar/deletion-state.js": deletionStateNoopMock,
    },
    async loader => {
      const coreStateMod = await loader.importModule("core/state.js");
      coreStateMod.setConnected(true);
      coreStateMod.setSession({ device: { id: "dev" } });
      const queueStateMod = await loader.importModule("features/queue/state.js");
      queueStateMod.queuedEdits.set("t1", editB);
      queueStateMod.setEditingQueuedMessage(editB);
      const { reconcileQueuedEditRecovery } = await loader.importModule("features/queue/queue.js");

      reconcileQueuedEditRecovery("t1", [{ editId: "edit-b", state: "editing" }]);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(queueStateMod.editingQueuedMessage, editB, "剥离底层已结束编辑不得打断当前正在编辑的栈顶 B");
      assert.equal(editB.previousEdit, null, "已结束的底层 A 应从 B.previousEdit 链中移除");
      assert.deepEqual(removed, ["edit-a"]);
    },
    { globals: { document: createMockDocument(), window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop } } }
  );

  // 2) IndexedDB 持久化恢复：升级后自动清理旧版残留 queue-edit，不再恢复受限排队编辑态
  const persistedA = { ...editA, previousEdit: null };
  const persistedB = { ...editB, previousEdit: persistedA };
  const removedIdbKeys = [];
  const recoveryStoreMock = {
    activate: asyncNoop,
    list: async (_scope, kind) => (kind === "queue-edit"
      ? [{ id: "edit-a", value: structuredClone(persistedA) }, { id: "edit-b", value: structuredClone(persistedB) }]
      : []),
    remove: async (_scope, kind, id) => { if (kind === "queue-edit") removedIdbKeys.push(id); },
  };
  const restoreDoc = createMockDocument();
  await withHarnessMocks(
    {
      "core/pane-registry.js": createPaneRegistryMock({
        readMainSessionState: () => ({ selectedId: null, creating: false, thread: null }),
      }),
      "core/stores.js": { readCache: null, recoveryStore: recoveryStoreMock, transcriptCache: null },
      "features/session/capabilities.js": createCapabilitiesMock({
        isAntigravity: () => false,
        isClaude: () => false,
        privateInputScope: () => "scope-1",
      }),
    },
    async loader => {
      const coreStateMod = await loader.importModule("core/state.js");
      const sessionObj = { device: { id: "dev", createdAtMs: 1 } };
      coreStateMod.setSession(sessionObj);
      const queueStateMod = await loader.importModule("features/queue/state.js");
      const { restorePrivateInputs } = await loader.importModule("features/composer/draft-restore.js");

      await restorePrivateInputs(sessionObj);
      assert.equal(queueStateMod.queuedEdits.size, 0, "升级后不再恢复旧版受限排队编辑态");
      assert.deepEqual(removedIdbKeys.sort(), ["edit-a", "edit-b"], "应自动清理旧版 IndexedDB queue-edit 残留");
    },
    {
      globals: {
        document: restoreDoc,
        window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop, matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }) },
        matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
        location: new URL("https://remote.test/"),
        localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
        sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
      },
    }
  );
});


test("审查回归（运行时）：ui/button 静态图文防丢字、权限 aria-label、指令早退清 reading 与提示词优化弹窗完整生命周期", async () => {
  // 1) ui/button.js：静态图文混排按钮进出 Loading 保留纯文本且不丢图标；setButtonLabel 保留 spinnerNode；常规同步不覆写 aria-label
  {
    const btnDoc = createMockDocument();
    const el = (tag, className = "", text = "") => createFakeElement(tag, className, text, btnDoc);
    const btn = (text, label, action, className = "") => createFakeButton(text, label, action, className, btnDoc);
    await withHarnessMocks(
      {
        "ui/dom.js": { element: el, button: btn },
        "ui/icons.js": createIconsMock(n => el("span", "ui-icon", n)),
      },
      async loader => {
        const buttonMod = await loader.importModule("ui/button.js");
        const mixedBtn = el("button", "");
        mixedBtn.append(el("svg", "ui-icon"), { nodeType: 3, textContent: "刷新列表" });
        buttonMod.applyButton(mixedBtn, { variant: "secondary", createElement: el });
        mixedBtn.setAttribute("aria-label", "刷新任务列表");
        buttonMod.setButtonLoading(mixedBtn, false, { disabled: false });
        assert.equal(mixedBtn.getAttribute("aria-label"), "刷新任务列表", "非 Loading 常规同步不得覆写后续设置的 aria-label");
        buttonMod.setButtonLoading(mixedBtn, true, { busyLabel: "正在刷新" });
        assert.equal(mixedBtn.getAttribute("aria-label"), "正在刷新");
        assert.ok(mixedBtn.querySelector(".ui-button-content")?.querySelector("svg"), "包装后应保留原图标");
        assert.equal(mixedBtn.querySelector(".ui-button-label")?.textContent, "刷新列表", "包装后应保留静态按钮纯文本不丢字");
        assert.ok(mixedBtn.querySelector(".ui-button-spinner"));
        buttonMod.setButtonLabel(mixedBtn, "重新刷新");
        assert.ok(mixedBtn.querySelector(".ui-button-spinner"), "setButtonLabel 不得破坏已挂载的 spinnerNode");
        assert.equal(mixedBtn.querySelector(".ui-button-label")?.textContent, "重新刷新");
        buttonMod.setButtonLoading(mixedBtn, false);
        assert.equal(mixedBtn.getAttribute("aria-label"), "刷新任务列表", "退出 Loading 后应恢复进入前快照的 aria-label");
      },
      { globals: { document: btnDoc } }
    );
  }

  // 2) permissions.js：aria-label="保存权限" 保持完整，无可用实例时禁用「重新读取」
  {
    const permH = await createPermissionSettingsHarness(() => new Promise(() => {}));
    assert.equal(permH.save().getAttribute("aria-label"), "保存权限", "权限页保存按钮挂载后必须保留 aria-label=保存权限");
    permH.instances.length = 0;
    await permH.settings.show();
    const findInPerm = pred => {
      const visit = n => (pred(n) ? n : n.children?.map(visit).find(Boolean));
      return visit(permH.page);
    };
    const permReload = findInPerm(n => n.textContent === "重新读取");
    assert.equal(permReload.disabled, true, "无可用实例时权限页「重新读取」必须禁用");
  }

  // 3) remote-settings.js：读取冷实例 B 中途切回新鲜缓存实例 A 清空 reading 不死转圈；切至不可用实例 C 隐藏骨架
  {
    const pendingInstB = deferred();
    const instCacheMap = new Map([
      ["codex:local", { value: { content: "A指令\n", revision: "ra", exists: true, path: "/a/AGENTS.md" }, fresh: true, blocked: false }],
    ]);
    const instH = await createInstructionSettingsHarness((path, body) => {
      if (path.endsWith("environments")) {
        return Promise.resolve({
          environments: [
            { id: "local", label: "本机" },
            { id: "wsl:b", label: "WSL B", executables: { claude: "/bin/claude" } },
            { id: "wsl:bad", label: "异常环境", error: "不可用" },
          ],
          instances: [
            { id: "codex:local", backend: "codex", label: "Codex", environmentId: "local" },
            { id: "claude:wsl:b", backend: "claude", label: "Claude B", environmentId: "wsl:b" },
            { id: "claude:wsl:bad", backend: "claude", label: "Claude Bad", environmentId: "wsl:bad" },
          ],
        });
      }
      if (body?.instanceId === "claude:wsl:b") return pendingInstB.promise;
      return Promise.resolve({ content: "A指令\n", revision: "ra", exists: true, path: "/a/AGENTS.md" });
    });
    const instNodes = new Map();
    for (const name of ["content", "status", "save", "reload", "path", "skeleton"]) {
      instNodes.set("#instruction-" + name, instH.element(name === "skeleton" ? "div" : "input"));
    }
    instNodes.get("#instruction-status").textContent = "默认说明";
    instNodes.set("#instruction-instance", instH.selectMod.selectControl("instruction-instance", "会话实例", [], ""));
    const instDialog = { isConnected: true, nodes: instNodes };
    const instMounted = instH.mountRemoteSettings(instDialog, {
      cache: {
        identity: id => `id:${id}`,
        draftIdentity: id => `draft:${id}`,
        peek: id => instCacheMap.get(id) || null,
        invalidate: noop,
        store: noop,
        read: id => (id === "claude:wsl:b" ? pendingInstB.promise : Promise.resolve({ content: "A指令\n", revision: "ra", exists: true, path: "/a/AGENTS.md" })),
      },
    });
    await instMounted.show("instructions");
    assert.equal(instNodes.get("#instruction-skeleton").hidden, true, "命中新鲜缓存进入指令页后骨架应隐藏");
    instH.selectMod.commitSelectValue(instNodes.get("#instruction-instance"), "claude:wsl:b");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(instNodes.get("#instruction-skeleton").hidden, false, "切至冷实例 B 读取中应展示代码骨架");
    // 读取 B 途中切回新鲜缓存实例 A：reading 必须被清空，重读按钮不得卡死 Loading
    instH.selectMod.commitSelectValue(instNodes.get("#instruction-instance"), "codex:local");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(instNodes.get("#instruction-reload").getAttribute("aria-busy"), "false", "切回新鲜缓存实例 A 时重读按钮不得卡死转圈");
    assert.equal(instNodes.get("#instruction-reload").disabled, false);
    assert.equal(instNodes.get("#instruction-skeleton").hidden, true);
    // 再次进入 B 读取，中途切至不可用实例 C（模拟直接选中或环境失效后触发 onchange）：骨架必须立即隐藏而非永久遮挡
    instH.selectMod.commitSelectValue(instNodes.get("#instruction-instance"), "claude:wsl:b");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(instNodes.get("#instruction-skeleton").hidden, false);
    instNodes.get("#instruction-instance").value = "claude:wsl:bad";
    instNodes.get("#instruction-instance").onchange();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(instNodes.get("#instruction-skeleton").hidden, true, "切至不可用实例 C 时代码骨架覆层必须隐藏");
    pendingInstB.resolve({ content: "B指令\n", revision: "rb", exists: true, path: "/b/CLAUDE.md" });
    await new Promise(resolve => setImmediate(resolve));
    instMounted.dispose();
  }

  // 4) prompt-optimization.js + ui/dialog.js 真实运行时：仅开放 Codex/Claude 实例、4 个 240px Select 骨架、实例联动模型、经 shared_settings 保存与未选模型自动弹窗
  {
    let optSettingsCall = 0;
    let resolveOpt1, rejectOpt2;
    const optModelCalls = [];
    const optSharedSaves = [];
    const optSharedListeners = new Set();
    const optDefaultPrompts = { concise: "简洁模板", structured: "结构化模板", coding: "编程模板" };
    const optSharedState = {
      ready: true,
      revision: 3,
      epoch: "ep-opt-1",
      error: "",
      settings: {
        promptOptimization: {
          instanceId: "codex:local",
          model: "",
          reasoningEffort: "medium",
          style: "concise",
          includeRecentContext: false,
          prompts: { ...optDefaultPrompts },
        },
      },
    };
    const optDoc = createMockDocument();
    const el = (tag, className = "", text = "") => createFakeElement(tag, className, text, optDoc);
    const btn = (text, label, action, className = "") => createFakeButton(text, label, action, className, optDoc);
    const optPromptNode = el("textarea");
    optPromptNode.value = "帮我优化一下草稿";
    optPromptNode.disabled = false;
    optPromptNode.setSelectionRange = noop;
    const optBtnNode = el("button", "prompt-optimize-button");
    const optSession = {
      scope: "local",
      readOnly: false,
      device: { id: "dev-opt-1" },
      capabilities: { promptOptimization: true, promptOptimizationSettings: true },
    };
    let promptOptMod = null;

    await withHarnessMocks(
      {
        "channels.js": { validateRemoteReceipt: v => v },
        "diagnostics.js": {
        diagnosticLocation: () => "",
        recordDiagnostic: noop,
        setDiagnosticSink: noop,
        newDiagnosticRequestId: () => "diag-1",
        traceDiagnosticRequest: asyncNoop,
        exportAndroidDiagnostics: asyncNoop,
        sendAndroidDiagnostics: asyncNoop,
        receiveDiagnosticRequest: noop,
        configureAndroidDiagnostics: noop,
      },
        "permissions.js": { permissionModeKnown: () => false },
        "platform.js": platformMock,
        "ui/dom.js": {
          element: el,
          button: btn,
          $: (selector, root = optDoc.body) => (selector === "#prompt" ? optPromptNode : selector === "#prompt-optimize" ? optBtnNode : root?.querySelector?.(selector) ?? null),
        },
        "ui/icons.js": createIconsMock(n => el("span", "ui-icon", n)),
        "ui/notice.js": { notice: noop },
        "ui/tooltip.js": { composerTooltips: { hide: noop, set: noop, remove: noop } },
        "core/lazy-page.js": {
          loadDeferredModule: async () => promptOptMod,
        },
        "core/pane-registry.js": createPaneRegistryMock({
          readMainSessionState: () => ({ selectedId: null, creating: false, selectionVersion: 1, thread: null, turns: new Map() }),
        }),
        "core/stores.js": { recoveryStore: null },
        "core/util.js": { randomId: () => "id-1" },
        "features/api.js": {
          api: (path, body) => {
            if (path === "/api/settings/prompt-optimization") {
              assert.equal(body, undefined, "提示词优化默认模板端点必须走 GET 只读请求");
              optSettingsCall += 1;
              if (optSettingsCall === 1) return new Promise(resolve => { resolveOpt1 = resolve; });
              if (optSettingsCall === 2) return new Promise((_res, reject) => { rejectOpt2 = reject; });
              return Promise.resolve({
                ok: true,
                defaults: { instanceId: "codex:local", model: "", reasoningEffort: "medium", style: "concise", includeRecentContext: false, prompts: { concise: "c", structured: "s", coding: "k" } },
              });
            }
            if (path === "/api/settings/environments") {
              return Promise.resolve({
                instances: [
                  { id: "codex:local", backend: "codex", label: "Codex", ready: true },
                  { id: "claude:wsl:test", backend: "claude", label: "Claude · test", ready: true },
                  { id: "antigravity:local", backend: "antigravity", label: "Antigravity", ready: true },
                ],
              });
            }
            if (path === "/api/read/models") {
              optModelCalls.push(body);
              if (body?.instanceId === "claude:wsl:test") {
                return Promise.resolve({
                  defaultModel: "claude-sonnet-4-6",
                  data: [{ model: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "max" }] }],
                });
              }
              return Promise.resolve({
                defaultModel: "gpt-6-luna",
                data: [{ model: "gpt-6-luna", displayName: "GPT-6 Luna", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }] }],
              });
            }
            if (path === "/api/action/optimizePrompt") {
              return Promise.resolve({
                state: "failed",
                result: { ok: false, code: 400, errorCode: "model_required", message: "请先在提示词优化设置中选择会话实例和模型" },
              });
            }
            throw new Error(`unexpected api path: ${path}`);
          },
        },
        "features/settings/shared-state.js": {
          sharedSettingsState: optSharedState,
          subscribeSharedSettings: fn => { optSharedListeners.add(fn); return () => optSharedListeners.delete(fn); },
        },
        "features/session/capabilities.js": {
          antigravityThreadId: () => false,
          backendCapability: () => true,
          backendConnected: () => true,
          claudeNativeQueue: () => false,
          claudeThreadId: () => false,
          privateInputScope: s => s?.scope || "",
          threadReadOnly: () => false,
        },
        "features/session/instances.js": {
          availableSessionInstances: () => [],
          conversationInstanceId: () => "codex:local",
          installedSessionInstances: list => (Array.isArray(list) ? list : []).filter(item => item && typeof item.id === "string" && item.installed !== false),
          sessionInstanceEnabled: () => true,
        },
        "features/session/thread-cache.js": {
          currentThreadDisplay: () => null,
          readCachedInstanceModels: () => null,
        },
        "features/session/thread-display.js": { rememberThreadDisplay: noop },
        "features/session/action-capabilities.js": {
          antigravityCommandSupported: () => false,
          claudeCommandSupported: () => false,
        },
        "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
        "features/conversation/compaction.js": {
          compactContextForThread: asyncNoop,
          compactionInProgress: () => false,
          compactionLocked: () => false,
          compactionModelChoice: () => null,
          compactionQueueSendReason: () => "",
          currentCompaction: () => ({ state: "idle" }),
        },
        "features/conversation/history-state.js": { clearThreadInlineError: noop, setThreadInlineError: noop },
        "features/conversation/pending-state.js": { pending: null },
        "features/conversation/receipt-context.js": {
          beginReceiptActivity: () => noop,
          captureReceiptOwner: () => ({}),
          receiptActivityForPayload: () => null,
          receiptActivityForThread: () => null,
          receiptInView: () => true,
          receiptNotice: noop,
          receiptOwnerKey: () => "",
        },
        "features/conversation/receipt-registry.js": { receiptById: () => null, receiptForPayload: () => null, retryReceipt: noop },
        "features/conversation/session-model.js": { isVersionedQueueSnapshot: () => false },
        "features/conversation/stream-pacer.js": { flushStreamPacer: noop },
        "features/conversation/turn-error.js": { isRetryableTurnError: () => false },
        "features/goal/composer.js": { antigravityUnsupportedGoalControl: () => false, goalComposerReason: () => "" },
        "features/goal/composer-submission.js": { applyGoalComposerReceipt: noop },
        "features/goal/state.js": { goalComposerRecoveries: new Map() },
        "features/messages/message-edit.js": { editingMessage: null },
        "features/messages/user-content.js": { messageCopyText: () => "" },
        "features/queue/queue.js": { isQueuedSendResult: () => false },
        "features/queue/queued-edit.js": { submitQueuedMessageEdit: asyncNoop },
        "features/queue/sent-display.js": { confirmSendDisplay: noop, finishSendDisplay: noop, rememberSendDisplay: noop },
        "features/queue/state.js": { editingQueuedMessage: null, getPaneEditingQueuedMessage: () => null, queuedEdits: new Map() },
        "features/composer/drafts.js": {
          deleteDraft: noop,
          draftKey: () => "d-1",
          failedInputRecoveries: new Map(),
          inputDraftEmpty: () => false,
          isNewDraftKey: key => String(key || "").startsWith("$new"),
          matchingDraft: () => false,
          newDraftKey: () => "$new",
          persistQueuedEditDraft: noop,
          persistQueuedEdits: noop,
          persistSmallInputRecoveries: noop,
          queueAnchorDrafts: new Map(),
          recoveryGeneration: 1,
          rememberDraft: noop,
          rememberQueuedMessageEdit: noop,
          sameQueueInsertBeforeIds: () => true,
          scheduledMessageDrafts: new Map(),
          storeDraft: noop,
          storedDraft: () => null,
          submittedDrafts: new WeakMap(),
        },
        "features/composer/input-content.js": { composerInputContent: () => ({ text: optPromptNode.value }) },
        "features/composer/metrics.js": { tokenCount: () => 0 },
        "features/composer/model-catalog.js": {
          modelContext: () => null,
          modelForId: () => null,
          readModelCatalogForInstance: asyncNoop,
          rememberRemoteFastPreference: noop,
        },
        "features/composer/new-chat-settings.js": {
          codexCreationDefaultsKey: () => "",
          loadCodexCreationDefaults: asyncNoop,
          newAntigravityPermissionMode: () => "",
          newChatPreferenceScope: () => "",
          newClaudePermissionMode: () => "",
          newCodexPermissionMode: () => "",
          rememberedNewChatModel: () => "",
          rememberedNewChatSettings: () => null,
          selectCreatedThread: asyncNoop,
        },
        "features/composer/permissions.js": { loadInstancePermissionCatalog: asyncNoop },
        "features/composer/prompt-editor.js": {
          composerPrompt: () => optPromptNode.value,
          focusPromptEditor: () => true,
          promptPlainText: node => node?.value || "",
          resizeEditorInput: noop,
          sameSkills: () => true,
          setPromptSelection: noop,
          syncSelectedSkillsFromPrompt: noop,
          writePromptContent: (node, text) => { node.value = text; },
        },
        "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop, submitScheduledMessage: asyncNoop },
        "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "" },
        "features/composer/send-state.js": { prepareClaudeProjectCreation: () => ({}), sendSyncSatisfied: () => true },
        "features/composer/send-timing.js": { beginSendTiming: () => ({ finish: noop }) },
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions({
          applyQueuedSendResult: noop,
          closeComposerMenus: noop,
          loadModels: asyncNoop,
          loadSidebar: asyncNoop,
          mutate: asyncNoop,
          refreshSharedSettings: asyncNoop,
          resolvePending: noop,
          saveSharedSettings: async (patch, options) => {
            optSharedSaves.push({ patch, options });
            const nextOpt = {
              ...optSharedState.settings.promptOptimization,
              ...(patch.promptOptimization || {}),
              prompts: {
                ...optSharedState.settings.promptOptimization.prompts,
                ...(patch.promptOptimization?.prompts || {}),
              },
            };
            optSharedState.settings.promptOptimization = nextOpt;
            optSharedState.revision += 1;
            for (const fn of optSharedListeners) fn({ preferences: true });
            return { revision: optSharedState.revision, settings: structuredClone(optSharedState.settings) };
          },
          selectThread: asyncNoop,
          updateComposer: noop,
        });
        const coreStateMod = await loader.importModule("core/state.js");
        coreStateMod.setConnected(true);
        coreStateMod.setBusy(false);
        coreStateMod.setStopping(false);
        coreStateMod.setSession(optSession);

        promptOptMod = await loader.importModule("features/composer/prompt-optimization.js");
        const { createSessionSendController } = await loader.importModule("features/composer/session-send-controller.js");
        const sendCtrl = createSessionSendController({
          pane: { visible: true, primaryMain: true, bindingEpoch: 1, state: { turns: new Map() } },
          capabilities: { queuedEdit: false },
          getThreadId: () => null,
          isCreating: () => false,
          getOwnerScope: () => "local",
          getDraftKey: () => "d-1",
          dom: {
            prompt: optPromptNode,
            optimizeBtn: optBtnNode,
            fastBtn: el("button"),
            ownershipRetryBtn: el("button"),
            ownershipReleaseBtn: el("button"),
            permissionsBtn: el("button"),
            projectSelect: el("select"),
          },
          state: { selectedSkills: [], selectedFileMentions: [], selectedInlineQuotes: [], sending: false, stopping: false },
          attachments: { hasAttachments: () => false, payload: () => [], imagesPayload: () => [], localInputsPayload: () => [] },
          isDisposed: () => false,
          isScopeValid: () => true,
          isReadOnly: () => false,
          activeThread: () => null,
          activePaneBackend: () => "codex",
          activePaneInstanceId: () => "codex:local",
          effectiveModelId: () => "",
          effectiveEffort: () => "",
          canTakeFocus: () => true,
          updateComposer: noop,
          renderPendingArea: noop,
          loadScheduledMessages: asyncNoop,
        });

        const open1 = promptOptMod.openPromptOptimizationSettings();
        const dialog1 = optDoc.body.querySelector("#prompt-optimization-settings");
        assert.ok(dialog1, "弹窗应挂载到 body");
        assert.equal(dialog1.querySelector(".prompt-optimization-settings-header")?.querySelector("small"), null, "弹窗头部不再展示旧版供应商副标题");
        const skel1 = dialog1.querySelector(".prompt-optimization-settings-skeleton");
        assert.ok(skel1, "首读期间应渲染完整骨架");
        const skelCtrls = skel1.querySelectorAll(".ui-skel--ctrl");
        assert.equal(skelCtrls.length, 4, "首读骨架应渲染 4 个 Select 控件占位（会话实例/模型/思考深度/优化风格）");
        for (const ctrl of skelCtrls) {
          assert.equal(ctrl.style.width || "", "", "骨架 Select 占位不写行内 100% 宽度，交由 style.css 240px 规则统一控制");
        }
        resolveOpt1({
          ok: true,
          defaults: { instanceId: "codex:local", model: "", reasoningEffort: "medium", style: "concise", includeRecentContext: false, prompts: { ...optDefaultPrompts } },
        });
        await open1;
        assert.equal(dialog1.querySelector(".prompt-optimization-settings-skeleton"), null, "数据到达后应替换为真实表单");
        const instanceSel = dialog1.querySelector("#prompt-optimization-instance");
        const modelSel = dialog1.querySelector("#prompt-optimization-model");
        const effortSel = dialog1.querySelector("#prompt-optimization-effort");
        assert.ok(instanceSel && modelSel && effortSel && dialog1.querySelector("textarea"), "真实表单 4 个 Select 与提示词输入框必须成功渲染");
        assert.equal(instanceSel.value, "codex:local", "默认选中本机 Codex 实例");
        assert.deepEqual(instanceSel.selectOptions.map(o => o.value), ["codex:local", "claude:wsl:test"], "实例下拉仅开放 Codex 与 Claude，彻底排除 Antigravity");
        assert.equal(modelSel.value, "gpt-6-luna", "加载 Codex 目录后应默认预选该实例默认模型");
        assert.ok(dialog1.querySelector(".prompt-optimization-context-row"), "最近一轮上下文应使用非交互 div 跨行容器");
        assert.equal(dialog1.querySelector("label.prompt-optimization-context"), null, "不应再使用整行 label 包裹开关避免误触");
        // 切换至 Claude 实例：自动联动拉取 Claude 模型目录并更新支持 Max 思考深度
        instanceSel.value = "claude:wsl:test";
        instanceSel.onchange();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(optModelCalls.at(-1)?.instanceId, "claude:wsl:test");
        assert.equal(modelSel.value, "claude-sonnet-4-6");
        assert.ok(effortSel.selectOptions.some(o => o.value === "max"), "切到 Claude 模型后思考深度应支持 Max");
        // 点击保存：应经 saveSharedSettings 提交 promptOptimization 差异 patch 并携带打开时的 revision
        const saveOptBtn = [...dialog1.querySelectorAll("button")].find(b => b.textContent?.includes("保存"));
        assert.ok(saveOptBtn && !saveOptBtn.disabled, "选好实例与模型后保存按钮应可用");
        saveOptBtn.click();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(optSharedSaves.length, 1, "保存应经统一 saveSharedSettings 写入");
        assert.equal(optSharedSaves[0].options.expectedRevision, 3);
        assert.equal(optSharedSaves[0].patch.promptOptimization.instanceId, "claude:wsl:test");
        assert.equal(optSharedSaves[0].patch.promptOptimization.model, "claude-sonnet-4-6");
        assert.equal(optSharedListeners.size, 0, "关闭弹窗后必须取消共享设置订阅");

        // 失败场景：渲染带「重试」按钮的错误块（不留空 body 塌陷），点重试可恢复表单
        const open2 = promptOptMod.openPromptOptimizationSettings();
        const dialog2 = optDoc.body.querySelector("#prompt-optimization-settings");
        rejectOpt2(new Error("后端超时"));
        await open2;
        const errBlock = dialog2.querySelector(".ui-state-block");
        assert.ok(errBlock, "首读失败时 body 不得清空塌陷，应展示紧凑错误状态块");
        const retryOptBtn = errBlock.querySelector("button");
        assert.ok(retryOptBtn, "错误状态块应提供重试按钮");
        retryOptBtn.click();
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(dialog2.querySelector("textarea"), "点击重试成功后应恢复真实表单");
        // 多端同步回归（第 1 轮审查修复）：本端未编辑时收到远端更新，必须真正重绘 Select 标签与提示词标题
        optSharedState.settings.promptOptimization = {
          ...optSharedState.settings.promptOptimization,
          model: "custom-remote-model",
          style: "coding",
          prompts: { concise: "c", structured: "s", coding: "远端编程模板" },
        };
        optSharedState.revision += 1;
        for (const fn of optSharedListeners) fn({ preferences: true });
        await new Promise(resolve => setImmediate(resolve));
        const styleBtn2 = dialog2.querySelector("#prompt-optimization-style");
        const modelBtn2 = dialog2.querySelector("#prompt-optimization-model");
        const heading2 = dialog2.querySelector(".prompt-optimization-prompt-heading")?.querySelector("span");
        assert.equal(styleBtn2.querySelector(".select-label")?.textContent, "编程", "远端切风格必须重绘 Select 按钮显示文案");
        assert.equal(heading2?.textContent, "编程系统提示词", "远端切风格必须同步更新提示词标题");
        assert.equal(modelBtn2.querySelector(".select-label")?.textContent, "custom-remote-model", "远端自定义模型必须补入选项并重绘 Select 按钮");
        assert.equal(dialog2.querySelector("textarea")?.value, "远端编程模板");

        // 409 多端冲突与「重新读取」真流程回归（第 2 轮审查修复）：
        const ta2 = dialog2.querySelector("textarea");
        ta2.value = "本地未保存草稿";
        ta2.oninput();
        optSharedState.settings.promptOptimization = {
          ...optSharedState.settings.promptOptimization,
          prompts: { concise: "c", structured: "s", coding: "另一端最新模板" },
        };
        optSharedState.revision += 1;
        for (const fn of optSharedListeners) fn({ preferences: true });
        const reloadBtn2 = [...dialog2.querySelectorAll("button")].find(b => b.textContent?.includes("重新读取"));
        assert.ok(reloadBtn2 && reloadBtn2.hidden === false, "有未保存草稿时远端更新必须展示「重新读取」按钮");
        assert.equal(ta2.value, "本地未保存草稿", "有未保存草稿时不得自动覆盖本地编辑内容");

        // 触发真实「重新读取」：自动确认 confirmAction 对话框后，校验 coding 模板完整载入而非被置空
        reloadBtn2.click();
        await new Promise(resolve => setImmediate(resolve));
        const confirmDlg = [...optDoc.body.children].find(node => node.id !== "prompt-optimization-settings");
        const confirmOk = confirmDlg && [...confirmDlg.querySelectorAll("button")].find(b => b.textContent?.includes("重新读取"));
        assert.ok(confirmOk, "存在未保存改动点击重新读取时必须弹出确认对话框");
        confirmOk.click();
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(dialog2.querySelector("textarea")?.value, "另一端最新模板", "重新读取后不得因未重置 activeStyle 清空系统提示词");

        // 运行期切换只读模式：禁用「保存」与「恢复默认」，切回可写后自动清除只读提示
        optSession.readOnly = true;
        for (const fn of optSharedListeners) fn({ readOnlyChanged: true });
        const saveBtn2 = [...dialog2.querySelectorAll("button")].find(b => b.textContent?.includes("保存"));
        const resetBtn2 = [...dialog2.querySelectorAll("button")].find(b => b.textContent?.includes("恢复默认"));
        assert.equal(saveBtn2.disabled, true, "运行期切为只读后保存按钮必须禁用");
        assert.equal(resetBtn2.disabled, true, "运行期切为只读后恢复默认按钮必须禁用");
        assert.match(dialog2.querySelector(".prompt-optimization-settings-status")?.textContent || "", /只读/);
        optSession.readOnly = false;
        for (const fn of optSharedListeners) fn({ readOnlyChanged: true });
        assert.equal(resetBtn2.disabled, false, "切回可写后恢复默认按钮应恢复可用");
        assert.equal(dialog2.querySelector(".prompt-optimization-settings-status")?.textContent || "", "", "切回可写后必须清除只读错误文案");
        dialog2.close();

        // 首次未手动选模型时点击优化按钮：收到 model_required 后直接自动打开设置弹窗并展示底栏引导提示，不改动输入草稿
        await sendCtrl.activateOptimization();
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));
        const autoDialog = optDoc.body.querySelector("#prompt-optimization-settings");
        assert.ok(autoDialog, "首次未选模型点击优化时应直接自动打开提示词优化设置弹窗");
        assert.match(autoDialog.querySelector(".prompt-optimization-settings-status")?.textContent || "", /请先选择提示词优化的会话实例和模型/);
        assert.equal(optPromptNode.value, "帮我优化一下草稿", "自动弹出设置框期间不得修改原输入草稿");
        autoDialog.close();
      },
      {
        globals: {
          document: optDoc,
          window: { innerWidth: 1200, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
          matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
        },
      }
    );
  }
});


test("审查回归（运行时）：定时任务、远程会话、文件浏览与变更差异加载态防卡死与样式契约", async () => {
  // 1) scheduled-tasks.js 真实运行时：首读 4 按钮骨架、空列表后台刷新不闪回骨架、模型切实例忽略旧报错
  {
    const schWinListeners = new Map();
    let resolveTasks1, resolveTasks2, rejectModelA, resolveModelB;
    let taskReadCalls = 0;
    const schDoc = createMockDocument();
    const el = (tag, className = "", text = "") => createFakeElement(tag, className, text, schDoc);
    const btn = (text, label, action, className = "") => createFakeButton(text, label, action, className, schDoc);
    await withHarnessMocks(
      {
        "ui/datetime.js": {
          closeDateTimePicker: noop,
          createDateTimePicker: () => el("input", "ui-datetime"),
          setDateTimeInvalid: noop,
          setDateTimePresets: noop,
          setDateTimeValue: noop,
        },
        "ui/dialog.js": { confirmAction: async () => true },
        "ui/dom.js": { element: el, button: btn, $: (sel, root = schDoc.body) => root?.querySelector?.(sel) ?? null },
        "ui/icons.js": createIconsMock(n => el("span", "ui-icon", n)),
        "ui/notice.js": { notice: noop },
        "core/actions.js": { selectThread: noop },
        "format.js": {
          formatDateTime: () => "2026-12-02 12:00",
          formatDateTimeLocalInput: () => "2026-12-02T12:00",
        },
        "platform.js": { isAndroidContainer: () => false },
        "features/main-navigation.js": { isElvesClient: () => true, showConversationPage: noop },
        "features/session/instances.js": {
          sessionInstanceEnabled: () => true,
          availableSessionInstances: () => [
            { id: "codex:local", backend: "codex", label: "Codex", ready: true },
            { id: "claude:wsl", backend: "claude", label: "Claude", ready: true },
          ],
        },
        "features/session/instance-catalog.js": { loadSessionInstances: asyncNoop },
        "features/session/thread-cache.js": { readCachedInstanceModels: () => null },
        "features/api.js": {
          api: (path, payload) => {
            if (path === "/api/read/scheduledTasks") {
              taskReadCalls += 1;
              if (taskReadCalls === 1) return new Promise(resolve => { resolveTasks1 = resolve; });
              return new Promise(resolve => { resolveTasks2 = resolve; });
            }
            if (path === "/api/read/models") {
              if (payload.instanceId === "codex:local") return new Promise((_ok, fail) => { rejectModelA = fail; });
              return new Promise(resolve => { resolveModelB = resolve; });
            }
            return Promise.resolve({});
          },
        },
      },
      async loader => {
        const coreStateMod = await loader.importModule("core/state.js");
        coreStateMod.setSidebar({ projects: [] });
        const { mountScheduledTasksPage } = await loader.importModule("features/scheduled-tasks.js");
        const schRoot = el("div");
        schDoc.body.append(schRoot);
        const disposeSch = mountScheduledTasksPage(schRoot);
        await new Promise(resolve => setImmediate(resolve));
        const skelRows = schRoot.querySelectorAll(".scheduled-row-skeleton");
        assert.equal(skelRows.length, 3, "定时任务冷启动应渲染 3 张纯骨架卡");
        assert.equal(skelRows[0].querySelector(".scheduled-row-actions").children.length, 4, "骨架操作区应与真实 4 个主操作控件对齐");
        resolveTasks1({ tasks: [] });
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(schRoot.querySelector(".scheduled-empty"), "空列表加载完成后应渲染空状态块");
        // 触发后台变更事件：已完成首读的空列表不得闪替成骨架
        for (const fn of schWinListeners.get("elves-scheduled-tasks-changed") || []) fn();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(schRoot.querySelectorAll(".scheduled-row-skeleton").length, 0, "空列表后台静默刷新不得闪替成 3 张骨架卡");
        assert.ok(schRoot.querySelector(".scheduled-empty"));
        resolveTasks2({ tasks: [] });
        await new Promise(resolve => setImmediate(resolve));
        // 编辑器切实例 A -> B：A 迟到报错不得清空 B 已加载的模型
        schRoot.querySelector(".scheduled-primary-button").click();
        await new Promise(resolve => setImmediate(resolve));
        const schInstSelect = schRoot.querySelector("#scheduled-instance");
        const schModelSelect = schRoot.querySelector("#scheduled-model");
        schInstSelect.value = "codex:local";
        schInstSelect.onchange();
        schInstSelect.value = "claude:wsl";
        schInstSelect.onchange();
        resolveModelB({ data: [{ id: "claude-sonnet", displayName: "Claude Sonnet" }] });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(schModelSelect.value, "claude-sonnet");
        rejectModelA(new Error("旧实例 A 超时"));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(schModelSelect.value, "claude-sonnet", "旧实例 A 报错不得清空新实例 B 已加载的模型");
        disposeSch();
      },
      {
        globals: {
          document: schDoc,
          window: {
            innerWidth: 1200,
            innerHeight: 800,
            addEventListener: (k, fn) => { if (!schWinListeners.has(k)) schWinListeners.set(k, new Set()); schWinListeners.get(k).add(fn); },
            removeEventListener: (k, fn) => schWinListeners.get(k)?.delete(fn),
          },
        },
      }
    );
  }

  // 2) remote-access.js 真实运行时：saveButton 锁宽、错误态 zrok 不死转圈、操作隔离不串台
  {
    let resolveSaveRemote;
    let statusCalls = 0;
    const raDoc = createMockDocument();
    const el = (tag, className = "", text = "") => createFakeElement(tag, className, text, raDoc);
    const btn = (text, label, action, className = "") => createFakeButton(text, label, action, className, raDoc);
    await withHarnessMocks(
      {
        "ui/clipboard.js": { copyText: asyncNoop },
        "ui/dialog.js": { confirmAction: async () => true },
        "ui/dom.js": { element: el, button: btn },
        "ui/icons.js": createIconsMock(n => el("span", "ui-icon", n)),
        "ui/notice.js": { notice: noop },
        "format.js": { formatDateTime: () => "2026-12-02", formatTimeOnly: () => "12:00" },
        "features/api.js": {
          api: path => {
            if (path.endsWith("/credentials")) return Promise.resolve({ status: "ok", accessKeyConfigured: true, key: "12345678" });
            if (path.endsWith("/status")) {
              statusCalls += 1;
              if (statusCalls === 1) return Promise.reject(new Error("本机服务未连接"));
              return Promise.resolve({
                status: "ok", running: true, enabled: true, serviceConnected: true,
                settings: { enabled: true, bindHost: "127.0.0.1", port: 45222, deviceSessionHours: 0, ngrokEnabled: true, zrokSetupValue: "" },
                zrok: { installed: true, bound: true, fixedName: "demo", running: true, state: "ready", publicUrl: "https://demo.zrok.io" },
                primary: { provider: "zrok", switching: false, frp: { state: "stopped" } },
                devices: [],
              });
            }
            if (path.endsWith("/saveSettings")) return new Promise(resolve => { resolveSaveRemote = resolve; });
            return Promise.resolve({ status: "ok" });
          },
        },
      },
      async loader => {
        const { mountRemoteAccessPage } = await loader.importModule("features/remote-access.js");
        const raRoot = el("div");
        raDoc.body.append(raRoot);
        const disposeRa = mountRemoteAccessPage(raRoot);
        await new Promise(resolve => setImmediate(resolve));
        const findBtnByAria = (root, text) => root.querySelectorAll("button").find(b => b.getAttribute("aria-label") === text);
        const zrokActionBtn = findBtnByAria(raRoot, "zrok 操作");
        assert.equal(zrokActionBtn.disabled, true, "状态读取失败后 zrok 按钮应禁用");
        assert.equal(zrokActionBtn.getAttribute("aria-busy"), "false", "状态读取失败后 refreshing=false，zrok 按钮绝不能永久死转圈");
        // 第二次刷新成功，再点顶部「保存并应用」：仅 saveButton 转圈且保持文案“保存并应用”，其余按钮不串台转圈
        const refreshRaBtn = raRoot.querySelectorAll("button").find(b => (b.getAttribute("aria-label") || "").includes("刷新"));
        refreshRaBtn.click();
        await new Promise(resolve => setImmediate(resolve));
        const saveServiceBtn = findBtnByAria(raRoot, "保存并应用远程会话设置");
        const zrokTestBtn = findBtnByAria(raRoot, "测试公网访问");
        const ngrokSaveBtn = findBtnByAria(raRoot, "保存并测试 ngrok Token");
        saveServiceBtn.click();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(saveServiceBtn.getAttribute("aria-busy"), "true", "顶部「保存并应用」必须启用锁宽 Loading");
        assert.equal(saveServiceBtn.querySelector(".ui-button-label")?.textContent, "保存并应用", "顶部保存按钮不得切换为“处理中…”改变宽度");
        assert.equal(zrokActionBtn.getAttribute("aria-busy"), "false", "点顶部保存时 zrok 按钮不得串台转圈");
        assert.equal(zrokTestBtn.getAttribute("aria-busy"), "false", "点顶部保存时 zrok 测试按钮不得串台转圈");
        assert.equal(ngrokSaveBtn.getAttribute("aria-busy"), "false", "点顶部保存时 ngrok 保存按钮不得串台转圈");
        resolveSaveRemote({ status: "ok", running: true, settings: { enabled: true, bindHost: "127.0.0.1", port: 45222, deviceSessionHours: 0, ngrokEnabled: true, zrokSetupValue: "" } });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(saveServiceBtn.getAttribute("aria-busy"), "false");
        disposeRa();
      },
      {
        globals: {
          document: raDoc,
          window: { innerWidth: 1200, innerHeight: 800, setInterval: () => 1, clearInterval: noop, addEventListener: noop, removeEventListener: noop },
          setInterval: () => 1,
          clearInterval: noop,
        },
      }
    );
  }

  // 3) session-files.js 真实运行时：spinner 在清除按钮前、空目录搜索清空恢复“此目录为空。”、openFile 500 清骨架与切文件先释旧预览
  {
    let previewReleased = 0;
    let filesThread = "t-1";
    let fileFail500 = false;
    const sfDoc = createMockDocument();
    const el = (tag, className = "", text = "") => createFakeElement(tag, className, text, sfDoc);
    const btn = (text, label, action, className = "") => createFakeButton(text, label, action, className, sfDoc);
    await withHarnessMocks(
      {
        "channels.js": {
          measurementsExcludingOrigin: () => [],
          requestReadOverWs: async () => null,
          requestRemote: async () => ({}),
        },
        "markdown.js": {
          bindLocalFileReferences: noop,
          markdown: t => el("div", "", t),
          releaseMermaidBlocks: noop,
          renderMermaidBlocks: noop,
          withStableMessageLayout: (_b, fn) => fn(),
        },
        "attachments.js": { safeInlineImageSource: s => s },
        "ui/dom.js": { element: el, button: btn },
        "ui/icons.js": createIconsMock(n => el("span", "ui-icon", n)),
        "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
        "ui/popup.js": { activePopup: null, cancelPendingPopup: noop, closePopup: noop, pendingPopup: null },
        "file-preview.js": {
          validFileWindow: () => false,
          renderTextWindow: noop,
          virtualSource: () => () => {},
          validResource: () => true,
          mountFileMedia: () => Object.assign(() => { previewReleased += 1; }, { closePreview: noop }),
          validFormat: () => false,
          formatNav: () => "",
          mountPicture: () => Object.assign(() => { previewReleased += 1; }, { closePreview: noop }),
          renderArchive: noop,
          renderUnavailableFile: noop,
        },
      },
      async loader => {
        const { mountSessionFiles } = await loader.importModule("session-files.js");
        const sfHost = el("div");
        sfDoc.body.append(sfHost);
        const sf = mountSessionFiles({
          workspace: sfHost,
          embedded: { id: "emb", onClose: noop },
          getContext: () => ({ threadId: filesThread, deviceId: "d1", cacheScope: "s1", workspaceFilePreview: false }),
          request: async (path, init) => {
            const payload = JSON.parse(init?.body || "{}");
            if (path === "/api/workspace/files") {
              return { ok: true, revision: "a".repeat(64), root: "/proj", path: payload.path || "", files: [], truncated: false };
            }
            if (path === "/api/workspace/file") {
              if (fileFail500) {
                const err = new Error("服务器内部错误");
                err.code = 500;
                throw err;
              }
              return { ok: true, revision: "b".repeat(64), kind: "image", root: "/proj", path: payload.path, dataUrl: "data:image/png;base64,AA==", mime: "image/png", truncated: false, size: 10 };
            }
            return {};
          },
        });
        const searchWrap = sfHost.querySelector(".session-files-search-host");
        const spinnerEl = searchWrap.querySelector(".session-files-search-spinner");
        const clearBtnEl = searchWrap.querySelector(".ui-input-search-clear");
        assert.ok(searchWrap.children.indexOf(spinnerEl) < searchWrap.children.indexOf(clearBtnEl), "搜索微旋转环必须位于清除按钮之前以保留 :last-child 圆角");
        await sf.open();
        const metaText = sfHost.querySelector(".session-files-meta-text");
        assert.equal(metaText.textContent, "此目录为空。");
        const searchInput = searchWrap.querySelector("input");
        searchInput.value = "abc";
        searchInput.dispatchEvent({ type: "input" });
        assert.equal(spinnerEl.hidden, false, "防抖期间应点亮搜索内联微旋转环");
        searchInput.value = "";
        searchInput.dispatchEvent({ type: "input" });
        assert.equal(spinnerEl.hidden, true);
        assert.equal(metaText.textContent, "此目录为空。", "空目录搜索清空后必须恢复“此目录为空。”而非空白");
        // 打开图片文件 A 后再切至 500 报错的无缓存文件 B：须先释放 A 的预览并在 500 报错时清除骨架
        await sf.openFile("a.png");
        fileFail500 = true;
        await sf.openFile("b.txt");
        assert.equal(previewReleased, 1, "从已有文件 A 切入无缓存文件 B 时必须先释放旧预览资源");
        assert.equal(sfHost.querySelector(".session-tools-diff-skeleton"), null, "冷启动 openFile 遇 500 报错时必须清空文件骨架");
        // 切换会话：必须清空常驻元信息栏与搜索旋转环
        filesThread = "t-2";
        sf.updateContext();
        assert.equal(metaText.textContent, "", "切换会话后常驻元信息栏必须清空旧状态");
        assert.equal(spinnerEl.hidden, true);
        sf.dispose();
      },
      {
        globals: {
          document: sfDoc,
          window: { innerWidth: 1200, innerHeight: 800, addEventListener: noop, removeEventListener: noop, location: { origin: "http://127.0.0.1" } },
          history: { state: null, pushState: noop, replaceState: noop, back: noop },
          MutationObserver: class { observe() {} disconnect() {} },
        },
      }
    );
  }

  // 4) 核对本次修复的全部关键样式与 changes-views / changes-store 清理详情控件真实行为
  const sheet = loadHarnessCss();
  assert.equal(sheet.hasDeclaration(".appearance-background-status.is-reserved[hidden]", "display", "block", { important: true }), true);
  assert.equal(sheet.hasDeclaration(".appearance-background-status.is-reserved[hidden]", "visibility", "hidden"), true);
  assert.equal(sheet.hasDeclaration(".instance-api-field-error.is-reserved[hidden]", "display", "block", { important: true }), true);
  assert.equal(sheet.hasDeclaration(".instance-api-field-error.is-reserved[hidden]", "visibility", "hidden"), true);
  assert.equal(sheet.hasDeclaration(".instance-identity-copy", "gap", "2px"), true);
  assert.equal(sheet.hasDeclaration(".instance-identity-hint", "line-height", "16px"), true);
  assert.equal(sheet.hasDeclaration(".instance-identity-hint", "max-width", "100%"), true);
  assert.equal(sheet.hasDeclaration(".instance-api-skeleton-row", "display", "grid"), true);
  assert.equal(
    sheet.hasDeclaration(".instance-api-skeleton-row", "grid-template-columns", /^minmax\(0,\s*36fr\) minmax\(0,\s*40fr\) minmax\(0,\s*24fr\)$/),
    true
  );
  const scanbarKf = sheet.getKeyframes("ui-scanbar")[0];
  assert.ok(scanbarKf, "必须定义 @keyframes ui-scanbar");
  const scanbarStart = scanbarKf.steps.find(step => step.keys.includes("0%") || step.keys.includes("from"));
  const scanbarEnd = scanbarKf.steps.find(step => step.keys.includes("100%") || step.keys.includes("to"));
  assert.ok(scanbarStart?.declarations.some(d => d.prop === "transform" && d.value === "translateX(-100%)"));
  assert.ok(scanbarEnd?.declarations.some(d => d.prop === "transform" && d.value === "translateX(300%)"));
  const reducedMotion = { media: "prefers-reduced-motion: reduce" };
  assert.equal(sheet.hasDeclaration(".ui-revalidating-bar::after", "width", "100%", { ...reducedMotion, important: true }), true);
  assert.equal(sheet.hasDeclaration(".ui-revalidating-bar::after", "transform", "none", { ...reducedMotion, important: true }), true);
  assert.equal(sheet.hasDeclaration(".ui-revalidating-bar::after", "opacity", /^0?\.45$/, reducedMotion), true);
  assert.equal(sheet.hasDeclaration(".prompt-optimization-settings-footer", "display", "flex"), true);
  assert.equal(sheet.hasDeclaration(".prompt-optimization-settings-footer", "align-items", "flex-start"), true);
  assert.equal(sheet.hasDeclaration(".prompt-optimization-settings-footer", "justify-content", "space-between"), true);
  assert.equal(sheet.hasDeclaration(".session-tools-file-skeleton::before", "display", "none", { important: true }), true);
  assert.equal(sheet.hasDeclaration(".session-tools-file-skeleton::after", "display", "none", { important: true }), true);

  {
    const cvDoc = createMockDocument();
    const el = (tag, className = "", text = "") => createFakeElement(tag, className, text, cvDoc);
    const btn = (text, label, action, className = "") => createFakeButton(text, label, action, className, cvDoc);
    await withHarnessMocks(
      {
        "channels.js": channelsMock,
        "ui/dom.js": { $: (sel, scope) => (scope || cvDoc.body).querySelector?.(sel) ?? null, element: el, button: btn },
        "ui/icons.js": createIconsMock(n => el("span", "ui-icon", n)),
        "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      },
      async loader => {
        const [{ createChangesViews }, { createChangesStore }] = await Promise.all([
          loader.importModule("session-tools/changes-views.js"),
          loader.importModule("session-tools/changes-store.js"),
        ]);
        const detail = el("div"), detailControls = el("div"), diffStats = el("div"),
          wrapButton = el("button"), wrapButtonSkel = el("span"), detailNotice = el("p"),
          fileList = el("div"), changesStatus = el("p");
        const dom = {
          detail, detailControls, diffStats, wrapButton, wrapButtonSkel, detailNotice,
          fileList, changesStatus,
          rootLocation: { set: noop }, detailLocation: { set: noop },
          sectionLabel: el("span"), detailTitle: el("span"), detailPath: el("span"),
          detailMeta: el("span"), openFileButton: el("button"),
        };
        let viewsRef = null;
        const store = createChangesStore({
          dom,
          getContext: () => ({ deviceId: "d1", cacheScope: "s1", threadId: "t1" }),
          request: async () => ({}),
          cache: null,
          hooks: {
            clearDetailControls: () => viewsRef.clearDetailControls(),
            setDetailNotice: (msg, failed) => viewsRef.setDetailNotice(msg, failed),
            isDetailVisible: () => true,
            clearFileTriggers: noop,
            closeImagePreview: noop,
            renderChanges: noop,
            renderDetail: noop,
          },
        });
        viewsRef = createChangesViews({
          dom,
          store,
          hooks: { onSelectFile: noop, onOpenFile: noop, onToggleWrap: noop },
        });
        // 先让 store 选中项目与文件并展示详情骨架，再经 store.invalidateProject 真实触发清理详情与 clearDetailControls()
        const ctx = { deviceId: "d1", cacheScope: "s1", threadId: "t1" };
        store.switchContext(ctx, "s1:t1", "k1");
        const proj = store.state.project;
        store.state.selectedFile = { path: "a.js", section: "unstaged", repository: "" };
        viewsRef.showDetailSkeleton();
        assert.equal(detailControls.hidden, false);
        assert.equal(wrapButtonSkel.hidden, false);
        assert.ok(detail.children.length > 0);
        store.invalidateProject(proj, "文件变更已失效");
        assert.equal(detail.children.length, 0, "changes-store 清理详情时必须清空 detail 子节点");
        assert.equal(detailControls.hidden, true, "changes-store 必须同步调用 clearDetailControls 隐藏详情控件栏");
        assert.equal(wrapButtonSkel.hidden, true, "clearDetailControls 必须收起换行按钮骨架块");
        assert.equal(wrapButton.hidden, false);
        store.dispose();
      },
      { globals: { document: cvDoc, window: { addEventListener: noop, removeEventListener: noop } } }
    );
  }
});


test("排队取回即普通草稿（审查回归）：多 Skill 平移合并不清模型、旧存储自动清理、延迟回执自动落稿与安全契约", async () => {
  // 1) mergeOrdinaryDrafts：多条含 Skill 与内联顺序的草稿合并时准确平移偏移与 _order，保留原目标/定时/权限与模型选择
  await withHarnessMocks(
    {
      "attachments.js": { attachmentsFromQueuedMessage: async () => [] },
      "local-inputs.js": { isLocalInput: entry => entry?.kind === "file" || entry?.kind === "folder" },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { closePopup: noop },
      "core/actions.js": { closeComposerMenus: noop, mutate: asyncNoop, updateComposer: noop },
      "core/pane-registry.js": {
        getConversationPanesForThread: () => [],
        getMainConversationPane: () => null,
        getMainPaneAttachments: () => null,
        getMainPaneRef: () => null,
        readMainComposerState: () => ({}),
        readMainSessionState: () => ({ selectedId: null, creating: false, thread: null }),
      },
      "features/conversation/receipt-context.js": { beginReceiptActivity: () => noop, captureReceiptOwner: () => ({}), receiptActivityForThread: () => null },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/composer/draft-restore.js": { restoreDraft: noop },
      "features/composer/file-mentions.js": { MAX_FILE_MENTIONS: 32, normalizeFileMentionEntry: v => v },
      "features/composer/input-content.js": { queuedMessageInputDraft: () => ({}) },
      "features/composer/drafts.js": {
        inputDraftEmpty: d => !d || (!String(d.text || "").trim() && !(d.skills?.length) && !(d.fileMentions?.length) && !(d.inlineQuotes?.length) && !(d.attachments?.length) && !(d.quotes?.length) && !d.goalMode && !d.scheduledAtMs),
        normalizeQueueInsertBeforeIds: v => (Array.isArray(v) ? v : []),
        persistQueuedEditDraft: noop,
        persistQueuedEdits: noop,
        recoveryGeneration: 1,
        snapshotDraft: () => ({ text: "" }),
        storeDraft: noop,
        storedDraft: () => null,
      },
      "features/composer/options-state.js": { setSelectedEffort: noop, setSelectedModel: noop },
      "features/composer/prompt-optimization-state.js": { cancelPromptOptimizationForScope: noop, promptOptimizationScopeKey: () => "" },
      "features/composer/prompt-editor.js": { composerPrompt: () => "", focusPromptEditor: noop, resizeComposerInput: noop, resizeEditorInput: noop },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: noop, validQueuedImageSources: Array.isArray, validSkillSelection: Array.isArray },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/quotes/model.js": { MAX_INLINE_QUOTES: 10, MAX_QUOTES: 5, normalizeInlineQuoteEntry: v => v },
      "features/queue/sent-display.js": { confirmedSendDisplayFor: () => false },
      "features/session/capabilities.js": { backendConnected: () => true, privateInputScope: () => "dev", threadReadOnly: () => false },
      "features/session/instances.js": { activeInstanceId: () => "codex:local", conversationInstanceId: () => "codex:local", sessionInstanceEnabled: () => true },
      "features/sidebar/deletion-state.js": deletionStateNoopMock,
    },
    async loader => {
      const queuedEditMod = await loader.importModule("features/queue/queued-edit.js");
      const merged = queuedEditMod.mergeOrdinaryDrafts(
        {
          text: "现有草稿",
          skills: [{ name: "skill-0", path: "/0", _offset: 2, _order: 0 }],
          fileMentions: [],
          inlineQuotes: [],
          attachments: [],
          quotes: [],
          goalMode: null,
          scheduledAtMs: 1_800_000_000_000,
          permissionMode: "default",
        },
        {
          text: "取回消息正文",
          skills: [{ name: "skill-b", path: "/b", _offset: 4, _order: 1 }, { name: "skill-a", path: "/a", _offset: 0, _order: 0 }],
          fileMentions: [{ path: "src/a.js", name: "a.js", isDir: false, _offset: 2, _order: 2 }],
          inlineQuotes: [],
          attachments: [{ kind: "inline", name: "x.png", mime: "image/png", dataUrl: "data:image/png;base64,AQID", size: 3 }],
          quotes: [],
        }
      );
      assert.equal(merged.text, "现有草稿\n取回消息正文");
      assert.equal(merged.skills.length, 3);
      assert.equal(merged.skills[1]._offset, 9, "合并后后续 Skill 偏移须按前文长度+换行精确平移");
      assert.equal(merged.skills[2]._offset, 5);
      assert.equal(merged.fileMentions[0]._offset, 7);
      assert.equal(merged.scheduledAtMs, 1_800_000_000_000, "合并时必须保留原普通草稿的定时设置");
      assert.equal(merged.permissionMode, "default");
      assert.equal(queuedEditMod.restoreUnfinishedQueuedMessageEdit(), false, "不再跨端自动拉回服务端排队编辑");
      assert.equal(await queuedEditMod.undoQueuedMessageEdit(), false, "普通草稿走编辑区撤销历史");
    },
    { globals: { document: createMockDocument(), window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop } } }
  );

  // 2) queueReorderAvailable 排除编辑栈隐藏项后仅剩 1 条时禁用拖拽排序
  const msgA = { id: "q-a", text: "第一条", clientUserMessageId: "c-a", createdAt: 100 };
  const msgB = { id: "q-b", text: "第二条", clientUserMessageId: "c-b", createdAt: 200 };
  const doc = createMockDocument();
  const el = (tag, className = "", text = "") => createFakeElement(tag, className, text, doc);
  const btn = (text, label, action, className = "") => createFakeButton(text, label, action, className, doc);
  const mainState = {
    selectedId: "t1",
    creating: false,
    thread: { id: "t1", backend: "codex", queuedMessages: [msgA, msgB], capabilities: {} },
  };
  await withHarnessMocks(
    {
      "attachments.js": { renderQueuedMessageAttachments: () => null },
      "diagnostics.js": {
        diagnosticLocation: () => "",
        recordDiagnostic: noop,
        setDiagnosticSink: noop,
        newDiagnosticRequestId: () => "diag-1",
        traceDiagnosticRequest: asyncNoop,
        exportAndroidDiagnostics: asyncNoop,
        sendAndroidDiagnostics: asyncNoop,
        receiveDiagnosticRequest: noop,
        configureAndroidDiagnostics: noop,
      },
      "platform.js": platformMock,
      "ui/dom.js": { element: el, button: btn, $: (sel, scope) => scope?.querySelector?.(sel) ?? null },
      "ui/icons.js": createIconsMock(name => el("svg", name)),
      "ui/notice.js": { notice: noop },
      "ui/popup.js": popupNoopMock,
      "core/pane-registry.js": createPaneRegistryMock({
        readMainSessionState: () => mainState,
      }),
      "features/composer/drafts.js": { recoveryGeneration: 1 },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: noop, validQueuedImageSources: Array.isArray, validSkillSelection: Array.isArray },
      "features/conversation/receipt-context.js": { beginReceiptActivity: () => noop, captureReceiptOwner: () => ({}), receiptActivityForThread: () => null, receiptNotice: noop },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/queued-edit.js": { beginQueuedMessageEdit: noop, finishQueuedMessageEdit: noop },
      "features/queue/sent-display.js": sentDisplayNoopMock,
      "features/session/capabilities.js": createCapabilitiesMock({ privateInputScope: () => "dev" }),
      "features/session/thread-cache.js": { currentThreadDisplay: () => mainState.thread },
      "features/sidebar/deletion-state.js": deletionStateNoopMock,
    },
    async loader => {
      const coreStateMod = await loader.importModule("core/state.js");
      coreStateMod.setConnected(true);
      coreStateMod.setBusy(false);
      coreStateMod.setStopping(false);
      coreStateMod.setSession({ device: { id: "dev" } });
      const queueStateMod = await loader.importModule("features/queue/state.js");
      queueStateMod.setEditingQueuedMessage({ threadId: "t1", editId: "e1", state: "editing", message: { id: "q-a" } });
      const { renderQueueArea } = await loader.importModule("features/queue/queue.js");
      const root = el("div", "queued-area");
      renderQueueArea(root);
      const rows = root.querySelectorAll(".queued-message");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].dataset.messageId, "q-b");
      assert.equal(rows[0].dataset.reorderable, "false", "过滤隐藏的 editing 项后仅剩 1 条时不能启用排序");
    },
    { globals: { document: doc, window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop } } }
  );

  // 3) 真实行为校验 thread-deletion.js、pending.js、composer-editor-bindings.js、prosemirror-prompt.js、queued-edit-recovery.js 的防回归契约
  // 3.1 thread-deletion.js: 删除会话须沿整条 previousEdit 链逐层清理 IDB
  {
    const removedEditIds = [];
    const tdDoc = createMockDocument();
    await withHarnessMocks(
      {
        "platform.js": platformMock,
        "ui/dom.js": { $: () => null, element: (t, c, tx) => createFakeElement(t, c, tx, tdDoc), button: createFakeButton },
        "ui/dialog.js": { ...(await import("../../assets/harness/ui/dialog.js")), confirmAction: async () => true },
        "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
        "core/pane-registry.js": createPaneRegistryMock(),
        "core/stores.js": {
          readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop, clear: asyncNoop },
          transcriptCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
          recoveryStore: {
            get: async () => null, put: asyncNoop,
            remove: async (_scope, kind, id) => { if (kind === "queuedEdit" || kind === "queued-edit" || id) removedEditIds.push(id); },
            list: async () => [],
          },
          sidebarPreferenceStore: { get: () => null, set: noop },
        },
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(n => [n, asyncNoop])));
        const stateMod = await loader.importModule("core/state.js");
        stateMod.setSession({ device: { id: "dev-del", createdAtMs: 1 }, readOnly: false, capabilities: {} });
        stateMod.setConnected(true);
        const [draftsMod, queueStateMod, threadDelMod] = await Promise.all([
          loader.importModule("features/composer/drafts.js"),
          loader.importModule("features/queue/state.js"),
          loader.importModule("features/sidebar/thread-deletion.js"),
        ]);
        draftsMod.setRecoveryScope("dev-del:1");
        const baseEdit = { threadId: "t-del-chain", editId: "edit-base", deviceId: "dev-del", recoveryScope: "dev-del:1", previousEdit: null };
        const topEdit = { threadId: "t-del-chain", editId: "edit-top", deviceId: "dev-del", recoveryScope: "dev-del:1", previousEdit: baseEdit };
        queueStateMod.queuedEdits.set("t-del-chain", topEdit);
        threadDelMod.applyThreadDeletion("t-del-chain", "dev-del");
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(
          removedEditIds.includes("edit-top") && removedEditIds.includes("edit-base"),
          `删除会话必须沿整条 previousEdit 链逐层清理 IDB，实际清理: ${JSON.stringify(removedEditIds)}`
        );
      },
      { globals: { document: tdDoc, window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true }, CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } }, matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), location: new URL("http://127.0.0.1:45222/"), history: { state: null, pushState: noop, replaceState: noop }, localStorage: { getItem: () => null, setItem: noop, removeItem: noop }, sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop } } }
    );
  }

  // 3.2 pending.js: 断网恢复后的 removeQueued(returnDraft: true) 回执须自动调用 applyWithdrawnQueuedMessageDraft 并传入 fallbackDraft: current.draft
  {
    const withdrawnCalls = [];
    const pDoc = createMockDocument();
    await withHarnessMocks(
      {
        "platform.js": platformMock,
        "ui/dom.js": { $: () => null, element: (t, c, tx) => createFakeElement(t, c, tx, pDoc), button: createFakeButton },
        "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
        "core/pane-registry.js": createPaneRegistryMock({
          readMainSessionState: () => ({ selectedId: "t1", creating: false, thread: { id: "t1" } }),
        }),
        "features/api.js": {
          operationErrorState: () => "failed",
          receiptResultState: () => "completed",
          promoteReadPriority: noop, readTurnIndex: async () => ({}), readTurnsAround: async () => ({}), hydrateToolOutput: async () => ({}),
          api: async () => ({ state: "completed", result: { ok: true, threadId: "t1", messageId: "msg-1", queuedMessages: [] } }),
        },
        "features/queue/queued-edit.js": {
          buildDraftFromQueuedPayload: () => ({}),
          mergeOrdinaryDrafts: a => a,
          applyWithdrawnQueuedMessageDraft: (id, res, opts) => { withdrawnCalls.push({ id, res, opts }); },
          restoreUnfinishedQueuedMessageEdit: () => false,
          beginQueuedMessageEdit: asyncNoop,
          finishQueuedMessageEdit: noop,
          completeQueuedEditAction: noop,
          submitQueuedMessageEdit: async () => false,
          undoQueuedMessageEdit: async () => false,
          maybeEditLastQueuedMessageFromKeydown: () => false,
        },
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(n => [n, asyncNoop])));
        const stateMod = await loader.importModule("core/state.js");
        stateMod.setSession({ device: { id: "dev-p", createdAtMs: 1 }, readOnly: false, capabilities: {} });
        stateMod.setConnected(true);
        const [pendingStoreMod, pendingMod] = await Promise.all([
          loader.importModule("features/conversation/pending-store.js"),
          loader.importModule("features/conversation/pending.js"),
        ]);
        const fallbackDraft = { text: "离线兜底草稿", skills: [] };
        const current = {
          id: "req-wd-1",
          requestId: "req-wd-1",
          deviceId: "dev-p",
          action: "removeQueued",
          payload: { threadId: "t1", messageId: "msg-1", returnDraft: true },
          draft: fallbackDraft,
        };
        pendingStoreMod.savePending(current);
        await pendingMod.resolvePending(current);
        assert.equal(withdrawnCalls.length, 1, "removeQueued(returnDraft: true) 恢复回执须自动调用 applyWithdrawnQueuedMessageDraft");
        assert.equal(withdrawnCalls[0].id, "t1");
        assert.equal(withdrawnCalls[0].res.messageId, "msg-1");
        assert.deepEqual(withdrawnCalls[0].opts.fallbackDraft, fallbackDraft, "须把持久化兜底草稿作为 fallbackDraft 传入");
      },
      { globals: { document: pDoc, window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true }, CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } }, matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), location: new URL("http://127.0.0.1:45222/"), history: { state: null, pushState: noop, replaceState: noop }, localStorage: { getItem: () => null, setItem: noop, removeItem: noop }, sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop } } }
    );
  }

  // 3.3 prosemirror-prompt.js keydown + beforeinput 防双触发保护 + composer-editor-bindings.js 弹窗开启时 ArrowUp 不穿透取回队列
  {
    const pmDoc = createMockDocument();
    const pmPromptEl = createFakeElement("div", "prompt-editor", "", pmDoc);
    pmDoc.body.append(pmPromptEl);
    let capturedViewProps = null;
    let emptyUndoHits = 0;
    const realPm = await import("../../assets/harness/vendor/prosemirror.esm.js");
    await withHarnessMocks(
      {
        "vendor/prosemirror.esm.js": {
          ...realPm,
          undo: () => false,
          redo: () => false,
          EditorView: class FakeEditorView {
            constructor(_mount, props) {
              capturedViewProps = props;
              this.state = props.state;
              this.dom = createFakeElement("div", "ProseMirror", "", pmDoc);
              this.composing = false;
              this.hasFocus = () => true;
            }
            dispatch(tr) { this.state = this.state.apply(tr); }
            updateState(next) { this.state = next; }
            setProps() {}
            focus() {}
            destroy() {}
          },
        },
        "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      },
      async loader => {
        const pmMod = await loader.importModule("features/composer/prosemirror-prompt.js");
        const realDateNow = Date.now;
        let fakeNow = 20_000;
        Date.now = () => fakeNow;
        try {
          pmMod.mountProseMirrorPrompt(pmPromptEl, { onUndoAtEmptyHistory: () => { emptyUndoHits += 1; } });
          const fakeView = { state: capturedViewProps.state, dispatch: noop, composing: false };
          capturedViewProps.handleDOMEvents.keydown(fakeView, {
            key: "z", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, preventDefault: noop,
          });
          // 紧随 keydown（<80ms）的 beforeinput(historyUndo) 必须被 suppressBeforeInputHistoryUntil 抑制，避免双触发
          fakeNow += 20;
          capturedViewProps.handleDOMEvents.beforeinput(fakeView, {
            inputType: "historyUndo", isComposing: false, preventDefault: noop,
          });
          assert.equal(emptyUndoHits, 1, "keydown 与紧随的 beforeinput 必须受防双触发保护只触发 1 次");
          pmMod.destroyProseMirrorPrompt(pmPromptEl);
        } finally {
          Date.now = realDateNow;
        }
      },
      { globals: { document: pmDoc, window: { addEventListener: noop, removeEventListener: noop } } }
    );

    // 打开弹窗时按 ArrowUp 不得穿透取回队列
    const bDoc = createMockDocument();
    const bEl = (t, c = "", tx = "") => createFakeElement(t, c, tx, bDoc);
    let arrowUpHits = 0;
    let capturedHooks = null;
    await withHarnessMocks(
      {
        "attachments.js": { ...(await import("../../assets/harness/attachments.js")) },
        "platform.js": platformMock,
        "ui/clipboard.js": { ...(await import("../../assets/harness/ui/clipboard.js")), copyRichContent: async () => true, copyText: async () => true },
        "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
        "ui/popup.js": { ...popupNoopMock, activePopup: { id: "open-menu" } },
        "features/approval-deck.js": { expandComposerForApprovalEditing: noop },
        "features/messages/message-edit.js": { editingMessage: null },
        "features/queue/queued-edit.js": {
          maybeEditLastQueuedMessageFromKeydown: () => { arrowUpHits += 1; return true; },
          undoQueuedMessageEdit: asyncNoop,
        },
        "features/shell-state.js": { ...(await import("../../assets/harness/features/shell-state.js")), sessionTools: null },
        "features/composer/prompt-edit-history.js": { configurePromptEditor: (_p, hooks) => { capturedHooks = hooks?.pmHooks || hooks; return noop; } },
        "features/composer/prompt-editor.js": {
          composerPrompt: () => "", focusPromptEditor: noop, pastePmCodexSkills: noop, pastePmInlineMentions: noop,
          promptPlainText: () => "", promptSelection: () => ({ start: 0, end: 0 }), removePmInlineQuoteById: noop,
          resolvePromptSelectionRange: () => null, serializePromptSelectionForClipboard: () => null,
          skillIdentity: s => s?.name || "", syncSelectedSkillsFromPrompt: noop,
        },
        "features/composer/new-chat.js": { changeCreationBackend: noop, changeCreationProject: noop },
        "features/composer/permissions.js": { changeComposerPermissions: noop, loadInstancePermissionCatalog: asyncNoop },
        "features/composer/skill-catalog.js": { globalSkillChoices: [], skillCatalogs: new Map(), skillChoices: [] },
        "features/composer/warm.js": { warmSessionOnInput: noop },
        "features/quotes/render.js": { openQuotePreviewPopover: noop },
        "features/quotes/toolbar.js": { syncMobileQuoteDock: noop },
        "features/composer/composer-view-model.js": { SILENT_KEY_BLOCKED_STATES: new Set() },
      },
      async loader => {
        const { bindComposerEditor } = await loader.importModule("features/composer/composer-editor-bindings.js");
        const ac = new AbortController();
        bindComposerEditor({
          pane: { id: "main-pane", mode: "main", primaryMain: true, visible: true, state: { thread: { id: "t1" } } },
          capabilities: { queuedEdit: true, writable: true },
          options: {},
          refs: {
            form: bEl("form"), prompt: bEl("div"), permissionsBtn: null, backendSelect: null, projectSelect: null,
            sendBtn: bEl("button"), skillMenu: Object.assign(bEl("div"), { hidden: true }),
            fileMentionMenu: Object.assign(bEl("div"), { hidden: true }),
            modelMenu: Object.assign(bEl("div"), { hidden: true }),
          },
          state: { selectedSkills: [], selectedFileMentions: [], selectedInlineQuotes: [], quotedReferences: [] },
          attachments: { addFiles: asyncNoop, addImages: asyncNoop, handleLocalPasteShortcut: () => false },
          menuController: {
            handleKeydown: () => false, handleSlashKeydown: () => false, handleFileMentionKeydown: () => false,
            updateSkillMenu: noop, updateFileMentionMenu: noop,
            cancelComposedSlashSelection: noop, cancelComposedAtSelection: noop,
            finishComposedSlashSelection: () => false, finishComposedAtSelection: () => false,
          },
          sendController: { rememberDraft: noop, sendMessage: asyncNoop, activeQuoteConflict: () => "", resolveSubmitBlockState: () => ({ blockedBy: "ready" }) },
          lifecycleAbort: ac,
          isDisposed: () => false, isReadOnly: () => false, isPromptReadOnly: () => false,
          isCreating: () => false, getThreadId: () => "t1", activeThread: () => ({ id: "t1" }),
          activePaneBackend: () => "codex", activePaneInstanceId: () => "codex:local",
          getOwnerScope: () => "d1", getDraftKey: () => "t1",
          currentSendShortcutMode: () => "enter", updateSessionComposer: noop, syncQuotesBar: noop,
        });
        capturedHooks.onKeydown({}, { key: "ArrowUp", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, preventDefault: noop });
        assert.equal(arrowUpHits, 0, "打开弹窗（activePopup 非空）时按 ArrowUp 不得穿透取回队列");
        ac.abort();
      },
      { globals: { document: bDoc, window: { addEventListener: noop, removeEventListener: noop } } }
    );
  }

  // 3.4 queued-edit-recovery.js: 恢复控件须按目标会话能力 queueCapability("queueEditRecovery", threadId, threadObj) 判定
  {
    const qDoc = createMockDocument();
    const qEl = (t, c = "", tx = "") => createFakeElement(t, c, tx, qDoc);
    const capCalls = [];
    let allowRecovery = false;
    await withHarnessMocks(
      {
        "ui/button.js": { applyButton: b => b, createButton: opts => qEl("button", "ui-button", opts?.label || ""), setButtonLoading: noop },
        "ui/clipboard.js": { ...(await import("../../assets/harness/ui/clipboard.js")), copyText: async () => true },
        "ui/dom.js": { $: () => null, element: qEl, button: createFakeButton },
        "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
        "core/pane-registry.js": createPaneRegistryMock(),
        "features/session/capabilities.js": createCapabilitiesMock({
          backendConnected: () => true,
          queueCapability: (name, tid, tobj) => { capCalls.push({ name, tid, tobj }); return allowRecovery; },
          threadReadOnly: () => false,
        }),
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(n => [n, asyncNoop])));
        const stateMod = await loader.importModule("core/state.js");
        stateMod.setSession({
          device: { id: "d1", createdAtMs: 1 }, readOnly: false,
          capabilities: { conversationNamingMessages: true, sharedSettings: true, promptOptimization: true, promptOptimizationSettings: true },
        });
        stateMod.setConnected(true);
        const recMod = await loader.importModule("features/queue/queued-edit-recovery.js");
        const sideThread = { id: "claude-side-1", backend: "claude" };
        const sidePane = { id: "side-1", primaryMain: false, state: { thread: sideThread } };

        const hostNo = qEl("div");
        allowRecovery = false;
        recMod.renderQueuedEditRecoveryControls(hostNo, "claude-side-1", "edit-1", sidePane);
        assert.deepEqual(capCalls.at(-1), { name: "queueEditRecovery", tid: "claude-side-1", tobj: sideThread }, "恢复控件须按目标会话能力判定");
        assert.ok(hostNo.querySelector(".queued-edit-recovery-text"), "不支持 queueEditRecovery 时须显示升级提示");

        const hostYes = qEl("div");
        allowRecovery = true;
        recMod.renderQueuedEditRecoveryControls(hostYes, "claude-side-1", "edit-1", sidePane);
        assert.ok(hostYes.querySelector(".queued-edit-recovery-actions"), "支持 queueEditRecovery 时须渲染恢复操作区");
      },
      { globals: { document: qDoc, window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true }, CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } }, matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), location: new URL("http://127.0.0.1:45222/"), history: { state: null, pushState: noop, replaceState: noop } } }
    );
  }
});


test("排队取回即普通草稿（深度审查回归）：定时首空格保留、纯芯片换行、混合 _order 编排、行内引用不误占上限与旧后端 MIME 兜底拦截", async () => {
  const prompt = { value: "", focus() {} };
  const stored = new Map();
  const calls = [], notices = [];
  let coreStateMod = null;
  const composerState = { selectedModel: "gpt-orig", selectedEffort: "high" };
  const receiptActivity = createLinkedReceiptActivity(() => coreStateMod);

  await withHarnessMocks(
    {
      "attachments.js": { attachmentsFromQueuedMessage: async msg => msg._mockAttachments || [] },
      "local-inputs.js": { isLocalInput: entry => entry?.kind === "file" || entry?.kind === "folder" },
      "ui/notice.js": { notice: (text, error) => notices.push({ text, error: !!error }) },
      "ui/popup.js": { closePopup: noop },
      "core/actions.js": {
        closeComposerMenus: noop,
        updateComposer: noop,
        mutate: async (action, payload, options) => {
          calls.push({ action, payload, options });
          return { ok: true, messageId: payload.messageId, queuedMessages: [], queuedEdits: [] };
        },
      },
      "core/pane-registry.js": {
        getConversationPanesForThread: () => [],
        getMainConversationPane: () => ({ threadId: "t1", applyQueueSnapshot: noop, reloadQueue: asyncNoop }),
        getMainPaneAttachments: () => ({ isLoading: () => false }),
        getMainPaneRef: key => (key === "prompt" ? prompt : null),
        readMainComposerState: () => ({}),
        readMainSessionState: () => ({
          selectedId: "t1", creating: false, selectionVersion: 1, queueVersion: 1,
          thread: { id: "t1", backend: "codex", queuedMessages: [], queuedEdits: [] },
        }),
      },
      "features/conversation/receipt-context.js": {
        captureReceiptOwner: payload => ({ payload }),
        ...receiptActivity,
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/composer/draft-restore.js": {
        restoreDraft: tid => { prompt.value = stored.get(tid)?.text || ""; },
      },
      "features/composer/file-mentions.js": { MAX_FILE_MENTIONS: 32, normalizeFileMentionEntry: v => v },
      "features/composer/input-content.js": {
        queuedMessageInputDraft: msg => ({
          text: msg.context?.composerDraft?.text ?? msg.text ?? "",
          skills: msg.context?.composerDraft?.skills || [],
          fileMentions: msg.context?.composerDraft?.fileMentions || [],
          inlineQuotes: msg.context?.composerDraft?.inlineQuotes || [],
          quotes: msg.context?.quotes || [],
        }),
      },
      "features/composer/drafts.js": {
        inputDraftEmpty: d => !d || (!String(d.text || "").trim() && !(d.skills?.length) && !(d.fileMentions?.length) && !(d.inlineQuotes?.length) && !(d.attachments?.length) && !(d.quotes?.length) && !d.goalMode && !d.scheduledAtMs),
        normalizeQueueInsertBeforeIds: v => (Array.isArray(v) ? v : []),
        persistQueuedEditDraft: noop,
        persistQueuedEdits: noop,
        recoveryGeneration: 1,
        snapshotDraft: () => ({
          text: prompt.value, skills: [], fileMentions: [], inlineQuotes: [],
          attachments: [],
          quotes: Array.from({ length: 5 }, (_, idx) => ({ id: `top-${idx}`, kind: "message", text: `q-${idx}` })),
          goalMode: null, scheduledAtMs: null,
        }),
        storedDraft: tid => stored.get(tid) || { text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null },
        storeDraft: (tid, draft) => stored.set(tid, structuredClone(draft)),
      },
      "features/composer/options-state.js": { setSelectedEffort: noop, setSelectedModel: noop },
      "features/composer/prompt-optimization-state.js": { cancelPromptOptimizationForScope: noop, promptOptimizationScopeKey: () => "" },
      "features/composer/prompt-editor.js": { composerPrompt: () => "", focusPromptEditor: noop, resizeComposerInput: noop, resizeEditorInput: noop },
      "features/conversation/pending-state.js": {
        pending: null,
        reportMutationError: error => notices.push({ text: error.message, error: true }),
        validQueuedImageSources: Array.isArray,
        validSkillSelection: Array.isArray,
      },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/quotes/model.js": { MAX_INLINE_QUOTES: 10, MAX_QUOTES: 5, normalizeInlineQuoteEntry: v => v },
      "features/queue/sent-display.js": { confirmedSendDisplayFor: () => false },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false,
        backendConnected: () => true,
        claudeThreadId: () => false,
        privateInputScope: s => s?.device?.id || "",
        threadReadOnly: () => false,
      },
      "features/session/instances.js": {
        activeInstanceId: () => "codex:local",
        conversationInstanceId: () => "codex:local",
        sessionInstanceEnabled: () => true,
      },
      "features/sidebar/deletion-state.js": deletionStateNoopMock,
    },
    async loader => {
      coreStateMod = await loader.importModule("core/state.js");
      coreStateMod.setConnected(true);
      coreStateMod.setBusy(false);
      coreStateMod.setStopping(false);
      coreStateMod.setSession({ device: { id: "dev-r" }, capabilities: { queuedWithdrawDraft: false } });
      const { mergeOrdinaryDrafts, beginQueuedMessageEdit } = await loader.importModule("features/queue/queued-edit.js");

      // 1) scheduledAtMs 首空格合并不得插入空行，纯芯片无正文合并必须保留换行，混合 _order 必须保证 base 在前
      const scheduledMerged = mergeOrdinaryDrafts(
        { text: " ", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: 1_800_000_000_000 },
        { text: "排队正文", skills: [{ name: "s", path: "/s", _offset: 0 }], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [] }
      );
      assert.equal(scheduledMerged.text, " 排队正文", "定时草稿仅有首空格占位时合并不得产生多余换行");
      assert.equal(scheduledMerged.skills[0]._offset, 1);

      const atomOnlyMerged = mergeOrdinaryDrafts(
        { text: "前文", skills: [], fileMentions: [], inlineQuotes: [{ id: "iq-base", _offset: 0 }], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null },
        { text: "", skills: [{ name: "inc", path: "/inc", _offset: 0, _order: 0 }], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [] }
      );
      assert.equal(atomOnlyMerged.text, "前文\n", "纯芯片无文本消息合入带文本草稿时须补分隔换行");
      assert.equal(atomOnlyMerged.skills[0]._offset, 3);

      const mixedOrderMerged = mergeOrdinaryDrafts(
        { text: "", skills: [], fileMentions: [], inlineQuotes: [{ id: "iq-base", _offset: 0 }], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null },
        { text: "", skills: [{ name: "inc", path: "/inc", _offset: 0, _order: 0 }], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [] }
      );
      assert.ok(mixedOrderMerged.inlineQuotes[0]._order < mixedOrderMerged.skills[0]._order,
        "即使 base 缺少 _order 且 kindOrder 更大，合并后仍须保持 base 在 incoming 之前");

      // 2) 5 条顶部引用 + 待取回消息仅含 1 条行内短引用时，不能因 queueMessageQuotes 混入而误超 MAX_QUOTES=5
      prompt.value = "已有草稿";
      const inlineQuoteMsg = {
        id: "q-inline-ok",
        text: "续写",
        context: {
          composerDraft: { text: "续写", skills: [], inlineQuotes: [{ id: "iq-1", kind: "message", text: "短引", _offset: 0 }] },
          quotes: [],
        },
        _mockAttachments: [],
      };
      assert.equal(await beginQueuedMessageEdit("t1", inlineQuoteMsg), true, "行内短引用不应误计入顶部引用上限");
      assert.ok(calls[0].options?.recoveryDraft, "removeQueued(returnDraft: true) 须传递 recoveryDraft 供断网恢复兜底");

      // 3) 旧后端 fallback 遇到 SVG 等不受支持的远端图片 MIME 时须明确报错阻断且不移除原队列项
      const svgMsg = {
        id: "q-svg-fail",
        text: "带不支持图",
        _mockAttachments: [{ kind: "remote", name: "vec.svg", url: "/api/images/abc", mime: "image/svg+xml" }],
      };
      const callsBeforeSvg = calls.length;
      assert.equal(await beginQueuedMessageEdit("t1", svgMsg), false);
      assert.equal(calls.length, callsBeforeSvg, "不受支持的 MIME 兜底必须阻断 removeQueued，绝不静默丢图");
      assert.match(notices.at(-1)?.text || "", /格式不支持/);
    },
    {
      globals: {
        document: createMockDocument(),
        fetch: async () => ({
          ok: true,
          headers: { get: name => (name.toLowerCase() === "content-type" ? "image/svg+xml" : "") },
          arrayBuffer: async () => new TextEncoder().encode("<svg/>").buffer,
        }),
      },
    }
  );
});


test("定时任务重设计（运行时）：筛选搜索、纯 Switch 过期引导、方案 B 二级表单页、6 模式计划与 5 次运行记录", async () => {
  const now = Date.now();
  const initialTasks = [
    {
      id: "task-cron",
      name: "工作日 CI 巡检",
      prompt: "检查昨晚全部流水线状态\n第二行详细排查失败日志\n" + "补充说明".repeat(45),
      backend: "codex",
      instanceId: "codex:local",
      model: "gpt-6.1-sol",
      reasoningEffort: "high",
      projectId: "proj-elves",
      schedule: { kind: "cron", cron: "30 9 * * 1-5", timezone: "Asia/Shanghai" },
      enabled: true,
      status: "active",
      nextRunAtMs: now + 3_600_000,
      lastRunAtMs: now - 1_800_000,
      lastRunStatus: "success",
      lastThreadId: "thread-ci-1",
      recentRuns: [
        { atMs: now - 1_800_000, source: "scheduled", status: "success", threadId: "thread-ci-1", error: null },
        { atMs: now - 86_400_000, source: "manual", status: "failed", threadId: "thread-ci-0", error: "上游超时" },
      ],
    },
    {
      id: "task-interval",
      name: "每 2 小时错误监控",
      prompt: "检查服务健康指标",
      backend: "claude",
      instanceId: "claude:wsl",
      model: "claude-sonnet",
      reasoningEffort: "medium",
      projectId: "proj-elves",
      schedule: { kind: "interval", startAtMs: now - 7_200_000, intervalMinutes: 120, timezone: "Asia/Shanghai" },
      enabled: true,
      status: "error",
      nextRunAtMs: now + 1_800_000,
      lastRunAtMs: now - 600_000,
      lastRunStatus: "failed",
      lastError: "接口响应 503",
      lastThreadId: "thread-mon-2",
      recentRuns: [],
    },
    {
      id: "task-expired-once",
      name: "昨日发布回顾",
      prompt: "整理昨日发版报告",
      backend: "codex",
      instanceId: "codex:local",
      model: "gpt-6.1-sol",
      reasoningEffort: "",
      projectId: null,
      schedule: { kind: "once", startAtMs: now - 3_600_000, timezone: "Asia/Shanghai" },
      enabled: false,
      status: "completed",
      nextRunAtMs: null,
      lastRunAtMs: now - 3_500_000,
      lastRunStatus: "success",
      lastThreadId: "thread-rel-3",
      recentRuns: [],
    },
  ];

  const apiCalls = [];
  const selectedThreads = [];
  let showedConversation = 0;
  const confirmResponses = [false, true];
  const localInputFormat = ts => {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  let currentTasks = initialTasks;
  const winListeners = new Map();
  let confirmCalls = 0;
  const doc = createMockDocument();
  const el = (tag, className = "", text = "") => createFakeElement(tag, className, text, doc);
  const btn = (text, label, action, className = "") => createFakeButton(text, label, action, className, doc);

  await withHarnessMocks(
    {
      "ui/datetime.js": {
        createDateTimePicker: ({ id }) => {
          const node = el("input", "ui-datetime");
          if (id) node.id = id;
          return node;
        },
        setDateTimeValue: (node, value) => { node.value = value; node.valueMs = Date.parse(value) || 0; },
        setDateTimeInvalid: (node, invalid) => { if (invalid) node.setAttribute("aria-invalid", "true"); else node.removeAttribute("aria-invalid"); },
        setDateTimePresets: noop,
        closeDateTimePicker: noop,
      },
      "ui/dialog.js": { confirmAction: async () => { confirmCalls += 1; return confirmResponses.shift() ?? true; } },
      "ui/dom.js": { element: el, button: btn, $: (sel, root = doc.body) => root?.querySelector?.(sel) ?? null },
      "ui/icons.js": { icon: n => el("span", "ui-icon", n) },
      "ui/notice.js": { notice: noop },
      "core/actions.js": { selectThread: id => selectedThreads.push(id) },
      "format.js": {
        formatDateTime: ts => (ts ? `T:${ts}` : "未安排"),
        formatDateTimeLocalInput: localInputFormat,
      },
      "platform.js": { isAndroidContainer: () => false },
      "features/main-navigation.js": {
        isElvesClient: () => true,
        showConversationPage: () => { showedConversation += 1; return true; },
      },
      "features/session/instances.js": {
        sessionInstanceEnabled: () => true,
        availableSessionInstances: () => [
          { id: "codex:local", backend: "codex", label: "Codex 本机", ready: true },
          { id: "claude:wsl", backend: "claude", label: "Claude WSL", ready: true },
        ],
      },
      "features/session/instance-catalog.js": { loadSessionInstances: asyncNoop },
      "features/session/thread-cache.js": { readCachedInstanceModels: () => null },
      "features/api.js": {
        api: async (path, payload) => {
          apiCalls.push({ path, payload });
          if (path === "/api/read/scheduledTasks") return { ok: true, tasks: currentTasks };
          if (path === "/api/read/models") {
            return {
              data: payload.instanceId === "claude:wsl"
                ? [{ id: "claude-sonnet", displayName: "Claude Sonnet", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }]
                : [{ id: "gpt-6.1-sol", displayName: "GPT 6.1 Sol", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
            };
          }
          if (path === "/api/read/scheduledTaskPreview") {
            return { ok: true, valid: true, timezone: "Asia/Shanghai", nextRunsMs: [now + 600_000, now + 1_200_000, now + 1_800_000] };
          }
          return { ok: true };
        },
      },
    },
    async loader => {
      const coreStateMod = await loader.importModule("core/state.js");
      coreStateMod.setSidebar({ projects: [{ id: "proj-elves", name: "Elves 仓库", roots: ["E:/code/Elves"] }] });
      const { mountScheduledTasksPage } = await loader.importModule("features/scheduled-tasks.js");

      const root = el("div");
      doc.body.append(root);
      const dispose = mountScheduledTasksPage(root);
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));

      // 1) 列表渲染 3 张卡片 + 状态分段过滤 + 无匹配清除筛选
      assert.equal(root.querySelectorAll(".scheduled-row").length, 3);
      const statusTabs = root.querySelectorAll(".ui-segmented-item");
      statusTabs.find(item => item.dataset.segmentedValue === "error").click();
      assert.equal(root.querySelectorAll(".scheduled-row").length, 1, "异常筛选应只保留 1 条异常任务");
      const searchEl = root.querySelector("#scheduled-search");
      searchEl.value = "不存在关键词";
      searchEl.dispatchEvent(new Event("input"));
      assert.ok(root.querySelector(".scheduled-no-results"), "筛选无结果时应展示无匹配状态块而非空列表");
      root.querySelector(".scheduled-no-results").querySelector("button").click();
      assert.equal(root.querySelectorAll(".scheduled-row").length, 3, "点击清除筛选应恢复全部任务");

      // 1.5) running -> active 状态转换时 is-pulse 必须被正确清理（不被 setBadgeVariant 永久残留）
      currentTasks = initialTasks.map((t, idx) => (idx === 0 ? { ...t, status: "running" } : t));
      for (const fn of winListeners.get("elves-scheduled-tasks-changed") || []) fn();
      await new Promise(resolve => setImmediate(resolve));
      const firstBadge = root.querySelectorAll(".scheduled-row")[0].querySelector(".scheduled-status-badge");
      assert.equal(firstBadge.classList.contains("is-pulse"), true, "执行中状态徽章应带脉动类");
      currentTasks = initialTasks;
      for (const fn of winListeners.get("elves-scheduled-tasks-changed") || []) fn();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(firstBadge.classList.contains("is-pulse"), false, "离开执行中状态后必须移除脉动类");

      // 2) 长提示词展开/收起 + 上次会话直达 + 按钮均使用合规 variant=text 而非不存在的 ghost
      const firstRow = root.querySelectorAll(".scheduled-row")[0];
      const promptToggle = firstRow.querySelector(".scheduled-prompt-toggle");
      assert.equal(promptToggle.hidden, false, "长多行提示词应提供展开按钮");
      promptToggle.click();
      assert.equal(firstRow.querySelector(".scheduled-row-prompt").classList.contains("is-expanded"), true);
      const sessionBtn = firstRow.querySelector(".scheduled-session-btn");
      assert.equal(sessionBtn.classList.contains("ui-button--text"), true, "上次会话按钮须使用合规 text 变体");
      sessionBtn.click();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(showedConversation, 1);
      assert.deepEqual(selectedThreads, ["thread-ci-1"]);

      // 3) 对已过期一次性任务点击 Switch 启用 -> 复位 Switch 并进入二级编辑页提示重设未来时间；
      //    且切到 interval 模式时绝不泄露原 once 的过去时间戳，面包屑 h2 不嵌套在 button 内
      root.scrollTop = 240;
      const expiredRow = root.querySelectorAll(".scheduled-row")[2];
      const expiredSwitch = expiredRow.querySelector(".scheduled-row-switch");
      expiredSwitch.checked = true;
      expiredSwitch.dispatchEvent(new Event("change"));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(expiredSwitch.checked, false, "过期一次性任务不得直接打开开关");
      assert.equal(root.querySelector(".scheduled-list-view").hidden, true, "方案 B 应隐藏列表页并进入二级表单页");
      assert.equal(root.querySelector(".scheduled-editor").hidden, false);
      assert.equal(root.scrollTop, 0, "进入二级表单页应滚回顶部");
      assert.equal(apiCalls.some(c => c.path === "/api/action/toggleScheduledTask"), false);
      assert.equal(
        root.querySelector(".scheduled-breadcrumb-back").contains(root.querySelector(".scheduled-breadcrumb-current")),
        false,
        "面包屑当前页 h2 不得嵌套在返回 button 内部"
      );
      const modeTabs = root.querySelector(".scheduled-mode-segmented").querySelectorAll(".ui-segmented-item");
      modeTabs.find(t => t.dataset.segmentedValue === "interval").click();
      await new Promise(resolve => setImmediate(resolve));
      const expiredToIntervalPreview = [...apiCalls].reverse().find(c => c.path === "/api/read/scheduledTaskPreview");
      assert.ok(expiredToIntervalPreview.payload.schedule.startAtMs > now, "过期 once 切 interval 不得偷换回旧 once 的过去时间戳");

      // 切回 once 保持未改动返回
      modeTabs.find(t => t.dataset.segmentedValue === "once").click();
      await new Promise(resolve => setImmediate(resolve));
      root.querySelector(".scheduled-breadcrumb-back").click();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(root.querySelector(".scheduled-list-view").hidden, false);
      assert.equal(root.scrollTop, 240, "返回列表应恢复原滚动位置");

      // 4) 编辑 Cron 任务回显工作日模式、切到 Cron 自动同步表达式 + 展示 2 条 recentRuns + 脏表单退出确认守卫
      firstRow.querySelectorAll("button").find(b => b.getAttribute("aria-label") === "编辑任务").click();
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(modeTabs.find(t => t.dataset.segmentedValue === "weekday").getAttribute("aria-selected"), "true", "30 9 * * 1-5 应回显为工作日模式");
      assert.equal(root.querySelectorAll(".scheduled-history-row").length, 2, "编辑页左栏应展示历史运行记录");
      assert.equal(root.querySelectorAll(".scheduled-preview-run").length, 3, "计划预览盒应展示 3 次未来触发时刻");
      modeTabs.find(t => t.dataset.segmentedValue === "cron").click();
      assert.equal(root.querySelector("#scheduled-cron").value, "30 9 * * 1-5", "从工作日切到自定义 Cron 应自动同步等效表达式");
      modeTabs.find(t => t.dataset.segmentedValue === "weekday").click();

      // 触发脏状态：取消确认时留在编辑页，确认后允许离开
      const nameInput = root.querySelector("#scheduled-name");
      nameInput.value = "修改后的任务名";
      nameInput.dispatchEvent(new Event("input"));
      assert.equal(await dispose.confirmLeave(), false, "用户取消放弃更改时导航守卫应阻止离开");
      assert.equal(confirmCalls, 1);
      assert.equal(await dispose.confirmLeave(), true, "用户确认放弃更改时导航守卫应放行");
      root.querySelector(".scheduled-breadcrumb-back").click();
      await new Promise(resolve => setImmediate(resolve));

      // 5) 编辑自定义间隔任务不降级为 once，预览携带 taskId，保留原 startAtMs 锚点且显式清空 projectId 时传空串
      const intervalRow = root.querySelectorAll(".scheduled-row")[1];
      intervalRow.querySelectorAll("button").find(b => b.getAttribute("aria-label") === "编辑任务").click();
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(modeTabs.find(t => t.dataset.segmentedValue === "interval").getAttribute("aria-selected"), "true", "自定义 120 分钟间隔编辑时不得降级为 once");
      assert.equal(root.querySelector("#scheduled-interval-value").value, "2");
      assert.equal(root.querySelector("#scheduled-interval-unit").value, "hours");
      const intervalPreviewCall = [...apiCalls].reverse().find(c => c.path === "/api/read/scheduledTaskPreview");
      assert.equal(intervalPreviewCall.payload.taskId, "task-interval", "编辑态计划预览须携带 taskId 以复用既有任务锚点校验");
      root.querySelector("#scheduled-project").value = "";
      root.querySelector(".scheduled-editor-actions").querySelector(".primary-button").click();
      await new Promise(resolve => setImmediate(resolve));
      const updateCall = apiCalls.find(c => c.path === "/api/action/updateScheduledTask");
      assert.ok(updateCall, "编辑间隔任务应成功提交 updateScheduledTask");
      assert.equal(updateCall.payload.task.projectId, "", "切换回独立工作区应显式传空串清空 projectId");
      assert.equal(updateCall.payload.task.schedule.kind, "interval");
      assert.equal(updateCall.payload.task.schedule.intervalMinutes, 120);
      assert.equal(updateCall.payload.task.schedule.startAtMs, initialTasks[1].schedule.startAtMs, "未改首次执行时间时应保留原历史锚点");
      dispose();
    },
    {
      globals: {
        document: doc,
        window: {
          innerWidth: 1280,
          innerHeight: 800,
          addEventListener: (k, fn) => { if (!winListeners.has(k)) winListeners.set(k, new Set()); winListeners.get(k).add(fn); },
          removeEventListener: (k, fn) => winListeners.get(k)?.delete(fn),
        },
      },
    }
  );

  // 6) CSS 契约：不再使用 order:-1 或 #scheduled-model 240px，且使用复合选择器避免被后置 .ui-* 覆盖
  const sheet = loadHarnessCss();
  assert.equal(sheet.hasAnyDeclaration(".scheduled-editor", "order", "-1"), false, "二级表单页不再使用 order:-1 列表上方挤压布局");
  assert.equal(sheet.getDeclarationEntries("#scheduled-model").some(d => /240/.test(d.value)), false, "执行目标 2×2 网格不再保留割裂的 240px 模型定宽");
  assert.equal(sheet.hasDeclaration(".ui-segmented.scheduled-mode-segmented", "display", "grid"), true, "6 模式分段须提升特指度覆盖后置 .ui-segmented");
  assert.equal(sheet.hasDeclaration(".ui-input.scheduled-cron-input", "font-family", /^ui-monospace\b/), true, "Cron 输入框须提升特指度保留等宽字体");
  assert.equal(sheet.hasDeclaration(".text-button.scheduled-prompt-toggle", "padding", "0"), true, "展开提示按钮须提升特指度对齐左侧正文");
  assert.equal(sheet.hasDeclaration(".ui-button.scheduled-retry-btn", "color", "var(--danger)"), true, "错误重试按钮须保留危险语义色");

  // 7) main-navigation.js 确认弹窗重入：挂起确认期间再次切页仅更新目标且不破坏原弹窗确认
  let resolveLeave;
  let leaveCalls = 0;
  const media = { matches: false, addEventListener: noop, removeEventListener: noop };
  const navDoc = createMockDocument();
  const navEl = (tag, className = "", text = "") => createFakeElement(tag, className, text, navDoc);
  const navBtn = (text, label, action, className = "") => createFakeButton(text, label, action, className, navDoc);
  const host = navEl("div");
  const ws = navEl("div"); ws.id = "workspace";
  const sidebarEl = navEl("aside"); sidebarEl.id = "session-sidebar"; ws.append(sidebarEl);
  host.append(ws);
  navDoc.body.append(host);

  await withHarnessMocks(
    {
      "diagnostics.js": {
        diagnosticLocation: () => "",
        recordDiagnostic: noop,
        setDiagnosticSink: noop,
        newDiagnosticRequestId: () => "diag-1",
        traceDiagnosticRequest: asyncNoop,
        exportAndroidDiagnostics: asyncNoop,
        sendAndroidDiagnostics: asyncNoop,
        receiveDiagnosticRequest: noop,
        configureAndroidDiagnostics: noop,
      },
      "platform.js": { isAndroidContainer: () => false },
      "ui/dom.js": { element: navEl, button: navBtn, $: () => null },
      "ui/icons.js": { icon: n => navEl("span", "ui-icon", n) },
      "ui/popup.js": { closePopup: noop, openPopup: noop, togglePopup: noop },
      "core/lazy-page.js": {
        loadDeferredModule: async () => ({ mountDesktopUpdateControl: () => noop }),
      },
      "features/approval-deck.js": {
        cancelAllQuestionAutoAdvance: noop,
        closeAllApprovalDeckOverlays: noop,
        restoreAllComposerFocusApprovalDecks: noop,
      },
    },
    async loader => {
      const coreStateMod = await loader.importModule("core/state.js");
      coreStateMod.setSession({ transport: "desktop", capabilities: { desktopRemoteAccess: true } });
      const { mountMainNavigation, disposeMainNavigation } = await loader.importModule("features/main-navigation.js");
      const navWithGuard = mountMainNavigation({
        workspace: ws,
        openSettings: () => noop,
        openRemoteAccess: () => noop,
        openScheduledTasks: () => {
          const d = () => {};
          d.confirmLeave = () => {
            leaveCalls += 1;
            return new Promise(resolve => { resolveLeave = resolve; });
          };
          return d;
        },
        logout: noop,
      });
      navWithGuard.choose("scheduled");
      const p1 = navWithGuard.choose("settings");
      const p2 = navWithGuard.choose("remoteAccess");
      assert.equal(leaveCalls, 1, "挂起确认框期间重入 choose 不得重复弹出第二个确认框");
      assert.equal(p1, p2, "重入应复用同一挂起确认 Promise");
      resolveLeave(true);
      assert.equal(await p1, true);
      assert.equal(navWithGuard.remoteAccessPage.hidden, false, "确认后应切换到最后点击的目标页");
      disposeMainNavigation();
    },
    {
      globals: {
        document: navDoc,
        requestAnimationFrame: cb => cb(),
        matchMedia: () => media,
        __ELVES_CLIENT__: { open: noop },
      },
    }
  );
});


test("会话内容流光每行统一单波束（长行首尾呼应 + 短行最小间隔），且通用工具项原地复用节点不打断动画", async () => {
  // 1) CSS 单波束流光语义契约
  const sheet = loadHarnessCss();
  const shimmerProp = sheet.getProperties("--working-shimmer-progress")[0];
  assert.ok(shimmerProp, "必须声明可插值的 @property --working-shimmer-progress");
  assert.equal(shimmerProp.declarations.get("syntax"), '"<number>"');
  assert.equal(shimmerProp.declarations.get("inherits"), "false");
  assert.equal(shimmerProp.declarations.get("initial-value"), "0");

  const workingLabelDecls = sheet.getDeclarations(".working-label", { media: null });
  assert.ok(workingLabelDecls.size > 0, "应存在基础 .working-label 规则");
  assert.equal(workingLabelDecls.get("--working-shimmer-beam"), "11em", "固定流光波束宽应为 11em");
  assert.equal(workingLabelDecls.get("--working-shimmer-min-cycle"), "40em", "短行最小周期应为 40em 以保证休止间隔");
  assert.match(workingLabelDecls.get("--working-shimmer-peak") || "", /var\(--accent-text,\s*var\(--accent\)\)/, "波峰微光必须混入经明暗校正的 --accent-text");
  assert.match(workingLabelDecls.get("--working-shimmer-soft") || "", /var\(--accent-text,\s*var\(--accent\)\)/, "边缘柔光必须混入经明暗校正的 --accent-text 以免暗晕");
  assert.equal(workingLabelDecls.get("background-color"), "var(--muted)");
  assert.match(workingLabelDecls.get("--working-shimmer-wave") || "", /^linear-gradient\(102deg,\s*transparent 0%,.*var\(--working-shimmer-peak\).*,\s*transparent 100%\)$/);
  assert.match(workingLabelDecls.get("background-image") || "", /^var\(--working-shimmer-wave\),\s*var\(--working-shimmer-wave\)$/);
  assert.match(workingLabelDecls.get("background-size") || "", /^var\(--working-shimmer-beam\) 100%,\s*var\(--working-shimmer-beam\) 100%$/);
  assert.match(workingLabelDecls.get("background-repeat") || "", /^no-repeat,\s*no-repeat$/, "禁止 repeat-x 以杜绝长行同行出现多个流光");
  assert.match(
    workingLabelDecls.get("background-position") || "",
    /^calc\(var\(--working-shimmer-progress\) \* max\(100% \+ var\(--working-shimmer-beam\),\s*var\(--working-shimmer-min-cycle\)\) - var\(--working-shimmer-beam\)\) 0,\s*calc\(\(var\(--working-shimmer-progress\) \+ 1\) \* max\(100% \+ var\(--working-shimmer-beam\),\s*var\(--working-shimmer-min-cycle\)\) - var\(--working-shimmer-beam\)\) 0$/
  );
  assert.equal(workingLabelDecls.get("background-clip"), "text");
  assert.equal(workingLabelDecls.get("-webkit-background-clip"), "text");
  assert.equal(workingLabelDecls.get("color"), "var(--muted)", "保持可读 color 以防 WebKit 下 text-overflow:ellipsis 省略号隐形");
  assert.equal(workingLabelDecls.get("-webkit-text-fill-color"), "transparent");
  assert.equal(workingLabelDecls.get("animation"), "working-shimmer 2.5s linear infinite");

  assert.equal(sheet.hasDeclaration(".working-label::selection", "-webkit-text-fill-color", "var(--selection-text)"), true);
  assert.equal(sheet.hasDeclaration(".working-label *::selection", "-webkit-text-fill-color", "var(--selection-text)"), true);

  const workingShimmerKf = sheet.getKeyframes("working-shimmer")[0];
  assert.ok(workingShimmerKf, "必须定义 @keyframes working-shimmer");
  const shimmerFrom = workingShimmerKf.steps.find(step => step.keys.includes("from") || step.keys.includes("0%"));
  const shimmerTo = workingShimmerKf.steps.find(step => step.keys.includes("to") || step.keys.includes("100%"));
  assert.ok(shimmerFrom?.declarations.some(d => d.prop === "--working-shimmer-progress" && d.value === "0"));
  assert.ok(shimmerTo?.declarations.some(d => d.prop === "--working-shimmer-progress" && d.value === "1"));

  const systemDarkDecls = sheet.getDeclarations(":root:not([data-theme=light]) .working-label", { media: "prefers-color-scheme: dark" });
  const explicitDarkDecls = sheet.getDeclarations(":root[data-theme=dark] .working-label", { media: null });
  for (const [label, decls] of [["系统暗色媒体查询", systemDarkDecls], ["显式暗色主题", explicitDarkDecls]]) {
    assert.ok(decls.size > 0, `${label} 必须定义暗色 .working-label 色标`);
    assert.match(decls.get("--working-shimmer-peak") || "", /#fff.*var\(--accent-text,\s*var\(--accent\)\)/, `${label} 波峰须混入 #fff 与 --accent-text`);
    assert.match(decls.get("--working-shimmer-soft") || "", /var\(--accent-text,\s*var\(--accent\)\)/, `${label} 边缘柔光须使用 --accent-text`);
  }

  const reducedMotion = { media: "prefers-reduced-motion: reduce" };
  const reducedBaseDecls = sheet.getDeclarations(".working-label", reducedMotion);
  assert.equal(reducedBaseDecls.get("background"), "none");
  assert.equal(reducedBaseDecls.get("background-clip"), "border-box");
  assert.equal(reducedBaseDecls.get("-webkit-background-clip"), "border-box");
  assert.equal(reducedBaseDecls.get("color"), "var(--muted)");
  assert.equal(reducedBaseDecls.get("-webkit-text-fill-color"), "currentColor");
  assert.equal(reducedBaseDecls.get("animation"), "none");
  assert.equal(sheet.hasDeclaration(".command-group-title.working-label", "color", "var(--muted)", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".command-group-title.working-label", "-webkit-text-fill-color", "transparent", { media: null }), true);
  const reducedTitleDecls = sheet.getDeclarations(".command-group-title.working-label", reducedMotion);
  assert.equal(reducedTitleDecls.get("color"), "inherit", "减少动态效果下命令组标题应恢复 color:inherit 保留 hover 反馈");
  assert.equal(reducedTitleDecls.get("-webkit-text-fill-color"), "currentColor");

  // 2) 运行时验证 items.js 通用工具项原地复用、图标切换兜底、展开态 .tool-body 顺序及跨类型清理
  const makeEl = (tag, className = "", text = "") => {
    const node = createFakeElement(tag, className, text);
    node.isConnected = true;
    return node;
  };
  const toolOutputCalls = [];
  await withHarnessMocks(
    {
      "attachments.js": { bindMessageVideos: noop, renderMessageFileAttachment: noop, videoPreviewMarkup: () => "" },
      "channels.js": channelsMock,
      "markdown.js": { stripGoalSentinelForDisplay: s => s },
      "ui/dom.js": { element: makeEl, button: createFakeButton, $: () => null },
      "ui/icons.js": createIconsMock(name => makeEl("span", "ui-icon", name)),
      "core/actions.js": { messageEditor: () => null },
      "core/pane-registry.js": createPaneRegistryMock({ readMainSessionState: () => ({ selectedId: "t1", thread: null }) }),
      "features/composer/file-mentions.js": { isMentionOwnedByInlineFileMentions: () => false },
      "features/conversation/stream-pacer.js": { syncStreamText: (_k, t) => ({ text: t, streaming: false, active: false }) },
      "features/conversation/transcript-events.js": { transcriptEventTypes: new Set() },
      "features/conversation/turn-error.js": { appendLinkedText: noop, renderActivityErrorItem: noop },
      "features/quotes/model.js": { isMentionOwnedByWorkspaceQuotes: () => false, splitQuotesByPlacement: () => ({ top: [], inline: [] }) },
      "features/quotes/render.js": { renderMessageQuotesBar: () => null },
      "features/messages/item-presentation.js": {
        genericToolPresentation: item => ({
          icon: item.tool === "search" ? "globe" : "tools",
          description: item.desc || "正在调用工具",
        }),
        reconcileChildren: noop,
        renderTranscriptEvent: noop,
      },
      "features/messages/media.js": { messageImage: noop, renderImageViewItem: noop, setMarkdown: noop },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/messages/question-reply.js": {
        claudeQuestionReplies: () => null,
        renderClaudeQuestionReply: noop,
        renderQuestionReplyPairs: noop,
      },
      "features/messages/subagents.js": { isSubagentItem: () => false, renderSubagentItem: noop },
      "features/messages/tool-info.js": { commandText: item => item.command || "", renderSkillReadItem: noop, skillReadInfo: () => null },
      "features/messages/tool-output.js": {
        renderToolOutput(details, item) {
          toolOutputCalls.push(item.desc || item.command || item.id);
          details.querySelector(".tool-body")?.remove();
          if (details.open) details.append(makeEl("div", "tool-body", item.output || item.desc || ""));
        },
      },
      "features/messages/user-content.js": { textContent: () => "", userDisplayContent: () => ({}), userMessageSkillOptions: () => [] },
    },
    async loader => {
      const { renderItem } = await loader.importModule("features/messages/items.js");

      // 首次渲染进行中通用工具项（参数顺序：item, previous, inActivity, running）
      const details = renderItem({ id: "tool-1", type: "dynamicToolCall", tool: "read", status: "inProgress", desc: "正在读取文件 A", output: "out-1" }, null, true, true);
      assert.equal(details.replaceChildrenCount, 1);
      const firstSummary = details.children[0];
      const firstDesc = firstSummary.children[1];
      assert.equal(firstDesc.className, "tool-description working-label");
      assert.equal(firstDesc.textContent, "正在读取文件 A");
      assert.equal(firstSummary.title || "", "", "通用工具折叠行不再设置原生 title，避免悬停弹出默认提示框");
      assert.equal(firstSummary.getAttribute("aria-label"), "正在读取文件 A，执行中");
      assert.equal(details.getAttribute("aria-busy"), "true");

      // 展开 details 后高频增量更新 + 运行中动态切换工具图标：
      // 须原地复用 summary 与 description（不触发 details.replaceChildren），[summary, .tool-body] 顺序稳定且无旧 .tool-body 残留
      details.open = true;
      details.ontoggle();
      assert.equal(details.children.length, 2);
      assert.equal(details.children[1].textContent, "out-1");

      renderItem({ id: "tool-1", type: "dynamicToolCall", tool: "search", status: "inProgress", desc: "正在搜索符号 B", output: "out-2" }, details, true, true);
      assert.equal(details.replaceChildrenCount, 1, "高频更新进行中通用工具项不得重新 replaceChildren 打断流光动画");
      assert.strictEqual(details.children[0], firstSummary);
      assert.strictEqual(details.children[0].children[0].textContent, "globe", "运行中切换工具图标须原地替换为新图标");
      assert.strictEqual(details.children[0].children[1], firstDesc);
      assert.equal(firstDesc.textContent, "正在搜索符号 B");
      assert.equal(firstDesc.className, "tool-description working-label");
      assert.equal(details.children.length, 2, "展开态仅保留一份最新 .tool-body，无旧节点残留");
      assert.equal(details.children[1].className, "tool-body");
      assert.equal(details.children[1].textContent, "out-2");
      // 验证 ontoggle 绑定到最新 item
      details.ontoggle();
      assert.equal(toolOutputCalls.at(-1), "正在搜索符号 B");

      // 图标节点脱离父级或缺失 replaceWith 时，安全回落 summary.replaceChildren 仍不重建 details 与 description
      details.genericToolView.visual.parentElement = null;
      renderItem({ id: "tool-1", type: "dynamicToolCall", tool: "read", status: "failed", desc: "读取文件失败" }, details, true, false);
      assert.equal(details.replaceChildrenCount, 1);
      assert.strictEqual(details.children[0].children[1], firstDesc);
      assert.equal(firstDesc.className, "tool-description");
      assert.equal(details.children[0].children[0].textContent, "warning");
      assert.equal(details.children[0].children[2].textContent, "失败");
      assert.equal(firstSummary.getAttribute("aria-label"), "读取文件失败，失败");
      assert.equal(details.getAttribute("aria-busy"), "false");

      // 覆盖 interrupted / unknown / completed（清空 state）终态
      renderItem({ id: "tool-1", type: "dynamicToolCall", tool: "read", status: "interrupted", desc: "读取已中断" }, details, true, false);
      assert.equal(details.children[0].children[0].textContent, "stop");
      assert.equal(details.children[0].children[2].textContent, "已中断");
      assert.equal(firstSummary.getAttribute("aria-label"), "读取已中断，已中断");

      renderItem({ id: "tool-1", type: "dynamicToolCall", tool: "read", status: "unknown", desc: "状态待核对" }, details, true, true);
      assert.equal(firstDesc.className, "tool-description", "unknown 状态不展示进行中流光");
      assert.equal(details.children[0].children[2].textContent, "状态未知");
      assert.equal(details.getAttribute("aria-busy"), "false");

      renderItem({ id: "tool-1", type: "dynamicToolCall", tool: "read", status: "completed", desc: "已读取文件 A" }, details, true, false);
      assert.equal(details.children[0].children[2].textContent, "", "completed 终态须清空状态副标签");
      assert.equal(firstSummary.getAttribute("aria-label"), "已读取文件 A");
      assert.equal(firstSummary.title || "", "");

      // 首位节点非 view.summary 时（summaryAttached === false）必须安全重建
      details.children.unshift(makeEl("div", "stray"));
      renderItem({ id: "tool-1", type: "dynamicToolCall", tool: "read", status: "inProgress", desc: "恢复重建" }, details, true, true);
      assert.equal(details.replaceChildrenCount, 2, "首位节点异常时须重建 summary 恢复正确结构");
      assert.equal(details.children[0].tagName, "SUMMARY");
      assert.equal(details.getAttribute("aria-busy"), "true");

      // 跨类型从 genericTool 切至 commandExecution 再切回：清理 genericToolView 与 aria-busy
      renderItem({ id: "tool-1", type: "commandExecution", status: "completed", command: "ls -la" }, details, true, false);
      assert.equal(details.genericToolView, null);
      assert.equal(details.getAttribute("aria-busy"), null, "跨类型切换为非 genericTool 时不得残留 aria-busy");
      renderItem({ id: "tool-1", type: "mcpToolCall", tool: "read", status: "inProgress", desc: "切回通用工具" }, details, true, true);
      assert.ok(details.genericToolView);
      assert.equal(details.children[0].children[1].className, "tool-description working-label");
    }
  );
});


test("流式输出优化（阶段 2）：StreamTextPacer 自适应匀吐、代理对保护、8 帧快排、切回/切标签不重播与清理", async () => {
  const {
    clearStreamPacer, dropStreamPacerKey, flushStreamPacer, pruneStreamPacer,
    seedStreamPacerFromTurns, setStreamPacerTickHandler,
    stepStreamPacerForTest, streamPacerRenderState, syncStreamText,
  } = await import("../../assets/harness/features/conversation/stream-pacer.js");

  const prevMatchMedia = globalThis.matchMedia;
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  let reduced = false;
  let ticks = 0;
  let lastDirtyKeys = null;
  globalThis.matchMedia = () => ({ matches: reduced, addEventListener() {}, removeEventListener() {} });
  globalThis.document = { hidden: false, addEventListener() {} };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  setStreamPacerTickHandler(keys => { ticks++; lastDirtyKeys = keys; });

  try {
    clearStreamPacer();
    // 1) 大突发块分帧平滑推进，且绝不劈裂 UTF-16 Emoji 代理对
    const burst = "你好世界🚀".repeat(25);
    const first = syncStreamText("t1:m1", burst, { running: true });
    assert.ok(first.text.length > 0 && first.text.length < burst.length, "大突发块首帧应只展示第一拍并排队匀吐");
    assert.equal(first.streaming, true);
    assert.equal(first.active, true);
    const lastCode = first.text.charCodeAt(first.text.length - 1);
    assert.ok(!(lastCode >= 0xd800 && lastCode <= 0xdbff), "切分游标不得停在 UTF-16 高代理项上");

    // 推进若干帧后逐渐追上全文
    let guard = 0;
    while (stepStreamPacerForTest(16.67) && guard++ < 60) {}
    assert.ok(ticks > 0);
    const caughtUp = syncStreamText("t1:m1", burst, { running: true });
    assert.equal(caughtUp.text, burst);

    // 2) 收到完成态时若尚有积压，在 <= 8 帧内快排收尾，最终退出流式态
    const more = burst + "收尾内容".repeat(40);
    syncStreamText("t1:m1", more, { running: true });
    const draining = syncStreamText("t1:m1", more, { running: false });
    assert.equal(draining.streaming, true);
    let drainFrames = 0;
    while (stepStreamPacerForTest(16.67) && drainFrames < 20) drainFrames++;
    assert.ok(drainFrames <= 8, `结束快排应在 <= 8 帧内完成，实际 ${drainFrames}`);
    const settled = syncStreamText("t1:m1", more, { running: false });
    assert.equal(settled.text, more);
    assert.equal(settled.streaming, false);
    assert.equal(streamPacerRenderState("t1:m1").displayedLength, -1);

    // 3) 切回已在后台流式输出的会话时，seedStreamPacerFromTurns 直接从当前全文起步，绝不重播打字机
    clearStreamPacer();
    const existingText = "后台已经累计了很长一段正文。".repeat(20);
    const restoredTurns = new Map([["t2", {
      id: "t2",
      status: "inProgress",
      items: [
        { id: "m2", type: "agentMessage", status: "inProgress", text: existingText },
        { id: "r2", type: "reasoning", status: "inProgress", content: ["折叠态思考不应预种入游标"] },
      ],
    }]]);
    seedStreamPacerFromTurns(restoredTurns);
    assert.equal(streamPacerRenderState("t2:r2").displayedLength, -1,
      "折叠态思考不得在 seedStreamPacerFromTurns 中预种入，避免后续展开 seedIfNew 失效");
    const afterReturn = syncStreamText("t2:m2", existingText, { running: true });
    assert.equal(afterReturn.text, existingText, "切回活跃会话不得从第 0 字重播打字机");
    assert.equal(afterReturn.active, false);
    // 切回后新到达的增量才做平滑推进
    const appended = existingText + "这是切回后新到的大段补充内容。".repeat(8);
    const afterDelta = syncStreamText("t2:m2", appended, { running: true });
    assert.ok(afterDelta.text.length >= existingText.length && afterDelta.text.length < appended.length);
    // 已展示前缀不变、未展示尾部发生等长修订时必须同步更新 targetText，并透传 dirtyKeys 给 onTick
    const shownLen = afterDelta.text.length;
    const sameLenRevised = afterDelta.text + "X".repeat(appended.length - shownLen);
    syncStreamText("t2:m2", sameLenRevised, { running: true });
    lastDirtyKeys = null;
    stepStreamPacerForTest(16.67);
    assert.deepEqual(lastDirtyKeys, ["t2:m2"], "stepFrame 应向 onTick 传递脏 key 列表以支持局部刷新快路径");
    assert.equal(flushStreamPacer(), true);
    assert.equal(syncStreamText("t2:m2", sameLenRevised, { running: true }).text, sameLenRevised,
      "未展示尾部发生等长修订时必须同步吐出修订后的新文本");

    // 5) 后台标签页（document.hidden = true）接收流式增量时保持游标同步，切回前台绝不从第 0 字重播
    clearStreamPacer();
    globalThis.document.hidden = true;
    const bgText = "后台标签页已经累计的流式内容。".repeat(15);
    const bgSnap = syncStreamText("t-bg:m1", bgText, { running: true });
    assert.equal(bgSnap.text, bgText);
    assert.equal(bgSnap.active, false);
    globalThis.document.hidden = false;
    const fgSame = syncStreamText("t-bg:m1", bgText, { running: true });
    assert.equal(fgSame.text, bgText, "后台切回前台时不得把已展示正文从第 0 字重播");
    const fgMore = bgText + "回到前台后的新一段增量内容。".repeat(8);
    const fgDelta = syncStreamText("t-bg:m1", fgMore, { running: true });
    assert.ok(fgDelta.text.length >= bgText.length && fgDelta.text.length < fgMore.length,
      "切回前台后仅对新增尾段平滑推进");

    // 6) dropStreamPacerKey 与 pruneStreamPacer 精准清理收起/过期的条目标记
    syncStreamText("t-keep:m1", "保留条目", { running: true });
    syncStreamText("t-drop:m2", "收起条目", { running: true });
    dropStreamPacerKey("t-drop:m2");
    assert.equal(streamPacerRenderState("t-drop:m2").displayedLength, -1);
    assert.ok(streamPacerRenderState("t-keep:m1").displayedLength >= 0);
    pruneStreamPacer(new Set(["t-keep:m1"]));
    assert.equal(streamPacerRenderState("t-bg:m1").displayedLength, -1);
    assert.ok(streamPacerRenderState("t-keep:m1").displayedLength >= 0);

    // 7) 系统开启 prefers-reduced-motion: reduce 时自动旁路直出
    clearStreamPacer();
    reduced = true;
    const direct = syncStreamText("t3:m3", burst, { running: true });
    assert.equal(direct.text, burst, "减少动态效果开启时必须零延迟直出全文");
    assert.equal(direct.active, false);
  } finally {
    clearStreamPacer();
    setStreamPacerTickHandler(null);
    globalThis.matchMedia = prevMatchMedia;
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});


test("流式输出优化（阶段 2）：CJK 友好 ** / *** / ~~ 扩展、L1 流式链接/星号稳定器与顶层分块等价性", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = { addEventListener() {}, querySelectorAll: () => [] };
  globalThis.window = { dispatchEvent() {}, addEventListener() {} };
  try {
    const { marked, Marked, Renderer } = await import("../../assets/harness/vendor/marked.esm.js");
    const { createMarkdownRenderer } = await import("../../assets/harness/markdown-renderer.js");
    const { stabilizeStreamingMarkdown } = await import("../../assets/harness/markdown.js");
    const mockPurify = () => ({ addHook() {}, sanitize: s => s });
    const { markdown, markdownBlocks } = createMarkdownRenderer({ marked, Marked, Renderer, createDOMPurify: mockPurify });

    // D6：8 类高频中文标点/行内代码/链接/符号相邻 ** 与 ~~ 全部正确渲染，且同句双组不反向加粗
    assert.equal(markdown("把**`650ms`**改为直推").trim(), "<p>把<strong><code>650ms</code></strong>改为直推</p>");
    assert.equal(markdown("参见**[DESIGN.md](https://example.com)**文档").trim(),
      '<p>参见<strong><a href="https://example.com/" target="_blank" rel="noopener noreferrer">DESIGN.md</a></strong>文档</p>');
    assert.equal(markdown("出现**“卡顿 → 整块跳出”**现象").trim(), "<p>出现<strong>“卡顿 → 整块跳出”</strong>现象</p>");
    assert.equal(markdown("包括**A（说明）**和**B：**结束").trim(), "<p>包括<strong>A（说明）</strong>和<strong>B：</strong>结束</p>");
    assert.equal(markdown("支持**100%**兼容，延迟**< 2ms**完成").trim(), "<p>支持<strong>100%</strong>兼容，延迟<strong>&lt; 2ms</strong>完成</p>");
    assert.equal(markdown("这是**(26.1120)**").trim(), "<p>这是<strong>(26.1120)</strong></p>");
    assert.equal(markdown("保留~~「旧方案」~~继续").trim(), "<p>保留<del>「旧方案」</del>继续</p>");
    assert.equal(markdown("这是***三重强调：***后续").trim(), "<p>这是<strong><em>三重强调：</em></strong>后续</p>");
    // 负向保护：不误伤纯英文数学、中文夹杂幂运算/解包调用、空格星号、行内代码与转义
    assert.equal(markdown("数学 x**(a+b)**y 保持原样").trim(), "<p>数学 x**(a+b)**y 保持原样</p>");
    assert.equal(markdown("计算 2**(n) 和 2**(m)").trim(), "<p>计算 2**(n) 和 2**(m)</p>");
    assert.equal(markdown("求x**(a+b)**的导数").trim(), "<p>求x**(a+b)**的导数</p>");
    assert.equal(markdown("调用 fn(**a) 和 fn(**b)").trim(), "<p>调用 fn(**a) 和 fn(**b)</p>");
    assert.equal(markdown("空格 2 ** 3 ** 4 保持原样").trim(), "<p>空格 2 ** 3 ** 4 保持原样</p>");
    assert.equal(markdown("代码 `**原样**` 保持").trim(), "<p>代码 <code>**原样**</code> 保持</p>");
    assert.equal(markdown("转义 \\*\\*“原样”\\*\\* 保持").trim(), "<p>转义 **“原样”** 保持</p>");
    assert.equal(markdown("把**`` `a` ``**改掉").trim(), "<p>把<strong><code>`a`</code></strong>改掉</p>");
    assert.equal(markdown("这是**“外层 **内层**”**结束").trim(),
      "<p>这是<strong>“外层 <strong>内层</strong>”</strong>结束</p>");
    // 第二轮审查静态边界：链接内星号、自动链接、标点后置嵌套强调与非 BMP 扩展 B 区汉字
    assert.equal(markdown("中文**[a**b](https://a.com)**").trim(),
      '<p>中文<strong><a href="https://a.com/" target="_blank" rel="noopener noreferrer">a**b</a></strong></p>');
    assert.equal(markdown("中文**<https://a.com/**>**").trim(),
      '<p>中文<strong><a href="https://a.com/**" target="_blank" rel="noopener noreferrer">https://a.com/**</a></strong></p>');
    assert.equal(markdown("测试**(**a**)**").trim(), "<p>测试<strong>(<strong>a</strong>)</strong></p>");
    assert.equal(markdown("𠀀**(a)**").trim(), "<p>𠀀<strong>(a)</strong></p>");

    // D5 = L1（Codex App 原版）：未闭合网页链接、相对路径、file:/// 路径与行内/行首图片在闭合前暂隐，闭合后放行
    assert.equal(stabilizeStreamingMarkdown("查看 [产品规范](https://github.com/junxin367/Elves/blob/main/DESIGN.md"), "查看 ");
    assert.equal(stabilizeStreamingMarkdown("查看 [产品规范](https://github.com/junxin367/Elves/blob/main/DESIGN.md)"),
      "查看 [产品规范](https://github.com/junxin367/Elves/blob/main/DESIGN.md)");
    assert.equal(stabilizeStreamingMarkdown("位于 [items.js](assets/harness/features/messages/items.js#L196"), "位于 ");
    assert.equal(stabilizeStreamingMarkdown("位于 [media.js](file:///E:/code/junes/github/CodexPlusPlus/assets/harness/features/messages/media.js#L192"), "位于 ");
    assert.equal(stabilizeStreamingMarkdown("图片\n![alt](https://example.com/a.png"), "图片\n");
    assert.equal(stabilizeStreamingMarkdown("图标 ![alt](https://example.com/a"), "图标 ");
    assert.equal(stabilizeStreamingMarkdown("图标 ![alt](https://example.com/a.png)"), "图标 ![alt](https://example.com/a.png)");
    // 行尾数组下标直放；独立 `[label]` 紧贴流式末尾时参考 Codex App vNuC 暂隐，防下一帧收到 `(` 时 2 行↔1 行回跳
    assert.equal(stabilizeStreamingMarkdown("参见 JSON[0]"), "参见 JSON[0]");
    assert.equal(stabilizeStreamingMarkdown("注意 [NOTE] 后续"), "注意 [NOTE] 后续");
    assert.equal(stabilizeStreamingMarkdown("查看 [产品规范]"), "查看 ");
    assert.equal(stabilizeStreamingMarkdown("查看 [产品规范] 继续"), "查看 [产品规范] 继续");
    assert.equal(stabilizeStreamingMarkdown("查看 [产品规范]("), "查看 ");
    assert.equal(stabilizeStreamingMarkdown("注意 \\` 符号，查看 [产品规范](https://example.com"), "注意 \\` 符号，查看 ",
      "同行转义反引号不得误开启行内代码并阻断未闭合链接暂隐");
    // 会话正文禁用 Setext 标题（lheading），避免流式段落后吐出 `-` / `---` 时被瞬间吞并成单行 <h2> 再裂开；
    // 独立 Markdown 文件预览（fileDocument: true）继续保留标准 Setext 标题。
    assert.doesNotMatch(markdown("说明段落\n---"), /<h2\b/, "会话正文不得把段落后紧跟的 --- 解析为 Setext h2");
    assert.match(markdown("说明段落\n---"), /<p>说明段落<\/p>[\s\S]*<hr\s*\/?>/);
    assert.match(markdown("文档标题\n===", [], { fileDocument: true }), /<h1\b[^>]*>文档标题<\/h1>/,
      "文件预览文档保留标准 Setext 标题");
    // 裸本地路径尾部不完整行号暂隐防微闪，但不误伤带协议的 HTTP URL
    assert.equal(stabilizeStreamingMarkdown("参见 assets/harness/features/messages/media.js#L"),
      "参见 assets/harness/features/messages/media.js");
    assert.equal(stabilizeStreamingMarkdown("参见 assets/harness/features/messages/media.js#L192"),
      "参见 assets/harness/features/messages/media.js#L192");
    assert.equal(stabilizeStreamingMarkdown("参见 https://example.com/foo/bar.js:"),
      "参见 https://example.com/foo/bar.js:");
    assert.equal(stabilizeStreamingMarkdown("参见 https://example.com/foo/bar.js#L"),
      "参见 https://example.com/foo/bar.js#L");
    // 流式未闭合 ** / ~~ 自动补全，同时严格避免把纯文字 **（Glob/幂运算/解包/列举/URL/缩进代码）误判为加粗
    assert.equal(markdown(stabilizeStreamingMarkdown("出现**“正在生成")).trim(), "<p>出现<strong>“正在生成</strong></p>");
    assert.equal(markdown(stabilizeStreamingMarkdown("请看 **粗体 *斜体*")).trim(), "<p>请看 <strong>粗体 <em>斜体</em></strong></p>");
    assert.equal(markdown(stabilizeStreamingMarkdown("请看 **粗体*")).trim(), "<p>请看 <strong>粗体</strong></p>");
    assert.equal(markdown(stabilizeStreamingMarkdown("数值 5** 和 **未闭合")).trim(), "<p>数值 5** 和 <strong>未闭合</strong></p>");
    assert.equal(stabilizeStreamingMarkdown("如 \\` 字符后 **未闭合"), "如 \\` 字符后 **未闭合**",
      "autoCloseLineDelimiter 不得将转义反引号误判为行内代码起点");
    assert.equal(stabilizeStreamingMarkdown("**未闭合 \\` 后半*"), "**未闭合 \\` 后半**",
      "countStandaloneSingleStars 不得将转义反引号误判为行内代码起点");
    assert.equal(stabilizeStreamingMarkdown("**bold \\*** and more"), "**bold \\*** and more",
      "转义 \\* 后紧跟的 ** 是有效闭合定界符，不得重复补全");
    assert.equal(stabilizeStreamingMarkdown("~~strike \\~~~ and more"), "~~strike \\~~~ and more",
      "转义 \\~ 后紧跟的 ~~ 是有效闭合定界符，不得重复补全");
    assert.equal(stabilizeStreamingMarkdown("**bold \\**more"), "**bold \\**more",
      "转义 \\* 后紧跟的未转义单 * 须计入单星奇偶，避免拆裂外层加粗");
    assert.equal(stabilizeStreamingMarkdown("**bold \\**"), "**bold \\***",
      "转义 \\* 后的末尾半星 * 须合并补单 * 而非追加 **");
    assert.equal(stabilizeStreamingMarkdown("**https://example.com/**"), "**https://example.com/**",
      "已打开 ** 时裸 URL 末尾的闭合 ** 不得被 URL 跳扫吞掉");
    assert.equal(stabilizeStreamingMarkdown("~~https://example.com/~~"), "~~https://example.com/~~",
      "已打开 ~~ 时裸 URL 末尾的闭合 ~~ 不得被 URL 跳扫吞掉");
    assert.equal(stabilizeStreamingMarkdown("**https://example.com** 说明"), "**https://example.com** 说明",
      "裸 URL 紧跟闭合 ** 后不得在行尾重复追加 **");
    assert.equal(stabilizeStreamingMarkdown("参考 https://example.com/foo，**未闭合"), "参考 https://example.com/foo，**未闭合**",
      "裸 URL 跳扫必须在中文全角标点前截止，不得吞掉后续未闭合 **");
    assert.equal(stabilizeStreamingMarkdown("注意孤立反引号 `\n\n请看 [产品规范](https://example.com"), "注意孤立反引号 `\n\n请看 ",
      "跨空行段落分隔须重置未闭合行内反引号状态，不得阻断后续段落的流式链接暂隐");
    assert.equal(stabilizeStreamingMarkdown("Error: unexpected ` token\n\n**正在生成"), "Error: unexpected ` token\n\n**正在生成**",
      "跨空行段落分隔须重置未闭合行内反引号状态，不得阻断后续段落的 ** 自动补全");
    for (const literalLine of [
      "读取 src/**/*.ts 文件",
      "匹配 **/*.js 目录",
      "检查 assets/**/media.js",
      "算力 10**6 次",
      "公式 a**2 + b",
      "x**(a+b)**2",
      "(a+b)**n",
      "调用 fn(**args)",
      "fn(a, **k",
      "fn(a, **kwargs)",
      "fn(a, **b)",
      "传入 **kwargs 参数",
      "中文：**kwargs",
      "中文：**kwargs_extra",
      "传入 **args_list",
      "int **ptr = NULL;",
      "char **argv",
      "void **pp = &p;",
      "中文：int **ptr = NULL;",
      "| 指针 | int **ptr |",
      "- int **ptr",
      "> int **ptr",
      "常见指针 **p、**q",
      "这里有 **ptr 和 *r",
      "约 ~~100",
      "中文~~100",
      "说明 **、~~ 等符号",
      "    const x = a**2",
      "参见 [glob](https://example.com/**)",
    ]) {
      assert.equal(stabilizeStreamingMarkdown(literalLine), literalLine, `流式稳定器不得补全纯文本星号/波浪线: ${literalLine}`);
      const rendered = markdown(stabilizeStreamingMarkdown(literalLine));
      assert.ok(!rendered.includes("<strong>") && !rendered.includes("<del>"),
        `纯文本星号/波浪线不得渲染为加粗或删除线: ${literalLine} => ${rendered}`);
    }
    assert.ok(!stabilizeStreamingMarkdown("中文**(a)***").includes("*****"), "末尾已有 *** 时不得拼接为 *****");
    assert.equal(stabilizeStreamingMarkdown("```js\nconst a = [1, 2"), "```js\nconst a = [1, 2");
    assert.equal(stabilizeStreamingMarkdown("多行 `code\narr[0"), "多行 `code\narr[0");
    assert.equal(stabilizeStreamingMarkdown("`multi-line\ncode [unclosed` and done"),
      "`multi-line\ncode [unclosed` and done", "跨行行内代码在末行闭合后不得误裁代码内部方括号");
    assert.equal(stabilizeStreamingMarkdown("``multi-line\n[a](b`` ok"),
      "``multi-line\n[a](b`` ok", "双反引号跨行代码在末行闭合后不得误裁");
    assert.equal(stabilizeStreamingMarkdown("- [x] 已完成任务"), "- [x] 已完成任务");
    assert.equal(stabilizeStreamingMarkdown("数组 items[0] 正常"), "数组 items[0] 正常");

    // 顶层分块解析器与整文解析完全等价（含引用式链接与跳过 def 空块）
    const doc = "第一段含 [参考][ref1]\n\n```js\nconst x = 1;\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n[ref1]: https://example.com";
    const blockPlan = markdownBlocks(doc);
    assert.equal(blockPlan.blocks.length, 3);
    assert.equal(blockPlan.blocks.map(b => b.renderHtml()).join("\n"), markdown(doc).trim().replace(/\n+/g, "\n"));
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});
