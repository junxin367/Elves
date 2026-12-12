import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "../harness-esm-loader.mjs";
import { messageActionState, renderMessageActions } from "../../assets/harness/features/messages/message-actions.js";
import {
  formatDateTime, formatExactTokenCount, formatQuotaResetCompact, formatQuotaResetDetailed, formatTokenCount
} from "../../assets/harness/format.js";

// ---- 公共基础设施（零 VM，纯 Node 22 原生 ESM Loader 夹具底座） ----

const RealDate = Date;
const noop = () => {};
const asyncNoop = async () => {};

const activeCleanups = [];
function registerCleanup(fn) {
  activeCleanups.push(fn);
  return fn;
}
afterEach(() => {
  while (activeCleanups.length) {
    const fn = activeCleanups.pop();
    try { fn(); } catch {}
  }
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

function createMemoryStorage(initial = {}) {
  const records = new Map(Object.entries(initial));
  return {
    records,
    get length() { return records.size; },
    key: index => [...records.keys()][index] ?? null,
    getItem: key => (records.has(key) ? records.get(key) : null),
    setItem: (key, value) => { records.set(String(key), String(value)); },
    removeItem: key => { records.delete(String(key)); },
    clear: () => { records.clear(); },
  };
}

function createOperationErrorState(error) {
  const state = error?.operationState || error?.approvalState;
  if (error?.outcomeUnknown === true) return state === "pending" ? "pending" : "unknown";
  if (error?.notSubmitted === true || error?.notSent === true || state === "failed") return "failed";
  if (state === "pending" || state === "unknown") return state;
  return Number.isInteger(error?.code) && error.code >= 400 && error.code < 500 && error.code !== 408 ? "failed" : "unknown";
}

function createReceiptResultState(receipt) {
  if (receipt?.result?.outcomeUnknown === true || receipt?.state === "failed" && receipt.result?.ok === true) return "unknown";
  return ["pending", "unknown", "failed", "completed"].includes(receipt?.state) ? receipt.state : "unknown";
}

function createApiMock(apiImpl = async () => ({})) {
  return {
    api: (...args) => apiImpl(...args),
    operationErrorState: createOperationErrorState,
    receiptResultState: createReceiptResultState,
    promoteReadPriority: noop,
    pendingApiRequests: new Set(),
    abortReadRequests: noop,
    readApi: (...args) => apiImpl(...args),
  };
}

function createStyleObj() {
  const props = new Map();
  return new Proxy({
    setProperty(k, v) { props.set(k, String(v)); },
    getPropertyValue(k) { return props.get(k) || ""; },
    removeProperty(k) { props.delete(k); },
  }, {
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  });
}

class FakeDomNode {
  constructor(tag = "div", className = "", text = "", ownerDoc = null) {
    this.tag = String(tag).toLowerCase();
    this.tagName = String(tag).toUpperCase();
    this.nodeType = this.tag === "#text" ? 3 : 1;
    this.ownerDocument = ownerDoc;
    this.className = String(className || "");
    this._ownText = text == null ? "" : String(text);
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = createStyleObj();
    this.listeners = new Map();
    this.id = "";
    this.title = "";
    this.value = "";
    this.type = "";
    this.name = "";
    this.placeholder = "";
    this.checked = false;
    this.indeterminate = false;
    this.disabled = false;
    this.hidden = false;
    this.open = false;
    this.returnValue = "";
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 400;
    this.clientWidth = 260;
    this.scrollWidth = 160;
    this.isConnected = this.tag === "body" || this.tag === "html" || this.tag === "head";
    this.classList = {
      add: (...names) => {
        const set = new Set(String(this.className || "").split(/\s+/).filter(Boolean));
        for (const n of names) if (n) set.add(n);
        this.className = [...set].join(" ");
      },
      remove: (...names) => {
        const set = new Set(String(this.className || "").split(/\s+/).filter(Boolean));
        for (const n of names) set.delete(n);
        this.className = [...set].join(" ");
      },
      toggle: (n, force) => {
        const set = new Set(String(this.className || "").split(/\s+/).filter(Boolean));
        const next = force === undefined ? !set.has(n) : Boolean(force);
        if (next) set.add(n); else set.delete(n);
        this.className = [...set].join(" ");
        return next;
      },
      contains: n => String(this.className || "").split(/\s+/).includes(n),
    };
  }
  get textContent() {
    if (!this.children.length) return this._ownText;
    return this._ownText + this.children.map(c => c?.textContent ?? "").join("");
  }
  set textContent(v) {
    this._ownText = v == null ? "" : String(v);
    for (const c of this.children) {
      if (c && typeof c === "object") {
        c.parentElement = null;
        c.parentNode = null;
        c._setConnected?.(false);
      }
    }
    this.children = [];
  }
  _setConnected(flag) {
    this.isConnected = Boolean(flag);
    for (const c of this.children) c?._setConnected?.(this.isConnected);
  }
  _adopt(raw) {
    if (raw == null || raw === false) return null;
    const child = typeof raw === "string" || typeof raw === "number"
      ? new FakeDomNode("#text", "", String(raw), this.ownerDocument)
      : raw;
    if (child.parentElement) {
      child.parentElement.children = child.parentElement.children.filter(c => c !== child);
    }
    child.parentElement = this;
    child.parentNode = this;
    child._setConnected?.(this.isConnected);
    return child;
  }
  append(...items) {
    for (const item of items) {
      const child = this._adopt(item);
      if (child) this.children.push(child);
    }
  }
  prepend(...items) {
    const adopted = items.map(item => this._adopt(item)).filter(Boolean);
    if (adopted.length) this.children.unshift(...adopted);
  }
  insertBefore(child, before) {
    const adopted = this._adopt(child);
    if (!adopted) return child;
    if (!before) {
      this.children.push(adopted);
      return adopted;
    }
    const idx = this.children.indexOf(before);
    if (idx < 0) this.children.push(adopted);
    else this.children.splice(idx, 0, adopted);
    return adopted;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = null;
      child.parentNode = null;
      child._setConnected?.(false);
    }
    return child;
  }
  replaceChildren(...items) {
    for (const c of this.children) {
      if (c && typeof c === "object") {
        c.parentElement = null;
        c.parentNode = null;
        c._setConnected?.(false);
      }
    }
    this.children = [];
    this._ownText = "";
    this.append(...items);
  }
  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter(c => c !== this);
    }
    this.parentElement = null;
    this.parentNode = null;
    this._setConnected(false);
  }
  contains(node) {
    if (!node) return false;
    return this === node || this.children.some(c => c?.contains?.(node));
  }
  setAttribute(k, v) {
    const key = String(k);
    const val = String(v);
    this.attributes.set(key, val);
    if (key === "id") this.id = val;
    if (key === "title") this.title = val;
    if (key === "aria-label") this.ariaLabel = val;
    if (key.startsWith("data-")) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = val;
    }
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
  }
  hasAttribute(k) {
    return this.attributes.has(k);
  }
  matches(selector) {
    if (!selector) return false;
    return String(selector).split(",").some(rawPart => {
      const part = rawPart.trim();
      if (!part) return false;
      if (part === "*") return true;
      let rest = part;
      if (rest.includes(":not(:disabled)")) {
        if (this.disabled) return false;
        rest = rest.replaceAll(":not(:disabled)", "");
      }
      const attrMatches = [...rest.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)];
      for (const [, name, expected] of attrMatches) {
        if (name === "open" && expected === undefined) {
          if (!this.open && this.getAttribute("open") === null) return false;
          continue;
        }
        const actual = this.getAttribute(name);
        if (expected === undefined) {
          if (actual === null) return false;
        } else if (actual !== expected) {
          return false;
        }
      }
      rest = rest.replace(/\[[^\]]+\]/g, "");
      const idMatch = rest.match(/#([A-Za-z0-9_-]+)/);
      if (idMatch) {
        if (this.id !== idMatch[1]) return false;
        rest = rest.replace(/#[A-Za-z0-9_-]+/g, "");
      }
      const classes = [...rest.matchAll(/\.([A-Za-z0-9_-]+)/g)].map(m => m[1]);
      for (const cls of classes) {
        if (!this.classList.contains(cls)) return false;
      }
      rest = rest.replace(/\.[A-Za-z0-9_-]+/g, "").trim().toLowerCase();
      if (rest && this.tag !== rest) return false;
      return true;
    });
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches?.(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector) {
    const result = [];
    for (const child of this.children) {
      if (child?.matches?.(selector)) result.push(child);
      if (child?.querySelectorAll) result.push(...child.querySelectorAll(selector));
    }
    return result;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event) {
    const evt = event && typeof event === "object" ? event : { type: String(event) };
    evt.target ??= this;
    evt.currentTarget = this;
    evt.preventDefault ??= () => { evt.defaultPrevented = true; };
    evt.stopPropagation ??= noop;
    evt.stopImmediatePropagation ??= noop;
    for (const fn of [...(this.listeners.get(evt.type) || [])]) fn.call(this, evt);
    if (evt.type === "click" && typeof this.onclick === "function") this.onclick(evt);
    if (evt.type === "change" && typeof this.onchange === "function") this.onchange(evt);
    if (evt.type === "close" && typeof this.onclose === "function") this.onclose(evt);
    return !evt.defaultPrevented;
  }
  emit(type, payload = {}) {
    return this.dispatchEvent({ type, ...payload });
  }
  click() {
    if (!this.disabled) this.dispatchEvent({ type: "click", button: 0 });
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
    this.onfocus?.();
  }
  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  showModal() { this.open = true; }
  close(returnValue) {
    if (returnValue !== undefined) this.returnValue = String(returnValue);
    this.open = false;
    this.emit("close");
  }
  showPopover() {}
  hidePopover() {}
  scrollIntoView() {}
  getBoundingClientRect() {
    return { left: 200, top: 120, right: 440, bottom: 156, width: 240, height: 36 };
  }
}

function createMockDocument(extraNodes = {}) {
  const listeners = new Map();
  const doc = {
    hidden: false,
    visibilityState: "visible",
    documentElement: null,
    head: null,
    body: null,
    activeElement: null,
    extraById: new Map(),
    createElement(tag) {
      const el = new FakeDomNode(tag, "", "", doc);
      if (String(tag).toLowerCase() === "canvas") {
        el.getContext = () => ({ font: "", measureText: s => ({ width: String(s || "").length * 8 }) });
      }
      return el;
    },
    createTextNode(text) {
      return new FakeDomNode("#text", "", text, doc);
    },
    createDocumentFragment() {
      return new FakeDomNode("#fragment", "", "", doc);
    },
    getElementById(id) {
      if (doc.extraById.has(id)) return doc.extraById.get(id);
      const all = [doc.body, ...doc.body.querySelectorAll("*"), doc.head, ...doc.head.querySelectorAll("*")];
      return all.find(n => n?.id === id) || null;
    },
    querySelector(sel) {
      if (typeof sel === "string" && sel.startsWith("#") && !/[\s.[:>]/.test(sel)) {
        const hit = doc.getElementById(sel.slice(1));
        if (hit) return hit;
      }
      return doc.body.querySelector(sel) || doc.head.querySelector(sel) || null;
    },
    querySelectorAll(sel) {
      return [...doc.body.querySelectorAll(sel), ...doc.head.querySelectorAll(sel)];
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const evt = event && typeof event === "object" ? event : { type: String(event) };
      for (const fn of [...(listeners.get(evt.type) || [])]) fn(evt);
      return true;
    },
  };
  doc.documentElement = new FakeDomNode("html", "", "", doc);
  doc.head = new FakeDomNode("head", "", "", doc);
  doc.body = new FakeDomNode("body", "", "", doc);
  doc.activeElement = doc.body;
  for (const [id, node] of Object.entries(extraNodes)) {
    const key = id.startsWith("#") ? id.slice(1) : id;
    if (node && typeof node === "object") {
      node.id ||= key;
      node.ownerDocument ??= doc;
    }
    doc.extraById.set(key, node);
  }
  return doc;
}

function createMockWindow(doc) {
  const listeners = new Map();
  return {
    innerWidth: 1200,
    innerHeight: 800,
    visualViewport: null,
    document: doc,
    location: new URL("http://127.0.0.1:45222/"),
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const evt = event && typeof event === "object" ? event : { type: String(event) };
      for (const fn of [...(listeners.get(evt.type) || [])]) fn(evt);
      return true;
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: cb => { cb(0); return 1; },
    cancelAnimationFrame: noop,
  };
}

function createDomHelperMock(doc, selectors = {}) {
  const makeEl = (tag, className = "", text = "") => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null && text !== "") node.textContent = String(text);
    return node;
  };
  const makeBtn = (label, ariaLabel, onClick, className = "") => {
    const node = makeEl("button", className, label);
    node.type = "button";
    if (ariaLabel) {
      node.setAttribute("aria-label", ariaLabel);
      node.title = ariaLabel;
    }
    node.onclick = onClick || null;
    node.onClick = onClick || null;
    return node;
  };
  return {
    $: (selector, base) => {
      if (base) return base.querySelector?.(selector) || null;
      if (Object.hasOwn(selectors, selector)) {
        const entry = selectors[selector];
        return typeof entry === "function" ? entry() : entry;
      }
      return doc.querySelector(selector);
    },
    element: makeEl,
    button: makeBtn,
  };
}

function createSimpleButtonMock(doc) {
  return {
    BUTTON_HEIGHTS: Object.freeze({ sm: 32, md: 36, lg: 40 }),
    BUTTON_MIN_WIDTHS: Object.freeze({ sm: 48, md: 54, lg: 60 }),
    BUTTON_SIZES: Object.freeze(["sm", "md", "lg"]),
    BUTTON_VARIANTS: Object.freeze(["secondary", "primary", "text", "danger", "danger-soft", "accent"]),
    applyButton: node => node,
    createButton({ label = "", accessibleLabel = "", title = "", className = "", disabled = false, onClick = null, variant = "", size = "" } = {}) {
      const node = doc.createElement("button");
      node.className = [className, variant ? `ui-btn-${variant}` : "", size ? `ui-btn-${size}` : ""].filter(Boolean).join(" ");
      node.textContent = label;
      node.label = label;
      node.disabled = Boolean(disabled);
      const aria = accessibleLabel || title || label;
      if (aria) {
        node.setAttribute("aria-label", aria);
        node.ariaLabel = aria;
        node.title = title || aria;
      }
      node.onclick = onClick;
      node.onClick = onClick;
      node.action = onClick;
      return node;
    },
    setButtonLabel: (node, label) => { if (node) { node.textContent = label; node.label = label; } },
    setButtonLoading: noop,
  };
}

function createIconsMock(doc) {
  const makeIcon = name => {
    const node = doc.createElement("span");
    node.className = `ui-icon ${name || ""}`.trim();
    return node;
  };
  return {
    productLogoSrc: () => "",
    syncProductLogos: noop,
    productLogo: () => makeIcon("logo"),
    promptOptimizationIcon: () => makeIcon("sparkle"),
    icon: makeIcon,
    syncSessionActiveAnimations: noop,
    installSessionActiveAnimationSync: noop,
  };
}

function createSendStateMock(overrides = {}) {
  return {
    threadOwnershipRetry: null,
    setThreadOwnershipRetry: noop,
    sending: null,
    setSending: noop,
    sendSyncSatisfied: () => false,
    composerDiagnosticState: "",
    setComposerDiagnosticState: noop,
    claudeGiveUpDelayMs: 180000,
    setPendingFeedbackTimer: noop,
    pendingFeedbackReady: () => true,
    clearPendingFeedbackTimer: noop,
    queuedEditHasOriginalImages: () => false,
    prepareClaudeProjectCreation: async () => true,
    ...overrides,
  };
}

function createThreadCacheMock(overrides = {}) {
  return {
    applyCachedModelCatalog: noop,
    cacheDisplayData: asyncNoop,
    cachedModelCatalogs: new Map(),
    cachedReadingPosition: () => null,
    captureModelCatalogRestoreState: () => ({}),
    clearCachedModelCatalogs: noop,
    clearReadViews: noop,
    currentThreadDisplay: () => null,
    discardPersistentThreadDisplay: noop,
    hasPersistentModelCatalogReader: () => false,
    invalidateModelCatalog: asyncNoop,
    markCachedModelCatalogStale: noop,
    modelCatalogCacheKey: k => k,
    normalizeCachedModelCatalog: v => v,
    optionalCachedRead: async () => null,
    peekCachedModelCatalog: () => null,
    persistentThreadDisplayAllowed: () => false,
    readCachedInstanceModels: () => null,
    readCachedModelCatalog: async () => null,
    readGeneration: 0,
    readScope: "scope-1",
    readingPosition: () => null,
    readingPositionTimer: null,
    relatedMenuCache: { get: () => null, set: noop, delete: noop, clear: noop },
    rememberCachedModelCatalog: noop,
    rememberReadingPosition: noop,
    removeCachedModelCatalog: noop,
    restoreCachedModelCatalogEntry: noop,
    scheduleReadingPosition: noop,
    setReadGeneration: noop,
    setReadScope: noop,
    sidebarSnapshot: v => v,
    threadDisplayKey: id => id,
    threadDisplays: new Map(),
    threadEphemeralState: () => false,
    validModelCatalogSnapshot: () => false,
    warmCachedModelCatalogs: noop,
    workspaceViewCache: { get: () => null, set: noop, delete: noop, clear: noop },
    ...overrides,
  };
}

function createPopupMock(overrides = {}) {
  return {
    activePopup: null,
    cancelPendingPopup: noop,
    closeAppMenus: noop,
    closePopup: noop,
    contextMenuPointerPosition: () => ({ x: 0, y: 0 }),
    fitPopup: noop,
    hasPendingPopup: () => false,
    isKeyboardContextMenuEvent: () => false,
    openDeferredPopup: noop,
    openPopup: noop,
    pendingPopup: null,
    registerAppMenuCloser: noop,
    registerSelectCommitter: noop,
    renderPopup: noop,
    resolveContextMenuPopupOptions: () => ({}),
    setActivePopup: noop,
    togglePopup: noop,
    ...overrides,
  };
}

function createPlatformMock() {
  return {
    isAndroidContainer: () => false,
    desktopWindowBridge: () => null,
    performAndroidHapticFeedback: noop,
    installAndroidClickHapticFeedback: noop,
    postPlatformMessage: () => false,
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
}

function createDiagnosticsMock() {
  return {
    diagnosticLocation: () => "",
    recordDiagnostic: noop,
    setDiagnosticSink: noop,
    newDiagnosticRequestId: () => "diag-1",
    traceDiagnosticRequest: async (_p, _o, fn) => fn?.(),
    exportAndroidDiagnostics: asyncNoop,
    sendAndroidDiagnostics: asyncNoop,
    receiveDiagnosticRequest: noop,
    configureAndroidDiagnostics: noop,
  };
}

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
    readMainSessionState: () => ({ selectedId: null, creating: false, selectionVersion: 1, selectionToken: "", thread: null, turns: new Map() }),
    registerConversationPane: noop,
    unregisterConversationPane: noop,
    getSideConversationPanes: () => [],
    getConversationPanesForThread: () => [],
    getSubscribedConversationPanes: () => [],
    dispatchToSubscribedPanes: () => ({ deliveredPanes: [], mainDelivered: false, errors: [] }),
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

function usageBarPercent(trigger, windowName) {
  const row = Array.from(trigger.children).find(node =>
    node.className.split(/\s+/).includes("claude-usage-window")
    && Array.from(node.children).some(child => child.textContent === windowName));
  assert.ok(row, `额度底栏缺少 ${windowName} 窗口`);
  const percent = Array.from(row.children).find(node =>
    node.className.split(/\s+/).includes("claude-usage-percent"));
  assert.ok(percent, `${windowName} 窗口缺少比例`);
  return percent.textContent;
}

// ============================================================================
// 板块 A：上下文压缩边界与小事件（Tests #1–#11）
// ============================================================================

async function compactionBoundaryHarness({ storageFails = false, reloadFails = false } = {}) {
  const calls = [];
  const notices = [];
  const timers = [];
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  const prompt = doc.createElement("textarea");
  const optimizeBtn = doc.createElement("button");
  const fastBtn = doc.createElement("button");
  const ownershipRetryBtn = doc.createElement("button");
  const ownershipReleaseBtn = doc.createElement("button");
  const permissionsBtn = doc.createElement("button");

  const state = {
    selectedId: "boundary-thread",
    selectionVersion: 1,
    thread: { id: "boundary-thread", compaction: { state: "idle" } },
    session: { device: { id: "boundary-device", createdAtMs: 1 }, capabilities: { compactionQueueSend: true } },
    stopping: false,
    busy: false,
    pending: null,
    connected: true,
    isClaude: () => false,
    isAntigravity: () => false,
    claudeNativeQueue: () => false,
    threadReadOnly: () => false,
    selectedModel: "",
    selectedEffort: "",
    modelChoiceVersion: 0,
    currentThreadDisplay: () => ({ model: "current-model" }),
    randomId: () => "boundary-receipt",
    reloadThread: async () => { if (reloadFails) throw new Error("读取暂时失败"); },
    applyQueuedSendResult: noop,
    api: async (path, body) => {
      calls.push({ path, body });
      return { state: "completed", result: { compaction: { state: "pending" } } };
    },
    setTimeout: null,
  };

  const mainPane = {
    id: "main",
    mode: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    get bindingEpoch() { return state.selectionVersion; },
    state: {
      get selectedId() { return state.selectedId; },
      get thread() { return state.thread; },
      set thread(v) { state.thread = v; },
      get selectionVersion() { return state.selectionVersion; },
    },
    isActiveThread: () => false,
    reloadThread: () => state.reloadThread(),
    patchThread(patch) {
      state.thread = { ...(state.thread || {}), ...patch };
      return true;
    },
    applyCompaction(normalized) {
      if (state.thread) state.thread = { ...state.thread, compaction: normalized };
    },
  };

  const composerState = {
    get sending() { return state.busy; },
    set sending(v) { state.busy = Boolean(v); },
    get stopping() { return state.stopping; },
    set stopping(v) { state.stopping = Boolean(v); },
    get modelChoiceVersion() { return state.modelChoiceVersion; },
    set modelChoiceVersion(v) { state.modelChoiceVersion = v; },
    get selectedModel() { return state.selectedModel; },
    set selectedModel(v) { state.selectedModel = v; },
    get selectedEffort() { return state.selectedEffort; },
    set selectedEffort(v) { state.selectedEffort = v; },
    compactingSubmit: false,
  };

  const storageMock = {
    setItem() { if (storageFails) throw new Error("storage unavailable"); },
    removeItem() { if (storageFails) throw new Error("storage unavailable"); },
    getItem() { return null; },
  };

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      sessionStorage: storageMock,
      localStorage: createMemoryStorage(),
      setTimeout: (cb, delay) => {
        if (typeof state.setTimeout === "function") return state.setTimeout(cb, delay);
        timers.push({ cb, delay });
        return timers.length;
      },
      clearTimeout: noop,
    },
    mocks: {
      "channels.js": { validateRemoteReceipt: () => ({ ok: true }) },
      "diagnostics.js": createDiagnosticsMock(),
      "permissions.js": { permissionModeKnown: () => true },
      "platform.js": createPlatformMock(),
      "ui/button.js": createSimpleButtonMock(doc),
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/dom.js": createDomHelperMock(doc),
      "ui/notice.js": { notice: (text, error) => notices.push({ text, error }) },
      "ui/tooltip.js": { composerTooltips: { update: noop, clearContent: noop, reposition: noop } },
      "core/lazy-page.js": { loadDeferredModule: async () => ({}) },
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        recoveryStore: { activate: asyncNoop, put: asyncNoop, remove: asyncNoop },
      },
      "core/util.js": { randomId: () => state.randomId() },
      "core/pane-registry.js": createPaneRegistryMock({
        getConversationPanesForThread: id => (id === state.selectedId ? [mainPane] : []),
        readMainComposerState: () => composerState,
        readMainSessionState: () => ({
          selectedId: state.selectedId,
          creating: false,
          selectionVersion: state.selectionVersion,
          selectionToken: "sel-boundary",
          thread: state.thread,
          turns: new Map(),
        }),
      }),
      "features/api.js": createApiMock((...args) => state.api(...args)),
      "features/composer/model-identity.js": {
        modelIdentityMatches: (left, right) => Boolean(left) && Boolean(right) && left === right,
      },
      "features/composer/send-state.js": createSendStateMock(),
      "features/conversation/history-state.js": {
        clearThreadInlineError: noop,
        completedItem: i => i?.completed === true,
        normalizeDisplayedTurnItems: items => (Array.isArray(items) ? items : []),
        normalizeDisplayedUserMessage: item => item,
        setRecentHistoryPage: noop,
        setThreadInlineError: noop,
        storedTranscriptEventTypes: new Set(),
        transcriptEventTypes: new Set(),
      },
      "features/conversation/pending-state.js": { get pending() { return state.pending; } },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => noop,
        captureReceiptOwner: payload => ({ payload }),
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
        receiptInView: () => true,
        receiptNotice: (_owner, text, error) => notices.push({ text, error }),
        receiptOwnerKey: () => "",
      },
      "features/conversation/receipt-registry.js": {
        receiptById: () => null,
        receiptForPayload: () => null,
        retryReceipt: noop,
      },
      "features/conversation/session-model.js": { isVersionedQueueSnapshot: () => false },
      "features/conversation/stream-pacer.js": { flushStreamPacer: noop },
      "features/conversation/turn-error.js": { isRetryableTurnError: () => false },
      "features/goal/composer.js": {
        antigravityUnsupportedGoalControl: () => false,
        dismissGoalComposerRecovery: noop,
        goalComposerReason: () => "",
        goalComposerStorageRecord: r => r,
        goalPayloadForThread: () => null,
        persistGoalComposerRecoveries: noop,
        restoreGoalComposerDrafts: noop,
        restoreGoalComposerRecoveries: noop,
        validGoalComposerDraft: () => true,
      },
      "features/goal/composer-submission.js": { applyGoalComposerReceipt: asyncNoop },
      "features/goal/state.js": { goalComposerRecoveries: new Map() },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/messages/user-content.js": {
        loadMessageSkillChoices: noop,
        markVisibleThreadRead: asyncNoop,
        messageCopyText: () => "",
        messageEditText: () => "",
        readMarkRequests: new Map(),
        textContent: item => item?.text || "",
        userDisplayContent: () => "",
        userMessageHasSkills: () => false,
        userMessageSkillOptions: () => [],
      },
      "features/queue/queue.js": { isQueuedSendResult: () => false },
      "features/queue/queued-edit.js": { submitQueuedMessageEdit: asyncNoop },
      "features/queue/sent-display.js": { confirmSendDisplay: noop, finishSendDisplay: noop, rememberSendDisplay: noop },
      "features/queue/state.js": { editingQueuedMessage: null, getPaneEditingQueuedMessage: () => null, queuedEdits: new Map() },
      "features/session/action-capabilities.js": { antigravityCommandSupported: () => true, claudeCommandSupported: () => true },
      "features/session/capabilities.js": {
        backendCapability: () => true,
        backendConnected: () => state.connected,
        claudeNativeQueue: () => state.claudeNativeQueue(),
        claudeThreadId: id => String(id || "").startsWith("claude-"),
        isAntigravity: () => state.isAntigravity(),
        isClaude: () => state.isClaude(),
        privateInputScope: value => (value?.device ? JSON.stringify([value.device.id, value.device.createdAtMs]) : null),
        threadReadOnly: () => state.threadReadOnly(),
      },
      "features/session/instances.js": { conversationInstanceId: () => "", sessionInstanceEnabled: () => true },
      "features/session/thread-cache.js": { currentThreadDisplay: () => state.currentThreadDisplay() },
      "features/session/thread-display.js": {
        prefetchReadViews: asyncNoop,
        rememberBackgroundThreadDisplay: noop,
        rememberThreadDisplay: noop,
        restoreReadViews: asyncNoop,
        syncRelatedModelDisplay: noop,
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/composer/creation-state.js": { codexCreationDefaultsState: {}, creationProject: "" },
      "features/composer/drafts.js": {
        deleteDraft: noop, failedInputRecoveries: new Map(), inputDraftEmpty: () => true,
        isNewDraftKey: () => false, matchingDraft: () => false, newDraftKey: () => "new",
        persistQueuedEditDraft: asyncNoop, persistQueuedEdits: asyncNoop, persistSmallInputRecoveries: asyncNoop,
        queueAnchorDrafts: new Map(), recoveryGeneration: 0, rememberQueuedMessageEdit: noop,
        sameQueueInsertBeforeIds: () => true, scheduledMessageDrafts: new Map(), storeDraft: noop,
        storedDraft: () => ({}), submittedDrafts: new WeakMap(),
      },
      "features/composer/input-content.js": { composerInputContent: () => ({ prompt: "" }) },
      "features/composer/metrics.js": { tokenCount: () => 0 },
      "features/composer/model-catalog.js": {
        modelContext: () => 0, modelForId: () => null,
        readModelCatalogForInstance: () => null, rememberRemoteFastPreference: noop,
      },
      "features/composer/new-chat-settings.js": {
        codexCreationDefaultsKey: () => "", loadCodexCreationDefaults: asyncNoop,
        newAntigravityPermissionMode: () => "", newChatPreferenceScope: () => "",
        newClaudePermissionMode: () => "", newCodexPermissionMode: () => "",
        rememberedNewChatModel: () => "", rememberedNewChatSettings: () => ({}), selectCreatedThread: asyncNoop,
      },
      "features/composer/options-state.js": {
        draftPermissionBackends: new Set(), draftPermissionChoices: new Map(), getModelSettingsVersion: () => 0,
        instancePermissionCatalogs: new Map(), modelDefaults: {}, modelLoadError: "",
        modelSettingsVersion: 0, models: [], modelsLoadedAt: 0, remoteFastWrites: new Map(),
        remoteFastWriting: null, selectedDraftFast: false, setRemoteFastState: noop,
        setRemoteFastWriting: noop, setSelectedDraftFast: noop,
      },
      "features/composer/skill-catalog.js": { catalogUsable: () => false },
      "features/composer/permissions.js": { loadInstancePermissionCatalog: asyncNoop },
      "features/composer/prompt-editor.js": {
        composerPrompt: () => prompt, focusPromptEditor: noop, promptPlainText: () => "",
        resizeEditorInput: noop, sameSkills: () => true, syncSelectedSkillsFromPrompt: noop, writePromptContent: noop,
      },
      "features/composer/prompt-optimization-state.js": {
        cancelPromptOptimizationForScope: noop, cancelPromptOptimizationsForThread: noop,
        clearPromptOptimizations: noop, clampPromptOptimizationFileMentions: v => v,
        clampPromptOptimizationInlineQuotes: v => v, clampPromptOptimizationSkills: v => v,
        getPromptOptimizationSettingsDialog: () => null, normalizePromptOptimizationText: v => v,
        promptOptimizationCommandIcon: () => doc.createElement("span"),
        promptOptimizationHosts: new Set(), promptOptimizationNoticeMessage: () => "",
        promptOptimizationScopeKey: () => "", promptOptimizationSignature: () => "",
        promptOptimizationSupported: () => true, promptOptimizationTargetForPane: () => null,
        promptOptimizations: new Map(), prunePromptOptimizations: noop,
        registerPromptOptimizationHost: () => noop, setPromptOptimizationSettingsDialog: noop,
        syncOptimizationHosts: noop, updatePromptOptimizationControl: noop,
      },
      "features/composer/scheduled-message.js": {
        reloadScheduledMessages: asyncNoop, submitScheduledMessage: asyncNoop,
      },
      "features/composer/send-timing.js": { beginSendTiming: () => null },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsMod, compactionMod, sendCtrlMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/conversation/compaction.js"),
    loader.importModule("features/composer/session-send-controller.js"),
  ]);

  stateMod.setSession(state.session);
  stateMod.setConnected(state.connected);
  stateMod.setBusy(state.busy);
  stateMod.setStopping(state.stopping);

  actionsMod.registerActions({
    applyQueuedSendResult: (...args) => state.applyQueuedSendResult(...args),
    reloadThread: () => state.reloadThread(),
    scheduleMessages: noop,
    updateComposer: noop,
    loadModels: asyncNoop,
    loadSidebar: asyncNoop,
    mutate: asyncNoop,
    resolvePending: asyncNoop,
    selectThread: asyncNoop,
  });

  const sendController = sendCtrlMod.createSessionSendController({
    pane: mainPane,
    capabilities: { fixedThread: false },
    getThreadId: () => state.selectedId,
    isCreating: () => false,
    getOwnerScope: () => (state.session?.device ? JSON.stringify([state.session.device.id, state.session.device.createdAtMs]) : null),
    getDraftKey: () => state.selectedId,
    dom: { prompt, optimizeBtn, fastBtn, ownershipRetryBtn, ownershipReleaseBtn, permissionsBtn, projectSelect: null },
    state: composerState,
    attachments: { isLoading: () => false, snapshot: () => [] },
    isDisposed: () => false,
    isScopeValid: () => true,
    isReadOnly: () => state.threadReadOnly(),
    activeThread: () => state.thread,
    activePaneBackend: () => (state.isClaude() ? "claude" : (state.isAntigravity() ? "antigravity" : "codex")),
    activePaneInstanceId: () => "",
    effectiveModelId: () => "",
    effectiveEffort: () => "",
    canTakeFocus: () => true,
    updateComposer: noop,
    renderPendingArea: noop,
    loadScheduledMessages: asyncNoop,
  });
  registerCleanup(() => sendController.dispose());

  const context = {
    get selectedId() { return state.selectedId; },
    set selectedId(v) { state.selectedId = v; },
    get selectionVersion() { return state.selectionVersion; },
    set selectionVersion(v) { state.selectionVersion = v; },
    get thread() { return state.thread; },
    set thread(v) { state.thread = v; },
    get session() { return state.session; },
    set session(v) { state.session = v; stateMod.setSession(v); },
    get connected() { return state.connected; },
    set connected(v) { state.connected = v; stateMod.setConnected(v); },
    get busy() { return state.busy; },
    set busy(v) { state.busy = v; stateMod.setBusy(v); },
    get stopping() { return state.stopping; },
    set stopping(v) { state.stopping = v; stateMod.setStopping(v); },
    get pending() { return state.pending; },
    set pending(v) { state.pending = v; },
    get isClaude() { return state.isClaude; },
    set isClaude(v) { state.isClaude = v; },
    get isAntigravity() { return state.isAntigravity; },
    set isAntigravity(v) { state.isAntigravity = v; },
    get claudeNativeQueue() { return state.claudeNativeQueue; },
    set claudeNativeQueue(v) { state.claudeNativeQueue = v; },
    get threadReadOnly() { return state.threadReadOnly; },
    set threadReadOnly(v) { state.threadReadOnly = v; },
    get selectedModel() { return state.selectedModel; },
    set selectedModel(v) { state.selectedModel = v; },
    get selectedEffort() { return state.selectedEffort; },
    set selectedEffort(v) { state.selectedEffort = v; },
    get modelChoiceVersion() { return state.modelChoiceVersion; },
    set modelChoiceVersion(v) { state.modelChoiceVersion = v; },
    get currentThreadDisplay() { return state.currentThreadDisplay; },
    set currentThreadDisplay(v) { state.currentThreadDisplay = v; },
    get randomId() { return state.randomId; },
    set randomId(v) { state.randomId = v; },
    get reloadThread() { return state.reloadThread; },
    set reloadThread(v) { state.reloadThread = v; },
    get applyQueuedSendResult() { return state.applyQueuedSendResult; },
    set applyQueuedSendResult(v) { state.applyQueuedSendResult = v; },
    get api() { return state.api; },
    set api(v) { state.api = v; },
    get setTimeout() { return state.setTimeout; },
    set setTimeout(v) { state.setTimeout = v; },
    compactions: compactionMod.compactions,
    normalizeCompaction: compactionMod.normalizeCompaction,
    currentCompaction: compactionMod.currentCompaction,
    compactionLocked: compactionMod.compactionLocked,
    reconcileCompaction: compactionMod.reconcileCompaction,
    checkPendingCompactionReceipt: compactionMod.checkPendingCompactionReceipt,
    resolveCompactionReceipt: compactionMod.resolveCompactionReceipt,
    receiveCompactionLifecycle: compactionMod.receiveCompactionLifecycle,
    compactionModelChoice: compactionMod.compactionModelChoice,
    compactContextForThread: compactionMod.compactContextForThread,
    compactContext: () => sendController.triggerCompaction(),
  };

  return { context, calls, notices, timers };
}

test("压缩只在服务答复 pending 后补读，合并重复读取，旧页结果不触发提示", async () => {
  const h = await compactionBoundaryHarness(), c = h.context, id = c.selectedId;
  c.randomId = () => "original";
  let count = 0, read, post = deferred();
  c.api = (path, _body, _id, _signal, options) => {
    if (path === "/api/action/compact") return post.promise;
    assert.equal(path, "/api/receipts/original");
    assert.equal(options.resourcePriority, "background");
    count++;
    read = deferred();
    return read.promise;
  };
  // 正常压缩 POST 仍在途（未收到服务答复 pending）时，不发额外回执查询。
  const submitting = c.compactContext();
  await c.checkPendingCompactionReceipt(id);
  assert.equal(count, 0);
  // 服务答复 pending 后才开放后台补读。
  post.resolve({ state: "pending" });
  await submitting;
  const record = c.compactions.get(id);
  const check = c.checkPendingCompactionReceipt(id);
  await c.checkPendingCompactionReceipt(id);
  assert.equal(count, 1);
  c.selectedId = "other";
  read.reject(new Error("迟到的旧页读取"));
  await check;
  assert.equal(record.state, "pending");
  assert.deepEqual(h.notices, []);
  c.selectedId = id;
  const recheck = c.checkPendingCompactionReceipt(id);
  read.resolve({ requestId: "original", state: "unknown" });
  await recheck;
  assert.equal(c.compactions.get(id).state, "unknown");
  await c.checkPendingCompactionReceipt(id);
  assert.equal(count, 2);
});

test("压缩边界：回执持久化失败不能留下未提交的压缩锁", async () => {
  const h = await compactionBoundaryHarness({ storageFails: true });
  await h.context.compactContext();
  assert.equal(h.calls.length, 0);
  assert.equal(h.context.compactionLocked(), false);
  assert.equal(h.context.compactions.size, 0);
  assert.equal(h.context.thread.compaction.state, "idle");
  assert.equal(h.notices.length, 1);
});

