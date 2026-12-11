import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "../harness-esm-loader.mjs";
import { taskNoticeText, visibleTaskTurn } from "../../assets/harness/background-tasks.js";
import { sessionStatusPresentation } from "../../assets/harness/session-status.js";
import {
  appendLinkedText,
  computeRetryChainState,
  isRetryableTurnError,
  nativeTurnErrorTexts,
  parseTurnError,
  renderActivityErrorItem,
  renderTurnErrorNotice,
} from "../../assets/harness/features/conversation/turn-error.js";

const HARNESS_ASSET_ROOT = resolve(import.meta.dirname, "../../assets/harness");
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

async function readHarnessAsset(relPath) {
  return readFile(resolve(HARNESS_ASSET_ROOT, relPath), "utf8");
}

function deferred() {
  let resolvePromise, rejectPromise;
  const promise = new Promise((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function settle() {
  return new Promise(resolvePromise => setImmediate(resolvePromise));
}

function storage(initial = {}) {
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

function createClassList(node) {
  const tokens = () => String(node.className || "").split(/\s+/).filter(Boolean);
  return {
    add(...names) {
      const set = new Set(tokens());
      for (const name of names) if (name) set.add(String(name));
      node.className = [...set].join(" ");
    },
    remove(...names) {
      const drop = new Set(names.map(String));
      node.className = tokens().filter(name => !drop.has(name)).join(" ");
    },
    toggle(name, force) {
      const present = tokens().includes(String(name));
      const next = force === undefined ? !present : Boolean(force);
      if (next) this.add(name);
      else this.remove(name);
      return next;
    },
    contains(name) {
      return tokens().includes(String(name));
    },
  };
}

function matchesSimpleSelector(node, rawSelector) {
  if (!node || typeof node !== "object" || !node.tag) return false;
  const parts = String(rawSelector || "").split(",").map(part => part.trim()).filter(Boolean);
  const matchToken = (el, token) => {
    if (!el || typeof el !== "object" || !el.tag) return false;
    let seg = token;
    if (seg.includes(":not(:disabled)")) {
      if (el.disabled) return false;
      seg = seg.replace(/:not\(:disabled\)/g, "");
    }
    const attrMatches = [...seg.matchAll(/\[([^\]=]+)(?:=["']?([^\]"']*)["']?)?\]/g)];
    for (const [, attr, expected] of attrMatches) {
      if (attr === "open" && expected === undefined) {
        if (!el.open && !el.hasAttribute?.("open")) return false;
      } else if (expected === undefined) {
        if (!el.hasAttribute?.(attr)) return false;
      } else if (String(el.getAttribute?.(attr) ?? "") !== expected) {
        return false;
      }
    }
    seg = seg.replace(/\[[^\]]+\]/g, "");
    const idMatch = seg.match(/#([A-Za-z0-9_-]+)/);
    if (idMatch && el.id !== idMatch[1]) return false;
    seg = seg.replace(/#[A-Za-z0-9_-]+/g, "");
    const tagMatch = seg.match(/^([A-Za-z][A-Za-z0-9-]*)/);
    if (tagMatch && el.tag !== tagMatch[1].toLowerCase()) return false;
    const classMatches = [...seg.matchAll(/\.([A-Za-z0-9_-]+)/g)].map(m => m[1]);
    const nodeClasses = String(el.className || "").split(/\s+/).filter(Boolean);
    return classMatches.every(cls => nodeClasses.includes(cls));
  };
  for (const part of parts) {
    const chain = part.split(/\s+/).filter(Boolean);
    if (!chain.length) continue;
    if (!matchToken(node, chain.at(-1))) continue;
    let ok = true;
    let cur = node.parentNode;
    for (let i = chain.length - 2; i >= 0; i--) {
      let found = false;
      while (cur) {
        if (matchToken(cur, chain[i])) {
          found = true;
          cur = cur.parentNode;
          break;
        }
        cur = cur.parentNode;
      }
      if (!found) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

class FakeNode {
  constructor(tag = "div", className = "", text = "", ownerDoc = null) {
    this.tag = String(tag || "div").toLowerCase();
    this.tagName = this.tag.toUpperCase();
    this.className = className ? String(className) : "";
    this.children = [];
    this.childNodes = this.children;
    this.parentNode = null;
    this.parentElement = null;
    this.attributes = {};
    this.dataset = {};
    this.style = {
      setProperty(k, v) { this[k] = String(v); },
      removeProperty(k) { delete this[k]; },
      getPropertyValue(k) { return this[k] || ""; },
    };
    this.hidden = false;
    this.disabled = false;
    this.inert = false;
    this.open = false;
    this.value = "";
    this.title = "";
    this.id = "";
    this.type = "";
    this.href = "";
    this.target = "";
    this.rel = "";
    this.placeholder = "";
    this.isConnected = true;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 120;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.listeners = {};
    this._ownerDoc = ownerDoc;
    this._text = text ? String(text) : "";
    this.classList = createClassList(this);
  }
  get text() { return this._text; }
  set text(v) { this.textContent = v; }
  get textContent() {
    return this._text + (this.children.length ? this.children.map(child => child?.textContent || "").join("") : "");
  }
  set textContent(v) {
    this.children.length = 0;
    this._text = v == null ? "" : String(v);
  }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children.at(-1) || null; }
  _attach(child) {
    if (typeof child === "string" || typeof child === "number") {
      const textNode = new FakeNode("#text", "", String(child), this._ownerDoc);
      textNode.nodeType = 3;
      textNode.parentNode = this;
      return textNode;
    }
    if (child && typeof child === "object") {
      child.parentNode = this;
      child.parentElement = this;
    }
    return child;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue;
      this.children.push(this._attach(node));
    }
  }
  appendChild(node) {
    if (node == null) return node;
    const attached = this._attach(node);
    this.children.push(attached);
    return attached;
  }
  prepend(...nodes) {
    const items = [];
    for (const node of nodes) {
      if (node == null) continue;
      items.push(this._attach(node));
    }
    this.children.unshift(...items);
  }
  after(...nodes) {
    const parent = this.parentNode;
    if (!parent || !Array.isArray(parent.children)) return;
    const idx = parent.children.indexOf(this);
    if (idx < 0) return;
    const items = [];
    for (const node of nodes) {
      if (node == null) continue;
      items.push(parent._attach(node));
    }
    parent.children.splice(idx + 1, 0, ...items);
  }
  before(...nodes) {
    const parent = this.parentNode;
    if (!parent || !Array.isArray(parent.children)) return;
    const idx = parent.children.indexOf(this);
    if (idx < 0) return;
    const items = [];
    for (const node of nodes) {
      if (node == null) continue;
      items.push(parent._attach(node));
    }
    parent.children.splice(idx, 0, ...items);
  }
  replaceChildren(...nodes) {
    this._text = "";
    this.children.length = 0;
    this.append(...nodes);
  }
  removeChild(node) {
    const idx = this.children.indexOf(node);
    if (idx >= 0) this.children.splice(idx, 1);
    if (node) { node.parentNode = null; node.parentElement = null; }
    return node;
  }
  remove() {
    this.parentNode?.removeChild?.(this);
  }
  setAttribute(name, value) {
    const str = String(value);
    this.attributes[name] = str;
    if (name === "id") this.id = str;
    else if (name === "class") this.className = str;
    else if (name === "title") this.title = str;
    else if (name === "href") this.href = str;
    else if (name === "type") this.type = str;
    else if (name === "disabled") this.disabled = true;
    else if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = str;
    }
  }
  getAttribute(name) {
    if (Object.prototype.hasOwnProperty.call(this.attributes, name)) return this.attributes[name];
    if (name === "id" && this.id) return this.id;
    if (name === "title" && this.title) return this.title;
    if (name === "href" && this.href) return this.href;
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      if (Object.prototype.hasOwnProperty.call(this.dataset, camel)) return String(this.dataset[camel]);
    }
    return null;
  }
  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  }
  removeAttribute(name) {
    delete this.attributes[name];
    if (name === "disabled") this.disabled = false;
  }
  contains(target) {
    return Boolean(target && (this === target || this.children.some(child => child?.contains?.(target))));
  }
  matches(selector) {
    return matchesSimpleSelector(this, selector);
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (matchesSimpleSelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = parent => {
      for (const child of parent.children || []) {
        if (!child || typeof child !== "object") continue;
        if (matchesSimpleSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
    if (type === "click" && !this.action) this.action = fn;
    if (type === "click" && !this.onclick) this.onclick = fn;
  }
  removeEventListener(type, fn) {
    if (this.listeners[type] === fn) delete this.listeners[type];
  }
  dispatchEvent(event) {
    const type = typeof event === "string" ? event : event?.type;
    const ev = typeof event === "string" ? { type, target: this, preventDefault: noop, stopPropagation: noop } : event;
    if (type && typeof this.listeners[type] === "function") this.listeners[type](ev);
    if (type && typeof this[`on${type}`] === "function") this[`on${type}`](ev);
    return true;
  }
  click() {
    if (this.disabled) return;
    const ev = { type: "click", target: this, preventDefault: noop, stopPropagation: noop };
    if (typeof this.onclick === "function") return this.onclick(ev);
    if (typeof this.action === "function") return this.action(ev);
    if (typeof this.listeners.click === "function") return this.listeners.click(ev);
  }
  focus() {
    if (this._ownerDoc) this._ownerDoc.activeElement = this;
  }
  blur() {
    if (this._ownerDoc?.activeElement === this) this._ownerDoc.activeElement = null;
  }
  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  getBoundingClientRect() {
    return { top: 240, bottom: 280, left: 0, right: 320, width: 320, height: 40 };
  }
  showPopover() {}
  hidePopover() {}
}

function createMockDocument(selectorMap = {}) {
  const doc = {
    hidden: false,
    activeElement: null,
    documentElement: new FakeNode("html"),
    head: new FakeNode("head"),
    body: new FakeNode("body"),
    createElement(tag) {
      return new FakeNode(tag, "", "", doc);
    },
    createTextNode(text) {
      const node = new FakeNode("#text", "", String(text ?? ""), doc);
      node.nodeType = 3;
      return node;
    },
    getElementById(id) {
      return doc.querySelector(`#${id}`);
    },
    querySelector(selector) {
      if (Object.prototype.hasOwnProperty.call(selectorMap, selector)) {
        const entry = selectorMap[selector];
        return typeof entry === "function" ? entry() : entry;
      }
      return doc.body.querySelector(selector);
    },
    querySelectorAll(selector) {
      return doc.body.querySelectorAll(selector);
    },
    addEventListener: noop,
    removeEventListener: noop,
  };
  doc.documentElement._ownerDoc = doc;
  doc.head._ownerDoc = doc;
  doc.body._ownerDoc = doc;
  return doc;
}

function createPaneRegistryMock(overrides = {}) {
  return {
    abortAllPaneReads: noop,
    canMainPaneTakeFocus: () => true,
    canPaneTakeFocus: () => true,
    cancelPaneOptimizationsForThread: noop,
    clearAllPaneAttachments: noop,
    clearPaneDispatchErrors: noop,
    closeAllPaneMenus: noop,
    closeAllSidePaneMenus: noop,
    conversationPaneFromNode: () => null,
    dispatchToSubscribedPanes: () => ({ deliveredPanes: [], mainDelivered: false, errors: [] }),
    disposeAllConversationPanes: noop,
    getAllRegisteredConversationPanes: () => [],
    getConversationPanesForThread: () => [],
    getFocusedConversationPane: () => null,
    getLastActiveWritablePane: () => null,
    getMainConversationPane: () => null,
    getMainPaneAttachments: () => null,
    getMainPaneComposer: () => null,
    getMainPaneRef: () => null,
    getPaneDispatchErrors: () => [],
    getProtectedLiveThreadIds: () => new Set(),
    getSideConversationPanes: () => [],
    getSubscribedConversationPanes: () => [],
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
    readMainComposerState: () => ({ selectedModel: "", selectedEffort: "", selectedSkills: [], selectedFileMentions: [], selectedInlineQuotes: [], quotedReferences: [] }),
    readMainSessionState: () => ({ selectedId: null, creating: false, thread: null, turns: new Map(), selectionVersion: 1, selectionToken: 1 }),
    refitAllPaneMenus: noop,
    refitAllSidePaneMenus: noop,
    registerConversationPane: noop,
    registerMainConversationPane: noop,
    reportPaneHandlerError: noop,
    setFocusedConversationPane: noop,
    syncAllSidePanePresences: noop,
    unregisterConversationPane: noop,
    unregisterMainConversationPane: noop,
    ...overrides,
  };
}

function createCapabilitiesMock(overrides = {}) {
  return {
    activeBackend: () => "codex",
    antigravityThreadId: id => String(id || "").startsWith("antigravity-"),
    anyBackendConnected: () => true,
    approvalsAllowed: () => true,
    backendAvailable: () => true,
    backendAvailableFor: () => true,
    backendCapability: () => true,
    backendConnected: () => true,
    claudeNativeQueue: () => false,
    claudeThreadId: id => String(id || "").startsWith("claude-"),
    conversationBackend: () => "codex",
    isActiveThread: () => false,
    isAntigravity: () => false,
    isClaude: () => false,
    isComputerUseActive: () => false,
    isTransportConnected: () => true,
    normalizeRelatedView: v => v || null,
    panePollingEnabled: () => false,
    privateInputScope: value => value?.device?.id || "scope",
    queueCapability: () => false,
    serviceSideThread: () => false,
    sideThreadsEnabled: () => true,
    subagentsEnabled: () => false,
    syncAntigravityForkCapability: () => false,
    syncAntigravityGoalCapability: () => false,
    syncAntigravitySideCapability: () => false,
    temporarySideThread: () => false,
    threadActionReadOnly: () => false,
    threadForkAllowed: () => false,
    threadForkHistoryAllowed: () => false,
    threadOwnedElsewhere: () => false,
    threadReadOnly: () => false,
    threadReadOnlyApartFromOwnership: () => false,
    threadReadOnlyMessage: () => "",
    validRelatedThreadId: () => false,
    ...overrides,
  };
}

function createChannelsMock(overrides = {}) {
  return {
    ChannelEventMerger: class {},
    WORKSPACE_READ_ENDPOINTS: [],
    WORKSPACE_READ_ENDPOINT_BY_PATH: new Map(),
    activateRemoteChannels: noop,
    applyChannelConfiguration: noop,
    clearRemoteChannels: noop,
    createChannelEventStream: () => null,
    decodeWsBinaryJsonFrame: () => null,
    handleRemoteChannelEvent: () => false,
    measurementsExcludingOrigin: () => [],
    observeChannelConfiguration: noop,
    prepareRemoteTunnelAccess: asyncNoop,
    raceRemoteRead: async () => null,
    remoteChannelRoutes: () => [],
    remoteMediaCandidates: () => [],
    remoteMediaUrl: url => url || "",
    requestReadOverWs: async () => null,
    requestRemote: async () => null,
    sendRemoteMessage: async () => null,
    setReadOverWsBridge: noop,
    setRemoteChannelMeasurements: noop,
    validateRemoteReceipt: () => true,
    ...overrides,
  };
}

function createDiagnosticsMock(overrides = {}) {
  return {
    configureAndroidDiagnostics: noop,
    diagnosticLocation: () => "",
    exportAndroidDiagnostics: asyncNoop,
    newDiagnosticRequestId: () => "diag-1",
    receiveDiagnosticRequest: noop,
    recordDiagnostic: noop,
    sendAndroidDiagnostics: asyncNoop,
    setDiagnosticSink: noop,
    traceDiagnosticRequest: asyncNoop,
    ...overrides,
  };
}

function createPlatformMock(overrides = {}) {
  return {
    desktopWindowBridge: () => null,
    getAndroidAppInfo: () => null,
    getAndroidNotificationSettings: () => null,
    installAndroidClickHapticFeedback: noop,
    isAndroidContainer: () => false,
    openAndroidBrowser: noop,
    openAndroidNotificationSystemSettings: noop,
    performAndroidHapticFeedback: noop,
    postPlatformMessage: noop,
    requestAndroidNotificationPermission: async () => false,
    setAndroidNotificationSettings: noop,
    subscribeAndroidAmbientLight: () => noop,
    subscribeAndroidNotificationSettings: () => noop,
    syncAndroidSystemBars: noop,
    ...overrides,
  };
}

function createPopupMock(overrides = {}) {
  return {
    activePopup: () => null,
    cancelPendingPopup: noop,
    closeAppMenus: noop,
    closePopup: noop,
    contextMenuPointerPosition: () => null,
    fitPopup: noop,
    hasPendingPopup: () => false,
    isKeyboardContextMenuEvent: () => false,
    openDeferredPopup: noop,
    openPopup: noop,
    pendingPopup: () => null,
    registerAppMenuCloser: noop,
    registerSelectCommitter: noop,
    renderPopup: noop,
    resolveContextMenuPopupOptions: o => o || {},
    setActivePopup: noop,
    togglePopup: noop,
    ...overrides,
  };
}

function createPromptEditorMock(overrides = {}) {
  return {
    blurPromptForApproval: noop,
    clampInlinePos: v => v || 0,
    composerPrompt: text => String(text ?? "").trim(),
    createFileMentionChipElement: () => new FakeNode("span"),
    createInlineQuoteChipElement: () => new FakeNode("span"),
    destroyProseMirrorPrompt: noop,
    effortLabels: { low: "轻度", medium: "中", high: "高", xhigh: "极高", max: "Max", ultra: "Ultra" },
    ensureScheduledPromptSpacing: noop,
    focusPromptEditor: noop,
    focusPromptEnd: noop,
    forgetPromptCanonicalText: noop,
    getPromptPmView: () => null,
    insertPmFileMentionAtCaret: noop,
    insertPmFileMentionAtRange: noop,
    insertPmGoalAtSlash: noop,
    insertPmInlineQuoteAtCaret: noop,
    insertPmInlineQuoteAtRange: noop,
    insertPmSkillAtSlash: noop,
    invalidateEditorHeightCache: noop,
    mountProseMirrorPrompt: () => ({ view: { state: { doc: { textContent: "" } } }, destroy: noop }),
    pastePmCodexSkills: noop,
    pastePmInlineMentions: noop,
    pmFileMentionNodeKey: item => item?.path || "",
    pmInlineQuoteNodeKey: item => item?.id || "",
    promptBoundaryOffset: () => 0,
    promptDomText: el => String(el?.value ?? ""),
    promptFileMentionPlacements: () => [],
    promptPlainText: el => String(el?.value ?? ""),
    promptSelection: () => ({ start: 0, end: 0 }),
    promptSkillPlacements: () => [],
    promptSlashSegmentStart: () => 0,
    promptSlashSnapshot: () => ({ text: "", offset: 0 }),
    promptTokenPlacements: () => [],
    promptTokensBeforeBoundary: () => [],
    removePmInlineQuoteById: noop,
    replacePromptRange: noop,
    requestPromptEndFocus: noop,
    resizeComposerInput: noop,
    resizeEditorInput: noop,
    resolvePmDocRange: () => null,
    resolvePromptSelectionRange: () => null,
    restorePromptCanonicalContent: noop,
    sameSkills: (left, right) =>
      JSON.stringify((left || []).map(skill => `${skill?.name || ""}\0${skill?.path || ""}`))
      === JSON.stringify((right || []).map(skill => `${skill?.name || ""}\0${skill?.path || ""}`)),
    serializeComposerPromptParts: text => ({ prompt: String(text ?? "").trim(), skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
    serializePromptSelectionForClipboard: () => null,
    setPromptSelection: noop,
    skillIdentity: s => s?.path || s?.name || "",
    skillNodeKey: s => s?.path || s?.name || "",
    skillToken: s => `$${s?.name || ""}`,
    skillVisibleName: s => s?.name || "",
    syncPmSkillMentions: noop,
    syncPromptTrailingBreak: noop,
    syncRequestedPromptEndFocus: noop,
    syncSelectedSkillsFromPrompt: noop,
    writePromptContent: (el, text) => { if (el) el.value = String(text ?? ""); },
    ...overrides,
  };
}

function createDomModule(doc, selectorLookup = null) {
  const element = (tag, className = "", text = "") => {
    const node = new FakeNode(tag, className, text, doc);
    return node;
  };
  const button = (text, label, action, className = "") => {
    const node = element("button", className, text);
    node.type = "button";
    if (label) {
      node.setAttribute("aria-label", label);
      node.title = label;
    }
    node.onclick = action;
    node.action = action;
    return node;
  };
  const $ = (selector, root = null) => {
    if (root) return root.querySelector?.(selector) || null;
    if (selectorLookup) {
      const found = selectorLookup(selector);
      if (found !== undefined) return found;
    }
    return doc.querySelector(selector);
  };
  const $$ = (selector, root = null) => (root || doc).querySelectorAll?.(selector) || [];
  return { $, $$, el: element, element, button };
}

function createWindowGlobals(doc, extra = {}) {
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    visualViewport: { width: 1280, height: 800, offsetTop: 0, offsetLeft: 0 },
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    requestAnimationFrame: cb => { cb(); return 1; },
    cancelAnimationFrame: noop,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    document: doc,
    ...extra,
  };
  return {
    document: doc,
    window: win,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    HTMLElement: FakeNode,
    Element: FakeNode,
    Node: FakeNode,
    ...extra,
  };
}

function createIconsMock(doc) {
  return {
    icon: name => new FakeNode("svg", name || "", "", doc),
    installSessionActiveAnimationSync: noop,
    productLogo: () => new FakeNode("img", "", "", doc),
    productLogoSrc: () => "",
    promptOptimizationIcon: () => new FakeNode("svg", "sparkles", "", doc),
    syncProductLogos: noop,
    syncSessionActiveAnimations: noop,
  };
}

function createCompactionMock(overrides = {}) {
  return {
    checkPendingCompactionReceipt: asyncNoop,
    compactContextForThread: asyncNoop,
    compactionInProgress: () => false,
    compactionLocked: () => false,
    compactionModelChoice: () => "",
    compactionQueueSendReason: () => "",
    compactionVersion: 0,
    compactions: new Map(),
    currentCompaction: () => ({ state: "idle" }),
    manuallyUnlockCompaction: noop,
    normalizeCompaction: v => v,
    persistCompactions: noop,
    receiveCompactionLifecycle: noop,
    reconcileCompaction: noop,
    renderCompactionBanner: () => null,
    resolveCompactionReceipt: noop,
    restoreCompactions: noop,
    ...overrides,
  };
}

function createShellStateMock(overrides = {}) {
  return {
    announceAppReady: noop,
    composerScroll: null,
    desktopSidebarOpen: true,
    messagesResizeObserver: null,
    messagesWidthAnchor: null,
    sessionMenu: { invalidate: () => null },
    sessionTools: null,
    setCloseMobileSidebar: noop,
    setComposerScroll: noop,
    setDesktopSidebarOpen: noop,
    setMessagesResizeObserver: noop,
    setMessagesWidthAnchor: noop,
    setSessionMenu: noop,
    setSessionTools: noop,
    setSidebarLayoutCleanup: noop,
    setSyncRelatedSidebarLayout: noop,
    setTaskPlanScroll: noop,
    setWorkspaceOpenIn: noop,
    taskPlanScroll: null,
    workspaceOpenIn: null,
    ...overrides,
  };
}

function createGoalStateMock(overrides = {}) {
  return {
    antigravityUnsupportedGoalControl: () => false,
    assignGoalEditPending: noop,
    clearAllGoalEditState: noop,
    editableGoalStatuses: new Set(),
    fitGoalEditor: noop,
    formatGoalDuration: () => "",
    goalCommandMatches: () => false,
    goalComposerAction: () => "",
    goalComposerPlaceholder: "描述你的目标，定义可衡量的成果，以获得最佳效果",
    goalComposerReason: () => "",
    goalComposerReceiptMessage: () => "",
    goalComposerRecoveries: new Map(),
    goalDurationSeconds: () => 0,
    goalEditBaseline: () => null,
    goalEditDraft: null,
    goalEditDraftFor: () => null,
    goalEditDrafts: new Map(),
    goalEditPending: null,
    goalEditPendingFor: () => null,
    goalEditPendings: new Map(),
    goalEditPollTimer: null,
    goalEditPollTimers: new Map(),
    goalEditReceiptRequest: null,
    goalEditReceiptRequestFor: () => null,
    goalEditReceiptRequests: new Map(),
    goalReceiptOutcome: () => null,
    goalRecordThreadId: () => "",
    goalStatusView: () => null,
    goalSubmissionState: () => null,
    goalSupportsLiveTimer: () => false,
    hydrateGoalComposerRecord: noop,
    registerGoalLiveTimer: noop,
    sameGoalEditBaseline: () => true,
    setGoalEditDraft: noop,
    setGoalEditDraftFor: noop,
    setGoalEditPending: noop,
    setGoalEditPendingFor: noop,
    setGoalEditPollTimer: noop,
    setGoalEditPollTimerFor: noop,
    setGoalEditReceiptRequest: noop,
    setGoalEditReceiptRequestFor: noop,
    setSelectedGoal: noop,
    stopGoalLiveTimer: noop,
    stopGoalLiveTimerFor: noop,
    syncGoalLiveTimer: noop,
    unfinishedGoal: () => null,
    unregisterGoalLiveTimer: noop,
    updateGoalDurationView: noop,
    updateGoalLiveView: noop,
    validGoalEditPayload: () => false,
    updateGoalDurationView: noop,
    updateGoalLiveView: noop,
    validGoalEditPayload: () => false,
    ...overrides,
  };
}

function createConnectionStateMock(overrides = {}) {
  return {
    cancelConnectionProbe: noop,
    cancelPendingNetworkProbeTimer: noop,
    channelRtts: new Map(),
    clearNetworkAuthority: noop,
    connecting: false,
    connectionCycleVersion: 0,
    connectionErrorMessage: "",
    connectionFastProbeStep: 0,
    connectionFastProbeTimer: null,
    connectionGraceDeadline: 0,
    connectionGraceExpireHandler: null,
    connectionLatencyFloor: 0,
    connectionLatencyRefresh: 0,
    connectionLatencyVersion: 0,
    connectionOfflineGraceTimer: null,
    connectionOfflinePending: false,
    connectionPollPending: false,
    connectionPollVersion: 0,
    connectionReconnecting: false,
    connectionRecoveryRequest: null,
    connectionRouteSignature: "",
    connectionRtt: 0,
    connectionRttDescription: () => "",
    connectionWasReconnectingBeforeHide: false,
    currentChannelMeasurements: () => [],
    foregroundReadGeneration: 0,
    foregroundReadsRetired: false,
    initialAuthenticationRequired: false,
    isNativeAuthorityProtected: () => false,
    isNetworkOnline: () => true,
    loginPageCleanup: null,
    markMessageChannelUnavailable: noop,
    networkAuthority: null,
    noteHttpNetworkReachable: noop,
    recordRuntimeDiagnostic: noop,
    recoveryErrorSilenceDepth: 0,
    refreshAll: asyncNoop,
    refreshTimer: null,
    remoteLoginClientId: "",
    renderConnectionIndicator: noop,
    restoreAuthenticationRequirement: noop,
    sessionRecoveryReads: new Map(),
    sessionRequest: null,
    setAuthenticationRequired: noop,
    setConnecting: noop,
    setConnectionCycleVersion: noop,
    setConnectionErrorMessage: noop,
    setConnectionFastProbeStep: noop,
    setConnectionFastProbeTimer: noop,
    setConnectionGraceDeadline: noop,
    setConnectionGraceExpireHandler: noop,
    setConnectionLatencyFloor: noop,
    setConnectionLatencyRefresh: noop,
    setConnectionLatencyVersion: noop,
    setConnectionOfflineGraceTimer: noop,
    setConnectionOfflinePending: noop,
    setConnectionPollPending: noop,
    setConnectionPollVersion: noop,
    setConnectionReconnecting: noop,
    setConnectionRecoveryRequest: noop,
    setConnectionRouteSignature: noop,
    setConnectionRtt: noop,
    setConnectionWasReconnectingBeforeHide: noop,
    setForegroundReadGeneration: noop,
    setForegroundReadsRetired: noop,
    setLoginPageCleanup: noop,
    setNetworkAuthority: noop,
    setPendingNetworkProbeCancel: noop,
    setRefreshRequest: noop,
    setRefreshTimer: noop,
    setSessionRequest: noop,
    setSidebarTimer: noop,
    setStream: noop,
    setStreamBackoff: noop,
    setStreamRetry: noop,
    sidebarTimer: null,
    stream: null,
    streamBackoff: 0,
    streamRetry: null,
    syncNativeHoldOverride: noop,
    withRecoveryErrorSilence: fn => fn(),
    ...overrides,
  };
}

function elementMock(tag = "div") {
  const node = new FakeNode(tag);
  return node;
}

function withMockDom(run) {
  const prevDocument = globalThis.document;
  const doc = createMockDocument();
  globalThis.document = doc;
  try {
    return run();
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
}

function collectText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (node.tag === "#text" || node.nodeType === 3) return node._text ?? node.textContent ?? "";
  if (node.children?.length) {
    return (node._text || "") + node.children.map(collectText).join("");
  }
  return node.textContent || "";
}

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) findNodes(child, predicate, out);
  return out;
}

// 共享服务设置内存池：与历史多窗口用例对齐，按 disk 对象共享同一服务端快照并支持首次迁移旧 localStorage 记录。
const sharedSettingsServers = new WeakMap();

function defaultSharedSettingsData() {
  return {
    conversationWidth: 950,
    projectThreadLimit: 5,
    sendShortcut: "ctrl_enter",
    sessionSendMode: "queue",
    sessionTypes: { codex: true, claude: false, antigravity: false },
    sessionInstances: null,
    sessionFilter: "all",
    sidebar: { mode: null, chats: null, projects: null, pinned: null, showPinned: false, prioritySort: "default" },
    newChat: {},
    notifications: { enabled: false, approval: true, question: true, completed: true, failed: false },
    conversationNaming: { enabled: false, instanceId: "codex:local", model: "", systemPrompt: "", maxTitleChars: 36, refreshEnabled: true },
    promptOptimization: { instanceId: "codex:local", model: "", reasoningEffort: "medium", style: "concise", includeRecentContext: false, prompts: { concise: "", structured: "", coding: "" } },
  };
}

function deepMergeObject(target, patch) {
  for (const [key, value] of Object.entries(patch || {})) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      if (!target[key] || typeof target[key] !== "object") target[key] = {};
      deepMergeObject(target[key], value);
    } else {
      target[key] = value;
    }
  }
}

function readSharedSettingsForDisk(disk, scope) {
  let settings = sharedSettingsServers.get(disk);
  if (!settings) {
    settings = defaultSharedSettingsData();
    sharedSettingsServers.set(disk, settings);
  }
  if (disk?.records && scope) {
    const settingsPrefix = `elves-new-chat-settings:${scope}`;
    const modelPrefix = `elves-new-chat-model:${scope}`;
    for (const [name, text] of disk.records) {
      if (name.startsWith(settingsPrefix)) {
        const id = name.slice(settingsPrefix.length).replace(/^:/, "") || "codex:local";
        try {
          const parsed = JSON.parse(text);
          if (parsed?.version === 1) {
            settings.newChat[id] ??= {
              model: parsed.model || "",
              reasoningEffort: parsed.reasoningEffort || "",
              permissionMode: parsed.permissionMode || "",
            };
          }
        } catch {}
      } else if (name.startsWith(modelPrefix)) {
        const id = name.slice(modelPrefix.length).replace(/^:/, "") || "codex:local";
        settings.newChat[id] ??= { model: text };
      }
    }
  }
  return settings;
}

function createMediaStateMock(overrides = {}) {
  return {
    abortMessageImageRefreshes: noop,
    assetMediaReadVersion: () => 0,
    currentMessageImageOwner: () => null,
    itemMediaReadVersion: () => 0,
    markdownRenderVersion: 0,
    messageImageMediaReads: new WeakMap(),
    messageImageOwner: new WeakMap(),
    messageImageReadSequence: 0,
    openImagePreview: noop,
    remoteImagesMediaVersion: () => 0,
    scheduleMermaidBlocks: noop,
    setMarkdownRenderVersion: noop,
    setMessageImageReadSequence: noop,
    ...overrides,
  };
}

function createQueueStateMock(overrides = {}) {
  return {
    clearPaneEditingQueuedMessages: noop,
    clearQueueReorders: noop,
    editingQueuedMessage: null,
    editingQueuedPanesForEdit: () => [],
    getPaneEditingQueuedMessage: () => null,
    getQueueReorderFor: () => null,
    hasQueuedActionBusyForThread: () => false,
    moveQueueDrag: noop,
    moveQueueItem: v => v,
    pendingSteer: null,
    queueDrag: null,
    queueReorder: null,
    queueMessageDisplayPrompt: item => item?.prompt || item?.text || "",
    queueMessageIdentity: item => item?.clientUserMessageId || item?.id || "",
    queueMessageQuotes: item => item?.quotes || [],
    queueMessageText: item => item?.text || item?.prompt || "",
    queueReorders: new Map(),
    queueSnapshotIsVersioned: () => false,
    queueSnapshotRemovedMessage: () => false,
    queuedActionBusy: new Map(),
    queuedEditActions: new Map(),
    queuedEditAttachmentKeys: new Map(),
    queuedEditById: () => null,
    queuedEditChain: new Map(),
    queuedEditCheckVersion: 0,
    queuedEditChecks: new Map(),
    queuedEditContainsMessage: () => false,
    queuedEditFingerprint: () => "",
    queuedEdits: new Map(),
    restoreQueuedEdits: noop,
    sameQueueOrder: () => true,
    sanitizeQueuedEdit: v => v,
    scrollQueueDrag: noop,
    setEditingQueuedMessage: noop,
    setPaneEditingQueuedMessage: noop,
    setPendingSteer: noop,
    setQueueDrag: noop,
    setQueueReorder: noop,
    setQueueReorderFor: noop,
    setQueuedEditCheckVersion: noop,
    syncEditableMessageMetadata: noop,
    validQueuedMessageEdit: () => false,
    ...overrides,
  };
}

function createRelatedStateMock(overrides = {}) {
  return {
    conversationHistoryKey: () => "",
    conversationHistoryPosition: 0,
    persistRelatedOperations: noop,
    relatedBackPending: false,
    relatedExitTransition: null,
    relatedHistoryKey: () => "",
    relatedMenuTimer: null,
    relatedNavigationOwner: null,
    relatedOperationKey: () => "",
    relatedOperationStorageKey: "elves-related-operations",
    relatedOperationTimer: null,
    relatedSessionCheckTimer: null,
    relatedSessionView: null,
    relatedThreadOperations: new Map(),
    relatedThreadViews: new Map(),
    restoringTransientHistory: null,
    sessionMenuIsOpen: () => false,
    setRelatedBackPending: noop,
    setRelatedExitTransition: noop,
    setRelatedMenuTimer: noop,
    setRelatedOperationTimer: noop,
    setRelatedSessionCheckTimer: noop,
    setRelatedSessionView: noop,
    setRestoringTransientHistory: noop,
    setSideCreationView: noop,
    setTransientHistoryView: noop,
    sideCreationHistoryKey: () => "",
    sideCreationView: null,
    stopRelatedSessionTimers: noop,
    syncRelatedMenuCapabilities: noop,
    syncSideThreadUnread: noop,
    threadSideCapabilities: new Map(),
    threadSubagentCapabilities: new Map(),
    transientHistoryView: null,
    ...overrides,
  };
}

function createRelatedMock(overrides = {}) {
  return {
    adoptRelatedMenu: noop,
    animateRelatedSessionExit: noop,
    applyRelatedThreadMetadata: noop,
    clearMissingThreadSelection: noop,
    createDesktopSideThread: asyncNoop,
    dismissSideCreation: noop,
    finishRelatedSessionExit: noop,
    handleSideThreadShortcut: noop,
    handleTransientHistoryPop: noop,
    isMissingThreadError: () => false,
    loadRelatedThreads: asyncNoop,
    openRelatedThread: asyncNoop,
    ownsRelatedOperation: () => false,
    prepareRelatedSessionExit: noop,
    relatedViewForThread: () => null,
    rememberTransientHistory: noop,
    renderRelatedOperationStatus: noop,
    requestSideCreationBack: noop,
    resetRelatedSessions: noop,
    restoreRelatedOperations: noop,
    retireNativeSideThreads: noop,
    returnToParentSession: noop,
    runRelatedOperation: asyncNoop,
    scheduleRelatedOperationCheck: noop,
    scheduleRelatedSessionCheck: noop,
    showSideCreation: noop,
    sideThreadExpired: () => false,
    syncRelatedSessionLayout: noop,
    updateSideCreationStatus: noop,
    ...overrides,
  };
}

function createMetricsMock(overrides = {}) {
  return {
    closeContextUsageTip: noop,
    compactUsageDescription: () => "",
    composerMetricNumber: v => v || 0,
    composerMetricsCacheCountdown: () => "",
    composerMetricsCompact: () => null,
    composerMetricsContext: () => null,
    composerMetricsDetail: () => "",
    composerMetricsDuration: () => "",
    composerMetricsHasTurn: () => false,
    composerMetricsLatestTurn: () => null,
    composerMetricsNumber: v => v || 0,
    composerMetricsState: null,
    composerMetricsTimingSummary: () => "",
    composerMetricsTurnDuration: () => "",
    composerMetricsTurnTimings: () => null,
    composerRequestDuration: () => "",
    composerRequestDurationDetail: () => "",
    contextUsage: () => null,
    contextUsageTip: null,
    fitComposerMetrics: noop,
    fitContextUsageTip: noop,
    mountContextUsage: noop,
    mountContextUsageFor: noop,
    normalizeComposerMetrics: v => v || null,
    renderComposerMetrics: noop,
    resetComposerMetrics: noop,
    setComposerMetricsState: noop,
    tokenCount: () => 0,
    updateContextUsage: noop,
    updateContextUsageFor: noop,
    ...overrides,
  };
}

function createThreadCacheMock(overrides = {}) {
  return {
    applyCachedModelCatalog: () => false,
    cacheDisplayData: noop,
    cachedModelCatalogs: new Map(),
    cachedReadingPosition: () => null,
    captureModelCatalogRestoreState: () => null,
    clearCachedModelCatalogs: noop,
    clearReadViews: noop,
    currentThreadDisplay: () => null,
    discardPersistentThreadDisplay: noop,
    hasPersistentModelCatalogReader: () => false,
    invalidateModelCatalog: noop,
    markCachedModelCatalogStale: noop,
    modelCatalogCacheKey: k => k || "",
    normalizeCachedModelCatalog: v => v,
    optionalCachedRead: async () => null,
    peekCachedModelCatalog: () => null,
    persistentThreadDisplayAllowed: () => false,
    readCachedInstanceModels: async () => null,
    readCachedModelCatalog: async () => null,
    readGeneration: 0,
    readScope: "scope",
    readingPosition: () => null,
    relatedMenuCache: new Map(),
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
    threadEphemeralState: () => null,
    validModelCatalogSnapshot: () => false,
    warmCachedModelCatalogs: asyncNoop,
    workspaceViewCache: new Map(),
    ...overrides,
  };
}

function createApprovalRequestsMock(overrides = {}) {
  return {
    applyBlockingRequestsSnapshot: noop,
    applyResolvedApprovalEvent: noop,
    applyServerRequestEvent: noop,
    applyServerRequestResolvedEvent: noop,
    invalidateBlockingRequests: noop,
    mergeBlockingRequestsRead: noop,
    reconcileQuestionReceipts: noop,
    recoverQuestionReceipts: asyncNoop,
    submitAsyncQuestion: asyncNoop,
    submitBlockingRequest: asyncNoop,
    syncAsyncQuestionsInBlockingState: noop,
    ...overrides,
  };
}

function createMessageEditMock(overrides = {}) {
  return {
    abortIdleMessageEdit: noop,
    applyAcceptedMessageEdit: noop,
    applyAgyOnboardingFailure: noop,
    applyMessageEditProgress: noop,
    beginMessageEdit: noop,
    cancelMessageEdit: noop,
    clearCompletedLocalEditReverts: noop,
    consumeLocalEditRevertEcho: () => false,
    editingMessage: null,
    isLocalMessageEditInFlight: () => false,
    isMessageEditApplied: () => false,
    markMessageEditApplied: noop,
    messageEditor: null,
    noteLocalEditReverted: noop,
    noteLocalMessageEditFailed: noop,
    noteLocalMessageEditStarted: noop,
    prepareHistoryPageEditHandoff: () => null,
    queuedEditSubmittingAction: () => null,
    registerMessageEditRecovery: noop,
    registerTranscriptPersistCanceler: noop,
    setEditingMessage: noop,
    settleLocalEditRevertAfterApply: noop,
    updateMessageEditor: noop,
    ...overrides,
  };
}

function createReceiptRegistryMock(overrides = {}) {
  return {
    allReceipts: () => [],
    clearReceiptRegistry: noop,
    installReceipt: noop,
    receiptById: () => null,
    receiptForPayload: () => null,
    removeReceipt: noop,
    reserveReceipt: () => null,
    retryReceipt: asyncNoop,
    settleReceiptForPayload: noop,
    stopReceiptChecks: noop,
    syncReceiptSelection: noop,
    syncReceiptView: noop,
    ...overrides,
  };
}

function createPromptOptimizationStateMock(overrides = {}) {
  return {
    cancelPromptOptimizationForScope: noop,
    cancelPromptOptimizationsForThread: noop,
    clampPromptOptimizationFileMentions: v => v || [],
    clampPromptOptimizationInlineQuotes: v => v || [],
    clampPromptOptimizationSkills: v => v || [],
    clearAllPromptOptimizations: noop,
    clearPromptOptimizations: noop,
    getPromptOptimizationSettingsDialog: () => null,
    normalizePromptOptimizationText: t => String(t ?? ""),
    promptOptimizationHosts: new Set(),
    promptOptimizationScopeKey: (s, k) => `${s}:${k}`,
    promptOptimizationSignature: () => "",
    promptOptimizationState: new Map(),
    promptOptimizations: new Map(),
    prunePromptOptimizations: noop,
    registerPromptOptimizationHost: () => noop,
    setPromptOptimizationSettingsDialog: noop,
    subscribePromptOptimization: () => noop,
    ...overrides,
  };
}

function createApprovalStateMock(overrides = {}) {
  return {
    approvalDrafts: new Map(),
    approvalReplies: new Map(),
    approvalReplyKey: () => "",
    blockingApprovalDraft: () => new Map(),
    blockingApprovalDraftKey: () => "",
    blockingApprovalIdentity: () => "",
    blockingRequestState: () => ({ epoch: 0, sourceVersion: 0 }),
    blockingRequestStates: new Map(),
    disconnectApprovalResizeObserver: noop,
    mcpToolApprovalPresentation: () => null,
    observeApprovalCommands: noop,
    questionDrafts: new Map(),
    questionReceiptChecks: new Map(),
    questionReplyReceipts: new Map(),
    renderCommandApproval: noop,
    renderMcpToolApproval: noop,
    replaceAsyncQuestions: noop,
    replaceBlockingRequests: noop,
    requestsSnapshotIsVersioned: () => false,
    restoreQuestionReceipts: noop,
    setApprovalSignature: noop,
    setQuestionReceipt: noop,
    updateBlockingApprovalControls: noop,
    ...overrides,
  };
}

function createSentDisplayMock(overrides = {}) {
  return {
    clearSentMessageDisplays: noop,
    confirmSendDisplay: noop,
    confirmedSendDisplayFor: () => null,
    finishSendDisplay: noop,
    reconcileConfirmedInputOrder: () => false,
    reconcileSentMessageDisplays: () => false,
    rememberSendDisplay: noop,
    retiredSendPayloads: new WeakSet(),
    sentMessageDisplayFor: () => null,
    sentMessageDisplays: new Map(),
    settleSentMessageDisplays: noop,
    withSentMessageDisplays: list => list || [],
    ...overrides,
  };
}

function createDeletionStateMock(overrides = {}) {
  return {
    clearAllThreadDeletionPolls: noop,
    clearThreadDeletionPoll: noop,
    filterDeletedSidebar: v => v,
    restoreThreadDeletions: noop,
    setThreadDeletion: noop,
    threadDeleted: () => false,
    threadDeletionChecks: new Set(),
    threadDeletionKey: id => id,
    threadDeletionLocked: () => false,
    threadDeletionPollTimers: new Map(),
    threadDeletionStorageKey: "elves-thread-deletions",
    threadDeletions: new Map(),
    ...overrides,
  };
}

function createInstancesMock(overrides = {}) {
  return {
    activeInstanceId: () => "codex:local",
    availableSessionInstances: () => [],
    conversationInstanceId: () => "codex:local",
    creationLocationText: () => "",
    enabledInstanceIds: () => ["codex:local"],
    installedSessionInstances: () => [],
    migrateSessionInstances: noop,
    newChatBackendOptions: () => [],
    reportClaudeRecapDefaults: noop,
    sessionInstanceEnabled: () => true,
    sessionInstances: {},
    sessionTypes: { codex: true, claude: true, antigravity: true },
    setSessionInstanceRequest: noop,
    setSessionInstances: noop,
    setSessionTypes: noop,
    threadInstanceConfirmed: () => true,
    threadLocation: () => "",
    ...overrides,
  };
}

function createSendStateMock(overrides = {}) {
  return {
    claudeGiveUpDelayMs: 180000,
    clearPendingFeedbackTimer: noop,
    composerDiagnosticState: "",
    composerRecoveryKey: "elves-failed-inputs",
    failedInputRecoveries: new Map(),
    pendingFeedbackReady: () => false,
    prepareClaudeProjectCreation: async () => true,
    queuedEditHasOriginalImages: () => false,
    sendSyncSatisfied: () => false,
    sending: null,
    setComposerDiagnosticState: noop,
    setPendingFeedbackTimer: noop,
    setSending: noop,
    setSendingSubmission: noop,
    setThreadOwnershipRetry: noop,
    threadOwnershipRetry: null,
    ...overrides,
  };
}

function createModelCatalogMock(overrides = {}) {
  return {
    claudePendingSetting: () => null,
    modelContext: () => ({ backend: "codex", instanceId: "codex:local", projectId: "" }),
    modelContextKey: id => (id === "codex:local" ? "codex" : id || "codex"),
    modelForId: () => null,
    modelIdentityMatches: (a, b) => Boolean(a && b && a === b),
    readModelCatalogForInstance: () => ({ models: [], loadedAt: 1, promise: null, error: "" }),
    reconcileRemoteFastPreference: noop,
    rememberRemoteFastPreference: noop,
    syncBackendModels: noop,
    ...overrides,
  };
}

function createScheduledMessageMock(overrides = {}) {
  return {
    applyScheduledMessageWithdrawal: noop,
    cancelScheduledMessage: asyncNoop,
    clearScheduledSelection: noop,
    evaluateMainScheduleGuard: () => ({ ok: true }),
    getScheduledMessageDialog: () => null,
    openSchedulePicker: noop,
    openScheduledMessageEditor: noop,
    openScheduledMessagePicker: noop,
    reloadScheduledMessages: asyncNoop,
    renderScheduledChip: noop,
    renderScheduledMessages: noop,
    retireScheduledMessageRead: noop,
    scheduledMessagesSupported: () => false,
    submitScheduledMessage: asyncNoop,
    syncScheduleButton: noop,
    ...overrides,
  };
}

function createSendTimingMock(overrides = {}) {
  return {
    beginSendTiming: noop,
    detectClientSurface: () => "desktop",
    observeSendTimingMessages: noop,
    observeSendTimingQueue: noop,
    reportSendTiming: noop,
    ...overrides,
  };
}

function createStreamPacerMock(overrides = {}) {
  return {
    clearStreamPacer: noop,
    dropStreamPacerKey: noop,
    feedStreamText: noop,
    flushMainStreamPacer: noop,
    flushStreamPacer: noop,
    installStreamPacer: noop,
    prefersReducedMotion: () => true,
    pruneStreamPacer: noop,
    registerStreamPacerListener: () => noop,
    seedStreamPacerFromTurns: noop,
    setStreamPacerTickHandler: noop,
    stepStreamPacerForTest: noop,
    streamPacerRenderState: () => ({ displayedLength: -1, active: false }),
    syncStreamText: noop,
    unregisterStreamPacerListener: noop,
    ...overrides,
  };
}

function createSkillsMock(overrides = {}) {
  return {
    ensureAntigravityCommandCatalog: asyncNoop,
    loadPaneSkillChoices: asyncNoop,
    loadSkillChoices: asyncNoop,
    refreshCachedCatalogs: asyncNoop,
    refreshSkillCatalog: noop,
    scheduleCatalogRefresh: noop,
    subscribeSkillCatalog: () => noop,
    syncBackendSkills: noop,
    syncPaneSkills: noop,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. 消息渲染 / Claude & AGY 执行反馈 / 压缩与任务清单 Harness（真实 history-view.js）
// ---------------------------------------------------------------------------
async function createExecutionFeedbackHarness(turn) {
  const initialTurns = Array.isArray(turn) ? turn : [turn];
  const doc = createMockDocument();
  const root = new FakeNode("div", "messages", "", doc);
  const activities = [];
  const taskPlans = [];
  const state = {
    selectedId: "claude-fixture",
    thread: { id: "claude-fixture", status: { type: "idle" } },
    turns: new Map(initialTurns.map(value => [value.id, value])),
    renderedItems: new Map(),
    renderedTurns: new Map(),
    renderedActivities: new Map(),
    followMessages: true,
    sessionPlan: null,
    creating: false,
    historyError: "",
    historyCursor: null,
    historyInitialized: true,
    historyScrollTop: 0,
    backend: "codex",
  };
  let activityPresentationFn = null;
  const hooks = {
    renderItem: item => new FakeNode("div", "", item.text || item.type, doc),
    renderEditedFiles: () => null,
    renderTurnErrorNotice: (error, options = {}) => new FakeNode("div", "", options?.nativeTexts?.[0] || error?.message || "", doc),
    reasoningPreviewText: () => "",
    renderActivity: (value, work, running) => {
      const presentation = activityPresentationFn(value, running);
      activities.push({ ...presentation, running, work: Array.from(work, item => item.id) });
      const node = new FakeNode("div", "", presentation.text, doc);
      node.dataset.activityKey = `${value.id}:activity`;
      return node;
    },
    renderTurnPlan: (plan, turnId, expansionId) => {
      if (!Array.isArray(plan) || !plan.length) return null;
      const node = new FakeNode("details", "turn-plan-block", "", doc);
      node.dataset.planScope = "turn";
      node.dataset.turnId = turnId;
      node.plan = plan;
      taskPlans.push({ plan, turnId, expansionId, node });
      return node;
    },
  };

  const domMod = createDomModule(doc, sel => (sel === "#messages" ? root : undefined));
  const loader = createHarnessModuleLoader({
    globals: createWindowGlobals(doc),
    mocks: {
      "markdown.js": {
        clearScrollShrinkBuffer: noop,
        noteScrollShrinkBaseline: () => null,
        settleScrollAfterContentChange: noop,
        stripGoalSentinelForDisplay: text => text,
      },
      "message-actions.js": { renderMessageActions: noop },
      "ui/clipboard.js": { copyText: asyncNoop },
      "ui/dom.js": domMod,
      "ui/icons.js": { icon: () => new FakeNode("svg", "", "", doc) },
      "ui/notice.js": { notice: noop },
      "ui/scroll-follow.js": {
        attachDelegatedScrollFollow: noop,
        createAutoFollowScroller: () => ({ update: noop, dispose: noop }),
        getTrackedScrollState: () => null,
        initTrackedScroll: noop,
        isElementLayoutHidden: () => false,
        isElementLayoutVisible: () => true,
        isVerticalScrollbarPointerDown: () => false,
        markTrackedScrollHidden: noop,
        markTrackedScrollersHiddenIn: noop,
        nestedVerticalScrollCanConsume: () => false,
        restoreTrackedScrollPosition: noop,
        restoreTrackedScrollersIn: noop,
        setTrackedScrollFollow: noop,
        setTrackedScrollRestoring: noop,
        syncTrackedUserScroll: noop,
        withTrackedScrollUpdate: (_el, fn) => fn?.(),
      },
      "ui/state-block.js": { syncExclusiveEmptyStage: noop },
      "core/object-capabilities.js": { describeMessageObject: () => ({}) },
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        recoveryStore: { get: async () => null, put: asyncNoop, remove: asyncNoop, list: async () => [] },
        transcriptCache: { get: () => null, takeView: () => null, put: noop, remove: noop },
      },
      "features/approval-state.js": {
        blockingRequestState: () => null,
        replaceBlockingRequests: noop,
      },
      "features/composer/options-state.js": {
        setSelectedEffort: noop,
        setSelectedModel: noop,
      },
      "features/composer/prompt-editor.js": createPromptEditorMock(),
      "features/composer/skill-catalog.js": {
        skillRenderVersion: 0,
        readSkillsForScope: () => [],
        skillChoices: [],
        skillScope: "",
      },
      "features/composer/send-timing.js": { observeSendTimingMessages: noop },
      "features/conversation/fork.js": { forkAvailable: () => false, forkThread: asyncNoop },
      "features/conversation/history-state.js": {
        completedItem: item => item?.remoteItemCompleted === true || Number.isFinite(item?.completedAtMs)
          || (item?.type === "contextCompaction" && item.completed === true)
          || ["completed", "failed", "interrupted"].includes(item?.status),
        historyLoadButton: () => null,
        legacySentDisplayTurn: () => false,
        renderTurnPlan: (plan, turnId, expansionId) => hooks.renderTurnPlan(plan, turnId, expansionId),
        setRecentHistoryPage: noop,
        threadInlineError: () => null,
        visibleMessageAnchor: () => null,
        transcriptEventTypes: new Set(),
        storedTranscriptEventTypes: new Set(),
      },
      "features/conversation/live-store.js": {
        cloneTurnsMap: turns => new Map(turns || []),
        getLiveThreadStore: () => null,
        removeLiveThreadStore: noop,
        takeLiveThreadView: () => null,
      },
      "features/conversation/stream-pacer.js": {
        feedStreamText: noop,
        pruneStreamPacer: noop,
        seedStreamPacerFromTurns: noop,
        streamPacerRenderState: () => ({ displayedLength: -1, active: false }),
      },
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/selection-state.js": {
        relatedReturnTranscript: null,
        setRelatedReturnTranscript: noop,
        welcomeNode: null,
      },
      "features/conversation/turn-error.js": {
        computeRetryChainState,
        isRetryableTurnError,
        nativeTurnErrorTexts,
        renderTurnErrorNotice: (error, options) => hooks.renderTurnErrorNotice(error, options),
        turnErrorSignature: (error, nativeTexts) => JSON.stringify([error?.message || "", error?.nativeMessage || "", nativeTexts || []]),
      },
      "features/messages/activity.js": {
        renderActivity: (...args) => hooks.renderActivity(...args),
      },
      "features/messages/edited-files.js": {
        renderEditedFiles: (...args) => hooks.renderEditedFiles(...args),
      },
      "features/messages/item-presentation.js": {
        antigravityToolPresentation: () => ({ label: "工具", detail: "" }),
        claudeToolPresentation: () => ({ label: "工具", detail: "" }),
        genericToolPresentation: () => ({ label: "工具", detail: "" }),
        reasoningPreviewText: item => hooks.reasoningPreviewText(item),
        reconcileChildren: (node, children) => { node.children = children; node.childNodes = children; },
        renderTranscriptEvent: () => new FakeNode("div", "", "", doc),
        renderTranscriptEventLine: () => new FakeNode("div", "", "", doc),
        transcriptModelName: () => "",
      },
      "features/messages/media-state.js": createMediaStateMock(),
      "features/messages/media.js": { resolvePendingFileReferencesInRoot: noop },
      "features/messages/message-edit.js": createMessageEditMock(),
      "features/messages/question-reply.js": {
        claudeQuestionReplies: () => null,
        renderClaudeQuestionReply: () => new FakeNode("div", "", "", doc),
      },
      "features/messages/subagents.js": { isSubagentItem: () => false, subagentTool: () => null },
      "features/messages/user-content.js": {
        loadMessageSkillChoices: noop,
        messageCopyText: item => item.text || "",
        textContent: item => item.text || "",
        userMessageHasSkills: () => false,
      },
      "features/queue/state.js": { editingQueuedMessage: null },
      "features/session/action-capabilities.js": { threadSentMessageEditAllowed: () => false },
      "features/session/capabilities.js": createCapabilitiesMock({
        claudeThreadId: id => String(id || "").startsWith("claude-"),
        isActiveThread: () => state.thread?.status?.type === "active",
        normalizeRelatedView: () => null,
        privateInputScope: () => "scope",
        subagentsEnabled: () => false,
        threadForkAllowed: () => false,
        threadForkHistoryAllowed: () => false,
      }),
      "features/session/related-state.js": {
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        setRelatedSessionView: noop,
      },
      "features/session/related.js": { syncRelatedSessionLayout: noop },
      "features/session/thread-cache.js": createThreadCacheMock({ currentThreadDisplay: () => state.thread }),
      "features/conversation/compaction.js": createCompactionMock(),
      "features/conversation/history.js": { historyPlaceholder: () => new FakeNode("div", "", "", doc) },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsMod, paneRegMod, historyViewMod, historyStateMod, activityStateMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/conversation/history-view.js"),
    loader.importModule("features/conversation/history-state.js"),
    loader.importModule("features/messages/activity-state.js"),
  ]);

  activityPresentationFn = (value, running) => activityStateMod.activityPresentation(value, running, Date.now(), {
    nativeDialog: state.thread?.nativeDialog,
  });

  stateMod.setConnected(true);
  stateMod.setBusy(false);
  stateMod.setStopping(false);
  stateMod.setSession({ device: { id: "device" } });

  actionsMod.registerActions({
    renderItem: (...args) => hooks.renderItem(...args),
    selectThread: asyncNoop,
  });

  const pane = {
    id: "main-feedback",
    mode: "main",
    disposed: false,
    root,
    get threadId() { return state.selectedId; },
    get thread() { return state.thread; },
    get turns() { return state.turns; },
    get followMessages() { return state.followMessages; },
    get sessionPlan() { return state.sessionPlan; },
    get creating() { return state.creating === true; },
    get backend() { return state.thread?.backend || state.backend; },
    get renderedItems() { return state.renderedItems; },
    get renderedTurns() { return state.renderedTurns; },
    get renderedActivities() { return state.renderedActivities; },
    get historyCursor() { return state.historyCursor; },
    get historyError() { return state.historyError; },
    get historyInitialized() { return state.historyInitialized; },
    state: {
      get selectedId() { return state.selectedId; },
      get thread() { return state.thread; },
      get turns() { return state.turns; },
      get followMessages() { return state.followMessages; },
      get sessionPlan() { return state.sessionPlan; },
      get creating() { return state.creating; },
    },
    capabilities: { allowEdit: true, allowFork: true, allowCreating: true },
    reconcileSentDisplays: () => false,
    getSortedTurns: () => [...state.turns.values()],
    isActiveThread: () => state.thread?.status?.type === "active",
    compactionLocked: () => false,
    isReadOnly: () => false,
    renderPlaceholder: () => new FakeNode("div", "", "", doc),
    loadHistory: noop,
    syncHistoryButtons: noop,
    updateScrollControl: noop,
    scheduleHistoryLoad: noop,
    setHistoryScrollTop: top => { state.historyScrollTop = top; },
  };
  paneRegMod.registerMainConversationPane(pane);

  const context = {
    get selectedId() { return state.selectedId; },
    set selectedId(v) { state.selectedId = v; },
    get thread() { return state.thread; },
    set thread(v) { state.thread = v; },
    get turns() { return state.turns; },
    set turns(v) { state.turns = v; },
    get sessionPlan() { return state.sessionPlan; },
    set sessionPlan(v) { state.sessionPlan = v; },
    get followMessages() { return state.followMessages; },
    set followMessages(v) { state.followMessages = v; },
    get transcriptEventTypes() { return historyStateMod.transcriptEventTypes; },
    get renderItem() { return hooks.renderItem; },
    set renderItem(fn) { hooks.renderItem = fn; },
    get renderEditedFiles() { return hooks.renderEditedFiles; },
    set renderEditedFiles(fn) { hooks.renderEditedFiles = fn; },
    get renderTurnErrorNotice() { return hooks.renderTurnErrorNotice; },
    set renderTurnErrorNotice(fn) { hooks.renderTurnErrorNotice = fn; },
    get renderActivity() { return hooks.renderActivity; },
    set renderActivity(fn) { hooks.renderActivity = fn; },
    get reasoningPreviewText() { return hooks.reasoningPreviewText; },
    set reasoningPreviewText(fn) { hooks.reasoningPreviewText = fn; },
    claudeTurnAwaitingStart: value => activityStateMod.claudeTurnAwaitingStart(value),
  };

  return {
    context,
    activities,
    taskPlans,
    root,
    render() {
      activities.length = 0;
      taskPlans.length = 0;
      historyViewMod.renderMessages(true, pane);
      return activities;
    },
  };
}

// ---------------------------------------------------------------------------
// 2. 单源主面板（真实 events.js + history.js + history-state.js + live-store.js + session-reader.js + sent-display.js）
// ---------------------------------------------------------------------------
async function createSingleSourcePaneHarness({
  selectedId = "main",
  thread = null,
  turns = [],
  relatedSessionView = null,
  docHidden = false,
  sidePanelVisible = false,
  extraMocks = {},
} = {}) {
  const doc = createMockDocument();
  doc.hidden = docHidden;
  if (sidePanelVisible) doc.documentElement.dataset.workspaceSidePanelVisible = "true";

  const outcomes = [];
  const markReads = [];
  const sidebarRenders = [];
  const messageRenders = [];
  const cachedWrites = [];
  const sidebarRefreshes = [];
  let applySidebarReadStateOverride = null;

  let paneState = null;
  let curRelatedView = relatedSessionView;
  const domMod = createDomModule(doc);
  const loader = createHarnessModuleLoader({
    globals: createWindowGlobals(doc),
    mocks: {
      "channels.js": createChannelsMock(),
      "diagnostics.js": createDiagnosticsMock(),
      "local-inputs.js": {
        copyLocalInput: v => v,
        desktopImagePattern: /^$/,
        imageAttachmentPayload: () => null,
        isLocalInput: () => false,
        isVideoFileName: () => false,
        localInputBridge: () => null,
        stagedImagePattern: /^$/,
        stagedImageUrl: () => "",
        stagedVideoPattern: /^$/,
        stagedVideoPosterPattern: /^$/,
        stagedVideoPosterUrl: () => "",
        stagedVideoUrl: () => "",
        validStagedSingleSlot: () => false,
        validateLocalInputs: () => true,
      },
      "ui/dom.js": domMod,
      "ui/icons.js": createIconsMock(doc),
      "ui/notice.js": { notice: noop },
      "ui/scroll-follow.js": {
        attachDelegatedScrollFollow: noop,
        createAutoFollowScroller: () => ({ update: noop, dispose: noop }),
        getTrackedScrollState: () => null,
        initTrackedScroll: noop,
        isElementLayoutHidden: () => false,
        isElementLayoutVisible: () => true,
        isVerticalScrollbarPointerDown: () => false,
        markTrackedScrollHidden: noop,
        markTrackedScrollersHiddenIn: noop,
        nestedVerticalScrollCanConsume: () => false,
        restoreTrackedScrollPosition: noop,
        restoreTrackedScrollersIn: noop,
        setTrackedScrollFollow: noop,
        setTrackedScrollRestoring: noop,
        syncTrackedUserScroll: noop,
        withTrackedScrollUpdate: (_el, fn) => fn?.(),
      },
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        recoveryStore: { get: async () => null, put: asyncNoop, remove: asyncNoop, list: async () => [] },
        transcriptCache: { get: () => null, takeView: () => null, put: noop, remove: noop },
      },
      "features/approval-requests.js": createApprovalRequestsMock(),
      "features/approval-state.js": createApprovalStateMock(),
      "features/composer/metrics.js": createMetricsMock(),
      "features/composer/model-catalog.js": createModelCatalogMock(),
      "features/composer/send-state.js": createSendStateMock(),
      "features/composer/skills.js": createSkillsMock(),
      "features/composer/scheduled-message.js": createScheduledMessageMock(),
      "features/conversation/compaction.js": createCompactionMock(),
      "features/conversation/event-sync.js": {
        pendingOpenReadVersion: null,
        pendingPassiveReadThreadId: null,
        resetNotifiedPassiveState: noop,
        scheduleReload: noop,
        scheduleSidebarRefresh: () => { sidebarRefreshes.push(true); },
        setPendingOpenReadVersion: noop,
        setPendingPassiveReadThreadId: noop,
      },
      "features/conversation/stream-pacer.js": createStreamPacerMock(),
      "features/conversation/pending-state.js": {
        acceptedSendItem: () => null,
        confirmPendingSend: asyncNoop,
        pending: null,
        pendingSendRequest: null,
        reportMutationError: noop,
        sendNotDelivered: () => false,
        setPending: noop,
        setPendingSendRequest: noop,
        validQueuedImageSources: () => true,
        validSkillSelection: () => true,
      },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => noop,
        captureReceiptOwner: payload => ({ payload }),
        clearReceiptActivity: noop,
        clearStoredReceipts: noop,
        goalReceiptStorageKey: () => "",
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
        receiptBelongsHere: () => true,
        receiptInView: () => false,
        receiptNotice: noop,
        receiptOwnerKey: () => "",
        receiptStorageKey: () => "",
        receiptSurface: () => "main",
        receiptSurfaceForLocation: () => "main",
        syncReceiptActivity: noop,
        syncReceiptNotices: noop,
      },
      "features/conversation/receipt-registry.js": createReceiptRegistryMock(),
      "features/conversation/transcript.js": {
        cancelPendingTranscriptPersist: noop,
        flushPendingTranscriptPersists: noop,
        rememberTranscript: () => { cachedWrites.push(true); },
        resetMessages: noop,
      },
      "features/messages/message-edit.js": createMessageEditMock(),
      "features/messages/subagents.js": { isSubagentItem: () => false },
      "features/messages/user-content.js": {
        loadMessageSkillChoices: noop,
        markVisibleThreadRead: async (...args) => { markReads.push(args); },
        messageCopyText: item => item?.text || "",
        messageEditText: item => item?.text || "",
        readMarkRequests: new Map(),
        textContent: item => item?.text || "",
        userDisplayContent: item => item?.content || [],
        userMessageHasSkills: () => false,
        userMessageSkillOptions: () => [],
      },
      "features/queue/queue.js": {
        applyQueueRead: noop,
        applyQueueReorderResult: noop,
        applyQueueSnapshot: noop,
        applyQueuedSendResult: noop,
        confirmQueuedSteerDisplay: noop,
        finishQueueDrag: noop,
        isQueuedSendResult: () => false,
        queueDisplayMessages: list => list || [],
        reconcileQueuedEditRecovery: noop,
        reloadQueue: asyncNoop,
        renderQueueArea: noop,
      },
      "features/queue/state.js": createQueueStateMock(),
      "features/session/capabilities.js": createCapabilitiesMock({
        backendAvailable: () => true,
        claudeThreadId: id => String(id || "").startsWith("claude-"),
        isActiveThread: () => ["active", "inProgress", "running"].includes(paneState?.thread?.status?.type || paneState?.thread?.status),
        normalizeRelatedView: v => v || null,
        privateInputScope: () => "scope",
      }),
      "features/session/connection-state.js": createConnectionStateMock(),
      "features/session/connection.js": {
        CONNECTION_FLUCTUATION_GRACE_MS: 5000,
        CONNECTION_OFFLINE_GRACE_MS: 10000,
        beginConnectionGrace: noop,
        clearConnectionGrace: noop,
        installChannelConfigurationObserver: noop,
        readConnectionSession: asyncNoop,
        refreshConnectedSession: asyncNoop,
        setConnection: noop,
        syncConnectionForActiveBackend: noop,
        syncConnectionState: noop,
      },
      "features/session/instances.js": createInstancesMock(),
      "features/session/related-state.js": createRelatedStateMock({
        get relatedSessionView() { return curRelatedView; },
        setRelatedSessionView: v => { curRelatedView = v; },
      }),
      "features/session/related.js": createRelatedMock(),
      "features/session/thread-cache.js": createThreadCacheMock({
        currentThreadDisplay: () => paneState?.thread ?? null,
        readScope: "scope",
      }),
      "features/session/thread-display.js": {
        prefetchReadViews: asyncNoop,
        rememberBackgroundThreadDisplay: noop,
        rememberThreadDisplay: noop,
        restoreReadViews: asyncNoop,
        syncRelatedModelDisplay: noop,
      },
      "features/shell-state.js": createShellStateMock(),
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
      "features/sidebar/thread-deletion.js": {
        applyThreadDeletion: noop,
        checkThreadDeletion: asyncNoop,
        deleteSidebarThread: asyncNoop,
        threadDeletionConflict: () => false,
      },
      "features/sidebar/list-state.js": {
        applySidebarThreadBackgroundTasks: () => false,
        applySidebarThreadOutcome: (...args) => { outcomes.push(args); return false; },
        applySidebarThreadOwnership: () => false,
        applySidebarThreadQueue: () => false,
        applySidebarThreadReadState: (...args) => (applySidebarReadStateOverride ? applySidebarReadStateOverride(...args) : false),
        applySidebarThreadStarted: () => false,
        applySidebarThreadStatus: () => false,
        applySidebarThreadTitle: () => false,
        cancelSidebarClearableRetry: noop,
        markSidebarThreadReadLocally: noop,
        mergeIncompleteSidebar: (_p, c) => c,
        normalizeTurnOutcome: turn => ({
          turnId: turn?.id || null,
          status: turn?.status || "completed",
          kind: "completed",
          error: null,
        }),
        sidebarDeferredReadRefreshIds: new Set(),
        sidebarPriorityRefreshSuppressions: new Map(),
        sidebarReadRefreshSuppressions: new Set(),
      },
      ...extraMocks,
    },
  });
  registerCleanup(() => loader.dispose());

  const [
    coreStateMod,
    actionsMod,
    paneRegMod,
    sessionModelMod,
    eventsMod,
    historyMod,
    historyStateMod,
    sessionReaderMod,
    sentDisplayMod,
    liveStoreMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/conversation/session-model.js"),
    loader.importModule("features/conversation/events.js"),
    loader.importModule("features/conversation/history.js"),
    loader.importModule("features/conversation/history-state.js"),
    loader.importModule("features/conversation/session-reader.js"),
    loader.importModule("features/queue/sent-display.js"),
    loader.importModule("features/conversation/live-store.js"),
  ]);

  paneState = {
    threadId: selectedId,
    get selectedId() { return this.threadId; },
    set selectedId(v) { this.threadId = v; },
    bindingEpoch: 1,
    get selectionVersion() { return this.bindingEpoch; },
    set selectionVersion(v) { this.bindingEpoch = v; },
    bindingToken: "main-token",
    get selectionToken() { return this.bindingToken; },
    set selectionToken(v) { this.bindingToken = v; },
    creating: false,
    relatedView: curRelatedView,
    thread: thread || { id: selectedId, status: { type: "active" } },
    turns: new Map(turns.map(t => [t.id, t])),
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
    get claudeHistoryOrder() { return this.claudeOrder; },
    set claudeHistoryOrder(v) { this.claudeOrder = v; },
    claudeOrderVersion: 0,
    historyCursor: null,
    lifecycle: sessionModelMod.createSessionLifecycleState({ ephemeral: thread?.ephemeral ?? null }),
    get historyInitialized() { return this.lifecycle.historyFetch.initialized; },
    get historyError() { return this.lifecycle.historyFetch.error; },
    get transcriptChecking() { return this.lifecycle.freshness === "stale"; },
    get threadMissing() { return sessionModelMod.isSessionMissing(this.lifecycle); },
    get threadMissingChecking() { return sessionModelMod.isSessionMissingChecking(this.lifecycle); },
    get threadMissingReason() { return this.lifecycle.missingReason; },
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

  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "device" } });

  actionsMod.registerActions({
    renderApprovals: noop,
    renderMessages: noop,
    renderSidebar: () => { sidebarRenders.push(true); },
    resolvePending: noop,
    scheduleMessages: () => { messageRenders.push(true); },
    selectThread: asyncNoop,
    updateComposer: noop,
    reloadThread: asyncNoop,
    renderQueueArea: noop,
  });

  let dataController = null;
  const callbacks = historyMod.createMainSessionPanelCallbacks();
  const pane = {
    id: "main-single-source",
    mode: "main",
    disposed: false,
    streamKeyPrefix: "pane:main:",
    state: paneState,
    composer: { state: { selectedModel: "", selectedEffort: "" } },
    get threadId() { return paneState.threadId || ""; },
    get bindingEpoch() { return paneState.bindingEpoch; },
    get bindingToken() { return paneState.bindingToken; },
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
      const targetId = targetTid || paneState.threadId || "";
      if (!patch || typeof patch !== "object" || !paneState.thread || paneState.thread.id !== targetId) return false;
      paneState.thread = { ...paneState.thread, ...patch };
      if (syncLive) dataController?.mirrorThreadMetaToLiveStore?.({ broadcast });
      return true;
    },
    applyQueueSnapshot: (messages, edits, snapshot = null, opts = undefined) =>
      dataController.applyQueueSnapshot(messages, edits, snapshot, opts),
    reloadQueue: () => dataController.reloadQueue(),
    setHistoryState(patch = {}) {
      if (patch.cursor !== undefined) paneState.historyCursor = patch.cursor ?? null;
      if (typeof patch.loading === "boolean") paneState.historyLoading = patch.loading;
      if (typeof patch.loadingOlder === "boolean") paneState.historyLoadingOlder = patch.loadingOlder;
      if (patch.loadingTurnId !== undefined) paneState.historyLoadingTurnId = patch.loadingTurnId ?? null;
      if (Number.isFinite(patch.loadingVersion)) paneState.historyLoadingVersion = patch.loadingVersion;
    },
    abortReads: reason => dataController.abortReads(reason),
    hasInFlightRead: () => dataController.hasInFlightRead(),
    getInFlightReadState: () => dataController.getInFlightReadState(),
    reloadThread: opts => dataController.reloadThread(opts),
    loadHistory: (older = false, itemsTurnId = null, opts = undefined) => dataController.loadHistory(older, itemsTurnId, opts),
    scheduleReload: delay => dataController.scheduleReload(delay),
    syncLiveStore: opts => dataController.syncLiveStore(opts),
    renderMessages: noop,
    scheduleMessages: () => { messageRenders.push(true); },
    updateComposer: noop,
    handleBusEvent(packet) {
      if (!packet || typeof packet !== "object") return;
      if (packet.kind === "event") {
        dataController.handleEvent(packet.event, packet.params, {
          nativeError: packet.nativeError ?? null,
          ingestResult: packet.ingestResult ?? null,
          editHandoff: packet.editHandoff ?? null,
        });
      }
    },
    dispose() { dataController?.dispose?.(); },
  };

  dataController = sessionReaderMod.createSessionDataController({
    paneId: pane.id,
    paneMode: "main",
    fixedThreadId: null,
    getThreadId: () => paneState.threadId || "",
    getBindingEpoch: () => paneState.bindingEpoch,
    ownerScope: "scope",
    getOwnerScope: () => "scope",
    allowPoll: false,
    recordDiagnostics: false,
    streamKeyPrefix: pane.streamKeyPrefix,
    state: paneState,
    getMessagesEl: () => null,
    isDisposed: () => pane.disposed,
    isVisible: () => true,
    isScopeValid: () => true,
    isActiveThread: () => ["active", "inProgress", "running"].includes(paneState.thread?.status?.type || paneState.thread?.status),
    onRenderMessages: noop,
    onScheduleMessages: () => { messageRenders.push(true); },
    onStreamItemUpdate: () => { messageRenders.push(true); },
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
    onMarkVisibleRead: explicitOpen => {
      const id = paneState.threadId;
      if (!id) return;
      markReads.push([id, { opened: explicitOpen }]);
    },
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
    onEventApplied: callbacks.onEventApplied ? (ev, params, detail) => callbacks.onEventApplied(ev, params, detail, pane) : null,
  });

  paneRegMod.registerMainConversationPane(pane);
  registerCleanup(() => {
    pane.dispose();
    paneRegMod.unregisterMainConversationPane(pane);
  });

  return {
    pane,
    state: paneState,
    outcomes,
    markReads,
    sidebarRenders,
    messageRenders,
    cachedWrites,
    sidebarRefreshes,
    setApplySidebarReadState: fn => { applySidebarReadStateOverride = fn; },
    receive: event => eventsMod.receive(event),
    receiveClaudeHistory: params => eventsMod.receive({ method: "claude/history/updated", params }),
    mergeHistoryTurn: (snapshot, readVersion, opts) => historyMod.mergeHistoryTurn(snapshot, readVersion, opts),
    orderClaudeHistoryTurns: (ids, readVersion, opts) => historyStateMod.orderClaudeHistoryTurns(ids, readVersion, opts),
    claudeHistoryCursor: ids => historyStateMod.claudeHistoryCursor(ids),
    confirmSendDisplay: (...args) => sentDisplayMod.confirmSendDisplay(...args),
    reconcileConfirmedInputOrder: (...args) => sentDisplayMod.reconcileConfirmedInputOrder(...args),
    withSentMessageDisplays: (...args) => sentDisplayMod.withSentMessageDisplays(...args),
    sentMessageDisplays: sentDisplayMod.sentMessageDisplays,
    liveStoreMod,
  };
}

// ---------------------------------------------------------------------------
// 3. 审批与问答卡片 Harness（真实 approvals.js + elicitation-form.js + approval-state.js）
// ---------------------------------------------------------------------------
async function createQuestionApprovalHarness({ threadId, isClaude = true, questions, requestOverrides = {} } = {}) {
  const doc = createMockDocument();
  const root = new FakeNode("div", "approval-area", "", doc);
  const answers = [];
  const notices = [];
  const draft = new Map();
  let currentRequest = {
    id: requestOverrides.id || "req-question-1",
    method: "item/tool/requestUserInput",
    params: { questions, ...(requestOverrides.params || {}) },
    ...requestOverrides,
  };
  const thread = {
    id: threadId || "question-thread",
    backend: isClaude ? "claude" : "antigravity",
    requests: [currentRequest],
  };

  const domMod = createDomModule(doc);
  const loader = createHarnessModuleLoader({
    globals: createWindowGlobals(doc),
    mocks: {
      "display-labels.js": { formatReasoningEffortLabel: v => String(v || "") },
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/dom.js": domMod,
      "ui/icons.js": { icon: name => new FakeNode("svg", name || "", "", doc) },
      "ui/notice.js": { notice: text => notices.push(text) },
      "core/pane-registry.js": {
        getMainPaneRef: key => (key === "approvalArea" ? root : null),
        notifySidePanesApprovalChanged: noop,
        readMainSessionState: () => ({ selectedId: thread.id, thread }),
      },
      "features/approval-requests.js": {
        recoverQuestionReceipts: asyncNoop,
        submitAsyncQuestion: asyncNoop,
        submitBlockingRequest: (_tid, _req, action, value) => { answers.push({ action, value }); },
      },
      "features/approval-deck.js": {
        applyCompactApprovalDeck: (r, cards) => r.replaceChildren(...cards),
        collectExistingApprovalCards: () => new Map(),
      },
      "features/claude-notices.js": {
        claudePlanOptionLabel: v => v,
        claudeRewindDialogText: () => "",
      },
      "features/composer/composer-menus.js": { fitApprovalArea: noop },
      "features/composer/composer.js": { syncPendingFeedbackTimer: noop },
      "features/composer/send-state.js": { pendingFeedbackReady: () => false },
      "features/messages/media.js": { resolvePendingFileReferencesInRoot: noop, setMarkdown: noop },
      "features/session/capabilities.js": {
        approvalsAllowed: () => true,
        backendConnected: () => true,
        isAntigravity: () => !isClaude,
        isClaude: () => isClaude,
        threadReadOnly: () => false,
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const [coreStateMod, actionsMod, approvalStateMod, approvalsMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/approval-state.js"),
    loader.importModule("features/approvals.js"),
  ]);

  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "device-q" } });
  actionsMod.registerActions({
    reloadThread: asyncNoop,
    renderQueueArea: noop,
    renderSidebar: noop,
    updateComposer: noop,
  });

  function render() {
    approvalStateMod.setApprovalSignature("", root);
    approvalsMod.renderApprovals({ root, thread });
    const card = root.querySelector(".approval-card") || root.children[0];
    const actions = card?.querySelector(".approval-actions") || card?.children.at(-1);
    const fields = card ? card.children.filter(child => String(child.className || "").includes("question-field")) : [];
    return { root, card, actions, fields };
  }

  return {
    render,
    answers,
    notices,
    get draft() { return approvalStateMod.blockingApprovalDraft(thread.id, currentRequest); },
    root,
    thread,
  };
}