test("压缩边界：已确认请求后的读取失败不能退回送达未知", async () => {
  const h = await compactionBoundaryHarness({ reloadFails: true });
  await h.context.compactContext();
  const current = h.context.currentCompaction();
  assert.equal(current.acknowledged, true);
  assert.equal(current.state, "pending");
  assert.ok(h.notices.some(notice => /读取|刷新/.test(notice.text)));
  assert.ok(h.notices.every(notice => !/未收到压缩回执/.test(notice.text)));
});

test("压缩小事件：三端只在未收到同次开始时补读，受理和排队不产生正文", async () => {
  for (const backend of ["claude", "codex", "antigravity"]) {
    for (const order of ["event-first", "receipt-first", "lost", "changed-authorization", "queued"]) {
      const { context: h } = await compactionBoundaryHarness();
      const timers = [];
      let reads = 0, queueReads = 0;
      const post = deferred();
      Object.assign(h, {
        selectionVersion: 1,
        randomId: () => "receipt",
        reloadThread: async () => ++reads,
        setTimeout: callback => timers.push(callback),
        applyQueuedSendResult: () => ++queueReads,
        api: () => post.promise,
      });
      h.session.capabilities.compactionItemEvents = true;
      h.thread.backend = backend;
      const id = h.selectedId;
      const item = { type: "contextCompaction", id: "operation", source: "manual", completed: false };
      const emit = () => h.receiveCompactionLifecycle({ method: "item/started" }, { threadId: id, turnId: "turn", item });
      const compacting = h.compactContextForThread(id, h.thread);
      const queued = order === "queued";
      const result = queued ? { threadId: id, deliveryState: "queued" } : {
        compaction: backend === "codex" ? { state: "pending", itemId: "pending-manual-context-compaction" }
          : backend === "antigravity" ? { state: "running", itemId: "operation", turnId: "turn" }
          : { state: "pending", itemId: "operation" },
        ...(backend === "claude" ? { nativeCommand: { id: "operation" } } : {}),
      };
      if (order === "event-first") emit();
      post.resolve({ state: "completed", result });
      await compacting;
      assert.equal(reads, 0, `${backend}: ${order}`);
      if (order === "receipt-first") emit();
      if (order === "changed-authorization") h.session.device.id = "new-auth";
      for (const callback of timers) callback();
      assert.equal(reads, Number(order === "lost"), `${backend}: ${order} fallback`);
      assert.equal(queueReads, Number(queued));
      if (["event-first", "receipt-first"].includes(order)) {
        assert.equal(h.currentCompaction(id).turnId, "turn");
        h.receiveCompactionLifecycle({ method: "item/completed" }, {
          threadId: id, turnId: "turn", item: { ...item, completed: true },
        });
        emit();
        assert.equal(h.currentCompaction(id).state, "idle", "迟到开始不能复活已完成的操作");
      }
    }
  }
});

test("正文压缩小事件：按锚点原位合并，缺轮次或锚点不猜位置，自动完成不影响执行锁", async () => {
  let renders = 0, lifecycle = 0, unappliedDispatches = 0;
  const mockPane = {
    mode: "main",
    disposed: false,
    state: {
      thread: { id: "thread" },
      turns: new Map([["turn", { id: "turn", status: "completed", items: [{ id: "answer" }, { id: "next" }] }]]),
      historyInitialized: true,
    },
    handleBusEvent(packet) {
      if (packet?.kind === "anchoredCompaction") {
        if (packet.applied) ++renders;
        else ++unappliedDispatches;
      }
    },
  };
  await withHarnessMocks({
    "channels.js": { handleRemoteChannelEvent: () => false },
    "diagnostics.js": createDiagnosticsMock(),
    "ui/dom.js": createDomHelperMock(createMockDocument()),
    "ui/notice.js": { notice: noop },
    "core/actions.js": {
      loadSidebar: asyncNoop, receiveSharedSettings: noop, renderSidebar: noop,
      requireAuthentication: noop, resolvePending: asyncNoop,
    },
    "core/pane-registry.js": createPaneRegistryMock({
      getMainConversationPane: () => mockPane,
      getSubscribedConversationPanes: threadId => (threadId === "thread" ? [mockPane] : []),
      dispatchToSubscribedPanes: (threadId, handler) => {
        const panes = threadId === "thread" ? [mockPane] : [];
        for (const pane of panes) handler(pane);
        return { deliveredPanes: panes, mainDelivered: panes.length > 0, errors: [] };
      },
      readMainSessionState: () => ({ selectedId: "thread", creating: false, thread: mockPane.state.thread }),
    }),
    "core/stores.js": {
      readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
      transcriptCache: { put: noop, get: () => null, remove: noop, clear: noop },
    },
    "features/appearance/theme.js": {
      appearance: { liveThreadCacheLimit: 4 },
      liveThreadCacheDefault: 4,
      liveThreadCacheMin: 1,
      liveThreadCacheMax: 20,
    },
    "features/approval-requests.js": {
      applyBlockingRequestsSnapshot: noop, invalidateBlockingRequests: noop, syncAsyncQuestionsInBlockingState: noop,
    },
    "features/approval-state.js": { blockingRequestState: { active: null, queue: [] } },
    "features/composer/model-catalog.js": { rememberRemoteFastPreference: noop },
    "features/composer/options-state.js": { rememberPermissionSelection: noop },
    "features/composer/send-state.js": createSendStateMock(),
    "features/composer/skills.js": { refreshSkillCatalog: asyncNoop },
    "features/composer/scheduled-message.js": { retireScheduledMessageRead: noop },
    "features/conversation/compaction.js": { receiveCompactionLifecycle: () => { ++lifecycle; } },
    "features/conversation/event-sync.js": { scheduleSidebarRefresh: noop },
    "features/conversation/history-state.js": {
      clearThreadInlineError: noop,
      completedItem: i => i?.completed === true,
      normalizeDisplayedTurnItems: items => (Array.isArray(items) ? items : []),
      normalizeDisplayedUserMessage: item => item,
      setRecentHistoryPage: noop,
      storedTranscriptEventTypes: new Set(),
      transcriptEventTypes: new Set(),
    },
    "features/conversation/stream-pacer.js": { flushStreamPacer: noop },
    "features/conversation/pending-state.js": { acceptedSendItem: () => null },
    "features/conversation/receipt-context.js": { receiptActivityForThread: () => null },
    "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
    "features/conversation/transcript.js": { cancelPendingTranscriptPersist: noop },
    "features/messages/item-presentation.js": {
      completedItem: i => i?.completed === true,
      mergeItemProjection: (previous, item) => (previous?.completed ? previous : item),
    },
    "features/conversation/transcript-events.js": {
      compactionAfterTurn: () => false,
      enrichTurnTranscriptEvents: t => t,
      mergeItemProjection: (previous, item) => (previous?.completed ? previous : item),
      mergeRemoteImageProjection: (_prev, _snap, item) => item,
      mergeTranscriptEventEntry: noop,
      mergeTranscriptEvents: noop,
      refreshTranscriptEvents: noop,
      replaceTranscriptEvents: noop,
      storedTranscriptEventTypes: new Set(),
      transcriptEventTypes: new Set(),
    },
    "features/messages/message-edit.js": {
      abortIdleMessageEdit: noop, applyMessageEditProgress: noop, clearCompletedLocalEditReverts: noop,
      consumeLocalEditRevertEcho: () => false, editingMessage: null, isLocalMessageEditInFlight: () => false,
      markMessageEditApplied: noop, noteLocalEditReverted: noop, setEditingMessage: noop,
      settleLocalEditRevertAfterApply: noop,
    },
    "features/messages/subagents.js": { isSubagentItem: () => false },
    "features/queue/sent-display.js": {
      clearSentMessageDisplays: noop,
      reconcileConfirmedInputOrder: items => items,
      retiredSendPayloads: new WeakSet(),
    },
    "features/session/capabilities.js": { backendAvailable: () => true, privateInputScope: () => "scope-1" },
    "features/session/connection-state.js": { stream: null, withRecoveryErrorSilence: fn => fn() },
    "features/session/connection.js": { refreshConnectedSession: asyncNoop, setConnection: noop },
    "features/session/related-state.js": { relatedMenuTimer: null, relatedSessionView: null, setRelatedMenuTimer: noop },
    "features/session/related.js": { retireNativeSideThreads: noop },
    "features/session/thread-cache.js": { readScope: "scope-1", threadDisplayKey: id => id, threadDisplays: new Map() },
    "features/sidebar/list-state.js": {
      applySidebarThreadOutcome: () => false, applySidebarThreadQueue: () => false,
      applySidebarThreadReadState: () => false, applySidebarThreadStarted: () => false,
      applySidebarThreadStatus: () => false, applySidebarThreadTitle: () => false,
      sidebarDeferredReadRefreshIds: new Set(), sidebarPriorityRefreshSuppressions: new Map(),
      sidebarReadRefreshSuppressions: new Map(),
    },
    "features/session/thread-display.js": { rememberBackgroundThreadDisplay: noop },
    "features/shell-state.js": { sessionMenu: null, sessionTools: null },
    "features/sidebar/deletion-state.js": { threadDeleted: () => false },
    "features/sidebar/thread-deletion.js": { applyThreadDeletion: noop },
  }, async loader => {
    const [stateMod, liveStoreMod, eventsMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/conversation/live-store.js"),
      loader.importModule("features/conversation/events.js"),
    ]);
    stateMod.setSession({ device: { id: "dev-1", createdAtMs: 1 } });
    liveStoreMod.putLiveThreadStore("scope-1", "thread", {
      thread: { id: "thread" },
      turns: [{ id: "turn", status: "completed", items: [{ id: "answer" }, { id: "next" }] }],
      hydrated: true,
      syncState: "live",
    });
    const sendAnchored = (threadId, entries) => eventsMod.receive({
      method: "remote/resync",
      params: { threadId, reason: "antigravity_checkpoint", transcriptUpdates: entries },
    });
    const start = { turnId: "turn", afterItemId: "answer", item: { type: "contextCompaction", id: "op", completed: false } };
    const checkpoint = { turnId: "turn", item: { type: "contextCompaction", id: "checkpoint", completed: true, beforeItemId: "next" } };

    sendAnchored("wrong", [start]);
    assert.equal(renders, 0, "无关线程的锚点事件不得影响当前线程");
    assert.equal(unappliedDispatches, 0);
    assert.equal(liveStoreMod.getLiveThreadStore("scope-1", "thread").syncState, "live");

    sendAnchored("thread", [start, { ...start, afterItemId: "absent" }]);
    sendAnchored("thread", [{ ...start, turnId: "missing" }]);
    assert.equal(renders, 0, "整批定位成功前不改正文");
    assert.equal(unappliedDispatches, 2, "无法定位的锚点必须通过事件总线通知该线程订阅面板补拉");
    assert.equal(liveStoreMod.getLiveThreadStore("scope-1", "thread").syncState, "stale", "无法定位的锚点必须将 liveStore 标脏");

    sendAnchored("thread", [start]);
    assert.equal(renders, 1, "锚点定位成功后经事件总线通知订阅面板刷新");
    sendAnchored("thread", [checkpoint, checkpoint]);
    assert.equal(renders, 2);
    assert.deepEqual(
      Array.from(liveStoreMod.getLiveThreadStore("scope-1", "thread").turns.get("turn").items, i => i.id),
      ["answer", "op", "checkpoint", "next"],
    );
    assert.equal(lifecycle, 1);
  });
});

test("压缩小事件：原生开始后迟到的未知回执、旧轮次结束都不能撤销真实开始", async () => {
  const { context: h } = await compactionBoundaryHarness();
  const id = h.selectedId;
  const post = deferred();
  h.randomId = () => "receipt";
  h.api = () => post.promise;
  const compacting = h.compactContextForThread(id, h.thread);
  h.compactions.get(id).itemId = "pending-manual-context-compaction";
  const item = { type: "contextCompaction", id: "live", remoteCompactionLifecycle: true };
  const notify = source => h.receiveCompactionLifecycle(
    { method: "item/started" },
    { threadId: id, turnId: "turn", item: { ...item, source } },
  );
  notify("automatic");
  assert.equal(h.currentCompaction(id).state, "pending");
  notify("manual");
  post.resolve({ state: "unknown" });
  await compacting;
  h.receiveCompactionLifecycle({ method: "turn/completed" }, { threadId: id, turn: { id: "turn", items: [] } });
  assert.equal(h.currentCompaction(id).state, "running");
  assert.equal(h.currentCompaction(id).receiptId, "receipt");
});

test("压缩边界：授权变化后的迟到回执不能清除新授权的模型选择", async () => {
  const h = await compactionBoundaryHarness();
  h.context.isClaude = () => true;
  h.context.selectedModel = "selected-model";
  h.context.api = async () => {
    h.context.session = { device: { id: "another-device", createdAtMs: 2 } };
    h.context.compactions.clear();
    return { state: "completed", result: { deliveryState: "queued", queuedMessages: [] } };
  };
  await h.context.compactContext();
  assert.equal(h.context.selectedModel, "selected-model");
  assert.equal(h.context.compactions.size, 0);
  assert.deepEqual(h.notices, []);
});

test("压缩边界：上一轮迟到的完成事件不能解除新请求的回执锁", async () => {
  for (const [turnId, itemId] of [["old-turn", "old-compact"], ["older-turn", "older-compact"]]) {
    for (const placeholder of [null, "pending-manual-context-compaction"]) {
      const h = await compactionBoundaryHarness();
      h.context.compactions.set("boundary-thread", {
        state: "pending", receiptId: "new-receipt",
        baselineTurnId: "old-turn", baselineItemId: "old-compact", turnId: null, itemId: placeholder,
      });
      h.context.receiveCompactionLifecycle({ method: "item/completed" }, {
        threadId: "boundary-thread", turnId,
        item: { id: itemId, type: "contextCompaction", source: "manual", completed: true },
      });
      assert.equal(h.context.currentCompaction().state, "pending");
      assert.equal(h.context.currentCompaction().receiptId, "new-receipt");
    }
  }
});

test("压缩边界：服务端明确拒绝的回执保留原模型选择", async () => {
  const h = await compactionBoundaryHarness();
  h.context.isClaude = () => true;
  h.context.selectedModel = "rejected-model";
  h.context.api = async () => ({ state: "failed", result: { notSent: true, message: "模型切换未通过" } });
  await h.context.compactContext();
  assert.equal(h.context.selectedModel, "rejected-model");
  assert.equal(h.context.compactionLocked(), false);
  assert.equal(h.notices[0].text, "模型切换未通过");
});

test("压缩边界：代理故障和明确未知不能解除回执锁，明确未提交可以解除", async () => {
  for (const [failure, expected] of [
    [{ code: 502 }, "unknown"],
    [{ code: 409, outcomeUnknown: true }, "unknown"],
    [{ code: 503, notSubmitted: true }, "idle"],
  ]) {
    const h = await compactionBoundaryHarness();
    h.context.api = async () => { throw Object.assign(new Error("请求异常"), failure); };
    await h.context.compactContext();
    assert.equal(h.context.currentCompaction().state, expected);
    assert.equal(h.context.compactionLocked(), expected === "unknown");
  }
});

test("Claude 压缩与发送消息一样触发所选模型切换，选择未变化时不带多余设置", async () => {
  const h = await compactionBoundaryHarness();
  const context = h.context;
  const calls = [];
  context.selectedId = "claude-thread";
  context.thread = { id: "claude-thread", compaction: {} };
  context.currentThreadDisplay = () => ({ model: "claude-opus-5-5", reasoningEffort: "xhigh" });
  context.randomId = () => "receipt-1";
  context.isClaude = () => true;
  context.api = async (path, body) => {
    calls.push([path, body]);
    return { state: "completed", result: { ok: true } };
  };
  const run = async (overrides = {}) => {
    calls.length = 0;
    context.compactions.clear();
    context.thread = { ...context.thread, compaction: {} };
    Object.assign(context, { selectedModel: "", selectedEffort: "", modelChoiceVersion: 0, isClaude: () => true, isAntigravity: () => false }, overrides);
    await context.compactContext();
    return calls.at(-1)?.[1];
  };
  // 没有本地选择：普通压缩，不带模型，服务端不会因模型目录不可用而阻断。
  assert.deepEqual({ ...await run() }, { threadId: "claude-thread" });
  // 选了 haiku：随压缩请求带上模型和深度；送达后清掉本地覆盖值，交给原生设置状态展示。
  assert.deepEqual({ ...await run({ selectedModel: "claude-haiku-5-5", selectedEffort: "high" }) },
    { threadId: "claude-thread", model: "claude-haiku-5-5", reasoningEffort: "high" });
  assert.equal(context.selectedModel, "");
  assert.equal(context.selectedEffort, "");
  // 选择与会话当前设置相同：不发切换，也不清除选择。
  assert.deepEqual({ ...await run({ selectedModel: "claude-opus-5-5", selectedEffort: "xhigh" }) }, { threadId: "claude-thread" });
  // 只改思考深度。
  assert.deepEqual({ ...await run({ selectedEffort: "max" }) }, { threadId: "claude-thread", reasoningEffort: "max" });
  // 换模型时深度一并带上，即使数值恰好与旧模型当前深度相同，避免服务端按“换模型即清空深度”处理。
  assert.deepEqual({ ...await run({ selectedModel: "claude-haiku-5-5", selectedEffort: "xhigh" }) },
    { threadId: "claude-thread", model: "claude-haiku-5-5", reasoningEffort: "xhigh" });
  // 非 Claude 不带模型字段。
  assert.deepEqual({ ...await run({ selectedModel: "gpt-x", isClaude: () => false }) }, { threadId: "claude-thread" });
  // 请求期间菜单又做了新选择：迟到回执不能清掉新选择。
  context.api = async (path, body) => {
    calls.push([path, body]);
    context.modelChoiceVersion += 1;
    context.selectedModel = "claude-sonnet-5-5";
    return { state: "completed", result: { ok: true } };
  };
  await run({ selectedModel: "claude-haiku-5-5" });
  assert.equal(context.selectedModel, "claude-sonnet-5-5");
  // 服务端拒绝切换：提示原因、不清除选择，压缩状态回到空闲，不会静默按旧模型压缩。
  context.api = async () => { throw Object.assign(new Error("所选模型未在当前 Claude 的可用模型列表中"), { code: 400 }); };
  context.compactions.clear();
  context.thread = { ...context.thread, compaction: {} };
  Object.assign(context, { selectedModel: "claude-haiku-5-5", selectedEffort: "", modelChoiceVersion: 0, isClaude: () => true });
  await context.compactContext();
  assert.equal(context.selectedModel, "claude-haiku-5-5");
  assert.deepEqual([h.notices.at(-1).text, h.notices.at(-1).error], ["所选模型未在当前 Claude 的可用模型列表中", true]);

  // Antigravity 与 Claude 一致：压缩前透传新选模型与思考深度，空闲受理后同步 thread 模型避免清空覆盖时闪回旧模型；
  // 执行中入队（deliveryState: "queued"）不提前改写当前轮模型，待出队开始压缩时经 thread/settings/updated 更新。
  context.compactions.clear();
  context.selectedId = "antigravity-thread";
  context.thread = { id: "antigravity-thread", model: "gemini-4-neon", reasoningEffort: "medium", compaction: {} };
  context.currentThreadDisplay = () => context.thread;
  context.isClaude = () => false;
  context.isAntigravity = () => true;
  context.api = async (path, body) => {
    calls.push([path, body]);
    return { state: "completed", result: { ok: true, model: "gemini-4-pro", reasoningEffort: "high" } };
  };
  calls.length = 0;
  Object.assign(context, { selectedModel: "gemini-4-pro", selectedEffort: "high", modelChoiceVersion: 0 });
  await context.compactContext();
  assert.deepEqual({ ...calls.at(-1)[1] }, { threadId: "antigravity-thread", model: "gemini-4-pro", reasoningEffort: "high" });
  assert.equal(context.thread.model, "gemini-4-pro");
  assert.equal(context.thread.reasoningEffort, "high");
  assert.equal(context.selectedModel, "");
  assert.equal(context.selectedEffort, "");

  // 入队压缩不提前篡改正在运行轮次的 thread.model。
  context.compactions.clear();
  context.thread = { ...context.thread, compaction: {} };
  context.api = async (path, body) => {
    calls.push([path, body]);
    return { state: "completed", result: { ok: true, deliveryState: "queued" } };
  };
  calls.length = 0;
  Object.assign(context, { selectedModel: "gemini-4-flash", selectedEffort: "low", modelChoiceVersion: 0 });
  await context.compactContext();
  assert.deepEqual({ ...calls.at(-1)[1] }, { threadId: "antigravity-thread", model: "gemini-4-flash", reasoningEffort: "low" });
  assert.equal(context.thread.model, "gemini-4-pro", "入队压缩尚未执行，不应提前改写当前活跃轮次模型");

  // Codex 仍不透传 model/reasoningEffort。
  context.compactions.clear();
  context.thread = { ...context.thread, compaction: {} };
  context.isAntigravity = () => false;
  calls.length = 0;
  Object.assign(context, { selectedModel: "gpt-6", selectedEffort: "xhigh", modelChoiceVersion: 0 });
  await context.compactContext();
  assert.deepEqual({ ...calls.at(-1)[1] }, { threadId: "antigravity-thread" });
});

// ============================================================================
// 板块 B：原生项目菜单（Tests #12–#14）
// ============================================================================

async function nativeProjectMenuFixture() {
  const id = `elves-project-${"a".repeat(64)}`;
  const calls = [];
  const notices = [];
  let pending = { projectId: id, requestId: "request-a" };
  const doc = createMockDocument();
  const win = createMockWindow(doc);

  const state = {
    selectionVersion: 1,
    loadSidebar: async () => { calls.push("sidebar"); },
  };

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      __ELVES_CLIENT__: {
        projectNavigation: async acknowledge => {
          calls.push(acknowledge ? "acknowledge" : "read");
          if (acknowledge === pending?.requestId) pending = null;
          return pending;
        },
      },
    },
    mocks: {
      "core/pane-registry.js": {
        readMainSessionState: () => ({ selectionVersion: state.selectionVersion }),
      },
      "ui/notice.js": { notice: message => notices.push(message) },
      "features/main-navigation.js": {
        showConversationPage: () => { calls.push("conversation"); return true; },
      },
      "features/session/capabilities.js": {
        privateInputScope: value => value?.device?.id || null,
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsMod, nativeProjectsMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/session/native-projects.js"),
  ]);

  stateMod.setSession({ device: { id: "desktop-a" }, readOnly: false });
  stateMod.setSidebar({ projects: [{ id }] });
  actionsMod.registerActions({
    loadSidebar: () => state.loadSidebar(),
    showWelcome: () => { calls.push("retain-draft"); state.selectionVersion++; },
    startNewChat: async project => { calls.push(project); state.selectionVersion++; },
  });

  const context = {
    document: doc,
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get selectionVersion() { return state.selectionVersion; },
    set selectionVersion(v) { state.selectionVersion = v; },
    get loadSidebar() { return state.loadSidebar; },
    set loadSidebar(fn) { state.loadSidebar = fn; },
    openPendingNativeProject: () => nativeProjectsMod.openPendingNativeProject(),
  };
  return { context, calls, notices, id, pending: () => pending };
}

test("原生添加文件夹先刷新并选择项目，再确认请求；不发送消息", async () => {
  const h = await nativeProjectMenuFixture();
  await h.context.openPendingNativeProject();
  assert.deepEqual(h.calls, ["read", "sidebar", "conversation", "retain-draft", h.id, "acknowledge"]);
  assert.equal(h.pending(), null);
  assert.deepEqual(h.notices, []);
});

test("文件夹读取期间用户切换会话取消旧跳转，授权变化保留待处理请求", async () => {
  for (const changed of ["selection", "authorization"]) {
    const h = await nativeProjectMenuFixture();
    let release;
    const held = new Promise(resolve => { release = resolve; });
    h.context.loadSidebar = () => held;
    const pending = h.context.openPendingNativeProject();
    await new Promise(resolve => setImmediate(resolve));
    if (changed === "selection") h.context.selectionVersion++;
    else h.context.session = { device: { id: "desktop-b" }, readOnly: false };
    release();
    await pending;
    assert.ok(!h.calls.includes("conversation"));
    assert.equal(h.pending() === null, changed === "selection");
    assert.deepEqual(h.notices, []);
  }
});

test("只读及独立会话窗口不消费主窗口菜单选择", async () => {
  for (const disabled of ["readonly", "session-window"]) {
    const h = await nativeProjectMenuFixture();
    if (disabled === "readonly") h.context.session.readOnly = true;
    else h.context.document.documentElement.dataset.sessionWindow = "true";
    await h.context.openPendingNativeProject();
    assert.deepEqual(h.calls, []);
    assert.ok(h.pending());
  }
});

// ============================================================================
// 板块 C：消息分支（Fork）与斜杠菜单（Tests #15–#23）
// ============================================================================

test("回复更多菜单只在可分支的已结束主会话回复上生成，并绑定所属轮次", () => {
  const forks = [];
  const node = (tag = "div", className = "") => ({
    tag, className, children: [], attributes: {}, isConnected: true,
    classList: { add() {} }, setAttribute(key, value) { this.attributes[key] = value; },
    querySelector: () => null,
    append(...values) { for (const value of values) { value.parent = this; this.children.push(value); } },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(value => value !== this); this.isConnected = false; },
    ownerDocument: { createElement: tag => node(tag) },
  });
  const root = node(), item = { id: "reply", type: "agentMessage", status: "completed" };
  const options = { threadId: "main", turnId: "old-turn", completed: true, forkSupported: true };
  const callbacks = { icon: () => node("svg"), copy() {}, fork: turn => forks.push(turn) };
  renderMessageActions(root, item, options, callbacks);
  const more = root.messageActionBinding.more;
  assert.equal(more.attributes["aria-haspopup"], "menu");
  assert.equal(more.menuOptions[0].label, "分支到新聊天");
  more.menuOptions[0].action();
  assert.deepEqual(forks, ["old-turn"]);
  renderMessageActions(root, item, { ...options, forkSupported: false }, callbacks);
  assert.equal(root.messageActionBinding.more, undefined, "侧边不创建 disabled 分支占位");
  assert.equal(messageActionState({ item, ...options, forkDisabled: true }).forkDisabled, true);
  assert.equal(messageActionState({ item: { type: "userMessage" }, ...options }).canFork, false);
});

test("分支能力只属于持久 Codex 主会话，侧边、子智能体和其他实例直接隐藏", async () => {
  const mainState = {
    selectedId: "main",
    creating: false,
    thread: { id: "main", viewKind: "main", capabilities: { forkThread: true } },
    turns: new Map(),
  };
  let readOnly = false;
  let claudeBackend = false;
  await withHarnessMocks({
    "ui/dom.js": createDomHelperMock(createMockDocument()),
    "core/pane-registry.js": createPaneRegistryMock({
      readMainSessionState: () => mainState,
    }),
    "features/composer/creation-state.js": { creationBackend: "codex" },
    "features/composer/composer-rules.js": { isThreadOwnedElsewhere: () => false },
    "features/session/instances.js": {
      activeInstanceId: () => "codex:local",
      conversationInstanceId: () => "codex:local",
      sessionInstanceEnabled: () => true,
    },
    "features/session/thread-cache.js": { currentThreadDisplay: () => mainState.thread },
    "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
  }, async loader => {
    const [stateMod, relatedMod, capMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/session/related-state.js"),
      loader.importModule("features/session/capabilities.js"),
    ]);
    const syncSession = () => {
      stateMod.setSession({ device: { id: "dev-1" }, readOnly });
      if (claudeBackend) mainState.thread = { ...mainState.thread, backend: "claude" };
    };
    syncSession();
    assert.equal(capMod.threadForkAllowed(), true);
    for (const flags of [{ viewKind: "side" }, { viewKind: "subagent" }, { ephemeral: true }, { capabilities: {} }]) {
      const original = mainState.thread;
      mainState.thread = { ...original, ...flags };
      assert.equal(capMod.threadForkAllowed(), false);
      mainState.thread = original;
    }
    relatedMod.setRelatedSessionView({ threadId: "main", kind: "side" });
    assert.equal(capMod.threadForkAllowed(), false);
    relatedMod.setRelatedSessionView(null);
    relatedMod.relatedThreadViews.set("main", {
      scope: capMod.privateInputScope(stateMod.session),
      threadId: "main",
      parentThreadId: "parent-main",
      kind: "side",
    });
    assert.equal(capMod.threadForkAllowed(), false);
    relatedMod.relatedThreadViews.clear();
    claudeBackend = true;
    const prev = mainState.thread;
    mainState.thread = { ...prev, backend: "claude" };
    assert.equal(capMod.threadForkAllowed(), false);
    claudeBackend = false;
    mainState.thread = prev;
    readOnly = true;
    syncSession();
    assert.equal(capMod.threadForkAllowed(), false);
  });
});

async function createSlashAndAddMenuHarness() {
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  const prompt = doc.createElement("textarea");
  prompt.id = "prompt";
  prompt.value = "/";
  prompt.selectionStart = 1;
  prompt.selectionEnd = 1;
  const skillMenu = doc.createElement("div");
  skillMenu.className = "skill-menu";
  skillMenu.hidden = true;
  const modelMenu = doc.createElement("div");
  modelMenu.hidden = true;
  const fileMentionMenu = doc.createElement("div");
  fileMentionMenu.hidden = true;
  const optimizeBtn = doc.createElement("button");
  optimizeBtn.disabled = false;
  const addBtn = doc.createElement("button");
  const modelBtn = doc.createElement("button");
  const contextInfoBtn = doc.createElement("button");
  const projectSelect = doc.createElement("select");
  doc.activeElement = prompt;

  const state = {
    selectedId: "main",
    creating: false,
    backend: "codex",
    thread: { id: "main", backend: "codex", viewKind: "main", capabilities: { forkThread: true, compact: true, goal: true } },
    temporarySide: false,
    serviceSide: false,
    composerState: {
      selectedSkills: [],
      selectedFileMentions: [],
      selectedInlineQuotes: [],
      selectedGoal: null,
      selectedScheduledAt: null,
      sending: false,
      stopping: false,
    },
  };

  const pane = {
    id: "main",
    primaryMain: true,
    visible: true,
    bindingEpoch: 1,
    state: {
      get selectedId() { return state.selectedId; },
      get creating() { return state.creating; },
      get thread() { return state.thread; },
      selectionVersion: 1,
    },
    composer: { state: state.composerState },
    isActiveThread: () => false,
  };

  const loader = createHarnessModuleLoader({
    globals: { document: doc, window: win },
    mocks: {
      "attachments.js": { composerLocalInputsSupported: () => true },
      "display-labels.js": { formatReasoningEffortLabel: v => String(v || "") },
      "core/overlay-coordinator.js": { closeOverlaysForOwner: noop, pathContainsNode: () => false, registerOverlay: () => noop },
      "core/pane-registry.js": createPaneRegistryMock({
        getMainConversationPane: () => pane,
        getMainPaneRef: ref => (ref === "prompt" ? prompt : ref === "projectSelect" ? projectSelect : null),
        readMainComposerState: () => state.composerState,
        readMainSessionState: () => pane.state,
      }),
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        recoveryStore: { activate: asyncNoop, put: asyncNoop, remove: asyncNoop },
      },
      "core/util.js": { randomId: () => "rid-slash" },
      "ui/datetime.js": {
        activeDateTimePicker: null,
        closeDateTimePicker: noop,
        createDateTimePicker: () => doc.createElement("div"),
        isDateTimeOwnedPopup: () => false,
        setDateTimeBounds: noop,
        setDateTimeInvalid: noop,
        setDateTimePresets: noop,
        setDateTimeRange: noop,
        setDateTimeValue: noop,
      },
      "ui/dom.js": createDomHelperMock(doc, { "#prompt": prompt, "#project-select": projectSelect }),
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/icons.js": createIconsMock(doc),
      "ui/notice.js": { notice: noop },
      "ui/popup.js": createPopupMock(),
      "ui/position.js": { menuHorizontalLeft: () => 0, positionMenu: noop },
      "features/api.js": createApiMock(async () => ({ ok: true, data: [] })),
      "features/composer/drafts.js": {
        isNewDraftKey: () => false,
        newDraftKey: () => "new",
        scheduledMessageDrafts: new Map(),
      },
      "features/composer/metrics.js": {
        closeContextUsageTip: noop,
        compactUsageDescription: () => "",
        composerMetricNumber: (_s, _k, v, fmt = String) => fmt(v),
        composerMetricsDetail: () => null,
        contextUsage: () => null,
        contextUsageTip: null,
        fitComposerMetrics: noop,
        fitContextUsageTip: noop,
        resetComposerMetrics: noop,
        tokenCount: () => "",
        updateContextUsage: noop,
      },
      "features/composer/model-catalog.js": {
        activeModelEffortChoices: () => [], catalogModelsForScope: () => [],
        claudePendingSetting: () => "", modelContext: () => ({}), modelContextKey: () => "",
        modelDisplayName: v => v, modelForId: () => null, modelIdentityMatches: (a, b) => a === b,
        modelSearchLabel: v => v, modelSupportsEffort: () => false,
        readModelCatalogForInstance: () => null, reconcileRemoteFastPreference: noop,
        rememberRemoteFastPreference: noop, syncBackendModels: noop,
      },
      "features/composer/model-identity.js": { modelIdentityMatches: (a, b) => a === b },
      "features/composer/new-chat-settings.js": {
        rememberNewChatSettings: noop,
        rememberedNewChatModel: () => "",
        rememberedNewChatSettings: () => ({}),
        saveCodexCreationDefaults: noop,
      },
      "features/composer/prompt-editor.js": {
        composerPrompt: () => prompt,
        ensureScheduledPromptSpacing: () => 0,
        focusPromptEditor: noop,
        insertPmFileMentionAtRange: noop,
        insertPmGoalAtSlash: noop,
        insertPmSkillAtSlash: noop,
        promptDomText: node => String(node?.value || ""),
        promptPlainText: node => String(node?.value || ""),
        promptSelection: node => ({ start: node?.selectionStart ?? 0, end: node?.selectionEnd ?? 0 }),
        promptSlashSnapshot: node => ({
          value: String(node?.value ?? ""),
          selectionStart: node?.selectionStart ?? 0,
          selectionEnd: node?.selectionEnd ?? 0,
          collapsed: (node?.selectionStart ?? 0) === (node?.selectionEnd ?? 0),
          minStart: 0,
          tokenOffsets: null,
          selection: null,
        }),
        resizeEditorInput: noop,
        sameSkills: () => true,
        setPromptSelection: noop,
        skillIdentity: s => `${s?.name || ""}\0${s?.path || ""}`,
        skillNodeKey: s => String(s?.name || ""),
        skillVisibleName: s => String(s?.name || ""),
        syncPmSkillMentions: noop,
        syncSelectedSkillsFromPrompt: noop,
        writePromptContent: noop,
      },
      "features/composer/prompt-optimization-state.js": {
        promptOptimizationCommandIcon: () => doc.createElement("span"),
        promptOptimizationSupported: () => true,
      },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "" },
      "features/composer/selected-skills.js": { renderSelectedSkills: noop },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/receipt-context.js": { receiptActivityForThread: () => null },
      "features/goal/state.js": {
        antigravityUnsupportedGoalControl: () => false,
        goalCommandMatches: () => false,
        goalComposerAction: () => false,
        goalComposerPlaceholder: "",
        goalComposerRecoveries: new Map(),
        setSelectedGoal: noop,
        unfinishedGoal: () => null,
      },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/state.js": { editingQueuedMessage: null, getPaneEditingQueuedMessage: () => null },
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: name => name === "compact",
        claudeCompactMenuVisible: () => true,
        claudeCommandSupported: () => true,
      },
      "features/session/capabilities.js": {
        activeBackend: () => state.backend,
        antigravityThreadId: () => state.backend === "antigravity",
        backendCapability: () => true,
        backendConnected: () => true,
        claudeNativeQueue: () => true,
        claudeThreadId: () => state.backend === "claude",
        conversationBackend: () => state.backend,
        isActiveThread: () => false,
        isAntigravity: () => state.backend === "antigravity",
        isClaude: () => state.backend === "claude",
        privateInputScope: () => "scope-1",
        queueCapability: () => true,
        serviceSideThread: () => state.serviceSide,
        syncAntigravityForkCapability: noop,
        syncAntigravityGoalCapability: noop,
        syncAntigravitySideCapability: noop,
        temporarySideThread: () => state.temporarySide,
        threadActionReadOnly: () => false,
        threadReadOnly: () => false,
        threadReadOnlyApartFromOwnership: () => false,
        threadReadOnlyMessage: () => "",
      },
      "features/session/instances.js": {
        activeInstanceId: () => `${state.backend}:local`,
        conversationInstanceId: () => `${state.backend}:local`,
        sessionInstanceEnabled: () => true,
        threadInstanceConfirmed: () => true,
      },
      "features/session/thread-cache.js": {
        cacheDisplayData: asyncNoop,
        currentThreadDisplay: () => state.thread,
        optionalCachedRead: async () => null,
        readScope: "scope-1",
        threadEphemeralState: () => state.temporarySide,
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsMod, skillCatalogMod, menuMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/composer/skill-catalog.js"),
    loader.importModule("features/composer/session-menu-controller.js"),
  ]);
  stateMod.setConnected(true);
  stateMod.setSession({
    device: { id: "dev-1", createdAtMs: 1 },
    capabilities: { compact: true, promptOptimization: true, scheduledMessages: true },
  });
  actionsMod.registerActions({
    closeComposerMenus: () => { skillMenu.hidden = true; },
    loadModels: asyncNoop,
    loadPaneSkillChoices: asyncNoop,
    loadSkillChoices: asyncNoop,
    updateComposer: noop,
  });
  skillCatalogMod.setGlobalSkillChoices([]);
  skillCatalogMod.setSkillChoices([]);

  const lifecycleAbort = new AbortController();
  const menuController = menuMod.createSessionMenuController({
    pane,
    capabilities: { allowCreating: true, writable: true, fullGoalControls: true, claudeUsage: false },
    lifecycleAbort,
    getThreadId: () => state.selectedId,
    isCreating: () => state.creating,
    getDraftKey: () => state.selectedId || "new",
    dom: {
      form: doc.createElement("form"),
      prompt,
      skillMenu,
      modelMenu,
      fileMentionMenu,
      optimizeBtn,
      addBtn,
      modelBtn,
      contextInfoBtn,
      projectSelect,
    },
    state: state.composerState,
    attachments: {
      hasAttachments: () => false,
      isLoading: () => false,
      canAddLocalInputs: () => false,
      chooseLocalInputs: asyncNoop,
      canAddImages: () => false,
      chooseImages: noop,
    },
    isDisposed: () => false,
    isReadOnly: () => false,
    isPromptReadOnly: () => false,
    activeThread: () => state.thread,
    activePaneBackend: () => state.backend,
    activePaneInstanceId: () => `${state.backend}:local`,
    goalComposerReason: () => "",
    hasPendingReceipt: () => false,
    effectiveModelId: () => "",
    effectiveEffort: () => "",
    canTakeFocus: () => true,
    rememberDraft: noop,
    updateComposer: noop,
    triggerCompaction: asyncNoop,
    activateOptimization: noop,
    openSchedulePicker: noop,
    getScheduleDialog: () => null,
    fitApprovalArea: noop,
    getOpenFilePaths: () => [],
    getCachedChanges: () => [],
  });
  registerCleanup(() => {
    lifecycleAbort.abort();
    skillCatalogMod.stopCatalogRefresh?.();
    menuController.dispose();
  });

  const labelToType = label => ({ 压缩: "compact", 目标: "goal", 提示词优化: "promptOptimize" }[label] || label);
  const slashMenuEntryTypes = () => {
    menuController.renderSkillMenu();
    if (skillMenu.hidden) return [];
    return skillMenu.querySelectorAll(".slash-command-option").map(btn => {
      const labelNode = btn.querySelector(".menu-label") || btn.querySelector("strong");
      return labelToType((labelNode?.textContent || btn.label || btn.textContent || "").trim());
    });
  };
  return { state, prompt, addBtn, menuController, slashMenuEntryTypes };
}