async function createElicitationFormHarness(questions) {
  const doc = createMockDocument();
  const answers = [];
  const notices = [];
  const draft = new Map();
  const domMod = createDomModule(doc);
  const loader = createHarnessModuleLoader({
    globals: createWindowGlobals(doc),
    mocks: {
      "ui/dom.js": domMod,
      "ui/icons.js": { icon: name => new FakeNode("svg", name || "", "", doc) },
      "ui/notice.js": { notice: text => notices.push(text) },
    },
  });
  registerCleanup(() => loader.dispose());

  const formMod = await loader.importModule("features/elicitation-form.js");
  const request = { method: "item/tool/requestUserInput", params: { nativeForm: true, questions } };
  const reply = (action, value) => answers.push({ action, value });

  const render = () => {
    const card = new FakeNode("section", "", "", doc);
    const actions = new FakeNode("div", "", "", doc);
    formMod.renderElicitationForm(card, actions, request, draft, reply);
    const submit = actions.children.find(node => node.textContent === "提交回答");
    const decline = actions.children.find(node => node.textContent === "拒绝回答");
    const cancel = actions.children.find(node => node.textContent === "取消问答");
    return { card, actions, submit, decline, cancel };
  };

  return { answers, notices, draft, render };
}

// ---------------------------------------------------------------------------
// 4. 队列与发送按钮反馈 Harness（真实 queue/queue.js 与 composer/session-composer.js）
// ---------------------------------------------------------------------------
async function createQueueDeliveryHarness(messages) {
  const doc = createMockDocument();
  const root = new FakeNode("div", "queued-area", "", doc);
  const notices = [];
  const mutations = [];
  const mainState = {
    selectedId: "main",
    thread: {
      id: "main",
      backend: "antigravity",
      status: { type: "active" },
      capabilities: { queue: true, remoteQueue: true },
      queuedMessages: messages,
      requests: [],
    },
    turns: new Map(),
    creating: false,
  };
  const domMod = createDomModule(doc, sel => (sel === "#queued-area" ? root : undefined));
  const loader = createHarnessModuleLoader({
    globals: createWindowGlobals(doc),
    mocks: {
      "attachments.js": { renderQueuedMessageAttachments: () => null },
      "diagnostics.js": createDiagnosticsMock(),
      "platform.js": createPlatformMock(),
      "ui/dom.js": domMod,
      "ui/icons.js": createIconsMock(doc),
      "ui/notice.js": { notice: text => notices.push(text) },
      "ui/popup.js": createPopupMock(),
      "core/pane-registry.js": createPaneRegistryMock({
        getMainPaneRef: key => (key === "queuedArea" ? root : null),
        readMainSessionState: () => mainState,
      }),
      "features/session/connection-state.js": createConnectionStateMock(),
      "features/conversation/live-store.js": { getLiveThreadStore: () => null },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => noop,
        captureReceiptOwner: payload => ({ payload }),
        receiptActivityForThread: () => null,
        receiptNotice: noop,
      },
      "features/conversation/receipt-registry.js": createReceiptRegistryMock(),
      "features/composer/drafts.js": { recoveryGeneration: 1 },
      "features/composer/send-timing.js": { beginSendTiming: noop, observeSendTimingQueue: noop },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/event-sync.js": { scheduleReload: noop },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: noop, validQueuedImageSources: () => true, validSkillSelection: () => true },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/queued-edit.js": {
        beginQueuedMessageEdit: noop,
        finishQueuedMessageEdit: noop,
      },
      "features/queue/sent-display.js": {
        confirmSendDisplay: noop,
        confirmedSendDisplayFor: () => null,
        finishSendDisplay: noop,
        reconcileSentMessageDisplays: noop,
        rememberSendDisplay: noop,
        sentMessageDisplayFor: () => null,
      },
      "features/session/capabilities.js": createCapabilitiesMock({
        backendConnected: () => true,
        isActiveThread: () => mainState.thread.status?.type === "active",
        privateInputScope: () => "scope",
        threadReadOnly: () => false,
      }),
      "features/session/thread-cache.js": createThreadCacheMock({ currentThreadDisplay: () => mainState.thread }),
      "features/session/instances.js": { conversationInstanceId: () => "antigravity:local" },
      "features/sidebar/list-state.js": { applySidebarThreadQueue: noop },
    },
  });
  registerCleanup(() => loader.dispose());

  const [coreStateMod, actionsMod, queueMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/queue/queue.js"),
  ]);

  coreStateMod.setConnected(true);
  coreStateMod.setBusy(false);
  coreStateMod.setStopping(false);
  coreStateMod.setSession({ device: { id: "device" }, capabilities: {} });

  actionsMod.registerActions({
    closeComposerMenus: noop,
    mutate: async (action, payload) => { mutations.push({ action, payload }); return { ok: true }; },
    reloadThread: asyncNoop,
    renderMessages: noop,
    renderSidebar: noop,
    updateComposer: noop,
  });

  return {
    root,
    thread: mainState.thread,
    notices,
    mutations,
    render: () => {
      queueMod.renderQueueArea(root, null);
      return root.querySelector(".queued-messages") || root.children[0];
    },
  };
}

async function createSessionComposerSendHarness({
  threadId = "claude-01234567-89ab-4cde-8fab-0123456789ab",
  backend = "claude",
  active = true,
  promptText = "下一条消息",
  capabilities = { queue: true },
} = {}) {
  const doc = createMockDocument();
  const domMod = createDomModule(doc);
  const thread = {
    id: threadId,
    backend,
    instanceId: `${backend}:local`,
    status: { type: active ? "active" : "idle" },
    capabilities,
  };
  let busyFlag = false;
  let promptValue = promptText;
  const loader = createHarnessModuleLoader({
    globals: createWindowGlobals(doc),
    mocks: {
      "attachments.js": {
        LONG_PASTE_TEXT_THRESHOLD: 16 * 1024,
        attachmentsFromQueuedMessage: async () => [],
        attachmentsFromRemoteImages: () => [],
        bindMediaPreviewDismiss: noop,
        bindMessageVideos: noop,
        closeActiveMediaPreviews: noop,
        composerLocalInputsSupported: () => false,
        createComposerAttachmentsController: () => ({
          hasAttachments: () => false,
          isLoading: () => false,
          hasStagedUnsupportedImages: () => false,
          hasConvertingStagedImages: () => false,
          isConvertingStagedImages: () => false,
          canInlineStagedImages: () => false,
          inlineStagedImages: asyncNoop,
          stagedConversionNote: () => "",
          stagedImageConversionNote: () => "",
          hasUnsupportedImages: () => false,
          hasUnsupportedFiles: () => false,
          localInputsPayload: () => [],
          imagesPayload: () => [],
          setDisabled: noop,
          snapshot: () => [],
          render: noop,
          clear: noop,
          restore: noop,
          dispose: noop,
        }),
        fitMediaPreview: noop,
        loadAttachmentThumbnail: noop,
        mediaPreviewContainsPoint: () => false,
        openVideoPreview: noop,
        renderMessageFileAttachment: () => new FakeNode("div", "", "", doc),
        renderQueuedMessageAttachments: () => new FakeNode("div", "", "", doc),
        retryOriginalImage: noop,
        safeInlineImageSource: v => v || "",
        setVideoPreviewObserver: noop,
        videoPreviewMarkup: () => "",
      },
      "channels.js": createChannelsMock(),
      "platform.js": createPlatformMock(),
      "session-files.js": {
        compactSpreadsheetWidths: () => [],
        createWorkspaceBranch: () => new FakeNode("span", "workspace-branch", "", doc),
        createWorkspaceLocation: () => new FakeNode("span", "workspace-location", "", doc),
        createWorkspaceRepository: () => new FakeNode("span", "workspace-repo", "", doc),
        displayWorkspaceName: v => v || "",
        displayWorkspacePath: v => v || "",
        mountPreviewControlsScroll: () => ({ update: noop, dispose: noop }),
        mountSessionFiles: () => ({ update: noop, dispose: noop }),
        renderRichFilePreview: () => new FakeNode("div", "", "", doc),
        setWorkspaceBranch: noop,
        validRichFilePreview: () => false,
        workspaceBranchLabel: () => "",
      },
      "core/overlay-coordinator.js": {
        WORKSPACE_READER_SELECTOR: ".workspace-reader",
        closeOverlaysForOwner: noop,
        dismissOverlaysOutside: noop,
        dismissUnfocusedOverlays: noop,
        eventPathNodes: () => [],
        getOpenOverlaySnapshot: () => [],
        handleOverlayEscape: () => false,
        pathContainsNode: () => false,
        pathMatchesSelector: () => false,
        registerOverlay: () => noop,
        resolveOverlayOwnerPaneId: () => "",
        resolvePaneFromEvent: () => null,
        unregisterOverlay: noop,
      },
      "core/pane-registry.js": createPaneRegistryMock({
        readMainSessionState: () => ({ selectedId: thread.id, thread, creating: false }),
      }),
      "ui/clipboard.js": {
        copyImage: asyncNoop,
        copyRichContent: asyncNoop,
        copyText: asyncNoop,
        readClipboardContent: async () => null,
        readClipboardText: async () => "",
        serializeRichSkillSelection: () => null,
      },
      "ui/dom.js": domMod,
      "ui/icons.js": createIconsMock(doc),
      "ui/notice.js": { notice: noop },
      "ui/popup.js": createPopupMock(),
      "ui/select.js": {
        commitSelectValue: noop,
        createSelectComponent: () => ({
          selectControl: () => new FakeNode("button", "select-trigger", "", doc),
          setSelectValue: noop,
          setSelectOptions: noop,
          commitSelectValue: noop,
        }),
        selectControl: () => new FakeNode("button", "select-trigger", "", doc),
        setSelectOptions: noop,
        setSelectValue: noop,
      },
      "ui/tooltip.js": {
        HOVER_POPUP_DELAY_MS: 300,
        composerTooltips: { update: noop },
        dismissPinnedRichTooltip: noop,
        installComposerTooltips: () => ({ update: noop, dispose: noop }),
        installRichHoverTooltip: () => ({ dispose: noop }),
        setComposerTooltips: noop,
        sideTooltipPoint: () => ({ x: 0, y: 0 }),
      },
      "features/approval-deck.js": {
        applyCompactApprovalDeck: noop,
        approvalAreaHasDeck: () => false,
        approvalDeckIsExpanded: () => false,
        cancelAllQuestionAutoAdvance: noop,
        cancelQuestionAutoAdvance: noop,
        closeAllApprovalDeckOverlays: noop,
        closeApprovalDeckOverlays: noop,
        collapseApprovalDeck: noop,
        collectExistingApprovalCards: () => [],
        expandComposerForApprovalEditing: noop,
        getApprovalPanelMode: () => "hidden",
        hasActiveApprovalRequests: () => false,
        resetApprovalPanelState: noop,
        restoreAllComposerFocusApprovalDecks: noop,
        setApprovalPanelMode: noop,
        syncApprovalDeckLayout: noop,
      },
      "features/conversation/compaction.js": createCompactionMock(),
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => noop,
        captureReceiptOwner: payload => ({ payload }),
        clearReceiptActivity: noop,
        clearStoredReceipts: noop,
        goalReceiptStorageKey: () => "",
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
        receiptBelongsHere: () => true,
        receiptInView: () => false,
        receiptNotice: noop,
        receiptOwnerKey: () => "",
        receiptStorageKey: () => "",
        receiptSurface: () => "main",
        receiptSurfaceForLocation: () => "main",
        syncReceiptActivity: noop,
        syncReceiptNotices: noop,
      },
      "features/goal/state.js": createGoalStateMock(),
      "features/main-navigation.js": { isElvesClient: () => false },
      "features/messages/media-state.js": createMediaStateMock(),
      "features/messages/message-edit.js": createMessageEditMock(),
      "features/queue/queued-edit.js": {
        applyWithdrawnQueuedMessageDraft: noop,
        beginQueuedMessageEdit: noop,
        buildDraftFromQueuedPayload: () => null,
        clearQueuedMessageEditState: noop,
        completeQueuedEditAction: noop,
        finishQueuedMessageEdit: noop,
        maybeEditLastQueuedMessageFromKeydown: () => false,
        mergeOrdinaryDrafts: (a) => a,
        restoreUnfinishedQueuedMessageEdit: noop,
        submitQueuedMessageEdit: asyncNoop,
        undoQueuedMessageEdit: noop,
      },
      "features/queue/state.js": createQueueStateMock(),
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => false,
        claudeCommandSupported: () => true,
        claudeCompactMenuVisible: () => false,
        threadSentMessageEditAllowed: () => false,
      },
      "features/session/capabilities.js": createCapabilitiesMock({
        activeBackend: () => backend,
        backendCapability: () => true,
        backendConnected: () => true,
        claudeNativeQueue: () => backend === "claude" && thread.capabilities?.queue === true,
        conversationBackend: () => backend,
        isActiveThread: () => thread.status?.type === "active",
        isClaude: () => backend === "claude",
        isAntigravity: () => backend === "antigravity",
        privateInputScope: () => "device-a",
        queueCapability: () => thread.capabilities?.queue === true,
        threadReadOnly: () => false,
        threadReadOnlyMessage: () => "",
      }),
      "features/session/connection-state.js": createConnectionStateMock(),
      "features/api.js": { api: async () => ({ ok: true }), operationErrorState: () => null, promoteReadPriority: noop, receiptResultState: () => null },
      "features/session/instances.js": createInstancesMock({
        activeInstanceId: () => thread.instanceId,
        conversationInstanceId: () => thread.instanceId,
        enabledInstanceIds: () => [thread.instanceId],
        sessionInstanceEnabled: () => true,
        threadInstanceConfirmed: () => true,
      }),
      "features/session/related-state.js": createRelatedStateMock(),
      "features/session/related.js": createRelatedMock(),
      "features/session/thread-cache.js": createThreadCacheMock({ currentThreadDisplay: () => thread }),
      "features/shell-state.js": createShellStateMock(),
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
      "features/composer/claude-usage.js": {
        claudeUsageState: null,
        closeClaudeUsageTip: noop,
        fitClaudeUsageTip: noop,
        mountClaudeUsage: () => ({ update: noop, dispose: noop }),
        resetClaudeUsage: noop,
        syncClaudeUsage: noop,
      },
      "features/composer/composer.js": {
        buildMainComposerGuardSnapshot: () => ({}),
        canScheduleMainComposerMessage: () => false,
        canSendMainComposerMessage: () => true,
        canStartMainComposerGoal: () => false,
        evaluateMainComposerGuards: () => ({}),
        mountComposerScroll: () => ({ update: noop, dispose: noop }),
        syncComposerMetrics: noop,
        syncPendingFeedbackTimer: noop,
        updateComposer: noop,
      },
      "features/composer/drafts.js": {
        NEW_DRAFT_KEY: "$new:",
        attachmentDrafts: new Map(),
        deleteDraft: noop,
        draftKey: () => thread.id,
        draftKeyBackend: () => backend,
        draftWrites: new Map(),
        drafts: new Map(),
        failedInputRecoveries: new Map(),
        fileMentionDrafts: new Map(),
        goalDrafts: new Map(),
        inlineQuoteDrafts: new Map(),
        inputDraftEmpty: () => true,
        isNewDraftKey: () => false,
        matchingDraft: () => false,
        newDraftKey: () => "$new:",
        normalizeQueueInsertBeforeIds: v => v || null,
        ordinaryInputRecord: () => null,
        persistInputDraft: noop,
        persistQueuedEditDraft: noop,
        persistQueuedEdits: noop,
        persistSmallInputRecoveries: noop,
        queueAnchorDrafts: new Map(),
        quoteDrafts: new Map(),
        recoveryGeneration: 1,
        recoveryScope: "device-a",
        rememberDraft: noop,
        rememberQueuedMessageEdit: noop,
        restoreSmallInputRecoveries: noop,
        sameQueueInsertBeforeIds: () => true,
        scheduledAtDrafts: new Map(),
        scheduledMessageDrafts: new Map(),
        setRecoveryGeneration: noop,
        setRecoveryScope: noop,
        skillDrafts: new Map(),
        smallInputStorageRecord: () => null,
        snapshotDraft: () => ({ text: promptValue, skills: [], attachments: [], quotes: [] }),
        storeDraft: noop,
        storedDraft: () => ({ text: "", skills: [], attachments: [], quotes: [] }),
        submittedDrafts: new WeakMap(),
        threadHasUnsentDraft: () => false,
        validFileMentionSelection: () => [],
        validInlineQuoteSelection: () => [],
      },
      "features/composer/file-mentions.js": {
        MAX_FILE_MENTIONS: 20,
        computeFileMentionDisplayMap: () => new Map(),
        extractInlineFileMentionPaths: () => [],
        fileMentionDisplayKey: v => v || "",
        formatFileMentionToken: v => v || "",
        isMentionOwnedByInlineFileMentions: () => false,
        normalizeAbsoluteFileMentionPath: v => v || "",
        normalizeFileMentionEntry: v => v,
        normalizeFileMentionPath: v => v || "",
        parseFileMentionPath: v => v,
        renderFileMentionChips: noop,
        sameFileMentionsList: () => true,
        serializeFileMentionDraftEntry: v => v,
        syncFileMentionState: noop,
      },
      "features/composer/metrics.js": createMetricsMock(),
      "features/composer/model-catalog.js": createModelCatalogMock(),
      "features/composer/model-choice.js": {
        currentEffort: () => "",
        currentModel: () => null,
        currentModelId: () => "",
        remoteFastKey: () => "",
      },
      "features/composer/permissions.js": {
        changeComposerPermissions: asyncNoop,
        loadInstancePermissionCatalog: asyncNoop,
        updateComposerPermissions: noop,
      },
      "features/composer/prompt-editor.js": createPromptEditorMock({
        clearPromptEditor: noop,
        insertPromptFileMention: noop,
        insertPromptGoal: noop,
        insertPromptInlineQuote: noop,
        insertPromptSkill: noop,
        mountProseMirrorPrompt: () => ({ view: { state: { doc: { textContent: promptValue } } }, destroy: noop }),
        pastePromptCodexSkills: noop,
        pastePromptInlineMentions: noop,
        promptPlainText: () => promptValue,
        registerPromptEditorHandlers: noop,
        sameSkills: () => true,
        serializeComposerPromptParts: text => ({ prompt: text, skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
        syncPromptContent: (_el, val) => { promptValue = String(val ?? ""); },
      }),
      "features/composer/prompt-optimization-state.js": createPromptOptimizationStateMock(),
      "features/composer/scheduled-message.js": createScheduledMessageMock(),
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "", setSelectedScheduledAt: noop },
      "features/composer/selected-skills.js": { removeAdjacentPromptToken: noop, renderSelectedSkills: noop },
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
          closeMenus: noop,
          closeOwnedOverlays: noop,
          closeModelMenu: noop,
          closeSkillMenu: noop,
          closeFileMentionMenu: noop,
          refitMenus: noop,
          syncAddMenuOptions: noop,
          syncPaneSkillCatalog: noop,
          syncSkillMentionsFromCatalog: noop,
          renderModelMenu: noop,
          renderSkillMenu: noop,
          updateSkillMenu: noop,
          updateFileMentionMenu: noop,
          onModelsUpdated: noop,
          onSkillsUpdated: noop,
          dispose: noop,
        }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/composer/session-send-controller.js": {
        createSessionSendController: () => new Proxy({
          draftSnapshot: () => ({ text: promptValue, skills: [], attachments: [], quotes: [] }),
          rememberDraft: noop,
          restoreDraft: noop,
          clearSubmittedInput: noop,
          currentPendingReceipt: () => null,
          hasPendingReceipt: () => false,
          isReceiptSending: () => false,
          goalComposerReason: () => "",
          evaluateActionGuards: () => ({}),
          updateOptimizationButton: noop,
          updateFastButton: noop,
          isFastWriting: () => false,
          syncOwnershipButtons: noop,
          canRetryFailedTurn: () => false,
          isRetryingTurn: () => false,
          onRebind: noop,
          dispose: noop,
        }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/quotes/render.js": {
        closeQuotePreviewPopover: noop,
        locateQuoteTarget: noop,
        openQuotePreviewPopover: noop,
        renderComposerQuotes: noop,
        renderComposerQuotesBar: noop,
        renderMessageQuotesBar: noop,
      },
      "features/settings/shared-state.js": {
        defaultSharedSettings: defaultSharedSettingsData,
        notifySharedSettings: noop,
        sharedSettingsState: {
          ready: true,
          scope: "device-a",
          settings: defaultSharedSettingsData(),
        },
        sharedSettingsWritable: () => true,
        subscribeSharedSettings: () => noop,
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const [coreStateMod, actionsMod, creationStateMod, optionsStateMod, composerMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/session-composer.js"),
  ]);

  creationStateMod.assignCreationBackend(backend);
  creationStateMod.setCreationInstanceId(thread.instanceId);
  optionsStateMod.setModelsLoadedAt(1);

  coreStateMod.setConnected(true);
  coreStateMod.setBusy(false);
  coreStateMod.setStopping(false);
  coreStateMod.setSession({ device: { id: "device-a" }, capabilities: {} });
  actionsMod.registerActions({ loadModels: asyncNoop });

  const pane = {
    id: "main-composer-send",
    mode: "main",
    primaryMain: true,
    disposed: false,
    visible: true,
    root: new FakeNode("div", "conversation-pane", "", doc),
    get threadId() { return thread.id; },
    state: {
      selectedId: thread.id,
      thread,
      turns: new Map(),
      creating: false,
      selectionVersion: 1,
    },
    isDisposed: () => pane.disposed,
    isActiveThread: () => thread.status?.type === "active",
    isReadOnly: () => false,
    activeBackend: () => backend,
    activeInstanceId: () => thread.instanceId,
    stopGeneration: asyncNoop,
    syncTabState: noop,
    updateScrollControl: noop,
    get busy() { return busyFlag; },
  };
  const composer = composerMod.createSessionComposer(
    pane,
    { allowCreating: false, writable: true, queuedEdit: true, recordDiagnostics: false },
    { deferInitialUpdate: true }
  );
  registerCleanup(() => { composer.dispose?.(); });

  return {
    send: composer.refs.sendBtn,
    update: () => {
      coreStateMod.setBusy(busyFlag);
      composer.state.sending = busyFlag;
      composer.updateComposer();
    },
    setBusy: v => { busyFlag = Boolean(v); coreStateMod.setBusy(busyFlag); composer.state.sending = busyFlag; },
    setPrompt: v => { promptValue = String(v ?? ""); },
  };
}

// ---------------------------------------------------------------------------
// 5. 模型菜单 / 新建偏好 / 权限按钮 / 历史模型目录 Harness（真实 session-menu-controller + model-choice + model-catalog + new-chat-settings + permissions + models）
// ---------------------------------------------------------------------------
async function createUnifiedModelMenuHarness({
  disk = storage(),
  creating = false,
  selectedId = "claude-00000000-0000-4000-8000-000000000001",
  thread = { backend: "claude", model: "claude-opus-5-5", reasoningEffort: "max" },
  creationBackend = "claude",
  creationInstanceId = "claude:wsl:fixture",
  creationProject = "",
  models = [
    {
      model: "opus",
      resolvedModel: "claude-opus-5-5",
      displayName: "Opus 5.5",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"].map(reasoningEffort => ({ reasoningEffort })),
    },
    {
      model: "sonnet",
      resolvedModel: "claude-sonnet-5-5",
      displayName: "Sonnet 5.5",
      supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
    },
    {
      model: "legacy-haiku",
      resolvedModel: "claude-haiku-4-5",
      displayName: "Haiku 4.5",
      supportedReasoningEfforts: [],
    },
  ],
  modelDefaults = { model: "opus", reasoningEffort: "high" },
  session = { device: { id: "model-device", createdAtMs: 1 }, capabilities: {} },
  privateInputScopeFn = value => value?.device?.id || "",
  activeBackendOverride = null,
  activeInstanceIdOverride = null,
  apiImpl = null,
  withPermissions = false,
} = {}) {
  const doc = createMockDocument();
  const menu = new FakeNode("div", "model-menu", "", doc);
  const prompt = new FakeNode("input", "", "", doc);
  const trigger = new FakeNode("button", "", "", doc);
  const permissionsBtn = new FakeNode("button", "select-trigger", "", doc);
  permissionsBtn.setAttribute("aria-label", "权限");
  doc.activeElement = prompt;

  const state = {
    creating,
    selectedId,
    thread,
    selectionVersion: 1,
    selectionToken: 1,
    creationBackend,
    creationInstanceId,
    creationProject,
    selectedModel: "",
    selectedEffort: "",
    modelChoiceVersion: 0,
    editingQueuedMessage: null,
  };

  const notices = [];
  const apiRequests = [];
  let customApi = apiImpl;
  const domMod = createDomModule(doc, sel => (
    sel === "#model-settings" ? menu
      : sel === "#prompt" ? prompt
        : sel === "#model-button" ? trigger
          : menu.querySelector(sel)
  ));

  const getBackend = () => {
    if (activeBackendOverride) return activeBackendOverride(state);
    if (state.creating) return state.creationBackend || "codex";
    if (state.thread?.backend) return state.thread.backend;
    if (String(state.selectedId || "").startsWith("claude-")) return "claude";
    if (String(state.selectedId || "").startsWith("antigravity-")) return "antigravity";
    return "codex";
  };

  const getInstanceId = () => {
    if (activeInstanceIdOverride) return activeInstanceIdOverride(state);
    if (state.creating) return state.creationInstanceId || (getBackend() === "claude" ? "claude:wsl:fixture" : "codex:local");
    if (state.thread?.instanceId) return state.thread.instanceId;
    if (state.creationInstanceId && getBackend() === state.creationBackend) return state.creationInstanceId;
    return getBackend() === "claude" ? "claude:wsl:fixture" : "codex:local";
  };

  let coreStateRef = null;
  const getScope = () => privateInputScopeFn(coreStateRef?.session || session);

  const sharedSettingsStateMock = {
    ready: true,
    saving: false,
    get scope() { return getScope(); },
    get settings() { return readSharedSettingsForDisk(disk, getScope()); },
  };

  let optionsStateRef = null;
  let creationStateRef = null;
  let draftPermissionChoicesRef = null;

  const loader = createHarnessModuleLoader({
    globals: {
      ...createWindowGlobals(doc),
      localStorage: disk,
    },
    mocks: {
      "attachments.js": { composerLocalInputsSupported: () => false },
      "session-files.js": { setWorkspaceBranch: noop },
      "ui/datetime.js": { activeDateTimePicker: () => null, closeDateTimePicker: noop },
      "ui/dom.js": domMod,
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/icons.js": createIconsMock(doc),
      "ui/notice.js": { notice: text => notices.push(text) },
      "ui/popup.js": createPopupMock(),
      "core/overlay-coordinator.js": {
        closeOverlaysForOwner: noop,
        pathContainsNode: () => false,
        registerOverlay: () => noop,
      },
      "core/pane-registry.js": createPaneRegistryMock({
        getMainPaneRef: key => (key === "permissionsBtn" ? permissionsBtn : null),
        readMainComposerState: () => ({
          get selectedModel() { return state.selectedModel; },
          get selectedEffort() { return state.selectedEffort; },
        }),
        readMainSessionState: () => ({
          get creating() { return state.creating; },
          get selectedId() { return state.selectedId; },
          get thread() { return state.thread; },
          get selectionVersion() { return state.selectionVersion; },
          get selectionToken() { return state.selectionToken; },
        }),
      }),
      "features/api.js": {
        api: async (path, payload, ...rest) => {
          apiRequests.push({ path, payload });
          if (customApi) return customApi(path, payload, ...rest);
          return {
            instanceId: payload?.instanceId || getInstanceId(),
            backend: getBackend(),
            supportedModes: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"],
            settings: { permissionMode: "default" },
          };
        },
        operationErrorState: () => null,
        receiptResultState: () => null,
      },
      "features/composer/claude-usage.js": { claudeUsageState: null, closeClaudeUsageTip: noop },
      "features/composer/drafts.js": {
        deleteDraft: noop,
        draftKey: () => state.selectedId || "$new:fixture",
        scheduledMessageDrafts: new Map(),
        snapshotDraft: () => ({ text: "草稿" }),
        storeDraft: (key, value) => {
          if (draftPermissionChoicesRef && value?.permissionMode) {
            draftPermissionChoicesRef.set(key, value.permissionMode);
          }
        },
      },
      "features/composer/file-mentions.js": {
        MAX_FILE_MENTIONS: 20,
        normalizeFileMentionPath: v => v,
        parseFileMentionPath: v => v,
      },
      "features/composer/metrics.js": createMetricsMock(),
      "features/composer/prompt-editor.js": createPromptEditorMock(),
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "", setSelectedScheduledAt: noop },
      "features/composer/skill-context.js": {
        isSkillTargetWritable: () => true,
        resolveSkillTargetContext: () => null,
      },
      "features/composer/skills.js": {
        ensureAntigravityCommandCatalog: asyncNoop,
        syncPaneSkills: noop,
      },
      "features/conversation/compaction.js": createCompactionMock(),
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/receipt-context.js": {
        captureReceiptOwner: payload => ({ payload }),
        receiptActivityForThread: () => null,
        receiptNotice: noop,
      },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/state.js": createQueueStateMock({
        get editingQueuedMessage() { return state.editingQueuedMessage; },
        getPaneEditingQueuedMessage: () => state.editingQueuedMessage,
      }),
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => false,
        claudeCommandSupported: () => false,
        claudeCompactMenuVisible: () => false,
      },
      "features/session/capabilities.js": createCapabilitiesMock({
        activeBackend: () => getBackend(),
        backendConnected: () => true,
        claudeNativeQueue: () => false,
        isActiveThread: () => false,
        isAntigravity: () => getBackend() === "antigravity",
        isClaude: () => getBackend() === "claude",
        privateInputScope: value => privateInputScopeFn(value),
        queueCapability: () => false,
        temporarySideThread: () => false,
        threadReadOnly: () => false,
      }),
      "features/session/instances.js": {
        activeInstanceId: () => getInstanceId(),
        sessionInstanceEnabled: () => true,
      },
      "features/session/related-state.js": createRelatedStateMock(),
      "features/session/thread-cache.js": createThreadCacheMock({ currentThreadDisplay: () => state.thread }),
      "features/settings/shared-state.js": { sharedSettingsState: sharedSettingsStateMock },
      "features/shell-state.js": createShellStateMock(),
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  const [
    coreStateMod,
    actionsMod,
    optionsStateMod,
    creationStateMod,
    modelCatalogMod,
    modelChoiceMod,
    newChatSettingsMod,
    menuCtrlMod,
    permissionsMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/model-catalog.js"),
    loader.importModule("features/composer/model-choice.js"),
    loader.importModule("features/composer/new-chat-settings.js"),
    loader.importModule("features/composer/session-menu-controller.js"),
    withPermissions ? loader.importModule("features/composer/permissions.js") : Promise.resolve(null),
  ]);

  coreStateRef = coreStateMod;
  optionsStateRef = optionsStateMod;
  creationStateRef = creationStateMod;
  draftPermissionChoicesRef = optionsStateMod.draftPermissionChoices;

  coreStateMod.setConnected(true);
  coreStateMod.setBusy(false);
  coreStateMod.setStopping(false);
  coreStateMod.setSession(session);

  creationStateMod.assignCreationBackend(creationBackend);
  creationStateMod.setCreationInstanceId(creationInstanceId);
  creationStateMod.setCreationProject(creationProject);

  const syncCatalog = (nextModels, nextDefaults = optionsStateMod.modelDefaults) => {
    const key = modelCatalogMod.modelContextKey(getInstanceId());
    optionsStateMod.setModelsScope(key);
    optionsStateMod.setModels(nextModels);
    optionsStateMod.setModelDefaults(nextDefaults);
    optionsStateMod.setModelsLoadedAt(Date.now());
    const entry = optionsStateMod.ensureModelCatalogEntry(key);
    entry.models = nextModels;
    entry.defaults = nextDefaults;
    entry.loadedAt = optionsStateMod.modelsLoadedAt;
  };
  syncCatalog(models, modelDefaults);

  actionsMod.registerActions({
    closeComposerMenus: () => { menu.hidden = true; },
    loadModels: asyncNoop,
    loadPaneSkillChoices: asyncNoop,
    loadSkillChoices: asyncNoop,
    mutate: async (action, payload) => {
      apiRequests.push({ path: `mutate:${action}`, payload });
      return { ok: true };
    },
    saveSharedSettings: async patch => {
      const target = readSharedSettingsForDisk(disk, getScope());
      deepMergeObject(target, patch);
      return { settings: target };
    },
    selectThread: asyncNoop,
    updateComposer: noop,
  });

  const lifecycleAbort = new AbortController();
  const controller = menuCtrlMod.createSessionMenuController({
    pane: { id: "main-model-menu", mode: "main", visible: true, root: new FakeNode("div", "", "", doc) },
    capabilities: { allowCreating: true, writable: true, fixedThread: false },
    lifecycleAbort,
    getThreadId: () => state.selectedId || "",
    isCreating: () => state.creating === true,
    getDraftKey: () => state.selectedId || "$new:",
    dom: {
      form: new FakeNode("form", "", "", doc),
      prompt,
      skillMenu: Object.assign(new FakeNode("div", "", "", doc), { hidden: true }),
      modelMenu: menu,
      fileMentionMenu: Object.assign(new FakeNode("div", "", "", doc), { hidden: true }),
      addBtn: new FakeNode("button", "", "", doc),
      modelBtn: trigger,
      projectSelect: Object.assign(new FakeNode("select", "", "", doc), { value: creationProject }),
    },
    state,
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
    activePaneBackend: () => getBackend(),
    activePaneInstanceId: () => getInstanceId(),
    effectiveModelId: () => modelChoiceMod.currentModelId(),
    effectiveEffort: () => modelChoiceMod.currentEffort(),
    rememberDraft: noop,
    updateComposer: noop,
    canTakeFocus: () => true,
  });
  registerCleanup(() => {
    controller.dispose();
    lifecycleAbort.abort();
  });

  const context = {
    get creating() { return state.creating; },
    set creating(v) { state.creating = v; },
    get selectedId() { return state.selectedId; },
    set selectedId(v) { state.selectedId = v; },
    get thread() { return state.thread; },
    set thread(v) { state.thread = v; },
    get creationBackend() { return state.creationBackend; },
    set creationBackend(v) { state.creationBackend = v; creationStateMod.assignCreationBackend(v); },
    get creationInstanceId() { return state.creationInstanceId; },
    set creationInstanceId(v) { state.creationInstanceId = v; creationStateMod.setCreationInstanceId(v); },
    get creationProject() { return state.creationProject; },
    set creationProject(v) { state.creationProject = v; creationStateMod.setCreationProject(v); },
    get selectionVersion() { return state.selectionVersion; },
    set selectionVersion(v) { state.selectionVersion = v; },
    get selectedModel() { return state.selectedModel; },
    set selectedModel(v) { state.selectedModel = v; },
    get selectedEffort() { return state.selectedEffort; },
    set selectedEffort(v) { state.selectedEffort = v; },
    get modelChoiceVersion() { return state.modelChoiceVersion; },
    set modelChoiceVersion(v) { state.modelChoiceVersion = v; },
    get editingQueuedMessage() { return state.editingQueuedMessage; },
    set editingQueuedMessage(v) { state.editingQueuedMessage = v; },
    get models() { return optionsStateMod.models; },
    set models(v) { syncCatalog(v, optionsStateMod.modelDefaults); },
    get modelDefaults() { return optionsStateMod.modelDefaults; },
    set modelDefaults(v) { syncCatalog(optionsStateMod.models, v); },
    get session() { return coreStateMod.session; },
    set session(v) { coreStateMod.setSession(v); },
    get connected() { return coreStateMod.connected; },
    set connected(v) { coreStateMod.setConnected(v); },
    get codexCreationDefaultsState() { return creationStateMod.codexCreationDefaultsState; },
    set codexCreationDefaultsState(v) { creationStateMod.setCodexCreationDefaultsState(v); },
    get instancePermissionCatalogs() { return optionsStateMod.instancePermissionCatalogs; },
    get draftPermissionChoices() { return optionsStateMod.draftPermissionChoices; },
    get sharedSettingsState() { return sharedSettingsStateMock; },
    set api(fn) { customApi = fn; },
    activeInstanceId: () => getInstanceId(),
    activeBackend: () => getBackend(),
    privateInputScope: value => privateInputScopeFn(value),
    renderModelMenu: () => controller.renderModelMenu(),
    closeModelMenu: () => controller.closeModelMenu(),
    currentModelId: () => modelChoiceMod.currentModelId(),
    currentModel: () => modelChoiceMod.currentModel(),
    currentEffort: () => modelChoiceMod.currentEffort(),
    modelForId: id => modelCatalogMod.modelForId(id),
    claudePendingSetting: name => modelCatalogMod.claudePendingSetting(name),
    newChatPreferenceScope: () => newChatSettingsMod.newChatPreferenceScope(),
    rememberedNewChatModel: () => newChatSettingsMod.rememberedNewChatModel(),
    rememberedNewChatSettings: () => newChatSettingsMod.rememberedNewChatSettings(),
    rememberNewChatSettings: patch => newChatSettingsMod.rememberNewChatSettings(patch),
    codexCreationDefaultsKey: () => newChatSettingsMod.codexCreationDefaultsKey(),
    codexCreationDefaults: () => newChatSettingsMod.codexCreationDefaults(),
    loadCodexCreationDefaults: force => newChatSettingsMod.loadCodexCreationDefaults(force),
    newClaudePermissionMode: () => newChatSettingsMod.newClaudePermissionMode(),
    newCodexPermissionMode: () => newChatSettingsMod.newCodexPermissionMode(),
    updateComposerPermissions: () => permissionsMod?.updateComposerPermissions(),
    changeComposerPermissions: () => permissionsMod?.changeComposerPermissions(),
  };

  const choices = group => (menu.querySelector(`.${group}`)?.children || []).filter(node => node.tag === "button");
  return { context, menu, trigger, button: permissionsBtn, choices, disk, notices, requests: apiRequests };
}

async function createCodexDefaultModelHarness(disk = storage()) {
  return createUnifiedModelMenuHarness({
    disk,
    creating: true,
    selectedId: null,
    thread: null,
    creationBackend: "codex",
    creationInstanceId: "codex:local",
    session: { device: { id: "codex-default-device", createdAtMs: 1 }, capabilities: {} },
    privateInputScopeFn: value => JSON.stringify([value.device.id, value.device.createdAtMs]),
    modelDefaults: { model: "gpt-fixture", reasoningEffort: "xhigh" },
    models: [{
      model: "gpt-fixture",
      defaultReasoningEffort: "xhigh",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"].map(reasoningEffort => ({ reasoningEffort })),
    }],
  });
}

async function createClaudeNewChatPreferenceHarness(disk = storage(), instanceId = "claude:wsl:wsl-elves-us") {
  const h = await createUnifiedModelMenuHarness({
    disk,
    creating: true,
    selectedId: null,
    thread: null,
    creationBackend: "claude",
    creationInstanceId: instanceId,
    session: { device: { id: "claude-preferences-device", createdAtMs: 1 }, capabilities: {} },
    privateInputScopeFn: value => JSON.stringify([value.device.id, value.device.createdAtMs]),
    modelDefaults: { model: "gpt-6.1-sol", reasoningEffort: "high" },
    models: [
      {
        model: "gpt-6.1-sol",
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: ["low", "medium", "high", "max"].map(reasoningEffort => ({ reasoningEffort })),
      },
      {
        model: "haiku",
        resolvedModel: "haiku-5.5",
        defaultReasoningEffort: "low",
        supportedReasoningEfforts: [{ reasoningEffort: "low" }],
      },
    ],
  });
  const scope = h.context.privateInputScope(h.context.session);
  h.context.instancePermissionCatalogs.set(instanceId, {
    scope,
    defaultMode: "acceptEdits",
    modes: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"],
    loadedAt: Date.now(),
  });
  return h;
}

async function createComposerPermissionHarness({ creating = false, backend = "codex", disk = storage() } = {}) {
  const instanceId = backend === "claude" ? "claude:wsl:fixture" : "codex:local";
  const h = await createUnifiedModelMenuHarness({
    disk,
    creating,
    selectedId: creating ? null : "thread-a",
    thread: creating ? null : { id: "thread-a", backend, instanceId },
    creationBackend: backend,
    creationInstanceId: instanceId,
    session: { device: { id: "device-a", createdAtMs: 1 }, capabilities: { sessionPermissions: true } },
    privateInputScopeFn: value => value?.device?.id || "",
    models: [],
    modelDefaults: {},
    withPermissions: true,
  });
  if (backend === "claude") {
    h.context.instancePermissionCatalogs.set(instanceId, {
      scope: "device-a",
      defaultMode: "default",
      modes: ["default", "manual", "acceptEdits", "plan", "auto", "bypassPermissions"],
      loadedAt: Date.now(),
    });
  }
  return h;
}

async function createClaudeHistoryModelMenuHarness({ cached = false, stale = false } = {}) {
  const reads = [];
  const cacheWrites = [];
  const catalog = {
    data: [
      { model: "history-haiku", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
      { model: "fixture-opus", supportedReasoningEfforts: [{ reasoningEffort: "max" }] },
      { model: "fixture-sonnet", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] },
    ],
    defaultModel: "history-haiku",
    defaultReasoningEffort: "",
  };
  const doc = createMockDocument();
  const menu = new FakeNode("div", "model-menu", "", doc);
  const trigger = new FakeNode("button", "", "", doc);
  const prompt = new FakeNode("input", "", "", doc);
  menu.hidden = true;
  menu.isConnected = true;

  const state = {
    disposed: false,
    creating: false,
    selectedId: "claude-00000000-0000-4000-8000-000000000001",
    thread: {
      id: "claude-00000000-0000-4000-8000-000000000001",
      backend: "claude",
      instanceId: "claude:wsl:history",
      model: "history-haiku",
      reasoningEffort: "high",
    },
    creationBackend: "claude",
    creationInstanceId: "claude:wsl:history",
    creationProject: "",
    selectedModel: "",
    selectedEffort: "",
    modelChoiceVersion: 0,
    enabledInstances: { "claude:wsl:history": true },
  };

  const getBackend = () => (state.creating ? state.creationBackend : (state.thread?.backend || "claude"));
  const getInstanceId = () => (state.creating ? state.creationInstanceId : (state.thread?.instanceId || "claude:wsl:history"));
  const domMod = createDomModule(doc, sel => (sel === "#model-settings" ? menu : sel === "#model-button" ? trigger : undefined));

  const loader = createHarnessModuleLoader({
    globals: createWindowGlobals(doc),
    mocks: {
      "attachments.js": { composerLocalInputsSupported: () => false },
      "ui/datetime.js": { activeDateTimePicker: () => null, closeDateTimePicker: noop },
      "ui/dom.js": domMod,
      "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
      "ui/icons.js": createIconsMock(doc),
      "ui/notice.js": { notice: noop },
      "ui/popup.js": createPopupMock(),
      "core/overlay-coordinator.js": { closeOverlaysForOwner: noop, pathContainsNode: () => false, registerOverlay: () => noop },
      "core/pane-registry.js": createPaneRegistryMock({
        readMainComposerState: () => ({
          get selectedModel() { return state.selectedModel; },
          get selectedEffort() { return state.selectedEffort; },
        }),
        readMainSessionState: () => ({
          get creating() { return state.creating; },
          get selectedId() { return state.selectedId; },
          get thread() { return state.thread; },
        }),
      }),
      "features/api.js": {
        api(path, payload) {
          assert.equal(path, "/api/read/models", "模型菜单只允许模型读取，不能发送或恢复会话");
          const response = deferred();
          reads.push({ payload, response });
          return response.promise;
        },
        operationErrorState: () => null,
        receiptResultState: () => null,
      },
      "features/composer/claude-usage.js": { claudeUsageState: null, closeClaudeUsageTip: noop },
      "features/composer/drafts.js": { scheduledMessageDrafts: new Map() },
      "features/composer/file-mentions.js": { MAX_FILE_MENTIONS: 20, normalizeFileMentionPath: v => v, parseFileMentionPath: v => v },
      "features/composer/metrics.js": createMetricsMock(),
      "features/composer/new-chat-settings.js": { rememberNewChatSettings: noop },
      "features/composer/prompt-editor.js": createPromptEditorMock(),
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "", setSelectedScheduledAt: noop },
      "features/composer/skill-context.js": { isSkillTargetWritable: () => true, resolveSkillTargetContext: () => null },
      "features/composer/skills.js": { ensureAntigravityCommandCatalog: asyncNoop, scheduleCatalogRefresh: noop, syncPaneSkills: noop },
      "features/conversation/compaction.js": createCompactionMock(),
      "features/conversation/receipt-context.js": { receiptActivityForThread: () => null },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/state.js": createQueueStateMock(),
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => false, claudeCommandSupported: () => false, claudeCompactMenuVisible: () => false,
      },
      "features/session/capabilities.js": createCapabilitiesMock({
        activeBackend: () => getBackend(),
        backendConnected: () => true,
        claudeNativeQueue: () => false,
        isAntigravity: () => getBackend() === "antigravity",
        isClaude: () => getBackend() === "claude",
        privateInputScope: value => value?.device?.id || "",
        queueCapability: () => false,
        syncAntigravityForkCapability: () => false,
        syncAntigravitySideCapability: () => false,
        temporarySideThread: () => false,
      }),
      "features/session/instances.js": {
        activeInstanceId: () => getInstanceId(),
        sessionInstanceEnabled: id => state.enabledInstances[id] === true,
      },
      "features/session/thread-cache.js": createThreadCacheMock({
        cacheDisplayData: (...args) => cacheWrites.push(args),
        currentThreadDisplay: () => state.thread,
        rememberCachedModelCatalog: (key, snapshot) => cacheWrites.push(["models", key, snapshot]),
      }),
      "features/shell-state.js": createShellStateMock(),
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  const [coreStateMod, actionsMod, optionsStateMod, creationStateMod, modelCatalogMod, modelsMod, menuCtrlMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/model-catalog.js"),
    loader.importModule("features/composer/models.js"),
    loader.importModule("features/composer/session-menu-controller.js"),
  ]);

  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "history-model-device" }, runtime: { revision: 1 } });
  creationStateMod.assignCreationBackend("claude");
  creationStateMod.setCreationInstanceId("claude:wsl:history");
  creationStateMod.setCreationProject("");

  const initialKey = modelCatalogMod.modelContextKey("claude:wsl:history");
  optionsStateMod.setModelsScope(initialKey);
  if (cached) {
    const loadedAt = Date.now() - (stale ? 3600001 : 0);
    optionsStateMod.setModels(catalog.data);
    optionsStateMod.setModelDefaults({ model: catalog.defaultModel, reasoningEffort: "" });
    optionsStateMod.setModelsLoadedAt(loadedAt);
    optionsStateMod.syncMainModelCatalogMirror(initialKey);
  }

  actionsMod.registerActions({
    closeComposerMenus: () => { menu.hidden = true; },
    loadModels: (...args) => modelsMod.loadModels(...args),
    loadPaneSkillChoices: asyncNoop,
    loadSkillChoices: asyncNoop,
    scheduleMessages: noop,
    updateComposer: noop,
  });

  const lifecycleAbort = new AbortController();
  const controller = menuCtrlMod.createSessionMenuController({
    pane: { id: "history-model-menu", mode: "main", visible: true, root: new FakeNode("div", "", "", doc) },
    capabilities: { allowCreating: true, writable: true, fixedThread: false },
    lifecycleAbort,
    getThreadId: () => state.selectedId || "",
    isCreating: () => state.creating === true,
    getDraftKey: () => state.selectedId || "$new:",
    dom: {
      form: new FakeNode("form", "", "", doc),
      prompt,
      skillMenu: Object.assign(new FakeNode("div", "", "", doc), { hidden: true }),
      modelMenu: menu,
      fileMentionMenu: Object.assign(new FakeNode("div", "", "", doc), { hidden: true }),
      addBtn: new FakeNode("button", "", "", doc),
      modelBtn: trigger,
      projectSelect: Object.assign(new FakeNode("select", "", "", doc), { value: "" }),
    },
    state,
    attachments: {
      hasAttachments: () => false, isLoading: () => false, canAddLocalInputs: () => false,
      chooseLocalInputs: asyncNoop, canAddImages: () => false, chooseImages: noop,
    },
    isDisposed: () => state.disposed,
    isReadOnly: () => false,
    isPromptReadOnly: () => false,
    activeThread: () => state.thread,
    activePaneBackend: () => getBackend(),
    activePaneInstanceId: () => getInstanceId(),
    effectiveModelId: () => state.selectedModel || state.thread?.model || "",
    effectiveEffort: () => state.selectedEffort || state.thread?.reasoningEffort || "",
    rememberDraft: noop,
    updateComposer: noop,
    canTakeFocus: () => true,
  });
  registerCleanup(() => {
    controller.dispose();
    lifecycleAbort.abort();
  });

  const context = {
    get creating() { return state.creating; },
    set creating(v) { state.creating = v; },
    get selectedId() { return state.selectedId; },
    set selectedId(v) { state.selectedId = v; },
    get thread() { return state.thread; },
    set thread(v) {
      state.thread = v;
      if (v?.instanceId) {
        const nextKey = modelCatalogMod.modelContextKey(v.instanceId);
        if (optionsStateMod.modelsScope !== nextKey) {
          optionsStateMod.setModelsScope(nextKey);
          const nextEntry = optionsStateMod.modelCatalogByKey.get(nextKey);
          optionsStateMod.setModels(nextEntry?.models || []);
          optionsStateMod.setModelDefaults(nextEntry?.defaults || { model: "", reasoningEffort: "" });
          optionsStateMod.setModelsLoadedAt(nextEntry?.loadedAt || 0);
          optionsStateMod.setModelsPromise(nextEntry?.promise || null);
        }
      }
    },
    get creationBackend() { return state.creationBackend; },
    set creationBackend(v) { state.creationBackend = v; creationStateMod.assignCreationBackend(v); },
    get creationInstanceId() { return state.creationInstanceId; },
    set creationInstanceId(v) { state.creationInstanceId = v; creationStateMod.setCreationInstanceId(v); },
    get creationProject() { return state.creationProject; },
    set creationProject(v) { state.creationProject = v; creationStateMod.setCreationProject(v); },
    get appearance() { return { sessionInstances: state.enabledInstances }; },
    get models() { return optionsStateMod.models; },
    set models(v) {
      const key = modelCatalogMod.modelContextKey(getInstanceId());
      const entry = optionsStateMod.ensureModelCatalogEntry(key);
      entry.models = v;
      optionsStateMod.setModelsScope(key);
      optionsStateMod.setModels(v);
    },
    get modelsLoadedAt() { return optionsStateMod.modelsLoadedAt; },
    get modelDefaults() { return optionsStateMod.modelDefaults; },
    get modelLoadError() { return optionsStateMod.modelLoadError; },
    get selectedModel() { return state.selectedModel; },
    set selectedModel(v) { state.selectedModel = v; },
    loadModels: (...args) => modelsMod.loadModels(...args),
    modelContextKey: id => modelCatalogMod.modelContextKey(id),
  };

  return { context, reads, cacheWrites, menu, trigger, catalog, settle };
}

// ---------------------------------------------------------------------------
// 6. 草稿清理 & SessionSendController Harness（真实 draft-restore + drafts + input-content + session-send-controller）
// ---------------------------------------------------------------------------
async function createSessionSendControllerHarness({
  key,
  initialText,
  permissionMode = "",
  scheduledMessage = null,
  backend = "antigravity",
  attachmentsInitial = [],
  creating = false,
  creationProject = "",
  creationBackend = backend,
  creationInstanceId = backend === "antigravity" ? "antigravity:wsl:cc-us" : "codex:local",
} = {}) {
  const doc = createMockDocument();
  const prompt = Object.assign(new FakeNode("textarea", "", "", doc), {
    value: initialText,
    editHistory: { reset: noop },
  });
  const state = {
    selectedSkills: [],
    selectedFileMentions: [],
    selectedInlineQuotes: [],
    quotedReferences: [],
    selectedGoal: null,
    selectedScheduledAt: null,
    selectedModel: "",
    selectedEffort: "",
    modelChoiceVersion: 1,
    sending: false,
    sendingPayload: null,
    sendingSubmission: null,
    stopping: false,
    compactingSubmit: false,
  };
  let clearedAttachments = 0;
  let resetCalls = 0;
  let submittedClearedCalls = 0;
  let activeKey = key;
  let activeAttachments = [...attachmentsInitial];

  const domMod = createDomModule(doc, sel => (sel === "#prompt" ? prompt : undefined));
  let draftsModRef = null;
  let optionsStateRef = null;
  let sendControllerRef = null;

  const loader = createHarnessModuleLoader({
    globals: createWindowGlobals(doc),
    mocks: {
      "channels.js": createChannelsMock(),
      "diagnostics.js": createDiagnosticsMock(),
      "recovery-store.js": { recoveryStorageMessage: () => "" },
      "core/lazy-page.js": { loadDeferredModule: async () => ({}) },
      "core/pane-registry.js": createPaneRegistryMock({
        getMainPaneAttachments: () => ({
          isLoading: () => false,
          snapshot: () => activeAttachments,
          clear: () => { clearedAttachments += 1; activeAttachments = []; },
          restore: list => { activeAttachments = [...(list || [])]; },
        }),
        getMainPaneComposer: () => ({
          state,
          draftSnapshot: () => sendControllerRef?.draftSnapshot?.(),
          clearSubmittedInput: (payload, options) => sendControllerRef?.clearSubmittedInput(payload, options),
          setSelectedFileMentions: noop,
          setSelectedInlineQuotes: noop,
          clearQuotes: noop,
        }),
        getMainPaneRef: refKey => (refKey === "prompt" ? prompt : null),
        readMainComposerState: () => state,
        readMainSessionState: () => ({
          selectedId: creating ? null : activeKey,
          creating,
          thread: creating ? null : { id: activeKey, backend },
          turns: new Map(),
        }),
      }),
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        recoveryStore: { remove: asyncNoop, put: asyncNoop, list: async () => [], get: async () => null },
        transcriptCache: { get: () => null, remove: noop, clear: noop, takeView: () => null, put: noop },
      },
      "ui/dom.js": domMod,
      "ui/notice.js": { notice: noop },
      "features/api.js": { api: async () => ({ ok: true }), operationErrorState: () => null, promoteReadPriority: noop, receiptResultState: () => null },
      "features/approval-state.js": createApprovalStateMock(),
      "features/composer/metrics.js": createMetricsMock(),
      "features/composer/model-catalog.js": createModelCatalogMock(),
      "features/composer/model-choice.js": {
        currentEffort: () => state.selectedEffort,
        currentModel: () => null,
        currentModelId: () => state.selectedModel,
        remoteFastKey: () => "",
      },
      "features/composer/new-chat-settings.js": {
        codexCreationDefaults: () => null,
        codexCreationDefaultsKey: () => "",
        loadCodexCreationDefaults: async () => null,
        newAntigravityPermissionMode: () => "",
        newChatPreferenceScope: () => "",
        newClaudePermissionMode: () => "",
        newCodexPermissionMode: () => "",
        refreshNewChatBranch: noop,
        rememberNewChatSettings: noop,
        rememberedNewChatModel: () => null,
        rememberedNewChatSettings: () => ({}),
        selectCreatedThread: asyncNoop,
        syncCodexCreationDefaults: noop,
      },
      "features/composer/prompt-editor.js": createPromptEditorMock({
        clearPromptEditor: el => { if (el) el.value = ""; },
        composerPrompt: text => String(text ?? "").trim(),
        promptPlainText: el => String(el?.value ?? ""),
        writePromptContent: (el, text) => { if (el) el.value = String(text ?? ""); },
      }),
      "features/composer/prompt-optimization-state.js": createPromptOptimizationStateMock(),
      "features/composer/prompt-optimization.js": {
        applyOptimizedPrompt: noop,
        openPromptOptimizationSettings: noop,
        promptOptimizationSettingsDialog: null,
        startPromptOptimization: asyncNoop,
        syncOptimizationButton: noop,
      },
      "features/composer/scheduled-message.js": createScheduledMessageMock(),
      "features/composer/selected-skills.js": { removeAdjacentPromptToken: noop, renderSelectedSkills: noop },
      "features/composer/send-state.js": createSendStateMock(),
      "features/composer/send-timing.js": createSendTimingMock(),
      "features/conversation/compaction.js": createCompactionMock(),
      "features/conversation/history-state.js": {
        clearAllThreadInlineErrors: noop,
        clearThreadInlineError: noop,
        completedItem: item => item?.remoteItemCompleted === true || Number.isFinite(item?.completedAtMs)
          || (item?.type === "contextCompaction" && item.completed === true)
          || ["completed", "failed", "interrupted"].includes(item?.status),
        setThreadInlineError: noop,
        storedTranscriptEventTypes: new Set(),
        transcriptEventTypes: new Set(),
      },
      "features/conversation/pending-state.js": {
        acceptedSendItem: () => null,
        confirmPendingSend: asyncNoop,
        pending: null,
        pendingSendRequest: null,
        reportMutationError: noop,
        sendNotDelivered: () => false,
        setPending: noop,
        setPendingSendRequest: noop,
        validQueuedImageSources: () => true,
        validSkillSelection: () => true,
      },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => noop,
        captureReceiptOwner: payload => ({ payload }),
        clearReceiptActivity: noop,
        clearStoredReceipts: noop,
        goalReceiptStorageKey: () => "",
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
        receiptBelongsHere: () => true,
        receiptInView: () => false,
        receiptNotice: noop,
        receiptOwnerKey: () => "",
        receiptStorageKey: () => "",
        receiptSurface: () => "main",
        receiptSurfaceForLocation: () => "main",
        syncReceiptActivity: noop,
        syncReceiptNotices: noop,
      },
      "features/conversation/receipt-registry.js": createReceiptRegistryMock(),
      "features/goal/state.js": createGoalStateMock(),
      "features/messages/message-edit.js": createMessageEditMock(),
      "features/queue/queued-edit.js": {
        applyWithdrawnQueuedMessageDraft: noop,
        beginQueuedMessageEdit: noop,
        buildDraftFromQueuedPayload: () => null,
        clearQueuedMessageEditState: noop,
        completeQueuedEditAction: noop,
        finishQueuedMessageEdit: noop,
        maybeEditLastQueuedMessageFromKeydown: () => false,
        mergeOrdinaryDrafts: (a) => a,
        restoreUnfinishedQueuedMessageEdit: noop,
        submitQueuedMessageEdit: asyncNoop,
        undoQueuedMessageEdit: noop,
      },
      "features/queue/sent-display.js": createSentDisplayMock(),
      "features/queue/state.js": createQueueStateMock(),
      "features/quotes/render.js": {
        closeQuotePreviewPopover: noop,
        locateQuoteTarget: noop,
        openQuotePreviewPopover: noop,
        renderComposerQuotes: noop,
        renderComposerQuotesBar: noop,
        renderMessageQuotesBar: noop,
      },
      "features/quotes/toolbar.js": {
        applyCandidateQuote: noop,
        dismissQuoteSelectionOverlays: noop,
        hideMobileScreenDock: noop,
        installQuoteSelectionController: noop,
        notifyQuoteAdded: noop,
        resolveContextMenuQuoteAction: () => null,
        syncMobileQuoteDock: noop,
      },
      "features/session/capabilities.js": createCapabilitiesMock({
        activeBackend: () => backend,
        backendCapability: () => true,
        backendConnected: () => true,
        isAntigravity: () => backend === "antigravity",
        isClaude: () => backend === "claude",
        privateInputScope: () => "scope",
        threadReadOnly: () => false,
      }),
      "features/session/instances.js": {
        activeInstanceId: () => creationInstanceId,
        availableSessionInstances: () => [],
        conversationInstanceId: () => creationInstanceId,
        creationLocationText: () => "",
        enabledInstanceIds: () => [creationInstanceId],
        installedSessionInstances: () => [],
        migrateSessionInstances: noop,
        newChatBackendOptions: () => [],
        reportClaudeRecapDefaults: noop,
        sessionInstanceEnabled: () => true,
        sessionInstances: {},
        sessionTypes: { codex: true, claude: true, antigravity: true },
        setSessionInstanceRequest: noop,
        setSessionInstances: noop,
        setSessionTypes: noop,
        threadInstanceConfirmed: () => true,
        threadLocation: () => "",
      },
      "features/session/related-state.js": createRelatedStateMock(),
      "features/session/thread-cache.js": createThreadCacheMock(),
      "features/settings/shared-state.js": {
        defaultSharedSettings: defaultSharedSettingsData,
        notifySharedSettings: noop,
        sharedSettingsState: { ready: true, scope: "scope", settings: defaultSharedSettingsData() },
        sharedSettingsWritable: () => true,
        subscribeSharedSettings: () => noop,
      },
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  const [coreStateMod, actionsMod, creationStateMod, optionsStateMod, draftsMod, draftRestoreMod, sendCtrlMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/composer/draft-restore.js"),
    loader.importModule("features/composer/session-send-controller.js"),
  ]);

  draftsModRef = draftsMod;
  optionsStateRef = optionsStateMod;

  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, capabilities: {} });
  creationStateMod.setCreationProject(creationProject);
  creationStateMod.assignCreationBackend(creationBackend);
  creationStateMod.setCreationInstanceId(creationInstanceId);
  draftsMod.setRecoveryScope("scope");

  draftsMod.drafts.set(key, initialText);
  if (attachmentsInitial.length) draftsMod.attachmentDrafts.set(key, [...attachmentsInitial]);
  if (permissionMode) optionsStateMod.draftPermissionChoices.set(key, permissionMode);
  if (scheduledMessage) draftsMod.scheduledMessageDrafts.set(key, { ...scheduledMessage });

  actionsMod.registerActions({
    applyQueuedSendResult: noop,
    loadModels: asyncNoop,
    loadSidebar: asyncNoop,
    mutate: async () => ({ ok: true }),
    resolvePending: noop,
    selectThread: asyncNoop,
    updateComposer: noop,
  });

  const attachmentsApi = {
    isLoading: () => false,
    snapshot: () => activeAttachments,
    clear: () => { clearedAttachments += 1; activeAttachments = []; draftsMod.attachmentDrafts.delete(activeKey); },
    restore: list => { activeAttachments = [...(list || [])]; },
  };

  sendControllerRef = sendCtrlMod.createSessionSendController({
    pane: { id: "main-send-ctrl", mode: "main", primaryMain: true },
    capabilities: { allowCreating: true, writable: true, fixedThread: false },
    getThreadId: () => (creating ? "" : activeKey),
    isCreating: () => creating,
    getOwnerScope: () => "scope",
    getDraftKey: () => activeKey,
    dom: {
      prompt,
      form: new FakeNode("form", "", "", doc),
      optimizeBtn: new FakeNode("button", "", "", doc),
      fastBtn: new FakeNode("button", "", "", doc),
      retryOwnershipBtn: new FakeNode("button", "", "", doc),
      releaseOwnershipBtn: new FakeNode("button", "", "", doc),
      projectSelect: Object.assign(new FakeNode("select", "", "", doc), { value: creationProject }),
    },
    state,
    attachments: attachmentsApi,
    isDisposed: () => false,
    isScopeValid: () => true,
    isReadOnly: () => false,
    isActiveThread: () => false,
    activeThread: () => (creating ? null : { id: activeKey, backend }),
    activePaneBackend: () => backend,
    activePaneInstanceId: () => creationInstanceId,
    onInputReset: () => { resetCalls += 1; },
    onSubmittedCleared: () => { submittedClearedCalls += 1; },
    updateComposer: noop,
  });
  registerCleanup(() => sendControllerRef.dispose());

  return {
    sendController: sendControllerRef,
    clearSubmittedDraft: (payload, current = true) => draftRestoreMod.clearSubmittedDraft(payload, current),
    prompt,
    state,
    drafts: draftsMod.drafts,
    attachmentDrafts: draftsMod.attachmentDrafts,
    draftPermissionChoices: optionsStateMod.draftPermissionChoices,
    scheduledMessageDrafts: draftsMod.scheduledMessageDrafts,
    submittedDrafts: draftsMod.submittedDrafts,
    setActiveKey: next => { activeKey = next; },
    stats: () => ({ clearedAttachments, resetCalls, submittedClearedCalls }),
  };
}

// ===========================================================================
// 全部 75 条用例（标题与顺序与 HEAD 100% 逐字一致）
// ===========================================================================

test("后台任务只渲染原生续跑，失败与旧缓存均不切断原回复", async () => {
  for (const [kind, status, label] of [
    ["progress", "notified", "后台命令仍在运行"],
    ["timer", "triggered", "定时器已触发"],
    ["agentReply", "received", "子代理已回信"],
  ]) {
    const item = { type: "backgroundTaskContinuation", source: "antigravity", taskId: "native", kind, status };
    assert.equal(taskNoticeText(item).label, `${label} · AGY 自动继续`);
    assert.equal(taskNoticeText({ ...item, status: "completed" }), null);
    assert.equal(taskNoticeText({ ...item, source: "codex" }), null);
  }
  for (const [source, name] of [["claude", "Claude"], ["antigravity", "AGY"], ["codex", "Codex"]]) {
    const confirmed = {
      id: "notice", taskId: "task", source, type: "backgroundTaskContinuation",
      status: "completed", kind: "command", summary: " \t原生摘要\r\n",
    };
    assert.deepEqual(taskNoticeText(confirmed), {
      label: `后台命令已完成 · ${name} 自动继续`,
      description: " \t原生摘要\r\n",
    });
    for (const status of ["running", "failed", "stopped", "killed", "canceled", "cancelled", undefined]) {
      assert.equal(taskNoticeText({ ...confirmed, status }), null);
    }
    assert.equal(taskNoticeText({ ...confirmed, source: "unknown" }), null);
    assert.equal(taskNoticeText({ ...confirmed, taskId: "" }), null);
    const last = { id: "reply", type: "agentMessage", text: "  真实回复  " };
    const error = { id: "err", type: "error", message: "  原生错误\r\n" };
    const hidden = { ...confirmed, type: "claudeTaskNotification" };
    const turn = { id: "t", status: "completed", items: [confirmed, error, last, hidden] };
    const visible = visibleTaskTurn(turn);
    assert.deepEqual(visible.items, [confirmed, error, last]);
    assert.equal(turn.items.length, 4, "不能改写原轮次或原回复");
    assert.equal(visibleTaskTurn(visible), visible);
    const h = await createExecutionFeedbackHarness(turn);
    h.context.transcriptEventTypes.add("backgroundTaskContinuation");
    h.render();
    assert.ok(h.root.children[0].children.some(node => node.textContent === last.text));
    assert.equal(h.root.children[0].children.filter(node => node.textContent === confirmed.type).length, 1);
    assert.ok(!h.activities.some(activity => activity.work.includes("notice")));
  }
  const silent = await createExecutionFeedbackHarness({
    id: "silent", _claudeAutoTurn: true, status: "completed",
    items: [{ type: "claudeTaskNotification", status: "failed", source: "claude" }],
  });
  silent.render();
  assert.equal(silent.root.children.length, 0, "不留下空轮次或完成分隔线");
});


test("迟到的工具完成回执不能撤回已核实的后台终态或跨任务覆盖", async () => {
  await withHarnessMocks(
    {
      "features/conversation/history-state.js": {
        completedItem: item => item?.remoteItemCompleted === true || Number.isFinite(item?.completedAtMs)
          || (item?.type === "contextCompaction" && item.completed === true)
          || ["completed", "failed", "interrupted"].includes(item?.status),
        storedTranscriptEventTypes: new Set(),
        transcriptEventTypes: new Set(),
      },
      "features/messages/media-state.js": {
        messageImageMediaReads: new WeakMap(),
        rememberMessageImageMedia: noop,
      },
    },
    async loader => {
      const mod = await loader.importModule("features/conversation/transcript-events.js");
      const known = {
        type: "commandExecution", id: "tool", backgroundTaskId: "task", status: "failed",
        backgroundStatus: "failed", backgroundSummary: "  原生错误\r\n", exitCode: 2,
      };
      const late = { type: "commandExecution", id: "tool", status: "completed", aggregatedOutput: "原工具输出" };
      const merged = mod.mergeItemProjection(known, late);
      assert.equal(merged.backgroundStatus, "failed");
      assert.equal(merged.status, "failed");
      assert.equal(merged.backgroundSummary, known.backgroundSummary);
      assert.equal(merged.aggregatedOutput, late.aggregatedOutput);
      assert.equal(merged.exitCode, 2);
      assert.equal(mod.mergeItemProjection(known, { ...late, backgroundTaskId: "other" }).backgroundStatus, undefined);
      assert.equal(mod.mergeItemProjection(known, { ...late, status: "interrupted" }).status, "interrupted");
    }
  );
});


test("Codex 引导按有序原生快照纠正位置，无原生锚点时保持现状", async () => {
  const h = await createSingleSourcePaneHarness({
    selectedId: "main",
    thread: { id: "main", status: { type: "active" } },
  });
  const turn = { id: "turn", status: "inProgress", items: [] };
  h.state.turns.set(turn.id, turn);
  for (const clientUserMessageId of ["first", "second"]) {
    h.confirmSendDisplay(
      { threadId: "main", clientUserMessageId, prompt: `引导-${clientUserMessageId}` },
      { ok: true, threadId: "main", turnId: turn.id },
      { steering: true }
    );
  }
  const records = [...h.sentMessageDisplays.values()];
  const process = { id: "process", type: "commandExecution", status: "completed" };
  const commentary = { id: "commentary", type: "agentMessage", text: "过程回复", phase: "commentary" };
  const final = { id: "final", type: "agentMessage", text: "最终回复", phase: "final_answer" };
  const native = records.map((record, index) => ({
    id: `native-${index + 1}`,
    type: "userMessage",
    clientId: record.clientId,
    content: record.item.content,
  }));
  // 用户要求参考 Codex App 的原生位置接替：同时覆盖多条引导、工具过程、commentary 和最终回复。
  turn.items = [process, commentary, final, records[0].item, native[0], records[1].item, native[1]];
  const ordered = [native[0], process, native[1], commentary, final];
  assert.equal(h.reconcileConfirmedInputOrder(turn, ordered), true);
  assert.deepEqual(
    Array.from(h.withSentMessageDisplays()[0].items, item => item.id),
    ["native-1", "process", "native-2", "commentary", "final"]
  );
  for (const items of [[commentary, native[0], native[1]], [commentary, native[1], native[0]]]) {
    turn.items = [...items];
    h.reconcileConfirmedInputOrder(turn, [native[0], native[1], commentary]);
    assert.deepEqual(
      turn.items.map(item => item.id),
      ["native-1", "native-2", "commentary"],
      "连续及逆序引导必须从后向前归位"
    );
  }
  const before = turn.items.map(item => item.id);
  assert.equal(h.reconcileConfirmedInputOrder(turn, []), false);
  assert.deepEqual(turn.items.map(item => item.id), before, "没有有序原生快照时不得按成功标记猜位置");
});