test("输入区斜杠菜单统一移除 /fork 分支项，主会话与侧边均不展示，侧边继续移除目标", async () => {
  const h = await createSlashAndAddMenuHarness();
  // Codex 与 Antigravity 主会话即使开放回复下方分支能力，输入区 `/` 菜单也不再提供 fork 命令
  for (const [backend, expected] of [
    ["codex", ["compact", "goal", "promptOptimize"]],
    ["antigravity", ["compact", "promptOptimize"]],
  ]) {
    h.state.backend = backend;
    h.state.thread = {
      id: "main",
      backend,
      viewKind: "main",
      capabilities: { forkThread: true, compact: true, goal: backend === "codex" },
    };
    h.prompt.value = "/";
    h.prompt.selectionStart = h.prompt.selectionEnd = 1;
    assert.deepEqual(h.slashMenuEntryTypes(), expected);
    for (const query of ["/fork", "/分支", "/分支到新聊天", "/在新聊天"]) {
      h.prompt.value = query;
      h.prompt.selectionStart = h.prompt.selectionEnd = query.length;
      assert.deepEqual(h.slashMenuEntryTypes(), [], `${backend} 输入区不得再命中 ${query}`);
    }
  }
  // 临时侧边移除目标项，持久侧边恢复目标项（/ 菜单与 + 菜单同步一致）
  h.state.backend = "codex";
  h.state.thread = { id: "main", backend: "codex", viewKind: "side", serviceSide: true, ephemeral: true, capabilities: { compact: true } };
  h.state.serviceSide = true;
  h.state.temporarySide = true;
  h.prompt.value = "/";
  h.prompt.selectionStart = h.prompt.selectionEnd = 1;
  assert.deepEqual(h.slashMenuEntryTypes(), ["compact", "promptOptimize"]);
  h.menuController.syncAddMenuOptions();
  assert.equal(h.addBtn.menuOptions.some(option => option.value === "goal"), false);

  h.state.temporarySide = false;
  h.state.thread = { id: "main", backend: "codex", viewKind: "side", serviceSide: true, ephemeral: false, capabilities: { compact: true } };
  assert.deepEqual(h.slashMenuEntryTypes(), ["compact", "goal", "promptOptimize"]);
  h.menuController.syncAddMenuOptions();
  assert.equal(h.addBtn.menuOptions.some(option => option.value === "goal"), true);
});

// ============================================================================
// 板块 C（续）& 板块 D：共享可靠回执底座（Fork / Claude / AGY / 多会话隔离，Tests #18–#35）
// ============================================================================

async function createQueuedReceiptHarness({ disk = createMemoryStorage(), refresh = asyncNoop, side = null, initialEditingMessage = null } = {}) {
  const requests = [];
  const notices = [];
  const refreshes = [];
  const selections = [];
  const focused = [];
  const timers = new Map();
  const clearedDrafts = [];
  let sequence = 0;

  const draft = {
    text: "操作期间保留的普通草稿",
    skills: [{ name: "skill-a", path: "/skill-a" }],
    attachments: [{ kind: "inline", dataUrl: "data:image/png;base64,AQID" }],
  };

  const doc = createMockDocument();
  const pendingArea = doc.createElement("div");
  pendingArea.id = "pending-area";
  const queuedArea = doc.createElement("div");
  queuedArea.id = "queued-area";
  const scheduledArea = doc.createElement("div");
  const goalArea = doc.createElement("div");
  const approvalArea = doc.createElement("div");
  const metricsNode = doc.createElement("div");
  const prompt = doc.createElement("textarea");
  prompt.id = "prompt";
  prompt.focus = () => focused.push(mainState.selectedId);
  const optimizeBtn = doc.createElement("button");
  const fastBtn = doc.createElement("button");
  const ownershipRetryBtn = doc.createElement("button");
  const ownershipReleaseBtn = doc.createElement("button");
  const permissionsBtn = doc.createElement("button");
  doc.body.append(pendingArea, queuedArea, scheduledArea, goalArea, approvalArea, metricsNode, prompt);
  const win = createMockWindow(doc);
  win.location = new URL(side ? `http://127.0.0.1:45222/side-thread#thread=${side}` : "http://127.0.0.1:45222/");

  let isActiveThreadFn = () => true;
  let threadForkAllowedFn = () => true;
  let antigravityThreadIdFn = id => String(id || "").startsWith("antigravity-");
  let claudeThreadIdFn = id => String(id || "").startsWith("claude-");
  let recoverFailedInputFn = asyncNoop;
  let confirmActionFn = async () => true;
  let selectThreadFn = async id => { selections.push(id); mainState.selectedId = id; };
  let cancelMessageEditFn = () => { editingMessageVal = null; };
  let setEditingMessageFn = v => { editingMessageVal = v; };
  let clearSentMessageDisplaysFn = noop;
  let scheduleMessagesFn = noop;
  let editingMessageVal = initialEditingMessage;
  let getConversationPanesForThreadFn = () => [];
  let notifySidePanesReceiptChangedFn = noop;

  const threadObj = {
    id: side || "main",
    viewKind: "main",
    capabilities: { forkThread: true },
    queuedMessages: [{ id: "queued-a", text: "原队列正文" }],
  };
  const mainState = {
    creating: false,
    selectedId: side || "main",
    selectionVersion: 1,
    selectionToken: "selected-a",
    bindingToken: "selected-a",
    thread: threadObj,
    turns: new Map(),
    queueVersion: 0,
    goalVersion: 0,
    followMessages: true,
    historyScrollTop: 0,
    messageVersion: 0,
  };

  const mainPane = {
    id: "main",
    mode: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    capabilities: { allowCreating: true, queuedEdit: true, allowEdit: true, fullGoalControls: true },
    get bindingEpoch() { return mainState.selectionVersion; },
    streamKeyPrefix: "",
    refs: { queuedArea, pendingArea, prompt },
    state: mainState,
    isActiveThread: () => isActiveThreadFn(),
    reloadThread: () => { refreshes.push("thread"); return refresh(); },
    reloadQueue: () => { refreshes.push("queue"); return refresh(); },
    scheduleMessages: () => scheduleMessagesFn(),
    renderMessages: noop,
    handleReceiptResult: asyncNoop,
  };

  const recoveryStore = {
    activate: asyncNoop,
    put: asyncNoop,
    remove: asyncNoop,
  };

  let pendingStateMod = null;
  let pendingMod = null;
  let stateMod = null;
  let creationStateMod = null;
  let sendStateMod = null;
  let sendController = null;

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      location: win.location,
      sessionStorage: disk,
      localStorage: createMemoryStorage(),
      setTimeout: (callback, delay) => {
        const id = ++sequence;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout: id => timers.delete(id),
    },
    mocks: {
      "attachments.js": {
        LONG_PASTE_TEXT_THRESHOLD: 16 * 1024,
        attachmentsFromQueuedMessage: async () => [],
        attachmentsFromRemoteImages: () => [],
        bindMediaPreviewDismiss: noop,
        bindMessageVideos: noop,
        closeActiveMediaPreviews: noop,
        composerLocalInputsSupported: () => true,
        createComposerAttachmentsController: () => ({}),
        fitMediaPreview: noop,
        loadAttachmentThumbnail: noop,
        mediaPreviewContainsPoint: () => false,
        openVideoPreview: noop,
        renderMessageFileAttachment: noop,
        renderQueuedMessageAttachments: noop,
        retryOriginalImage: noop,
        safeInlineImageSource: v => v,
        setVideoPreviewObserver: noop,
        videoPreviewMarkup: () => "",
      },
      "diagnostics.js": createDiagnosticsMock(),
      "permissions.js": { permissionModeKnown: () => true },
      "platform.js": createPlatformMock(),
      "ui/button.js": createSimpleButtonMock(doc),
      "ui/datetime.js": {
        activeDateTimePicker: null,
        closeDateTimePicker: noop,
        createDateTimePicker: () => doc.createElement("div"),
        isDateTimeOwnedPopup: () => false,
        setDateTimeBounds: noop,
        setDateTimeInvalid: noop,
        setDateTimePresets: noop,
        setDateTimeRange: noop,
        setDateTimeValue: noop,
      },
      "ui/dialog.js": {
        bindDialogBackdropClose: () => noop,
        confirmAction: (...args) => confirmActionFn(...args),
        createModalDialog: () => ({ dialog: doc.createElement("dialog"), open: noop }),
        openSettingsPrompt: () => null,
      },
      "ui/dom.js": createDomHelperMock(doc, {
        "#pending-area": pendingArea,
        "#queued-area": queuedArea,
        "#prompt": prompt,
      }),
      "ui/icons.js": createIconsMock(doc),
      "ui/notice.js": { notice: (message, error) => notices.push({ message, error }), syncNoticeOwner: noop },
      "ui/popup.js": createPopupMock(),
      "ui/tooltip.js": { composerTooltips: { update: noop, clearContent: noop, reposition: noop } },
      "core/lazy-page.js": { loadDeferredModule: async () => ({}) },
      "core/pane-registry.js": createPaneRegistryMock({
        getMainConversationPane: () => mainPane,
        getMainPaneRef: ref => (ref === "prompt" ? prompt : ref === "pendingArea" ? pendingArea : ref === "queuedArea" ? queuedArea : null),
        getMainPaneComposer: () => ({ state: composerState, draftSnapshot: () => draft }),
        getConversationPanesForThread: (id, opts) => {
          const sidePanes = getConversationPanesForThreadFn(id, opts) || [];
          if (opts?.includeMain && id === mainState.selectedId) return [mainPane, ...sidePanes];
          return sidePanes;
        },
        getSubscribedConversationPanes: (id, opts) => {
          const sidePanes = getConversationPanesForThreadFn(id, opts) || [];
          if (opts?.includeMain !== false && id === mainState.selectedId) return [mainPane, ...sidePanes];
          return sidePanes;
        },
        dispatchToSubscribedPanes: (id, handler, opts) => {
          const sidePanes = getConversationPanesForThreadFn(id, opts) || [];
          const panes = opts?.includeMain !== false && id === mainState.selectedId ? [mainPane, ...sidePanes] : sidePanes;
          for (const p of panes) handler(p);
          return { deliveredPanes: panes, mainDelivered: panes.includes(mainPane), errors: [] };
        },
        notifySidePanesReceiptChanged: (...args) => notifySidePanesReceiptChangedFn(...args),
        readMainSessionState: () => mainState,
        readMainComposerState: () => composerState,
      }),
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        recoveryStore,
        transcriptCache: { put: noop, get: () => null, remove: noop, clear: noop },
      },
      "core/util.js": { randomId: () => `queue-receipt-${++sequence}` },
      "features/api.js": createApiMock((path, payload, requestId) => {
        const response = deferred();
        requests.push({ path, payload, requestId, ...response });
        return response.promise;
      }),
      "features/approval/panel.js": { fitApprovalArea: noop, renderApprovals: noop, renderClaudeControlNotices: noop },
      "features/composer/draft-restore.js": {
        clearSubmittedDraft: (...args) => { clearedDrafts.push(args); draft.text = ""; },
        recoverFailedInput: (...args) => recoverFailedInputFn(...args),
        restorePrivateInputs: asyncNoop,
        restoreDraft: noop,
      },
      "features/composer/input-content.js": { composerInputContent: () => ({ prompt: "" }) },
      "features/composer/metrics.js": {
        closeContextUsageTip: noop, compactUsageDescription: () => "",
        composerMetricNumber: (_s, _k, v, fmt = String) => fmt(v),
        composerMetricsCacheCountdown: () => null, composerMetricsCompact: String,
        composerMetricsDetail: () => null, composerMetricsHasTurn: () => false,
        composerMetricsNumber: () => false,
        composerMetricsTimingSummary: () => ({ timingData: null, details: [], modelDurationDetail: "" }),
        composerMetricsTurnDuration: () => null, composerMetricsTurnTimings: () => null,
        contextUsage: () => null, contextUsageTip: null, fitComposerMetrics: noop,
        fitContextUsageTip: noop, normalizeComposerMetrics: () => null, resetComposerMetrics: noop,
        tokenCount: () => "", updateContextUsage: noop,
      },
      "features/composer/model-catalog.js": {
        activeModelEffortChoices: () => [], catalogModelsForScope: () => [],
        claudePendingSetting: () => "", modelContext: () => ({}), modelContextKey: () => "",
        modelDisplayName: v => v, modelForId: () => null, modelIdentityMatches: (a, b) => a === b,
        modelSearchLabel: v => v, modelSupportsEffort: () => false,
        readModelCatalogForInstance: () => null, reconcileRemoteFastPreference: noop,
        rememberRemoteFastPreference: noop, syncBackendModels: noop,
      },
      "features/composer/new-chat-settings.js": {
        codexCreationDefaults: () => ({}), codexCreationDefaultsKey: () => "",
        loadCodexCreationDefaults: asyncNoop, newAntigravityPermissionMode: () => "",
        newChatPreferenceScope: () => "", newClaudePermissionMode: () => "",
        newCodexPermissionMode: () => "", refreshNewChatBranch: asyncNoop,
        rememberNewChatSettings: noop, rememberedNewChatModel: () => "",
        rememberedNewChatSettings: () => ({}), selectCreatedThread: asyncNoop,
        syncCodexCreationDefaults: noop,
      },
      "features/composer/permissions.js": { loadInstancePermissionCatalog: asyncNoop },
      "features/composer/prompt-editor.js": {
        blurPromptForApproval: noop,
        composerPrompt: () => prompt,
        ensureScheduledPromptSpacing: () => 0,
        focusPromptEditor: node => node?.focus?.(),
        focusPromptEnd: noop,
        insertPmFileMentionAtRange: noop,
        insertPmGoalAtSlash: noop,
        insertPmSkillAtSlash: noop,
        invalidateEditorHeightCache: noop,
        promptDomText: node => String(node?.value || ""),
        promptPlainText: node => String(node?.value || ""),
        promptSelection: () => ({ start: 0, end: 0 }),
        promptSlashSnapshot: () => null,
        replacePromptRange: noop,
        requestPromptEndFocus: noop,
        resizeComposerInput: noop,
        resizeEditorInput: noop,
        sameSkills: () => true,
        serializeComposerPromptParts: text => String(text || ""),
        serializePromptSelectionForClipboard: () => "",
        setPromptSelection: noop,
        skillIdentity: s => `${s?.name || ""}\0${s?.path || ""}`,
        skillNodeKey: s => String(s?.name || ""),
        skillToken: s => `$${s?.name || ""}`,
        skillVisibleName: s => String(s?.name || ""),
        syncPmSkillMentions: noop,
        syncRequestedPromptEndFocus: noop,
        syncSelectedSkillsFromPrompt: noop,
        writePromptContent: noop,
      },
      "features/composer/prompt-optimization-state.js": {
        cancelPromptOptimizationForScope: noop, cancelPromptOptimizationsForThread: noop,
        clearPromptOptimizations: noop, clampPromptOptimizationFileMentions: v => v,
        clampPromptOptimizationInlineQuotes: v => v, clampPromptOptimizationSkills: v => v,
        getPromptOptimizationSettingsDialog: () => null, normalizePromptOptimizationText: v => v,
        promptOptimizationCommandIcon: () => doc.createElement("span"),
        promptOptimizationHosts: new Set(), promptOptimizationNoticeMessage: () => "",
        promptOptimizationScopeKey: () => "", promptOptimizationSignature: () => "",
        promptOptimizationSupported: () => true, promptOptimizationTargetForPane: () => null,
        promptOptimizations: new Map(), prunePromptOptimizations: noop,
        registerPromptOptimizationHost: () => noop, setPromptOptimizationSettingsDialog: noop,
        syncOptimizationHosts: noop, updatePromptOptimizationControl: noop,
      },
      "features/composer/scheduled-message.js": {
        applyScheduledMessageWithdrawal: asyncNoop,
        getScheduledMessageDialog: () => null,
        openScheduledMessagePicker: noop,
        reloadScheduledMessages: asyncNoop,
        renderScheduledMessages: noop,
        submitScheduledMessage: asyncNoop,
      },
      "features/composer/scheduled-state.js": { maxScheduledAtMs: now => now + 86_400_000, scheduledTimeLabel: () => "" },
      "features/composer/send-timing.js": { beginSendTiming: () => null, observeSendTimingQueue: noop },
      "features/conversation/compaction.js": {
        compactContextForThread: asyncNoop, compactionInProgress: () => false,
        compactionLocked: () => false, compactionModelChoice: () => null,
        compactionQueueSendReason: () => "", currentCompaction: () => ({ state: "idle" }),
        renderCompactionBanner: noop,
      },
      "features/conversation/event-sync.js": {
        pendingOpenReadVersion: null,
        pendingPassiveReadThreadId: null,
        resetNotifiedPassiveState: noop,
        scheduleReload: () => refreshes.push("scheduleReload"),
        scheduleSidebarRefresh: noop,
        setPendingOpenReadVersion: noop,
        setPendingPassiveReadThreadId: noop,
      },
      "features/conversation/turn-error.js": {
        appendLinkedText: noop,
        computeRetryChainState: () => ({ suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() }),
        isRetryableTurnError: () => false,
        nativeTurnErrorTexts: () => [],
        parseTurnError: () => null,
        renderActivityErrorItem: () => null,
        renderTurnErrorNotice: () => null,
        turnErrorSignature: () => "",
      },
      "features/goal/composer.js": {
        antigravityUnsupportedGoalControl: () => false,
        dismissGoalComposerRecovery: noop,
        goalComposerReason: () => "",
        goalComposerStorageRecord: r => r,
        goalPayloadForThread: () => null,
        persistGoalComposerRecoveries: noop,
        restoreGoalComposerDrafts: noop,
        restoreGoalComposerRecoveries: noop,
        validGoalComposerDraft: () => true,
      },
      "features/goal/composer-submission.js": {
        applyGoalComposerReceipt: asyncNoop,
        manuallyResolveGoalComposer: asyncNoop,
        renderGoalComposerBanner: noop,
        renderGoalComposerRecovery: noop,
        updateGoalComposerPending: noop,
      },
      "features/goal/status.js": {
        createGoalStatusController: () => ({ render: noop, dispose: noop, reload: asyncNoop, reset: noop }),
        renderGoalPanel: noop,
      },
      "features/messages/message-edit.js": {
        abortIdleMessageEdit: noop,
        applyAcceptedMessageEdit: () => null,
        applyAgyOnboardingFailure: noop,
        applyMessageEditProgress: noop,
        beginMessageEdit: noop,
        cancelMessageEdit: (...args) => cancelMessageEditFn(...args),
        clearCompletedLocalEditReverts: noop,
        consumeLocalEditRevertEcho: () => false,
        get editingMessage() { return editingMessageVal; },
        isLocalMessageEditInFlight: () => false,
        isMessageEditApplied: () => false,
        markMessageEditApplied: noop,
        messageEditor: () => null,
        noteLocalEditReverted: noop,
        noteLocalMessageEditFailed: () => false,
        noteLocalMessageEditStarted: noop,
        prepareHistoryPageEditHandoff: () => null,
        queuedEditSubmittingAction: () => "",
        registerMessageEditRecovery: noop,
        registerTranscriptPersistCanceler: noop,
        setEditingMessage: (...args) => setEditingMessageFn(...args),
        settleLocalEditRevertAfterApply: noop,
        updateMessageEditor: noop,
      },
      "features/messages/user-content.js": {
        loadMessageSkillChoices: noop,
        markVisibleThreadRead: asyncNoop,
        messageCopyText: () => "",
        messageEditText: () => "",
        readMarkRequests: new Map(),
        textContent: item => item?.text || "",
        userDisplayContent: () => "",
        userMessageHasSkills: () => false,
        userMessageSkillOptions: () => [],
      },
      "features/queue/queue.js": {
        applyQueueRead: noop,
        applyQueueReorderResult: noop,
        applyQueueSnapshot: noop,
        applyQueuedSendResult: () => false,
        confirmQueuedSteerDisplay: noop,
        finishQueueDrag: noop,
        isQueuedSendResult: () => false,
        queueDisplayMessages: msgs => msgs || [],
        reconcileQueuedEditRecovery: noop,
        reloadQueue: asyncNoop,
        renderQueueArea: noop,
      },
      "features/queue/queued-edit.js": {
        applyWithdrawnQueuedMessageDraft: noop,
        completeQueuedEditAction: noop,
        finishQueuedMessageEdit: noop,
        submitQueuedMessageEdit: asyncNoop,
      },
      "features/queue/queued-edit-recovery.js": { checkQueuedMessageEdit: async () => null },
      "features/queue/sent-display.js": {
        clearSentMessageDisplays: (...args) => clearSentMessageDisplaysFn(...args),
        confirmSendDisplay: noop,
        confirmedSendDisplayFor: () => null,
        finishSendDisplay: noop,
        reconcileConfirmedInputOrder: items => items,
        reconcileSentMessageDisplays: noop,
        rememberSendDisplay: noop,
        retiredSendPayloads: new WeakSet(),
        sentMessageDisplayFor: () => null,
        sentMessageDisplays: new Map(),
        settleSentMessageDisplays: noop,
        withSentMessageDisplays: source => source,
      },
      "features/session/action-capabilities.js": { antigravityCommandSupported: () => true, claudeCommandSupported: () => true },
      "features/session/capabilities.js": {
        activeBackend: () => {
          const id = mainState.selectedId || "";
          if (mainState.creating) return creationStateMod?.creationBackend || "codex";
          if (claudeThreadIdFn(id)) return "claude";
          if (antigravityThreadIdFn(id)) return "antigravity";
          return "codex";
        },
        antigravityThreadId: id => antigravityThreadIdFn(id),
        anyBackendConnected: () => stateMod?.getConnected() ?? true,
        approvalsAllowed: () => true,
        backendAvailable: () => true,
        backendAvailableFor: () => true,
        backendCapability: () => true,
        backendConnected: () => stateMod?.getConnected() ?? true,
        claudeNativeQueue: () => true,
        claudeThreadId: id => claudeThreadIdFn(id),
        conversationBackend: item => {
          const id = item?.id || "";
          if (item?.backend) return item.backend;
          if (claudeThreadIdFn(id)) return "claude";
          if (antigravityThreadIdFn(id)) return "antigravity";
          return "codex";
        },
        isActiveThread: () => isActiveThreadFn(),
        isAntigravity: () => antigravityThreadIdFn(mainState.selectedId),
        isClaude: () => claudeThreadIdFn(mainState.selectedId),
        isComputerUseActive: () => false,
        isTransportConnected: () => stateMod?.getConnected() ?? true,
        normalizeRelatedView: v => v,
        panePollingEnabled: () => false,
        privateInputScope: s => (s?.device ? JSON.stringify([s.device.id, s.device.createdAtMs]) : null),
        queueCapability: () => true,
        serviceSideThread: () => false,
        sideThreadsEnabled: () => false,
        subagentsEnabled: () => false,
        syncAntigravityForkCapability: () => false,
        syncAntigravityGoalCapability: () => false,
        syncAntigravitySideCapability: () => false,
        temporarySideThread: () => false,
        threadActionReadOnly: () => false,
        threadForkAllowed: (...args) => threadForkAllowedFn(...args),
        threadForkHistoryAllowed: () => true,
        threadOwnedElsewhere: () => false,
        threadReadOnly: () => false,
        threadReadOnlyApartFromOwnership: () => false,
        threadReadOnlyMessage: () => "",
        validRelatedThreadId: id => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id),
      },
      "features/session/instances.js": {
        activeInstanceId: () => creationStateMod?.creationInstanceId || "codex:local",
        availableSessionInstances: () => [],
        conversationInstanceId: () => creationStateMod?.creationInstanceId || "codex:local",
        creationLocationText: () => "",
        enabledInstanceIds: () => [],
        installedSessionInstances: () => [],
        migrateSessionInstances: () => false,
        newChatBackendOptions: () => [],
        reportClaudeRecapDefaults: noop,
        sessionInstanceEnabled: () => true,
        sessionInstanceRequest: null,
        sessionInstances: [],
        sessionTypes: [],
        setSessionInstanceRequest: noop,
        setSessionInstances: noop,
        setSessionTypes: noop,
        threadInstanceConfirmed: () => true,
        threadLocation: () => "",
      },
      "features/session/thread-cache.js": createThreadCacheMock({
        currentThreadDisplay: () => mainState.thread,
      }),
      "features/session/thread-display.js": {
        prefetchReadViews: asyncNoop,
        rememberBackgroundThreadDisplay: noop,
        rememberThreadDisplay: noop,
        restoreReadViews: asyncNoop,
        syncRelatedModelDisplay: noop,
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
    },
  });
  registerCleanup(() => loader.dispose());

  let actionsMod, pendingStoreMod, registryMod, receiptCtxMod, forkMod, auxCtrlMod, sendCtrlMod;
  [
    stateMod,
    actionsMod,
    creationStateMod,
    sendStateMod,
    pendingStateMod,
    pendingStoreMod,
    registryMod,
    receiptCtxMod,
    forkMod,
    pendingMod,
    auxCtrlMod,
    sendCtrlMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/send-state.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/conversation/pending-store.js"),
    loader.importModule("features/conversation/receipt-registry.js"),
    loader.importModule("features/conversation/receipt-context.js"),
    loader.importModule("features/conversation/fork.js"),
    loader.importModule("features/conversation/pending.js"),
    loader.importModule("features/composer/session-aux-controller.js"),
    loader.importModule("features/composer/session-send-controller.js"),
  ]);

  stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, capabilities: {} });
  stateMod.setConnected(true);
  stateMod.setBusy(false);
  stateMod.setStopping(false);

  actionsMod.registerActions({
    closeComposerMenus: noop,
    loadSidebar: async () => { refreshes.push("sidebar"); },
    mutate: (...args) => pendingMod.mutate(...args),
    applyQueuedSendResult: () => false,
    reloadThread: () => mainPane.reloadThread(),
    renderQueueArea: noop,
    renderQueuedEditRecoveryControls: noop,
    resolvePending: (...args) => pendingMod.resolvePending(...args),
    scheduleMessages: () => scheduleMessagesFn(),
    selectThread: (...args) => selectThreadFn(...args),
    updateComposer: noop,
    loadModels: asyncNoop,
  });

  pendingStoreMod.restoreStoredPending();

  const composerState = {
    selectedSkills: [],
    selectedGoal: null,
    selectedScheduledAt: null,
    get sending() { return stateMod.getBusy() === true; },
    set sending(v) { stateMod.setBusy(Boolean(v)); },
    get stopping() { return stateMod.getStopping() === true; },
    set stopping(v) { stateMod.setStopping(Boolean(v)); },
    sendingPayload: null,
    compactingSubmit: false,
  };

  const auxController = auxCtrlMod.createSessionAuxController({
    pane: mainPane,
    capabilities: mainPane.capabilities,
    getThreadId: () => mainState.selectedId,
    isCreating: () => mainState.creating,
    getOwnerScope: () => (stateMod.session?.device ? JSON.stringify([stateMod.session.device.id, stateMod.session.device.createdAtMs]) : null),
    getDraftKey: () => mainState.selectedId,
    dom: { prompt, queuedArea, scheduledArea, goalArea, pendingArea, approvalArea, metricsNode },
    state: composerState,
    attachments: { isLoading: () => false },
    isDisposed: () => false,
    isScopeValid: () => true,
    isMissing: () => false,
    isReadOnly: () => false,
    activeThread: () => mainState.thread,
    activePaneBackend: () => {
      const id = mainState.selectedId || "";
      if (mainState.creating) return creationStateMod.creationBackend;
      if (claudeThreadIdFn(id)) return "claude";
      if (antigravityThreadIdFn(id)) return "antigravity";
      return "codex";
    },
    activePaneInstanceId: () => creationStateMod.creationInstanceId,
    getPendingReceipt: () => sendController?.currentPendingReceipt() ?? null,
    canTakeFocus: () => true,
    draftSnapshot: () => draft,
    rememberDraft: noop,
    restoreDraft: noop,
    updateComposer: noop,
  });

  sendController = sendCtrlMod.createSessionSendController({
    pane: mainPane,
    capabilities: mainPane.capabilities,
    getThreadId: () => mainState.selectedId,
    isCreating: () => mainState.creating,
    getOwnerScope: () => (stateMod.session?.device ? JSON.stringify([stateMod.session.device.id, stateMod.session.device.createdAtMs]) : null),
    getDraftKey: () => mainState.selectedId,
    dom: { prompt, optimizeBtn, fastBtn, ownershipRetryBtn, ownershipReleaseBtn, permissionsBtn, projectSelect: null },
    state: composerState,
    attachments: { isLoading: () => false, snapshot: () => [] },
    isDisposed: () => false,
    isScopeValid: () => true,
    isReadOnly: () => false,
    activeThread: () => mainState.thread,
    activePaneBackend: () => {
      const id = mainState.selectedId || "";
      if (mainState.creating) return creationStateMod.creationBackend;
      if (claudeThreadIdFn(id)) return "claude";
      if (antigravityThreadIdFn(id)) return "antigravity";
      return "codex";
    },
    activePaneInstanceId: () => creationStateMod.creationInstanceId,
    effectiveModelId: () => "",
    effectiveEffort: () => "",
    canTakeFocus: () => true,
    updateComposer: noop,
    renderPendingArea: () => auxController.renderPendingArea(),
    loadScheduledMessages: asyncNoop,
  });

  registerCleanup(() => {
    registryMod.stopReceiptChecks();
    auxController.dispose();
    sendController.dispose();
  });

  const receipt = (index, state, result) => {
    const req = requests[index];
    req.resolve({ requestId: req.requestId, state, result });
  };

  const context = {
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get connected() { return stateMod.getConnected(); },
    set connected(v) { stateMod.setConnected(v); },
    get busy() { return stateMod.getBusy(); },
    set busy(v) { stateMod.setBusy(v); },
    get stopping() { return stateMod.getStopping(); },
    set stopping(v) { stateMod.setStopping(v); },
    get sending() { return sendStateMod.sending; },
    get pending() { return pendingStateMod.pending; },
    set pending(v) {
      pendingStateMod.setPending(v);
      if (v) registryMod.installReceipt(v);
    },
    get selectedId() { return mainState.selectedId; },
    set selectedId(v) { mainState.selectedId = v; },
    get creating() { return mainState.creating; },
    set creating(v) { mainState.creating = v; },
    get thread() { return mainState.thread; },
    set thread(v) { mainState.thread = v; },
    get selectionToken() { return mainState.selectionToken; },
    set selectionToken(v) { mainState.selectionToken = v; mainState.bindingToken = v; },
    get creationBackend() { return creationStateMod.creationBackend; },
    set creationBackend(v) { creationStateMod.assignCreationBackend(v); },
    get creationInstanceId() { return creationStateMod.creationInstanceId; },
    set creationInstanceId(v) { creationStateMod.setCreationInstanceId(v); },
    get creationProject() { return creationStateMod.creationProject; },
    set creationProject(v) { creationStateMod.setCreationProject(v); },
    get editingMessage() { return editingMessageVal; },
    set editingMessage(v) { editingMessageVal = v; },
    set setEditingMessage(fn) { setEditingMessageFn = fn; },
    set cancelMessageEdit(fn) { cancelMessageEditFn = fn; },
    set clearSentMessageDisplays(fn) { clearSentMessageDisplaysFn = fn; },
    set selectThread(fn) { selectThreadFn = fn; },
    set scheduleMessages(fn) { scheduleMessagesFn = fn; },
    set confirmAction(fn) { confirmActionFn = fn; },
    set recoverFailedInput(fn) { recoverFailedInputFn = fn; },
    set antigravityThreadId(fn) { antigravityThreadIdFn = fn; },
    set claudeThreadId(fn) { claudeThreadIdFn = fn; },
    set threadForkAllowed(fn) { threadForkAllowedFn = fn; },
    set getConversationPanesForThread(fn) { getConversationPanesForThreadFn = fn; },
    set notifySidePanesReceiptChanged(fn) { notifySidePanesReceiptChangedFn = fn; },
    privateInputScope: s => (s?.device ? JSON.stringify([s.device.id, s.device.createdAtMs]) : null),
    mutate: (...args) => pendingMod.mutate(...args),
    resolvePending: (...args) => pendingMod.resolvePending(...args),
    savePending: (...args) => pendingStoreMod.savePending(...args),
    allReceipts: () => registryMod.allReceipts(),
    receiptForPayload: (...args) => registryMod.receiptForPayload(...args),
    installReceipt: (...args) => registryMod.installReceipt(...args),
    syncReceiptSelection: () => registryMod.syncReceiptSelection(),
    captureReceiptOwner: (...args) => receiptCtxMod.captureReceiptOwner(...args),
    beginReceiptActivity: (...args) => receiptCtxMod.beginReceiptActivity(...args),
    syncReceiptActivity: (...args) => receiptCtxMod.syncReceiptActivity(...args),
    receiptNotice: (...args) => receiptCtxMod.receiptNotice(...args),
    clearStoredReceipts: (...args) => receiptCtxMod.clearStoredReceipts(...args),
    forkAvailable: (...args) => forkMod.forkAvailable(...args),
    forkThread: (...args) => forkMod.forkThread(...args),
    openForkResult: (...args) => forkMod.openForkResult(...args),
    renderPending: () => auxController.renderPendingArea(),
    isReceiptSending: active => sendController.isReceiptSending(active),
  };

  return {
    context,
    disk,
    draft,
    requests,
    notices,
    refreshes,
    selections,
    focused,
    timers,
    clearedDrafts,
    area: pendingArea,
    receipt,
  };
}

const forkResultFixture = {
  ok: true,
  status: "created",
  sourceThreadId: "main",
  threadId: "fork-new",
  conversationId: "fork-new",
};

test("分支创建只提交一次，不发送旧消息，成功后打开新会话并聚焦，保留源草稿", async () => {
  const h = await createQueuedReceiptHarness();
  const c = h.context;
  const original = h.draft.text;
  const request = c.forkThread("old-turn");
  await settle(2);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].path, "/api/action/forkThread");
  assert.deepEqual(JSON.parse(JSON.stringify(h.requests[0].payload)), { threadId: "main", turnId: "old-turn" });
  assert.equal(JSON.parse(h.disk.getItem("elves-pending")).action, "forkThread");
  await c.forkThread();
  assert.equal(h.requests.length, 1);
  h.receipt(0, "completed", forkResultFixture);
  await request;
  assert.deepEqual(h.selections, ["fork-new"]);
  assert.deepEqual(h.focused, ["fork-new"]);
  assert.equal(h.draft.text, original);
  assert.equal(h.clearedDrafts.length, 0);
  await c.openForkResult(
    {
      payload: { threadId: "main" },
      deviceId: c.session.device.id,
      operationScope: c.privateInputScope(c.session),
      selectionToken: c.selectionToken,
    },
    { ...forkResultFixture, permissionWarning: "分支已创建，权限保存失败" },
  );
  assert.ok(h.notices.some(value => value.error && value.message.includes("权限保存失败")));
});