test("Codex 历史合并实际执行确认输入的原生顺序纠正", async () => {
  // 先加载 100% 真实的 sent-display.js，再以 spy 透传给真实 history.js，保证两边模块零 self-mock 且验证真实调用链。
  const sharedState = {
    selectedId: "main",
    thread: { id: "main", status: { type: "completed" } },
    turns: new Map(),
    transcriptEvents: new Map(),
    turnVersions: new Map(),
    itemVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
  };
  const sentLoader = createHarnessModuleLoader({
    globals: createWindowGlobals(createMockDocument()),
    mocks: {
      "local-inputs.js": { stagedImageUrl: () => "" },
      "core/pane-registry.js": {
        dispatchToSubscribedPanes: noop,
        readMainSessionState: () => sharedState,
      },
      "features/queue/state.js": {
        queueMessageDisplayPrompt: item => item?.prompt || item?.text || "",
        queueMessageIdentity: item => item?.clientUserMessageId || item?.id || "",
        queueMessageQuotes: item => item?.quotes || [],
        queueMessageText: item => item?.text || item?.prompt || "",
      },
      "features/quotes/model.js": { normalizeQuoteInput: v => v },
      "features/session/capabilities.js": { privateInputScope: () => "scope" },
    },
  });
  registerCleanup(() => sentLoader.dispose());
  const [sentCoreState, sentDisplayMod] = await Promise.all([
    sentLoader.importModule("core/state.js"),
    sentLoader.importModule("features/queue/sent-display.js"),
  ]);
  sentCoreState.setSession({ device: { id: "device" } });

  let calls = 0;
  const h = await createSingleSourcePaneHarness({
    selectedId: "main",
    thread: sharedState.thread,
    extraMocks: {
      "features/queue/sent-display.js": {
        ...sentDisplayMod,
        reconcileConfirmedInputOrder: (...args) => {
          calls++;
          return sentDisplayMod.reconcileConfirmedInputOrder(...args);
        },
      },
    },
  });

  const turn = { id: "turn", status: "completed", items: [] };
  sharedState.turns.set(turn.id, turn);
  h.state.turns.set(turn.id, turn);
  sentDisplayMod.confirmSendDisplay(
    { threadId: "main", clientUserMessageId: "guide", prompt: "引导" },
    { ok: true, threadId: "main", turnId: turn.id },
    { steering: true }
  );
  const preview = [...sentDisplayMod.sentMessageDisplays.values()][0].item;
  const native = { id: "native", type: "userMessage", clientId: "guide", content: preview.content };
  const reply = { id: "reply", type: "agentMessage", text: "回复", phase: "final_answer" };
  turn.items = [reply, preview, native];
  const merged = h.mergeHistoryTurn({
    id: turn.id,
    status: "completed",
    items: [native, reply],
    itemsPageComplete: true,
    itemsComplete: true,
  }, 0);
  assert.equal(calls, 1, "历史合并必须调用原生顺序纠正，而不是只定义孤立函数");
  assert.deepEqual(Array.from(merged.items, item => item.id), ["native", "reply"]);
});


test("三实例会话内错误统一无边框展示：拆壳、真实上游错误码去重、AGY 禁显本地 503 与末尾独立链接换行", () => {
  withMockDom(() => {
    // 1) AGY 终态限额错误：逐字保留原文、换行、时区和去重扩展详情，不展示本地兜底 503，不出现重试按钮。
    const original = " \tRESOURCE_EXHAUSTED: Weekly quota exhausted.\r\nResets 2:40pm (America/Los_Angeles)\n<limit>& details  \n";
    const detail = "  Resets 2:40pm\r\n(America/Los_Angeles)\t";
    const agyNode = renderTurnErrorNotice({
      source: "antigravity",
      nativeMessage: original,
      nativeDetails: [detail, detail],
      message: "不能代替原文的模板",
      code: -32603,
      statusCode: 503,
      statusCodeSource: "localFallback",
    }, { canRetry: false });
    assert.equal(agyNode.className, "turn-error-notice tone-warning");
    assert.equal(agyNode.attributes.role, "alert");
    assert.equal(findNodes(agyNode, n => n.className === "turn-error-code").length, 0, "AGY 本地兜底 503 不得显示为上游错误码");
    assert.equal(findNodes(agyNode, n => n.tagName === "BUTTON").length, 0, "AGY 不得渲染重试按钮");
    const agyPrimary = findNodes(agyNode, n => n.className?.includes("turn-error-text"))[0];
    assert.equal(collectText(agyPrimary), original, "原文按纯文本写入，不丢失空白、换行与时区");
    const agySubs = findNodes(agyNode, n => n.className?.includes("turn-error-subdetail"));
    assert.equal(agySubs.length, 1, "重复的扩展详情应去重");
    assert.equal(collectText(agySubs[0]), detail);

    // 2) Codex 429 嵌套 JSON 壳 + 末尾链接独立换行 + 内联重试按钮
    let retried = 0;
    const codex429 = renderTurnErrorNotice({
      statusCode: 429,
      codexErrorInfo: "usageLimitExceeded",
      message: JSON.stringify({
        error: { message: "You've hit your usage limit. Upgrade at https://chatgpt.com/codex/settings/usage" }
      })
    }, { canRetry: true, onRetry: () => { retried++; } });
    assert.equal(codex429.className, "turn-error-notice tone-warning");
    const codeSpan = findNodes(codex429, n => n.className === "turn-error-code")[0];
    assert.equal(codeSpan.textContent, "429");
    const tailLinks = findNodes(codex429, n => n.className?.includes("turn-error-tail-link"));
    assert.equal(tailLinks.length, 1, "位于文案末尾的 URL 应独立换行渲染");
    assert.equal(tailLinks[0].href, "https://chatgpt.com/codex/settings/usage");
    const retryBtn = findNodes(codex429, n => n.className?.includes("turn-error-retry-inline"))[0];
    assert.ok(retryBtn, "Codex 429 终态应显示内联重试按钮");
    retryBtn.onclick();
    assert.equal(retried, 1);

    // 3) 头部已带同错误码时自动去重，不出现 "429 429"
    const deduped = parseTurnError({ statusCode: 429, message: "429 Too Many Requests" });
    assert.equal(deduped.displayCode, "", "正文已以 429 开头时不得重复前缀");

    // 4) Claude API Error: 529 JSON 拆壳 -> warning 语义 + 529 前缀，且不支持重试
    const claude529 = renderTurnErrorNotice({
      source: "claude",
      message: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'
    }, { canRetry: false });
    assert.equal(claude529.className, "turn-error-notice tone-warning");
    assert.equal(findNodes(claude529, n => n.className === "turn-error-code")[0].textContent, "529");
    assert.ok(collectText(claude529).includes("Overloaded"));
    assert.equal(findNodes(claude529, n => n.tagName === "BUTTON").length, 0, "Claude 不支持重试按钮");

    // 5) 双级语义直染（取消 neutral）：地区限制/鉴权/404/400/网络/通用失败 -> danger 且不可重试；限流/额度/过载 -> warning
    const regionErr = { statusCode: 403, message: "Country, region, or territory not supported (unsupported_country_region_territory)" };
    assert.equal(parseTurnError(regionErr).tone, "danger");
    assert.equal(isRetryableTurnError(regionErr), false);
    const networkErr = { message: "stream disconnected before completion: connection reset by peer" };
    assert.equal(parseTurnError(networkErr).tone, "danger");
    assert.equal(isRetryableTurnError(networkErr), false);
    const model404 = { statusCode: 404, message: "model: claude-sonnet-4-99" };
    assert.equal(parseTurnError(model404).tone, "danger");
    assert.equal(isRetryableTurnError(model404), false);
    const context400 = { statusCode: 400, codexErrorInfo: "contextWindowExceeded", message: "Your input exceeds the context window limit." };
    assert.equal(parseTurnError(context400).tone, "danger");
    assert.equal(isRetryableTurnError(context400), false);
    const claudeLimit = { source: "claude", message: "You've hit your limit · resets 11pm (Asia/Shanghai)" };
    assert.equal(parseTurnError(claudeLimit).tone, "warning");
    assert.equal(isRetryableTurnError(claudeLimit), false, "非 Codex 可重试白名单文案不开放 Codex 原位重试");
    const nestedBilling429 = { statusCode: 429, message: JSON.stringify({ error: { type: "insufficient_quota", message: "You exceeded your current quota." } }) };
    assert.equal(parseTurnError(nestedBilling429).tone, "danger");
    assert.equal(isRetryableTurnError(nestedBilling429), false, "JSON 壳内 insufficient_quota 即使带 429 也不允许原位重试");
    // 本地隔离码 424（下游 CLI 未登录）不得作为上游 HTTP 错误码前缀展示，但仍须归 danger 且不可重试
    const backendAuth424 = { code: 424, statusCode: 424, backendAuthRequired: true, message: "No browser is available here" };
    const parsed424 = parseTurnError(backendAuth424);
    assert.equal(parsed424.httpCode, null, "本地隔离码 424 绝不能当作真实上游 HTTP 前缀展示");
    assert.equal(parsed424.tone, "danger");
    assert.equal(isRetryableTurnError(backendAuth424), false);
    const backendAuthWithRateWord = { statusCode: 424, backendAuthRequired: true, statusCodeSource: "localFallback", message: "Please sign in (quota limit)" };
    assert.equal(parseTurnError(backendAuthWithRateWord).tone, "danger", "backendAuthRequired 即使含限流词也必须归 danger");
    assert.equal(isRetryableTurnError(backendAuthWithRateWord), false);
    // XSS 防护：javascript: 协议与 HTML 标签不得被解析为链接或标签
    const xssNode = elementMock();
    appendLinkedText(xssNode, "<img src=x onerror=1> javascript:alert(1) https://example.com/a");
    const links = findNodes(xssNode, n => n.tagName === "A");
    assert.equal(links.length, 1);
    assert.equal(links[0].href, "https://example.com/a");
  });
});


test("Codex 重试链收敛：续跑中/成功隐藏前置错误，连续失败折叠为最新 1 条，Claude/AGY 不参与折叠", () => {
  const err429 = { statusCode: 429, codexErrorInfo: "usageLimitExceeded", message: "usage limit" };
  // 场景 A：第 1 轮 429 失败 -> 第 2 轮空输入续跑运行中 -> 隐藏第 1 轮错误，第 2 轮标记为 continuation
  const runningChain = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "inProgress", items: [] },
  ], "codex");
  assert.equal(runningChain.suppressedErrorTurnIds.has("t1"), true);
  assert.equal(runningChain.continuationTurnIds.has("t2"), true);
  assert.equal(runningChain.hiddenTurnIds.size, 0, "原始包含用户消息的 t1 轮次不能整体隐藏");

  // 场景 B：连续 2 次空输入重试失败 -> 只展示最新 t3 的 1 条错误，t1 隐藏错误，纯空壳 t2 整体折叠
  const repeatFailChain = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "failed", error: err429, items: [] },
    { id: "t3", status: "failed", error: err429, items: [] },
  ], "codex");
  assert.equal(repeatFailChain.suppressedErrorTurnIds.has("t1"), true);
  assert.equal(repeatFailChain.suppressedErrorTurnIds.has("t2"), true);
  assert.equal(repeatFailChain.hiddenTurnIds.has("t2"), true, "连续失败的中间空输入轮次应整体折叠");
  assert.equal(repeatFailChain.suppressedErrorTurnIds.has("t3"), false, "最新失败轮次必须展示");

  // 非 Codex 不触发重试链折叠
  const claudeChain = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "completed", items: [] },
  ], "claude");
  assert.equal(claudeChain.suppressedErrorTurnIds.size, 0);

  // 审查回归 1：续跑刚启动就被中断且无正文/新错误，不得隐藏前置 429 错误
  const interruptedRetry = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "interrupted", items: [] },
  ], "codex");
  assert.equal(interruptedRetry.suppressedErrorTurnIds.size, 0);

  // 审查回归 2：独立压缩轮次或未完整加载的摘要轮次（itemsComplete: false）不得误触发重试链收敛
  const compactionAfterFail = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "completed", items: [{ id: "c1", type: "contextCompaction" }] },
  ], "codex");
  assert.equal(compactionAfterFail.suppressedErrorTurnIds.size, 0);
  const incompleteNext = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "completed", itemsComplete: false, items: [] },
  ], "codex");
  assert.equal(incompleteNext.suppressedErrorTurnIds.size, 0);

  // 审查回归 3：用户刚发送新消息（存在 remoteSentDisplayOnly 占位）时，先到达的空 turn/started 不应误隐藏前置 429
  const newSendRace = computeRetryChainState([
    { id: "t1", status: "failed", error: err429, items: [{ id: "u1", type: "userMessage" }] },
    { id: "t2", status: "inProgress", items: [] },
    { id: "pending-send", remoteSentDisplayOnly: true, items: [{ id: "u2", type: "userMessage" }] },
  ], "codex");
  assert.equal(newSendRace.suppressedErrorTurnIds.size, 0);
});


test("代码审查回归：URL 尾标点与平衡括号、多层嵌套 JSON、色调优先级、AGY 负码与重复消息过滤", async () => {
  withMockDom(() => {
    // 1) 末尾独立 URL 不丢弃尾随句号，Wikipedia 平衡括号链接完整保留，括号包裹 URL 保持行内，裸 https:// 不建链
    const tailDot = elementMock();
    appendLinkedText(tailDot, "See https://en.wikipedia.org/wiki/Foo_(bar).");
    const tailDotLinks = findNodes(tailDot, n => n.tagName === "A");
    assert.equal(tailDotLinks.length, 1);
    assert.equal(tailDotLinks[0].href, "https://en.wikipedia.org/wiki/Foo_(bar)");
    assert.equal(collectText(tailDot), "Seehttps://en.wikipedia.org/wiki/Foo_(bar).", "末尾句号必须完整保留");
    assert.equal(findNodes(tailDot, n => n.className?.includes("turn-error-tail-link-wrap")).length, 1);

    const parenWrapped = elementMock();
    appendLinkedText(parenWrapped, "Details (https://example.com/docs).");
    const parenLinks = findNodes(parenWrapped, n => n.tagName === "A");
    assert.equal(parenLinks.length, 1);
    assert.equal(parenLinks[0].href, "https://example.com/docs");
    assert.equal(findNodes(parenWrapped, n => n.className?.includes("turn-error-tail-link")).length, 0, "括号包裹链接应保持行内");
    assert.equal(collectText(parenWrapped), "Details (https://example.com/docs).");

    const bareScheme = elementMock();
    appendLinkedText(bareScheme, "Invalid https:// only");
    assert.equal(findNodes(bareScheme, n => n.tagName === "A").length, 0, "裸 https:// 不得生成链接");

    // 2) 多层嵌套 JSON + 空字符串 error.message 回退 + 可选冒号 API Error: 429: {...}
    const nested = parseTurnError({
      message: `API Error: 429: ${JSON.stringify({
        error: { message: "", type: "rate_limit_error" },
        message: JSON.stringify({ error: { message: "Nested limit reached" } })
      })}`
    });
    assert.equal(nested.httpCode, 429);
    assert.equal(nested.message, "Nested limit reached");

    // 3) 色调优先级与 429+insufficient_quota：403 优先 danger，余额不足 429 归 danger 且不可重试
    const forbiddenOverloaded = { statusCode: 403, message: "Forbidden: server temporarily overloaded for this region" };
    assert.equal(parseTurnError(forbiddenOverloaded).tone, "danger");
    assert.equal(isRetryableTurnError(forbiddenOverloaded), false);
    const billing429 = { statusCode: 429, message: "You exceeded your current quota (insufficient_quota)" };
    assert.equal(parseTurnError(billing429).tone, "danger");
    assert.equal(isRetryableTurnError(billing429), false);

    // 4) AGY 任意负 JSON-RPC 码（如 -32000）与场景 04b localFallback 不得伪造上游错误码前缀
    const agyAuth = parseTurnError({ source: "antigravity", code: -32000, statusCode: 401, nativeMessage: "Authentication required" });
    assert.equal(agyAuth.displayCode, "", "AGY 负 JSON-RPC 码本地映射的 401 不得伪造上游前缀");
    assert.equal(agyAuth.tone, "danger");
    const inline04b = parseTurnError({ source: "codex", statusCode: 503, statusCodeSource: "localFallback", message: "进程已退出" });
    assert.equal(inline04b.displayCode, "", "场景 04b 本地兜底 503 不得伪造上游前缀");
    assert.equal(inline04b.tone, "danger");

    // 5) 过程错误去重 additionalDetails 并在同签名下复用原 DOM 节点；普通过程错误归 tone-danger
    const act1 = renderActivityErrorItem({ message: "Boom", additionalDetails: "Detail A" });
    assert.equal(act1.className, "activity-error-details tone-danger");
    const act2 = renderActivityErrorItem({ message: "Boom", additionalDetails: "Detail A" }, act1);
    assert.equal(act2, act1, "同签名过程错误应复用原 DOM 节点");
    const dedupAct = renderActivityErrorItem({ source: "antigravity", nativeMessage: "Boom", nativeDetails: ["Detail A"], additionalDetails: "Detail A" });
    assert.equal(findNodes(dedupAct, n => n.className === "activity-error-detail-line").length, 1, "重复扩展详情应去重");
  });

  // 6) AGY 尾部重复错误 agentMessage 被跳过时，前序真实回复与 edited-files-card 仍须正常保留
  const dupText = "RESOURCE_EXHAUSTED: Weekly quota exhausted.";
  const turn = {
    id: "agy-partial-then-error",
    status: "failed",
    items: [
      { id: "real-reply", type: "agentMessage", text: "前半段真实回复", phase: "final_answer" },
      { id: "dup-err", type: "agentMessage", text: dupText },
    ],
    error: { source: "antigravity", nativeMessage: dupText },
  };
  const h = await createExecutionFeedbackHarness(turn);
  const renderedAgents = [];
  let editedRendered = 0;
  h.context.renderItem = item => {
    if (item.type === "agentMessage") renderedAgents.push(item.id);
    return { dataset: {}, textContent: item.text || "" };
  };
  h.context.renderEditedFiles = () => {
    editedRendered++;
    return { dataset: {}, textContent: "edited" };
  };
  h.render();
  assert.deepEqual(renderedAgents, ["real-reply"], "跳过尾部重复 AGY 错误后仍须保留前序真实回复");
  assert.equal(editedRendered, 1, "前序真实 finalIndex 不应丢失，edited-files-card 正常渲染");
});


test("AGY 原生正文已包含相同提示时不再作为普通助手回复重复渲染，统一以轮次无边框错误展示", async () => {
  const original = "Quota exhausted · resets 2:40pm (America/Los_Angeles)";
  const turn = {
    id: "agy-turn-fixture",
    status: "failed",
    items: [{ id: "native-reply", type: "agentMessage", text: original, phase: "final_answer" }],
    error: { source: "antigravity", nativeMessage: original },
  };
  const h = await createExecutionFeedbackHarness(turn);
  const renderedAgents = [];
  const notices = [];
  h.context.renderItem = item => {
    renderedAgents.push(item.id);
    return { dataset: {}, textContent: item.text || "" };
  };
  h.context.renderTurnErrorNotice = (_error, options = {}) => {
    notices.push(Array.from(options.nativeTexts || []));
    return { dataset: {} };
  };
  h.render();
  assert.deepEqual(renderedAgents, [], "与 AGY turn.error 相同的 agentMessage 不再按普通回复渲染");
  assert.deepEqual(notices, [[original]], "统一在轮次尾部渲染一份无边框错误");
  turn.error.nativeDetails = ["  Additional native details\r\n"];
  h.render();
  assert.deepEqual(notices[1], [original, "  Additional native details\r\n"], "合并去重后的扩展详情一并展示");
  turn.items[0].text = "本轮已执行的部分输出";
  h.render();
  assert.deepEqual(renderedAgents, ["native-reply"], "不同的正常部分输出必须保留");
  assert.deepEqual(notices[2], [original, "  Additional native details\r\n"]);
});


test("AGY 历史错误按紧凑无边框过程记录展示，不改变整轮终态且保留先后顺序", async () => {
  const raw = " \tQuota exceeded\r\n(America/Los_Angeles)  ";
  for (const afterReply of [false, true]) {
    const record = {
      id: "native-error", type: "error", source: "antigravity",
      message: raw, nativeMessage: raw, recordedAtMs: 2000,
    };
    const reply = { id: "reply", type: "agentMessage", text: "随后恢复的回复" };
    const turn = {
      id: "agy-local-turn", status: "completed", turnCompletedAtMs: 9000,
      items: afterReply ? [reply, record] : [record, reply],
    };
    const h = await createExecutionFeedbackHarness(turn);
    const itemNodes = [];
    h.context.renderItem = item => {
      if (item.type === "error") {
        const row = renderActivityErrorItem(item);
        itemNodes.push(row);
        return row;
      }
      return { dataset: {}, children: [], textContent: item.text || "" };
    };
    h.context.renderActivity = (value, work, _running, _collapsible, render) => ({
      dataset: { activityKey: value.id },
      children: work.map(item => render(item, true)),
      textContent: "",
    });
    h.render();
    assert.equal(itemNodes.length, 1);
    assert.equal(itemNodes[0].className, "activity-error-row tone-warning");
    assert.equal(collectText(itemNodes[0]), raw);
    assert.equal(turn.error, undefined);
    assert.equal(turn.status, "completed", "展示历史过程记录不得更改整轮结果");
    const visible = collectText(h.root);
    assert.equal(visible.indexOf(raw) > visible.indexOf(reply.text), afterReply, "过程错误必须保留原始先后顺序");
  }
});


test("最终助手回复后的尾部报错独占主会话流一行以红字呈现，不降级前序回复、不并入折叠活动且与 turn.error 去重", async () => {
  const errMsg = "FAILED_PRECONDITION (code 400): User location is not supported for the API use.";
  const replyText = "第 1 轮后端与前端双路对抗审查 subagent 已并行启动，等待审查结果返回。";
  const turn = {
    id: "agy-turn-trailing-error",
    status: "completed",
    turnStartedAtMs: 1_000,
    turnCompletedAtMs: 460_000,
    items: [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "启动多轮subagent" }] },
      { id: "t1", type: "reasoning", status: "completed", content: ["分析中"] },
      { id: "m1", type: "agentMessage", status: "completed", text: replyText },
      { id: "agy-error-4", type: "error", source: "antigravity", message: errMsg, nativeMessage: errMsg },
    ],
  };
  const h = await createExecutionFeedbackHarness(turn);
  h.context.reasoningPreviewText = item => item.content?.[0] || "";
  const renderedInActivity = [];
  const renderedTopLevel = [];
  h.context.renderItem = (item, _prev, inActivity) => {
    if (item.type === "error") {
      const row = renderActivityErrorItem(item);
      (inActivity ? renderedInActivity : renderedTopLevel).push({ id: item.id, className: row.className });
      return row;
    }
    const node = { dataset: {}, children: [], textContent: item.text || item.type };
    (inActivity ? renderedInActivity : renderedTopLevel).push({ id: item.id, className: item.type });
    return node;
  };
  h.context.renderActivity = (value, work, _running, collapsible, render) => {
    h.activities.push({ id: value.id, collapsible, work: Array.from(work, item => item.id) });
    return {
      dataset: { activityKey: value.id },
      children: work.map(item => render(item, true)),
      textContent: "",
    };
  };
  h.render();
  assert.equal(h.activities.length, 1);
  assert.equal(h.activities[0].collapsible, true, "前序思考/工具仍须保持可折叠活动摘要");
  assert.deepEqual(h.activities[0].work, ["t1"], "尾部 error 不得并入前置折叠活动抽屉");
  assert.deepEqual(renderedTopLevel.map(entry => entry.id), ["u1", "m1", "agy-error-4"], "尾部报错必须紧随最终回复在主会话流独占一行渲染");
  assert.equal(renderedTopLevel[2].className, "activity-error-row tone-danger", "400 地区限制错误必须归 danger 红色报错行");
  const visible = collectText(h.root);
  assert.ok(visible.indexOf(errMsg) > visible.indexOf(replyText), "报错必须出现在助手回复之后");

  // 当同轮同时存在原文一致的 Antigravity turn.error 时，自动跳过重复的 agy-error-* 项避免双份报错，
  // 同时复用并保留真实回复 m1，不再在 DOM 中渲染两份相同报错。
  turn.error = { source: "antigravity", nativeMessage: errMsg };
  const notices = [];
  h.context.renderTurnErrorNotice = (_error, options = {}) => {
    notices.push(Array.from(options.nativeTexts || []));
    return { dataset: { key: "turn-error-notice" }, children: [], textContent: errMsg };
  };
  h.render();
  const dedupKeys = Array.from(h.root.children[0].children, node => node.dataset?.key || node.dataset?.activityKey);
  assert.deepEqual(
    dedupKeys,
    ["agy-turn-trailing-error:u1", "agy-turn-trailing-error", "agy-turn-trailing-error:m1", "turn-error-notice"],
    "与 turn.error 原文一致的 agy-error-* 必须自动去重，保留 u1、折叠活动与 m1 并在尾部仅展示一份 turn-error-notice"
  );
  assert.deepEqual(notices, [[errMsg]]);

  const sheet = loadHarnessCss();
  assert.equal(sheet.hasDeclaration(".turn > .activity-error-row.tone-danger", "color", /^var\(--danger-text,\s*var\(--danger\)\)$/), true);
  assert.equal(sheet.hasDeclaration(".turn > .activity-error-row.tone-warning", "color", /^var\(--warning-text,\s*var\(--warning\)\)$/), true);
});


test("会话报错双级语义直染（方案 A）：样式与正文区分，且 --danger-text 与 --warning-text 满足 4.5:1 对比度", async () => {
  const sheet = loadHarnessCss();
  const dangerVar = /^var\(--danger-text,\s*var\(--danger\)\)$/;
  const warningVar = /^var\(--warning-text,\s*var\(--warning\)\)$/;
  const dangerTextProp = sheet.getProperties("--danger-text")[0];
  assert.ok(dangerTextProp, "必须声明 @property --danger-text");
  assert.equal(dangerTextProp.declarations.get("syntax"), '"<color>"');
  assert.equal(dangerTextProp.declarations.get("inherits"), "true");
  assert.equal(dangerTextProp.declarations.get("initial-value"), "#b42318");

  assert.equal(sheet.hasDeclaration(".turn-error-text", "color", dangerVar), true);
  assert.equal(sheet.hasDeclaration(".turn-error-notice.tone-warning", "color", warningVar), true);
  assert.equal(sheet.hasDeclaration(".turn-error-notice.tone-warning .turn-error-text", "color", warningVar), true);
  assert.equal(sheet.hasDeclaration(".turn-error-notice.tone-danger", "color", dangerVar), true);
  assert.equal(sheet.hasDeclaration(".turn-error-notice.tone-danger .turn-error-text", "color", dangerVar), true);

  // 同名 color 属性回退链：纯色语义变量在前，color-mix 降阶色在后
  const subdetailColors = sheet.getDeclarationValues(".turn-error-notice.tone-warning .turn-error-subdetail", "color");
  assert.ok(
    subdetailColors.length >= 2
      && warningVar.test(subdetailColors[0])
      && /^color-mix\(in srgb,\s*var\(--warning-text,\s*var\(--warning\)\) 76%,\s*var\(--muted\)\)$/.test(subdetailColors.at(-1))
  );
  for (const sel of [".activity-error-row.tone-warning", ".activity-error-details.tone-warning"]) {
    const colors = sheet.getDeclarationValues(sel, "color");
    assert.ok(
      colors.length >= 2
        && warningVar.test(colors[0])
        && /^color-mix\(in srgb,\s*var\(--warning-text,\s*var\(--warning\)\) 86%,\s*var\(--muted\)\)$/.test(colors.at(-1))
    );
  }
  for (const sel of [".activity-error-row.tone-danger", ".activity-error-details.tone-danger"]) {
    const colors = sheet.getDeclarationValues(sel, "color");
    assert.ok(
      colors.length >= 2
        && dangerVar.test(colors[0])
        && /^color-mix\(in srgb,\s*var\(--danger-text,\s*var\(--danger\)\) 86%,\s*var\(--muted\)\)$/.test(colors.at(-1))
    );
  }
  assert.equal(sheet.hasAnyDeclaration(".activity-error-summary:hover", "color", "var(--text)"), false, "过程错误悬停不得退回正常正文颜色");

  // 图标与折叠箭头槽位须按首行行高 1lh（回退 1.65em / 1.55em / 1.5em）垂直居中，不得硬编码 margin-top
  assert.equal(sheet.hasDeclaration(".turn-error-icon", "flex", "0 0 16px"), true, "终态错误图标容器须按首行行高 1lh（回退 1.65em）垂直居中，不得硬编码 margin-top");
  assert.equal(sheet.hasDeclaration(".turn-error-icon", "width", "16px"), true);
  assert.deepEqual(sheet.getDeclarationValues(".turn-error-icon", "height"), ["1.65em", "1lh"], "终态错误图标容器须按首行行高 1lh（回退 1.65em）垂直居中，不得硬编码 margin-top");
  assert.equal(sheet.hasDeclaration(".turn-error-icon", "display", "inline-flex"), true);
  assert.equal(sheet.hasDeclaration(".turn-error-icon", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".turn-error-icon", "justify-content", "center"), true);

  assert.equal(sheet.hasDeclaration(".activity-error-icon", "flex", "0 0 14px"), true, "过程错误图标容器须按首行行高 1lh（回退 1.55em）垂直居中，不得硬编码 margin-top");
  assert.equal(sheet.hasDeclaration(".activity-error-icon", "width", "14px"), true);
  assert.deepEqual(sheet.getDeclarationValues(".activity-error-icon", "height"), ["1.55em", "1lh"], "过程错误图标容器须按首行行高 1lh（回退 1.55em）垂直居中，不得硬编码 margin-top");
  assert.equal(sheet.hasDeclaration(".activity-error-icon", "display", "inline-flex"), true);
  assert.equal(sheet.hasDeclaration(".activity-error-icon", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".activity-error-icon", "justify-content", "center"), true);

  for (const sel of [
    ".turn > .activity-error-row > .activity-error-icon",
    ".turn > .activity-error-details > .activity-error-summary > .activity-error-icon",
  ]) {
    assert.equal(sheet.hasDeclaration(sel, "flex", "0 0 16px"), true, "主会话流顶层过程错误图标容器须按首行行高 1lh（回退 1.65em）垂直居中");
    assert.equal(sheet.hasDeclaration(sel, "width", "16px"), true);
    assert.deepEqual(sheet.getDeclarationValues(sel, "height"), ["1.65em", "1lh"], "主会话流顶层过程错误图标容器须按首行行高 1lh（回退 1.65em）垂直居中");
  }

  assert.equal(sheet.hasDeclaration(".activity-error-chevron", "flex", "0 0 12px"), true, "过程错误折叠箭头槽位容器须按首行行高 1lh（回退 1.55em）垂直居中，不得在图标本体设 margin-top");
  assert.equal(sheet.hasDeclaration(".activity-error-chevron", "width", "12px"), true);
  assert.deepEqual(sheet.getDeclarationValues(".activity-error-chevron", "height"), ["1.55em", "1lh"], "过程错误折叠箭头槽位容器须按首行行高 1lh（回退 1.55em）垂直居中，不得在图标本体设 margin-top");
  assert.equal(sheet.hasDeclaration(".activity-error-chevron", "display", "inline-flex"), true);
  assert.equal(sheet.hasDeclaration(".activity-error-chevron", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".activity-error-chevron", "justify-content", "center"), true);

  assert.deepEqual(
    sheet.getDeclarationValues(".turn > .activity-error-details > .activity-error-summary > .activity-error-chevron", "height"),
    ["1.65em", "1lh"],
    "主会话流顶层可展开过程错误折叠箭头槽位须按 1.65 行高居中"
  );
  assert.equal(sheet.hasDeclaration(".activity-error-summary:hover > .activity-error-chevron > .reconnecting-chevron", "opacity", "1"), true, "过程错误折叠箭头悬停须作用于槽位内图标");
  assert.equal(sheet.hasDeclaration(".activity-error-details[open] > summary > .activity-error-chevron > .reconnecting-chevron", "transform", "rotate(0deg)"), true, "过程错误折叠箭头展开旋转须作用于槽位内图标");
  assert.equal(sheet.hasDeclaration(".turn-error-retry-inline", "vertical-align", "middle"), true, "终态错误内联重试按钮须使用 vertical-align:middle 避免基线撑高首行导致左侧图标错位");
  for (const sel of [".turn-error-icon", ".activity-error-icon", ".activity-error-chevron", ".fork-source-icon"]) {
    assert.equal(sheet.hasAnyDeclaration(sel, "margin-top"), false, "错误与继续自聊天图标槽位容器不得使用固定 margin-top 硬编码偏移");
  }

  assert.equal(sheet.hasDeclaration(".tool-state", "display", "inline-flex"), true, "过程明细状态符须在 14px 槽位内水平垂直居中");
  assert.equal(sheet.hasDeclaration(".tool-state", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".tool-state", "justify-content", "center"), true);
  assert.equal(sheet.hasDeclaration(".tool-state", "width", "14px"), true);
  assert.equal(sheet.hasDeclaration(".tool-state", "height", "14px"), true);
  assert.equal(sheet.hasDeclaration(".tool-state", "flex", "0 0 14px"), true);
  assert.equal(sheet.hasDeclaration(".tool-state", "line-height", "1"), true);
  assert.equal(sheet.hasDeclaration(".tool-state", "text-align", "center"), true);

  assert.equal(sheet.hasDeclaration(".command-group-panel > .tool-item > summary", "line-height", "1.45"), true, "展开过程明细行须使用无单位行高 1.45 适配全字号");
  const detailLeadIconSel = ".command-group-panel > .tool-item > summary > .ui-icon:not(.tool-chevron):not(.command-chevron)";
  assert.equal(sheet.hasDeclaration(detailLeadIconSel, "width", "14px"), true, "展开过程明细前置图标须限定排除折叠箭头并固定 14px 正方形槽位");
  assert.equal(sheet.hasDeclaration(detailLeadIconSel, "height", "14px"), true);
  assert.equal(sheet.hasDeclaration(detailLeadIconSel, "flex", "0 0 14px"), true);

  assert.equal(sheet.hasDeclaration(".tool-state.is-active > svg", "width", "12px"), true, "展开过程明细进行中采用 12px 同源微缩星轨彗星并在 14px 左槽中居中");
  assert.equal(sheet.hasDeclaration(".tool-state.is-active > svg", "height", "12px"), true);
  assert.equal(sheet.hasDeclaration(".tool-state.is-active > svg", "overflow", "visible"), true);

  assert.equal(sheet.hasDeclaration(".command-item > summary > .command-chevron", "width", "12px"), true, "命令折叠箭头须锁定 12px 正方形尺寸");
  assert.equal(sheet.hasDeclaration(".command-item > summary > .command-chevron", "height", "12px"), true);
  assert.equal(sheet.hasDeclaration(".command-item > summary > .command-chevron", "flex", "0 0 12px"), true);

  assert.equal(sheet.hasDeclaration(".fork-source", "display", "flex"), true, "继续自聊天入口折行时须顶对齐首行");
  assert.equal(sheet.hasDeclaration(".fork-source", "align-items", "flex-start"), true);
  assert.equal(sheet.hasDeclaration(".fork-source", "gap", "6px"), true);
  assert.equal(sheet.hasDeclaration(".fork-source", "line-height", "1.5"), true);
  assert.equal(sheet.hasDeclaration(".fork-source", "text-align", "left"), true);

  assert.equal(sheet.hasDeclaration(".fork-source-icon", "display", "inline-flex"), true, "继续自聊天左侧图标槽位须按首行行高 1lh（回退 1.5em）垂直居中");
  assert.equal(sheet.hasDeclaration(".fork-source-icon", "align-items", "center"), true);
  assert.equal(sheet.hasDeclaration(".fork-source-icon", "justify-content", "center"), true);
  assert.equal(sheet.hasDeclaration(".fork-source-icon", "flex", "0 0 16px"), true);
  assert.equal(sheet.hasDeclaration(".fork-source-icon", "width", "16px"), true);
  assert.deepEqual(sheet.getDeclarationValues(".fork-source-icon", "height"), ["1.5em", "1lh"], "继续自聊天左侧图标槽位须按首行行高 1lh（回退 1.5em）垂直居中");

  assert.equal(sheet.hasDeclaration(".fork-source-icon > .ui-icon", "width", "16px"), true, "继续自聊天左侧 .ui-icon 仅保留 16px 图形尺寸");
  assert.equal(sheet.hasDeclaration(".fork-source-icon > .ui-icon", "height", "16px"), true);
  assert.equal(sheet.hasDeclaration(".fork-source-label", "min-width", "0"), true, "继续自聊天标题容器须设 min-width:0 避免长无空格标题溢出");
  for (const sel of [".fork-source > .ui-icon", ".reconnecting-chevron"]) {
    assert.equal(sheet.hasAnyDeclaration(sel, "margin-top"), false, "继续自聊天与过程错误折叠图标本体均不得使用 margin-top 承担布局职责");
  }

  await withHarnessMocks(
    {
      "diagnostics.js": { recordDiagnostic: noop },
      "platform.js": { isAndroidContainer: () => false },
    },
    async loader => {
      const themeFiles = await loader.importModule("features/appearance/theme-files.js");
      const themeApi = await loader.importModule("features/appearance/theme.js");
      const themeManifest = JSON.parse(await readHarnessAsset("themes/index.json"));
      const themeDocs = await Promise.all(
        (themeManifest.themes || []).map(async entry => {
          const file = typeof entry === "string" ? entry : entry.file;
          return JSON.parse(await readHarnessAsset(`themes/${file}`));
        })
      );
      themeFiles.registerAppearanceThemes(themeDocs, {
        defaultTheme: themeManifest.defaultTheme,
        replaceBuiltins: true,
        source: "builtin",
      });
      const cases = [
        ...Object.entries(themeApi.appearanceThemes).flatMap(([name, preset]) =>
          ["light", "dark"].map(mode => ({ label: `${name}/${mode}`, mode, palette: preset.colors[mode] }))
        ),
        { label: "custom-warm-light", mode: "light", palette: { background: "#f5e6d8", foreground: "#2c1f14", accent: "#0078d4", contrast: 45 } },
        { label: "custom-slate-dark", mode: "dark", palette: { background: "#2a313c", foreground: "#dde4ee", accent: "#60a5fa", contrast: 60 } },
      ];
      for (const { label, mode, palette } of cases) {
        const colors = themeApi.appearanceThemeColors(mode, palette);
        const dangerRatio = themeApi.appearanceContrastRatio(colors["danger-text"], palette.background);
        const warningRatio = themeApi.appearanceContrastRatio(colors["warning-text"], palette.background);
        assert.ok(dangerRatio >= 4.5, `${label} 下 --danger-text (${colors["danger-text"]}) 对比度应 >= 4.5:1，实测 ${dangerRatio.toFixed(2)}`);
        assert.ok(warningRatio >= 4.5, `${label} 下 --warning-text (${colors["warning-text"]}) 对比度应 >= 4.5:1，实测 ${warningRatio.toFixed(2)}`);
      }
    }
  );
});