test("分支结果未知或刷新后只查原回执，切换会话和授权后不强制跳转", async () => {
  const h = await createQueuedReceiptHarness();
  const c = h.context;
  const operation = c.forkThread();
  await settle(2);
  h.receipt(0, "unknown", { outcomeUnknown: true, message: "创建结果待核对" });
  await operation;
  assert.ok(c.pending);
  const restored = await createQueuedReceiptHarness({ disk: h.disk });
  assert.equal(restored.context.pending.action, "forkThread", "分支回执在页面重开后有效");
  restored.context.selectedId = "another";
  restored.context.selectionToken = "selected-b";
  const check = restored.context.resolvePending();
  await settle(2);
  assert.match(restored.requests[0].path, /^\/api\/receipts\//);
  restored.receipt(0, "completed", forkResultFixture);
  await check;
  assert.equal(restored.context.pending, null);
  assert.deepEqual(restored.selections, []);
  assert.equal(restored.context.selectedId, "another");
  assert.equal(restored.clearedDrafts.length, 0);
  assert.deepEqual(h.selections, []);
  const stale = await createQueuedReceiptHarness();
  const request = stale.context.forkThread();
  await settle(2);
  stale.context.session = { device: { id: "new-device", createdAtMs: 2 } };
  stale.receipt(0, "completed", forkResultFixture);
  await request;
  assert.deepEqual(stale.selections, []);
});

test("分支回执串会话时保留原请求，不导航、不重新创建", async () => {
  const h = await createQueuedReceiptHarness();
  const c = h.context;
  const operation = c.forkThread();
  await settle(2);
  h.receipt(0, "completed", { ...forkResultFixture, sourceThreadId: "foreign" });
  await operation;
  assert.ok(c.pending);
  assert.deepEqual(h.selections, []);
  assert.equal(h.requests.filter(request => request.path.startsWith("/api/action/")).length, 1);
  if (h.requests[1]) {
    h.receipt(1, "unknown", { outcomeUnknown: true });
    await settle(2);
  }
});

test("AGY 主会话按 ACP session/fork 能力开放分支，受运行/压缩/审批门控并按实例同步能力", async () => {
  const mainPane = {
    mode: "main",
    state: {
      thread: {
        id: "antigravity-main-1",
        nativeId: "native-1",
        backend: "antigravity",
        instanceId: "antigravity:local",
        viewKind: "main",
        capabilities: { forkThread: false, forkHistory: false },
        nativeCapabilities: { goal: false, compact: true, fork: null },
      },
    },
  };
  let turns = new Map([["t1", { id: "t1", status: "completed" }]]);
  await withHarnessMocks({
    "ui/dom.js": createDomHelperMock(createMockDocument()),
    "core/actions.js": {
      closeComposerMenus: noop, loadSidebar: asyncNoop, mutate: asyncNoop, selectThread: asyncNoop, updateComposer: noop,
    },
    "core/pane-registry.js": createPaneRegistryMock({
      getConversationPanesForThread: id => (id === mainPane.state.thread?.id ? [mainPane] : []),
      readMainSessionState: () => ({
        selectedId: "antigravity-main-1",
        creating: false,
        thread: mainPane.state.thread,
        turns,
      }),
    }),
    "features/composer/creation-state.js": { creationBackend: "antigravity" },
    "features/composer/composer-rules.js": { isThreadOwnedElsewhere: () => false },
    "features/composer/prompt-editor.js": { focusPromptEditor: noop },
    "features/conversation/pending-state.js": { pending: null },
    "features/conversation/receipt-context.js": { receiptNotice: noop },
    "features/session/instances.js": {
      activeInstanceId: () => "antigravity:local",
      conversationInstanceId: () => "antigravity:local",
      sessionInstanceEnabled: () => true,
    },
    "features/session/thread-cache.js": { currentThreadDisplay: () => mainPane.state.thread },
    "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
  }, async loader => {
    const [stateMod, capMod, forkMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/session/capabilities.js"),
      loader.importModule("features/conversation/fork.js"),
    ]);
    stateMod.setSession({ device: { id: "dev-1" }, readOnly: false });
    stateMod.setConnected(true);
    stateMod.setBusy(false);
    stateMod.setStopping(false);

    // 1) 未宣告 fork 能力时不开放；收到同实例探测结果后同步启用（1.5.27 保持 forkHistory=false，1.5.28 同步开放 forkHistory=true）
    assert.equal(capMod.threadForkAllowed(), false);
    assert.equal(capMod.threadForkHistoryAllowed(), false);
    assert.equal(capMod.syncAntigravityForkCapability("antigravity:wsl:other", true), false, "跨实例探测结果不得串改当前实例");
    assert.equal(capMod.threadForkAllowed(), false);
    assert.equal(capMod.syncAntigravityForkCapability("antigravity:local", true), true);
    assert.equal(capMod.threadForkAllowed(), true);
    assert.equal(forkMod.forkAvailable(), true);
    assert.equal(capMod.threadForkHistoryAllowed(), false, "旧版未声明 forkHistory 时禁止较早历史轮次分支");
    assert.equal(capMod.syncAntigravityForkCapability("antigravity:local", true, true), true);
    assert.equal(capMod.threadForkHistoryAllowed(), true, "1.5.28+ 声明 forkHistory=true 后应同步开放历史轮次分支");
    assert.equal(capMod.syncAntigravityForkCapability("antigravity:local", true, false), true);
    assert.equal(capMod.threadForkHistoryAllowed(), false, "降级声明 forkHistory=false 后应收回历史轮次分支");

    // 1b) 分批乱序到达：先收到 forkHistory=true、再收到 fork=true 时，不得把 forkHistory 永久锁死在 false
    mainPane.state.thread = {
      ...mainPane.state.thread,
      capabilities: { forkThread: false, forkHistory: false },
      nativeCapabilities: { goal: false, compact: true, fork: null },
    };
    assert.equal(capMod.syncAntigravityForkCapability("antigravity:local", undefined, true), true);
    assert.equal(mainPane.state.thread.nativeCapabilities.forkHistory, true);
    assert.equal(capMod.threadForkHistoryAllowed(), false, "fork 尚未就绪前保持关闭");
    assert.equal(capMod.syncAntigravityForkCapability("antigravity:local", true), true);
    assert.equal(capMod.threadForkAllowed(), true);
    assert.equal(capMod.threadForkHistoryAllowed(), true, "随后收到 fork=true 后应根据已保存的 nativeCapabilities.forkHistory 开放历史轮次分支");
    assert.equal(capMod.syncAntigravityForkCapability("antigravity:local", false), true);
    assert.equal(capMod.threadForkHistoryAllowed(), false, "fork 变为 false 时必须同步收回 forkHistory");
    assert.equal(capMod.syncAntigravityForkCapability("antigravity:local", true), true);
    assert.equal(capMod.threadForkHistoryAllowed(), true, "fork 恢复 true 时应继续保持历史轮次分支可用");

    // 2) AGY 运行中、被动唤醒、压缩中、存在审批或存在进行中轮次时，forkAvailable 必须返回 false
    mainPane.state.thread = { ...mainPane.state.thread, status: { type: "active" } };
    assert.equal(forkMod.forkAvailable(), false);
    mainPane.state.thread = { ...mainPane.state.thread, status: { type: "idle" }, passiveActiveTurnId: "t2" };
    assert.equal(forkMod.forkAvailable(), false);
    mainPane.state.thread = { ...mainPane.state.thread, passiveActiveTurnId: null, compaction: { state: "running" } };
    assert.equal(forkMod.forkAvailable(), false);
    mainPane.state.thread = { ...mainPane.state.thread, compaction: { state: "idle" }, requests: [{ id: "req-1" }] };
    assert.equal(forkMod.forkAvailable(), false);
    mainPane.state.thread = { ...mainPane.state.thread, requests: [] };
    turns = new Map([["t1", { id: "t1", status: "inProgress" }]]);
    assert.equal(forkMod.forkAvailable(), false);
    turns = new Map([["t1", { id: "t1", status: "completed" }]]);
    assert.equal(forkMod.forkAvailable(), true);

    // 3) 子智能体、外部占用只读、无 nativeId 或 nativeId 为 undefined 时禁止开放分支
    mainPane.state.thread = { ...mainPane.state.thread, nativeId: "", capabilities: { forkThread: false, forkHistory: false }, nativeCapabilities: { fork: null } };
    assert.equal(capMod.syncAntigravityForkCapability("antigravity:local", true), true);
    assert.equal(mainPane.state.thread.capabilities.forkThread, false, "尚无 nativeId 时不得误开 forkThread");
    mainPane.state.thread = { id: "antigravity-main-1", backend: "antigravity", instanceId: "antigravity:local", viewKind: "main", capabilities: { forkThread: false, forkHistory: false }, nativeCapabilities: { fork: null } };
    assert.equal(capMod.syncAntigravityForkCapability("antigravity:local", true), true);
    assert.equal(mainPane.state.thread.capabilities.forkThread, false, "缺失 nativeId（undefined）时不得误开 forkThread");
    mainPane.state.thread = { ...mainPane.state.thread, nativeId: "native-1", viewKind: "subagent", capabilities: { forkThread: true, forkHistory: false } };
    assert.equal(capMod.threadForkAllowed(), false);
  });
});

test("AGY 分批收到 thread/settings/updated（forkHistory 与 fork 乱序到达）时仍正确开放历史轮次分支", async () => {
  const { mergeThreadMetaEvent } = await import("../../assets/harness/features/conversation/session-model.js");
  const baseThread = {
    id: "antigravity-main-split",
    nativeId: "native-split-1",
    backend: "antigravity",
    instanceId: "antigravity:local",
    viewKind: "main",
    capabilities: { forkThread: false, forkHistory: false },
    nativeCapabilities: { goal: false, compact: true, fork: null },
  };
  // 1) session-model.js：先到 forkHistory=true，再到 fork=true，再撤回 fork=false
  const step1 = mergeThreadMetaEvent(baseThread, "thread/settings/updated", {
    threadId: baseThread.id,
    nativeCapabilities: { forkHistory: true },
  });
  assert.equal(step1.nativeCapabilities.forkHistory, true);
  assert.equal(step1.capabilities.forkHistory, false, "fork 尚未就绪前 forkHistory 保持 false");
  const step2 = mergeThreadMetaEvent(step1, "thread/settings/updated", {
    threadId: baseThread.id,
    nativeCapabilities: { fork: true },
  });
  assert.equal(step2.capabilities.forkThread, true);
  assert.equal(step2.capabilities.forkHistory, true, "session-model 收到后续 fork=true 时应结合已保存 forkHistory 开放历史分支");
  const step3 = mergeThreadMetaEvent(step2, "thread/settings/updated", {
    threadId: baseThread.id,
    nativeCapabilities: { fork: false },
  });
  assert.equal(step3.capabilities.forkThread, false);
  assert.equal(step3.capabilities.forkHistory, false, "fork 降级为 false 时必须收回 forkHistory");

  // 2) live-ingest.js：同步验证后台 liveStore 接收分批 thread/settings/updated
  await withHarnessMocks({
    "diagnostics.js": createDiagnosticsMock(),
    "core/pane-registry.js": createPaneRegistryMock(),
    "features/appearance/theme.js": {
      appearance: { liveThreadCacheLimit: 4 },
      liveThreadCacheDefault: 4,
      liveThreadCacheMin: 1,
      liveThreadCacheMax: 20,
    },
    "features/approval-state.js": { blockingRequestState: { active: null, queue: [] } },
    "features/conversation/compaction.js": { receiveCompactionLifecycle: noop },
    "features/conversation/history-state.js": {
      completedItem: i => i?.completed === true,
      normalizeDisplayedTurnItems: items => (Array.isArray(items) ? items : []),
      normalizeDisplayedUserMessage: item => item,
      storedTranscriptEventTypes: new Set(),
      transcriptEventTypes: new Set(),
    },
    "features/conversation/transcript-events.js": {
      enrichTurnTranscriptEvents: t => t,
      mergeItemProjection: (prev, item) => (prev?.completed ? prev : item),
      mergeTranscriptEventEntry: noop,
    },
    "features/queue/sent-display.js": { reconcileConfirmedInputOrder: items => items },
  }, async loader => {
    const [liveStoreMod, liveIngestMod] = await Promise.all([
      loader.importModule("features/conversation/live-store.js"),
      loader.importModule("features/conversation/live-ingest.js"),
    ]);
    liveStoreMod.putLiveThreadStore("scope-split", baseThread.id, {
      thread: JSON.parse(JSON.stringify(baseThread)),
      turns: [],
      hydrated: true,
      syncState: "live",
    });
    liveIngestMod.ingestBackgroundThreadEvent("scope-split", { method: "thread/settings/updated" }, {
      threadId: baseThread.id,
      nativeCapabilities: { forkHistory: true },
    });
    assert.equal(liveStoreMod.getLiveThreadStore("scope-split", baseThread.id).thread.capabilities.forkHistory, false);
    liveIngestMod.ingestBackgroundThreadEvent("scope-split", { method: "thread/settings/updated" }, {
      threadId: baseThread.id,
      nativeCapabilities: { fork: true },
    });
    assert.equal(liveStoreMod.getLiveThreadStore("scope-split", baseThread.id).thread.capabilities.forkThread, true);
    assert.equal(
      liveStoreMod.getLiveThreadStore("scope-split", baseThread.id).thread.capabilities.forkHistory,
      true,
      "live-ingest 收到后续 fork=true 时必须开放 forkHistory",
    );
  });
});

test("AGY 正文渲染（forkHistory=false）仅在最后一条已结束回复生成 ⋯ 分支菜单，较早历史与运行中不生成", async () => {
  const runScenario = async ({ backend, capabilities, turns, active = false }) => {
    const doc = createMockDocument();
    const root = Object.assign(doc.createElement("div"), { className: "messages", scrollHeight: 0, scrollTop: 0, clientHeight: 400 });
    const actionsByItem = new Map();
    const forkCalls = [];
    const threadId = backend === "antigravity" ? "antigravity-render-fork" : "codex-render-fork";
    const thread = { id: threadId, backend, viewKind: "main", capabilities };
    const turnMap = new Map(turns.map(t => [t.id, t]));
    const pane = {
      mode: "main",
      root,
      threadId,
      turns: turnMap,
      followMessages: true,
      sessionPlan: null,
      creating: false,
      thread,
      capabilities: { allowFork: true, allowEdit: true },
      renderedItems: new Map(),
      renderedTurns: new Map(),
      renderedActivities: new Map(),
      olderCursor: null,
      historyError: "",
      historyInitialized: true,
      backend,
      getSortedTurns: () => turns,
      isActiveThread: () => active,
      compactionLocked: () => false,
      isReadOnly: () => false,
    };
    await withHarnessMocks({
      "markdown.js": {
        clearScrollShrinkBuffer: noop,
        noteScrollShrinkBaseline: () => null,
        settleScrollAfterContentChange: () => false,
        stripGoalSentinelForDisplay: text => text,
      },
      "features/messages/message-actions.js": {
        renderMessageActions(_node, item, options, callbacks) {
          actionsByItem.set(item.id, { options, callbacks });
        },
      },
      "background-tasks.js": { visibleTaskTurn: t => t },
      "ui/clipboard.js": { copyText: noop },
      "ui/dom.js": createDomHelperMock(doc),
      "ui/icons.js": createIconsMock(doc),
      "ui/notice.js": { notice: noop },
      "ui/scroll-follow.js": { restoreTrackedScrollersIn: noop },
      "ui/state-block.js": { syncExclusiveEmptyStage: noop },
      "core/actions.js": {
        renderItem: item => { const n = doc.createElement("div"); n.className = `item-${item.type}`; return n; },
        selectThread: asyncNoop,
      },
      "core/pane-registry.js": createPaneRegistryMock({
        getMainConversationPane: () => pane,
        readMainSessionState: () => ({ selectedId: threadId, creating: false, thread, turns: turnMap }),
      }),
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        transcriptCache: { put: noop, get: () => null, remove: noop, clear: noop },
      },
      "features/approval-state.js": { blockingRequestState: { active: null, queue: [] }, replaceBlockingRequests: noop },
      "features/composer/options-state.js": { setSelectedEffort: noop, setSelectedModel: noop },
      "features/composer/prompt-editor.js": { resizeEditorInput: noop },
      "features/composer/skill-catalog.js": { skillRenderVersion: 0 },
      "features/composer/send-timing.js": { observeSendTimingMessages: noop },
      "features/conversation/fork.js": {
        forkAvailable: () => !active,
        forkThread: (turnId, tid) => forkCalls.push({ turnId, tid }),
      },
      "features/conversation/history-state.js": {
        historyLoadButton: () => doc.createElement("button"),
        legacySentDisplayTurn: () => false,
        renderTurnPlan: () => null,
        setRecentHistoryPage: noop,
        threadInlineError: () => null,
        visibleMessageAnchor: () => null,
      },
      "features/conversation/live-store.js": {
        cloneTurnsMap: m => new Map(m),
        getLiveThreadStore: () => null,
        removeLiveThreadStore: noop,
        takeLiveThreadView: () => null,
      },
      "features/conversation/stream-pacer.js": {
        feedStreamText: noop,
        pruneStreamPacer: noop,
        seedStreamPacerFromTurns: noop,
        streamPacerRenderState: () => ({ active: false, displayedLength: 0, targetLength: 0 }),
      },
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/selection-state.js": {
        relatedReturnTranscript: null, setRelatedReturnTranscript: noop, welcomeNode: null,
      },
      "features/conversation/transcript-events.js": {
        compactionAfterTurn: () => false,
        replaceTranscriptEvents: noop,
        transcriptEventTypes: new Set(),
      },
      "features/conversation/turn-error.js": {
        computeRetryChainState: () => ({ suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() }),
        nativeTurnErrorTexts: () => [],
        renderTurnErrorNotice: () => null,
        turnErrorSignature: () => "",
      },
      "features/messages/activity-state.js": {
        activityPresentation: () => ({ live: false }),
        claudeTurnAwaitingStart: () => false,
        finalMessageIndex: t => {
          for (let i = (t.items || []).length - 1; i >= 0; i--) {
            if (t.items[i].type === "agentMessage") return i;
          }
          return -1;
        },
        syncActivityTimer: noop,
      },
      "features/messages/activity.js": { renderActivity: () => { const n = doc.createElement("div"); n.className = "activity"; return n; } },
      "features/messages/edited-files.js": { renderEditedFiles: () => null },
      "features/messages/item-presentation.js": {
        reasoningPreviewText: () => "",
        reconcileChildren: (parent, next) => { parent.replaceChildren(...next); },
      },
      "features/messages/media-state.js": {
        itemMediaReadVersion: () => 0, markdownRenderVersion: 0, scheduleMermaidBlocks: noop,
      },
      "features/messages/media.js": { resolvePendingFileReferencesInRoot: noop },
      "features/messages/message-edit.js": {
        abortIdleMessageEdit: noop, beginMessageEdit: noop, editingMessage: null,
        isLocalMessageEditInFlight: () => false, updateMessageEditor: noop,
      },
      "features/messages/question-reply.js": { claudeQuestionReplies: () => null },
      "features/messages/subagents.js": { isSubagentItem: () => false, subagentTool: () => "" },
      "features/messages/user-content.js": {
        loadMessageSkillChoices: noop,
        messageCopyText: () => "",
        textContent: item => item?.text || "",
        userMessageHasSkills: () => false,
      },
      "features/queue/state.js": { editingQueuedMessage: null },
      "features/session/action-capabilities.js": { threadSentMessageEditAllowed: () => false },
      "features/session/capabilities.js": {
        claudeThreadId: () => false,
        normalizeRelatedView: v => v,
        privateInputScope: () => "scope-fork",
        subagentsEnabled: () => false,
        threadForkAllowed: () => thread.capabilities?.forkThread === true,
        threadForkHistoryAllowed: () => thread.capabilities?.forkHistory !== false,
      },
      "features/session/related-state.js": {
        relatedSessionView: null, relatedThreadViews: new Map(), setRelatedSessionView: noop,
      },
      "features/session/related.js": { syncRelatedSessionLayout: noop },
      "features/session/thread-cache.js": { currentThreadDisplay: () => thread, readScope: "scope-fork" },
      "features/shell-state.js": { messagesWidthAnchor: null },
    }, async loader => {
      const [stateMod, historyViewMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("features/conversation/history-view.js"),
      ]);
      stateMod.setSession({ device: { id: "dev-1", createdAtMs: 1 } });
      stateMod.setConnected(true);
      stateMod.setBusy(false);
      stateMod.setStopping(false);
      historyViewMod.renderMessages(true, pane);
    }, { globals: { document: doc } });
    return { actionsByItem, forkCalls };
  };

  const twoCompletedTurns = [
    {
      id: "turn-1",
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "q1" }] },
        { id: "a1", type: "agentMessage", status: "completed", text: "r1" },
      ],
    },
    {
      id: "turn-2",
      status: "completed",
      items: [
        { id: "u2", type: "userMessage", content: [{ type: "text", text: "q2" }] },
        { id: "a2", type: "agentMessage", status: "completed", text: "r2" },
      ],
    },
  ];

  // 1) AGY 空闲两轮：仅最后一轮 turn-2 回复开放 forkSupported，较早 turn-1 不开放
  const agyIdle = await runScenario({
    backend: "antigravity",
    capabilities: { forkThread: true, forkHistory: false },
    turns: twoCompletedTurns,
    active: false,
  });
  assert.equal(agyIdle.actionsByItem.get("a1").options.forkSupported, false, "AGY 较早历史回复不得开放分支按钮");
  assert.equal(agyIdle.actionsByItem.get("a2").options.forkSupported, true, "AGY 最后一条已结束回复必须开放分支按钮");
  assert.equal(agyIdle.actionsByItem.get("a2").options.forkDisabled, false);
  agyIdle.actionsByItem.get("a2").callbacks.fork("turn-2");
  assert.deepEqual(agyIdle.forkCalls, [{ turnId: "turn-2", tid: "antigravity-render-fork" }]);

  // 2) AGY 出现运行中新轮次 turn-3：前一轮 turn-2 不再是最新进度，必须隐藏分支入口
  const agyRunning = await runScenario({
    backend: "antigravity",
    capabilities: { forkThread: true, forkHistory: false },
    turns: [
      ...twoCompletedTurns,
      { id: "turn-3", status: "inProgress", items: [{ id: "u3", type: "userMessage", content: [{ type: "text", text: "q3" }] }] },
    ],
    active: true,
  });
  assert.equal(agyRunning.actionsByItem.get("a1").options.forkSupported, false);
  assert.equal(agyRunning.actionsByItem.get("a2").options.forkSupported, false, "AGY 新轮运行中时，上一轮已结束回复不得开放分支");

  // 2b) AGY 末轮为纯压缩轮次（无 agentMessage）：较早的 turn-2 不再是最后一轮，不得开放分支入口
  const agyTrailingCompact = await runScenario({
    backend: "antigravity",
    capabilities: { forkThread: true, forkHistory: false },
    turns: [
      ...twoCompletedTurns,
      { id: "agy-compact-turn-3", status: "completed", items: [{ id: "cmp-1", type: "contextCompaction", status: "completed", source: "manual" }] },
    ],
    active: false,
  });
  assert.equal(agyTrailingCompact.actionsByItem.get("a2").options.forkSupported, false, "AGY 末轮为压缩轮次时，前一轮回复不得开放分支按钮");

  // 3) Codex 保持任意历史已结束回复均可分支
  const codexIdle = await runScenario({
    backend: "codex",
    capabilities: { forkThread: true },
    turns: twoCompletedTurns,
    active: false,
  });
  assert.equal(codexIdle.actionsByItem.get("a1").options.forkSupported, true);
  assert.equal(codexIdle.actionsByItem.get("a2").options.forkSupported, true);
});

// 用户要求（2026-11-25）：Claude 消息的送达结果由 Harness 自己判定，不再让用户“查回执”或“已人工确认”。
async function claudeSendReceiptHarness(options = {}) {
  const h = await createQueuedReceiptHarness(options);
  const { context } = h;
  const recovered = [];
  const threadId = "claude-11111111-1111-4111-8111-111111111111";
  context.session = { ...context.session, capabilities: { queueSendRecovery: true } };
  context.selectedId = threadId;
  context.thread = { id: threadId, backend: "claude" };
  context.recoverFailedInput = async record => { recovered.push(record); };
  const pendingSend = (action = "send", id = threadId, age = 60000) => ({
    id: "send-receipt-1",
    action,
    deviceId: "device-a",
    time: Date.now() - age,
    selectionToken: "selected-a",
    payload: { threadId: id, clientUserMessageId: "client-1", prompt: "原文" },
    draft: { text: "原文", skills: [], attachments: [], goalMode: null },
  });
  const answer = (index, value) => h.requests[index].resolve(value);
  return { ...h, threadId, recovered, pendingSend, settle: () => settle(8), answer };
}

test("Claude 明确未派发证据才恢复输入并解除锁定，不重发也不要求人工核对", async () => {
  for (const action of ["send", "editMessage"]) {
    const h = await claudeSendReceiptHarness(), { context } = h;
    context.pending = h.pendingSend(action);
    const resolving = context.resolvePending();
    await h.settle();
    h.answer(0, { requestId: "send-receipt-1", state: "unknown", result: { message: "送达状态未知" } });
    await h.settle();
    assert.equal(h.requests[0].path, "/api/receipts/send-receipt-1");
    assert.equal(h.requests[1].path, "/api/read/sendState");
    h.answer(1, { threadId: h.threadId, clientUserMessageId: "client-1", confirmed: false, deliveryState: "unknown" });
    await h.settle();
    assert.equal(h.requests[2].path, "/api/read/sendState", "确认未命中后再读一次服务端的结案判定");
    h.answer(2, { threadId: h.threadId, clientUserMessageId: "client-1", confirmed: false, deliveryState: "notDelivered", notSent: true });
    await resolving;
    assert.equal(h.recovered.length, 1, `${action}：输入必须恢复`);
    assert.equal(context.pending, null, `${action}：锁定必须解除`);
    assert.match(h.notices.at(-1).message, /消息没有送达/);
    assert.equal(h.notices.at(-1).error, true);
    assert.ok(!h.requests.some(request => request.path.startsWith("/api/action/")), "绝不自动重发");
    assert.equal(h.timers.size, 0, "已结案，不再轮询");
  }
});

test("Claude 旧超时结案、串会话或明确未知均不能当作未派发：继续只读核对且不重发", async () => {
  for (const invalid of [{ threadId: "claude-other", notSent: true }, {}, { notSent: true, outcomeUnknown: true }]) {
    const h = await claudeSendReceiptHarness(), { context } = h;
    context.pending = h.pendingSend();
    const resolving = context.resolvePending();
    await h.settle();
    h.answer(0, { requestId: "send-receipt-1", state: "unknown", result: {} });
    await h.settle();
    h.answer(1, { threadId: h.threadId, clientUserMessageId: "client-1", confirmed: false, deliveryState: "unknown" });
    await h.settle();
    h.answer(2, { threadId: h.threadId, clientUserMessageId: "client-1", confirmed: false, deliveryState: "notDelivered", ...invalid });
    await resolving;
    assert.equal(h.recovered.length, 0);
    assert.equal(context.pending.id, "send-receipt-1");
    assert.deepEqual([...h.timers.values()].map(timer => timer.delay), [5000], "5 秒后只读核对");
    assert.ok(h.requests.every(request => !request.path.startsWith("/api/action/")));
  }
});

test("Claude 正常等待数分钟不提示，真正未知才展示恢复入口，不改 Codex 异常核对", async () => {
  const h = await claudeSendReceiptHarness(), { context } = h;
  const bannerButtons = () => h.area.children[0]?.querySelectorAll("button") || [];
  context.pending = h.pendingSend("send", h.threadId, 6000);
  context.renderPending();
  assert.equal(h.area.children.length, 0);
  context.pending.receiptState = "unknown";
  context.renderPending();
  assert.match(h.area.children[0].textContent, /正在确认消息送达，确认后会自动更新/);
  assert.deepEqual(bannerButtons(), [], "自动结案期间没有任何需要用户处理的按钮");

  h.area.replaceChildren();
  context.pending.time -= 175000;
  context.renderPending();
  assert.deepEqual(bannerButtons().map(node => node.label), ["放弃等待"]);

  // 历史编辑同样；非 Claude 会话保持原有的人工核对入口。
  h.area.replaceChildren();
  context.pending = h.pendingSend("editMessage", h.threadId, 6000);
  context.pending.receiptState = "unknown";
  context.renderPending();
  assert.deepEqual(bannerButtons(), []);
  h.area.replaceChildren();
  context.selectedId = "codex-thread";
  context.thread = { id: "codex-thread", backend: "codex" };
  context.pending = h.pendingSend("send", "codex-thread", 6000);
  context.pending.receiptState = "unknown";
  context.renderPending();
  assert.deepEqual(bannerButtons().map(node => node.label), ["查回执", "已人工确认"]);
});

test("AGY 正常等原生消息时不显示回执横幅；真正送达未知才自动核对，同条接受后静默结束", async () => {
  const h = await claudeSendReceiptHarness(), { context } = h;
  const id = "antigravity-11111111-1111-4111-8111-111111111111";
  context.selectedId = id;
  context.thread = { id, backend: "antigravity" };
  context.antigravityThreadId = value => value === id;
  context.pending = { ...h.pendingSend("send", id, 60000), agySending: true };
  context.renderPending();
  assert.equal(h.area.children.length, 0, "正常等待即使满一分钟也不是异常或人工回执");
  const resolving = context.resolvePending();
  await h.settle();
  h.answer(0, { requestId: context.pending.id, state: "unknown", result: {} });
  await h.settle();
  context.renderPending();
  assert.equal(h.area.children.length, 0, "先只读核对原生证据，避免临时闪出待确认横幅");
  h.answer(1, {
    threadId: id, clientUserMessageId: "client-1", confirmed: true,
    deliveryState: "accepted", messageId: "native-message",
  });
  await resolving;
  assert.equal(context.pending, null);
  assert.deepEqual(h.notices, []);
  assert.ok(h.requests.every(request => !request.path.startsWith("/api/action/")));
});

test("AGY 迟到的原生拒绝只提示原文一次，不重复查询送达或重发", async () => {
  const h = await claudeSendReceiptHarness(), { context } = h;
  const id = "antigravity-11111111-1111-4111-8111-111111111111", raw = " Native error\n  detail ";
  context.selectedId = id;
  context.thread = { id, backend: "antigravity" };
  context.antigravityThreadId = value => value === id;
  context.pending = { ...h.pendingSend("send", id), agySending: true };
  const resolving = context.resolvePending();
  await h.settle();
  h.answer(0, { requestId: context.pending.id, state: "unknown", result: {} });
  await h.settle();
  h.answer(1, { threadId: id, clientUserMessageId: "client-1", confirmed: false, deliveryState: "failed", message: raw });
  await resolving;
  assert.equal(context.pending, null);
  assert.equal(h.recovered.length, 1);
  assert.deepEqual(h.notices, [{ message: raw, error: true }]);
  assert.deepEqual(h.requests.map(r => r.path), ["/api/receipts/send-receipt-1", "/api/read/sendState"]);
});

test("AGY editMessage 回执 404 时继续走 sendState 自动核对，确认后关闭行内编辑并强刷会话", async () => {
  const id = "antigravity-11111111-1111-4111-8111-111111111111";
  const h = await claudeSendReceiptHarness({ initialEditingMessage: { threadId: id, turnId: "t1", messageId: "m1", text: "修改稿" } });
  const { context } = h;
  let canceled = 0, selected = 0, cleared = 0;
  context.selectedId = id;
  context.thread = { id, backend: "antigravity" };
  context.antigravityThreadId = value => value === id;
  context.cancelMessageEdit = () => { canceled += 1; context.editingMessage = null; };
  context.clearSentMessageDisplays = () => { cleared += 1; };
  context.selectThread = async () => { selected += 1; };
  context.pending = h.pendingSend("editMessage", id, 6000);
  const resolving = context.resolvePending();
  await h.settle();
  h.requests[0].reject(Object.assign(new Error("not found"), { code: 404 }));
  await h.settle();
  assert.equal(h.requests[1].path, "/api/read/sendState", "editMessage 遇 404 必须自动调用 /api/read/sendState 核对");
  h.answer(1, {
    threadId: id, clientUserMessageId: "client-1", confirmed: true,
    deliveryState: "accepted", messageId: "native-edited-msg",
  });
  await resolving;
  assert.equal(context.pending, null);
  assert.equal(canceled, 1, "核对成功后必须退出行内编辑态");
  assert.equal(cleared, 1);
  assert.equal(selected, 1, "核对成功后必须强制重选会话刷新正文");

  // 404 且 sendState 暂未确认时应继续 5 秒轮询，不得静默卡死。
  const h2 = await claudeSendReceiptHarness({ initialEditingMessage: { threadId: id, turnId: "t1", messageId: "m1", text: "修改稿" } });
  const c2 = h2.context;
  c2.selectedId = id;
  c2.thread = { id, backend: "antigravity" };
  c2.antigravityThreadId = value => value === id;
  c2.pending = h2.pendingSend("editMessage", id, 6000);
  const resolving2 = c2.resolvePending();
  await h2.settle();
  h2.requests[0].reject(Object.assign(new Error("not found"), { code: 404 }));
  await h2.settle();
  h2.answer(1, { threadId: id, clientUserMessageId: "client-1", confirmed: false, deliveryState: "unknown" });
  await resolving2;
  assert.equal(c2.pending?.id, "send-receipt-1");
  assert.deepEqual([...h2.timers.values()].map(timer => timer.delay), [5000]);

  // 超过 3 分钟后展示“放弃等待”，点击后须先退出行内编辑再恢复输入，避免正文无法回填主输入框。
  c2.pending.receiptState = "unknown";
  c2.pending.time -= 180000;
  c2.setEditingMessage = value => { c2.editingMessage = value; };
  c2.scheduleMessages = noop;
  c2.confirmAction = async () => true;
  let editingDuringRecover = "unset";
  c2.recoverFailedInput = async record => { editingDuringRecover = c2.editingMessage; h2.recovered.push(record); };
  h2.area.replaceChildren();
  c2.renderPending();
  const giveUp = h2.area.children[0].querySelectorAll("button").find(node => node.label === "放弃等待");
  assert.ok(giveUp, "AGY editMessage 超时后应提供放弃等待入口");
  (giveUp.action || giveUp.onClick)();
  await h2.settle();
  assert.equal(editingDuringRecover, null, "放弃等待恢复输入前必须先退出行内编辑态");
  assert.equal(h2.recovered.length, 1);
  assert.equal(c2.pending, null);
});

test("A 的送达回执不会出现在 B 的输入框", async () => {
  const h = await claudeSendReceiptHarness(), { context } = h;
  context.pending = h.pendingSend("send", h.threadId, 6000);
  context.selectedId = "other-thread";
  context.renderPending();
  assert.equal(h.area.children.length, 0);
});

test("两条会话可以各自等待回执，重复发送仍被本会话阻止，A 的迟到成功不解除 B", async () => {
  const h = await createQueuedReceiptHarness(), c = h.context;
  const payload = id => ({ threadId: id, clientUserMessageId: `${id}-user`, prompt: `${id}-draft` });
  const a = payload("main"), b = payload("other");
  const first = c.mutate("send", a, { reliable: true });
  await settle(2);
  const idA = c.pending.id;
  const endA = c.beginReceiptActivity(a, "send", { payload: a });
  c.selectedId = "other";
  c.syncReceiptSelection();
  assert.equal(c.pending, null);
  assert.equal(c.busy, false);
  assert.equal(c.sending, null);
  const second = c.mutate("send", b, { reliable: true });
  await settle(2);
  const idB = c.pending.id;
  assert.notEqual(idA, idB);
  assert.equal(JSON.parse(h.disk.getItem("elves-pending")).length, 2);
  const endB = c.beginReceiptActivity(b, "send", { payload: b });
  await assert.rejects(c.mutate("send", b, { reliable: true }), /待确认/);
  assert.equal(h.requests.length, 2);
  h.receipt(0, "completed", { ok: true, threadId: "main", clientUserMessageId: a.clientUserMessageId });
  await first;
  endA();
  assert.equal(c.pending.id, idB);
  assert.equal(c.sending.payload, b);
  assert.equal(c.busy, true);
  assert.equal(JSON.parse(h.disk.getItem("elves-pending")).id, idB);
  const reload = await createQueuedReceiptHarness({ disk: h.disk });
  assert.equal(reload.context.pending, null);
  reload.context.selectedId = "other";
  reload.context.syncReceiptSelection();
  assert.equal(reload.context.pending.id, idB);
  h.receipt(1, "completed", { ok: true, threadId: "other" });
  await second;
  endB();
  assert.equal(c.pending, null);
  assert.equal(c.busy, false);
});

test("同文档主会话与两个侧边面板共享存储并按 threadId 隔离回执与延迟错误提示", async () => {
  const disk = createMemoryStorage();
  let sideAVisible = false;
  const sideAPane = { threadId: "side-a", isVisible: () => sideAVisible };
  const sideBPane = { threadId: "side-b", isVisible: () => false };
  const h = await createQueuedReceiptHarness({ disk });
  h.context.getConversationPanesForThread = id =>
    (id === "side-a" ? [sideAPane] : id === "side-b" ? [sideBPane] : []);
  h.context.notifySidePanesReceiptChanged = noop;
  const wMain = h.context.mutate("removeQueued", { threadId: "main", messageId: "q-0" }, { reliable: true, receiptId: "receipt-0" });
  const wSideA = h.context.mutate("removeQueued", { threadId: "side-a", messageId: "q-1" }, { reliable: true, receiptId: "receipt-1" });
  const wSideB = h.context.mutate("removeQueued", { threadId: "side-b", messageId: "q-2" }, { reliable: true, receiptId: "receipt-2" });
  await settle(2);
  assert.equal(h.context.allReceipts().length, 3);
  assert.equal(h.context.pending.id, "receipt-0", "主会话仅绑定自身 threadId 回执，不被侧边面板回执覆盖");
  assert.equal(h.context.receiptForPayload({ threadId: "side-a" }).id, "receipt-1");
  assert.equal(h.context.receiptForPayload({ threadId: "side-b" }).id, "receipt-2");
  // 隐藏的侧边面板 A 错误延后展示，切回可见后调用 syncReceiptActivity 立即弹出
  const recordA = h.context.receiptForPayload({ threadId: "side-a" });
  h.context.receiptNotice(recordA, "侧边 A 的错误", true);
  assert.equal(h.notices.length, 0, "隐藏侧边面板不提前弹出错误提示");
  sideAVisible = true;
  h.context.syncReceiptActivity();
  assert.deepEqual(h.notices, [{ message: "侧边 A 的错误", error: true }]);
  h.receipt(1, "completed", { threadId: "side-a", messageId: "q-1" });
  await wSideA;
  assert.equal(h.context.receiptForPayload({ threadId: "side-a" }), null);
  assert.ok(h.context.receiptForPayload({ threadId: "main" }) && h.context.receiptForPayload({ threadId: "side-b" }));
  h.receipt(0, "completed", { threadId: "main", messageId: "q-0" });
  await wMain;
  h.receipt(2, "completed", { threadId: "side-b", messageId: "q-2" });
  await wSideB;
  assert.equal(disk.getItem("elves-pending"), null);
});

test("新建首条回执按项目和实例隔离，换授权或没有归属的记录不能锁住当前草稿", async () => {
  const h = await createQueuedReceiptHarness(), c = h.context;
  Object.assign(c, { selectedId: null, creating: true, creationBackend: "claude", creationInstanceId: "wsl:test-a", creationProject: "p" });
  const payload = { backend: "claude", instanceId: "wsl:test-a", projectId: "p", prompt: "fixture" };
  const record = { ...c.captureReceiptOwner(payload), action: "create", id: "create-one" };
  c.savePending(record);
  assert.equal(c.pending.id, "create-one");
  c.creationProject = "other";
  c.syncReceiptSelection();
  assert.equal(c.pending, null);
  c.creationProject = "p";
  c.creationInstanceId = "wsl:test-b";
  c.syncReceiptSelection();
  assert.equal(c.pending, null);
  c.creationInstanceId = "wsl:test-a";
  c.syncReceiptSelection();
  assert.equal(c.pending.id, "create-one");
  c.session.device.createdAtMs++;
  c.syncReceiptSelection();
  assert.equal(c.pending, null);
  c.installReceipt({ invalid: true });
  assert.equal(c.receiptForPayload(payload), null);
  c.receiptNotice(record, "旧授权失败", true);
  assert.deepEqual(h.notices, []);
});

test("同文档存储恢复保留主会话与所有侧边回执，清理授权同步移除历史 :side: 残留键", async () => {
  const disk = createMemoryStorage();
  const base = { action: "removeQueued", deviceId: "device-a", operationScope: '["device-a",1]', time: 1 };
  const entries = ["main", "side-a", "side-b"].map(id => ({ ...base, id: `r-${id}`, payload: { threadId: id, messageId: "q" } }));
  disk.setItem("elves-pending", JSON.stringify(entries));
  disk.setItem("elves-pending:side:legacy-a", JSON.stringify({ ...base, id: "r-legacy", payload: { threadId: "legacy-a" } }));
  const h = await createQueuedReceiptHarness({ disk });
  assert.equal(h.context.pending.id, "r-main");
  assert.equal(h.context.receiptForPayload({ threadId: "side-a" }).id, "r-side-a");
  assert.equal(h.context.receiptForPayload({ threadId: "side-b" }).id, "r-side-b");
  h.context.clearStoredReceipts('["device-a",1]');
  assert.equal(disk.getItem("elves-pending"), null);
  assert.equal(disk.getItem("elves-pending:side:legacy-a"), null, "显式清理授权时连带清除历史 :side: 残留键");
});

test("三种实例正常等待只用原会话的发送按钮，不覆盖其他会话和真实执行中的停止入口", async () => {
  const check = async ({
    active = false,
    pending = { agySending: true, deviceId: "device", operationScope: '["device",1]', payload: { threadId: "antigravity-a" } },
    selectedId = "antigravity-a",
    session = { device: { id: "device", createdAtMs: 1 } },
    creating = false,
  } = {}) => {
    const h = await createQueuedReceiptHarness();
    const c = h.context;
    c.session = session;
    c.selectedId = selectedId;
    c.creating = creating;
    c.pending = pending;
    return c.isReceiptSending(active);
  };
  assert.equal(await check(), true);
  for (const id of ["codex-a", "claude-a", "antigravity-a"]) {
    for (const state of ["pending", "unknown"]) {
      assert.equal(
        await check({
          selectedId: id,
          pending: {
            agySending: false,
            deviceId: "device",
            operationScope: '["device",1]',
            action: "send",
            receiptState: state,
            payload: { threadId: id },
          },
        }),
        state === "pending",
      );
    }
  }
  for (const changed of [
    { active: true },
    { selectedId: "antigravity-b" },
    { session: { device: { id: "device", createdAtMs: 2 } } },
    { session: { device: { id: "new", createdAtMs: 1 } } },
  ]) {
    assert.equal(await check(changed), false);
  }
});

// ============================================================================
// 板块 E：输入时提前启动 Claude CLI（Tests #36–#38）
// ============================================================================

async function warmHarness(overrides = {}) {
  const calls = [];
  let now = 1_000_000;
  const doc = createMockDocument();
  const promptNode = { text: "写一半的消息" };
  const state = {
    selectedId: "claude-thread",
    session: { capabilities: { warmSession: true } },
    connected: true,
    creating: false,
    busy: false,
    thread: { id: "claude-thread", status: { type: "idle" } },
    isClaude: () => true,
    threadReadOnly: () => false,
    isActiveThread: () => false,
    promptDomText: node => node?.text || "",
    mutate: async (action, payload) => { calls.push({ action, payload }); },
    ...overrides,
  };

  const FakeDate = class extends RealDate {
    static now() { return now; }
  };

  const loader = createHarnessModuleLoader({
    globals: {
      Date: FakeDate,
      document: doc,
    },
    mocks: {
      "ui/dom.js": createDomHelperMock(doc),
      "core/pane-registry.js": createPaneRegistryMock({
        getMainPaneRef: ref => (ref === "prompt" ? promptNode : null),
        readMainSessionState: () => ({
          selectedId: state.selectedId,
          creating: state.creating,
          thread: state.thread,
        }),
      }),
      "features/session/capabilities.js": {
        isActiveThread: () => state.isActiveThread(),
        isClaude: () => state.isClaude(),
        threadReadOnly: () => state.threadReadOnly(),
      },
      "features/composer/prompt-editor.js": {
        promptDomText: node => state.promptDomText(node),
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsMod, warmMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/composer/warm.js"),
  ]);

  stateMod.setSession(state.session);
  stateMod.setConnected(state.connected);
  stateMod.setBusy(state.busy);
  actionsMod.registerActions({
    mutate: (...args) => state.mutate(...args),
  });

  return {
    calls,
    advance(ms) { now += ms; },
    warmSessionOnInput: () => warmMod.warmSessionOnInput(),
  };
}

test("输入时提前启动 Claude CLI：同一会话 90 秒最多提交一次，输入持续时在收回前续期", async () => {
  const h = await warmHarness();
  h.warmSessionOnInput();
  h.warmSessionOnInput();
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls)), [{ action: "warmSession", payload: { threadId: "claude-thread" } }]);
  h.advance(89_000);
  h.warmSessionOnInput();
  assert.equal(h.calls.length, 1, "90 秒内不重复提交，不是每个按键一次请求");
  h.advance(2_000);
  h.warmSessionOnInput();
  assert.equal(h.calls.length, 2, "服务端 2 分钟收回未使用的预热 CLI，输入持续时续一次");
});

test("输入时提前启动 Claude CLI：只在可写、空闲、有文字且服务端声明能力时提交", async () => {
  const cases = {
    "没有声明能力的旧服务端": { session: { capabilities: {} } },
    "未连接": { connected: false },
    "新建会话": { creating: true },
    "正在发送": { busy: true },
    "不是 Claude 会话": { isClaude: () => false },
    "会话详情尚未载入": { thread: { id: "other" } },
    "只读（设备只读或被别的应用占用）": { threadReadOnly: () => true },
    "会话正在执行": { isActiveThread: () => true },
    "编辑框没有文字": { promptDomText: () => "   \n" },
    "没有选中会话": { selectedId: null },
  };
  for (const [name, overrides] of Object.entries(cases)) {
    const h = await warmHarness(overrides);
    h.warmSessionOnInput();
    assert.equal(h.calls.length, 0, name);
  }
});

test("输入时提前启动 Claude CLI：请求失败静默，不提示也不影响输入", async () => {
  let attempts = 0;
  const h = await warmHarness({
    mutate: async () => {
      attempts++;
      throw new Error("服务端暂时不可用");
    },
  });
  h.warmSessionOnInput();
  await settle(2);
  assert.equal(attempts, 1);
  // 失败后仍按 90 秒间隔限频（warmedAt 已记录），不会被每个按键重试；超过 90 秒后才允许续期。
  h.advance(89_000);
  h.warmSessionOnInput();
  await settle(2);
  assert.equal(attempts, 1, "失败后仍按间隔限频，不会被每个按键重试");
  h.advance(2_000);
  h.warmSessionOnInput();
  await settle(2);
  assert.equal(attempts, 2);
});


// ============================================================================
// 板块 F（Tests #39–#54）：定时发送、定时消息列表、撤回/编辑与编辑框定时标签
// ============================================================================

async function scheduledMessageHarness(overrides = {}) {
  const nodes = [], notices = [], reads = [], actions = [], menus = [];
  const doc = createMockDocument();
  if (overrides.document?.activeElement) doc.activeElement = overrides.document.activeElement;
  if (overrides.document?.hidden !== undefined) doc.hidden = overrides.document.hidden;
  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = tag => {
    const el = origCreateElement(tag);
    nodes.push(el);
    return el;
  };
  const win = createMockWindow(doc);

  let promptNode = overrides.prompt || (typeof overrides.$ === "function" ? overrides.$("#prompt") : null);
  const domMock = createDomHelperMock(doc, {
    "#scheduled-area": () => root,
    "#prompt": () => promptNode,
  });
  const root = domMock.element("div");
  root.id = "scheduled-area";
  doc.body.append(root);

  const find = (node, className) => {
    if (!node) return null;
    if (String(node.className || "").split(/\s+/).includes(className)) return node;
    for (const child of node.children || []) {
      const hit = find(child, className);
      if (hit) return hit;
    }
    return null;
  };

  let scheduledStateModRef = null;
  const mainState = {
    selectedId: overrides.selectedId ?? "thread-a",
    selectionVersion: overrides.selectionVersion ?? 1,
    selectionToken: overrides.selectionToken ?? "selection-a",
    creating: false,
    thread: overrides.thread ?? { id: "thread-a" },
    selectedSkills: overrides.selectedSkills ?? [],
    selectedFileMentions: [],
    selectedInlineQuotes: [],
    selectedGoal: overrides.selectedGoal ?? null,
    selectedScheduledAt: null,
  };
  const mainComposerObj = {
    state: mainState,
    setSelectedSkills: v => { mainState.selectedSkills = v; },
    setSelectedFileMentions: v => { mainState.selectedFileMentions = v; },
    setSelectedInlineQuotes: v => { mainState.selectedInlineQuotes = v; },
    setSelectedGoal: v => { mainState.selectedGoal = v; },
    setSelectedScheduledAt: v => { scheduledStateModRef?.setSelectedScheduledAt(v); },
    getSelectedScheduledAt: () => mainState.selectedScheduledAt,
  };
  const paneRegMock = createPaneRegistryMock({
    getMainPaneRef: name => {
      if (name === "scheduledArea") return root;
      if (name === "prompt") return promptNode;
      return null;
    },
    getMainPaneAttachments: () => ({ isLoading: () => Boolean(overrides.composerAttachmentsLoading?.()) }),
    getMainPaneComposer: () => mainComposerObj,
    readMainComposerState: () => ({
      selectedSkills: mainState.selectedSkills,
      selectedFileMentions: mainState.selectedFileMentions,
      selectedInlineQuotes: mainState.selectedInlineQuotes,
      selectedGoal: mainState.selectedGoal,
      selectedScheduledAt: mainState.selectedScheduledAt,
    }),
    readMainSessionState: () => ({
      selectedId: mainState.selectedId,
      selectionVersion: mainState.selectionVersion,
      selectionToken: mainState.selectionToken,
      creating: mainState.creating,
      thread: mainState.thread,
      turns: new Map(),
    }),
  });

  const iconsMock = createIconsMock(doc);
  const recoveryStoreObj = overrides.recoveryStore || { put: asyncNoop, remove: asyncNoop };
  const failedInputRecoveries = overrides.failedInputRecoveries || new Map();
  let customMutateFn = overrides.mutate || null;
  let promptSelectionFn = overrides.promptSelection || null;
  let setPromptSelectionFn = overrides.setPromptSelection || null;
  let reportMutationErrorFn = overrides.reportMutationError || (err => notices.push({ message: err?.message || String(err), error: true }));
  let beginReceiptActivityFn = overrides.beginReceiptActivity || (() => noop);

  const apiFn = (url, payload, _id, signal) => {
    if (url.startsWith("/api/read/")) {
      return new Promise((resolve, reject) => reads.push({ url, payload, signal, resolve, reject }));
    }
    return new Promise(resolve => actions.push({ url, payload, resolve }));
  };

  // 辅助 loader：加载真实的 prompt-editor.js（ensureScheduledPromptSpacing / composerPrompt / serializeComposerPromptParts）
  // 和真实的 drafts.js（inputDraftEmpty），与主 loader 共享同一个 paneReg.mock。
  const helperLoader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
    },
    mocks: {
      "platform.js": createPlatformMock(),
      "ui/dom.js": domMock,
      "ui/icons.js": iconsMock,
      "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
      "ui/clipboard.js": { serializeRichSkillSelection: noop },
      "core/pane-registry.js": paneRegMock,
      "core/stores.js": { recoveryStore: recoveryStoreObj },
      "features/main-navigation.js": { isElvesClient: () => false },
      "features/approval-deck.js": { expandComposerForApprovalEditing: noop },
      "features/composer/skill-catalog.js": {
        goalComposerIcon: () => "goal",
        setSelectedSkills: v => { mainState.selectedSkills = v; },
      },
      "features/goal/state.js": {
        goalComposerAction: () => null,
        setSelectedGoal: v => { mainState.selectedGoal = v; },
      },
      "features/composer/scheduled-state.js": {
        scheduledTimeLabel: ms => scheduledStateModRef?.scheduledTimeLabel(ms) ?? "",
        setSelectedScheduledAt: v => scheduledStateModRef?.setSelectedScheduledAt(v),
      },
      "features/conversation/receipt-context.js": { receiptNotice: noop },
      "features/session/capabilities.js": {
        activeBackend: () => "codex",
        antigravityThreadId: () => false,
        backendAvailable: () => true,
        claudeThreadId: () => false,
        conversationBackend: () => "codex",
        isActiveThread: () => false,
        isAntigravity: () => false,
        isClaude: () => false,
        privateInputScope: overrides.privateInputScope || (value => value?.device?.id || "fixture"),
        threadActionReadOnly: () => false,
        threadReadOnly: overrides.threadReadOnly || (() => false),
      },
      "features/session/thread-cache.js": createThreadCacheMock(),
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
    },
  });
  activeCleanups.push(() => helperLoader.dispose());
  const [helperPromptEditorMod, helperDraftsMod] = await Promise.all([
    helperLoader.importModule("features/composer/prompt-editor.js"),
    helperLoader.importModule("features/composer/drafts.js"),
  ]);

  const popupMock = createPopupMock({
    togglePopup: trigger => menus.push(trigger),
    openPopup: trigger => menus.push(trigger),
    renderPopup: noop,
  });

  let stateModRef = null;
  let pendingStateModRef = null;
  const mainMocks = {
    "attachments.js": { closeActiveMediaPreviews: noop },
    "diagnostics.js": createDiagnosticsMock(),
    "platform.js": createPlatformMock(),
    "ui/dom.js": domMock,
    "ui/icons.js": iconsMock,
    "ui/notice.js": { notice: (message, error) => notices.push({ message, error }), syncNoticeOwner: noop },
    "ui/popup.js": popupMock,
    "ui/motion.js": {
      MOTION_EXIT_RATIO: 0.75,
      MOTION_EXIT_MIN_MS: 150,
      computePanelExitDurationMs: ms => Math.max(150, Math.round(ms * 0.75)),
      MOTION_ENTER_MS: 220,
      MOTION_EXIT_MS: 165,
      MOTION_ENTER_FALLBACK_MS: 280,
      MOTION_EXIT_FALLBACK_MS: 205,
      prefersReducedMotion: () => true,
      canAnimateMotion: () => false,
      waitForMotionEnd: (_node, opts) => { opts?.onFinish?.(); return { cancel: noop }; },
    },
    "core/pane-registry.js": paneRegMock,
    "core/stores.js": { recoveryStore: recoveryStoreObj },
    "features/api.js": createApiMock(apiFn),
    "features/composer/composer.js": {
      buildMainComposerGuardSnapshot: (snapshotOverrides = {}) => {
        const creating = mainState.creating === true;
        const selectedId = creating ? "" : (mainState.selectedId || "");
        const thread = !creating && mainState.thread && (!selectedId || mainState.thread.id === selectedId)
          ? mainState.thread
          : null;
        return {
          thread,
          threadId: selectedId || null,
          connected: Boolean(stateModRef ? stateModRef.getConnected() : true),
          instanceEnabled: true,
          readOnly: Boolean(overrides.threadReadOnly?.(selectedId)),
          deleting: false,
          creating,
          hasThread: Boolean(selectedId && thread),
          backend: thread?.backend || "codex",
          quotaLimited: Boolean(thread?.quotaLimited),
          goalMode: Boolean(mainState.selectedGoal),
          editingMessage: false,
          editingQueued: false,
          editingQueuedLoading: false,
          busySending: Boolean(stateModRef ? stateModRef.getBusy() : false),
          busyStopping: Boolean(stateModRef ? stateModRef.getStopping() : false),
          pendingReceipt: Boolean(pendingStateModRef?.pending),
          attachmentsLoading: Boolean(overrides.composerAttachmentsLoading?.()),
          supportsScheduled: stateModRef?.session?.capabilities?.scheduledMessages === true,
          ...snapshotOverrides,
        };
      },
    },
    "features/composer/drafts.js": {
      failedInputRecoveries,
      inputDraftEmpty: helperDraftsMod.inputDraftEmpty,
      persistInputDraft: overrides.persistInputDraft || asyncNoop,
      recoveryGeneration: overrides.recoveryGeneration ?? 1,
      rememberDraft: overrides.rememberDraft || noop,
      restoreSmallInputRecoveries: asyncNoop,
      snapshotDraft: overrides.snapshotDraft || (() => ({ text: "", skills: [], attachments: [], goalMode: null, scheduledAtMs: null })),
      storeDraft: overrides.storeDraft || noop,
      storedDraft: overrides.storedDraft || (() => ({ text: "", skills: [], attachments: [], goalMode: null, scheduledAtMs: null })),
    },
    "features/composer/draft-restore.js": {
      restoreDraft: overrides.restoreDraft || noop,
      clearPrivateInputs: asyncNoop,
      restorePrivateInputs: asyncNoop,
    },
    "features/composer/prompt-editor.js": {
      ensureScheduledPromptSpacing: (...args) => helperPromptEditorMod.ensureScheduledPromptSpacing(...args),
      composerPrompt: helperPromptEditorMod.composerPrompt,
      serializeComposerPromptParts: helperPromptEditorMod.serializeComposerPromptParts,
      promptSelection: (...args) => (typeof promptSelectionFn === "function"
        ? promptSelectionFn(...args)
        : helperPromptEditorMod.promptSelection(...args)),
      focusPromptEditor: (prompt, opts = {}) => {
        if (!prompt || prompt.isConnected === false || prompt.disabled) return false;
        if (doc.querySelector("dialog[open]")) return false;
        prompt.focus?.({ preventScroll: opts.preventScroll !== false });
        if (opts.selection && Number.isFinite(opts.selection.start)) {
          const end = Number.isFinite(opts.selection.end) ? opts.selection.end : opts.selection.start;
          const afterSkills = opts.selection.afterSkills !== undefined ? opts.selection.afterSkills : opts.selection;
          if (typeof setPromptSelectionFn === "function") {
            setPromptSelectionFn(prompt, opts.selection.start, end, afterSkills);
          }
        }
        return true;
      },
    },
    "features/composer/selected-skills.js": {
      renderSelectedSkills: overrides.renderSelectedSkills || noop,
    },
    "features/conversation/receipt-context.js": {
      beginReceiptActivity: (...args) => beginReceiptActivityFn(...args),
      captureReceiptOwner: payload => ({ threadId: payload?.threadId || mainState.selectedId }),
      receiptActivityForThread: () => false,
      receiptNotice: (message, error = false) => notices.push({ message, error }),
    },
    "features/messages/message-edit.js": { editingMessage: null },
    "features/session/capabilities.js": {
      activeBackend: () => "codex",
      antigravityThreadId: () => false,
      anyBackendConnected: () => true,
      approvalsAllowed: () => true,
      backendAvailable: () => true,
      backendAvailableFor: () => true,
      backendCapability: () => true,
      backendConnected: () => true,
      claudeNativeQueue: () => false,
      claudeThreadId: () => false,
      conversationBackend: () => "codex",
      isActiveThread: () => false,
      isAntigravity: () => false,
      isClaude: () => false,
      isComputerUseActive: () => false,
      isTransportConnected: () => true,
      normalizeRelatedView: v => v,
      panePollingEnabled: () => true,
      privateInputScope: overrides.privateInputScope || (value => value?.device?.id || "fixture"),
      queueCapability: () => false,
      serviceSideThread: () => false,
      sideThreadsEnabled: () => false,
      subagentsEnabled: () => false,
      syncAntigravityForkCapability: noop,
      syncAntigravityGoalCapability: noop,
      syncAntigravitySideCapability: noop,
      temporarySideThread: () => false,
      threadActionReadOnly: () => false,
      threadForkAllowed: () => false,
      threadForkHistoryAllowed: () => false,
      threadOwnedElsewhere: () => false,
      threadReadOnly: overrides.threadReadOnly || (() => false),
      threadReadOnlyApartFromOwnership: () => false,
      threadReadOnlyMessage: () => "",
      validRelatedThreadId: () => false,
    },
    "features/session/instances.js": {
      activeInstanceId: () => "codex:local",
      availableSessionInstances: () => [],
      conversationInstanceId: () => "codex:local",
      sessionInstanceEnabled: () => true,
    },
    "features/sidebar/deletion-state.js": {
      threadDeleted: () => false,
      threadDeletionLocked: () => false,
    },
  };

  if (overrides.withLifecycle) {
    Object.assign(mainMocks, {
      "events-client.js": { createRemoteEventStream: () => ({ close: noop }), sharedEventsAvailable: () => false },
      "markdown.js": { warmMarkdownRenderer: noop },
      "features/approval-deck.js": {
        applyCompactApprovalDeck: noop,
        cancelAllQuestionAutoAdvance: noop,
        cancelQuestionAutoAdvance: noop,
        closeAllApprovalDeckOverlays: noop,
        closeApprovalDeckOverlays: noop,
        collectExistingApprovalCards: () => [],
        expandComposerForApprovalEditing: noop,
        getApprovalPanelMode: () => "card",
        hasActiveApprovalRequests: () => false,
        resetApprovalPanelState: noop,
        restoreAllComposerFocusApprovalDecks: noop,
        setApprovalPanelMode: noop,
      },
      "features/approval-requests.js": { recoverQuestionReceipts: asyncNoop },
      "features/approval-state.js": { disconnectApprovalResizeObserver: noop },
      "features/composer/claude-usage.js": { resetClaudeUsage: noop },
      "features/composer/metrics.js": { closeContextUsageTip: noop, resetComposerMetrics: noop },
      "features/composer/send-state.js": createSendStateMock(),
      "features/composer/skill-catalog.js": { stopCatalogRefresh: noop },
      "features/composer/skills.js": { refreshCachedCatalogs: asyncNoop, refreshSkillCatalog: asyncNoop },
      "features/conversation/history-state.js": { clearAllThreadInlineErrors: noop, syncHistoryButtons: noop },
      "features/conversation/live-store.js": { markLiveThreadStale: noop },
      "features/conversation/receipt-registry.js": { allReceipts: () => [], stopReceiptChecks: noop },
      "features/conversation/selection.js": { selectedThreadReadIncomplete: () => false },
      "features/conversation/transcript.js": { flushPendingTranscriptPersists: asyncNoop, rememberTranscript: noop, resetMessages: noop },
      "features/goal/composer.js": { restoreGoalComposerDrafts: noop },
      "features/messages/activity-state.js": { stopActivityTimer: noop },
      "features/messages/media-state.js": { abortMessageImageRefreshes: noop },
      "features/notifications.js": { drainPendingNotificationOpen: noop, setPendingNotificationOpen: noop },
      "features/queue/queue.js": { finishQueueDrag: noop },
      "features/session/connection.js": {
        beginConnectionGrace: noop, clearConnectionGrace: noop,
        CONNECTION_FLUCTUATION_GRACE_MS: 4000, CONNECTION_OFFLINE_GRACE_MS: 12000,
        readConnectionSession: asyncNoop, setConnection: noop, syncConnectionState: noop,
      },
      "features/session/instance-catalog.js": { loadSessionInstances: asyncNoop },
      "features/session/related.js": { resetRelatedSessions: noop },
      "features/session/side-panel.js": {
        applyWorkspaceWindowMode: noop, installSessionWindowTitleSync: noop, syncSideThreadPresence: noop,
      },
      "features/session/thread-cache.js": createThreadCacheMock(),
      "features/session/thread-display.js": { prefetchReadViews: noop, restoreReadViews: noop },
      "features/shell-state.js": { sessionMenu: null, sessionTools: null, setSessionTools: noop },
      "features/local-files.js": { cancelPendingFileContextMenu: noop, invalidateFileMenuCapabilities: noop },
      "features/sidebar/actions.js": { setSidebarPreferenceScope: noop },
      "features/sidebar/list.js": { stopClientUnreadBadgePolling: noop },
    });
  }

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      location: win.location,
      navigator: { onLine: true },
      EventSource: { OPEN: 1, CLOSED: 2 },
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      ...(overrides.queueMicrotask ? { queueMicrotask: overrides.queueMicrotask } : {}),
    },
    mocks: mainMocks,
  });
  activeCleanups.push(() => loader.dispose());

  const [stateMod, actionsMod, pendingStateMod, scheduledStateMod, scheduledMsgMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/composer/scheduled-state.js"),
    loader.importModule("features/composer/scheduled-message.js"),
  ]);
  stateModRef = stateMod;
  pendingStateModRef = pendingStateMod;
  scheduledStateModRef = scheduledStateMod;
  const lifecycleMod = overrides.withLifecycle
    ? await loader.importModule("features/session/lifecycle.js")
    : null;

  stateMod.setSession(overrides.session ?? {
    device: { id: "fixture" },
    capabilities: { scheduledMessages: true, scheduledMessageWithdrawal: true },
  });
  stateMod.setConnected(overrides.connected ?? true);
  stateMod.setPageLeaving(overrides.pageLeaving ?? false);
  stateMod.setNativeConnectionVersion(overrides.nativeConnectionVersion ?? 1);
  stateMod.setBusy(overrides.busy ?? false);
  stateMod.setStopping(overrides.stopping ?? false);

  actionsMod.registerActions({
    closeComposerMenus: overrides.closeComposerMenus || noop,
    updateComposer: overrides.updateComposer || noop,
    renderSidebar: overrides.renderSidebar || noop,
    mutate: (...args) => (typeof customMutateFn === "function" ? customMutateFn(...args) : Promise.resolve({})),
  });
  // 让 pending-state.js 的 reportMutationError 也可被观察
  pendingStateMod.setPending(overrides.pending ?? null);

  const context = {
    document: doc,
    recoveryStore: recoveryStoreObj,
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get connected() { return stateMod.getConnected(); },
    set connected(v) { stateMod.setConnected(v); },
    get pageLeaving() { return stateMod.getPageLeaving(); },
    set pageLeaving(v) { stateMod.setPageLeaving(v); },
    get busy() { return stateMod.getBusy(); },
    set busy(v) { stateMod.setBusy(v); },
    get stopping() { return stateMod.getStopping(); },
    set stopping(v) { stateMod.setStopping(v); },
    get pending() { return pendingStateMod.pending; },
    set pending(v) { pendingStateMod.setPending(v); },
    get selectedId() { return mainState.selectedId; },
    set selectedId(v) { mainState.selectedId = v; },
    get selectionVersion() { return mainState.selectionVersion; },
    set selectionVersion(v) { mainState.selectionVersion = v; },
    get selectionToken() { return mainState.selectionToken; },
    set selectionToken(v) { mainState.selectionToken = v; },
    get selectedScheduledAt() { return mainState.selectedScheduledAt; },
    setSelectedScheduledAt: v => scheduledStateMod.setSelectedScheduledAt(v),
    set prompt(v) { promptNode = v; },
    set mutate(fn) { customMutateFn = fn; },
    set promptSelection(fn) { promptSelectionFn = fn; },
    set setPromptSelection(fn) { setPromptSelectionFn = fn; },
    set reportMutationError(fn) { reportMutationErrorFn = fn; },
    api: apiFn,
    openScheduledMessagePicker: (...args) => scheduledMsgMod.openScheduledMessagePicker(...args),
    openScheduledMessageEditor: (...args) => scheduledMsgMod.openScheduledMessageEditor(...args),
    applyScheduledMessageWithdrawal: (...args) => scheduledMsgMod.applyScheduledMessageWithdrawal(...args),
    cancelScheduledMessage: (...args) => scheduledMsgMod.cancelScheduledMessage(...args),
    reloadScheduledMessages: (...args) => scheduledMsgMod.reloadScheduledMessages(...args),
    renderScheduledMessages: (...args) => scheduledMsgMod.renderScheduledMessages(...args),
    retireScheduledMessageRead: (...args) => scheduledMsgMod.retireScheduledMessageRead(...args),
    retireForegroundReads: (...args) => lifecycleMod?.retireForegroundReads(...args),
  };

  // reportMutationError 来自真实的 pending-state.js：同时将其 notice 桥接到 notices（已通过 ui/notice.js 自动收集）
  void reportMutationErrorFn;

  const rows = () => root.children;
  return { context, doc, root, rows, find, nodes, reads, actions, notices, menus, scheduledStateMod, lifecycleMod };
}

const scheduledRow = (id, status, extra = {}) => ({
  id, threadId: "thread-a", sendAtMs: Date.now() + 180_000, prompt: `消息 ${id}`, status,
  updatedAtMs: 10, canEdit: ["scheduled", "error"].includes(status), canCancel: status !== "running",
  attachmentCount: 0, ...extra,
});


test("时间弹窗点确定后先画出编辑框标记再记录草稿，首次选择的时间不丢失", async () => {
  let token = false, remembered = "未记录";
  let h = null;
  h = await scheduledMessageHarness({
    queueMicrotask() {}, closeComposerMenus() {}, updateComposer() {},
    renderSelectedSkills: () => { token = h.context.selectedScheduledAt != null; },
    // 与真实草稿快照一致：先以编辑框实际标记为准，没有定时标记即视为已删除（syncSelectedSkillsFromPrompt）。
    rememberDraft: () => {
      if (!token) h.context.setSelectedScheduledAt(null);
      remembered = h.context.selectedScheduledAt;
    },
  });
  h.context.openScheduledMessagePicker();
  const dialog = h.nodes.find(node => node.className?.includes("scheduled-send-dialog"));
  const input = h.find(dialog, "scheduled-send-input");
  assert.equal(dialog.open, true);
  assert.ok(input.value >= input.min && input.value <= input.max);
  h.nodes.find(node => node.ariaLabel === "确认定时发送时间").onClick();
  assert.equal(dialog.open, false);
  assert.equal(remembered, Date.parse(input.value), "记录进草稿的就是所选时间");
  assert.equal(h.context.selectedScheduledAt, Date.parse(input.value));
});


test("定时发送补一个空格并保留正文位置与 Skill 边界，再次改期不重复加空格", async () => {
  for (const [text, start, end] of [["", 0, 0], ["已有消息正文", 0, 0], ["已有消息正文", 3, 3], ["已有消息正文", 1, 5], [" 已有空格", 2, 2]]) {
    const events = [], tokens = new Set(["skill-before-caret"]);
    const saved = { start, end, startTokens: tokens, endTokens: tokens };
    const prompt = { isConnected: true, value: text, focus() { events.push("focus"); } };
    let current = saved;
    const h = await scheduledMessageHarness({
      document: { activeElement: prompt }, queueMicrotask() {},
      prompt,
      promptSelection: () => current,
      setPromptSelection: (node, first, last, selection) => {
        assert.equal(node, prompt);
        current = { start: first, end: last, startTokens: selection.startTokens, endTokens: selection.endTokens };
        events.push("selection");
      },
      renderSelectedSkills() { events.push("render"); current = { start: 0, end: 0 }; },
      rememberDraft() { events.push("draft"); }, updateComposer() { events.push("update"); },
    });
    h.context.openScheduledMessagePicker();
    const dialog = h.nodes.find(node => node.className?.includes("scheduled-send-dialog"));
    current = { start: text.length, end: text.length }; // 时间输入框取得焦点后，页面选区不再代表正文原位置。
    dialog.close = () => { dialog.open = false; };
    h.nodes.find(node => node.ariaLabel === "确认定时发送时间").onClick();
    current = { start: 0, end: 0 }; // 模拟原生 dialog 关闭时恢复焦点造成的默认光标。
    dialog.emit("close");
    const shift = text.startsWith(" ") ? 0 : 1;
    assert.equal(current.start, start + shift);
    assert.equal(current.end, end + shift);
    assert.equal(prompt.value, `${shift ? " " : ""}${text}`);
    assert.equal(current.startTokens, tokens);
    assert.equal(current.endTokens, tokens);
    assert.ok(events.indexOf("render") < events.indexOf("draft"));
    assert.equal(events.at(-1), "selection", "最后恢复正文选区，而不是只调用 focus");
    h.context.openScheduledMessagePicker();
    h.nodes.find(node => node.ariaLabel === "确认定时发送时间").onClick();
    dialog.emit("close");
    assert.equal(prompt.value, `${shift ? " " : ""}${text}`, "再次改期不再追加空格");
    assert.equal(current.start, start + shift);
  }
});


test("定时发送取消或关闭前切换会话不应用旧选区", async () => {
  let restored = 0, captured = 0;
  const prompt = { isConnected: true, focus() {} };
  const h = await scheduledMessageHarness({
    prompt,
    promptSelection: () => { captured++; return { start: 2, end: 2 }; },
    setPromptSelection: () => restored++,
    renderSelectedSkills() {}, rememberDraft() {}, updateComposer() {}, queueMicrotask() {},
  });
  h.context.openScheduledMessagePicker();
  const dialog = h.nodes.find(node => node.className?.includes("scheduled-send-dialog"));
  h.nodes.find(node => node.ariaLabel === "取消定时发送设置").onClick();
  assert.equal(restored, 0);
  h.context.openScheduledMessagePicker();
  dialog.close = () => { dialog.open = false; };
  h.nodes.find(node => node.ariaLabel === "确认定时发送时间").onClick();
  h.context.selectedId = "another-thread";
  dialog.emit("close");
  assert.equal(restored, 0, "迟到关闭不能恢复旧会话的光标");
});


test("定时消息列表按状态显示标签和原因，发送中的消息不能取消", async () => {
  const h = await scheduledMessageHarness();
  const done = h.context.reloadScheduledMessages("thread-a");
  h.reads[0].resolve({ messages: [
    scheduledRow("1", "scheduled"), scheduledRow("2", "running"),
    scheduledRow("3", "error", { lastError: "会话已被其他应用打开" }),
    scheduledRow("4", "unknown", { lastError: "定时消息发送结果待确认" }),
  ] });
  await done;
  assert.equal(h.root.hidden, false);
  const label = row => h.find(row, "scheduled-message-status")?.textContent ?? null;
  assert.deepEqual(h.rows().map(label), [null, "发送中", "发送失败", "结果待确认"]);
  assert.deepEqual(h.rows().map(row => row.dataset.status), ["scheduled", "running", "error", "unknown"]);
  const menus = h.rows().map(row => h.find(row, "scheduled-message-menu"));
  assert.deepEqual(menus.map(menu => menu.menuOptions[1].disabled), [false, true, false, false]);
  assert.deepEqual(menus.map(menu => menu.menuOptions[0].disabled), [false, true, false, true]);
  assert.ok(menus.every(menu => menu.children[0].className.includes("more")));
  assert.deepEqual(Array.from(menus[0].menuOptions, option => option.label), ["编辑", "删除"]);
  menus[0].onClick();
  assert.equal(h.menus[0], menus[0], "单击只打开菜单，不删除任务");
  assert.equal(h.actions.length, 0);
  assert.equal(h.find(h.rows()[2], "scheduled-message-reason").textContent, "会话已被其他应用打开");
  assert.ok(h.rows().every(row => row.className === "scheduled-message"), "行只用基础类名，状态走 data-status，不与原因文字共用样式");
});


test("定时消息读取进行中又收到变更时补读一次，切走又切回不复用被丢弃的旧读取", async () => {
  const h = await scheduledMessageHarness();
  const first = h.context.reloadScheduledMessages("thread-a");
  const again = h.context.reloadScheduledMessages("thread-a");
  assert.equal(h.reads.length, 1, "同一会话合并进行中的读取");
  h.reads[0].resolve({ messages: [scheduledRow("1", "scheduled")] });
  await settle();
  assert.equal(h.reads.length, 2, "读取期间的变更通知要再读一次");
  h.reads[1].resolve({ messages: [] });
  await Promise.all([first, again]);
  assert.equal(h.root.hidden, true, "以最后一次读取为准");

  const stale = h.context.reloadScheduledMessages("thread-a");
  h.context.selectionVersion = 2;
  const fresh = h.context.reloadScheduledMessages("thread-a");
  assert.equal(h.reads.length, 4, "切换过会话后另起读取");
  h.reads[2].resolve({ messages: [scheduledRow("old", "scheduled")] });
  h.reads[3].resolve({ messages: [scheduledRow("new", "scheduled")] });
  await Promise.all([stale, fresh]);
  assert.deepEqual(h.rows().map(row => row.dataset.messageId), ["new"]);
});


test("服务端未声明定时发送能力时不读取，也不打开时间选择", async () => {
  const h = await scheduledMessageHarness({ session: { capabilities: {} } });
  await h.context.reloadScheduledMessages("thread-a");
  h.context.openScheduledMessagePicker();
  assert.equal(h.reads.length, 0);
  assert.equal(h.notices.length, 0);
});


test("定时消息恢复只读一次，退后台的成功或超时均不抢占当前请求", async () => {
  for (const oldFails of [false, true]) {
    const pendingWrite = new AbortController();
    const h = await scheduledMessageHarness({
      withLifecycle: true,
      pending: { id: "original-write", state: "unknown", controller: pendingWrite },
    });
    const restore = () => h.context.reloadScheduledMessages("thread-a", { onlyIfNeeded: true });
    const initial = restore();
    h.reads[0].resolve({ messages: [scheduledRow("shown", "scheduled")] }); await initial;
    const obsolete = h.context.reloadScheduledMessages();
    void h.context.reloadScheduledMessages(); // 真实变更要求补读，但旧请求退役后不能派生新请求。
    h.context.document.hidden = true; h.context.retireForegroundReads();
    assert.equal(h.reads[1].signal.aborted, true);
    await h.context.reloadScheduledMessages();
    assert.equal(h.reads.length, 2);
    assert.equal(pendingWrite.signal.aborted, false);
    h.context.document.hidden = false;
    const first = restore(), duplicate = restore();
    assert.equal(h.reads.length, 3);
    if (oldFails) h.reads[1].reject(new Error("已过期的超时"));
    else h.reads[1].resolve({ messages: [] });
    await obsolete;
    assert.deepEqual(h.rows().map(row => row.dataset.messageId), ["shown"]);
    assert.deepEqual(h.notices, []);
    const another = restore();
    h.reads[2].resolve({ messages: [scheduledRow("fresh", "scheduled")] });
    await Promise.all([first, duplicate, another]);
    await restore();
    assert.equal(h.reads.length, 3);
    assert.deepEqual(h.rows().map(row => row.dataset.messageId), ["fresh"]);
    assert.equal(h.actions.length, 0);
  }
});