test("Codex turn/completed 通过真实事件入口纠正引导位置", async () => {
  const h = await createSingleSourcePaneHarness({
    selectedId: "main",
    thread: { id: "main", status: { type: "active" } },
  });
  const turn = { id: "turn", status: "inProgress", items: [] };
  h.state.turns.set(turn.id, turn);
  h.confirmSendDisplay(
    { threadId: "main", clientUserMessageId: "guide", prompt: "引导" },
    { ok: true, threadId: "main", turnId: turn.id },
    { steering: true }
  );
  const preview = [...h.sentMessageDisplays.values()][0].item;
  const native = { id: "native", type: "userMessage", clientId: "guide", content: preview.content };
  const reply = { id: "reply", type: "agentMessage", text: "回复", phase: "final_answer" };
  turn.items = [reply, preview];
  h.receive({
    method: "turn/completed",
    params: { threadId: "main", turn: { id: turn.id, status: "completed", items: [native, reply] } },
  });
  assert.deepEqual(Array.from(h.withSentMessageDisplays()[0].items, item => item.id), ["native", "reply"]);
  assert.equal(h.outcomes[0][2].unread, false, "当前会话跟随最新消息时不产生未读");
  assert.equal(h.markReads.length, 1, "当前会话完成后提交已读");
  h.state.followMessages = false;
  h.receive({
    method: "turn/completed",
    params: { threadId: "main", turn: { id: "turn-2", status: "completed", items: [] } },
  });
  assert.equal(h.outcomes[1][2].unread, true, "阅读旧历史时新回复保留未读");
  h.receive({
    method: "error",
    params: {
      threadId: "main",
      turnId: "turn-3",
      willRetry: false,
      error: { statusCode: 429, message: "upstream rate limit" },
    },
  });
  assert.equal(h.state.turns.get("turn-3").status, "failed", "终态429错误必须结束当前轮次");
  assert.equal(h.state.turns.get("turn-3").error.statusCode, 429, "终态错误保留状态码");
  for (const attempt of [1, 2, 3]) {
    h.receive({
      method: "error",
      params: {
        threadId: "main",
        turnId: "turn-reconnect",
        willRetry: true,
        error: { message: `Reconnecting... ${attempt}/5` },
      },
    });
  }
  const retryTurn = h.state.turns.get("turn-reconnect");
  assert.equal(retryTurn.items.length, 1, "同一轮重连次数不能生成多个正文条目");
  assert.equal(retryTurn.items[0].id, "native-retry-turn-reconnect");
  assert.equal(retryTurn.items[0].message, "Reconnecting... 3/5", "重连条目应原位更新到最新次数");
});


test("侧边 turn/completed 与主会话共用可见跟随未读规则", async () => {
  const h = await createSingleSourcePaneHarness({
    selectedId: "side",
    thread: { id: "side", viewKind: "side", hasUnreadTurn: false, status: { type: "active" } },
    relatedSessionView: { kind: "side" },
    docHidden: false,
    sidePanelVisible: true,
  });
  h.receive({
    method: "turn/completed",
    params: { threadId: "side", turn: { id: "side-turn", status: "completed", items: [] } },
  });
  assert.equal(h.outcomes[0][2].unread, false, "可见且跟随最新消息的侧边完成轮次不产生未读");
  assert.equal(h.markReads.length, 1, "侧边完成后沿用主会话已读回执");
  assert.equal(h.state.thread.hasUnreadTurn, false);
  assert.equal(h.sidebarRenders.length, 1, "侧边状态立即同步到外层标签");

  h.state.followMessages = false;
  h.receive({
    method: "turn/completed",
    params: { threadId: "side", turn: { id: "side-turn-2", status: "completed", items: [] } },
  });
  assert.equal(h.outcomes[1][2].unread, true, "侧边滚离底部后保留未读");
  assert.equal(h.state.thread.hasUnreadTurn, true);
  h.setApplySidebarReadState(() => false);
  const beforeRead = h.sidebarRenders.length;
  h.receive({
    method: "thread/readState/changed",
    params: { threadId: "side", readState: { firstUnread: null, revision: "read-1" } },
  });
  assert.equal(h.state.thread.hasUnreadTurn, false);
  assert.equal(h.sidebarRenders.length, beforeRead + 1, "其他端已读事件也立即同步侧边标签，不等待目录补读");
});


test("侧边标签未读状态尊重正文已读和审批优先级", () => {
  assert.equal(
    sessionStatusPresentation({ id: "side-a", hasUnreadTurn: false, priority: { attentionState: "unread" } }).state,
    "idle",
    "明确的正文已读不显示蓝点"
  );
  assert.equal(
    sessionStatusPresentation({ id: "side-a", hasUnreadTurn: true }).state,
    "unread",
    "正文未读保留蓝点"
  );
  assert.equal(
    sessionStatusPresentation({
      id: "side-a",
      hasUnreadTurn: true,
      requests: [{ method: "item/commandExecution/requestApproval" }],
    }).state,
    "approval",
    "等待期间审批优先显示，不覆盖真实正文未读记录"
  );
  assert.equal(
    sessionStatusPresentation({
      id: "side-a",
      hasUnreadTurn: false,
      requests: [{ method: "remote/requestUserInputAsync" }],
    }).state,
    "reply",
    "问答使用三点气泡，不制造正文未读蓝点"
  );
});


test("Claude 恢复后单独压缩的状态行始终位于已经完成的回复之后", async () => {
  const turn = {
    id: "restored",
    _nativeUserId: "native-restored",
    _nativeDone: true,
    status: "completed",
    durationMs: 59000,
    items: [
      { id: "input", type: "userMessage" },
      { id: "tool", type: "dynamicToolCall", status: "completed" },
      { id: "reply", type: "agentMessage", text: "压缩前已经完成的回复" },
    ],
  };
  const h = await createExecutionFeedbackHarness(turn);
  h.context.transcriptEventTypes.add("contextCompaction");
  for (const status of ["inProgress", "unknown", "completed", "failed", "interrupted"]) {
    turn.items[3] = {
      id: "compact",
      type: "contextCompaction",
      backend: "claude",
      source: "manual",
      remoteInlineEvent: true,
      remoteCompactionLifecycle: true,
      status,
      compactionAnchor: { afterItemId: "reply", afterTurn: true },
      completed: ["completed", "failed", "interrupted"].includes(status),
    };
    h.render();
    const order = Array.from(h.root.children[0].children, node => node.dataset.key || "activity");
    assert.deepEqual(
      order,
      ["restored:input", "activity", "restored:reply", "restored:compact"],
      `${status} 状态及重复重绘均须保留原生先后顺序，不能把旧回复挪到压缩提示后`
    );
  }
});


test("Claude 正文渲染按明确的轮末锚点放置压缩，不根据终态猜位置", async () => {
  const turn = {
    id: "render-fallback",
    _nativeUserId: "native-render-fallback",
    status: "completed",
    items: [
      { id: "input", type: "userMessage" },
      {
        id: "compact",
        type: "contextCompaction",
        backend: "claude",
        source: "manual",
        status: "completed",
        compactionAnchor: { afterItemId: "reply", afterTurn: true },
        completed: true,
        remoteInlineEvent: true,
        remoteCompactionLifecycle: true,
      },
      { id: "reply", type: "agentMessage", text: "已完成回复", phase: "final_answer" },
    ],
  };
  const h = await createExecutionFeedbackHarness(turn);
  h.context.transcriptEventTypes.add("contextCompaction");
  h.render();
  assert.deepEqual(
    Array.from(h.root.children[0].children, node => node.dataset.key || "activity"),
    ["render-fallback:input", "render-fallback:reply", "render-fallback:compact"]
  );
});


test("Claude 轮末压缩的所有状态始终位于文件卡片和任务清单之后", async () => {
  const turn = {
    id: "render-tail",
    _nativeUserId: "native-render-tail",
    status: "failed",
    plan: [{ step: "保留任务清单", status: "completed" }],
    items: [
      { id: "input", type: "userMessage" },
      { id: "reply", type: "agentMessage", text: "You've hit your 5-hour limit", phase: "final_answer" },
      {
        id: "compact",
        type: "contextCompaction",
        backend: "claude",
        source: "manual",
        status: "completed",
        compactionAnchor: { afterItemId: "reply", afterTurn: true },
        completed: true,
        remoteInlineEvent: true,
        remoteCompactionLifecycle: true,
      },
    ],
  };
  const h = await createExecutionFeedbackHarness(turn);
  const editedFiles = { dataset: { key: "edited-files" } };
  h.context.renderEditedFiles = () => editedFiles;
  h.context.transcriptEventTypes.add("contextCompaction");
  for (const status of ["inProgress", "unknown", "completed", "failed", "interrupted"]) {
    turn.items[2] = {
      ...turn.items[2],
      status,
      completed: ["completed", "failed", "interrupted"].includes(status),
    };
    h.render();
    const children = h.root.children[0].children;
    const compact = children.find(node => node.dataset.key === "render-tail:compact");
    const plan = children.find(node => node.dataset.planScope === "turn");
    assert.ok(compact && plan);
    assert.ok(children.indexOf(editedFiles) < children.indexOf(plan));
    assert.ok(children.indexOf(plan) < children.indexOf(compact), `${status} 均须保留同一位置`);
    assert.equal(plan.dataset.turnId, turn.id);
    assert.deepEqual(plan.plan, turn.plan);
  }
});


test("Claude 只显示最新会话级任务清单，不把第一轮快照重复渲染", async () => {
  const first = {
    id: "plan-first",
    _nativeUserId: "native-plan-first",
    status: "completed",
    plan: [{ step: "旧任务", status: "completed" }],
    items: [{ id: "input", type: "userMessage" }, { id: "reply", type: "agentMessage", text: "第一轮" }],
  };
  const second = {
    id: "plan-second",
    _nativeUserId: "native-plan-second",
    status: "completed",
    plan: [{ step: "新任务", status: "inProgress" }],
    items: [{ id: "input", type: "userMessage" }, { id: "reply", type: "agentMessage", text: "第二轮" }],
  };
  const h = await createExecutionFeedbackHarness([first, second]);
  h.render();
  assert.deepEqual(Array.from(h.root.children, node => node.dataset.planScope || "turn"), ["turn", "turn"]);
  assert.deepEqual(
    h.taskPlans.map(item => [item.turnId, item.plan, item.expansionId]),
    [[second.id, second.plan, "claude-session"]]
  );
  assert.equal(
    h.root.children[0].children.some(node => node.dataset.planScope === "claude-session"),
    false,
    "旧全局任务清单不能继续追加到会话末尾"
  );

  second.plan = [
    { step: "新任务", status: "completed" },
    { step: "收尾", status: "pending" },
  ];
  h.render();
  assert.deepEqual(
    h.taskPlans.map(item => [item.turnId, item.plan, item.expansionId]),
    [[second.id, second.plan, "claude-session"]]
  );

  second.plan = [];
  h.render();
  assert.deepEqual(h.taskPlans.map(item => item.turnId), [], "当前轮次明确清空后不能继续显示旧快照");
});


test("Claude 会话级快照只兼容到最新轮次，补齐旧页后各轮次快照分别显示", async () => {
  const turns = Array.from({ length: 12 }, (_, index) => ({
    id: `turn-${index}`,
    _nativeUserId: `native-${index}`,
    status: "completed",
    items: [{ id: `input-${index}`, type: "userMessage" }],
  }));
  turns[0].plan = [{ step: "较早轮次中的任务", status: "pending" }];
  const h = await createExecutionFeedbackHarness(turns.slice(-10));
  h.context.sessionPlan = [{ step: "会话最新任务", status: "inProgress" }];
  h.render();
  assert.deepEqual(
    h.taskPlans.map(item => [item.turnId, item.plan, item.expansionId]),
    [["turn-11", h.context.sessionPlan, "claude-session"]]
  );
  h.context.turns = new Map(turns.map(turn => [turn.id, turn]));
  h.render();
  assert.deepEqual(h.taskPlans.map(item => item.turnId), ["turn-11"], "加载旧页后仍只显示最新轮次的会话任务清单");
  assert.deepEqual(h.taskPlans.find(item => item.turnId === "turn-11").plan, h.context.sessionPlan);
  h.context.sessionPlan = [];
  h.render();
  assert.deepEqual(h.taskPlans.map(item => item.turnId), [], "最新会话快照明确为空时不能伪造任务清单");
  h.context.sessionPlan = null;
  h.context.turns = new Map([["codex-turn", {
    id: "codex-turn",
    status: "inProgress",
    plan: [{ step: "Codex 任务", status: "pending" }],
    items: [{ id: "input", type: "userMessage" }],
  }]]);
  h.render();
  assert.deepEqual(
    h.taskPlans.map(item => [item.turnId, item.plan]),
    [["codex-turn", h.context.turns.get("codex-turn").plan]]
  );
});


test("Antigravity 按轮次独立展示与更新任务清单，不顺延到后续轮次也不复用 Claude 会话级 sessionPlan", async () => {
  const agyId = "antigravity-00000000-0000-4000-8000-000000000001";
  const first = {
    id: "agy-turn-1", status: "completed",
    plan: [{ step: "第一轮步骤", status: "completed" }],
    items: [{ id: "u1", type: "userMessage" }, { id: "a1", type: "agentMessage", text: "完成第一轮" }],
  };
  const second = {
    id: "agy-turn-2", status: "completed",
    items: [{ id: "u2", type: "userMessage" }, { id: "a2", type: "agentMessage", text: "简单问答" }],
  };
  const third = {
    id: "agy-turn-3", status: "inProgress",
    items: [{ id: "u3", type: "userMessage" }],
  };
  const h = await createExecutionFeedbackHarness([first, second, third]);
  h.context.selectedId = agyId;
  h.context.thread = { id: agyId, backend: "antigravity", status: { type: "active" } };
  h.render();
  assert.deepEqual(
    h.taskPlans.map(item => [item.turnId, item.plan, item.expansionId]),
    [[first.id, first.plan, first.id]],
    "仅第一轮展示自己的任务清单，未更新计划的后续轮次不得继承前序清单"
  );

  // 实时 turn/plan/updated 只更新目标轮次 turn.plan，不得写入全局 sessionPlan
  const ev = await createSingleSourcePaneHarness({
    selectedId: agyId,
    thread: h.context.thread,
    turns: [first, second, third],
  });
  const thirdPlan = [{ step: "第三轮步骤", status: "inProgress" }];
  ev.receive({ method: "turn/plan/updated", params: { threadId: agyId, turnId: third.id, plan: thirdPlan } });
  assert.equal(ev.state.sessionPlan, null, "Antigravity 实时计划更新不得写入会话级 sessionPlan");
  assert.deepEqual(ev.state.turns.get(third.id).plan, thirdPlan);

  h.context.turns = ev.state.turns;
  h.render();
  assert.deepEqual(
    h.taskPlans.map(item => [item.turnId, item.plan, item.expansionId]),
    [
      [first.id, first.plan, first.id],
      [third.id, thirdPlan, third.id],
    ],
    "第三轮新计划与第一轮历史计划各自按轮次独立展示，互不覆盖"
  );

  // 缓存恢复：仅 Claude 恢复 cached.sessionPlan，Antigravity 忽略旧缓存中的 sessionPlan
  const cachedAgy = {
    turns: [first, second],
    transcriptEvents: [],
    historyCursor: null,
    followMessages: true,
    sessionPlan: [{ step: "旧缓存残留", status: "completed" }],
  };
  let hydratedSessionPlan = null;
  const doc = createMockDocument();
  await withHarnessMocks(
    {
      "markdown.js": {
        clearScrollShrinkBuffer: noop,
        noteScrollShrinkBaseline: () => null,
        settleScrollAfterContentChange: noop,
        stripGoalSentinelForDisplay: t => t,
      },
      "message-actions.js": { renderMessageActions: noop },
      "ui/clipboard.js": { copyText: asyncNoop },
      "ui/dom.js": createDomModule(doc),
      "ui/icons.js": createIconsMock(doc),
      "ui/notice.js": { notice: noop },
      "ui/scroll-follow.js": {
        attachDelegatedScrollFollow: noop,
        createAutoFollowScroller: () => ({ update: noop, dispose: noop }),
        getTrackedScrollState: () => null,
        initTrackedScroll: noop,
        isElementLayoutHidden: () => false,
        isElementLayoutVisible: () => true,
        isVerticalScrollbarPointerDown: () => false,
        markTrackedScrollHidden: noop,
        markTrackedScrollersHiddenIn: noop,
        nestedVerticalScrollCanConsume: () => false,
        restoreTrackedScrollPosition: noop,
        restoreTrackedScrollersIn: noop,
        setTrackedScrollFollow: noop,
        setTrackedScrollRestoring: noop,
        syncTrackedUserScroll: noop,
        withTrackedScrollUpdate: (_el, fn) => fn?.(),
      },
      "ui/state-block.js": { syncExclusiveEmptyStage: noop },
      "core/object-capabilities.js": { describeMessageObject: () => ({}) },
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        transcriptCache: { get: () => cachedAgy, takeView: () => null, put: noop, remove: noop },
      },
      "features/approval-state.js": createApprovalStateMock(),
      "features/composer/prompt-editor.js": createPromptEditorMock(),
      "features/composer/send-timing.js": createSendTimingMock(),
      "features/conversation/fork.js": { forkAvailable: () => false, forkThread: asyncNoop },
      "features/conversation/live-store.js": {
        clearLiveThreadStores: noop,
        cloneTurnShallow: t => (t ? { ...t } : t),
        cloneTurnsMap: list => new Map((Array.isArray(list) ? list : [...(list?.values?.() || [])]).map(t => [t.id, t])),
        currentLiveThreadLimit: () => 10,
        getLiveThreadStore: () => null,
        isFingerprintItemCompleted: () => false,
        isLiveStoreActive: () => false,
        liveThreadMatchesFingerprint: () => false,
        liveThreadStoreCount: () => 0,
        markLiveThreadStale: noop,
        preserveUnchangedHistoryItems: (_p, items) => items,
        pruneLiveThreadStores: noop,
        putLiveThreadStore: noop,
        removeLiveThreadStore: noop,
        takeLiveThreadView: () => null,
        touchLiveThreadStore: noop,
      },
      "features/conversation/stream-pacer.js": createStreamPacerMock(),
      "features/conversation/pending-state.js": {
        acceptedSendItem: () => null,
        confirmPendingSend: asyncNoop,
        pending: null,
        pendingSendRequest: null,
        reportMutationError: noop,
        sendNotDelivered: async () => false,
        setPending: noop,
        setPendingSendRequest: noop,
        validQueuedImageSources: () => true,
        validSkillSelection: () => true,
      },
      "features/conversation/selection-state.js": {
        relatedReturnTranscript: null,
        setRelatedReturnTranscript: noop,
        welcomeNode: null,
      },
      "features/messages/activity.js": { renderActivity: () => new FakeNode("div", "", "", doc) },
      "features/messages/edited-files.js": { renderEditedFiles: () => null },
      "features/messages/item-presentation.js": {
        antigravityToolPresentation: () => ({ label: "", summary: "" }),
        claudeToolPresentation: () => ({ label: "", summary: "" }),
        genericToolPresentation: () => ({ label: "", summary: "" }),
        reasoningPreviewText: () => "",
        reconcileChildren: noop,
        renderTranscriptEvent: () => null,
        renderTranscriptEventLine: () => null,
        transcriptModelName: id => id || "",
      },
      "features/messages/media-state.js": createMediaStateMock(),
      "features/messages/media.js": {
        installMarkdownRefresh: noop,
        messageImage: () => new FakeNode("img", "", "", doc),
        renderImageViewGroup: () => new FakeNode("div", "", "", doc),
        renderImageViewItem: () => new FakeNode("div", "", "", doc),
        resolvePendingFileReferencesInRoot: noop,
        setMarkdown: noop,
      },
      "features/messages/message-edit.js": createMessageEditMock(),
      "features/messages/question-reply.js": { claudeQuestionReplies: () => null },
      "features/messages/subagents.js": {
        createSubagentIcon: () => new FakeNode("span", "", "", doc),
        isSubagentItem: () => false,
        renderSubagentItem: () => new FakeNode("div", "", "", doc),
        subagentName: () => "",
        subagentTool: () => null,
      },
      "features/messages/user-content.js": {
        loadMessageSkillChoices: noop,
        markVisibleThreadRead: asyncNoop,
        messageCopyText: () => "",
        messageEditText: () => "",
        readMarkRequests: new Map(),
        textContent: () => "",
        userDisplayContent: () => [],
        userMessageHasSkills: () => false,
        userMessageSkillOptions: () => [],
      },
      "features/queue/state.js": createQueueStateMock(),
      "features/session/action-capabilities.js": { threadSentMessageEditAllowed: () => false },
      "features/session/capabilities.js": createCapabilitiesMock({
        claudeThreadId: id => String(id || "").startsWith("claude-"),
        isActiveThread: () => false,
        normalizeRelatedView: () => null,
        privateInputScope: () => "scope",
        subagentsEnabled: () => false,
        threadForkAllowed: () => false,
        threadForkHistoryAllowed: () => false,
      }),
      "features/session/related-state.js": createRelatedStateMock(),
      "features/session/related.js": createRelatedMock(),
      "features/session/thread-cache.js": createThreadCacheMock(),
      "features/conversation/compaction.js": createCompactionMock(),
      "features/conversation/history.js": { historyPlaceholder: () => new FakeNode("div", "", "", doc) },
    },
    async loader => {
      const [coreStateMod, paneRegMod, historyViewMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/pane-registry.js"),
        loader.importModule("features/conversation/history-view.js"),
      ]);
      coreStateMod.setSession({ device: { id: "device" } });
      const fakeMainPane = {
        id: "restore-pane",
        mode: "main",
        disposed: false,
        root: null,
        state: {
          transcriptEvents: new Map(),
          itemVersions: new Map(),
          turnFieldVersions: new Map(),
          renderedItems: new Map(),
          renderedTurns: new Map(),
          renderedActivities: new Map(),
        },
        hydrateFromSnapshot(snap) {
          hydratedSessionPlan = snap.sessionPlan;
        },
        renderMessages: noop,
        setHistoryScrollTop: noop,
      };
      paneRegMod.registerMainConversationPane(fakeMainPane);
      historyViewMod.restoreTranscript(agyId);
      assert.equal(hydratedSessionPlan, null, "Antigravity 恢复缓存时不得复活旧版会话级 sessionPlan");
      historyViewMod.restoreTranscript("claude-00000000-0000-4000-8000-000000000001");
      assert.deepEqual(Array.from(hydratedSessionPlan), cachedAgy.sessionPlan, "Claude 恢复缓存时继续保留会话级 sessionPlan");
    },
    { globals: createWindowGlobals(doc) }
  );
});


test("任务列表所有实例默认收起，用户展开/收起状态按轮次或会话保留，PC 端按内容宽度展示滚动条", async () => {
  const doc = createMockDocument();
  await withHarnessMocks(
    {
      "ui/dom.js": createDomModule(doc),
      "ui/icons.js": { icon: () => new FakeNode("svg", "", "", doc) },
      "ui/scroll-follow.js": {
        initTrackedScroll: noop,
        isElementLayoutVisible: () => true,
        markTrackedScrollHidden: noop,
        restoreTrackedScrollPosition: noop,
        setTrackedScrollFollow: noop,
        setTrackedScrollRestoring: noop,
      },
      "core/pane-registry.js": {
        getMainConversationPane: () => null,
        readMainSessionState: () => ({ selectedId: "thread" }),
      },
      "features/session/capabilities.js": {
        isActiveThread: () => false,
        privateInputScope: () => "scope",
      },
    },
    async loader => {
      const historyStateMod = await loader.importModule("features/conversation/history-state.js");
      const plan = [{ step: "任务", status: "inProgress" }];
      const first = historyStateMod.renderTurnPlan(plan, "turn-a", "claude-session");
      assert.equal(first.open, false, "任务列表默认保持收起状态");
      assert.equal(first.children[1].children.length, 1);
      // 用户手动展开后，新轮次更新保留展开状态并定位到底部
      first.open = true;
      first.listeners.toggle();
      const updated = historyStateMod.renderTurnPlan([...plan, { step: "收尾", status: "pending" }], "turn-b", "claude-session");
      assert.equal(updated.open, true, "Claude 会话级清单在新轮次继续沿用用户展开状态");
      assert.equal(updated, first, "更新任务复用原清单容器");
      assert.equal(updated.children[1].children.length, 2, "更新只替换条目，不重复追加旧任务");
      // 用户再次收起后继续保持收起
      updated.open = false;
      updated.listeners.toggle();
      assert.equal(
        historyStateMod.renderTurnPlan([...plan, { step: "收尾", status: "completed" }], "turn-c", "claude-session").open,
        false,
        "用户重新收起后不再自动展开"
      );
      // Codex/AGY 新轮次默认保持收起，展开只影响对应轮次
      const turnB = historyStateMod.renderTurnPlan(plan, "turn-b", "turn-b");
      assert.equal(turnB.open, false, "Codex/AGY 新轮次清单默认收起");
      turnB.open = true;
      turnB.listeners.toggle();
      assert.equal(historyStateMod.renderTurnPlan(plan, "turn-b", "turn-b").open, true, "已展开轮次保持展开");
      assert.equal(historyStateMod.renderTurnPlan(plan, "turn-c", "turn-c").open, false, "其他轮次仍默认收起");
    },
    { globals: createWindowGlobals(doc) }
  );

  // CSS 契约：按自身内容宽度占位（fit-content + max-width:100%），PC 端展开态最小 350px 且右侧增加 50px 空白并显示细滚动条
  const sheet = loadHarnessCss();
  assert.equal(sheet.hasDeclaration(".turn-plan-block", "width", "fit-content", { media: null }), true, "任务列表块按内容宽度占位");
  assert.equal(sheet.hasDeclaration(".turn-plan-block", "max-width", "100%", { media: null }), true, "任务列表块按内容宽度占位");
  assert.equal(sheet.hasDeclaration(".turn-plan-block > summary", "width", "fit-content", { media: null }), true, "任务列表标题行按内容宽度占位");
  assert.equal(sheet.hasDeclaration(".turn-plan-block > summary", "max-width", "100%", { media: null }), true, "任务列表标题行按内容宽度占位");
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "width", "fit-content", { media: null }), true, "任务列表明细按内容宽度占位并保留 120px 内部滚动");
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "max-width", "100%", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "max-height", "120px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "overflow-y", "auto", { media: null }), true);

  const finePointer = { media: "(hover: hover) and (pointer: fine)" };
  assert.equal(
    sheet.hasDeclaration(".turn-plan-block[open]", "min-width", /^min\(350px,\s*100%\)$/, finePointer),
    true,
    "PC 端展开态最小宽 350px（不超会话区 100%），明细右侧预留 50px 空白并显示细滚动条与稳定滚动槽"
  );
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "min-width", "100%", finePointer), true);
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "padding-inline-end", "50px", finePointer), true);
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "scrollbar-width", "thin", finePointer), true);
  assert.equal(sheet.hasDeclaration(".turn-plan-block > .turn-plan", "scrollbar-gutter", "stable", finePointer), true);
  assert.equal(
    sheet.hasAnyDeclaration(".turn-plan-block > .turn-plan::-webkit-scrollbar", "display", "none", { media: null }),
    false,
    "不能在全局隐藏 webkit 滚动条导致 PC 端无滚动条"
  );
  assert.equal(
    sheet.hasDeclaration(".turn-plan-block > .turn-plan::-webkit-scrollbar", "display", "none", { media: "(hover: none), (pointer: coarse)" }),
    true,
    "移动端/触屏保持隐藏滚动条"
  );
});


test("Codex 任务计划实时更新与重进历史共用快照，较旧版本和迟到读取不撤回新状态", async () => {
  const h = await createSingleSourcePaneHarness({
    selectedId: "main",
    thread: { id: "main", status: { type: "active" } },
  });
  const initial = {
    id: "turn", status: "inProgress", items: [], remotePlanEpoch: "engine",
    remotePlanRevision: 2, plan: [{ step: "任务", status: "pending" }],
  };
  let turn = h.mergeHistoryTurn(initial, 0);
  assert.equal(turn.plan[0].status, "pending", "新页面仅凭历史快照即可恢复任务");
  h.state.turns.set(turn.id, turn);
  const receivePlan = (revision, plan) => h.receive({
    method: "turn/plan/updated",
    params: { threadId: "main", turnId: "turn", remotePlanEpoch: "engine", remotePlanRevision: revision, plan },
  });
  receivePlan(4, [{ step: "任务", status: "inProgress" }]);
  turn = h.mergeHistoryTurn(initial, h.state.messageVersion);
  assert.equal(turn.plan[0].status, "inProgress", "服务版本较旧，即使请求较晚也不能倒退");
  assert.equal(turn.remotePlanRevision, 4);
  h.state.turns.set(turn.id, turn);
  receivePlan(3, initial.plan);
  assert.equal(h.state.turns.get(turn.id).plan[0].status, "inProgress", "乱序旧事件不能倒退");
  const beforeClear = h.state.messageVersion;
  receivePlan(5, []);
  turn = h.mergeHistoryTurn(initial, beforeClear);
  assert.equal(turn.plan.length, 0, "迟到 HTTP 不能撤回原生清空");
  h.state.turns.set(turn.id, turn);
  turn = h.mergeHistoryTurn({ id: turn.id, items: [], remotePlanEpoch: "engine" }, h.state.messageVersion);
  assert.equal(turn.plan.length, 0, "字段缺失不改变已确认清单");
  receivePlan(6, initial.plan);
  turn = h.mergeHistoryTurn({ id: turn.id, items: [], remotePlanEpoch: "new-engine" }, h.state.messageVersion);
  assert.equal(turn.plan, undefined, "新引擎无恢复证据时不保留旧缓存计划");
  h.state.turns.set(turn.id, { ...initial, remotePlanEpoch: undefined, remotePlanRevision: undefined });
  turn = h.mergeHistoryTurn({ id: turn.id, items: [], remotePlanEpoch: "new-engine" }, h.state.messageVersion);
  assert.equal(turn.plan, undefined, "升级前没有代次标识的缓存也不能冒充新引擎的计划");
});


test("Claude 提问回答保留未回答题目并按受鉴权地址显示截图，拒答回退工具卡片", async () => {
  const doc = createMockDocument();
  await withHarnessMocks(
    {
      "ui/dom.js": createDomModule(doc),
      "features/messages/media.js": { messageImage: () => elementMock(), renderMessageImage: () => elementMock() },
      "features/messages/user-content.js": { messageImageAsset: () => null },
    },
    async loader => {
      const mod = await loader.importModule("features/messages/question-reply.js");
      const item = {
        type: "dynamicToolCall", source: "claude", tool: "AskUserQuestion", status: "completed",
        arguments: {
          questions: [
            { question: "选择方案？", header: "方案" },
            { question: "提交吗？", header: "提交" },
          ],
        },
        questionAnswers: [
          { question: "选择方案？", answer: "方案一", images: [{ url: "inline:answer-image" }] },
          { question: "提交吗？", answer: null, images: [] },
        ],
        remoteImages: [{ source: "inline:answer-image", url: "/api/images/answer-image-12345678901234567890" }],
      };
      const replies = mod.claudeQuestionReplies(item);
      assert.equal(replies.length, 2);
      assert.equal(replies[0].answer, "方案一");
      assert.equal(replies[0].images[0].source, "inline:answer-image");
      assert.equal(replies[0].images[0].asset.url, "/api/images/answer-image-12345678901234567890");
      assert.equal(replies[1].answer, null);
      assert.equal(
        mod.claudeQuestionReplies({
          ...item,
          questionAnswers: [{ question: "选择方案？", answer: null, images: [] }],
        }),
        null,
        "拒答或没有结构化答案时保留原生工具卡片"
      );
    },
    { globals: createWindowGlobals(doc) }
  );
});


test("Claude 回复前的手动和自动压缩在所有状态下均保留原位置", async () => {
  const turn = {
    id: "during",
    _nativeUserId: "native-during",
    status: "completed",
    items: [
      { id: "input", type: "userMessage" },
      { id: "tool", type: "dynamicToolCall", status: "completed" },
      {
        id: "compact",
        type: "contextCompaction",
        backend: "claude",
        source: "automatic",
        status: "completed",
        compactionAnchor: { afterItemId: "tool", afterTurn: false },
        completed: true,
        remoteInlineEvent: true,
        remoteCompactionLifecycle: true,
      },
      { id: "reply", type: "agentMessage", text: "压缩后生成的回复" },
    ],
  };
  const h = await createExecutionFeedbackHarness(turn);
  h.context.transcriptEventTypes.add("contextCompaction");
  for (const source of ["manual", "automatic"]) {
    for (const status of ["inProgress", "unknown", "completed", "failed", "interrupted"]) {
      turn.items[2] = {
        ...turn.items[2],
        source,
        status,
        completed: ["completed", "failed", "interrupted"].includes(status),
      };
      h.render();
      assert.deepEqual(
        Array.from(h.root.children[0].children, node => node.dataset.key || "activity"),
        ["during:input", "activity", "during:compact", "during:reply"]
      );
    }
  }
  turn.items[2] = { ...turn.items[2], compactionAnchor: { afterItemId: "tool", afterTurn: true } };
  h.render();
  assert.deepEqual(
    Array.from(h.root.children[0].children, node => node.dataset.key || "activity"),
    ["during:input", "activity", "during:compact", "during:reply"],
    "同一轮继续输出不能把先前压缩拖到新回复后"
  );
});


test("Claude 回复后的压缩保持末尾位置，尾随工具完成记录仍按原逻辑归入活动", async () => {
  const turn = {
    id: "trailing",
    _nativeUserId: "native-trailing",
    status: "completed",
    items: [
      { id: "input", type: "userMessage" },
      { id: "tool-before", type: "dynamicToolCall", status: "completed" },
      { id: "reply", type: "agentMessage", text: "已完成的最终回复", phase: "final_answer" },
      { id: "tool-after", type: "dynamicToolCall", status: "completed" },
      {
        id: "compact-first", type: "contextCompaction", source: "manual",
        status: "completed", completed: true, remoteCompactionLifecycle: true,
      },
      {
        id: "compact-second", type: "contextCompaction", source: "manual",
        status: "completed", completed: true, remoteCompactionLifecycle: true,
      },
    ],
  };
  const h = await createExecutionFeedbackHarness(turn);
  h.context.transcriptEventTypes.add("contextCompaction");
  h.render();
  assert.deepEqual(h.activities[0].work, ["tool-before", "tool-after"]);
  assert.deepEqual(
    Array.from(h.root.children[0].children, node => node.dataset.key || "activity"),
    ["trailing:input", "activity", "trailing:reply", "trailing:compact-first", "trailing:compact-second"]
  );
});


test("Claude 实时问答等待不继续显示工具运行计时", async () => {
  const turn = {
    id: "asked",
    _nativeUserId: "native-asked",
    status: "inProgress",
    turnStartedAtMs: Date.now() - 60000,
    items: [
      { id: "input", type: "userMessage" },
      { id: "read", type: "dynamicToolCall", status: "completed" },
    ],
  };
  const h = await createExecutionFeedbackHarness(turn);
  h.context.thread.status = { type: "waiting", activeFlags: ["waitingOnUserInput"] };
  assert.ok(
    h.render().every(activity => !activity.running && !activity.ticking),
    "原生等待回答时不能把已经完成的工具继续计时"
  );
});


test("Claude 实时多问复用问答输入，完整发送选项及自由回答，缺答时保留草稿", async () => {
  const h = await createQuestionApprovalHarness({
    threadId: "claude-question",
    isClaude: true,
    questions: [
      {
        id: "branch",
        header: "分支",
        question: "选择分支？",
        options: [
          { label: "test", description: "测试环境" },
          { label: "pre-production", description: "预发环境" },
        ],
      },
      {
        id: "master",
        question: "主分支怎么处理？",
        options: [{ label: "master" }, { label: "跳过" }],
      },
    ],
  });
  const { fields, actions } = h.render();
  const [first, second] = fields;
  const submit = actions.children.at(-1);
  // 题干头展示原生 header 分类标签，选项卡片展示原生 description 且不截断。
  assert.equal(first.children[0].children[0].textContent, "分支");
  const firstChoices = first.children[1];
  const secondInput = second.children[2];
  firstChoices.children[1].action();
  assert.equal(firstChoices.children[1].attributes["aria-pressed"], "true");
  submit.action();
  assert.equal(h.answers.length, 0);
  assert.equal(h.notices[0], "请回答所有问题");
  secondInput.value = "保留 master，自定义回答";
  secondInput.oninput();
  submit.action();
  assert.equal(h.answers.length, 1);
  assert.equal(h.answers[0].action, "answer");
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0].value)), {
    response: {
      answers: {
        branch: { answers: ["pre-production"] },
        master: { answers: ["保留 master，自定义回答"] },
      },
    },
  });
  assert.equal(h.draft.get("branch"), "pre-production");
  assert.equal(h.draft.get("master"), "保留 master，自定义回答");
});