test("定时消息只提示当前前台的真实读取错误，离线或页面离开不补读", async () => {
  const h = await scheduledMessageHarness();
  const restore = () => h.context.reloadScheduledMessages("thread-a", { onlyIfNeeded: true });
  h.context.connected = false; await restore();
  h.context.connected = true; h.context.pageLeaving = true; await restore();
  h.context.pageLeaving = false; await h.context.reloadScheduledMessages("already-left");
  assert.equal(h.reads.length, 0);
  const first = restore(), duplicate = restore();
  h.reads[0].reject(new Error("新的读取失败"));
  await Promise.all([first, duplicate]); await restore();
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.notices, [{ message: "定时消息读取失败：新的读取失败", error: true }]);
  assert.equal(h.actions.length, 0);
});


test("定时消息读取期间收到真实变更，第一次超时仍补读且不弹旧错", async () => {
  const h = await scheduledMessageHarness();
  const first = h.context.reloadScheduledMessages("thread-a", { onlyIfNeeded: true });
  const changed = h.context.reloadScheduledMessages();
  h.reads[0].reject(new Error("变更前的读取超时")); await settle();
  assert.deepEqual(h.notices, []);
  assert.equal(h.reads.length, 2);
  h.reads[1].resolve({ messages: [scheduledRow("updated", "scheduled")] });
  await Promise.all([first, changed]);
  assert.deepEqual(h.rows().map(row => row.dataset.messageId), ["updated"]);
});


test("取消定时消息被服务端拒绝时提示原因", async () => {
  const h = await scheduledMessageHarness();
  const done = h.context.cancelScheduledMessage({ id: "m-1", threadId: "thread-a" });
  h.actions[0].resolve({ state: "failed", result: { ok: false, message: "定时消息正在发送，无法取消" } });
  await settle();
  h.reads[0].resolve({ messages: [] });
  await done;
  assert.equal(h.actions[0].url, "/api/action/cancelScheduledMessage");
  assert.deepEqual(h.notices, [{ message: "定时消息正在发送，无法取消", error: true }]);
});


async function scheduledWithdrawalHarness() {
  const copy = value => JSON.parse(JSON.stringify(value));
  const empty = () => ({ text: "", skills: [], attachments: [], goalMode: null, scheduledAtMs: null });
  let draft = empty();
  const saved = new Map(), recoveries = new Map(), writes = [];
  const prompt = { isConnected: true, focus() {}, get value() { return draft.text; }, set value(text) { draft.text = text; } };
  let h = null;
  h = await scheduledMessageHarness({
    prompt,
    snapshotDraft: () => copy(draft),
    storedDraft: key => copy(saved.get(key) || empty()),
    storeDraft: (key, value) => saved.set(key, copy(value)),
    restoreDraft: key => { draft = copy(saved.get(key)); },
    persistInputDraft: async () => {},
    rememberDraft() {},
    setPromptSelection() {},
    renderSelectedSkills() {},
    failedInputRecoveries: recoveries,
    recoveryStore: {
      put: async (_scope, entries) => { writes.push(...copy(entries)); },
      remove: async () => {},
    },
    beginReceiptActivity: () => { h.context.busy = true; return () => { h.context.busy = false; }; },
  });
  h.context.mutate = async (action, payload, options) => {
    assert.equal(options.reliable, true);
    assert.equal(options.recoveryData.draft.prompt, "$review 原内容");
    const record = {
      id: "withdraw-id", action, payload, deviceId: "fixture", operationScope: "fixture",
      selectionToken: h.context.selectionToken, draft: copy(options.recoveryDraft || draft),
    };
    h.context.pending = record;
    const receipt = await h.context.api(`/api/action/${action}`, payload, record.id);
    if (receipt.state === "completed") {
      await h.context.applyScheduledMessageWithdrawal(record, receipt.result);
      h.context.pending = null;
      return receipt.result;
    }
    if (receipt.state === "failed") h.context.pending = null;
    throw new Error(receipt.result?.message || "撤回结果待确认");
  };
  const result = {
    ok: true, threadId: "thread-a", messageId: "edit", sendAtMs: Date.now() + 180_000,
    draft: {
      threadId: "thread-a", prompt: "$review 原内容", skills: [{ name: "review", path: "/review/SKILL.md" }],
      composerDraft: { text: " 原内容", skills: [{ name: "review", path: "/review/SKILL.md", _offset: 0 }] },
      images: [{ name: "图.png", mime: "image/png", size: 1, dataUrl: "data:image/png;base64,AQ==" }],
      files: [{ kind: "file", name: "文.txt", dataUrl: "data:text/plain;base64,AQ==" }],
      model: "original-model", reasoningEffort: "high",
    },
  };
  return {
    ...h, prompt, saved, recoveries, writes, result,
    get draft() { return draft; },
    setDraft(value) { draft = { ...empty(), ...copy(value) }; },
  };
}


test("定时消息编辑先撤回再回填完整草稿，保留原草稿且只点击时间标签才打开时间弹窗", async () => {
  const h = await scheduledWithdrawalHarness();
  h.setDraft({ text: "原普通草稿", attachments: [{ kind: "file", name: "保留.txt" }] });
  const done = h.context.openScheduledMessageEditor(scheduledRow("edit", "scheduled"));
  assert.equal(h.actions.length, 0, "原输入未备份前不能撤回");
  h.reads[0].resolve(h.result); await settle();
  assert.equal(h.actions[0].url, "/api/action/withdrawScheduledMessage");
  assert.deepEqual(JSON.parse(JSON.stringify(h.actions[0].payload)),
    { threadId: "thread-a", messageId: "edit", expectedUpdatedAtMs: 10 });
  assert.equal(h.prompt.value, "原普通草稿", "成功回执前不回填");
  h.actions[0].resolve({ state: "completed", result: h.result });
  await done;
  assert.equal(h.nodes.some(node => node.tag === "dialog"), false, "编辑内容不使用独立弹窗");
  assert.equal(h.draft.text, "  原内容");
  assert.equal(h.draft.skills[0].name, "review");
  assert.deepEqual(h.draft.attachments.map(entry => entry.kind), ["inline", "file"]);
  assert.equal(h.draft.scheduledAtMs, h.result.sendAtMs);
  assert.equal(h.draft.scheduledMessage.model, "original-model");
  assert.equal(h.recoveries.get("scheduled-backup-withdraw-id").draft.text, "原普通草稿");
  assert.equal(h.recoveries.has("scheduled-withdraw-id"), false);
  h.context.promptSelection = () => ({ start: 2, end: 2 });
  h.context.openScheduledMessagePicker();
  const dialog = h.nodes.find(node => node.tag === "dialog");
  assert.equal(dialog.open, true);
  assert.equal(dialog.children.flatMap(node => node.children || []).some(node => node.tag === "textarea"), false);
});


test("定时消息撤回失败或结果待确认不回填、不重复撤回；已派发与旧服务禁用编辑", async () => {
  for (const state of ["failed", "unknown"]) {
    const h = await scheduledWithdrawalHarness();
    h.setDraft({ text: "保留输入" });
    const done = h.context.openScheduledMessageEditor(scheduledRow("edit", "scheduled"));
    h.reads[0].resolve(h.result); await settle();
    h.actions[0].resolve({ state, result: { message: state === "failed" ? "任务已变化" : "撤回结果待确认" } });
    await done;
    assert.equal(h.prompt.value, "保留输入");
    assert.equal(h.writes.length, 0);
    if (state === "unknown") {
      await h.context.openScheduledMessageEditor(scheduledRow("edit", "scheduled"));
      assert.equal(h.actions.length, 1);
    }
  }
  for (const status of ["running", "unknown"]) {
    const h = await scheduledWithdrawalHarness();
    await h.context.openScheduledMessageEditor(scheduledRow("edit", status));
    assert.equal(h.reads.length, 0);
    assert.match(h.notices[0].message, /发送流程/);
  }
  const h = await scheduledWithdrawalHarness();
  h.context.session.capabilities.scheduledMessageWithdrawal = false;
  await h.context.openScheduledMessageEditor(scheduledRow("edit", "scheduled"));
  assert.equal(h.reads.length, 0);
  assert.match(h.notices[0].message, /不支持/);
});


test("定时消息撤回迟到结果保留新草稿，切换会话或授权不覆盖当前输入", async () => {
  for (const change of ["while-reading", "new-draft", "new-thread", "new-authorization"]) {
    const h = await scheduledWithdrawalHarness();
    h.setDraft({ text: "原草稿" });
    const done = h.context.openScheduledMessageEditor(scheduledRow("edit", "scheduled"));
    if (change === "while-reading") h.setDraft({ text: "新输入" });
    h.reads[0].resolve(h.result); await settle();
    h.setDraft({ text: "新输入" });
    if (change === "new-thread") { h.context.selectedId = "thread-b"; h.context.selectionToken = "selection-b"; }
    if (change === "new-authorization") h.context.session.device = { id: "new-authorization" };
    h.actions[0].resolve({ state: "completed", result: h.result }); await done;
    assert.equal(h.prompt.value, "新输入");
    if (["while-reading", "new-draft"].includes(change)) assert.equal(h.recoveries.get("scheduled-withdraw-id").draft.text, "  原内容");
    if (change === "new-thread") assert.equal(h.saved.get("thread-a").text, "  原内容");
    if (change === "new-authorization") assert.equal(h.writes.length, 0);
  }
});


test("定时消息撤回回执重复恢复不覆盖已回填后的修改，存储失败保留原回执可再次恢复", async () => {
  const h = await scheduledWithdrawalHarness();
  const record = {
    id: "recover", payload: { threadId: "thread-a", messageId: "edit" },
    deviceId: "fixture", operationScope: "fixture", selectionToken: "selection-a", draft: h.draft,
  };
  const put = h.context.recoveryStore.put;
  h.context.recoveryStore.put = async () => { throw new Error("存储不可用"); };
  await assert.rejects(h.context.applyScheduledMessageWithdrawal(record, h.result), /存储不可用/);
  assert.equal(h.prompt.value, "");
  h.context.recoveryStore.put = put;
  await h.context.applyScheduledMessageWithdrawal(record, h.result);
  h.prompt.value = "回填后修改";
  await h.context.applyScheduledMessageWithdrawal({ ...record }, h.result);
  assert.equal(h.prompt.value, "回填后修改");
  await assert.rejects(h.context.applyScheduledMessageWithdrawal({ ...record }, { ...h.result, messageId: "another" }), /身份不匹配/);
});


test("定时消息撤回确认立即移除等待项，撤回前的迟到列表不能复活旧任务", async () => {
  const h = await scheduledWithdrawalHarness(), message = scheduledRow("edit", "scheduled");
  const load = h.context.reloadScheduledMessages();
  h.reads[0].resolve({ messages: [message] }); await load;
  const stale = h.context.reloadScheduledMessages();
  const record = {
    id: "withdraw-list", payload: { threadId: "thread-a", messageId: "edit" },
    deviceId: "fixture", operationScope: "fixture", selectionToken: "selection-a", draft: h.draft,
  };
  await h.context.applyScheduledMessageWithdrawal(record, h.result);
  assert.equal(h.rows().length, 0);
  assert.equal(h.reads[1].signal.aborted, true);
  h.reads[1].resolve({ messages: [message] }); await stale;
  assert.equal(h.rows().length, 0);
});


test("编辑框的定时标记显示“定时发送 · 时间”，按目标标记的结构渲染并具备可点击光标与悬停反馈", async () => {
  const doc = createMockDocument();
  const domMock = createDomHelperMock(doc);
  const iconsMock = createIconsMock(doc);
  const paneRegMock = createPaneRegistryMock({
    readMainSessionState: () => ({ selectedId: "thread-a", creating: false, selectionVersion: 1, selectionToken: "", thread: null, turns: new Map() }),
  });
  const token = await withHarnessMocks({
    "ui/dom.js": domMock,
    "ui/icons.js": iconsMock,
    "core/pane-registry.js": paneRegMock,
    "features/composer/skill-catalog.js": { goalComposerIcon: () => "goal" },
  }, async loader => {
    const prosemirrorMod = await loader.importModule("features/composer/prosemirror-prompt.js");
    const today = new Date(); today.setHours(23, 5, 0, 0);
    return prosemirrorMod.createScheduledChipElement(today.getTime());
  }, { globals: { document: doc } });
  assert.equal(token.className, "inline-scheduled");
  assert.equal(token.contentEditable, "false");
  assert.equal(token.getAttribute("role"), "button", "定时标签具备可点击按钮语义");
  assert.deepEqual(token.children.map(child => child.className), ["inline-skill-icon", "inline-skill-name"]);
  assert.match(token.children[1].textContent, /^定时发送 · 今天 .*05$/);
  let prevented = 0;
  token.onpointerdown({ isPrimary: true, button: 0, preventDefault: () => prevented++ });
  assert.equal(prevented, 1, "点击已有定时标签不能先移动正文光标");
  token.onpointerdown({ isPrimary: true, button: 2, preventDefault: () => prevented++ });
  token.onpointerdown({ isPrimary: false, button: 0, preventDefault: () => prevented++ });
  assert.equal(prevented, 1, "只处理主指针的普通点击");
  const css = loadHarnessCss();
  assert.ok(css.hasDeclaration(".inline-scheduled", "cursor", "pointer"), "可用态鼠标悬停显示手型光标");
  assert.ok(
    css.hasDeclaration(".prompt-editor:not([aria-disabled=true]) .inline-scheduled:hover > .inline-skill-name", "text-decoration", "underline")
      && css.hasDeclaration(".prompt-editor:not([aria-disabled=true]) .inline-scheduled:hover > .inline-skill-name", "text-underline-offset", "3px"),
    "悬停显示文字下划线反馈且不改变行内尺寸",
  );
  assert.ok(css.hasDeclaration(".prompt-editor[aria-disabled=true] .inline-scheduled", "cursor", "not-allowed"), "禁用态编辑框显示禁止光标");
  // 真实运行 composer-editor-bindings.js 验证禁用态点击定时标签不打开选择器，启用态正常打开
  {
    const doc = createMockDocument();
    const win = createMockWindow(doc);
    const domMock = createDomHelperMock(doc);
    const prompt = domMock.element("div", "prompt-editor");
    const chip = domMock.element("span", "inline-scheduled", "定时发送");
    prompt.append(chip);
    doc.body.append(prompt);
    let opened = 0;
    const abortCtrl = new AbortController();
    await withHarnessMocks(
      {
        "attachments.js": { ...(await import("../../assets/harness/attachments.js")), LONG_PASTE_TEXT_THRESHOLD: 16 * 1024 },
        "platform.js": { ...(await import("../../assets/harness/platform.js")), isAndroidContainer: () => false },
        "core/state.js": {
          app: null, session: { device: { id: "dev-1" }, readOnly: false },
          getSidebar: () => ({ projects: [], threads: [] }),
          getConnected: () => true, getTransportConnected: () => true, getBusy: () => false,
          getNativeConnectionVersion: () => 1, getPageLeaving: () => false, getStopping: () => false,
          setSession: noop, setSidebar: noop, setConnected: noop, setTransportConnected: noop,
          setBusy: noop, setNativeConnectionVersion: noop, setPageLeaving: noop, setStopping: noop,
          syncCoreStateStore: noop, updateConnectionState: noop, resetCoreStateStore: noop,
          getCoreState: () => ({}), getCoreStateRevision: () => 0,
          subscribeCoreState: () => noop, subscribeCoreStateSelector: () => noop,
          batchCoreState: fn => fn?.(),
          coreStateStore: { getState: () => ({}), getRevision: () => 0, setState: noop, subscribe: () => noop, subscribeSelector: () => noop, batch: fn => fn?.() },
        },
        "core/util.js": { randomId: () => "id-1" },
        "ui/clipboard.js": { ...(await import("../../assets/harness/ui/clipboard.js")), copyRichContent: async () => true, copyText: async () => true },
        "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
        "ui/popup.js": { ...(await import("../../assets/harness/ui/popup.js")), activePopup: null },
        "features/approval-deck.js": {
          applyCompactApprovalDeck: noop, cancelAllQuestionAutoAdvance: noop, cancelQuestionAutoAdvance: noop,
          closeAllApprovalDeckOverlays: noop, closeApprovalDeckOverlays: noop, collectExistingApprovalCards: () => [],
          expandComposerForApprovalEditing: noop, getApprovalPanelMode: () => "idle",
          hasActiveApprovalRequests: () => false, resetApprovalPanelState: noop,
          restoreAllComposerFocusApprovalDecks: noop, setApprovalPanelMode: noop,
        },
        "features/queue/queued-edit.js": { maybeEditLastQueuedMessageFromKeydown: () => false, undoQueuedMessageEdit: noop },
        "features/shell-state.js": { ...(await import("../../assets/harness/features/shell-state.js")), sessionTools: null },
        "features/composer/new-chat.js": { changeCreationBackend: noop, changeCreationProject: noop },
        "features/composer/permissions.js": { changeComposerPermissions: noop, loadInstancePermissionCatalog: noop },
        "features/composer/prompt-edit-history.js": { configurePromptEditor: noop },
        "features/composer/warm.js": { warmSessionOnInput: noop },
        "features/quotes/render.js": {
          closeQuotePreviewPopover: noop, locateQuoteTarget: async () => false,
          openQuotePreviewPopover: noop, renderComposerQuotesBar: noop, renderMessageQuotesBar: () => null,
        },
      },
      async loader => {
        const { bindComposerEditor } = await loader.importModule("features/composer/composer-editor-bindings.js");
        bindComposerEditor({
          pane: { id: "main", mode: "main", visible: true, refs: {} },
          state: { sending: false, selectedSkills: [], selectedFileMentions: [], selectedQuotes: [] },
          refs: {
            prompt, form: domMock.element("form"), sendBtn: domMock.element("button"),
            approvalArea: domMock.element("div"), permissionsBtn: null, projectSelect: null, backendSelect: null,
            skillMenu: domMock.element("div"), fileMentionMenu: domMock.element("div"), modelMenu: domMock.element("div"),
          },
          options: {},
          capabilities: { writable: true },
          attachments: { pasteImages: () => false, addLocalFiles: noop },
          lifecycleAbort: abortCtrl,
          menuController: { closeSkillMenu: noop, closeFileMentionMenu: noop, updateSkillMenu: noop, updateFileMentionMenu: noop, handleSlashKeydown: () => false, handleAtKeydown: () => false },
          auxController: { openSchedulePicker: () => { opened += 1; } },
          sendController: { send: asyncNoop },
          getThreadId: () => "t-1",
          activeThread: () => ({ id: "t-1" }),
          isCreating: () => false,
          isReadOnly: () => false,
          isPromptReadOnly: () => false,
          isPaneConnected: () => true,
          isDisposed: () => false,
          activePaneBackend: () => "codex",
          activePaneInstanceId: () => "codex:local",
          activeEditingQueued: () => null,
          currentSendShortcutMode: () => "enter",
          isQuotesDisabled: () => false,
          getDraftKey: () => "t-1",
          getOwnerScope: () => "s-1",
          updateSessionComposer: noop,
        });
        prompt.setAttribute("aria-disabled", "true");
        prompt.dispatchEvent({ type: "click", target: chip, clientX: 4, clientY: 4, preventDefault: noop, stopPropagation: noop });
        assert.equal(opened, 0, "禁用态点击定时标签不打开选择器");
        prompt.removeAttribute("aria-disabled");
        prompt.dispatchEvent({ type: "click", target: chip, clientX: 4, clientY: 4, preventDefault: noop, stopPropagation: noop });
        assert.equal(opened, 1, "启用态点击定时标签应打开选择器");
        abortCtrl.abort();
      },
      { globals: { document: doc, window: win } }
    );
  }
});


// ============================================================================
// 板块 G（Tests #55–#60）：Antigravity 权限/额度/实例与真实实例设置页联动
// ============================================================================

test("Antigravity 权限模式、无限制警示色、会话身份与图标品牌标记符合约定", async () => {
  const { permissionOptions, permissionModeKnown, permissionLabel } = await import("../../assets/harness/permissions.js");
  const modes = permissionOptions("antigravity");
  assert.deepEqual(modes.map(item => item.value), ["default", "accept-edits", "auto", "bypassPermissions"]);
  assert.equal(modes.some(item => item.value === "plan"), false);
  const unlimited = modes.find(item => item.value === "bypassPermissions");
  assert.equal(unlimited?.label, "无限制模式");
  assert.equal(unlimited?.icon, "claudeBypass");
  assert.equal(permissionModeKnown("antigravity", "accept-edits"), true);
  assert.equal(permissionModeKnown("antigravity", "bypassPermissions"), true);
  assert.equal(permissionModeKnown("antigravity", "plan"), false);
  assert.equal(permissionLabel("antigravity", "accept-edits"), "自动编辑");
  assert.equal(permissionLabel("antigravity", "bypassPermissions"), "无限制");
  assert.equal(permissionLabel("antigravity", ""), "询问确认");

  const css = loadHarnessCss();
  assert.ok(css.findRules(".permission-button[data-permission-backend=antigravity][data-permission-mode=bypassPermissions]").length > 0);
  assert.ok(css.findRules(/\.composer-antigravity-permissions-popup \.popup-option\[data-value=bypassPermissions\]/).length > 0);
  assert.ok(css.findRules(".composer-antigravity-permissions-popup .popup-note").length > 0);

  // 真实执行 capabilities.js 与 ui/icons.js 验证 Antigravity 会话身份判定与三后端品牌图标标记
  {
    const doc = createMockDocument();
    const domMock = createDomHelperMock(doc);
    await withHarnessMocks(
      {
        "ui/dom.js": domMock,
        "core/pane-registry.js": createPaneRegistryMock(),
        "core/state.js": { session: null, getConnected: () => true, getTransportConnected: () => true, getSidebar: () => null },
        "features/composer/creation-state.js": { creationInstanceId: "", creationBackend: "codex", creationProject: "" },
        "features/session/instances.js": { availableSessionInstances: () => [], sessionInstanceEnabled: () => true },
        "features/session/thread-cache.js": createThreadCacheMock(),
      },
      async loader => {
        const [capMod, iconsMod] = await Promise.all([
          loader.importModule("features/session/capabilities.js"),
          loader.importModule("ui/icons.js"),
        ]);
        assert.equal(capMod.antigravityThreadId("antigravity-demo-1"), true);
        assert.equal(capMod.antigravityThreadId("claude-demo-1"), false);
        assert.equal(capMod.antigravityThreadId("codex-demo-1"), false);
        assert.equal(capMod.conversationBackend({ id: "antigravity-demo-1" }), "antigravity");

        for (const brand of ["codex", "claude", "antigravity"]) {
          const glyph = iconsMod.icon(brand);
          assert.equal(glyph.dataset.backend, brand, `${brand} 图标必须带品牌 data-backend 标记`);
          assert.match(glyph.innerHTML, /<path\b/, `${brand} 图标必须渲染 SVG path`);
        }
        assert.equal(iconsMod.icon("plus").dataset.backend, undefined, "非品牌图标不得设置 data-backend");
      },
      {
        globals: {
          document: doc,
          window: createMockWindow(doc),
          localStorage: createMemoryStorage(),
          sessionStorage: createMemoryStorage(),
          location: new URL("http://127.0.0.1:45222/"),
          matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
        },
      }
    );
  }
});


test("Antigravity 无需点击自动刷新，5h/7d 分组一起展示并支持邮箱脱敏与本地预测", async () => {
  const RealDate = Date;
  const createUsageEnv = async ({
    backend = "antigravity",
    instanceId = "antigravity:local",
    threadId = "antigravity-demo-1",
    initialModel = "gemini-4-neon",
    initialTick = RealDate.parse("2026-11-26T15:00:00Z"),
  } = {}) => {
    const requests = [], nodes = [];
    let tick = initialTick;
    let selectedModel = initialModel;
    const FakeDate = class extends RealDate {
      static now() { return tick; }
    };
    const doc = createMockDocument();
    const origBodyAppend = doc.body.append.bind(doc.body);
    doc.body.append = (...items) => {
      for (const item of items) if (item) nodes.push(item);
      return origBodyAppend(...items);
    };
    const win = createMockWindow(doc);
    win.innerWidth = 1200;
    win.innerHeight = 800;
    win.visualViewport = null;
    const domMock = createDomHelperMock(doc, {
      "#claude-usage": () => trigger,
      "#prompt": () => promptNode,
    });
    const trigger = domMock.element("button", "claude-usage");
    trigger.getBoundingClientRect = () => ({ left: 900, right: 1000, top: 700, bottom: 724, width: 100, height: 24 });
    doc.body.append(trigger);
    nodes.length = 0; // 只记录后续挂载到 body 的弹层节点
    const promptNode = domMock.element("textarea");

    const paneRegMock = createPaneRegistryMock({
      getMainPaneRef: ref => (ref === "claudeUsageBtn" ? trigger : ref === "prompt" ? promptNode : null),
      readMainComposerState: () => ({ selectedModel }),
      readMainSessionState: () => ({
        creating: false,
        selectedId: threadId,
        selectionVersion: 1,
        selectionToken: "tok-1",
        thread: { id: threadId, backend, instanceId, model: selectedModel },
        turns: new Map(),
      }),
    });

    const loader = createHarnessModuleLoader({
      globals: {
        Date: FakeDate,
        document: doc,
        window: win,
        setTimeout: () => 1,
        clearTimeout: noop,
      },
      mocks: {
        "ui/dom.js": domMock,
        "ui/icons.js": createIconsMock(doc),
        "ui/popup.js": createPopupMock(),
        "core/pane-registry.js": paneRegMock,
        "features/api.js": createApiMock((path, payload) => {
          const d = deferred();
          requests.push({ path, payload, resolve: d.resolve, reject: d.reject });
          return d.promise;
        }),
        "features/composer/metrics.js": {
          composerMetricNumber: (_c, _k, value, format = String) => domMock.element("span", "", format(value)),
          fitComposerMetrics: noop,
        },
        "features/composer/options-state.js": { modelDefaults: { model: initialModel } },
        "features/session/capabilities.js": {
          isClaude: () => backend === "claude",
          isAntigravity: () => backend === "antigravity",
          privateInputScope: () => "scope-1",
        },
        "features/session/instances.js": {
          activeInstanceId: () => instanceId,
          sessionInstanceEnabled: () => true,
        },
        "features/session/thread-cache.js": createThreadCacheMock({
          currentThreadDisplay: () => ({ id: threadId, model: selectedModel }),
        }),
      },
    });
    activeCleanups.push(() => loader.dispose());
    const [stateMod, actionsMod, usageMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("core/actions.js"),
      loader.importModule("features/composer/claude-usage.js"),
    ]);
    actionsMod.registerActions({ closeComposerMenus: noop });
    stateMod.setConnected(true);
    stateMod.setPageLeaving(false);
    stateMod.setSession({
      device: { id: "dev-1", createdAtMs: 1 },
      capabilities: { claudeSubscriptionUsage: true, antigravityUsage: true },
    });
    stateMod.setSidebar({
      recent: [{ id: threadId, backend, instanceId }],
      pinnedThreads: [],
      projects: [],
    });
    usageMod.mountClaudeUsage(trigger, promptNode);
    return {
      doc, trigger, requests, nodes, stateMod, usageMod,
      dispose: () => loader.dispose(),
      get tick() { return tick; },
      set tick(v) { tick = v; },
      get selectedModel() { return selectedModel; },
      set selectedModel(v) { selectedModel = v; },
    };
  };

  const env = await createUsageEnv();
  const { trigger, requests, nodes, usageMod } = env;
  usageMod.syncClaudeUsage();
  assert.equal(trigger.hidden, true);
  assert.equal(trigger.children.length, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].payload.backend, "antigravity");
  assert.equal(requests[0].payload.bootstrapGroup, undefined);
  assert.equal(requests[0].payload.manualRefresh, undefined);
  assert.equal(requests[0].payload.includeLocal, undefined, "首次查询不扫描预测");
  usageMod.syncClaudeUsage();
  assert.equal(requests.length, 1, "自动读取进行中不重复发起查询");
  assert.equal(nodes.length, 0);

  const fiveHourReset = "2026-11-26T17:00:00Z";
  const sevenDayReset = "2026-12-03T07:00:00Z";
  requests[0].resolve({
    ok: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    usage: {
      source: "antigravity-native-usage",
      observedAtMs: env.tick,
      hostLocal: true,
      accountEmail: "demo.user@example.com",
      subscriptionType: "Google AI Pro",
      groups: [
        {
          id: "gemini",
          label: "Gemini",
          name: "Gemini Models",
          fiveHour: { usedPercentage: 16.25, resetsAt: fiveHourReset },
          sevenDay: { usedPercentage: 29.81, resetsAt: sevenDayReset },
        },
        {
          id: "thirdParty",
          label: "Claude · GPT",
          name: "Claude and GPT models",
          fiveHour: { usedPercentage: 0, resetsAt: null },
          sevenDay: { usedPercentage: 0, resetsAt: null },
        },
      ],
      fiveHour: { usedPercentage: 16.25, resetsAt: fiveHourReset },
      sevenDay: { usedPercentage: 29.81, resetsAt: sevenDayReset },
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(trigger.hidden, false);
  assert.deepEqual(Array.from(trigger.children, node => node.children[0]?.textContent), ["5h", "7d"]);
  assert.equal(usageBarPercent(trigger, "5h"), "84%");
  assert.equal(usageBarPercent(trigger, "7d"), "70%");

  // 切换到 Claude Opus 5.5 模型时，右下角自动展示 Claude · GPT 分组额度（100% / 100%）
  env.selectedModel = "claude-opus-5-5";
  usageMod.syncClaudeUsage();
  assert.equal(usageBarPercent(trigger, "5h"), "100%");
  assert.equal(usageBarPercent(trigger, "7d"), "100%");

  // 切回 Gemini 模型并展开弹层：验证邮箱脱敏、眼睛开关、简化等级标签与本地消耗预测。
  env.selectedModel = "gemini-4-neon";
  usageMod.syncClaudeUsage();
  trigger.onclick();
  assert.equal(nodes.filter(node => node.isConnected).length, 1);
  assert.equal(requests.length, 2, "第二次打开只发一个请求，由服务端检查账号并复用额度");
  assert.equal(requests[1].payload.includeLocal, true);
  assert.equal(requests[1].payload.manualRefresh, undefined, "正常请求不再受手动刷新标记控制");
  requests[1].resolve({
    ok: true,
    backend: "antigravity",
    instanceId: "antigravity:local",
    accountScope: "first-login",
    profile: { accountEmail: "demo.user@example.com", subscriptionType: "Google AI Pro" },
    usage: {
      source: "antigravity-native-usage",
      accountEmail: "demo.user@example.com",
      subscriptionType: "Google AI Pro",
      observedAtMs: env.tick,
      hostLocal: true,
      groups: [
        {
          id: "thirdParty",
          label: "Claude · GPT",
          fiveHour: { usedPercentage: 0, resetsAt: null },
          sevenDay: { usedPercentage: 0, resetsAt: null },
        },
        {
          id: "gemini",
          label: "Gemini",
          fiveHour: {
            usedPercentage: 16.25,
            resetsAt: fiveHourReset,
            metrics: {
              source: "antigravity-local-journal",
              observedAtMs: env.tick,
              tokensObservedAtMs: env.tick,
              costObservedAtMs: env.tick,
              windowStartMs: RealDate.parse(fiveHourReset) - 18000000,
              windowEndMs: RealDate.parse(fiveHourReset),
              usedCostUsd: 3.25,
              usedTokens: 1625000,
            },
          },
          sevenDay: { usedPercentage: 29.81, resetsAt: sevenDayReset },
        },
      ],
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const tipNode = nodes.at(-1);
  const titleRow = tipNode.children[0];
  assert.equal(titleRow.children[0].textContent, "dem***@example.com");
  assert.equal(titleRow.children[2].textContent, "Pro");
  assert.equal(titleRow.children[2].getAttribute("aria-label"), "订阅等级：Pro");
  assert.doesNotMatch(titleRow.children[2].title, /Google AI/);
  assert.equal(usageMod.claudeUsageState.value.subscriptionType, "Google AI Pro", "只简化显示，不改原始等级");

  titleRow.children[1].onclick();
  assert.equal(titleRow.children[0].textContent, "demo.user@example.com");

  const tabs = tipNode.children[1];
  assert.ok(tabs.className.includes("claude-usage-groups"));
  assert.ok(tabs.className.includes("ui-segmented"));
  assert.equal(tabs.children.length, 2);
  assert.deepEqual(
    Array.from(tabs.children, tab => tab.textContent),
    ["Gemini", "Claude · GPT"],
    "即使上游或旧缓存按 thirdParty 在前返回，弹层分组按钮仍须固定为左 Gemini、右 Claude · GPT",
  );
  const firstSectionStats = tipNode.children[2].children[2].children[0];
  assert.equal(firstSectionStats.children[0].children[1].textContent, "$3.25");
  assert.equal(firstSectionStats.children[0].children[3].textContent, "1.6M");
  assert.equal(firstSectionStats.children[1].children[1].textContent, "$20.00");
  assert.equal(firstSectionStats.children[1].children[3].textContent, "10M");

  // 点击弹层分组切换到 Claude · GPT：满额未开始计时窗口固定显示完整时长（5h / 7d，hover 为 5小时 / 7天），不显示“未开始”或多余解释
  tabs.children[1].onclick();
  const thirdParty5h = tipNode.children[2].children[2].children.at(-1);
  const thirdParty7d = tipNode.children[3].children[2].children.at(-1);
  assert.equal(thirdParty5h.textContent, "5h");
  assert.equal(thirdParty5h.title, "5小时");
  assert.equal(thirdParty5h.getAttribute("aria-label"), "重置时间：5小时");
  assert.equal(thirdParty7d.textContent, "7d");
  assert.equal(thirdParty7d.title, "7天");
  assert.equal(thirdParty7d.getAttribute("aria-label"), "重置时间：7天");
  trigger.onclick();
  env.tick += 60001;
  usageMod.syncClaudeUsage();
  assert.equal(requests.length, 3, "超过 60 秒后无需点击就自动查询");
  assert.equal(requests[2].payload.includeLocal, undefined, "弹窗关闭时自动查询不扫描本地转录");
  trigger.onclick();
  assert.equal(requests.length, 3, "自动查询进行中点击不会重复请求");
  requests[2].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local",
    accountScope: "second-login", profile: { accountEmail: "new.user@example.com", subscriptionType: null }, usage: null,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(nodes.at(-1).isConnected, false);
  assert.equal(trigger.hidden, true, "换号后没有双窗口就隐藏全部旧数据");
  assert.equal(requests.length, 3, "空额度响应和保持弹窗打开不会发起第二次读取");
  assert.equal(usageMod.claudeUsageState.profile?.accountEmail, "new.user@example.com", "账号资料独立于额度窗口缓存");
  // 推进 8 天后经真实 resetClaudeUsage({ clearCache: false }) 落缓存再由 syncClaudeUsage() 恢复，验证账号资料长期保留不按 72h 淘汰
  env.tick += 8 * 24 * 60 * 60 * 1000;
  usageMod.resetClaudeUsage({ clearCache: false, hideTrigger: true });
  env.stateMod.setConnected(false);
  usageMod.syncClaudeUsage();
  env.stateMod.setConnected(true);
  assert.equal(usageMod.claudeUsageState.profile?.accountEmail, "new.user@example.com", "账号资料超过 72 小时仍应长期保留复用，不按时间自动淘汰");
  env.doc.hidden = true;
  env.tick += 60001;
  usageMod.syncClaudeUsage();
  assert.equal(requests.length, 3, "后台页面不继续查询");
  env.doc.hidden = false;
  usageMod.syncClaudeUsage();
  assert.equal(requests.length, 4, "恢复前台后自动补查，不需要点击");
  requests[3].reject(new Error("TUI 额度查询超时"));
  await new Promise(resolve => setImmediate(resolve));
  usageMod.syncClaudeUsage();
  assert.equal(requests.length, 4, "查询失败后遵守 60 秒退避");
  env.dispose();

  // 通过真实弹层渲染验证 AGY 各类订阅等级简化与 Claude 隔离规则（不降级断言，独立生命周期避免全局时钟冲突）
  const verifyTierDisplay = async ({ backend, subscriptionType, expectedLabel }) => {
    const subEnv = await createUsageEnv({
      backend,
      instanceId: `${backend}:local`,
      threadId: `${backend}-tier-check`,
      initialModel: backend === "antigravity" ? "gemini-4-neon" : "claude-sonnet",
    });
    try {
      subEnv.usageMod.syncClaudeUsage();
      const isAgy = backend === "antigravity";
      subEnv.requests[0].resolve({
        ok: true,
        backend,
        instanceId: `${backend}:local`,
        usage: isAgy
          ? {
            source: "antigravity-native-usage",
            observedAtMs: subEnv.tick,
            hostLocal: true,
            accountEmail: "demo.user@example.com",
            subscriptionType,
            groups: [{
              id: "gemini", label: "Gemini",
              fiveHour: { usedPercentage: 10, resetsAt: fiveHourReset },
              sevenDay: { usedPercentage: 20, resetsAt: sevenDayReset },
            }],
          }
          : {
            source: "claude-native-usage",
            observedAtMs: subEnv.tick,
            hostLocal: true,
            accountEmail: "demo.user@example.com",
            subscriptionType,
            fiveHour: { usedPercentage: 10, resetsAt: fiveHourReset },
            sevenDay: { usedPercentage: 20, resetsAt: sevenDayReset },
          },
      });
      await new Promise(resolve => setImmediate(resolve));
      subEnv.trigger.onclick();
      const subTip = subEnv.nodes.at(-1);
      const tierBadge = subTip.querySelector(".claude-usage-subscription");
      assert.equal(subEnv.usageMod.claudeUsageState.value.subscriptionType, subscriptionType, "原始等级保留不变");
      if (expectedLabel) {
        assert.equal(tierBadge?.textContent, expectedLabel);
      } else {
        assert.equal(tierBadge, null);
      }
    } finally {
      subEnv.dispose();
    }
  };
  for (const [type, label] of [["Google AI Ultra", "Ultra"], ["google ai plus", "Plus"], ["Pro", "Pro"], ["Google AI", ""]]) {
    await verifyTierDisplay({ backend: "antigravity", subscriptionType: type, expectedLabel: label });
  }
  await verifyTierDisplay({ backend: "claude", subscriptionType: "Google AI Pro", expectedLabel: "Google AI Pro" });

  // 额外核对：真实运行 skill-catalog.js、options-state.js 与 activity-state.js 校验 Antigravity/Claude 隔离语义
  {
    const doc = createMockDocument();
    await withHarnessMocks(
      {
        "ui/dom.js": createDomHelperMock(doc),
        "ui/icons.js": createIconsMock(doc),
        "core/pane-registry.js": createPaneRegistryMock(),
        "features/session/thread-cache.js": createThreadCacheMock(),
      },
      async loader => {
        const [stateMod, skillCatMod, optStateMod, actStateMod] = await Promise.all([
          loader.importModule("core/state.js"),
          loader.importModule("features/composer/skill-catalog.js"),
          loader.importModule("features/composer/options-state.js"),
          loader.importModule("features/messages/activity-state.js"),
        ]);
        stateMod.setSession({ device: { id: "dev-ag" } });
        stateMod.setConnected(true);

        // 1) skill-catalog.js: Claude/Antigravity 按后端独立缓存，不受 Codex 全局加载态牵连
        const agScope = "antigravity:antigravity:local:thread:t-ag";
        const claudeScope = "claude:claude:local:thread:t-cl";
        const codexScope = "thread:t-cx";
        skillCatMod.setGlobalSkillsLoadedAt(0);
        skillCatMod.skillCatalogs.set(skillCatMod.skillScopeKey(agScope), { backend: "antigravity", epoch: "", loadedAt: Date.now(), data: [] });
        skillCatMod.skillCatalogs.set(skillCatMod.skillScopeKey(claudeScope), { backend: "claude", epoch: "", loadedAt: Date.now(), data: [] });
        skillCatMod.skillCatalogs.set(skillCatMod.skillScopeKey(codexScope), { backend: "codex", epoch: "", loadedAt: Date.now(), data: [] });
        assert.equal(skillCatMod.skillCatalogUsable(agScope), true, "Antigravity 技能缓存按后端独立可用");
        assert.equal(skillCatMod.skillCatalogUsable(claudeScope), true, "Claude 技能缓存按后端独立可用");
        assert.equal(skillCatMod.skillCatalogUsable(codexScope), false, "Codex 技能缓存依赖全局目录就绪");

        // 2) options-state.js: 仅 Claude 与 Antigravity 写入实例权限目录缓存
        optStateMod.rememberInstancePermissionCatalog("antigravity:local", {
          backend: "antigravity", instanceId: "antigravity:local", supportedModes: ["default", "auto"], settings: { permissionMode: "default" },
        });
        optStateMod.rememberInstancePermissionCatalog("claude:local", {
          backend: "claude", instanceId: "claude:local", supportedModes: ["default", "plan"], settings: { permissionMode: "plan" },
        });
        optStateMod.rememberInstancePermissionCatalog("codex:local", {
          backend: "codex", instanceId: "codex:local", supportedModes: ["configured"], settings: {},
        });
        assert.deepEqual(optStateMod.instancePermissionCatalogs.get("antigravity:local")?.modes, ["default", "auto"]);
        assert.deepEqual(optStateMod.instancePermissionCatalogs.get("claude:local")?.modes, ["default", "plan"]);
        assert.equal(optStateMod.instancePermissionCatalogs.has("codex:local"), false);

        // 3) activity-state.js: Claude 与 Antigravity 的 dynamicToolCall 归为内置工具摘要而非外部集成
        const agSummary = actStateMod.workGroupSummary([
          { type: "dynamicToolCall", source: "antigravity", tool: "read_file", arguments: { path: "README.md" } },
        ]);
        const claudeSummary = actStateMod.workGroupSummary([
          { type: "dynamicToolCall", source: "claude", tool: "Read", arguments: { file_path: "README.md" } },
        ]);
        const externalSummary = actStateMod.workGroupSummary([
          { type: "dynamicToolCall", source: "codex", tool: "custom_ext", arguments: {} },
        ]);
        assert.match(agSummary.text, /浏览了文件|使用了工具/, "Antigravity 内置工具应归纳为浏览/使用工具摘要");
        assert.doesNotMatch(agSummary.text, /集成/, "Antigravity 内置工具不应按外部集成展示");
        assert.match(claudeSummary.text, /浏览了文件|使用了工具/, "Claude 内置工具应归纳为浏览/使用工具摘要");
        assert.doesNotMatch(claudeSummary.text, /集成/, "Claude 内置工具不应按外部集成展示");
        assert.match(externalSummary.text, /custom_ext/, "非 Claude/Antigravity 动态工具保持集成名称展示");
      },
      {
        globals: {
          document: doc,
          window: createMockWindow(doc),
          localStorage: createMemoryStorage(),
          sessionStorage: createMemoryStorage(),
          location: new URL("http://127.0.0.1:45222/"),
          matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
        },
      }
    );
  }
});


test("Antigravity 历史会话在详情尚未加载时也能识别已启用实例，并支持完整实例设置", async () => {
  await withHarnessMocks({
    "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
    "core/pane-registry.js": createPaneRegistryMock({
      readMainSessionState: () => ({
        creating: false,
        selectedId: "antigravity-discovered-1",
        selectionVersion: 1,
        selectionToken: "",
        thread: null,
        turns: new Map(),
      }),
    }),
    "features/appearance/theme.js": {
      appearance: { sessionInstances: { "codex:local": true, "antigravity:local": true }, sessionTypes: { codex: true } },
    },
    "features/composer/creation-state.js": { creationInstanceId: "codex:local" },
    "features/session/capabilities.js": {
      conversationBackend: item => item?.backend || (String(item?.id || "").startsWith("antigravity-") ? "antigravity" : "codex"),
    },
    "features/session/thread-cache.js": createThreadCacheMock({ currentThreadDisplay: () => null }),
  }, async loader => {
    const [stateMod, instancesMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/session/instances.js"),
    ]);
    stateMod.setSession({ device: { id: "dev-1" } });
    stateMod.setSidebar({
      recent: [{ id: "antigravity-discovered-1", backend: "antigravity", instanceId: "antigravity:local" }],
      pinnedThreads: [],
      projects: [],
    });
    // 即使 sessionInstances 尚未返回且 thread=null，点击已发现的 Antigravity 会话仍能识别出已启用实例
    assert.equal(instancesMod.activeInstanceId(), "antigravity:local");
    assert.equal(instancesMod.sessionInstanceEnabled(instancesMod.activeInstanceId()), true);
    // 即使 sidebar 尚未命中、仅有会话 ID，也应回退到已启用的 Antigravity 实例而非返回空字符串
    assert.equal(instancesMod.conversationInstanceId({ id: "antigravity-other-2" }), "antigravity:local");
  }, { globals: { document: createMockDocument() } });

  // 真实挂载 permissions.js 与 instance-settings.js 验证 Antigravity 受限权限模式、统一显示模型与 hooks 键名
  {
    const doc = createMockDocument();
    const domMock = createDomHelperMock(doc);
    const { mountInstancePermissions } = await import("../../assets/harness/permissions.js");
    const host = domMock.element("div");
    doc.body.append(host);
    const createdSelects = [];
    const selectControlStub = (id, label, options, value) => {
      const c = domMock.element("button");
      c.id = id;
      c.setAttribute("aria-label", label);
      c.selectOptions = options || [];
      c.value = value ?? "";
      createdSelects.push(c);
      return c;
    };
    const permView = mountInstancePermissions({
      page: host,
      element: domMock.element,
      selectControl: selectControlStub,
      setSelectOptions: (c, options, value) => { c.selectOptions = options || []; if (value !== undefined) c.value = value; },
      setSelectValue: (c, value) => { c.value = value; },
      api: async () => ({
        ok: true,
        instanceId: "antigravity:local",
        backend: "antigravity",
        readOnly: false,
        revision: "r1",
        supportedModes: ["default", "accept-edits"],
        settings: { permissionMode: "default" },
      }),
      getInstances: () => [{ id: "antigravity:local", backend: "antigravity", label: "Antigravity", ready: true, installed: true }],
      readOnly: () => false,
      authorizationScope: () => "dev-p",
    });
    await permView.show?.();
    await settle();
    const modeSelect = createdSelects.find(c => c.id === "permission-mode" || c.selectOptions.some(o => o.value === "accept-edits"));
    assert.ok(modeSelect, "应渲染权限模式选择器");
    assert.deepEqual(modeSelect.selectOptions.map(o => o.value), ["default", "accept-edits"], "权限设置页必须按 record.supportedModes 动态过滤可选模式");
    permView.dispose?.();
  }

  // 真实挂载 instance-settings.js 验证 Antigravity 开放「显示模型」且 hooks 切换提交 settings.hook
  {
    const savedPayloads = [];
    const h = await createInstanceSettingsHarness({
      instances: [{ id: "antigravity:local", backend: "antigravity", label: "Antigravity", ready: true, installed: true, enabled: true }],
      apiImpl: async (_path, payload) => {
        if (payload?.operation === "save") {
          savedPayloads.push(payload.settings);
          return {
            ok: true, instanceId: "antigravity:local", backend: "antigravity", revision: "r2", preferenceRevision: "p2",
            readOnly: false, settingsEpoch: "ep-1", instanceRevision: 2, settings: { hiddenModelIds: [] },
            inventory: { enabled: true, data: [{ id: "pre-hook", name: "PreHook", canToggle: true, enabled: false }] },
          };
        }
        return {
          ok: true, instanceId: "antigravity:local", backend: "antigravity", revision: "r1", preferenceRevision: "p1",
          readOnly: false, settingsEpoch: "ep-1", instanceRevision: 1,
          models: [{ model: "gemini-pro", displayName: "Gemini Pro" }],
          settings: { hiddenModelIds: [] },
          extraSettings: [],
          inventory: { enabled: true, data: [{ id: "pre-hook", name: "PreHook", canToggle: true, enabled: true }] },
        };
      },
    });
    const generalView = h.pageMod.mountInstanceSettingsPage({
      page: h.page, section: "general", getSelectedInstance: () => "antigravity:local", setSelectedInstance: noop,
    });
    await generalView.show(true);
    await settle();
    assert.ok(h.page.querySelector(".instance-model-visibility-trigger"), "Antigravity 实例常规设置页必须展示显示模型多选触发器");
    generalView.dispose();

    const hooksPage = h.doc.createElement("div");
    hooksPage.className = "appearance-settings-page";
    h.doc.body.append(hooksPage);
    const hooksView = h.pageMod.mountInstanceSettingsPage({
      page: hooksPage, section: "hooks", getSelectedInstance: () => "antigravity:local", setSelectedInstance: noop,
    });
    await hooksView.show(true);
    await settle();
    const hookSwitch = hooksPage.querySelector("input[type=checkbox]") || [...hooksPage.querySelectorAll("input")].find(el => typeof el.onchange === "function");
    assert.ok(hookSwitch, "Antigravity hooks 页应渲染可切换的 hook 开关");
    hookSwitch.checked = false;
    hookSwitch.onchange();
    await settle();
    assert.deepEqual(savedPayloads.at(-1), { hook: { id: "pre-hook", enabled: false } }, "hooks 页保存载荷必须使用 hook 字段而非 server");
    hooksView.dispose();
  }
});


async function createInstanceSettingsHarness({
  instances,
  session = { scope: "local", readOnly: false },
  sharedSettingsState = { epoch: "ep-1", instanceRevision: 1 },
  activeChatInstance = () => instances[0]?.id || "",
  apiImpl,
  storage = createMemoryStorage(),
} = {}) {
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  win.innerWidth = 1200;
  win.innerHeight = 800;
  win.visualViewport = null;
  const domMock = createDomHelperMock(doc);
  const iconsMock = createIconsMock(doc);
  const sharedListeners = new Set();
  let selectedEffortVal = "";
  const getCatalog = () => (typeof instances === "function" ? instances() : instances);

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      navigator: { platform: "Win32", userAgent: "" },
      localStorage: storage,
      sessionStorage: createMemoryStorage(),
    },
    mocks: {
      "ui/dom.js": domMock,
      "ui/icons.js": iconsMock,
      "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
      "ui/clipboard.js": { copyText: async () => true },
      "ui/dialog.js": { confirmAction: async () => true, createModalDialog: noop, openSettingsPrompt: () => null },
      "ui/motion.js": {
        MOTION_EXIT_RATIO: 0.75,
        MOTION_EXIT_MIN_MS: 150,
        computePanelExitDurationMs: ms => Math.max(150, Math.round(ms * 0.75)),
        MOTION_ENTER_MS: 220,
        MOTION_EXIT_MS: 165,
        MOTION_ENTER_FALLBACK_MS: 280,
        MOTION_EXIT_FALLBACK_MS: 205,
        prefersReducedMotion: () => true,
        canAnimateMotion: () => false,
        waitForMotionEnd: (_node, opts) => { opts?.onFinish?.(); return { cancel: noop }; },
      },
      "core/pane-registry.js": createPaneRegistryMock({
        getAllRegisteredConversationPanes: () => [],
        readMainComposerState: () => ({ selectedEffort: selectedEffortVal }),
      }),
      "core/stores.js": { readCache: { remove: asyncNoop, get: async () => null, put: asyncNoop } },
      "features/api.js": createApiMock(apiImpl),
      "features/session/capabilities.js": { privateInputScope: s => s?.scope || "" },
      "features/session/instances.js": {
        activeInstanceId: () => activeChatInstance(),
        availableSessionInstances: () => getCatalog(),
        sessionInstances: getCatalog(),
        sessionInstanceEnabled: () => true,
      },
      "features/session/instance-catalog.js": {
        loadSessionInstances: async () => getCatalog(),
        setInstanceDisplay: asyncNoop,
      },
      // 生产 instance-settings.js 保存后调用 invalidateModelCatalog 清理前端模型目录缓存。
      "features/session/thread-cache.js": createThreadCacheMock(),
      "features/composer/options-state.js": { setSelectedEffort: v => { selectedEffortVal = v; } },
      "features/settings/shared-state.js": {
        sharedSettingsState,
        sharedSettingsWritable: s => Boolean(s && !s.readOnly),
        subscribeSharedSettings: fn => { sharedListeners.add(fn); return () => sharedListeners.delete(fn); },
      },
      "features/settings/instance-api-settings.js": {
        mountInstanceApiSettings: () => ({ dispose: noop }),
      },
    },
  });
  activeCleanups.push(() => loader.dispose());

  const [stateMod, actionsMod, popupMod, cacheMod, pageMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("ui/popup.js"),
    loader.importModule("features/settings/instance-settings-cache.js"),
    loader.importModule("features/settings/instance-settings.js"),
  ]);
  stateMod.setConnected(true);
  stateMod.setNativeConnectionVersion(1);
  stateMod.setSession(session);
  actionsMod.registerActions({
    loadModels: async () => [],
    refreshSkillCatalog: asyncNoop,
    updateComposer: noop,
  });

  const page = domMock.element("div", "appearance-settings-page");
  doc.body.append(page);
  const findById = id => {
    const stack = [page];
    while (stack.length) {
      const node = stack.pop();
      if (node.id === id) return node;
      for (const c of node.children || []) stack.push(c);
    }
    return null;
  };
  return { doc, page, findById, sharedListeners, stateMod, popupMod, cacheMod, pageMod };
}


test("所有会话实例统一使用多选菜单管理显示模型并支持连续勾选串行保存", async () => {
  // 真实运行 ui/popup.js 验证空选项弹层的默认空态、带固定头/尾空态与自定义 popupEmptyText 文案
  {
    const hPopup = await createInstanceSettingsHarness({ instances: [] });
    const trigger = hPopup.doc.createElement("button");
    trigger.getBoundingClientRect = () => ({ left: 20, top: 20, right: 120, bottom: 52, width: 100, height: 32 });
    hPopup.doc.body.append(trigger);

    trigger.menuOptions = [];
    hPopup.popupMod.openPopup(trigger);
    assert.match(hPopup.popupMod.activePopup.node.textContent, /暂无可用选项/, "无固定项且未定制空态文案时应展示默认“暂无可用选项”");
    hPopup.popupMod.closePopup(false, { immediate: true });

    trigger.menuOptions = [{ value: "__header", label: "不在项目中工作", header: true }];
    hPopup.popupMod.openPopup(trigger);
    assert.match(hPopup.popupMod.activePopup.node.textContent, /本机暂无可用项目/, "存在 header/footer 固定项且无正文选项时应展示“本机暂无可用项目”");
    hPopup.popupMod.closePopup(false, { immediate: true });

    trigger.popupEmptyText = "自定义空态提示";
    hPopup.popupMod.openPopup(trigger);
    assert.match(hPopup.popupMod.activePopup.node.textContent, /自定义空态提示/, "显式配置 popupEmptyText 时优先展示自定义空态");
    hPopup.popupMod.closePopup(false, { immediate: true });
  }

  for (const backend of ["codex", "claude", "antigravity"]) {
    const instanceId = `${backend}:local`;
    const pendingSaves = [];
    let serverHidden = ["m2"];
    let prefRev = 1;
    let instRev = 1;
    const makeSnapshot = (updated = false) => ({
      ok: true,
      instanceId,
      backend,
      settingsEpoch: "ep-1",
      instanceRevision: instRev,
      path: `/home/${backend}/config`,
      revision: "rev-1",
      preferenceRevision: `pref-${prefRev}`,
      readOnly: false,
      readOnlyReason: "",
      updated,
      capabilities: {},
      capabilityError: "",
      extraSettings: [],
      models: [
        { model: "m1", displayName: "Model One", hiddenByInstance: serverHidden.includes("m1") },
        { model: "m2", displayName: "Model Two", hiddenByInstance: serverHidden.includes("m2") },
        { model: "m3", displayName: "m3", hiddenByInstance: serverHidden.includes("m3") },
      ],
      settings: backend === "codex"
        ? { todo: false, memories: false, memoriesAllowTools: false, multiAgent: false, goals: false, persistentSideThreads: false, ultraReasoningEnabled: false, hiddenModelIds: [...serverHidden] }
        : backend === "claude"
          ? { awaySummaryEnabled: false, promptSuggestionEnabled: false, hiddenModelIds: [...serverHidden] }
          : { hiddenModelIds: [...serverHidden] },
    });
    const h = await createInstanceSettingsHarness({
      instances: [{
        id: instanceId, backend, label: backend, ready: true,
        environmentId: "local", distribution: "", user: "", home: `/home/${backend}`, executable: backend,
      }],
      apiImpl: (path, payload) => {
        if (path === "/api/settings/instance" && payload.operation !== "save") {
          return Promise.resolve(makeSnapshot(false));
        }
        if (path === "/api/settings/instance" && payload.operation === "save") {
          return new Promise((resolve, reject) => {
            pendingSaves.push({ payload: JSON.parse(JSON.stringify(payload)), resolve, reject });
          });
        }
        return Promise.reject(new Error(`unexpected api ${path}`));
      },
    });
    const mounted = h.pageMod.mountInstanceSettingsPage({ page: h.page, section: "general" });
    await mounted.show();

    const headings = h.page.querySelectorAll(".instance-settings-section-heading").map(n => n.textContent);
    assert.ok(headings.includes("显示模型"), `${backend} 应渲染显示模型卡片`);
    const trigger = h.findById("settings-general-hiddenModelIds");
    assert.ok(trigger);
    assert.equal(trigger.children[0].textContent, "已显示 2/3 个模型");
    assert.equal(trigger.settingsUnsupported, false);
    assert.equal(trigger.menuOptions.length, 4, "3 个模型 + 底部全部显示");
    assert.deepEqual(
      Array.from(trigger.menuOptions.slice(0, 3), o => [o.value, o.checkable, o.selected, o.keepOpen, o.description]),
      [
        ["m1", true, true, true, "m1"],
        ["m2", true, false, true, "m2"],
        ["m3", true, true, true, ""],
      ],
    );
    const showAll = trigger.menuOptions[3];
    assert.equal(showAll.footer, true);
    assert.equal(showAll.separatorBefore, true);
    assert.equal(showAll.keepOpen, true);
    assert.equal(showAll.disabled, false);

    // 打开多选弹层并连续勾选两次：第一次立即发起保存，第二次在保存飞行中入队合并并立即刷新多选菜单
    trigger.click();
    assert.equal(h.popupMod.activePopup?.trigger, trigger);
    const clickOption = value => {
      const btn = h.popupMod.activePopup?.list.querySelectorAll("button").find(n => n.dataset.value === value);
      assert.ok(btn, `应存在菜单项 ${value}`);
      btn.click();
    };
    clickOption("m1");
    assert.equal(pendingSaves.length, 1);
    assert.deepEqual(pendingSaves[0].payload.settings, { hiddenModelIds: ["m2", "m1"] });
    assert.equal(trigger.children[0].textContent, "已显示 1/3 个模型");

    clickOption("m3");
    assert.equal(pendingSaves.length, 1, "保存飞行中不并发重复请求");
    assert.equal(trigger.children[0].textContent, "已全部隐藏（0/3）");

    // 点击底部“全部显示”清空隐藏名单，并在第一次保存完成后自动以合并后的 [] 发出第二次保存
    trigger.menuOptions[3].action();
    assert.equal(trigger.children[0].textContent, "全部显示（3）");
    assert.equal(trigger.menuOptions[3].disabled, true);
    serverHidden = ["m2", "m1"];
    prefRev = 2;
    instRev = 2;
    pendingSaves.shift().resolve(makeSnapshot(true));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pendingSaves.length, 1, "合并后的清空隐藏名单应自动串行发出");
    assert.deepEqual(pendingSaves[0].payload.settings, { hiddenModelIds: [] });
    mounted.dispose();
  }

  // 空目录但有历史隐藏项时允许打开菜单恢复全部显示；无目录且无隐藏项时禁用
  for (const [hiddenModelIds, expectUnsupported, expectLabel] of [
    [[], true, "暂无可选模型"],
    [["old-model"], false, "已隐藏 1 个模型"],
  ]) {
    const h = await createInstanceSettingsHarness({
      instances: [{
        id: "codex:local", backend: "codex", label: "Codex", ready: true,
        environmentId: "local", distribution: "", user: "", home: "/home/codex", executable: "codex.exe",
      }],
      apiImpl: () => Promise.resolve({
        ok: true, instanceId: "codex:local", backend: "codex",
        settingsEpoch: "ep-1", instanceRevision: 1, path: "/home/codex/config.toml",
        revision: "rev-1", preferenceRevision: "pref-1", readOnly: false, readOnlyReason: "",
        updated: false, capabilities: {}, capabilityError: "CLI 未响应",
        extraSettings: [], models: [],
        settings: {
          todo: false, memories: false, memoriesAllowTools: false, multiAgent: false,
          goals: false, persistentSideThreads: false, ultraReasoningEnabled: false, hiddenModelIds,
        },
      }),
    });
    const mounted = h.pageMod.mountInstanceSettingsPage({ page: h.page, section: "general" });
    await mounted.show();
    const emptyTrigger = h.findById("settings-general-hiddenModelIds");
    assert.equal(emptyTrigger.settingsUnsupported, expectUnsupported);
    assert.equal(emptyTrigger.children[0].textContent, expectLabel);
    if (expectUnsupported) {
      assert.match(emptyTrigger.popupEmptyText, /CLI 未响应/);
      assert.ok(h.page.textContent.includes("CLI 未响应"));
    } else {
      assert.equal(emptyTrigger.menuOptions.at(-1).disabled, false);
    }
    mounted.dispose();
  }
});


test("真实实例设置页、缓存与公共菜单联动：首次保存不禁用多选触发器，支持连续勾选串行合并保存并保留只读与跨端冲突拦截", async () => {
  const instances = [{
    id: "codex:local", backend: "codex", label: "Codex", ready: true,
    environmentId: "local", distribution: "", user: "", home: "/home/codex", executable: "codex.exe",
  }];
  const sharedSettingsState = { epoch: "ep-1", instanceRevision: 1 };
  const session = { scope: "local", readOnly: false };
  const pendingSaves = [];
  const apiCalls = [];
  let serverHidden = ["m2"];
  let serverPrefRev = 1;
  let serverInstRev = 1;
  const makeSnapshot = (updated = false) => ({
    ok: true,
    instanceId: "codex:local",
    backend: "codex",
    settingsEpoch: sharedSettingsState.epoch,
    instanceRevision: serverInstRev,
    path: "/home/codex/config.toml",
    revision: "rev-1",
    preferenceRevision: `pref-${serverPrefRev}`,
    readOnly: false,
    readOnlyReason: "",
    updated,
    capabilities: {},
    capabilityError: "",
    extraSettings: [
      { id: "compactionModel", kind: "enum", label: "压缩模型", group: "缓存与压缩", description: "",
        readOnly: true, readOnlyReason: "暂跟随会话模型", options: [{ value: "session", label: "跟随会话模型" }] },
      { id: "remoteCompactionV2", kind: "boolean", label: "Remote Compaction V2", group: "缓存与压缩",
        description: "开启时将 provider name 写为 OpenAI，启用 Codex 远程压缩 V2。", readOnly: false, options: [] },
      { id: "reasoningSummary", kind: "enum", label: "思考摘要", group: "连接与模型推理", description: "测试",
        readOnly: false, options: [{ value: "detailed", label: "详细" }] },
    ],
    models: [
      { model: "m1", displayName: "Model One", supportedReasoningEfforts: [{ reasoningEffort: "high" }], hiddenByInstance: serverHidden.includes("m1") },
      { model: "m2", displayName: "Model Two", supportedReasoningEfforts: [{ reasoningEffort: "high" }], hiddenByInstance: serverHidden.includes("m2") },
      { model: "m3", displayName: "Model Three", supportedReasoningEfforts: [{ reasoningEffort: "high" }], hiddenByInstance: serverHidden.includes("m3") },
    ],
    settings: {
      todo: true, memories: false, memoriesAllowTools: true, multiAgent: true, goals: false,
      persistentSideThreads: false, compactionModel: "session", remoteCompactionV2: true,
      reasoningSummary: null, ultraReasoningEnabled: false, hiddenModelIds: [...serverHidden],
    },
    connection: { mode: "account", email: "alice@example.com", plan: "Pro", apiName: "", apiUrl: "", canConfigureApi: false },
    websocket: { state: "official", enabled: true, canToggle: false, message: "官方 OpenAI 接入由 Codex 原生自动管理 WebSocket。" },
  });

  const h = await createInstanceSettingsHarness({
    instances,
    session,
    sharedSettingsState,
    apiImpl: (path, payload) => {
      apiCalls.push({ path, payload: JSON.parse(JSON.stringify(payload)) });
      if (path === "/api/settings/instance" && payload.operation !== "save") {
        return Promise.resolve(makeSnapshot(false));
      }
      if (path === "/api/settings/instance" && payload.operation === "save") {
        return new Promise((resolve, reject) => {
          pendingSaves.push({ payload: JSON.parse(JSON.stringify(payload)), resolve, reject });
        });
      }
      return Promise.reject(new Error(`unexpected api ${path}`));
    },
  });
  const getActivePopup = () => h.popupMod.activePopup;
  const { page, findById, sharedListeners } = h;
  const mounted = h.pageMod.mountInstanceSettingsPage({ page, section: "general" });
  await mounted.show();

  const trigger = findById("settings-general-hiddenModelIds");
  const todoSwitch = findById("settings-general-todo");
  assert.ok(trigger && todoSwitch);
  const visibilityRows = page.querySelectorAll(".instance-model-visibility-row");
  assert.equal(visibilityRows.length, 1, "显示模型行应带专用类名以便手机端纵向排列");
  assert.ok(visibilityRows[0].children.includes(trigger), "显示模型多选触发器应位于该行内");
  // 使用结构化规则级联序号与媒体查询上下文校验先后顺序，兼容样式拆文件与 @layer 包裹。
  const css = loadHarnessCss();
  const baseVisibilityRule = css.findRules(
    ".appearance-screen .select-trigger.instance-model-visibility-trigger",
    { media: null },
  ).at(-1);
  const mobileVisibilityRule = css.findRules(
    ".appearance-screen .instance-settings-content .select-trigger.instance-model-visibility-trigger",
    { media: /max-width:\s*760px/ },
  ).at(-1);
  assert.ok(
    baseVisibilityRule && mobileVisibilityRule && mobileVisibilityRule.order > baseVisibilityRule.order,
    "手机端显示模型 100% 宽度规则必须位于基础 240px 规则之后，防止窄屏将左侧文案挤成单字竖排",
  );
  const mobileRowRule = css.findRules(
    ".appearance-screen .instance-settings-content .appearance-card .instance-model-visibility-row",
    { media: /max-width:\s*760px/ },
  ).at(-1);
  assert.ok(
    mobileRowRule && mobileRowRule.order > baseVisibilityRule.order,
    "手机端显示模型纵向排列规则必须位于后置媒体查询内",
  );
  assert.equal(findById("settings-general-model"), null, "实例默认值（默认模型）已移除");
  assert.equal(findById("settings-general-reasoningEffort"), null, "实例默认值（默认思考深度）已移除");
  const sectionHeadings = page.querySelectorAll(".instance-settings-section-heading")
    .map(node => node.textContent || "");
  assert.deepEqual(
    sectionHeadings,
    ["显示模型", "缓存与压缩", "连接与模型推理", "子智能体", "记忆", "高级选项"],
    "Codex 会话实例主体应严格按「显示模型 → 缓存与压缩 → 连接与模型推理 → 子智能体 → 记忆 → 高级选项」顺序呈现",
  );
  // 核对接入方式默认脱敏展示与 20px 紫色计划标签，以及账号模式不显示 API 设置按钮。
  const emailSpan = page.querySelectorAll(".instance-identity-email")[0];
  assert.equal(emailSpan?.textContent, "ali***@example.com");
  assert.equal(page.querySelectorAll(".instance-identity-plan")[0]?.textContent, "Pro");
  assert.equal(page.querySelectorAll(".instance-api-entry-btn").length, 0, "账号模式不应渲染 API 设置入口按钮");
  // 点击眼睛按钮展开完整邮箱，再次点击恢复脱敏。
  const eyeBtn = page.querySelectorAll(".instance-identity-eye")[0];
  assert.ok(eyeBtn);
  eyeBtn.click();
  assert.equal(page.querySelectorAll(".instance-identity-email")[0]?.textContent, "alice@example.com");
  page.querySelectorAll(".instance-identity-eye")[0].click();
  assert.equal(page.querySelectorAll(".instance-identity-email")[0]?.textContent, "ali***@example.com");
  // 记忆总开关关闭时，工具记忆子开关自动禁用；Remote Compaction V2 渲染为开关。
  assert.equal(findById("settings-general-memoriesAllowTools")?.disabled, true);
  assert.equal(findById("settings-general-remoteCompactionV2")?.type, "checkbox");
  assert.equal(findById("settings-general-responsesWebsocketEnabled")?.disabled, true, "官方接入 WebSocket 开关只读");
  assert.equal(findById("settings-general-responsesWebsocketEnabled")?.checked, true, "官方接入 WebSocket 默认展示开启");
  assert.equal(findById("settings-general-websocket-probe"), null, "已简化为纯开关，不再渲染探测按钮");
  assert.equal(trigger.disabled, false);
  assert.equal(trigger.children[0].textContent, "已显示 2/3 个模型");

  // 1) 打开公共多选弹层并点击第一个模型，触发真实 save()
  trigger.click();
  assert.equal(getActivePopup()?.trigger, trigger, "多选菜单应打开");
  const clickOption = value => {
    const option = getActivePopup()?.list.querySelectorAll("button").find(n => n.dataset.value === value);
    assert.ok(option, `弹层中应存在选项 ${value}`);
    option.click();
  };

  clickOption("m1");
  assert.equal(pendingSaves.length, 1, "首次勾选应立即发出保存请求");
  assert.deepEqual(pendingSaves[0].payload.settings, { hiddenModelIds: ["m2", "m1"] });
  assert.equal(pendingSaves[0].payload.expectedPreferenceRevision, "pref-1");
  assert.equal(h.cacheMod.cachedInstanceSettings("codex:local", "general")?.blocked, true,
    "save() 会先使实例缓存失效（blocked=true）");
  assert.equal(todoSwitch.disabled, true, "保存期间其他控件仍应保持禁用");
  assert.equal(trigger.disabled, false, "本次显示模型保存期间多选触发器不能因自身缓存失效被禁用");
  assert.equal(getActivePopup()?.trigger, trigger, "首次保存期间多选菜单应保持打开");

  // 触发 fitPopup() 不能关闭正在连续勾选的多选菜单
  h.popupMod.fitPopup();
  assert.equal(getActivePopup()?.trigger, trigger, "fitPopup() 不得关闭未禁用的多选菜单");

  // 2) 首次保存尚未完成时，通过真实 popup.js 按钮点击勾选第二个模型
  clickOption("m3");
  assert.equal(pendingSaves.length, 1, "保存飞行中第二次勾选不能并发重复请求");
  assert.equal(trigger.children[0].textContent, "已全部隐藏（0/3）");
  assert.deepEqual(
    getActivePopup().list.querySelectorAll('button[aria-checked="true"]').map(n => n.dataset.value),
    [],
    "弹层勾选状态应立即反映连续勾选结果",
  );

  // 3) 放行第一次保存回执（带新 preferenceRevision=pref-2），应自动串行发出第二次合并保存
  serverHidden = ["m2", "m1"];
  serverPrefRev = 2;
  serverInstRev = 2;
  pendingSaves.shift().resolve(makeSnapshot(true));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(pendingSaves.length, 1, "第一次保存完成后应自动用新版本发出排队中的第二次保存");
  assert.deepEqual(pendingSaves[0].payload.settings, { hiddenModelIds: ["m2", "m1", "m3"] });
  assert.equal(pendingSaves[0].payload.expectedPreferenceRevision, "pref-2");
  assert.equal(trigger.disabled, false, "第二次保存飞行期间触发器仍保持可连续勾选");
  assert.equal(getActivePopup()?.trigger, trigger);

  // 4) 放行第二次保存回执，全部完成且弹层持续保持打开，其他控件恢复可用
  serverHidden = ["m2", "m1", "m3"];
  serverPrefRev = 3;
  serverInstRev = 3;
  pendingSaves.shift().resolve(makeSnapshot(true));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(pendingSaves.length, 0);
  assert.equal(getActivePopup()?.trigger, trigger, "全部保存完成后多选菜单仍保持打开");
  assert.equal(trigger.disabled, false);
  assert.equal(trigger.children[0].textContent, "已全部隐藏（0/3）");
  assert.equal(findById("settings-general-todo").disabled, false);

  // 5) 权限变只读时，即使处于保存飞行中也立即禁用触发器并关闭菜单
  clickOption("m1"); // 恢复显示 m1
  assert.equal(pendingSaves.length, 1);
  assert.equal(trigger.disabled, false);
  session.readOnly = true;
  for (const fn of sharedListeners) fn({ instance: false });
  assert.equal(trigger.disabled, true, "只读切换后必须立即禁用多选触发器");
  assert.equal(getActivePopup(), null, "只读禁用后必须关闭多选菜单");
  serverHidden = ["m2", "m3"];
  serverPrefRev = 4;
  serverInstRev = 4;
  pendingSaves.shift().resolve(makeSnapshot(true));
  await new Promise(resolve => setImmediate(resolve));

  // 6) 第 5 步权限变更导致保存被拒绝后处于待重新读取状态；恢复可写并重新核对后，再测他端更晚变更拦截
  assert.equal(trigger.disabled, true, "只读打断保存后须保持禁用直至重新读取核对");
  session.readOnly = false;
  await mounted.show();
  assert.equal(trigger.disabled, false);
  trigger.click();
  assert.equal(getActivePopup()?.trigger, trigger, "重新核对后应可再次打开多选菜单");
  clickOption("m2"); // 发出第 1 次保存：恢复 m2 -> ["m3"]
  assert.equal(pendingSaves.length, 1);
  clickOption("m3"); // 排队第 2 次保存：恢复 m3 -> []
  assert.equal(pendingSaves.length, 1);
  // 模拟他端发布了更晚版本 instanceRevision=10
  for (const fn of sharedListeners) {
    fn({ instance: true, instanceId: "codex:local", epoch: sharedSettingsState.epoch, instanceRevision: 10 });
  }
  serverHidden = ["m3"];
  serverPrefRev = 5;
  serverInstRev = 5; // 落后于 10
  pendingSaves.shift().resolve(makeSnapshot(true));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(pendingSaves.length, 0, "发现他端更晚变更时不能继续发出旧的排队保存覆盖他端配置");
  mounted.dispose();
});