test("Claude 补齐多选显示不清除问答草稿，新问题和已提交状态仍有独立身份", async () => {
  const doc = createMockDocument();
  await withHarnessMocks(
    {
      "ui/button.js": { createButton: () => new FakeNode("button", "", "", doc) },
      "ui/dom.js": createDomModule(doc),
      "ui/icons.js": { icon: () => new FakeNode("svg", "", "", doc) },
      "ui/notice.js": { notice: noop },
      "core/pane-registry.js": { getMainPaneRef: () => null },
      "features/composer/send-state.js": { pendingFeedbackReady: () => false },
      "features/session/capabilities.js": { backendConnected: () => true },
    },
    async loader => {
      const [coreStateMod, approvalStateMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("features/approval-state.js"),
      ]);
      coreStateMod.setSession({ device: { id: "device" } });
      approvalStateMod.blockingRequestStates.set("thread", { sourceVersion: 1 });
      const request = {
        id: "native-question-one",
        method: "item/tool/requestUserInput",
        params: {
          nativeQuestion: { id: "native-question-one", state: "waiting" },
          questions: [{ id: "q", question: "选择？", options: [{ label: "A" }, { label: "B" }] }],
        },
      };
      const identity = approvalStateMod.blockingApprovalIdentity("thread", request);
      const draft = approvalStateMod.blockingApprovalDraft("thread", request);
      draft.set("q", "A");
      request.params.questions[0].multiSelect = true;
      assert.equal(approvalStateMod.blockingApprovalIdentity("thread", request), identity);
      assert.equal(approvalStateMod.blockingApprovalDraft("thread", request).get("q"), "A");
      request.params.nativeQuestion.state = "submitted";
      assert.notEqual(approvalStateMod.blockingApprovalIdentity("thread", request), identity);
      assert.equal(
        approvalStateMod.blockingApprovalDraft("thread", request).get("q"),
        "A",
        "Claude 问答进入 submitted 锁定态时必须原位保留用户已选草稿，不得清空成空白表单"
      );
      request.params.nativeQuestion.state = "waiting";
      request.id = request.params.nativeQuestion.id = "native-question-two";
      assert.notEqual(approvalStateMod.blockingApprovalIdentity("thread", request), identity);
      assert.equal(approvalStateMod.blockingApprovalDraft("thread", request).get("q"), undefined, "新问答不得串用旧草稿");
    },
    { globals: createWindowGlobals(doc) }
  );
});


test("Antigravity 原生选项提问只显示选项并明示边界，提供取消按钮并提交 optionId", async () => {
  const h = await createQuestionApprovalHarness({
    threadId: "antigravity-question",
    isClaude: false,
    questions: [{
      id: "interaction_1",
      question: "选择分支？",
      optionsOnly: true,
      options: [
        { value: "branch_main", label: "主分支" },
        { value: "branch_dev", label: "开发分支" },
      ],
    }],
  });
  const { fields, actions } = h.render();
  const field = fields[0];
  const choices = field.children[1];
  const hint = field.children[2];
  const [cancel, submit] = actions.children;
  assert.equal(field.children.some(child => child.tag === "input" || child.tag === "textarea"), false, "ACP 不接受自由文本，不显示输入框");
  assert.match(hint.textContent, /仅支持选择 Antigravity 提供的选项/);
  assert.equal(cancel.textContent, "取消");
  assert.equal(submit.textContent, "提交回答");
  submit.action();
  assert.equal(h.answers.length, 0);
  assert.equal(h.notices[0], "请回答所有问题");
  choices.children[1].action();
  assert.equal(choices.children[1].attributes["aria-pressed"], "true");
  assert.equal(choices.children[0].attributes["aria-pressed"], "false");
  submit.action();
  assert.equal(h.draft.get("interaction_1"), "branch_dev");
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0])), {
    action: "answer",
    value: { response: { answers: { interaction_1: { answers: ["branch_dev"] } } } },
  });
  cancel.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[1])), {
    action: "answer",
    value: { response: { skip: true } },
  });
});


test("AGY 表单按原始字段分题发送单选、多选和自由回答，统一右对齐按钮顺序并保留草稿", async () => {
  const h = await createElicitationFormHarness([
    { id: "field-a", question: "分支", kind: "singleSelect", options: [{ value: "a", label: "主分支" }, { value: "b", label: "开发分支" }] },
    { id: "field-b", question: "验证", kind: "multiSelect", options: [{ value: "1", label: "编译,检查" }, { value: "2", label: "测试" }] },
    { id: "custom", question: "其他说明", kind: "string" },
    { id: "optional", question: "可留空", kind: "string" },
  ]);
  let { card, actions, submit, decline, cancel } = h.render();
  assert.deepEqual(
    actions.children.map(node => node.textContent),
    ["取消问答", "拒绝回答", "提交回答"],
    "底部操作区应按次操作在左、唯一主按钮在最右统一排序"
  );
  assert.equal(h.draft.size, 0, "没有原生默认值时不得自动选择第一项");
  card.children[0].children[1].children[1].action();
  card.children[1].children[1].children[0].action();
  card.children[1].children[1].children[1].action();
  const free = card.children[2].children[1];
  free.value = "保留历史配置";
  free.oninput();
  ({ card, actions, submit, decline, cancel } = h.render());
  assert.equal(card.children[0].children[1].children[1].attributes["aria-pressed"], "true");
  assert.equal(card.children[1].children[1].children[0].attributes["aria-pressed"], "true");
  assert.equal(card.children[2].children[1].value, "保留历史配置");
  submit.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0])), {
    action: "answer",
    value: {
      response: { action: "accept", content: { "field-a": "b", "field-b": ["1", "2"], custom: "保留历史配置" } },
    },
  });
  decline.action();
  cancel.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers.slice(1))), [
    { action: "answer", value: { response: { action: "decline" } } },
    { action: "answer", value: { response: { action: "cancel" } } },
  ]);
});


test("AGY 表单将紧邻的 qN_other 融合进对应题下方，单选互斥、多选共存且按原生键分别提交", async () => {
  const h = await createElicitationFormHarness([
    {
      id: "q1",
      question: "构建范围",
      kind: "singleSelect",
      options: [
        { value: "1", label: "(Recommended) 独立客户端 — 快速编译" },
        { value: "2", label: "完整安装包" },
      ],
    },
    { id: "q1_other", question: "Other", kind: "string", required: false },
    {
      id: "q2",
      question: "附加检查",
      kind: "multiSelect",
      options: [
        { value: "1", label: "前端检查" },
        { value: "2", label: "Rust 单测" },
      ],
    },
    { id: "q2_other", question: "Other", kind: "string", required: false },
  ]);
  const { card, submit } = h.render();
  assert.equal(card.children.length, 2, "配对的 q1_other / q2_other 应内嵌在对应题下，不再渲染 4 个割裂区块");
  const q1Choices = card.children[0].children[1];
  const q1Other = card.children[0].children[2];
  const q2Choices = card.children[1].children[1];
  const q2Other = card.children[1].children[2];
  q1Choices.children[0].action();
  assert.equal(h.draft.get("q1"), "1");
  q1Other.value = "只要便携版";
  q1Other.oninput();
  assert.equal(h.draft.get("q1"), undefined, "单选输入 Other 时自动取消上方选项");
  assert.equal(q1Choices.children[0].attributes["aria-pressed"], "false");
  q2Choices.children[0].action();
  q2Other.value = "外加手机截图";
  q2Other.oninput();
  submit.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0])), {
    action: "answer",
    value: { response: { action: "accept", content: { q1_other: "只要便携版", q2: ["1"], q2_other: "外加手机截图" } } },
  });
});


test("AGY 必填单选与 qN_other 保持共存不致校验死锁，且选项展示先去重再拆分说明并保留完整 aria-label", async () => {
  const h = await createElicitationFormHarness([
    {
      id: "q1",
      question: "目标平台",
      kind: "singleSelect",
      required: true,
      options: [
        { value: "1", label: "(Recommended) 独立客户端 — 快速编译", description: "(Recommended) 独立客户端 — 快速编译" },
        { value: "2", label: "安装包 (Recommended)" },
      ],
    },
    { id: "q1_other", question: "Other", kind: "string", required: false },
  ]);
  const { card, submit } = h.render();
  const q1Choices = card.children[0].children[1];
  const q1Other = card.children[0].children[2];
  assert.equal(card.children[0].attributes["aria-required"], "true");
  const opt0 = q1Choices.children[0];
  assert.equal(opt0.attributes["aria-label"], "独立客户端（推荐），快速编译");
  assert.equal(q1Choices.children[1].attributes["aria-label"], "安装包（推荐）");
  opt0.action();
  q1Other.value = "附加签名";
  q1Other.oninput();
  assert.equal(h.draft.get("q1"), "1", "必填单选输入 Other 时绝不可清空已选必填项造成校验死锁");
  submit.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0].value.response.content)), { q1: "1", q1_other: "附加签名" });
});


test("Claude 多选含逗号选项重绘不串态、不污染自由输入框，空白问答与头信息正确归一化", async () => {
  const h = await createQuestionApprovalHarness({
    threadId: "claude-comma",
    isClaude: true,
    questions: [{
      id: "stack",
      question: "技术栈？",
      multiSelect: true,
      options: [{ label: "React, Vue", description: "双框架" }, { label: "Rust" }],
    }],
  });
  let view = h.render();
  const choices = view.fields[0].children[1];
  const freeInput = view.fields[0].children[2];
  choices.children[0].action();
  freeInput.value = "保留尾空格 ";
  freeInput.oninput();
  // 重绘后含 ", " 的多选选项仍应保持选中，自由输入保留原样不被拆坏。
  view = h.render();
  assert.equal(view.fields[0].children[1].children[0].attributes["aria-pressed"], "true");
  assert.equal(view.fields[0].children[2].value, "保留尾空格 ");
  view.actions.children[0].action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0].value)), {
    response: { answers: { stack: { answers: ["React, Vue, 保留尾空格"] } } },
  });

  // 校验兼容旧版 Android WebView（<105）：顶层 .is-checked / .is-disabled / .has-question-card 降级规则不得与 :has() 混在同一规则选择器列表中。
  const sheet = loadHarnessCss();
  for (const selectorFragment of [
    ".has-question-card",
    ".question-option.is-checked",
    ".question-option.is-disabled",
    ".question-option.is-checked .question-option-indicator",
  ]) {
    const matching = sheet.findRules((_raw, _rule, norm) => norm.includes(selectorFragment));
    assert.ok(matching.length > 0, `缺少降级规则：${selectorFragment}`);
    assert.ok(
      matching.every(rule => !rule.selectors.some(sel => sel.includes(":has("))),
      `旧 WebView 降级规则不得与 :has() 混在同一顶层选择器：${matching.map(rule => rule.selectorText).join(" | ")}`
    );
  }

  // 校验 question-reply.js 对空白回答归一化为 null 及 header 两端去空白匹配。
  const qDoc = createMockDocument();
  await withHarnessMocks(
    {
      "ui/dom.js": createDomModule(qDoc),
      "features/messages/media.js": { messageImage: () => elementMock(), renderMessageImage: () => elementMock() },
      "features/messages/user-content.js": { messageImageAsset: () => null },
    },
    async loader => {
      const qMod = await loader.importModule("features/messages/question-reply.js");
      const blankOnly = qMod.claudeQuestionReplies({
        type: "dynamicToolCall", source: "antigravity", tool: "ask_question", status: "completed",
        arguments: { questions: [{ header: " 构建 ", question: "  范围？ " }] },
        questionAnswers: [{ question: "范围？", answer: "   " }],
      });
      assert.equal(blankOnly, null, "仅含空白回答时应归为未作答并回退工具卡片");
      const trimmedHeader = qMod.claudeQuestionReplies({
        type: "dynamicToolCall", source: "antigravity", tool: "ask_question", status: "completed",
        arguments: { questions: [{ header: " 构建 ", question: "  范围？ " }] },
        questionAnswers: [{ question: " 范围？ ", answer: "0" }, { question: "补充？", answer: "  " }],
      });
      assert.equal(trimmedHeader[0].header, "构建");
      assert.equal(trimmedHeader[0].answer, "0");
      assert.equal(trimmedHeader[1].answer, null);
    },
    { globals: createWindowGlobals(qDoc) }
  );
});


test("AGY 表单保留 false 和零默认值，校验必填和数字范围，省略空的可选答案", async () => {
  const h = await createElicitationFormHarness([
    {
      id: "enabled", question: "启用", kind: "boolean", required: true, default: false,
      options: [{ value: "true", label: "是" }, { value: "false", label: "否" }],
    },
    { id: "count", question: "数量", kind: "integer", minimum: 0, maximum: 3, required: true, default: 0 },
    { id: "text", question: "描述", kind: "string", required: true, minLength: 2, maxLength: 4 },
    { id: "unused", question: "说明", kind: "string" },
  ]);
  const { card, submit } = h.render();
  assert.equal(h.draft.get("enabled"), false);
  assert.equal(h.draft.get("count"), 0);
  submit.action();
  assert.equal(h.answers.length, 0);
  assert.match(h.notices[0], /描述/);
  const text = card.children[2].children[1];
  text.value = "中文";
  text.oninput();
  const count = card.children[1].children[1];
  for (const invalid of ["1.5", "4", "Infinity", "0x1", "1e99", "invalid"]) {
    count.value = invalid;
    count.oninput();
    submit.action();
    assert.equal(h.answers.length, 0, invalid);
  }
  count.value = "0";
  count.oninput();
  submit.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0].value.response.content)), { enabled: false, count: 0, text: "中文" });
  card.children[0].children[1].children[1].action();
  h.render().submit.action();
  assert.equal(h.answers.length, 1, "取消显式默认值后不能通过重绘自动恢复选择");
});


test("AGY 表单拒绝重复和未知多选值，保留原生特殊字段名", async () => {
  const h = await createElicitationFormHarness([
    {
      id: "many", question: "多选", kind: "multiSelect", required: true, minItems: 1, maxItems: 2,
      options: [{ value: "1", label: "一" }, { value: "2", label: "二" }],
    },
    { id: "__proto__", question: "原生字段", kind: "string" },
  ]);
  const { submit } = h.render();
  for (const invalid of [[], ["1", "1"], ["unknown"], "1, 2"]) {
    h.draft.set("many", invalid);
    submit.action();
    assert.equal(h.answers.length, 0);
  }
  h.draft.set("many", ["1", "2"]);
  h.draft.set("__proto__", "原样回答");
  submit.action();
  const content = JSON.parse(JSON.stringify(h.answers[0].value.response.content));
  assert.deepEqual(content.many, ["1", "2"]);
  assert.equal(Object.hasOwn(content, "__proto__"), true);
  assert.equal(content.__proto__, "原样回答");
});


test("AGY 表单按 schema 接受空字符串选项和无最小长度的显式必填文本", async () => {
  const h = await createElicitationFormHarness([
    { id: "choice", question: "空值选项", kind: "singleSelect", required: true, options: [{ value: "", label: "不设置" }] },
    { id: "text", question: "允许空文本", kind: "string", required: true, default: "" },
  ]);
  const { card, submit } = h.render();
  submit.action();
  assert.equal(h.answers.length, 0);
  card.children[0].children[1].children[0].action();
  submit.action();
  assert.deepEqual(JSON.parse(JSON.stringify(h.answers[0].value.response.content)), { choice: "", text: "" });
});


test("Antigravity 问答回答复用独立用户气泡展示，全部跳过或未完成时回退工具卡片", async () => {
  const doc = createMockDocument();
  await withHarnessMocks(
    {
      "ui/dom.js": createDomModule(doc),
      "features/messages/media.js": { messageImage: () => elementMock(), renderMessageImage: () => elementMock() },
      "features/messages/user-content.js": { messageImageAsset: () => null },
    },
    async loader => {
      const mod = await loader.importModule("features/messages/question-reply.js");
      const item = {
        type: "dynamicToolCall", source: "antigravity", tool: "ask_question", status: "completed",
        arguments: { questions: JSON.stringify([{ question: "选择构建范围？", header: "构建" }, { question: "补充备注？" }]) },
        questionAnswers: [
          { question: "选择构建范围？", answer: "仅编译独立客户端 EXE" },
          { question: "补充备注？", answer: null },
        ],
      };
      const replies = mod.claudeQuestionReplies(item);
      assert.equal(replies.length, 2);
      assert.equal(replies[0].header, "构建");
      assert.equal(replies[0].answer, "仅编译独立客户端 EXE");
      assert.equal(replies[1].answer, null);
      assert.equal(
        mod.claudeQuestionReplies({
          ...item,
          questionAnswers: [{ question: "选择构建范围？", answer: null }],
        }),
        null,
        "全部跳过或未作答时不生成已回答用户气泡"
      );
      assert.equal(mod.claudeQuestionReplies({ ...item, status: "inProgress" }), null);
    },
    { globals: createWindowGlobals(doc) }
  );
});


test("Antigravity 问答实时事件按题干双向精准去重：不误删不同单题、原位替换保序且防反序双气泡", async () => {
  const turn = {
    id: "t1",
    status: "inProgress",
    items: [
      {
        id: "agy-question-reply-1", type: "dynamicToolCall", source: "antigravity", tool: "ask_question",
        status: "completed", questionAnswers: [{ question: "选择方案？", answer: "方案 A" }],
      },
      { id: "agy-msg-1", type: "agentMessage", text: "收到方案 A" },
      {
        id: "agy-question-reply-2", type: "dynamicToolCall", source: "antigravity", tool: "ask_question",
        status: "completed", questionAnswers: [{ question: "确认发布？", answer: "立即发布" }],
      },
    ],
  };
  const h = await createSingleSourcePaneHarness({
    selectedId: "main",
    thread: { id: "main", backend: "antigravity", status: { type: "active" } },
    turns: [turn],
  });

  // 1) 第二题原生完成到达：仅原位替换 reply-2，绝不误删同样为 1 题的 reply-1，且保持 reply-1 -> msg-1 -> tc-2 顺序。
  h.receive({
    method: "item/completed",
    params: {
      threadId: "main",
      turnId: "t1",
      item: {
        id: "agy-tool-tc-2", type: "dynamicToolCall", source: "antigravity", tool: "ask_question",
        status: "completed", questionAnswers: [{ question: "确认发布？", answer: "立即发布" }],
      },
    },
  });
  assert.deepEqual(Array.from(h.state.turns.get("t1").items, i => i.id), ["agy-question-reply-1", "agy-msg-1", "agy-tool-tc-2"]);

  // 2) 第一题原生完成乱序后到：跨过 msg-1 与 tc-2 原位替换 reply-1，维持气泡在模型回复之前不跳动。
  h.receive({
    method: "item/completed",
    params: {
      threadId: "main",
      turnId: "t1",
      item: {
        id: "agy-tool-tc-1", type: "dynamicToolCall", source: "antigravity", tool: "ask_question",
        status: "completed", questionAnswers: [{ question: "选择方案？", answer: "方案 A" }],
      },
    },
  });
  assert.deepEqual(Array.from(h.state.turns.get("t1").items, i => i.id), ["agy-tool-tc-1", "agy-msg-1", "agy-tool-tc-2"]);

  // 3) 反序竞态：原生 tc-2 已在列表中，迟到的 agy-question-reply-late 被直接忽略不产生双气泡。
  h.receive({
    method: "item/completed",
    params: {
      threadId: "main",
      turnId: "t1",
      item: {
        id: "agy-question-reply-late", type: "dynamicToolCall", source: "antigravity", tool: "ask_question",
        status: "completed", questionAnswers: [{ question: "确认发布？", answer: "立即发布" }],
      },
    },
  });
  assert.deepEqual(Array.from(h.state.turns.get("t1").items, i => i.id), ["agy-tool-tc-1", "agy-msg-1", "agy-tool-tc-2"]);
});


test("AGY 表单等待期间禁用引导并再次校验入口，保留队列编辑删除和排序", async () => {
  const messages = [
    { id: "waiting", clientUserMessageId: "waiting", createdAt: 1, text: "下一步", remoteQueueSource: "remote", submission: { status: "queued" } },
    { id: "later", clientUserMessageId: "later", createdAt: 2, text: "后续步骤", remoteQueueSource: "remote", submission: { status: "queued" } },
  ];
  const h = await createQueueDeliveryHarness(messages);
  h.thread.backend = "antigravity";
  h.thread.status = { type: "active" };
  h.thread.requests = [{ method: "item/tool/requestUserInput", params: { nativeForm: true } }];
  const queueList = h.render();
  const row = queueList.children[0];
  const steer = row.children.find(node => node.className === "queued-steer-button");
  assert.equal(steer.disabled, true);
  assert.match(steer.title, /先回答或取消/);
  const menu = row.children.find(node => node.className === "queued-menu-button");
  assert.equal(menu.menuOptions.find(option => option.icon === "edit").disabled, false);
  assert.equal(menu.menuOptions.some(option => option.value === "remove"), true);
  const dragHandle = row.children.find(node => String(node.className || "").includes("queued-drag-handle"));
  assert.equal(dragHandle.disabled, false, "等待表单期间仍保留队列拖拽排序能力");
  // 直接触发真实的 steer 回调验证 steerQueuedMessage 入口二次校验
  steer.onclick();
  await settle();
  assert.match(h.notices[0], /先回答或取消/);
  assert.equal(h.mutations.length, 0);
  h.thread.requests = [];
  assert.equal(
    h.render().children[0].children.find(node => node.className === "queued-steer-button").disabled,
    false
  );
});


test("Claude 已接收但未启动时显示等待提示，执行与完成后自然接替，不改变真实执行状态", async () => {
  const turn = {
    id: "accepted",
    _nativeUserId: "native-accepted",
    status: "pending",
    turnStartedAtMs: Date.now() - 3000,
    items: [{ id: "input", type: "userMessage" }],
  };
  const h = await createExecutionFeedbackHarness(turn);
  assert.deepEqual(h.render(), [{ text: "已接收，等待 Claude 开始", ticking: false, live: false, running: false, work: [] }]);
  assert.equal(h.context.thread.status.type, "idle", "等待提示不能把未知/空闲改为执行或入队依据");
  assert.equal(turn.status, "pending");
  h.context.thread.nativeDialog = { kind: "model", state: "waiting" };
  assert.equal(h.render()[0].text, "已接收，等待确认模型切换");
  h.context.thread.nativeDialog = { kind: "unknown", state: "waiting" };
  assert.equal(h.render()[0].text, "已接收，等待 Claude 本机确认");
  delete h.context.thread.nativeDialog;
  turn.status = "inProgress";
  h.context.thread.status.type = "active";
  assert.match(h.render()[0].text, /^已处理 /);
  assert.equal(h.activities[0].running, true);
  assert.equal(h.activities[0].ticking, true);
  turn.items.push({ id: "reply", type: "agentMessage", text: "已完成", phase: "final_answer" });
  turn.status = "completed";
  turn._nativeDone = true;
  h.context.thread.status.type = "idle";
  assert.equal(h.render().length, 0, "已完成后不能继续保留待启动占位");
});


test("Claude 等待提示只属于最新已接收轮次，不将旧历史、未知状态或未确认占位显示为等待执行", async () => {
  const accepted = {
    id: "accepted",
    _nativeUserId: "native-accepted",
    status: "pending",
    items: [{ id: "input", type: "userMessage" }],
  };
  for (const value of [
    { ...accepted, _nativeUserId: undefined },
    { ...accepted, status: "unknown" },
    { ...accepted, _nativeDone: true },
    { ...accepted, items: [{ id: "input", type: "userMessage", remotePendingInput: true }] },
    { ...accepted, items: [...accepted.items, { id: "reply", type: "agentMessage", text: "已到达的回复" }] },
  ]) {
    const h = await createExecutionFeedbackHarness(value);
    assert.equal(h.context.claudeTurnAwaitingStart(value), false);
    assert.equal(h.render().some(entry => entry.text.includes("等待 Claude")), false);
  }
  const h = await createExecutionFeedbackHarness(accepted);
  h.context.turns.set("latest", {
    id: "latest",
    status: "completed",
    items: [{ id: "latest-reply", type: "agentMessage", text: "新轮次已结束" }],
  });
  assert.equal(h.render().length, 0, "旧轮次不能恢复为当前等待提示");
});


test("Claude 原生已结束且无回复时保留消息并结束等待，不伪造用户停止", async () => {
  const turn = {
    id: "ended",
    _nativeUserId: "native-ended",
    status: "completed",
    _nativeDone: true,
    _nativeEndedWithoutReply: true,
    items: [{ id: "input", type: "userMessage", text: "已接收的消息" }],
  };
  const h = await createExecutionFeedbackHarness(turn);
  assert.equal(h.render().some(value => value.text.includes("等待 Claude")), false);
  const texts = h.root.children.flatMap(node => node.children).map(node => node.textContent);
  assert.ok(texts.includes("已接收的消息"));
  assert.ok(texts.includes("本轮已结束，未生成回复"));
  assert.ok(!texts.includes("已停止"));
  h.render();
  assert.equal(h.context.turns.get("ended").items.length, 1, "重复渲染不删除或重复已接收正文");
});


test("Claude 原生队列允许执行中继续发送，仅提交期间防重复", async () => {
  const h = await createSessionComposerSendHarness({
    threadId: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    backend: "claude",
    active: true,
    promptText: "下一条消息",
    capabilities: { queue: true },
  });
  h.update();
  assert.equal(h.send.dataset.action, "send");
  assert.equal(h.send.disabled, false);
  h.setBusy(true);
  h.update();
  assert.equal(h.send.disabled, true);
  h.setBusy(false);
  h.update();
  assert.equal(h.send.disabled, false);
});


test("Claude 实时历史投影接收 CLI 消息，重复快照不产生重复消息", async () => {
  const h = await createSingleSourcePaneHarness({
    selectedId: "claude-live",
    thread: { id: "claude-live", backend: "claude" },
  });
  const snapshot = {
    threadId: "claude-live",
    thread: {
      id: "claude-live",
      backend: "claude",
      status: { type: "active" },
      capabilities: { queue: true },
      queuedMessages: [{ id: "web-next", text: "网页补充" }],
      queuedEdits: [{ editId: "edit-active", messageId: "web-edit", state: "editing" }],
    },
    turns: [{
      id: "native-cli-user",
      status: "inProgress",
      items: [
        { id: "native-cli-user", type: "userMessage", content: [{ type: "text", text: "CLI 发出的消息" }] },
        { id: "native-reply", type: "agentMessage", text: "正在回复" },
      ],
    }],
  };
  h.receiveClaudeHistory(snapshot);
  h.receiveClaudeHistory(structuredClone(snapshot));
  assert.equal(h.state.turns.size, 1);
  assert.equal(h.state.turns.get("native-cli-user").items.length, 2);
  assert.equal(h.state.turns.get("native-cli-user").items[0].content[0].text, "CLI 发出的消息");
  assert.equal(h.state.thread.queuedMessages[0].id, "web-next");
  assert.equal(h.state.notifiedQueueEdits[0].editId, "edit-active", "实时快照必须保留队列编辑，供迟到读取合并");
  h.receiveClaudeHistory({ ...snapshot, threadId: "another" });
  assert.equal(h.state.turns.size, 1);
});


test("Claude 终端预览只更新当前临时气泡，迟到或缩短的片段不能覆盖正式正文", async () => {
  const h = await createSingleSourcePaneHarness({
    selectedId: "claude-preview",
    thread: { id: "claude-preview", backend: "claude" },
  });
  const canonical = {
    id: "turn",
    _nativeUserId: "native-user",
    _process: "generation",
    _nativePreviewBasis: "b".repeat(64),
    status: "inProgress",
    items: [
      { id: "user", type: "userMessage", text: "question" },
      { id: "official", type: "agentMessage", text: "正式 **Markdown** 正文" },
    ],
  };
  const event = {
    threadId: "claude-preview",
    thread: { id: "claude-preview", status: { type: "active" }, queuedMessages: [], queuedEdits: [] },
    turns: [canonical],
    turnIds: ["turn"],
  };
  h.receiveClaudeHistory(event);
  const previews = (basis, text) => h.receiveClaudeHistory({
    ...event,
    preview: true,
    turns: [{
      ...canonical,
      _nativePreviewBasis: basis,
      items: [
        { id: "user", type: "userMessage", text: "迟到副本不能覆盖的旧内容" },
        { id: "native-live-native-user", type: "agentMessage", text, status: "inProgress", _nativePreview: true },
      ],
    }],
  });
  previews("a".repeat(64), "旧的终端片段");
  assert.equal(h.state.turns.get("turn").items.length, 2);
  assert.equal(h.state.turns.get("turn").items[1].id, "official", "迟到预览不能把正式回复替换掉");
  assert.equal(h.messageRenders.length, 1, "无效预览不触发页面重绘");
  previews("b".repeat(64), "下一段回复");
  assert.equal(h.state.turns.get("turn").items[0].text, "question");
  assert.equal(h.state.turns.get("turn").items[1].text, "正式 **Markdown** 正文");
  assert.equal(h.state.turns.get("turn").items[2].text, "下一段回复");
  assert.equal(h.state.itemVersions.get("turn:official"), 1, "预览不能把旧正式正文标成比 HTTP 读取更新");
  previews("b".repeat(64), "下一段");
  assert.equal(h.state.turns.get("turn").items[2].text, "下一段回复");
  assert.equal(h.cachedWrites.length, 1, "终端预览不写正式正文缓存");
  h.receiveClaudeHistory({
    ...event,
    turns: [{
      ...canonical,
      _nativePreviewBasis: "c".repeat(64),
      items: [...canonical.items, { id: "official-next", type: "agentMessage", text: "下一段**回复**" }],
    }],
  });
  previews("b".repeat(64), "下一段回复的迟到片段");
  assert.deepEqual(Array.from(h.state.turns.get("turn").items, item => item.id), ["user", "official", "official-next"]);
  const before = h.sidebarRefreshes.length;
  h.receiveClaudeHistory({ ...event, threadId: "another", preview: true });
  assert.equal(h.sidebarRefreshes.length, before, "其他会话的预览不触发重复侧栏读取");
});


test("Claude HTTP 完整历史接替预览且迟到读取不能复活旧预览", async () => {
  const h = await createSingleSourcePaneHarness({
    selectedId: "claude-http",
    thread: { id: "claude-http", backend: "claude" },
  });
  const base = {
    id: "turn",
    _nativeUserId: "native-user",
    _process: "generation",
    _nativePreviewBasis: "a".repeat(64),
    status: "inProgress",
    itemsComplete: true,
    itemsView: "full",
    items: [{ id: "user", type: "userMessage", text: "question" }],
  };
  const preview = {
    id: "native-live-native-user",
    type: "agentMessage",
    text: "partial reply",
    status: "inProgress",
    _nativePreview: true,
  };
  h.state.turns.set("turn", { ...base, items: [...base.items, preview] });
  h.state.itemVersions.set("turn:native-live-native-user", 2);
  const metadata = h.mergeHistoryTurn(base, 1);
  assert.equal(metadata.items.at(-1).text, preview.text, "正文基线未变时保留已显示预览");
  const official = {
    ...base,
    _nativePreviewBasis: "b".repeat(64),
    items: [
      ...base.items,
      { id: "official", type: "agentMessage", text: "partial **reply**", status: "completed" },
    ],
  };
  const replaced = h.mergeHistoryTurn(official, 1);
  assert.deepEqual(
    Array.from(replaced.items, item => item.id),
    ["user", "official"],
    "即使预览晚于 HTTP 发起，正式正文基线变化也必须使其退役"
  );
  h.state.turns.set("turn", replaced);
  h.state.turnVersions.set("turn", 3);
  const stale = h.mergeHistoryTurn({ ...base, items: [...base.items, preview] }, 1);
  assert.deepEqual(Array.from(stale.items, item => item.id), ["user", "official"]);
  assert.equal(stale._nativePreviewBasis, official._nativePreviewBasis);
  h.state.turns.set("turn", { ...base, items: [...base.items, preview] });
  h.state.turnVersions.set("turn", 0);
  assert.equal(h.mergeHistoryTurn({ ...base, status: "completed", _nativeDone: true }, 0).items.length, 1);

  const started = {
    type: "contextCompaction",
    id: "compact",
    status: "inProgress",
    completed: false,
    remoteCompactionLifecycle: true,
  };
  h.state.turns.set("turn", { ...base, items: [...base.items, started] });
  h.state.itemVersions.set("turn:compact", 4);
  const late = h.mergeHistoryTurn(official, 3);
  assert.deepEqual(
    Array.from(late.items, item => item.id),
    ["user", "compact", "official"],
    "先发起的 HTTP 读取既不能抹掉新开始，也不能被整轮旧正文挡掉"
  );
  assert.deepEqual(
    Array.from(h.mergeHistoryTurn(official, 5).items, item => item.id),
    ["user", "official"],
    "不复活已被更新的权威历史移除的条目"
  );
});


test("Claude 长历史按原生顺序补齐实时快照，零散缓存不能跳过中间分页", async () => {
  const id = "claude-01234567-89ab-4cde-8fab-0123456789ab";
  const ids = Array.from({ length: 30 }, (_, index) => `turn-${index + 1}`);
  const turn = key => ({ id: key, _nativeUserId: key, items: [], status: "completed" });
  const h = await createSingleSourcePaneHarness({
    selectedId: id,
    thread: { id, backend: "claude" },
    turns: ids.slice(-10).map(turn),
  });
  h.receiveClaudeHistory({
    threadId: id,
    thread: { id, queuedMessages: [], queuedEdits: [] },
    turnIds: ids,
    turns: ids.slice(-20).reverse().map(turn),
  });
  assert.deepEqual([...h.state.turns.keys()], ids.slice(-20), "实时补入的旧轮次必须在最新轮次前面");
  h.state.turns.set(ids[0], turn(ids[0]));
  assert.equal(h.claudeHistoryCursor(ids), "10", "第一条已缓存不代表中间九轮已加载");
  h.state.turns.set("live-new", turn("live-new"));
  h.state.turnVersions.set("live-new", 3);
  h.pane.syncLiveStore();
  const newest = [...ids, "live-new"];
  h.receiveClaudeHistory({
    threadId: id,
    thread: { id, queuedMessages: [] },
    turnIds: newest,
    turns: [turn("live-new")],
  });
  h.orderClaudeHistoryTurns([...ids].reverse(), 0);
  assert.deepEqual(
    [...h.state.turns.keys()],
    [ids[0], ...ids.slice(-20), "live-new"],
    "迟到 HTTP 顺序不能覆盖较新的原生顺序或移走新轮次"
  );
  assert.equal(h.claudeHistoryCursor(ids), "10");
  for (const key of ids.slice(1, 10)) h.state.turns.set(key, turn(key));
  h.orderClaudeHistoryTurns(newest);
  assert.deepEqual([...h.state.turns.keys()], newest);
  assert.equal(h.claudeHistoryCursor(newest), null);
});


test("新建类型切换后，迟到 Codex 模型不覆盖 Claude，项目 ID 保持共用", async () => {
  const reads = [];
  const doc = createMockDocument();
  const state = {
    creating: true,
    creationBackend: "codex",
    creationInstanceId: "codex:local",
    creationProject: "shared-project",
  };
  await withHarnessMocks(
    {
      "ui/dom.js": createDomModule(doc),
      "core/pane-registry.js": createPaneRegistryMock({
        readMainComposerState: () => ({ selectedModel: "", selectedEffort: "" }),
        readMainSessionState: () => ({ creating: state.creating, selectedId: null, thread: null }),
      }),
      "features/api.js": {
        api: (_path, payload) => {
          const response = deferred();
          reads.push({ payload, response });
          return response.promise;
        },
        operationErrorState: () => null,
        receiptResultState: () => null,
      },
      "features/composer/skills.js": { scheduleCatalogRefresh: noop },
      "features/session/capabilities.js": createCapabilitiesMock({
        activeBackend: () => state.creationBackend,
        isAntigravity: () => state.creationBackend === "antigravity",
        isClaude: () => state.creationBackend === "claude",
        privateInputScope: () => "backend-device",
      }),
      "features/session/instances.js": {
        activeInstanceId: () => state.creationInstanceId,
        sessionInstanceEnabled: id => id === "codex:local" || id === "claude:wsl:test",
      },
      "features/session/thread-cache.js": createThreadCacheMock(),
    },
    async loader => {
      const [coreStateMod, actionsMod, creationStateMod, optionsStateMod, modelCatalogMod, modelsMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/composer/creation-state.js"),
        loader.importModule("features/composer/options-state.js"),
        loader.importModule("features/composer/model-catalog.js"),
        loader.importModule("features/composer/models.js"),
      ]);
      coreStateMod.setConnected(true);
      coreStateMod.setSession({ device: { id: "backend-device" }, runtime: { revision: 1 } });
      creationStateMod.assignCreationBackend("codex");
      creationStateMod.setCreationInstanceId("codex:local");
      creationStateMod.setCreationProject("shared-project");
      actionsMod.registerActions({ scheduleMessages: noop, updateComposer: noop });

      const codex = modelsMod.loadModels(true);
      state.creationBackend = "claude";
      state.creationInstanceId = "claude:wsl:test";
      creationStateMod.assignCreationBackend("claude");
      creationStateMod.setCreationInstanceId("claude:wsl:test");
      optionsStateMod.setModelsScope(modelCatalogMod.modelContextKey("claude:wsl:test"));
      optionsStateMod.resetMainModelCatalogMirror();
      const claude = modelsMod.loadModels(true);
      assert.equal(reads[1].payload.backend, "claude");
      assert.equal(reads[1].payload.projectId, "shared-project");
      reads[1].response.resolve({ data: [{ model: "haiku" }], defaultModel: "haiku" });
      await claude;
      reads[0].response.resolve({ data: [{ model: "codex-model" }], defaultModel: "codex-model" });
      await codex;
      assert.equal(optionsStateMod.models[0].model, "haiku");
      assert.equal(optionsStateMod.modelDefaults.model, "haiku");
    },
    { globals: createWindowGlobals(doc) }
  );
});


test("模型搜索共用三档策略，隐藏模型与思考深度不计数且关闭后重新判断", async () => {
  const h = await createUnifiedModelMenuHarness();
  const c = h.context;
  const entries = Array.from({ length: 10 }, (_, index) => ({
    model: `model-${index}`,
    displayName: `模型 ${index}`,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh"].map(reasoningEffort => ({ reasoningEffort })),
    hiddenByInstance: index >= 8,
  }));
  c.models = entries;
  c.renderModelMenu();
  assert.equal(h.menu.querySelector(".model-search"), null, "只计算八个可见模型，不加隐藏模型或思考深度");
  c.models[8].hiddenByInstance = false;
  c.renderModelMenu();
  const searchInput = h.menu.querySelector(".model-search");
  assert.ok(searchInput);
  searchInput.value = "model-0";
  searchInput.oninput({ target: searchInput });
  assert.ok(h.menu.querySelector(".model-search"), "过滤后仍保留搜索");
  c.models = entries.slice(0, 1);
  const currentSearch = h.menu.querySelector(".model-search");
  currentSearch.value = "";
  currentSearch.oninput({ target: currentSearch });
  assert.ok(h.menu.querySelector(".model-search"), "同次展开清空查询及缩小目录均不隐藏");
  c.closeModelMenu();
  h.menu.hidden = false;
  c.renderModelMenu();
  assert.equal(h.menu.querySelector(".model-search"), null);
  h.trigger.searchMode = "on";
  c.models = [];
  c.renderModelMenu();
  const forcedSearch = h.menu.querySelector(".model-search");
  assert.ok(forcedSearch);
  forcedSearch.value = "不能隐藏残留的筛选";
  forcedSearch.oninput({ target: forcedSearch });
  h.trigger.searchMode = "off";
  c.renderModelMenu();
  assert.equal(h.menu.querySelector(".model-search"), null);
  // 再次开启搜索验证之前的残留筛选已被彻底清空
  h.trigger.searchMode = "on";
  c.renderModelMenu();
  assert.equal(h.menu.querySelector(".model-search").value, "");
});


test("Claude 新建记住模型和思考深度，重复新建及刷新后继续使用 Max", async () => {
  const h = await createClaudeNewChatPreferenceHarness();
  const c = h.context;
  c.renderModelMenu();
  h.choices("effort-options").find(node => node.dataset.choiceKey === "effort:max").onclick();
  c.selectedModel = c.selectedEffort = "";
  assert.equal(c.currentModelId(), "gpt-6.1-sol");
  assert.equal(c.currentEffort(), "max");
  const reopened = await createClaudeNewChatPreferenceHarness(h.disk);
  assert.equal(reopened.context.currentModelId(), "gpt-6.1-sol");
  assert.equal(reopened.context.currentEffort(), "max");
});


test("Claude 模型、权限和等级按实例共享，Codex 偏好不串用", async () => {
  const a = await createClaudeNewChatPreferenceHarness();
  const bId = "claude:wsl:other-fixture";
  a.context.rememberNewChatSettings({ model: "gpt-6.1-sol", reasoningEffort: "max", permissionMode: "plan" });
  const b = await createClaudeNewChatPreferenceHarness(a.disk, bId);
  assert.equal(b.context.currentEffort(), "high");
  assert.equal(b.context.newClaudePermissionMode(), "");
  b.context.rememberNewChatSettings({ model: "haiku", reasoningEffort: "low", permissionMode: "acceptEdits" });
  const reopened = await createClaudeNewChatPreferenceHarness(a.disk);
  assert.equal(reopened.context.currentEffort(), "max");
  assert.equal(reopened.context.newClaudePermissionMode(), "plan");
  const codex = await createCodexDefaultModelHarness(a.disk);
  codex.context.session = a.context.session;
  assert.equal(codex.context.rememberedNewChatModel(), null);
  assert.equal(codex.context.rememberedNewChatSettings().permissionMode, undefined);
  reopened.context.session.device.createdAtMs = 2;
  assert.equal(reopened.context.rememberedNewChatModel().model, "gpt-6.1-sol");
  assert.equal(reopened.context.newClaudePermissionMode(), "");
});


test("Claude 已有会话修改模型和等级不覆盖新建偏好，原生模型目录更新后校验旧选择", async () => {
  const h = await createClaudeNewChatPreferenceHarness();
  const c = h.context;
  c.rememberNewChatSettings({ model: "gpt-6.1-sol", reasoningEffort: "max", permissionMode: "plan" });
  c.creating = false;
  c.selectedId = "claude-existing";
  c.thread = { model: "gpt-6.1-sol", reasoningEffort: "high" };
  c.renderModelMenu();
  h.choices("effort-options").find(node => node.dataset.choiceKey === "effort:low").onclick();
  assert.equal(c.currentEffort(), "low");
  assert.equal((await createClaudeNewChatPreferenceHarness(h.disk)).context.currentEffort(), "max");
  c.creating = true;
  c.selectedId = null;
  c.selectedModel = c.selectedEffort = "";
  c.models[0].supportedReasoningEfforts = [{ reasoningEffort: "low" }];
  c.models[0].defaultReasoningEffort = "low";
  assert.equal(c.currentEffort(), "low", "已失效的 Max 及原生旧默认 High 均不能继续发送");
  c.models.shift();
  c.modelDefaults = { model: "haiku", reasoningEffort: "low" };
  assert.equal(c.currentModelId(), "haiku");
  assert.equal(c.currentEffort(), "low");
});


test("Claude 兼容旧模型记录和完整模型 ID，权限恢复按 CLI 模式及 manual 别名校验", async () => {
  const h = await createClaudeNewChatPreferenceHarness();
  const c = h.context;
  const scope = c.newChatPreferenceScope();
  h.disk.setItem(`elves-new-chat-model:${scope}`, "haiku-5.5");
  assert.equal(c.rememberedNewChatModel(), c.models[1]);
  c.rememberNewChatSettings({ model: "haiku-5.5", reasoningEffort: "low", permissionMode: "default" });
  const reopened = await createClaudeNewChatPreferenceHarness(h.disk);
  const next = reopened.context;
  assert.equal(next.rememberedNewChatModel(), next.models[1]);
  assert.equal(next.currentEffort(), "low");
  const catalog = next.instancePermissionCatalogs.get(next.activeInstanceId());
  catalog.modes = ["manual", "acceptEdits"];
  assert.equal(next.newClaudePermissionMode(), "manual");
  next.rememberNewChatSettings({ permissionMode: "bypassPermissions" });
  assert.equal(next.newClaudePermissionMode(), "", "CLI 未开放绕过时沿用实例默认，不恢复旧绕过选择");
  next.rememberNewChatSettings({ permissionMode: "dontAsk" });
  assert.equal(next.newClaudePermissionMode(), "", "旧兼容模式不作为新的自动权限覆盖");
});


test("Claude 权限按钮恢复新建记忆，已有会话切换权限不覆盖该偏好", async () => {
  const disk = storage();
  async function open() {
    const h = await createComposerPermissionHarness({ creating: true, backend: "claude", disk });
    const c = h.context;
    c.instancePermissionCatalogs.get(c.activeInstanceId()).defaultMode = "acceptEdits";
    return h;
  }
  const first = await open();
  const c = first.context;
  c.updateComposerPermissions();
  assert.equal(first.button.value, "acceptEdits");
  first.button.value = "plan";
  await c.changeComposerPermissions();
  c.draftPermissionChoices.clear();
  c.updateComposerPermissions();
  assert.equal(first.button.value, "plan");
  const reopened = await open();
  const next = reopened.context;
  next.updateComposerPermissions();
  assert.equal(reopened.button.value, "plan");
  assert.equal(next.instancePermissionCatalogs.get(next.activeInstanceId()).defaultMode, "acceptEdits");
  assert.equal(reopened.requests.length, 0, "恢复选择不写入实例全局权限");
  next.creating = false;
  next.selectedId = "claude-existing";
  next.thread = { id: "claude-existing", backend: "claude", nativeSettings: { permissionMode: "acceptEdits" } };
  next.updateComposerPermissions();
  assert.equal(reopened.button.value, "acceptEdits", "已有会话使用自身实际权限");
  reopened.button.value = "default";
  await next.changeComposerPermissions();
  const later = await open();
  later.context.updateComposerPermissions();
  assert.equal(later.button.value, "plan", "已有会话的权限选择不能覆盖新建默认值");
});


test("Codex 新建按模型记住思考深度，刷新和再次新建不恢复全局 xhigh", async () => {
  const h = await createCodexDefaultModelHarness();
  h.context.renderModelMenu();
  h.choices("effort-options").find(node => node.dataset.choiceKey === "effort:high").onclick();
  h.context.selectedModel = h.context.selectedEffort = "";
  assert.equal(h.context.currentModelId(), "gpt-fixture");
  assert.equal(h.context.currentEffort(), "high");
  const reopened = await createCodexDefaultModelHarness(h.disk);
  assert.equal(reopened.context.currentEffort(), "high");
  reopened.context.rememberNewChatSettings({ model: "gpt-fixture", reasoningEffort: "low" });
  assert.equal(
    (await createCodexDefaultModelHarness(h.disk)).context.currentEffort(),
    "low",
    "未选择权限的空字段不能使第二次刷新时的模型深度记忆失效"
  );
  reopened.context.models[0].supportedReasoningEfforts = [{ reasoningEffort: "medium" }];
  reopened.context.models[0].defaultReasoningEffort = "medium";
  // 目录能力变化后不复用已失效的记忆等级，即使全局配置还保存着 xhigh。
  reopened.context.session.capabilities.codexSessionDefaults = true;
  reopened.context.creationProject = "";
  reopened.context.selectionVersion = 1;
  reopened.context.codexCreationDefaultsState = {
    key: reopened.context.codexCreationDefaultsKey(),
    value: { model: "gpt-fixture", reasoningEffort: "medium" },
  };
  assert.equal(reopened.context.currentEffort(), "medium");
});


test("Codex 新建偏好在同一服务共享，旧模型记录可迁移，已有会话保持自己的模型和深度", async () => {
  const h = await createCodexDefaultModelHarness();
  const scope = h.context.newChatPreferenceScope();
  h.disk.setItem(`elves-new-chat-model:${scope}`, "gpt-fixture");
  assert.equal(h.context.rememberedNewChatModel(), h.context.models[0]);
  h.context.rememberNewChatSettings({ model: "gpt-fixture", reasoningEffort: "low", permissionMode: "full-access" });
  h.context.creating = false;
  h.context.selectedId = "existing";
  h.context.thread = { id: "existing", model: "existing-model", reasoningEffort: "max" };
  assert.equal(h.context.currentModelId(), "existing-model");
  assert.equal(h.context.currentEffort(), "max");
  h.context.creating = true;
  h.context.selectedId = null;
  h.context.session.device.createdAtMs = 2;
  assert.equal(h.context.rememberedNewChatModel().model, "gpt-fixture");
  assert.equal(h.context.rememberedNewChatSettings().permissionMode, "full-access");
});


test("Codex 切换模型保留仍受支持的深度，目标模型不支持时才使用其默认值", async () => {
  const h = await createCodexDefaultModelHarness();
  const c = h.context;
  c.rememberNewChatSettings({ model: "gpt-fixture", reasoningEffort: "high" });
  c.models.push(
    {
      model: "gpt-second",
      defaultReasoningEffort: "xhigh",
      supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "xhigh" }],
    },
    {
      model: "gpt-small",
      defaultReasoningEffort: "low",
      supportedReasoningEfforts: [{ reasoningEffort: "low" }],
    }
  );
  c.renderModelMenu();
  h.choices("model-options").find(node => node.dataset.choiceKey === "model:gpt-second").onclick();
  assert.equal(c.currentEffort(), "high");
  h.menu.hidden = false;
  c.renderModelMenu();
  h.choices("model-options").find(node => node.dataset.choiceKey === "model:gpt-small").onclick();
  assert.equal(c.currentEffort(), "low");
  c.selectedModel = c.selectedEffort = "";
  assert.equal(c.currentModelId(), "gpt-small");
  assert.equal(c.currentEffort(), "low");
});


test("Codex 新建权限优先显式草稿和有效记忆，再采用独立服务默认，管理员禁用后不会沿用旧权限", async () => {
  const h = await createComposerPermissionHarness({ creating: true, backend: "codex" });
  const c = h.context;
  c.creationProject = "project-a";
  c.selectionVersion = 1;
  c.session.capabilities.codexSessionDefaults = true;
  c.codexCreationDefaultsState = {
    key: c.codexCreationDefaultsKey(),
    value: {
      model: "gpt-fixture",
      reasoningEffort: "medium",
      permissionMode: "full-access",
      permissionModes: ["auto", "guardian-approvals", "full-access", "configured"],
    },
  };
  c.updateComposerPermissions();
  assert.equal(h.button.value, "full-access", "未选择时应显示 App 权限，不能固定为自定义");
  h.button.value = "guardian-approvals";
  await c.changeComposerPermissions();
  c.draftPermissionChoices.clear();
  c.updateComposerPermissions();
  assert.equal(h.button.value, "guardian-approvals");
  c.codexCreationDefaultsState.value.permissionModes = ["auto", "configured"];
  c.codexCreationDefaultsState.value.permissionMode = "auto";
  c.updateComposerPermissions();
  assert.equal(h.button.value, "auto");
  assert.equal(h.requests.length, 0);
});


test("Codex 默认设置的迟到响应不能覆盖后来选择的项目或授权", async () => {
  const h = await createCodexDefaultModelHarness();
  const c = h.context;
  const reads = [];
  c.creationProject = "project-a";
  c.selectionVersion = 1;
  c.codexCreationDefaultsState = null;
  c.connected = true;
  c.api = async (_path, payload) => {
    const pending = deferred();
    reads.push({ payload, ...pending });
    return pending.promise;
  };
  c.session.capabilities.codexSessionDefaults = true;
  const first = c.loadCodexCreationDefaults();
  c.creationProject = "project-b";
  c.selectionVersion += 1;
  const second = c.loadCodexCreationDefaults();
  const reply = model => ({
    ok: true,
    model,
    reasoningEffort: "medium",
    permissionMode: "auto",
    permissionModes: ["auto", "configured"],
  });
  reads[1].resolve(reply("project-b-model"));
  await second;
  reads[0].resolve(reply("project-a-model"));
  assert.equal(await first, null);
  assert.equal(c.codexCreationDefaults().model, "project-b-model");
  assert.equal(c.currentModelId(), "project-b-model");
});


test("队列编辑中选择模型和深度仅更新后续选择，不改写队列消息", async () => {
  const h = await createUnifiedModelMenuHarness();
  h.context.editingQueuedMessage = { state: "editing" };
  h.context.renderModelMenu();
  h.choices("model-options").find(node => node.dataset.choiceKey === "model:sonnet").onclick();
  assert.equal(h.context.selectedModel, "sonnet");
  assert.equal(h.context.selectedEffort, "medium");
  h.menu.hidden = false;
  h.context.renderModelMenu();
  h.choices("effort-options").find(node => node.dataset.choiceKey === "effort:high").onclick();
  assert.equal(h.context.selectedEffort, "high");
  assert.deepEqual(Object.keys(h.context.editingQueuedMessage), ["state"]);
});


test("Claude 完整模型 ID 匹配原生别名，重选和切换模型保留受支持的思考深度", async () => {
  const h = await createUnifiedModelMenuHarness();
  h.context.renderModelMenu();
  assert.equal(h.context.currentModel(), h.context.models[0]);
  assert.equal(h.context.currentEffort(), "max");
  assert.deepEqual(
    h.choices("model-options").filter(node => node.attributes["aria-checked"] === "true").map(node => node.dataset.choiceKey),
    ["model:opus"]
  );
  assert.deepEqual(
    h.choices("effort-options").map(node => node.dataset.choiceKey),
    ["effort:low", "effort:medium", "effort:high", "effort:xhigh", "effort:max"]
  );
  assert.equal(h.menu.textContent.includes("原生模型列表暂未提供"), false);
  h.choices("model-options")[0].onclick();
  assert.equal(h.context.selectedModel, "");
  assert.equal(h.context.currentEffort(), "max");
  h.menu.hidden = false;
  h.context.renderModelMenu();
  h.choices("effort-options").find(node => node.dataset.choiceKey === "effort:high").onclick();
  assert.equal(h.context.selectedEffort, "high");
  h.menu.hidden = false;
  h.context.renderModelMenu();
  h.choices("model-options").find(node => node.dataset.choiceKey === "model:sonnet").onclick();
  assert.equal(h.context.selectedModel, "sonnet");
  assert.equal(h.context.selectedEffort, "high", "目标模型支持当前深度时，切换不能重置为中");
  h.menu.hidden = false;
  h.context.renderModelMenu();
  h.choices("model-options").find(node => node.dataset.choiceKey === "model:opus").onclick();
  assert.equal(h.context.currentEffort(), "high", "切回原模型也应沿用当前深度");
  h.menu.hidden = false;
  h.context.renderModelMenu();
  h.choices("effort-options").find(node => node.dataset.choiceKey === "effort:max").onclick();
  h.context.models[1].supportedReasoningEfforts.push({ reasoningEffort: "max" });
  h.menu.hidden = false;
  h.context.renderModelMenu();
  h.choices("model-options").find(node => node.dataset.choiceKey === "model:sonnet").onclick();
  assert.equal(h.context.currentEffort(), "max", "目标模型报告支持 Max 时，切换必须保留 Max");
});


test("Claude 模型确认期间展示待切换选择，拒绝后恢复原模型并保留后来选择", async () => {
  const h = await createUnifiedModelMenuHarness();
  h.context.thread.model = "sonnet";
  h.context.thread.nativeSettings = {
    changes: {
      model: { id: "switch", requested: "opus", previous: "sonnet", state: "confirmation" },
    },
  };
  assert.equal(h.context.currentModelId(), "opus");
  assert.equal(h.context.claudePendingSetting("model").state, "confirmation");
  h.context.thread.nativeSettings.changes.model.state = "rejected";
  assert.equal(h.context.currentModelId(), "sonnet");
  h.context.selectedModel = "legacy-haiku";
  h.context.thread.nativeSettings.changes.model.state = "applied";
  h.context.thread.model = "opus";
  assert.equal(h.context.currentModelId(), "legacy-haiku", "迟到的原生结果不能覆盖新草稿选择");
});


test("Claude 发送回执释放已提交的模型草稿，迟到回执不清除后来选择", async () => {
  const threadId = "claude-00000000-0000-4000-8000-000000000001";
  const h = await createSessionSendControllerHarness({
    key: threadId,
    initialText: "",
    backend: "claude",
    creating: false,
    creationInstanceId: "claude:wsl:fixture",
  });
  h.state.selectedModel = "opus";
  h.state.selectedEffort = "max";
  h.state.modelChoiceVersion = 3;
  const payload = { threadId, model: "opus", prompt: "原消息" };
  h.submittedDrafts.set(payload, { modelChoice: { version: 3, model: "opus", effort: "max" } });
  h.clearSubmittedDraft(payload, true);
  assert.equal(h.state.selectedModel, "");
  assert.equal(h.state.selectedEffort, "");
  h.state.selectedModel = "opus";
  h.state.selectedEffort = "high";
  h.state.modelChoiceVersion = 4;
  h.clearSubmittedDraft(payload, true);
  assert.equal(h.state.selectedModel, "opus");
  assert.equal(h.state.selectedEffort, "high", "即使重新选择相同模型，旧回执也不能清掉新等级");
});


test("新建会话发送成功后，显式权限草稿和图片不会阻止编辑框清空", async () => {
  const key = "$new";
  const image = {
    kind: "inline",
    name: "附件.png",
    mime: "image/png",
    dataUrl: "data:image/png;base64,AA==",
    size: 2,
    width: 10,
    height: 10,
  };
  const h = await createSessionSendControllerHarness({
    key,
    initialText: "原消息",
    permissionMode: "guardian-approvals",
    backend: "codex",
    creating: true,
    creationProject: "project",
    creationBackend: "codex",
    creationInstanceId: "codex:local",
    attachmentsInitial: [image],
  });
  const payload = {
    projectId: "project",
    backend: "codex",
    instanceId: "codex:local",
    prompt: "原消息",
    permissionMode: "guardian-approvals",
    images: [{ name: image.name, mime: image.mime, dataUrl: image.dataUrl, size: image.size }],
  };
  h.submittedDrafts.set(payload, {
    text: "原消息",
    skills: [],
    attachments: [image],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    permissionMode: "guardian-approvals",
  });
  h.clearSubmittedDraft(payload, true);
  assert.equal(h.prompt.value, "", "清理草稿前删除权限选择不能阻止编辑框清空");
  assert.equal(h.stats().clearedAttachments, 1);
  assert.equal(h.draftPermissionChoices.has(key), false);
});


test("SessionSendController 快/慢回执清理显式权限与撤回定时草稿时先固定编辑框快照并可靠清空", async () => {
  // 1) 快回执（persistDelete: true）：新建 Antigravity 会话带显式无限制权限与尾换行，发送成功后必须清空编辑框
  const fastNewKey = "$new";
  const fastNew = await createSessionSendControllerHarness({
    key: fastNewKey,
    initialText: "今天调整过claude的图标\n",
    permissionMode: "bypassPermissions",
    backend: "antigravity",
    creating: true,
    creationProject: "proj-1",
    creationBackend: "antigravity",
    creationInstanceId: "antigravity:wsl:cc-us",
  });
  const fastNewPayload = {
    projectId: "proj-1",
    backend: "antigravity",
    instanceId: "antigravity:wsl:cc-us",
    prompt: "今天调整过claude的图标",
    permissionMode: "bypassPermissions",
  };
  fastNew.submittedDrafts.set(fastNewPayload, {
    text: "今天调整过claude的图标\n",
    skills: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    permissionMode: "bypassPermissions",
  });
  fastNew.sendController.clearSubmittedInput(fastNewPayload, { persistDelete: true, allowModelReset: true });
  assert.equal(fastNew.prompt.value, "", "快回执删除显式权限草稿后仍必须清空编辑框内容");
  assert.equal(fastNew.drafts.has(fastNewKey), false);
  assert.equal(fastNew.draftPermissionChoices.has(fastNewKey), false);
  assert.equal(fastNew.stats().submittedClearedCalls, 1);

  // 2) 慢回执（draft-restore::clearSubmittedDraft -> composer.clearSubmittedInput）：同样必须穿透清空编辑框
  const slowNew = await createSessionSendControllerHarness({
    key: fastNewKey,
    initialText: "慢回执新建显式权限消息",
    permissionMode: "bypassPermissions",
    backend: "antigravity",
    creating: true,
    creationProject: "proj-1",
    creationBackend: "antigravity",
    creationInstanceId: "antigravity:wsl:cc-us",
  });
  const slowNewPayload = {
    projectId: "proj-1",
    backend: "antigravity",
    instanceId: "antigravity:wsl:cc-us",
    prompt: "慢回执新建显式权限消息",
    permissionMode: "bypassPermissions",
  };
  slowNew.submittedDrafts.set(slowNewPayload, {
    text: "慢回执新建显式权限消息",
    skills: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    permissionMode: "bypassPermissions",
  });
  slowNew.clearSubmittedDraft(slowNewPayload, true);
  assert.equal(slowNew.prompt.value, "", "慢回执经 composer.clearSubmittedInput 也必须清空显式权限新建编辑框");
  assert.equal(slowNew.draftPermissionChoices.has(fastNewKey), false);

  // 3) 快回执重发撤回的定时消息：deleteDraft 会删 scheduledMessageDrafts，也必须先固定快照并清空编辑框
  const schedKey = "thread-sched-1";
  const sched = await createSessionSendControllerHarness({
    key: schedKey,
    initialText: "撤回后重发的定时消息",
    scheduledMessage: { withdrawalId: "w-1", permissionMode: "auto" },
    backend: "codex",
    creating: false,
    creationInstanceId: "codex:local",
  });
  const schedPayload = { threadId: schedKey, prompt: "撤回后重发的定时消息" };
  sched.submittedDrafts.set(schedPayload, {
    text: "撤回后重发的定时消息",
    skills: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    scheduledMessage: { withdrawalId: "w-1", permissionMode: "auto" },
  });
  sched.sendController.clearSubmittedInput(schedPayload, { persistDelete: true, allowModelReset: true });
  assert.equal(sched.prompt.value, "", "重发撤回的定时消息成功后必须清空编辑框");
  assert.equal(sched.scheduledMessageDrafts.has(schedKey), false);

  // 4) 发后保护：发送后用户又改了权限或改了正文时，不得误清编辑框
  const edited = await createSessionSendControllerHarness({
    key: fastNewKey,
    initialText: "已发送后又改了的新内容",
    permissionMode: "bypassPermissions",
    backend: "antigravity",
    creating: true,
    creationProject: "proj-1",
    creationBackend: "antigravity",
    creationInstanceId: "antigravity:wsl:cc-us",
  });
  edited.submittedDrafts.set(fastNewPayload, {
    text: "今天调整过claude的图标\n",
    skills: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    permissionMode: "bypassPermissions",
  });
  edited.sendController.clearSubmittedInput(fastNewPayload, { persistDelete: true, allowModelReset: true });
  assert.equal(edited.prompt.value, "已发送后又改了的新内容", "发送后用户修改了正文时必须保留新编辑");
});


test("Claude 模型匹配优先精确值，未知或未报告等级不猜测，Codex 不扩展别名规则", async () => {
  const h = await createUnifiedModelMenuHarness();
  h.context.models.push({ model: "claude-opus-5-5", supportedReasoningEfforts: [{ reasoningEffort: "low" }] });
  assert.equal(h.context.currentModel(), h.context.models[3]);
  h.context.renderModelMenu();
  assert.deepEqual(h.choices("effort-options").map(node => node.dataset.choiceKey), ["effort:low"]);
  h.context.models.pop();
  h.context.thread.model = "claude-opus-unreported";
  h.context.renderModelMenu();
  assert.equal(h.context.currentModel(), null);
  assert.ok(h.menu.textContent.includes("原生模型列表暂未提供"));
  assert.equal(h.choices("effort-options").length, 0);
  h.context.thread.model = "claude-haiku-4-5";
  h.context.renderModelMenu();
  assert.equal(h.choices("effort-options").length, 0);
  h.context.thread = { backend: "codex", model: "claude-opus-5-5" };
  assert.equal(h.context.currentModel(), null);
  assert.equal(h.context.modelForId(""), null);
  assert.equal(h.context.modelForId(undefined), null);
});


test("Claude 新建默认等级与记住的完整模型 ID 复用同一别名目录", async () => {
  const h = await createUnifiedModelMenuHarness();
  h.context.creating = true;
  h.context.selectedId = null;
  h.context.creationBackend = "claude";
  h.context.creationInstanceId = "claude:wsl:fixture";
  h.context.selectedModel = "claude-opus-5-5";
  h.context.sharedSettingsState.settings.newChat["claude:wsl:fixture"] = { model: "claude-opus-5-5" };
  assert.equal(h.context.rememberedNewChatModel(), h.context.models[0]);
  assert.equal(h.context.currentEffort(), "high");
});


test("历史当前模型不进入共用目录，点击选择器时读取完整模型和思考深度", async () => {
  const h = await createClaudeHistoryModelMenuHarness();
  const history = h.context.loadModels();
  assert.equal(h.reads[0].payload.includeAvailable, false, "单纯显示历史不能触发能力初始化");
  h.reads[0].response.resolve({
    data: [h.catalog.data[0]],
    catalogComplete: false,
    defaultModel: "history-haiku",
    defaultReasoningEffort: "high",
  });
  await history;
  assert.equal(h.context.modelsLoadedAt, 0);
  assert.equal(h.context.models.length, 0);
  assert.equal(h.cacheWrites.length, 0, "单个历史模型不能污染实例的共用目录缓存");
  const opened = h.trigger.onclick();
  assert.equal(h.reads.length, 2, "当前模型展示不能阻止显式读取可用选项");
  assert.deepEqual({ ...h.reads[1].payload }, {
    backend: "claude",
    instanceId: "claude:wsl:history",
    threadId: h.context.selectedId,
    forceReload: false,
    includeAvailable: true,
  });
  assert.ok(h.menu.children.some(node => /正在读取/.test(node.textContent)));
  h.reads[1].response.resolve(h.catalog);
  await opened;
  assert.deepEqual(Array.from(h.context.models, model => model.model), ["history-haiku", "fixture-opus", "fixture-sonnet"]);
  assert.equal(h.context.models[1].supportedReasoningEfforts[0].reasoningEffort, "max");
  const modelOptionBtns = h.menu.querySelectorAll(".model-options button.model-option");
  assert.deepEqual(
    modelOptionBtns.map(node => node.querySelector(".model-option-label")?.textContent || node.textContent),
    ["history-haiku", "fixture-opus", "fixture-sonnet"]
  );
  assert.equal(h.context.thread.model, "history-haiku");
  assert.equal(h.context.selectedModel, "", "读取完整目录不能自行切换历史会话模型");
  assert.equal(h.cacheWrites[0][1], "claude:wsl:history");
});


test("同一实例的新建与多个历史会话共用完整模型缓存，不逐会话请求目录", async () => {
  const h = await createClaudeHistoryModelMenuHarness({ cached: true });
  const key = h.context.modelContextKey();
  await h.trigger.onclick();
  h.context.selectedId = "claude-00000000-0000-4000-8000-000000000002";
  h.context.thread = { ...h.context.thread, id: h.context.selectedId, model: "fixture-opus", reasoningEffort: "max" };
  assert.equal(h.context.modelContextKey(), key);
  await h.context.loadModels();
  h.context.creating = true;
  h.context.selectedId = null;
  h.context.thread = null;
  h.context.creationBackend = "claude";
  h.context.creationInstanceId = "claude:wsl:history";
  h.context.creationProject = "another-project";
  assert.equal(h.context.modelContextKey(), key);
  await h.context.loadModels();
  assert.equal(h.context.models.length, 3);
  assert.equal(h.reads.length, 0);
  assert.equal(h.context.modelDefaults.reasoningEffort, "", "历史会话的等级不能污染新建默认值");
});


test("点击模型菜单会在进行中的历史读取后补读完整目录，并合并重复选择请求", async () => {
  const h = await createClaudeHistoryModelMenuHarness({ cached: false });
  const history = h.context.loadModels();
  const opened = h.trigger.onclick();
  assert.equal(h.reads.length, 1);
  assert.equal(h.reads[0].payload.includeAvailable, false);
  h.reads[0].response.resolve({ data: [h.catalog.data[0]], catalogComplete: false });
  await history;
  await h.settle();
  assert.equal(h.reads.length, 2);
  assert.equal(h.reads[1].payload.includeAvailable, true);
  const repeated = h.context.loadModels(false, { includeAvailable: true });
  assert.equal(h.reads.length, 2);
  h.reads[1].response.resolve(h.catalog);
  await Promise.all([opened, repeated]);
  assert.equal(h.context.models.length, 3);
});


test("历史模型读取期间切换会话后，旧菜单不能替新实例发起能力探测", async () => {
  const h = await createClaudeHistoryModelMenuHarness({ cached: false });
  const history = h.context.loadModels();
  const opened = h.trigger.onclick();
  h.context.selectedId = "claude-00000000-0000-4000-8000-000000000002";
  h.context.appearance.sessionInstances["claude:wsl:other"] = true;
  h.context.thread = { ...h.context.thread, id: h.context.selectedId, instanceId: "claude:wsl:other" };
  h.context.models = [{ model: "other-instance-model" }];
  h.reads[0].response.resolve({ data: [h.catalog.data[0]] });
  await Promise.all([history, opened]);
  assert.equal(h.reads.length, 1);
  assert.equal(h.context.models[0].model, "other-instance-model");
});


test("历史模型目录读取失败时显示错误并保留旧目录，重新打开可重试", async () => {
  const h = await createClaudeHistoryModelMenuHarness({ cached: true, stale: true });
  const opened = h.trigger.onclick();
  h.reads[0].response.reject(new Error("模拟原生模型目录读取失败"));
  await opened;
  assert.ok(h.menu.children.some(node => /模拟原生模型目录读取失败/.test(node.textContent)));
  assert.equal(h.context.models[0].model, "history-haiku");
  assert.equal(h.context.modelLoadError, "模拟原生模型目录读取失败");
  await h.trigger.onclick();
  const retried = h.trigger.onclick();
  assert.equal(h.reads.length, 2);
  h.reads[1].response.resolve(h.catalog);
  await retried;
  assert.equal(h.context.models.length, 3);
  assert.equal(h.context.modelLoadError, "");
  assert.ok(h.menu.children.every(node => !node.className.includes("error-text")));
});


test("服务部分侧栏保留旧会话展示，完整目录及其他后端不合并旧记录", async () => {
  const previous = {
    nativeBridge: "harness",
    recent: [{ id: "old" }, { id: "known", title: "旧名" }, { id: "loose", projectId: "workspace-old" }],
    pinnedThreads: [{ id: "unpin" }, { id: "old-pin" }],
    projects: [
      { id: "p", threads: [{ id: "old" }, { id: "known", title: "旧名" }] },
      { id: "workspace-old", synthetic: true, threads: [{ id: "loose", projectId: "workspace-old" }] },
    ],
  };
  const current = {
    nativeBridge: "harness",
    complete: false,
    recent: [{ id: "known", title: "新名" }, { id: "unpin", pinned: false }],
    pinnedThreads: [],
    projects: [{ id: "p", threads: [{ id: "known", title: "新名" }] }],
  };
  await withHarnessMocks(
    {
      "features/session/capabilities.js": {
        antigravityThreadId: id => String(id || "").startsWith("antigravity-"),
        claudeThreadId: id => String(id || "").startsWith("claude-"),
      },
    },
    async loader => {
      const listStateMod = await loader.importModule("features/sidebar/list-state.js");
      const merged = listStateMod.mergeIncompleteSidebar(previous, current);
      assert.deepEqual(Array.from(merged.recent, row => row.id), ["known", "unpin", "old", "loose"]);
      assert.equal(merged.recent[0].title, "新名");
      assert.equal(merged.recent[3].projectId, null);
      assert.deepEqual(Array.from(merged.pinnedThreads, row => row.id), ["old-pin"]);
      assert.deepEqual(Array.from(merged.projects, project => project.id), ["p"]);
      assert.deepEqual(Array.from(merged.projects[0].threads, row => row.id), ["known", "old"]);
      for (const input of [{ ...current, complete: true }, { ...current, nativeBridge: "cdp" }]) {
        assert.equal(listStateMod.mergeIncompleteSidebar(previous, input), input);
      }
    },
    { globals: createWindowGlobals(createMockDocument()) }
  );
});


test("原生置顶完整时不被部分最近目录恢复，取消的旧会话仍保留在普通列表", async () => {
  const previous = {
    nativeBridge: "harness",
    recent: [{ id: "unpin", projectId: "p", pinned: true }],
    pinnedThreads: [{ id: "unpin", projectId: "p", pinned: true }, { id: "pin-only", pinned: true }],
    projects: [{ id: "p", threads: [{ id: "unpin", projectId: "p", pinned: true }] }],
  };
  const current = {
    nativeBridge: "harness",
    complete: false,
    pinnedThreadsComplete: true,
    recent: [{ id: "new-pin", pinned: true }],
    pinnedThreads: [{ id: "new-pin", pinned: true }],
    projects: [{ id: "p", threads: [] }],
  };
  await withHarnessMocks(
    {
      "features/session/capabilities.js": {
        antigravityThreadId: id => String(id || "").startsWith("antigravity-"),
        claudeThreadId: id => String(id || "").startsWith("claude-"),
      },
    },
    async loader => {
      const listStateMod = await loader.importModule("features/sidebar/list-state.js");
      const merged = listStateMod.mergeIncompleteSidebar(previous, current);
      assert.deepEqual(Array.from(merged.pinnedThreads, row => row.id), ["new-pin"]);
      assert.equal(merged.recent.find(row => row.id === "unpin").pinned, false);
      assert.equal(merged.recent.find(row => row.id === "pin-only").pinned, false);
      assert.equal(merged.projects[0].threads[0].pinned, false);
      assert.equal(new Set(merged.recent.map(row => row.id)).size, merged.recent.length);
      const empty = listStateMod.mergeIncompleteSidebar(previous, { ...current, recent: [], pinnedThreads: [] });
      assert.equal(empty.pinnedThreads.length, 0, "原生取消全部置顶后不能复活旧置顶");
    },
    { globals: createWindowGlobals(createMockDocument()) }
  );
});


test("旧服务缓存去除合成项目后仍保留无项目会话及已有项目名称和顺序", async () => {
  await withHarnessMocks(
    {
      "core/pane-registry.js": createPaneRegistryMock(),
      "core/stores.js": { readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop } },
      "features/approval-state.js": { blockingRequestState: () => null },
      "features/queue/state.js": createQueueStateMock(),
      "features/session/capabilities.js": createCapabilitiesMock(),
      "features/session/instances.js": {
        availableSessionInstances: () => [],
        normalizeInstanceId: id => id,
      },
      "features/session/related-state.js": createRelatedStateMock(),
      "features/sidebar/list-state.js": { sidebar: null },
    },
    async loader => {
      const cacheMod = await loader.importModule("features/session/thread-cache.js");
      const snapshot = cacheMod.sidebarSnapshot({
        nativeBridge: "harness",
        recent: [
          {
            id: "loose",
            projectId: "workspace-old",
            externalWriter: true,
            displayStatus: { state: "occupied", label: "旧占用状态" },
          },
          { id: "assigned", projectId: "saved-z" },
        ],
        pinnedThreads: [{ id: "pinned-loose", projectId: "workspace-old" }],
        projects: [
          { id: "saved-z", name: "已保存项目", threads: [{ id: "assigned", projectId: "saved-z" }] },
          { id: "workspace-old", name: "new-chat", synthetic: true, threads: [{ id: "loose" }] },
          { id: "saved-a", name: "空项目", threads: [] },
        ],
      });
      assert.deepEqual(Array.from(snapshot.projects, project => project.id), ["saved-z", "saved-a"]);
      assert.equal(snapshot.recent[0].projectId, null);
      assert.equal(snapshot.recent[0].externalWriter, undefined);
      assert.equal(snapshot.recent[0].displayStatus, undefined);
      assert.equal(snapshot.recent[1].projectId, "saved-z");
      assert.equal(snapshot.pinnedThreads[0].projectId, null);
      assert.equal(snapshot.projects[0].name, "已保存项目");
    },
    { globals: createWindowGlobals(createMockDocument()) }
  );
});