test("设置页会话实例按上次选择记忆恢复，不再跟随当前选中会话所属实例", async () => {
  // 真实导入 features/appearance/dialog.js，刻意不在 features/session/instances.js mock 中导出 activeInstanceId：
  // 若 dialog.js 重新依赖 activeInstanceId，ESM 模块链接会立即失败。
  {
    const doc = createMockDocument();
    const win = createMockWindow(doc);
    await withHarnessMocks(
      {
        "diagnostics.js": { exportAndroidDiagnostics: noop, sendAndroidDiagnostics: asyncNoop, recordDiagnostic: noop },
        "permissions.js": { mountInstancePermissions: () => ({ show: asyncNoop, refreshInstance: asyncNoop, dispose: noop }) },
        "platform.js": {
          ...(await import("../../assets/harness/platform.js")),
          isAndroidContainer: () => false,
          getAndroidAppInfo: async () => null,
          getAndroidNotificationSettings: async () => null,
          openAndroidNotificationSystemSettings: asyncNoop,
          requestAndroidNotificationPermission: asyncNoop,
          subscribeAndroidNotificationSettings: () => noop,
        },
        "pwa.js": { getPwaCacheState: () => ({ status: "idle" }), retryPwaCache: asyncNoop },
        "ui/dom.js": createDomHelperMock(doc),
        "ui/icons.js": createIconsMock(doc),
        "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
        "ui/popup.js": { ...(await import("../../assets/harness/ui/popup.js")), activePopup: null, closePopup: noop, fitPopup: noop, setActivePopup: noop },
        "ui/dialog.js": { confirmAction: async () => true },
        "ui/tooltip.js": { dismissPinnedRichTooltip: noop },
        "core/actions.js": { closeComposerMenus: noop, loadSidebar: asyncNoop, renderSidebar: noop, saveSharedSettings: asyncNoop, updateComposer: noop },
        "core/pane-registry.js": createPaneRegistryMock(),
        "core/state.js": { getConnected: () => false, session: null },
        "features/api.js": createApiMock(),
        "features/appearance/apply.js": { applyAppearance: noop, mountAutomaticThemeLightSetting: () => noop, setAppearanceThemeMode: noop, syncRemoteBackground: asyncNoop },
        "features/conversation/live-store.js": { pruneLiveThreadStores: noop },
        "features/composer/options-state.js": { rememberInstancePermissionCatalog: noop },
        "features/session/capabilities.js": { privateInputScope: () => "scope-a" },
        "features/session/instance-catalog.js": { renderSessionInstances: noop },
        "features/session/instances.js": {
          availableSessionInstances: () => [],
          installedSessionInstances: () => [],
        },
        "features/settings/remote-settings.js": { mountRemoteSettings: () => ({ refreshInstance: asyncNoop, dispose: noop }) },
        "features/settings/conversation-naming.js": { mountConversationNaming: () => ({ dispose: noop }) },
        "features/settings/mcp-settings.js": { mountMcpSettings: () => ({ dispose: noop }) },
        "features/settings/skills-settings.js": { mountSkillsSettings: () => ({ dispose: noop }) },
        "features/settings/instance-settings-cache.js": { settingsEnvironments: async () => [], settingsPageCache: () => ({ get: () => null, set: noop, clear: noop }) },
        "features/settings/instance-settings.js": {
          instanceSettingPages: [],
          mountInstanceSettingsPage: () => ({ show: asyncNoop, dispose: noop }),
          mountShortcuts: () => ({ dispose: noop }),
          readRememberedSettingsInstance: () => "claude:wsl-ubuntu",
          settingsNavigation: [],
        },
        "features/shell-state.js": { sessionMenu: null },
        "features/sidebar/list-state.js": { projectVisibleThreadCounts: () => new Map() },
      },
      async loader => {
        const dialogMod = await loader.importModule("features/appearance/dialog.js");
        assert.equal(typeof dialogMod.mountSettingsPage, "function", "设置页 dialog.js 必须在不依赖 activeInstanceId 的情况下正常链接");
      },
      { globals: { document: doc, window: win } }
    );
  }

  const mockStorage = createMemoryStorage();
  let activeChatInstance = "antigravity:local";
  let instanceCatalog = [
    { id: "codex:local", backend: "codex", label: "Codex 本机", environmentId: "local", distribution: "", user: "", home: "C:\\u", executable: "codex.exe", error: "" },
    { id: "claude:wsl-ubuntu", backend: "claude", label: "Claude Ubuntu", environmentId: "wsl:Ubuntu", distribution: "Ubuntu", user: "dev", home: "/home/dev", executable: "claude", error: "" },
    { id: "antigravity:local", backend: "antigravity", label: "Antigravity 本机", environmentId: "local", distribution: "", user: "", home: "C:\\u", executable: "agy.exe", error: "" },
  ];

  const mountFreshSession = async (scope = "scope-a") => {
    const requestedInstances = [];
    const h = await createInstanceSettingsHarness({
      instances: () => instanceCatalog,
      session: { scope, readOnly: false },
      sharedSettingsState: { epoch: 1, instanceRevision: 1 },
      activeChatInstance: () => activeChatInstance,
      storage: mockStorage,
      apiImpl: async (_path, payload) => {
        requestedInstances.push(payload.instanceId);
        const inst = instanceCatalog.find(item => item.id === payload.instanceId) || instanceCatalog[0];
        return {
          ok: true, instanceId: inst.id, backend: inst.backend, revision: "r1", preferenceRevision: "p1",
          readOnly: false, settingsEpoch: 1, instanceRevision: 1, models: [], extraSettings: [],
          settings: inst.backend === "codex"
            ? { todo: false, memories: false, multiAgent: false, goals: false, persistentSideThreads: false, ultraReasoningEnabled: false, hiddenModelIds: [] }
            : inst.backend === "claude"
              ? { awaySummaryEnabled: false, promptSuggestionEnabled: false, hiddenModelIds: [] }
              : { hiddenModelIds: [] },
        };
      },
    });
    let sharedSelection = "";
    const mounted = h.pageMod.mountInstanceSettingsPage({
      page: h.page, section: "general",
      getSelectedInstance: () => sharedSelection,
      setSelectedInstance: value => { sharedSelection = value; },
    });
    await mounted.show();
    return {
      mounted,
      requestedInstances,
      select: h.findById("settings-general-instance"),
      getShared: () => sharedSelection,
    };
  };

  // 1) 首次无记忆时，即便当前选中会话是 antigravity:local，进入设置页也选首个可用实例而非跟随当前会话。
  const first = await mountFreshSession("scope-a");
  assert.equal(first.getShared(), "codex:local");
  assert.equal(first.requestedInstances.at(-1), "codex:local");

  // 2) 手动切换到 Claude，退出设置并重建全新模块上下文（模拟刷新/重启），当前会话仍是 Antigravity，再次进入应恢复 Claude。
  first.select.value = "claude:wsl-ubuntu";
  first.select.onchange();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.getShared(), "claude:wsl-ubuntu");
  first.mounted.dispose();

  activeChatInstance = "codex:local";
  const second = await mountFreshSession("scope-a");
  assert.equal(second.getShared(), "claude:wsl-ubuntu", "再次进入设置页应恢复上一次选择的 Claude 实例，不跟随当前 Codex 会话");
  assert.equal(second.requestedInstances.at(-1), "claude:wsl-ubuntu");

  // 3) 页面内已显式选中 Claude 后，若 Claude 从目录中消失并重新检测，仍保留原目标不悄悄改投其他实例。
  const savedCatalog = instanceCatalog;
  instanceCatalog = savedCatalog.filter(item => item.id !== "claude:wsl-ubuntu");
  await second.mounted.show(true);
  assert.equal(second.select.value, "claude:wsl-ubuntu", "页面内已选实例失效时应保留原目标并停止写入");
  second.mounted.dispose();

  // 4) 退出后重新进入设置页时，若旧记忆实例已不存在，平滑回退首个可用实例；切换不同授权 scope 时不串用记忆。
  const third = await mountFreshSession("scope-a");
  assert.equal(third.getShared(), "codex:local");
  third.mounted.dispose();

  instanceCatalog = savedCatalog;
  const otherScope = await mountFreshSession("scope-b");
  assert.equal(otherScope.getShared(), "codex:local", "不同授权 scope 不应串用另一 scope 的实例记忆");
  otherScope.mounted.dispose();
});


// ============================================================================
// 板块 H（Tests #61–#66）：Token 明细、缓存写入计价与模型耗时/速度 8 项口径
// ============================================================================

async function composerMetricsHarness({ animate = false, reducedMotion = false } = {}) {
  const RealDate = Date;
  const requests = [], timers = new Map(), properties = new Map(), remembered = [], animations = [];
  let now = 100000, timerSeq = 0;

  const element = (tag, className = "", text = "") => {
    let ownText = String(text ?? "");
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const item = {
      tag,
      tagName: String(tag).toUpperCase(),
      className,
      dataset: {},
      children: [],
      attributes: {},
      parentNode: null,
      hidden: false,
      style: { setProperty: (name, value) => properties.set(name, value) },
      classList: {
        add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        contains: name => classes.has(name),
      },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name] ?? null; },
      removeAttribute(name) { delete this.attributes[name]; },
      append(...children) {
        for (const child of children) {
          if (child == null) continue;
          const next = typeof child === "string" ? { tag: "#text", textContent: child, children: [] } : child;
          next.parentNode = this;
          this.children.push(next);
        }
      },
      replaceChildren(...children) {
        this.children = [];
        ownText = "";
        this.append(...children);
      },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter(child => child !== this);
        this.parentNode = null;
      },
      get textContent() {
        return ownText + this.children.map(child => child.textContent).join("");
      },
      set textContent(value) { ownText = String(value ?? ""); this.children = []; },
    };
    if (animate) {
      item.animate = (frames, options) => {
        let done, fail;
        const finished = new Promise((resolve, reject) => { done = resolve; fail = reject; });
        const animation = {
          target: item, frames, options, finished, cancelled: false,
          finish() { done(); },
          cancel() { this.cancelled = true; fail(new Error("动画取消")); },
        };
        animations.push(animation);
        return animation;
      };
    }
    return item;
  };

  const node = Object.assign(element("span", "composer-metrics"), {
    id: "session-metrics",
    hidden: true,
    isConnected: true,
    clientWidth: 260,
    scrollWidth: 160,
    closest: () => null,
  });
  const quota = { hidden: false, getBoundingClientRect: () => ({ width: 118 }) };
  let lastTooltip = "";
  let cachedDisplay = null;

  const state = {
    selectedId: "thread-a",
    creating: false,
    selectionVersion: 1,
    messageVersion: 1,
    tokenUsageVersion: 0,
    thread: { id: "thread-a", viewKind: "main" },
    turns: new Map([["turn-current", { id: "turn-current", status: "completed" }]]),
    backend: "codex",
    instance: "codex:local",
    active: true,
    connected: true,
    pageLeaving: false,
    session: { device: { id: "device-a", createdAtMs: 1 }, capabilities: { sessionMetrics: true } },
    document: { hidden: false },
    composerTooltips: {
      update: (_target, title) => { lastTooltip = title || ""; },
      clearContent: () => { lastTooltip = ""; },
      reposition: noop,
    },
  };
  const composerTooltipsProxy = {
    update: (...args) => state.composerTooltips?.update?.(...args),
    clearContent: (...args) => state.composerTooltips?.clearContent?.(...args),
    reposition: (...args) => state.composerTooltips?.reposition?.(...args),
    isOpen: (...args) => state.composerTooltips?.isOpen?.(...args) ?? false,
  };
  const FakeDate = class extends RealDate {
    static now() { return now; }
  };

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        $: selector => (selector === "#session-metrics" ? node : selector === "#claude-usage-button" ? quota : null),
        element,
      },
      "ui/tooltip.js": {
        HOVER_POPUP_DELAY_MS: 300,
        composerTooltips: composerTooltipsProxy,
        sideTooltipPoint: () => ({ left: 0, top: 0 }),
      },
      "ui/popup.js": createPopupMock(),
      "ui/scroll-follow.js": { nestedVerticalScrollCanConsume: () => false },
      "core/actions.js": { closeComposerMenus: noop },
      "core/action-guards.js": {
        canScheduleMessage: () => false,
        canSendMessage: () => false,
        canStartGoal: () => false,
        evaluateComposerGuards: () => ({}),
      },
      "core/pane-registry.js": createPaneRegistryMock({
        getMainPaneRef: ref => (ref === "metricsNode" ? node : ref === "claudeUsageBtn" ? quota : null),
        readMainSessionState: () => ({
          selectedId: state.selectedId,
          creating: state.creating,
          selectionVersion: state.selectionVersion,
          messageVersion: state.messageVersion,
          tokenUsageVersion: state.tokenUsageVersion,
          thread: state.thread,
          turns: state.turns,
        }),
      }),
      "features/api.js": createApiMock((path, payload, _rid, signal, options) => {
        const d = deferred();
        const req = { ...d, path, payload, signal, options };
        requests.push(req);
        return d.promise;
      }),
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/receipt-context.js": { receiptActivityForThread: () => null, receiptInView: () => false },
      "features/conversation/task-plan-scroll.js": { taskPlanScrollHandled: () => false },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/state.js": { editingQueuedMessage: null },
      "features/session/capabilities.js": {
        activeBackend: () => state.backend,
        antigravityThreadId: () => false,
        claudeThreadId: () => false,
        conversationBackend: () => state.backend,
        isActiveThread: () => state.active,
        privateInputScope: s => JSON.stringify(s?.device || null),
        threadReadOnly: () => false,
      },
      "features/session/instances.js": {
        activeInstanceId: () => state.instance,
        conversationInstanceId: () => state.instance,
        sessionInstanceEnabled: () => true,
      },
      "features/session/thread-cache.js": createThreadCacheMock({
        currentThreadDisplay: () => cachedDisplay || state.thread,
      }),
      "features/session/thread-display.js": {
        rememberThreadDisplay: (value, options) => {
          remembered.push({ value, options });
          if (value?.id === state.selectedId) {
            cachedDisplay = { ...(cachedDisplay || state.thread), ...value };
          }
        },
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/composer/composer-rules.js": { isThreadOwnedElsewhere: () => false },
      "features/composer/prompt-editor.js": { focusPromptEditor: noop, resizeComposerInput: noop },
      "features/composer/send-state.js": createSendStateMock({
        claudeGiveUpDelayMs: 60000,
        pendingFeedbackReady: () => false,
      }),
    },
    globals: {
      Date: FakeDate,
      document: state.document,
      window: { matchMedia: () => ({ matches: reducedMotion }) },
      matchMedia: () => ({ matches: reducedMotion }),
      setTimeout: (callback, delay) => {
        const id = ++timerSeq;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout: id => timers.delete(id),
    },
  });

  const coreStateMod = await loader.importModule("core/state.js");
  coreStateMod.setConnected(state.connected);
  coreStateMod.setPageLeaving(state.pageLeaving);
  coreStateMod.setSession(state.session);
  const metricsMod = await loader.importModule("features/composer/metrics.js");
  const composerMod = await loader.importModule("features/composer/composer.js");

  activeCleanups.push(() => {
    try { metricsMod.resetComposerMetrics(); } catch {}
    loader.dispose();
  });

  const value = (overrides = {}) => {
    const metrics = {
      source: "codex-rollout",
      turnId: "turn-current",
      inputTokens: 999_952,
      outputTokens: 48,
      cachedInputTokens: 968_000,
      turnTokens: 1_000_000,
      totalTokens: 5_000_000,
      steps: 20,
      durationMs: 18_620,
      tokensPerSecond: 48,
      firstTokenMs: 1_240,
      cacheHitRate: 0.968,
      ...overrides,
    };
    if (metrics.tokensPerSecond != null && metrics.steps > 0 && metrics.outputTokens > 0) {
      metrics.timedRequests ??= metrics.steps;
      metrics.timedOutputTokens ??= metrics.outputTokens;
      metrics.requestDurationMs ??= 1000;
      if (!Object.hasOwn(metrics, "requestTimingSource")) metrics.requestTimingSource = "client";
      if (!Object.hasOwn(metrics, "requestTimingVersion")) metrics.requestTimingVersion = 3;
    }
    return metrics;
  };

  // 通过真实 composerMetricsDetail 渲染获取生产 composerMetricsFee 的精确输出，不复制/降级生产逻辑。
  const renderFee = costUsd => {
    const root = element("div");
    metricsMod.composerMetricsDetail({
      source: "codex-rollout",
      turnId: "turn",
      cachedInputTokens: null,
      billing: { models: [], rows: [{ kind: "input", tokens: 1, costUsd }], totalTokens: null, totalCostUsd: null },
    }, []).render(root);
    const flatten = n => [n, ...n.children.flatMap(flatten)];
    const feeNode = flatten(root).find(n => n.className === "composer-metrics-detail-fee");
    return String(feeNode?.textContent || "").replace(/^\s*\/\s*/, "");
  };

  const context = {
    Date: FakeDate,
    element,
    get document() { return state.document; },
    get selectedId() { return state.selectedId; },
    set selectedId(v) { state.selectedId = v; },
    get creating() { return state.creating; },
    set creating(v) { state.creating = v; },
    get selectionVersion() { return state.selectionVersion; },
    set selectionVersion(v) { state.selectionVersion = v; },
    get messageVersion() { return state.messageVersion; },
    set messageVersion(v) { state.messageVersion = v; },
    get tokenUsageVersion() { return state.tokenUsageVersion; },
    set tokenUsageVersion(v) { state.tokenUsageVersion = v; },
    get thread() { return state.thread; },
    set thread(v) { state.thread = v; cachedDisplay = null; },
    get turns() { return state.turns; },
    set turns(v) { state.turns = v; },
    get backend() { return state.backend; },
    set backend(v) { state.backend = v; },
    get instance() { return state.instance; },
    set instance(v) { state.instance = v; },
    get active() { return state.active; },
    set active(v) { state.active = v; },
    get connected() { return state.connected; },
    set connected(v) { state.connected = v; coreStateMod.setConnected(v); },
    get pageLeaving() { return state.pageLeaving; },
    set pageLeaving(v) { state.pageLeaving = v; coreStateMod.setPageLeaving(v); },
    get session() { return state.session; },
    set session(v) { state.session = v; coreStateMod.setSession(v); },
    get composerTooltips() { return state.composerTooltips; },
    set composerTooltips(v) { state.composerTooltips = v; },
    get composerMetricsState() { return metricsMod.composerMetricsState; },
    set composerMetricsState(v) { metricsMod.setComposerMetricsState(v); },
    composerMetricsCompact: metricsMod.composerMetricsCompact,
    composerMetricsDetail: metricsMod.composerMetricsDetail,
    composerMetricsFee: renderFee,
    normalizeComposerMetrics: metricsMod.normalizeComposerMetrics,
    composerRequestDuration: metricsMod.composerRequestDuration,
    composerRequestDurationDetail: metricsMod.composerRequestDurationDetail,
    composerMetricsCacheCountdown: metricsMod.composerMetricsCacheCountdown,
    composerMetricNumber: metricsMod.composerMetricNumber,
    fitComposerMetrics: metricsMod.fitComposerMetrics,
    resetComposerMetrics: metricsMod.resetComposerMetrics,
    renderComposerMetrics: metricsMod.renderComposerMetrics,
    syncComposerMetrics: composerMod.syncComposerMetrics,
  };

  return {
    context, node, quota, requests, timers, properties, remembered, animations, value,
    text: () => node.children.map(c => c.textContent).join("  "),
    tooltip: () => lastTooltip,
    advance: ms => { now += ms; },
    complete(index = 0, overrides = {}) {
      const req = requests[index];
      const metrics = value(overrides);
      req.resolve({ ok: true, threadId: req.payload.threadId, backend: req.payload.backend, metrics });
    },
    flush: () => settle(4),
  };
}


test("Token 明细按双列显示整串数量与金额，汇总行同排显示本轮与累计，悬停与固定均不提供关闭按钮", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  const billing = { models: ["model-a"], rows: [
    { kind: "input", tokens: 18400, costUsd: .0368 },
    { kind: "output", tokens: 4800, costUsd: .048 },
    { kind: "cacheRead", tokens: 63200, costUsd: .01264 },
  ], totalTokens: 86400, totalCostUsd: .09744, sessionTotalCostUsd: 3.84 };
  const value = c.normalizeComposerMetrics(h.value({ billing, totalTokens: 20_000_000 }));
  const content = c.composerMetricsDetail(value, [
    ["平均首字", "420ms"], ["本轮耗时", "32s"], ["缓存命中", "77.5%"],
    ["输出速度", "150tk/s"], ["平均速度", "128tk/s"], ["模型耗时", "28.4s"], ["工具耗时", "31.2s"],
  ]);
  const root = c.element("div", "");
  content.render(root, false, () => {});
  assert.match(root.textContent, /model-a输入18\.4k \/ \$0\.04输出4\.8k \/ \$0\.05缓存读取63\.2k \/ \$0\.01/);
  assert.match(root.textContent, /本轮86\.4k \/ \$0\.10累计20M \/ \$3\.84/);
  assert.doesNotMatch(root.textContent, /类型|费用 \$|单价|公式|口径|未缓存|其中|每百万|合计/);
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  const nodes = flatten(root);
  assert.ok(nodes.every(node => !["table", "thead", "tbody", "tfoot", "tr", "td", "th"].includes(node.tag)));
  assert.equal(nodes.filter(node => node.attributes.role === "listitem").length, 5);
  assert.deepEqual(nodes.filter(node => node.className === "composer-metrics-detail-timing-item")
    .map(node => node.textContent), ["输出速度150tk/s", "平均速度128tk/s", "平均首字420ms", "缓存命中77.5%", "本轮耗时32s", "模型耗时28.4s", "工具耗时31.2s"]);
  assert.deepEqual(nodes.filter(node => node.dataset.slot).map(node => node.dataset.slot),
    ["input", "output", "read", "turn-total", "session-total"]);
  const totalsRow = nodes.find(node => node.className === "composer-metrics-detail-totals");
  assert.ok(totalsRow, "双列汇总行应由 composer-metrics-detail-totals 容器包裹");
  assert.match(nodes.find(node => node.dataset.slot === "input").attributes["aria-label"], /18,400 Token/);
  assert.match(nodes.find(node => node.dataset.slot === "session-total").attributes["aria-label"], /累计 20,000,000 Token，费用 \$3\.84/);
  assert.equal(nodes.filter(node => node.tag === "button").length, 0, "悬停不显示关闭按钮");
  const pinned = c.element("div", "");
  content.render(pinned, true);
  assert.equal(pinned.textContent, root.textContent);
  assert.equal(flatten(pinned).filter(node => node.tag === "button").length, 0);
  // 同轮调用多模型时标题使用 " / " 拼接。
  const multiModelRoot = c.element("div", "");
  c.composerMetricsDetail(c.normalizeComposerMetrics(h.value({ billing: { ...billing, models: ["model-a", "model-b"] } })), [])
    .render(multiModelRoot);
  assert.equal(multiModelRoot.children[0].children[0].textContent, "model-a / model-b");
  // 校验两列等宽网格布局、方案 A 双列汇总行（左本轮/右累计）与单侧汇总跨列回退。
  const css = loadHarnessCss();
  assert.ok(css.hasDeclaration(".composer-metrics-detail-body", "grid-template-columns", /^repeat\(2,\s*minmax\(0,\s*1fr\)\)$/));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-usage", "grid-template-columns", "subgrid"));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-timings", "grid-template-columns", "subgrid"));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-totals", "grid-column", /^1\s*\/\s*-1$/));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-totals", "display", "grid"));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-totals", "grid-template-columns", "subgrid"));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-totals:first-child", "border-top", "0"));
  assert.ok(css.hasDeclaration(
    ".composer-metrics-detail-totals > .composer-metrics-detail-field :is(.composer-metrics-detail-label, .composer-metrics-detail-fee)",
    "color",
    "inherit",
  ));
  assert.ok(css.hasDeclaration(
    ".composer-metrics-detail-totals > .composer-metrics-detail-field .composer-metrics-detail-value::before",
    "font-weight",
    "400",
  ));
  assert.ok(css.hasDeclaration(
    ".composer-metrics-detail-totals > .composer-metrics-detail-field .composer-metrics-detail-value::after",
    "font-weight",
    "400",
  ));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-totals.is-single > .composer-metrics-detail-field", "grid-column", /^1\s*\/\s*-1$/));
  assert.ok(css.hasDeclaration(".composer-tooltip.composer-metrics-detail", "--detail-pad", "7px", { media: "(max-width: 340px)" }));
  assert.ok(css.hasDeclaration(".composer-tooltip.composer-metrics-detail", "--detail-gutter", "8px", { media: "(max-width: 340px)" }));
  assert.ok(css.hasDeclaration(".composer-tooltip.composer-metrics-detail", "--detail-gap", "5px", { media: "(max-width: 340px)" }));
  assert.equal(
    css.findRules(/\.composer-metrics-detail-(?:field:nth-child|timing-item:last-child)/)
      .some(rule => rule.declarations.some(d => d.prop === "grid-column" && /^1\s*\/\s*-1$/.test(d.value))),
    false,
  );
  assert.ok(css.hasDeclaration(".composer-metrics-detail-value", "min-width", "0"));
  assert.ok(css.hasDeclaration(".composer-metrics-detail-value", "max-width", "100%"));
  assert.ok(css.hasDeclaration(".composer-anchor > .composer-metrics", "cursor", "pointer", { media: null }));
});


test("Token 明细保留未知费用，极小非零费用不显示免费，非法或缺失累计时不伪造整会话费用", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  const billing = { models: ["model-a"], rows: [
    { kind: "input", tokens: 10, costUsd: .000001 },
    { kind: "output", tokens: 5, costUsd: null },
    { kind: "cacheRead", tokens: 20, costUsd: .00001 },
  ], totalTokens: 35, totalCostUsd: .000011, sessionTotalCostUsd: null };
  const value = c.normalizeComposerMetrics(h.value({ billing }));
  assert.equal(value.billing.totalCostUsd, null);
  assert.equal(value.billing.sessionTotalCostUsd, null);
  const root = c.element("div", "");
  c.composerMetricsDetail(value, []).render(root, false, () => {});
  assert.match(root.textContent, /<\$0\.01/);
  assert.match(root.textContent, /输出5 \/ —/);
  assert.match(root.textContent, /本轮35 \/ —累计5M \/ —/);
  // totalIncomplete=true 时隐藏累计列并清掉整会话费用，单列本轮回退为 is-single 占满整行。
  const incomplete = c.normalizeComposerMetrics(h.value({
    source: "antigravity-acp",
    totalIncomplete: true,
    totalTokens: 5_000_000,
    billing: { ...billing, sessionTotalCostUsd: 9.99 },
  }));
  assert.equal(incomplete.billing.sessionTotalCostUsd, null);
  const incompleteRoot = c.element("div", "");
  c.composerMetricsDetail(incomplete, []).render(incompleteRoot, false, () => {});
  assert.match(incompleteRoot.textContent, /本轮35 \/ —/);
  assert.doesNotMatch(incompleteRoot.textContent, /累计/);
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  assert.ok(flatten(incompleteRoot).some(n => n.className === "composer-metrics-detail-totals is-single"));
  // 整会话累计刷新时详情缓存键必须同步变化，驱动已展开浮层原位更新。
  const prevKey = c.composerMetricsDetail(c.normalizeComposerMetrics(h.value({
    billing: { models: ["model-a"], rows: [{ kind: "input", tokens: 10, costUsd: .01 }], totalTokens: 10, totalCostUsd: .01, sessionTotalCostUsd: 1.2 },
    totalTokens: 1000,
  })), []).key;
  const nextKey = c.composerMetricsDetail(c.normalizeComposerMetrics(h.value({
    billing: { models: ["model-a"], rows: [{ kind: "input", tokens: 10, costUsd: .01 }], totalTokens: 10, totalCostUsd: .01, sessionTotalCostUsd: 1.5 },
    totalTokens: 1000,
  })), []).key;
  assert.notEqual(prevKey, nextKey);
  const invalid = structuredClone(billing);
  invalid.rows.push(invalid.rows[0]);
  assert.equal(c.normalizeComposerMetrics(h.value({ billing: invalid })).billing, null);
  invalid.rows = [{ kind: "input", tokens: -1, costUsd: 1 }];
  assert.equal(c.normalizeComposerMetrics(h.value({ billing: invalid })).billing, null);
  const oldClaude = c.normalizeComposerMetrics(h.value({ source: "claude-native", billing: null,
    inputTokens: 150, cachedInputTokens: 40, outputTokens: 20, turnTokens: 170 }));
  const legacyRoot = c.element("div", "");
  c.composerMetricsDetail(oldClaude, []).render(legacyRoot, false, () => {});
  assert.doesNotMatch(legacyRoot.textContent, /输入/, "没有缓存写入明细时不能把含写入的 Token 当成普通输入");
  const cacheWrites = c.normalizeComposerMetrics(h.value({ totalTokens: null, billing: {
    models: [], rows: [
      { kind: "cacheWrite5m", tokens: 0, costUsd: 0 },
      { kind: "cacheWrite1h", tokens: 2, costUsd: .00001 },
      { kind: "cacheWrite", tokens: 3, costUsd: null },
    ], totalTokens: 5, totalCostUsd: null,
  } }));
  const cacheRoot = c.element("div", "");
  c.composerMetricsDetail(cacheWrites, []).render(cacheRoot, false, () => {});
  assert.match(cacheRoot.textContent, /缓存写入5 \/ —本轮5 \/ —/);
  assert.doesNotMatch(cacheRoot.textContent, /输入|输出|缓存读取|5m|1h|累计/, "有缓存写入也不能为缺失项目补占位");
  // 仅有整会话累计且无分项明细行时，汇总行应为 usage 首子元素并跨满整行（is-single），且正确保留 0 Token / $0.00 与 0 / —。
  const sessionOnlyZero = c.normalizeComposerMetrics(h.value({
    inputTokens: null, outputTokens: null, cachedInputTokens: null, turnTokens: null,
    totalTokens: 0,
    billing: { models: ["model-a"], rows: [], totalTokens: null, totalCostUsd: null, sessionTotalCostUsd: 0 },
  }));
  const sessionOnlyRoot = c.element("div", "");
  c.composerMetricsDetail(sessionOnlyZero, []).render(sessionOnlyRoot, false, () => {});
  const usageChildren = sessionOnlyRoot.children[1].children[0].children;
  assert.equal(usageChildren.length, 1);
  assert.equal(usageChildren[0].className, "composer-metrics-detail-totals is-single");
  assert.equal(usageChildren[0].textContent, "累计0 / $0.00");
  const sessionOnlyUnknownCost = c.normalizeComposerMetrics(h.value({
    inputTokens: null, outputTokens: null, cachedInputTokens: null, turnTokens: null,
    totalTokens: 0,
    billing: { models: ["model-a"], rows: [], totalTokens: null, totalCostUsd: null, sessionTotalCostUsd: null },
  }));
  const sessionUnknownRoot = c.element("div", "");
  c.composerMetricsDetail(sessionOnlyUnknownCost, []).render(sessionUnknownRoot, false, () => {});
  assert.equal(sessionUnknownRoot.children[1].children[0].children[0].textContent, "累计0 / —");
  // 非两源（codex-rollout）上报 totalIncomplete=true 时归一化阶段同样清零整会话费用并隐藏累计列。
  const codexIncomplete = c.normalizeComposerMetrics(h.value({
    source: "codex-rollout",
    totalIncomplete: true,
    totalTokens: 5_000_000,
    billing: { ...billing, sessionTotalCostUsd: 12.34 },
  }));
  assert.equal(codexIncomplete.totalIncomplete, true);
  assert.equal(codexIncomplete.billing.sessionTotalCostUsd, null);
});


test("Token 详情各类指标缺项后保持既有顺序，空指标不产生空容器", async () => {
  const c = (await composerMetricsHarness()).context;
  const metrics = { source: "codex-rollout", turnId: "turn", cachedInputTokens: null,
    billing: { models: [], rows: [], totalTokens: null, totalCostUsd: null } };
  const order = ["输出速度", "平均速度", "平均首字", "缓存命中", "本轮耗时", "模型耗时", "工具耗时", "压缩耗时"];
  for (let mask = 0; mask < 1 << order.length; mask++) {
    const entries = order.map((label, index) => [label, mask & 1 << index ? "0ms" : index % 2 ? null : " "]);
    const detail = c.composerMetricsDetail(metrics, [...entries].reverse().concat([["未知指标", "不展示"]]));
    const expected = order.filter((_, index) => mask & 1 << index);
    if (!expected.length) { assert.equal(detail, null); continue; }
    const root = c.element("div"); detail.render(root);
    const sections = root.children[1].children;
    assert.equal(sections.length, 1, "只有指标时不生成空用量区和分隔占位");
    assert.deepEqual(sections[0].children.map(item => item.children[0].textContent), expected);
    assert.ok(sections[0].children.every(item => item.children[1].textContent === "0ms"), "有效零值不能隐藏");
    assert.equal(detail.key, c.composerMetricsDetail(metrics, entries).key, "原始顺序变化不重建同一份详情");
  }
});


test("Token 详情只排列有数据的用量项，保留零值、未知费用并省略未知合计", async () => {
  const c = (await composerMetricsHarness()).context;
  const metrics = { source: "claude-native", turnId: "turn", cachedInputTokens: null,
    billing: { models: [], rows: [
      { kind: "cacheWrite", tokens: 5, costUsd: null },
      { kind: "cacheRead", tokens: 0, costUsd: 0 },
      { kind: "output", tokens: 0, costUsd: null },
    ], totalTokens: null, totalCostUsd: null } };
  const root = c.element("div"); c.composerMetricsDetail(metrics, []).render(root);
  const rows = root.children[1].children[0].children;
  assert.deepEqual(rows.map(row => row.dataset.slot), ["output", "read", "write"]);
  assert.match(root.textContent, /输出0 \/ —缓存读取0 \/ \$0\.00缓存写入5 \/ —/);
  assert.doesNotMatch(root.textContent, /输入|本轮|累计|合计/);
  assert.equal(root.children[1].children.length, 1, "没有指标时不生成下方空区");
});


test("缓存写入的三种计价档只显示一格，先合计原始费用再保留两位小数", async () => {
  const h = await composerMetricsHarness(), c = h.context;
  const rows = [
    { kind: "cacheWrite1h", tokens: 2000, costUsd: .0041 },
    { kind: "input", tokens: 12_800_000, costUsd: 38.4 },
    { kind: "cacheWrite", tokens: 1000, costUsd: .0041 },
    { kind: "output", tokens: 0, costUsd: 0 },
    { kind: "cacheWrite5m", tokens: 100_000, costUsd: .0041 },
  ];
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  const render = (rows, tokens) => {
    const billing = { rows, totalTokens: tokens, totalCostUsd: rows.reduce((a, r) => a + r.costUsd, 0), sessionTotalCostUsd: 80 };
    const detail = c.composerMetricsDetail(c.normalizeComposerMetrics(h.value({ billing, cachedInputTokens: 0, totalTokens: 25_000_000 })), []);
    const root = c.element("div"); detail.render(root);
    return flatten(root.children[1].children[0]).filter(r => r.dataset.slot).map(r => [r.dataset.slot, r.textContent]);
  };
  assert.deepEqual(render(rows, 12_903_000), [
    ["input", "输入12.8M / $38.40"], ["output", "输出0 / $0.00"], ["read", "缓存读取0 / $0.00"],
    ["write", "缓存写入103k / $0.01"], ["turn-total", "本轮12.9M / $38.41"], ["session-total", "累计25M / $80.00"],
  ]);
  const zero = rows.filter(r => !r.kind.startsWith("cacheWrite"));
  zero.push({ kind: "cacheWrite5m", tokens: 0, costUsd: 0 });
  assert.deepEqual(render(zero, 12_800_000).map(([k]) => k), ["input", "output", "read", "turn-total", "session-total"]);
  assert.equal(c.composerMetricsFee(.00499), "<$0.01");
  assert.equal(c.composerMetricsFee(.005), "$0.01");
  assert.equal(c.composerMetricsCompact(999950), "1M");
  assert.equal(c.composerMetricsCompact(999950000), "1B");
});


test("模型耗时、平均速度与平均首字遵循 8 项定稿口径：模型耗时含首字且与输出速度同分母，平均速度展示多轮均值且单轮也显示", async () => {
  const h = await composerMetricsHarness(), c = h.context; let detail;
  c.composerTooltips = { update: (_node, _title, content) => { detail = content; } };
  const shown = () => { const root = c.element("div"); detail?.render(root); return root.textContent; };
  c.syncComposerMetrics();
  h.complete(0, { outputTokens: 4800, timedOutputTokens: 4800, timedRequests: 4, steps: 4, requestDurationMs: 82_360, avgTokensPerSecond: 72.4, avgSpeedTurns: 3, avgFirstTokenMs: 7741, firstTokenMs: 12_580, generationDurationMs: 38_690, llmDurationMs: 9999 });
  await h.flush();
  assert.match(shown(), /输出速度58tk\/s平均速度72tk\/s.*平均首字7\.74s.*模型耗时1m22s/);
  assert.match(h.node.attributes["aria-label"], /平均速度 72tk\/s（3轮均值）/);
  assert.doesNotMatch(shown(), /生成耗时|模型请求耗时|推理|LLM 耗时|9999|3轮均值/);
  assert.doesNotMatch(h.text(), /模型耗时|平均速度|7\.74s/);
  // 单轮有效（avgSpeedTurns === 1）时同样显示平均速度；无 avgFirstTokenMs 时自动回退本轮首字耗时 firstTokenMs。
  h.advance(2001); c.syncComposerMetrics();
  h.complete(1, { outputTokens: 1000, timedOutputTokens: 1000, timedRequests: 2, steps: 2, requestDurationMs: 20_000, avgTokensPerSecond: 50, avgSpeedTurns: 1, avgFirstTokenMs: null, firstTokenMs: 1240, generationDurationMs: 137 });
  await h.flush();
  assert.match(shown(), /输出速度50tk\/s平均速度50tk\/s.*平均首字1\.24s.*模型耗时20s/);
  assert.doesNotMatch(shown(), /生成耗时|模型请求耗时/);
  // 有效请求计时缺失时隐藏输出速度、模型耗时与无效 avgFirstTokenMs；缺少有效 avgSpeedTurns 或 0 速度时忽略平均速度。
  h.advance(2001); c.syncComposerMetrics();
  h.complete(2, { requestDurationMs: null, timedRequests: null, timedOutputTokens: null, tokensPerSecond: null, avgTokensPerSecond: 88, avgSpeedTurns: 0, avgFirstTokenMs: 999, firstTokenMs: 850, llmDurationMs: 9999 });
  await h.flush();
  assert.match(shown(), /平均首字850ms/);
  assert.doesNotMatch(shown(), /输出速度|平均速度|模型耗时|生成耗时|999ms/);
  assert.equal(c.normalizeComposerMetrics(h.value({ avgTokensPerSecond: 0, avgSpeedTurns: 1 })).avgTokensPerSecond, null, "0 输出平均速度应被忽略");
  // 新一轮发起但数据未更新前继续保留上一轮输出速度、平均速度、模型耗时与平均首字，新轮数据到达后立即切换。
  h.advance(2001); c.syncComposerMetrics();
  h.complete(3, { outputTokens: 480, timedOutputTokens: 480, timedRequests: 2, steps: 2, requestDurationMs: 10_000, avgTokensPerSecond: 64, avgSpeedTurns: 2, avgFirstTokenMs: 973, firstTokenMs: 1180 });
  await h.flush();
  assert.match(shown(), /输出速度48tk\/s平均速度64tk\/s.*平均首字973ms.*模型耗时10s/);
  c.turns.set("next", { id: "next", items: [] }); c.renderComposerMetrics();
  assert.ok(detail, "新一轮数据尚未到达时仍保留上一轮弹窗详情");
  assert.match(shown(), /输出速度48tk\/s平均速度64tk\/s.*平均首字973ms.*模型耗时10s/, "新一轮数据尚未到达时弹窗继续显示上一轮已有数据");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(4, { turnId: "next", steps: 1, turnTokens: 100, tokensPerSecond: null, requestDurationMs: null, timedRequests: null, timedOutputTokens: null, avgTokensPerSecond: 64, avgSpeedTurns: 2, avgFirstTokenMs: null, firstTokenMs: null });
  await h.flush();
  assert.match(shown(), /平均速度64tk\/s/, "新轮尚无本轮速度时仍可展示历史有效轮次的平均速度");
  assert.doesNotMatch(shown(), /输出速度|模型耗时|平均首字|生成耗时/, "新一轮数据到达后即切为新轮结果，不沿用上一轮模型耗时");
});
