import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createHarnessModuleLoader as rawCreateHarnessModuleLoader,
} from "../harness-esm-loader.mjs";
import { visibleTaskTurn } from "../../assets/harness/background-tasks.js";

const HARNESS_ASSET_ROOT = resolve(import.meta.dirname, "../../assets/harness");
const moduleExportNamesCache = new Map();
let moduleExportProbeQueue = Promise.resolve();

function createExportProbeGlobals() {
  const noopFn = () => {};
  const makeStubNode = () => ({
    nodeType: 1,
    tagName: "DIV",
    style: { setProperty: noopFn, removeProperty: noopFn },
    dataset: {},
    classList: { add: noopFn, remove: noopFn, toggle: () => false, contains: () => false },
    attributes: new Map(),
    setAttribute: noopFn,
    getAttribute: () => null,
    removeAttribute: noopFn,
    append: noopFn,
    appendChild: x => x,
    replaceChildren: noopFn,
    remove: noopFn,
    contains: () => false,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    addEventListener: noopFn,
    removeEventListener: noopFn,
    dispatchEvent: () => true,
  });
  const doc = {
    hidden: false,
    visibilityState: "visible",
    readyState: "complete",
    activeElement: null,
    documentElement: makeStubNode(),
    head: makeStubNode(),
    body: makeStubNode(),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: () => makeStubNode(),
    createElementNS: () => makeStubNode(),
    createTextNode: text => ({ nodeType: 3, textContent: String(text || "") }),
    createDocumentFragment: () => makeStubNode(),
    addEventListener: noopFn,
    removeEventListener: noopFn,
    dispatchEvent: () => true,
  };
  const loc = {
    href: "http://127.0.0.1:45223/",
    origin: "http://127.0.0.1:45223",
    protocol: "http:",
    host: "127.0.0.1:45223",
    hostname: "127.0.0.1",
    port: "45223",
    pathname: "/",
    search: "",
    hash: "",
  };
  const storageStub = {
    length: 0,
    key: () => null,
    getItem: () => null,
    setItem: noopFn,
    removeItem: noopFn,
    clear: noopFn,
  };
  const matchMedia = () => ({ matches: false, addEventListener: noopFn, removeEventListener: noopFn });
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    document: doc,
    location: loc,
    localStorage: storageStub,
    sessionStorage: storageStub,
    matchMedia,
    addEventListener: noopFn,
    removeEventListener: noopFn,
    dispatchEvent: () => true,
    getComputedStyle: () => ({ getPropertyValue: () => "", fontSize: "14px" }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noopFn,
    setTimeout: () => 0,
    clearTimeout: noopFn,
    setInterval: () => 0,
    clearInterval: noopFn,
  };
  win.window = win;
  win.self = win;
  win.top = win;
  return {
    window: win,
    self: win,
    document: doc,
    location: loc,
    localStorage: storageStub,
    sessionStorage: storageStub,
    matchMedia,
    getComputedStyle: win.getComputedStyle,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    setInterval: win.setInterval,
    clearInterval: win.clearInterval,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    HTMLElement: class {},
    Element: class {},
    Node: class {},
    EventSource: { CONNECTING: 0, OPEN: 1, CLOSED: 2 },
  };
}

// 通过原生 ESM import() 加载真实模块获取具名导出清单（走 Node 内核加载器，零源码文本读取）。
async function probeModuleExportNames(spec) {
  const rel = String(spec || "").replace(/^\/+/, "");
  if (moduleExportNamesCache.has(rel)) return moduleExportNamesCache.get(rel);
  if (!/\.m?js$/i.test(rel)) {
    moduleExportNamesCache.set(rel, []);
    return [];
  }
  const absPath = resolve(HARNESS_ASSET_ROOT, rel);
  if (!existsSync(absPath)) {
    moduleExportNamesCache.set(rel, []);
    return [];
  }
  const run = async () => {
    if (moduleExportNamesCache.has(rel)) return moduleExportNamesCache.get(rel);
    const probeGlobals = createExportProbeGlobals();
    const saved = [];
    for (const [key, value] of Object.entries(probeGlobals)) {
      const existed = Object.prototype.hasOwnProperty.call(globalThis, key);
      const desc = existed ? Object.getOwnPropertyDescriptor(globalThis, key) : undefined;
      saved.push([key, existed, desc]);
      Object.defineProperty(globalThis, key, { value, writable: true, enumerable: true, configurable: true });
    }
    let names = [];
    try {
      const mod = await import(pathToFileURL(absPath).href);
      names = Object.keys(mod).filter(name => name !== "default");
    } finally {
      for (let i = saved.length - 1; i >= 0; i--) {
        const [key, existed, desc] = saved[i];
        if (existed && desc) Object.defineProperty(globalThis, key, desc);
        else delete globalThis[key];
      }
    }
    moduleExportNamesCache.set(rel, names);
    return names;
  };
  const task = moduleExportProbeQueue.then(run, run);
  moduleExportProbeQueue = task.catch(() => {});
  return task;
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
    this.value = "";
    this.title = "";
    this.placeholder = "";
    this.id = "";
    this.type = "";
    this.open = false;
    this.returnValue = "";
    this.isConnected = true;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.offsetWidth = 240;
    this.clientWidth = 240;
    this.selectionStart = 0;
    this.selectionEnd = 0;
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
  get ownerDocument() { return globalThis.document; }
  get classList() {
    const n = this;
    return {
      add(...ls) {
        const s = new Set(n.className.split(/\s+/).filter(Boolean));
        ls.forEach(x => x && s.add(x));
        n.className = [...s].join(" ");
      },
      remove(...ls) {
        const s = new Set(n.className.split(/\s+/).filter(Boolean));
        ls.forEach(x => s.delete(x));
        n.className = [...s].join(" ");
      },
      toggle(x, f) {
        const s = new Set(n.className.split(/\s+/).filter(Boolean));
        const on = f === undefined ? !s.has(x) : Boolean(f);
        if (on) s.add(x); else s.delete(x);
        n.className = [...s].join(" ");
        return on;
      },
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
  insertBefore(node, ref) {
    if (!node) return node;
    if (node.parentNode && Array.isArray(node.parentNode.children)) {
      const idx = node.parentNode.children.indexOf(node);
      if (idx >= 0) node.parentNode.children.splice(idx, 1);
    }
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, node);
    else this.children.push(node);
    node.parentNode = this;
    node.parentElement = this;
    node.parent = this;
    return node;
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
    if (p && Array.isArray(p.children)) {
      const idx = p.children.indexOf(this);
      if (idx >= 0) p.children.splice(idx, 1);
    }
    this.parentNode = null;
    this.parentElement = null;
    this.parent = null;
    this.isConnected = false;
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
  setAttribute(k, v) { this.attributes[k] = String(v); if (k === "id") this.id = String(v); }
  getAttribute(k) { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; }
  hasAttribute(k) { return Object.hasOwn(this.attributes, k); }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(ev) {
    for (const fn of this.listeners.get(ev?.type) || []) fn(ev);
    return true;
  }
  click() {
    this.onclick?.({ target: this, currentTarget: this, preventDefault: noop, stopPropagation: noop });
    for (const fn of this.listeners.get("click") || []) {
      fn({ target: this, currentTarget: this, preventDefault: noop, stopPropagation: noop });
    }
  }
  focus() {}
  blur() {}
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  setRangeText(replacement, start = 0, end = this.value.length) {
    this.value = this.value.slice(0, start) + replacement + this.value.slice(end);
  }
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
      if (s.startsWith(".")) return Boolean(node.classList?.contains(s.slice(1)));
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
      if (s === "dialog[open]") return node.tagName === "DIALOG" && node.open;
      if (s.startsWith("#")) return node.id === s.slice(1);
      if (s.startsWith(".")) return Boolean(node.classList?.contains(s.slice(1)));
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
  n.type = "button";
  if (label) n.setAttribute("aria-label", label);
  if (typeof action === "function") n.onclick = action;
  return n;
};

function createBaseBrowserGlobals(overrides = {}) {
  const body = makeEl("body");
  const documentElement = makeEl("html");
  const doc = {
    hidden: false,
    body,
    documentElement,
    activeElement: body,
    createElement: tag => makeEl(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
    getElementById: id => body.querySelector(`#${id}`) || makeEl("div"),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener: noop,
    removeEventListener: noop,
    ...(overrides.document || {}),
  };
  const win = {
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    ...(overrides.window || {}),
  };
  const loc = {
    origin: "http://127.0.0.1:45222",
    href: "http://127.0.0.1:45222/",
    pathname: "/",
    search: "",
    hash: "",
    ...(overrides.location || {}),
  };
  const hist = {
    state: null,
    replaceState: noop,
    pushState: noop,
    ...(overrides.history || {}),
  };
  return {
    document: doc,
    window: win,
    location: loc,
    history: hist,
    navigator: { onLine: true, ...(overrides.navigator || {}) },
    sessionStorage: overrides.sessionStorage || createMemoryStorage(),
    localStorage: overrides.localStorage || createMemoryStorage(),
    matchMedia: win.matchMedia,
    EventSource: overrides.EventSource || { OPEN: 1, CONNECTING: 0, CLOSED: 2 },
    requestAnimationFrame: overrides.requestAnimationFrame || (fn => { fn(); return 1; }),
    cancelAnimationFrame: overrides.cancelAnimationFrame || noop,
    ResizeObserver: overrides.ResizeObserver || class { observe() {} disconnect() {} },
    ...overrides.extra,
  };
}

function localInputFixtures() {
  return [
    { kind: "file", name: "需求说明.txt", size: 3, files: [{ path: "需求说明.txt", data: "YWJj" }], directories: [] },
    { kind: "folder", name: "素材", size: 2, files: [{ path: "子目录/a.txt", data: "aGk=" }],
      directories: ["子目录", "空目录"] },
    { kind: "folder", name: "空文件夹", size: 0, files: [], directories: [] }
  ];
}

// 边界模块默认导出表：仅当测试显式 mock 对应边界模块时自动补齐该模块的完整 ESM 导出表面，
// 避免被测真实模块间接导入其他命名导出时因缺键触发链接期 SyntaxError；未列出的模块一律按真实 ESM 加载。
function mergeMockWithDefaults(defaults, override) {
  const out = {};
  for (const src of [defaults, override]) {
    if (!src || typeof src !== "object") continue;
    for (const key of Object.getOwnPropertyNames(src)) {
      Object.defineProperty(out, key, Object.getOwnPropertyDescriptor(src, key));
    }
  }
  return out;
}

function getBoundaryMockDefaults(spec) {
  switch (spec) {
    case "core/pane-registry.js":
      return {
        abortAllPaneReads: noop,
        canMainPaneTakeFocus: () => false,
        canPaneTakeFocus: () => false,
        cancelPaneOptimizationsForThread: noop,
        clearAllPaneAttachments: noop,
        clearPaneDispatchErrors: noop,
        closeAllPaneMenus: noop,
        closeAllSidePaneMenus: noop,
        conversationPaneFromNode: () => null,
        dispatchToSubscribedPanes: noop,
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
        readMainComposerState: () => ({ selectedModel: "", selectedEffort: "" }),
        readMainSessionState: () => ({ selectedId: null, creating: false, thread: null, turns: new Map() }),
        refitAllPaneMenus: noop,
        refitAllSidePaneMenus: noop,
        registerConversationPane: noop,
        registerMainConversationPane: noop,
        reportPaneHandlerError: noop,
        setFocusedConversationPane: noop,
        syncAllSidePanePresences: noop,
        unregisterConversationPane: noop,
        unregisterMainConversationPane: noop,
      };
    case "ui/popup.js":
      return {
        activePopup: null,
        cancelPendingPopup: noop,
        closeAppMenus: noop,
        closePopup: noop,
        contextMenuPointerPosition: () => null,
        fitPopup: noop,
        hasPendingPopup: () => false,
        isKeyboardContextMenuEvent: () => false,
        openDeferredPopup: noop,
        openPopup: noop,
        pendingPopup: null,
        registerAppMenuCloser: noop,
        registerSelectCommitter: noop,
        renderPopup: noop,
        resolveContextMenuPopupOptions: opts => opts || {},
        setActivePopup: noop,
        togglePopup: noop,
      };
    case "ui/icons.js":
      return {
        icon: name => makeEl("span", `ui-icon-${name}`),
        installSessionActiveAnimationSync: noop,
        productLogo: () => makeEl("img"),
        productLogoSrc: () => "/icons/elves-logo.svg",
        promptOptimizationIcon: () => makeEl("span", "ui-icon-opt"),
        syncProductLogos: noop,
        syncSessionActiveAnimations: noop,
      };
    case "ui/tooltip.js":
      return {
        HOVER_POPUP_DELAY_MS: 300,
        composerTooltips: { update: noop, bind: noop, dispose: noop },
        dismissPinnedRichTooltip: noop,
        installComposerTooltips: () => ({ update: noop, bind: noop, dispose: noop }),
        installRichHoverTooltip: noop,
        setComposerTooltips: noop,
        sideTooltipPoint: () => null,
      };
    case "ui/button.js":
      return {
        BUTTON_HEIGHTS: { sm: 32, md: 36, lg: 40 },
        BUTTON_MIN_WIDTHS: { sm: 48, md: 54, lg: 60 },
        BUTTON_SIZES: ["sm", "md", "lg"],
        BUTTON_VARIANTS: ["secondary", "primary", "text", "danger", "danger-soft", "accent"],
        applyButton: node => node,
        createButton: ({ label, accessibleLabel, className, onClick } = {}) => makeBtn(label || "", accessibleLabel || "", onClick || noop, className || ""),
        setButtonLabel: (node, label) => { if (node) node.textContent = label; },
        setButtonLoading: noop,
      };
    case "ui/clipboard.js":
      return {
        copyImage: async () => true,
        copyRichContent: async () => true,
        copyText: async () => true,
        readClipboardContent: async () => null,
        readClipboardText: async () => "",
        serializeRichSkillSelection: () => "",
      };
    case "ui/select.js":
      return {
        commitSelectValue: noop,
        createSelectComponent: () => ({ selectControl: () => makeEl("button"), setSelectValue: noop, setSelectOptions: noop, commitSelectValue: noop }),
        selectControl: id => { const el = makeEl("button"); if (id) el.id = id; return el; },
        setSelectOptions: noop,
        setSelectValue: noop,
      };
    case "features/shell-state.js":
      return {
        announceAppReady: noop,
        closeMobileSidebar: noop,
        composerScroll: null,
        desktopSidebarOpen: true,
        loginPageCleanup: null,
        messagesResizeObserver: null,
        messagesWidthAnchor: null,
        sessionMenu: null,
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
        sidebarLayoutCleanup: null,
        syncAppearanceThemeControls: noop,
        syncRelatedSidebarLayout: null,
        taskPlanScroll: null,
        workspaceOpenIn: null,
      };
    case "features/session/related-state.js":
      return {
        conversationHistoryKey: "elvesConversationPosition",
        conversationHistoryPosition: () => null,
        persistRelatedOperations: noop,
        relatedBackPending: false,
        relatedExitTransition: null,
        relatedHistoryKey: "elvesRelatedSession",
        relatedMenuTimer: null,
        relatedNavigationOwner: "test-owner",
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
        sideCreationHistoryKey: "elvesSideCreation",
        sideCreationView: null,
        stopRelatedSessionTimers: noop,
        syncRelatedMenuCapabilities: noop,
        syncSideThreadUnread: noop,
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
        transientHistoryView: null,
      };
    case "features/session/thread-cache.js":
      return {
        applyCachedModelCatalog: noop,
        cacheDisplayData: noop,
        cachedModelCatalogs: new Map(),
        cachedReadingPosition: () => null,
        captureModelCatalogRestoreState: () => null,
        clearCachedModelCatalogs: noop,
        clearReadViews: asyncNoop,
        currentThreadDisplay: () => null,
        discardPersistentThreadDisplay: noop,
        hasPersistentModelCatalogReader: () => false,
        invalidateModelCatalog: noop,
        markCachedModelCatalogStale: noop,
        modelCatalogCacheKey: () => "",
        normalizeCachedModelCatalog: v => v,
        optionalCachedRead: async () => null,
        peekCachedModelCatalog: () => null,
        persistentThreadDisplayAllowed: () => false,
        readCachedInstanceModels: async () => null,
        readCachedModelCatalog: async () => null,
        readScope: null,
        readingPosition: () => ({ followMessages: true, scrollTop: 0, anchor: null }),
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
        threadEphemeralState: () => undefined,
        validModelCatalogSnapshot: () => false,
        warmCachedModelCatalogs: asyncNoop,
        workspaceViewCache: new Map(),
      };
    case "features/api.js":
      return {
        api: async () => ({}),
        operationErrorState: err => err?.operationState || "failed",
        promoteReadPriority: noop,
        receiptResultState: r => r?.state || "unknown",
      };
    case "features/composer/prompt-editor.js":
      return {
        composerPrompt: text => text,
        effortLabels: {},
        focusPromptEditor: noop,
        focusPromptEnd: noop,
        forgetPromptCanonicalText: noop,
        getPromptPmView: () => null,
        installPromptEditor: noop,
        promptBoundaryOffset: () => 0,
        promptDomText: el => el?.value || "",
        promptFileMentionPlacements: () => [],
        promptPlainText: el => el?.value || "",
        promptSelection: () => ({ start: 0, end: 0 }),
        promptSkillPlacements: () => [],
        promptSlashSegmentStart: () => -1,
        promptSlashSnapshot: () => null,
        promptTokenPlacements: () => [],
        promptTokensBeforeBoundary: () => [],
        requestPromptEndFocus: noop,
        resizeEditorInput: noop,
        resolvePromptSelectionRange: () => null,
        restorePromptCanonicalContent: noop,
        sameSkills: () => true,
        serializeComposerPromptParts: text => ({ prompt: text, skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
        serializePromptSelectionForClipboard: () => null,
        setPromptSelection: noop,
        skillIdentity: s => `${s?.name || ""}\0${s?.path || ""}`,
        skillNodeKey: () => "",
        skillToken: () => "",
        skillVisibleName: s => s?.displayName || s?.name || "",
        syncPromptContent: (el, val) => { if (el) el.value = String(val ?? ""); },
        syncPromptTrailingBreak: noop,
        syncRequestedPromptEndFocus: noop,
        syncSelectedSkillsFromPrompt: noop,
        writePromptContent: (el, val) => { if (el) el.value = String(val ?? ""); },
      };
    default:
      return null;
  }
}

function prepareBoundaryMocks(mocks = {}) {
  const prepared = {};
  for (const [key, value] of Object.entries(mocks || {})) {
    const defaults = getBoundaryMockDefaults(key);
    prepared[key] = defaults ? mergeMockWithDefaults(defaults, value) : mergeMockWithDefaults({}, value);
  }
  return prepared;
}

function createHarnessModuleLoader({ mocks = {}, globals = {}, ...rest } = {}) {
  const preparedMocks = prepareBoundaryMocks(mocks);
  const mockEntries = Object.entries(preparedMocks);
  const rawLoader = rawCreateHarnessModuleLoader({ mocks: preparedMocks, globals, ...rest });
  let padPromise = null;
  const ensurePadded = () => {
    if (!padPromise) {
      padPromise = (async () => {
        for (const [key, merged] of mockEntries) {
          if (!merged || typeof merged !== "object" || Array.isArray(merged)) continue;
          // 仅为调用方显式 mock 的边界模块补全其剩余导出符号（默认 noop），未在 mocks 中声明的模块 100% 走真实生产源码。
          for (const exportName of await probeModuleExportNames(key)) {
            if (!Object.prototype.hasOwnProperty.call(merged, exportName)) {
              merged[exportName] = noop;
            }
          }
        }
      })();
    }
    return padPromise;
  };
  return {
    instanceId: rawLoader.instanceId,
    assetRoot: rawLoader.assetRoot,
    async importModule(relPath) {
      await ensurePadded();
      return rawLoader.importModule(relPath);
    },
    dispose() {
      rawLoader.dispose();
    },
  };
}

async function withHarnessMocks(mocks, fn, options = {}) {
  const loader = createHarnessModuleLoader({ ...options, mocks });
  try {
    return await fn(loader);
  } finally {
    loader.dispose();
  }
}

// ---------------------------------------------------------------------------
// Group A Harness：真实 capabilities + related + session-send-controller + session-composer
// ---------------------------------------------------------------------------

async function createThreadOwnershipHarness({ claude = false, remote = false, legacyServer = false } = {}) {
  const focusCalls = [], notices = [], reads = [], confirms = [], calls = [];
  let resolveRead, rejectRead, resolveApi, rejectApi, confirmAnswer = true;
  const nodes = new Map([
    ".workspace", "#composer", "#thread-ownership", "#thread-ownership-retry",
    "#thread-ownership-release", "#side-thread-expired", "#open-sidebar", "#connection-state",
    "#open-session-tools", "#related-session-back", "#pending-area", "#prompt",
  ].map(key => [key, makeEl("div")]));
  const draft = { text: "保留未发送草稿", attachments: [{ name: "kept.png" }] };
  const queue = [{ id: "queued", text: "保留排队消息" }];

  const prompt = nodes.get("#prompt");
  prompt.value = draft.text;
  prompt.disabled = true;
  prompt.focus = options => focusCalls.push(options);

  let selectedId = "owned";
  let selectionVersion = 1;
  let selectionToken = "selection-a";
  let scope = "device-a";
  let expired = false;
  let thread = claude
    ? {
        id: "owned",
        backend: "claude",
        externalWriter: true,
        readOnly: true,
        externalHolders: [
          { pid: 4242, kind: "interactive", entrypoint: "cli" },
          { pid: 4300, kind: "bg", entrypoint: "cli" },
        ],
      }
    : { id: "owned", backend: "codex", externalWriter: true, readOnly: true };

  const paneRefs = {
    form: nodes.get("#composer"),
    ownershipBanner: nodes.get("#thread-ownership"),
    expiredBanner: nodes.get("#side-thread-expired"),
    pendingArea: nodes.get("#pending-area"),
    prompt,
  };
  const mainPane = {
    primaryMain: true,
    get bindingEpoch() { return selectionVersion; },
    get bindingToken() { return selectionToken; },
    get threadId() { return selectedId; },
    state: {
      get selectedId() { return selectedId; },
      get thread() { return thread; },
      get selectionVersion() { return selectionVersion; },
      get selectionToken() { return selectionToken; },
      turns: new Map(),
      creating: false,
    },
    reloadThread() {
      reads.push(selectedId);
      return new Promise((resolve, reject) => { resolveRead = resolve; rejectRead = reject; });
    },
  };

  const globals = createBaseBrowserGlobals();
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": {
        $: key => nodes.get(key) || null,
        element: makeEl,
        button: makeBtn,
      },
      "ui/dialog.js": {
        confirmAction: async (...args) => { confirms.push(args); return confirmAnswer; },
      },
      "ui/notice.js": {
        notice: (message, error) => notices.push({ message, error }),
        syncNoticeOwner: noop,
      },
      "ui/popup.js": {
        activePopup: null, closePopup: noop, fitPopup: noop, openPopup: noop, renderPopup: noop, togglePopup: noop,
      },
      "ui/tooltip.js": {
        composerTooltips: { update: noop },
        installComposerTooltips: noop,
        setComposerTooltips: noop,
      },
      "core/util.js": {
        randomId: () => "request-1",
      },
      "core/pane-registry.js": {
        readMainSessionState: () => ({
          selectedId,
          thread,
          creating: false,
          selectionVersion,
          selectionToken,
          turns: mainPane.state.turns,
        }),
        getMainPaneRef: name => paneRefs[name] || null,
        getMainConversationPane: () => mainPane,
        getConversationPanesForThread: () => [mainPane],
        getSubscribedConversationPanes: () => [mainPane],
        conversationPaneFromNode: () => mainPane,
        canPaneTakeFocus: () => true,
        canMainPaneTakeFocus: () => true,
        setFocusedConversationPane: noop,
        dispatchToSubscribedPanes: noop,
      },
      "features/api.js": {
        api: (path, body, id) => {
          calls.push({ path, body, id });
          return new Promise((resolve, reject) => { resolveApi = resolve; rejectApi = reject; });
        },
        operationErrorState: err => err?.operationState || "failed",
        receiptResultState: r => r?.state || "unknown",
      },
      "features/session/side-panel.js": { syncSideThreadPresence: noop },
      "features/session/thread-display.js": { syncRelatedModelDisplay: noop, rememberThreadDisplay: noop },
      "features/shell-state.js": {
        sessionMenu: null,
        sessionTools: undefined,
        setSessionMenu: noop,
        syncRelatedSidebarLayout: null,
      },
      "features/composer/prompt-editor.js": {
        composerPrompt: text => text,
        focusPromptEditor: (el, { canTakeFocus } = {}) => {
          if (typeof canTakeFocus === "function" && !canTakeFocus()) return false;
          el?.focus?.({ preventScroll: true });
          return true;
        },
        promptPlainText: el => el?.value || "",
        resizeEditorInput: noop,
        sameSkills: () => true,
        syncSelectedSkillsFromPrompt: noop,
        writePromptContent: (el, text) => { if (el) el.value = text; },
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, capMod, relatedMod, relatedStateMod, sendCtrlMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/session/capabilities.js"),
    loader.importModule("features/session/related.js"),
    loader.importModule("features/session/related-state.js"),
    loader.importModule("features/composer/session-send-controller.js"),
  ]);

  // remote 只改变传输类型：用户要求网页、手机和 Android 与本机客户端一样提供“关闭其他占用”；
  // legacyServer 模拟尚未声明该能力的旧后台（如 Android 内置网页比服务端新）。
  const initialSession = {
    readOnly: false,
    device: { id: "device-a" },
    transport: remote ? "remote" : "desktop",
    capabilities: legacyServer ? {} : { releaseExternalHolders: true },
  };
  stateMod.setSession(initialSession);
  stateMod.setConnected(true);
  stateMod.setPageLeaving(false);
  stateMod.setNativeConnectionVersion(4);
  relatedStateMod.setRelatedSessionView(null);
  relatedStateMod.relatedThreadViews.clear();

  const sendState = {
    selectedSkills: [],
    selectedFileMentions: [],
    selectedInlineQuotes: [],
    quotedReferences: [],
    selectedGoal: null,
    selectedScheduledAt: null,
    selectedModel: "",
    selectedEffort: "",
    modelChoiceVersion: 0,
    sending: false,
    sendingPayload: null,
    sendingSubmission: null,
    stopping: false,
    compactingSubmit: false,
  };

  const sendController = sendCtrlMod.createSessionSendController({
    pane: mainPane,
    capabilities: { fixedThread: false, allowCreating: true },
    getThreadId: () => selectedId,
    isCreating: () => false,
    getOwnerScope: () => scope,
    getDraftKey: () => selectedId,
    dom: {
      prompt,
      optimizeBtn: makeEl("button"),
      fastBtn: makeEl("button"),
      ownershipRetryBtn: nodes.get("#thread-ownership-retry"),
      ownershipReleaseBtn: nodes.get("#thread-ownership-release"),
      permissionsBtn: null,
      projectSelect: null,
    },
    state: sendState,
    attachments: { isLoading: () => false, snapshot: () => [], localInputsPayload: () => [], imagesPayload: () => [] },
    isDisposed: () => false,
    isScopeValid: () => true,
    isReadOnly: () => capMod.threadReadOnly(),
    activeThread: () => thread,
    activePaneBackend: () => thread?.backend || "codex",
    activePaneInstanceId: () => "",
    effectiveModelId: () => "",
    effectiveEffort: () => "",
    canTakeFocus: () => true,
    updateComposer: noop,
    renderPendingArea: noop,
    loadScheduledMessages: asyncNoop,
  });
  registerCleanup(() => sendController.dispose());

  relatedMod.syncRelatedSessionLayout();
  sendController.syncOwnershipButtons();

  const context = {
    draft,
    queue,
    get selectedId() { return selectedId; },
    set selectedId(v) { selectedId = v; },
    get selectionVersion() { return selectionVersion; },
    set selectionVersion(v) { selectionVersion = v; },
    get selectionToken() { return selectionToken; },
    set selectionToken(v) { selectionToken = v; },
    get scope() { return scope; },
    set scope(v) { scope = v; },
    get expired() { return expired; },
    set expired(v) { expired = v; },
    get thread() { return thread; },
    set thread(v) { thread = v; },
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get connected() { return stateMod.getConnected(); },
    set connected(v) { stateMod.setConnected(v); },
    get nativeConnectionVersion() { return stateMod.getNativeConnectionVersion(); },
    set nativeConnectionVersion(v) { stateMod.setNativeConnectionVersion(v); },
    threadOwnedElsewhere: (...args) => capMod.threadOwnedElsewhere(...args),
    threadReadOnly: (...args) => capMod.threadReadOnly(...args),
    syncRelatedSessionLayout: () => relatedMod.syncRelatedSessionLayout(),
    renderThreadOwnership: () => sendController.syncOwnershipButtons(),
    retryThreadOwnership: () => sendController.retryOwnership(),
    releaseThreadHolders: () => sendController.releaseOwnership(),
  };

  return {
    context, nodes, focusCalls, notices, reads, draft, queue, confirms, calls,
    answer(value) { confirmAnswer = value; },
    respond(value) { resolveApi(value); },
    fail(error) { rejectApi(error); },
    resolve() { resolveRead(); },
    reject(error) { rejectRead(error); },
    release() {
      thread = { ...thread, externalWriter: false, readOnly: false, externalHolders: undefined };
      prompt.disabled = false;
      relatedMod.syncRelatedSessionLayout();
    },
  };
}

// 辅助：通过真实 features/composer/session-composer.js 挂载并检验 DOM 节点与状态
async function createRealSessionComposerFixture({
  sessionReadOnly = false,
  locked = false,
  connected = true,
  thread = { id: "t-1", backend: "antigravity" },
  selectedId = "t-1",
  creating = false,
} = {}) {
  const host = makeEl("div", "conversation-host");
  const mainState = {
    selectedId,
    creating,
    thread,
    turns: new Map(),
    selectionVersion: 1,
    selectionToken: "tok-1",
  };
  let isSessionReadOnly = sessionReadOnly;
  let isLocked = locked;
  let isConnected = connected;
  const pane = {
    id: "main-pane",
    primaryMain: true,
    mode: "main",
    root: host,
    capabilities: { allowCreating: true, fixedThread: false, allowEdit: true, queuedEdit: true, semanticIds: true },
    get threadId() { return mainState.selectedId; },
    get creating() { return mainState.creating; },
    get bindingEpoch() { return mainState.selectionVersion; },
    get bindingToken() { return mainState.selectionToken; },
    state: mainState,
    refs: { root: host },
    isActiveThread: () => false,
    reloadThread: asyncNoop,
    scheduleMessages: noop,
    renderMessages: noop,
    syncTabState: noop,
  };
  const globals = createBaseBrowserGlobals();
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
      "ui/button.js": {
        createButton: ({ label, accessibleLabel, className, onClick }) => {
          const btn = makeBtn(label || "", accessibleLabel || "", onClick || noop, className || "");
          return btn;
        },
      },
      "ui/icons.js": {
        icon: name => makeEl("span", `ui-icon ui-icon-${name}`),
        promptOptimizationIcon: () => makeEl("span", "ui-icon-opt"),
      },
      "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
      "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, renderPopup: noop, togglePopup: noop },
      "ui/select.js": {
        selectControl: (id, label) => {
          const el = makeEl("button", "ui-select");
          if (id) el.id = id;
          el.setAttribute("aria-label", label || "");
          return el;
        },
        setSelectValue: noop,
      },
      "ui/tooltip.js": {
        composerTooltips: { update: noop, bind: noop, dispose: noop },
        installComposerTooltips: () => ({ update: noop, bind: noop, dispose: noop }),
        setComposerTooltips: noop,
      },
      "ui/clipboard.js": { copyText: async () => true, copyRichContent: async () => true },
      "core/overlay-coordinator.js": { registerOverlay: () => noop },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getMainConversationPane: () => pane,
        getMainPaneRef: () => null,
        canPaneTakeFocus: () => true,
        setFocusedConversationPane: noop,
      },
      "attachments.js": {
        LONG_PASTE_TEXT_THRESHOLD: 2000,
        createComposerAttachmentsController: () => ({
          root: makeEl("div", "attachments-area"),
          hasAttachments: () => false,
          localInputsPayload: () => [],
          imagesPayload: () => [],
          snapshot: () => [],
          isLoading: () => false,
          isConvertingStagedImages: () => false,
          stagedImageConversionNote: () => "",
          canInlineStagedImages: () => false,
          inlineStagedImages: asyncNoop,
          setDisabled: noop,
          canAddLocalInputs: () => true,
          canAddImages: () => true,
          chooseLocalInputs: asyncNoop,
          chooseImages: noop,
          clear: noop,
          restore: noop,
          dispose: noop,
        }),
      },
      "features/composer/prompt-editor.js": {
        composerPrompt: text => text,
        focusPromptEditor: noop,
        getPromptPmView: () => null,
        installPromptEditor: noop,
        promptPlainText: el => el?._text || "",
        promptSelection: () => ({ start: 0, end: 0 }),
        resizeEditorInput: noop,
        sameSkills: () => true,
        serializeComposerPromptParts: text => ({ prompt: text, skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
        serializePromptSelectionForClipboard: () => null,
        setPromptSelection: noop,
        syncPromptContent: (el, val) => { if (el) el._text = String(val ?? ""); },
        syncSelectedSkillsFromPrompt: noop,
        writePromptContent: (el, val) => { if (el) el._text = String(val ?? ""); },
      },
      "features/composer/session-aux-controller.js": {
        createSessionAuxController: () => new Proxy({
          dispose: noop,
        }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/composer/session-menu-controller.js": {
        createSessionMenuController: () => new Proxy({
          dispose: noop,
        }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/composer/session-send-controller.js": {
        createSessionSendController: () => new Proxy({
          isFastWriting: () => false,
          hasPendingReceipt: () => false,
          currentPendingReceipt: () => null,
          isReceiptSending: () => false,
          goalComposerReason: () => "",
          evaluateActionGuards: () => null,
          dispose: noop,
        }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/sidebar/deletion-state.js": {
        threadDeletionLocked: () => isLocked,
        threadDeleted: () => false,
        threadDeletions: new Map(),
        threadDeletionKey: id => id,
      },
      "features/session/capabilities.js": {
        activeBackend: () => thread?.backend || "antigravity",
        backendCapability: () => true,
        backendConnected: () => isConnected,
        claudeNativeQueue: () => false,
        conversationBackend: t => t?.backend || "antigravity",
        isActiveThread: () => false,
        isAntigravity: () => (thread?.backend || "antigravity") === "antigravity",
        isClaude: () => thread?.backend === "claude",
        privateInputScope: () => "dev-1",
        queueCapability: () => true,
        threadOwnedElsewhere: () => false,
        threadReadOnly: () => isSessionReadOnly,
        threadReadOnlyMessage: () => (isSessionReadOnly ? "当前设备为只读模式" : "当前会话仅支持只读查看"),
      },
      "features/session/instances.js": {
        activeInstanceId: () => "antigravity:local",
        conversationInstanceId: () => "antigravity:local",
        sessionInstanceEnabled: () => true,
      },
      "features/conversation/compaction.js": {
        compactionInProgress: () => false,
        compactionLocked: () => false,
        compactionQueueSendReason: () => "",
        currentCompaction: () => null,
      },
      "features/composer/options-state.js": {
        modelDefaults: {},
        modelLoadError: "",
        models: [],
        modelsLoadedAt: 1,
        modelsPromise: null,
      },
      "features/composer/model-choice.js": {
        currentEffort: () => "",
        currentModelId: () => "",
        currentModelLabel: () => "",
        effectiveModelForPane: () => "",
      },
      "features/composer/model-catalog.js": {
        readModelCatalogForInstance: () => ({ models: [], defaults: {}, loadedAt: 1, error: "", promise: null }),
        catalogNeedsRefresh: () => false,
      },
      "features/settings/shared-state.js": {
        sharedSettingsState: { settings: {} },
      },
      "features/quotes/render.js": { renderQuoteChipStrip: noop },
      "features/composer/selected-skills.js": { renderSelectedSkills: noop },
      "features/composer/skill-catalog.js": {
        availableSkillsForContext: () => [],
        setSelectedSkills: noop,
        skillCatalogs: new Map(),
        skillScopeKey: value => value,
      },
      "features/composer/claude-usage.js": { syncClaudeUsage: noop, resetClaudeUsage: noop },
      "features/composer/composer-menus.js": { fitApprovalArea: noop },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, composerMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/composer/session-composer.js"),
  ]);

  stateMod.setSession({ readOnly: isSessionReadOnly, device: { id: "dev-1" }, capabilities: {} });
  stateMod.setConnected(isConnected);
  const composer = composerMod.createSessionComposer(pane, pane.capabilities, {
    mountTarget: host,
    deferInitialUpdate: true,
    semanticIds: true,
  });
  registerCleanup(() => composer.dispose?.());

  return {
    host,
    composer,
    refs: composer.refs,
    setState({ sessionReadOnly: ro, locked: lk, connected: cn } = {}) {
      if (ro !== undefined) {
        isSessionReadOnly = ro;
        stateMod.setSession({ readOnly: ro, device: { id: "dev-1" }, capabilities: {} });
      }
      if (lk !== undefined) isLocked = lk;
      if (cn !== undefined) {
        isConnected = cn;
        stateMod.setConnected(cn);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Group B Harness：真实 channels + api + pending.mutate + list-state + user-content.markVisibleThreadRead
// ---------------------------------------------------------------------------

async function createMarkReadHarness({
  selectedId,
  thread,
  relatedSessionView = null,
  historyInitialized = true,
  historyError = "",
  transcriptChecking = false,
  followMessages = true,
  sidebar,
} = {}) {
  const acknowledgements = [], transportCalls = [], timers = [];
  const mainState = {
    selectedId,
    thread,
    creating: false,
    selectionVersion: 1,
    selectionToken: "sel-read",
    messageVersion: 0,
    historyInitialized,
    historyError,
    transcriptChecking,
    followMessages,
    turns: new Map(),
  };
  const mainPane = {
    primaryMain: true,
    visible: true,
    disposed: false,
    get threadId() { return mainState.selectedId; },
    state: mainState,
    markThreadReadLocally({ threadId, expectedMessageVersion } = {}) {
      if (mainState.thread?.id === threadId && expectedMessageVersion === mainState.messageVersion && mainState.thread.hasUnreadTurn) {
        mainState.thread.hasUnreadTurn = false;
        return true;
      }
      return false;
    },
  };
  const fetchImpl = async (input, options = {}) => {
    const url = typeof input === "string" ? input : (input instanceof URL ? input.href : input?.url || "");
    const path = new URL(url, "http://127.0.0.1:45222").pathname;
    const headers = options.headers instanceof Headers ? options.headers : new Headers(options.headers || {});
    transportCalls.push({ path, options: { ...options, headers } });
    acknowledgements.push({ action: path.split("/").at(-1), payload: JSON.parse(options.body || "{}") });
    return jsonResponse({
      requestId: headers.get("Idempotency-Key"),
      state: "completed",
      result: { ok: true },
    });
  };

  const globals = createBaseBrowserGlobals({
    extra: {
      fetch: fetchImpl,
      setTimeout: callback => { timers.push(callback); return timers.length; },
      clearTimeout: noop,
    },
  });
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
      "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
      "core/util.js": { randomId: () => "read-receipt" },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getMainConversationPane: () => mainPane,
        getConversationPanesForThread: () => [mainPane],
        getSubscribedConversationPanes: () => [mainPane],
        dispatchToSubscribedPanes: noop,
        reportPaneHandlerError: noop,
      },
      "features/shell-state.js": { sessionMenu: { markSideThreadRead: noop } },
      "features/session/related-state.js": {
        relatedNavigationOwner: "test",
        relatedSessionView,
        relatedThreadViews: new Map(),
        syncRelatedMenuCapabilities: noop,
        syncSideThreadUnread: noop,
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/sidebar/deletion-state.js": {
        threadDeletionLocked: () => false,
        threadDeleted: () => false,
        threadDeletions: new Map(),
        threadDeletionKey: id => id,
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsMod, pendingMod, listStateMod, userContentMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/conversation/pending.js"),
    loader.importModule("features/sidebar/list-state.js"),
    loader.importModule("features/messages/user-content.js"),
  ]);

  stateMod.setSession({ device: { id: "device" }, readOnly: false });
  stateMod.setConnected(true);
  stateMod.setSidebar(sidebar);

  actionsMod.registerActions({
    mutate: (...args) => pendingMod.mutate(...args),
    renderSidebar: noop,
    loadSidebar: asyncNoop,
    loadSkillChoices: asyncNoop,
    loadPaneSkillChoices: asyncNoop,
    reloadThread: asyncNoop,
    scheduleMessages: noop,
    selectThread: asyncNoop,
    updateComposer: noop,
    applyQueuedSendResult: () => false,
  });

  return {
    acknowledgements,
    transportCalls,
    timers,
    stateMod,
    mainState,
    markVisibleThreadRead: (...args) => userContentMod.markVisibleThreadRead(...args),
    markSidebarThreadReadLocally: (...args) => listStateMod.markSidebarThreadReadLocally(...args),
    mutate: (...args) => pendingMod.mutate(...args),
  };
}

// ---------------------------------------------------------------------------
// Group C Harness：真实 deletion-state + thread-deletion + drafts + sent-display + capabilities
// ---------------------------------------------------------------------------

async function createSidebarDeletionHarness({
  target = { id: "delete-target", title: "本轮删除目标" },
  control = { id: "control", title: "另一会话" },
  customTimers = null,
} = {}) {
  const reply = deferred(), calls = [], notices = [], removedDrafts = [], removedRecoveries = [], locations = [];
  const memStorage = createMemoryStorage();
  const controlRecord = {
    id: "control-receipt", deviceId: "device-a", threadId: control.id, state: "unknown",
  };
  let confirmImpl = async () => true;
  let loadSidebarImpl = async () => { assert.fail("未知或原生已确认的迟到失败不得额外重新读取侧栏"); };
  let apiImpl = async () => ({});
  let showWelcomeImpl = noop;
  let persistQueuedEditDraftImpl = async () => {};
  let customRecoveryStore = { remove: async (...args) => removedRecoveries.push(args) };

  const mainState = {
    selectedId: control.id,
    thread: { id: control.id },
    creating: false,
    selectionVersion: 1,
    selectionToken: "sel-del",
    turns: new Map(),
    renderedItems: new Map(),
    renderedTurns: new Map(),
    renderedActivities: new Map(),
    itemVersions: new Map(),
    turnVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
  };

  const hashHolder = { hash: `#thread=${control.id}`, pathname: "/", search: "" };
  const globals = createBaseBrowserGlobals({
    sessionStorage: memStorage,
    location: hashHolder,
    history: {
      replaceState(_state, _title, value) {
        if (locations.allow) {
          locations.push(value);
          return;
        }
        assert.fail("删除其他会话不得改写当前会话路由");
      },
    },
    extra: customTimers ? { setTimeout: customTimers.setTimeout, clearTimeout: customTimers.clearTimeout } : {},
  });

  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
      "ui/dialog.js": { confirmAction: (...args) => confirmImpl(...args) },
      "ui/notice.js": { notice: (message, error) => notices.push({ message, error }), syncNoticeOwner: noop },
      "core/util.js": { randomId: () => "original-delete-receipt" },
      "core/stores.js": {
        readCache: { remove: asyncNoop, get: async () => null, put: asyncNoop },
        recoveryStore: {
          remove: (...args) => customRecoveryStore.remove(...args),
          put: asyncNoop,
          activate: asyncNoop,
          clear: asyncNoop,
        },
        transcriptCache: { remove: noop, clear: noop, get: () => null, put: v => v },
      },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getMainPaneRef: () => null,
        getMainConversationPane: () => null,
        cancelPaneOptimizationsForThread: noop,
        getConversationPanesForThread: () => [],
        getSubscribedConversationPanes: () => [],
        dispatchToSubscribedPanes: noop,
      },
      "features/api.js": {
        api: (...args) => apiImpl(...args),
        operationErrorState: err => err?.operationState || "failed",
        receiptResultState: r => r?.state || "unknown",
      },
      "features/conversation/compaction.js": {
        compactionLocked: () => false,
        compactions: new Map(),
        persistCompactions: noop,
      },
      "features/conversation/history-state.js": {
        clearThreadInlineError: noop,
      },
      "features/conversation/live-store.js": {
        removeLiveThreadStore: noop,
      },
      "features/conversation/receipt-registry.js": {
        allReceipts: () => [],
        receiptForPayload: () => null,
      },
      "features/conversation/pending-store.js": { savePending: noop },
      "features/composer/prompt-optimization-state.js": { cancelPromptOptimizationsForThread: noop },
      "features/goal/composer.js": { persistGoalComposerRecoveries: () => true },
      "features/goal/state.js": {
        goalComposerAction: () => false,
        goalComposerRecoveries: new Map(),
        goalEditDraft: null,
        goalEditDraftFor: () => null,
        goalEditPending: null,
        goalEditPendingFor: () => null,
        goalRecordThreadId: () => null,
        setGoalEditDraft: noop,
        setGoalEditDraftFor: noop,
        setGoalEditPending: noop,
        setGoalEditPendingFor: noop,
        stopGoalLiveTimer: noop,
        stopGoalLiveTimerFor: noop,
      },
      "features/messages/user-content.js": { readMarkRequests: new Map() },
      "features/session/related.js": { returnToParentSession: asyncNoop },
      "features/session/related-state.js": {
        relatedBackPending: false,
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        relatedNavigationOwner: "test",
        syncRelatedMenuCapabilities: noop,
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/session/thread-cache.js": {
        cacheDisplayData: noop,
        readScope: null,
        sidebarSnapshot: v => v,
        threadDisplayKey: id => id,
        threadDisplays: new Map(),
      },
      "features/shell-state.js": {
        sessionMenu: { removeThread: noop },
        sessionTools: undefined,
      },
      "features/sidebar/actions.js": { sidebarBusy: false },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsMod, deletionStateMod, deletionMod, draftsMod, queueStateMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/sidebar/deletion-state.js"),
    loader.importModule("features/sidebar/thread-deletion.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/queue/state.js"),
  ]);
  registerCleanup(() => deletionStateMod.clearAllThreadDeletionPolls());

  stateMod.setSession({ device: { id: "device-a" }, readOnly: false, serviceConnected: true, capabilities: {} });
  stateMod.setConnected(true);
  stateMod.setTransportConnected(true);
  stateMod.setBusy(false);
  stateMod.setStopping(false);
  stateMod.setSidebar({
    recent: [target, control],
    pinnedThreads: [target, control],
    projects: [{ id: "project", threads: [target, control] }],
  });

  deletionStateMod.threadDeletions.set(JSON.stringify(["device-a", control.id]), controlRecord);
  draftsMod.drafts.set(target.id, "删除目标草稿");
  draftsMod.drafts.set(control.id, "另一会话草稿");

  // 监听真实 persistInputDraft 与 persistQueuedEditDraft（使用真实 draftsMod 持久化路径时通过 recoveryStore 观察，同时支持直接断言）
  // 注意：这里不覆盖 draftsMod，而是让 recoveryStore 记录或直接检查真实 draftsMap 与 recoveryStore！
  actionsMod.registerActions({
    mutate: async (action, payload, options) => {
      calls.push({ action, payload, options });
      return reply.promise;
    },
    loadSidebar: (...args) => loadSidebarImpl(...args),
    showWelcome: (...args) => showWelcomeImpl(...args),
    renderSidebar: noop,
    updateComposer: noop,
    renderApprovals: noop,
  });

  const failReply = () => reply.reject(Object.assign(new TypeError("Failed to fetch"), {
    outcomeUnknown: true, operationState: "unknown",
  }));

  const assertControlRetained = () => {
    assert.equal(mainState.selectedId, control.id);
    assert.equal(draftsMod.drafts.get(control.id), "另一会话草稿");
    assert.equal(deletionStateMod.threadDeletions.get(deletionStateMod.threadDeletionKey(control.id, "device-a")), controlRecord);
    assert.equal(stateMod.getSidebar().recent.some(item => item.id === control.id), true);
    assert.equal(removedDrafts.some(record => record.id === control.id), false);
  };

  const persisted = () => JSON.parse(memStorage.getItem(deletionStateMod.threadDeletionStorageKey) || "[]");

  return {
    loader,
    stateMod,
    actionsMod,
    deletionStateMod,
    deletionMod,
    draftsMod,
    queueStateMod,
    mainState,
    hashHolder,
    locations,
    reply,
    calls,
    notices,
    removedRecoveries,
    target,
    control,
    controlRecord,
    setConfirmAction(fn) { confirmImpl = fn; },
    setLoadSidebar(fn) { loadSidebarImpl = fn; },
    setApi(fn) { apiImpl = fn; },
    setShowWelcome(fn) { showWelcomeImpl = fn; },
    setPersistQueuedEditDraft(fn) { persistQueuedEditDraftImpl = fn; },
    setRecoveryStore(store) { customRecoveryStore = store; },
    failReply,
    persisted,
    assertControlRetained,
  };
}

// ---------------------------------------------------------------------------
// Group D & E Harness：真实 SessionSendController + pending.mutate + drafts + draft-restore + sent-display + queue
// ---------------------------------------------------------------------------

async function createSendRecoveryHarness({
  withQueue = false,
  queueMode = "native",
  withRealModelSettings = false,
} = {}) {
  const actions = [], draftRemovals = [], notices = [], reads = [], frames = [], reloads = [];
  const prompt = makeEl("textarea");
  prompt.value = "专用测试草稿";
  const originalText = prompt.value;
  let nextId = 0;

  const projectSelect = makeEl("select");
  projectSelect.id = "project-select";
  projectSelect.value = "project";
  const permissionsBtn = makeEl("button");
  permissionsBtn.id = "permission-button";
  permissionsBtn.value = "";
  const queueArea = makeEl("div", "queued-area");
  queueArea.hidden = true;

  const mainState = {
    selectedId: "main",
    thread: { id: "main", status: { type: "idle" }, queuedMessages: [], queuedEdits: [] },
    creating: false,
    selectionVersion: 1,
    selectionToken: "selection-a",
    goalVersion: 0,
    queueVersion: 0,
    queueSnapshotVersion: null,
    retiredQueueEpochs: new Set(),
    notifiedQueue: [],
    notifiedQueueEdits: [],
    turns: new Map(),
    claudeHistoryOrder: null,
  };

  let backendOverride = null;
  let instanceIdOverride = null;
  let instanceEnabledOverride = () => true;
  let loadModelsImpl = async () => [];
  let loadCodexDefaultsImpl = null;
  let codexDefaultsKeyImpl = null;
  let rememberedNewChatModelImpl = null;
  let currentModelIdImpl = () => "";
  let currentEffortImpl = () => "";
  let newCodexPermImpl = null;
  let selectCreatedThreadImpl = asyncNoop;
  let confirmActionImpl = async () => true;
  let resolvePendingImpl = asyncNoop;
  let customApiInterceptor = null;
  let customSnapshotDraft = null;
  let localInputsPayloadImpl = () => [];
  let imagesPayloadImpl = () => [];

  const mainPane = {
    id: "main-pane",
    primaryMain: true,
    mode: "main",
    capabilities: { allowCreating: true, fixedThread: false, queuedEdit: true, allowEdit: true, fullGoalControls: true },
    get threadId() { return mainState.selectedId; },
    get creating() { return mainState.creating; },
    get bindingEpoch() { return mainState.selectionVersion; },
    get bindingToken() { return mainState.selectionToken; },
    state: mainState,
    refs: { root: makeEl("div"), prompt, queuedArea: queueArea },
    isActiveThread: () => mainState.thread?.status?.type === "active",
    reloadThread: async () => { reads.push("thread"); reloads.push("thread"); },
    reloadQueue: async () => { reloads.push("queue"); },
    scheduleMessages: noop,
    renderMessages: () => { if (sentDisplayMod) frames.push(sentDisplayMod.withSentMessageDisplays()); },
    handleReceiptChanged: noop,
    applyFastMode: noop,
    composer: {
      setSelectedFileMentions: noop,
      setSelectedInlineQuotes: noop,
      clearQuotes: noop,
    },
    applyQueueSnapshot(messages, edits = [], snapshotObj = null) {
      if (mainState.thread) {
        mainState.thread.queuedMessages = Array.isArray(messages) ? messages : [];
        if (Array.isArray(edits)) mainState.thread.queuedEdits = edits;
      }
      if (sentDisplayMod) sentDisplayMod.reconcileSentMessageDisplays(mainState.selectedId, messages);
      if (withQueue && queueMod) queueMod.renderQueueArea(queueArea, mainPane);
      return { applied: true, needsReload: false, snapshot: snapshotObj };
    },
  };

  const memSessionStorage = createMemoryStorage();
  const memLocalStorage = createMemoryStorage();
  const globals = createBaseBrowserGlobals({
    sessionStorage: memSessionStorage,
    localStorage: memLocalStorage,
  });

  let stateMod, actionsMod, draftsMod, draftRestoreMod, optionsStateMod, creationStateMod;
  let pendingMod, pendingStateMod, sendStateMod, sendCtrlMod, sentDisplayMod, sharedSettingsMod;
  let queueMod, queueStateMod, newChatSettingsMod, permissionsMod, modelChoiceMod, modelCatalogMod;

  const mocks = {
    "ui/dom.js": {
      $: sel => {
        if (sel === "#prompt") return prompt;
        if (sel === "#project-select") return projectSelect;
        if (sel === "#permission-button") return permissionsBtn;
        if (sel === "#queued-area" || sel === ".queued-area") return queueArea;
        return null;
      },
      element: makeEl,
      button: makeBtn,
    },
    "ui/dialog.js": { confirmAction: (...args) => confirmActionImpl(...args) },
    "ui/notice.js": {
      notice: message => notices.push(message),
      syncNoticeOwner: noop,
    },
    "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, renderPopup: noop, togglePopup: noop },
    "ui/icons.js": { icon: name => makeEl("span", `ui-icon-${name}`) },
    "ui/tooltip.js": { composerTooltips: { update: noop } },
    "core/util.js": { randomId: () => `send-${++nextId}` },
    "core/stores.js": {
      readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
      recoveryStore: {
        activate: asyncNoop,
        put: asyncNoop,
        remove: async (scope, kind, key) => {
          if (kind === "draft") draftRemovals.push({ key, remove: true, scope });
        },
        clear: asyncNoop,
        list: async () => [],
        listMany: async () => [[], [], [], [], []],
      },
      transcriptCache: { clear: noop, remove: noop, get: () => null, put: v => v },
    },
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      getMainConversationPane: () => mainPane,
      getMainPaneRef: name => {
        if (name === "prompt") return prompt;
        if (name === "queuedArea") return queueArea;
        if (name === "projectSelect") return projectSelect;
        if (name === "permissionsBtn") return permissionsBtn;
        return null;
      },
      getConversationPanesForThread: () => [mainPane],
      getSubscribedConversationPanes: () => [mainPane],
      dispatchToSubscribedPanes: noop,
      reportPaneHandlerError: noop,
      notifySidePanesReceiptChanged: noop,
      clearAllPaneAttachments: noop,
      getMainPaneAttachments: () => null,
    },
    "features/api.js": {
      api: async (path, payload, requestId) => {
        if (customApiInterceptor) {
          const intercepted = customApiInterceptor(path, payload, requestId);
          if (intercepted !== undefined) return intercepted;
        }
        const result = deferred();
        actions.push({ path, payload, requestId, ...result });
        return result.promise;
      },
      operationErrorState: err => err?.operationState || (err?.outcomeUnknown ? "unknown" : (err instanceof TypeError ? "unknown" : "failed")),
      receiptResultState: r => r?.state || "unknown",
    },
    "features/composer/prompt-editor.js": {
      composerPrompt: text => text,
      focusPromptEditor: noop,
      promptPlainText: el => el?.value || "",
      resizeEditorInput: noop,
      sameSkills: () => true,
      syncSelectedSkillsFromPrompt: noop,
      writePromptContent: (el, val) => { if (el) el.value = String(val ?? ""); },
    },
    "features/composer/selected-skills.js": { renderSelectedSkills: noop },
    "features/composer/metrics.js": { tokenCount: () => 0, resetComposerMetrics: noop },
    "features/composer/send-timing.js": { beginSendTiming: () => null, observeSendTimingQueue: noop },
    "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop, submitScheduledMessage: asyncNoop },
    "features/composer/prompt-optimization-state.js": {
      cancelPromptOptimizationForScope: noop,
      clampPromptOptimizationFileMentions: v => v,
      clampPromptOptimizationInlineQuotes: v => v,
      clampPromptOptimizationSkills: v => v,
      clearPromptOptimizations: noop,
      getPromptOptimizationSettingsDialog: () => null,
      normalizePromptOptimizationText: t => t,
      promptOptimizationHosts: new Set(),
      promptOptimizationScopeKey: () => "",
      promptOptimizationSignature: () => "",
      promptOptimizations: new Map(),
      prunePromptOptimizations: noop,
      registerPromptOptimizationHost: () => noop,
    },
    "features/session/instances.js": {
      activeInstanceId: () => (instanceIdOverride ? instanceIdOverride() : (creationStateMod?.creationInstanceId || "codex:local")),
      conversationInstanceId: () => (instanceIdOverride ? instanceIdOverride() : (creationStateMod?.creationInstanceId || "codex:local")),
      sessionInstanceEnabled: id => instanceEnabledOverride(id),
      setSessionInstanceRequest: noop,
      setSessionInstances: noop,
    },
    "features/session/related.js": { resetRelatedSessions: noop },
    "features/session/thread-cache.js": {
      clearReadViews: asyncNoop,
      currentThreadDisplay: () => mainState.thread,
    },
    "features/session/thread-display.js": { rememberThreadDisplay: noop },
    "features/conversation/compaction.js": {
      compactContextForThread: asyncNoop,
      compactionInProgress: () => false,
      compactionLocked: () => false,
      compactionModelChoice: () => null,
      compactionQueueSendReason: () => "",
      compactions: new Map(),
      currentCompaction: () => null,
    },
    "features/conversation/event-sync.js": {
      scheduleReload: () => reloads.push("thread"),
    },
    "features/conversation/live-store.js": {
      clearLiveThreadStores: noop,
      getLiveThreadStore: () => null,
    },
    "features/messages/message-edit.js": {
      applyAcceptedMessageEdit: noop,
      applyAgyOnboardingFailure: noop,
      cancelMessageEdit: noop,
      editingMessage: null,
      noteLocalMessageEditFailed: noop,
      setEditingMessage: noop,
    },
    "features/messages/user-content.js": { messageCopyText: () => "" },
    "features/goal/composer.js": {
      antigravityUnsupportedGoalControl: () => "",
      goalComposerReason: () => "",
    },
    "features/goal/composer-submission.js": {
      applyGoalComposerReceipt: asyncNoop,
      updateGoalComposerPending: noop,
    },
    "features/goal/state.js": {
      clearAllGoalEditState: noop,
      goalComposerAction: () => false,
      goalComposerRecoveries: new Map(),
      goalReceiptOutcome: () => null,
      goalSubmissionState: () => null,
    },
    "features/quotes/render.js": { closeQuotePreviewPopover: noop },
    "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays: noop },
    "features/sidebar/list-state.js": { applySidebarThreadQueue: noop },
    "features/conversation/fork.js": { openForkResult: asyncNoop, validForkResult: () => false },
    "attachments.js": { renderQueuedMessageAttachments: () => null },
  };

  if (!withRealModelSettings) {
    mocks["features/composer/new-chat-settings.js"] = {
      codexCreationDefaultsKey: () => (codexDefaultsKeyImpl ? codexDefaultsKeyImpl() : ""),
      loadCodexCreationDefaults: (...args) => (loadCodexDefaultsImpl ? loadCodexDefaultsImpl(...args) : Promise.resolve(null)),
      newAntigravityPermissionMode: () => "",
      newChatPreferenceScope: () => "",
      newClaudePermissionMode: () => "",
      newCodexPermissionMode: () => (newCodexPermImpl ? newCodexPermImpl() : ""),
      rememberedNewChatModel: () => (rememberedNewChatModelImpl ? rememberedNewChatModelImpl() : null),
      rememberedNewChatSettings: () => ({}),
      selectCreatedThread: (...args) => selectCreatedThreadImpl(...args),
    };
    mocks["features/composer/permissions.js"] = {
      loadInstancePermissionCatalog: async () => null,
    };
  }

  const loader = createHarnessModuleLoader({ globals, mocks });
  registerCleanup(() => loader.dispose());

  [
    stateMod, actionsMod, draftsMod, draftRestoreMod, optionsStateMod, creationStateMod,
    pendingMod, pendingStateMod, sendStateMod, sendCtrlMod, sentDisplayMod, sharedSettingsMod,
    modelCatalogMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/composer/draft-restore.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/creation-state.js"),
    loader.importModule("features/conversation/pending.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/composer/send-state.js"),
    loader.importModule("features/composer/session-send-controller.js"),
    loader.importModule("features/queue/sent-display.js"),
    loader.importModule("features/settings/shared-state.js"),
    loader.importModule("features/composer/model-catalog.js"),
  ]);

  if (withQueue) {
    [queueMod, queueStateMod] = await Promise.all([
      loader.importModule("features/queue/queue.js"),
      loader.importModule("features/queue/state.js"),
    ]);
  }
  if (withRealModelSettings) {
    [newChatSettingsMod, permissionsMod, modelChoiceMod] = await Promise.all([
      loader.importModule("features/composer/new-chat-settings.js"),
      loader.importModule("features/composer/permissions.js"),
      loader.importModule("features/composer/model-choice.js"),
    ]);
  }

  const initialSession = {
    device: { id: "device-a", createdAtMs: 1 },
    readOnly: false,
    serviceConnected: true,
    runtime: { mode: queueMode },
    capabilities: withQueue ? { queueSendRecovery: true, compactionQueueSend: true } : {},
  };
  stateMod.setSession(initialSession);
  stateMod.setConnected(true);
  stateMod.setTransportConnected(true);
  stateMod.setNativeConnectionVersion(1);
  draftsMod.setRecoveryScope('["device-a",1]');
  draftsMod.drafts.set("main", originalText);

  const sendState = {
    selectedSkills: [],
    selectedFileMentions: [],
    selectedInlineQuotes: [],
    quotedReferences: [],
    selectedGoal: null,
    selectedScheduledAt: null,
    selectedModel: "",
    selectedEffort: "",
    modelChoiceVersion: 0,
    sending: false,
    sendingPayload: null,
    sendingSubmission: null,
    stopping: false,
    compactingSubmit: false,
  };

  const attachments = {
    isLoading: () => false,
    snapshot: () => [...imagesPayloadImpl(), ...localInputsPayloadImpl()],
    imagesPayload: () => imagesPayloadImpl(),
    localInputsPayload: () => localInputsPayloadImpl(),
    stagedImageConversionNote: () => "",
    clear: noop,
    restore: noop,
  };

  actionsMod.registerActions({
    mutate: (...args) => pendingMod.mutate(...args),
    applyQueuedSendResult: (...args) => (withQueue ? queueMod.applyQueuedSendResult(...args) : false),
    loadModels: (...args) => loadModelsImpl(...args),
    loadSidebar: async () => { reads.push("sidebar"); },
    reloadThread: async () => { reads.push("thread"); reloads.push("thread"); },
    resolvePending: (...args) => resolvePendingImpl(...args),
    selectThread: async (...args) => selectCreatedThreadImpl(...args),
    scheduleMessages: noop,
    renderMessages: () => { frames.push(sentDisplayMod.withSentMessageDisplays()); },
    renderQueueArea: () => { if (withQueue) queueMod.renderQueueArea(queueArea, mainPane); },
    renderSidebar: noop,
    updateComposer: () => { if (withQueue) queueMod.renderQueueArea(queueArea, mainPane); },
    closeComposerMenus: noop,
    saveSharedSettings: async patch => {
      if (patch?.newChat) {
        sharedSettingsMod.sharedSettingsState.ready = true;
        sharedSettingsMod.sharedSettingsState.scope = JSON.stringify([stateMod.session.device.id, stateMod.session.device.createdAtMs ?? null]);
        sharedSettingsMod.sharedSettingsState.settings.newChat = {
          ...(sharedSettingsMod.sharedSettingsState.settings.newChat || {}),
          ...patch.newChat,
        };
      }
    },
  });

  const sendController = sendCtrlMod.createSessionSendController({
    pane: mainPane,
    capabilities: mainPane.capabilities,
    getThreadId: () => mainState.selectedId,
    isCreating: () => mainState.creating,
    getOwnerScope: () => JSON.stringify([stateMod.session?.device?.id, stateMod.session?.device?.createdAtMs ?? null]),
    getDraftKey: () => (mainState.creating ? draftsMod.NEW_DRAFT_KEY : mainState.selectedId),
    dom: {
      prompt,
      optimizeBtn: makeEl("button"),
      fastBtn: makeEl("button"),
      ownershipRetryBtn: makeEl("button"),
      ownershipReleaseBtn: makeEl("button"),
      permissionsBtn,
      projectSelect,
    },
    state: sendState,
    attachments,
    isDisposed: () => false,
    isScopeValid: () => true,
    isReadOnly: () => Boolean(stateMod.session?.readOnly),
    activeThread: () => mainState.thread,
    activePaneBackend: () => {
      if (backendOverride) return backendOverride();
      return mainState.creating ? creationStateMod.creationBackend : (mainState.thread?.backend || "codex");
    },
    activePaneInstanceId: () => {
      if (instanceIdOverride) return instanceIdOverride();
      return mainState.creating ? creationStateMod.creationInstanceId : (mainState.thread?.instanceId || "codex:local");
    },
    effectiveModelId: () => (withRealModelSettings ? modelChoiceMod.currentModelId() : currentModelIdImpl()),
    effectiveEffort: () => (withRealModelSettings ? modelChoiceMod.currentEffort() : currentEffortImpl()),
    canTakeFocus: () => true,
    updateComposer: () => { if (withQueue) queueMod.renderQueueArea(queueArea, mainPane); },
    renderPendingArea: noop,
    loadScheduledMessages: asyncNoop,
  });
  registerCleanup(() => sendController.dispose());

  // 某些测试会通过 snapshotDraft 定制草稿（含显式 permissionMode、skills、attachments）
  const origDraftSnapshot = sendController.draftSnapshot;
  const syncCustomSnapshotToState = () => {
    if (!customSnapshotDraft) return;
    const snap = customSnapshotDraft();
    prompt.value = snap.text ?? "";
    sendState.selectedSkills = snap.skills || [];
    sendState.selectedGoal = snap.goalMode || null;
    const key = mainState.creating ? draftsMod.NEW_DRAFT_KEY : mainState.selectedId;
    if (snap.permissionMode) {
      optionsStateMod.draftPermissionChoices.set(key, snap.permissionMode);
      optionsStateMod.draftPermissionBackends.set(
        key,
        backendOverride ? backendOverride() : (mainState.creating ? creationStateMod.creationBackend : (mainState.thread?.backend || "codex"))
      );
    } else {
      optionsStateMod.draftPermissionChoices.delete(key);
      optionsStateMod.draftPermissionBackends.delete(key);
    }
  };

  const sendMessage = async () => {
    syncCustomSnapshotToState();
    return sendController.sendMessage();
  };

  const complete = (index, extra = {}) => {
    const action = actions[index];
    action.resolve({
      requestId: action.requestId,
      state: "completed",
      result: {
        ok: true,
        threadId: action.payload.threadId || "created-thread",
        deliveryState: "accepted",
        ...extra,
      },
    });
  };

  const snapshot = (messages, revision) => ({
    ok: true, threadId: "main", queuedMessages: messages, queuedEdits: [],
    queueEpoch: "send-display-epoch", queueRevision: revision,
  });
  const queued = action => ({
    id: "server-message", text: action.payload.prompt, createdAt: 1, submission: { status: "queued" },
    ...(queueMode === "native"
      ? { serverQueuedMessageId: "native-message", submissionOptions: { clientUserMessageId: action.payload.clientUserMessageId } }
      : { clientUserMessageId: action.payload.clientUserMessageId }),
  });
  const completeQueued = (action, messages, revision) => action.resolve({
    requestId: action.requestId, state: "completed",
    result: { ...snapshot(messages, revision), deliveryState: "queued", confirmed: true },
  });

  return {
    loader,
    stateMod,
    actionsMod,
    draftsMod,
    draftRestoreMod,
    optionsStateMod,
    creationStateMod,
    pendingMod,
    pendingStateMod,
    sendStateMod,
    sendController,
    sendState,
    sentDisplayMod,
    sharedSettingsMod,
    queueMod,
    queueStateMod,
    newChatSettingsMod,
    permissionsMod,
    modelChoiceMod,
    modelCatalogMod,
    mainState,
    mainPane,
    prompt,
    projectSelect,
    permissionsBtn,
    queue: queueArea,
    originalText,
    actions,
    draftRemovals,
    notices,
    reads,
    frames,
    reloads,
    sendMessage,
    complete,
    snapshot,
    queued,
    completeQueued,
    draftSnapshot: () => (customSnapshotDraft ? customSnapshotDraft() : origDraftSnapshot()),
    setBackend(fn) { backendOverride = fn; },
    setInstanceId(fn) { instanceIdOverride = fn; },
    setInstanceEnabled(fn) { instanceEnabledOverride = fn; },
    setLoadModels(fn) { loadModelsImpl = fn; },
    setLoadCodexDefaults(fn) { loadCodexDefaultsImpl = fn; },
    setCodexDefaultsKey(fn) { codexDefaultsKeyImpl = fn; },
    setRememberedNewChatModel(fn) { rememberedNewChatModelImpl = fn; },
    setCurrentModelId(fn) { currentModelIdImpl = fn; },
    setCurrentEffort(fn) { currentEffortImpl = fn; },
    setNewCodexPermissionMode(fn) { newCodexPermImpl = fn; },
    setSelectCreatedThread(fn) { selectCreatedThreadImpl = fn; },
    setConfirmAction(fn) { confirmActionImpl = fn; },
    setResolvePending(fn) { resolvePendingImpl = fn; },
    setCustomApi(fn) { customApiInterceptor = fn; },
    setCustomSnapshotDraft(fn) { customSnapshotDraft = fn; },
    setLocalInputsPayload(fn) { localInputsPayloadImpl = fn; },
    setImagesPayload(fn) { imagesPayloadImpl = fn; },
  };
}

// ---------------------------------------------------------------------------
// 独立轻量 sent-display 窗口夹具（真实 features/queue/sent-display.js + core/state.js）
// ---------------------------------------------------------------------------

async function createSentDisplayWindowHarness({
  withHistory = false,
  withTranscript = false,
  withRestore = false,
  withRenderMessages = false,
} = {}) {
  const saved = [], persisted = [], liveViews = [];
  let cachedSnapshot = null;
  const mainState = {
    selectedId: "main",
    creating: false,
    thread: { id: "main", title: "会话", cwd: "/project", status: { type: "idle" } },
    turns: new Map(),
    transcriptEvents: new Map(),
    historyInitialized: true,
    olderCursor: "older-cursor",
    historyError: "",
    sessionPlan: null,
    claudeHistoryOrder: null,
    renderedItems: new Map(),
    renderedTurns: new Map(),
    renderedActivities: new Map(),
    itemVersions: new Map(),
    turnVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
    followMessages: true,
    transcriptChecking: false,
    latestHistoryReadFailed: false,
  };
  let relatedSessionViewVal = null;
  let hydratedCalls = 0;

  const mainPane = {
    primaryMain: true,
    mode: "main",
    get threadId() { return mainState.selectedId; },
    state: mainState,
    hydrateFromSnapshot(snap) {
      hydratedCalls++;
      if (snap.turns) mainState.turns = snap.turns;
      if (snap.olderCursor !== undefined) mainState.olderCursor = snap.olderCursor;
      if (snap.followMessages !== undefined) mainState.followMessages = snap.followMessages;
    },
    getInFlightReadState: () => null,
    setHistoryScrollTop: noop,
  };

  const globals = createBaseBrowserGlobals();
  const mocks = {
    "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
    "ui/button.js": { createButton: ({ label }) => makeBtn(label || "") },
    "ui/icons.js": { icon: name => makeEl("span", `ui-icon-${name}`) },
    "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      readMainComposerState: () => ({ selectedModel: "", selectedEffort: "" }),
      getMainConversationPane: () => mainPane,
      getMainPaneRef: () => null,
      dispatchToSubscribedPanes: noop,
    },
    "core/stores.js": {
      readCache: { remove: asyncNoop, get: async () => null, put: asyncNoop },
      transcriptCache: {
        put: (_device, _id, snapshot, view) => { saved.push({ snapshot, view }); return snapshot; },
        get: () => cachedSnapshot,
        takeView: () => null,
        remove: noop,
        clear: noop,
      },
    },
    "features/session/thread-cache.js": {
      cacheDisplayData: (_kind, _id, value) => persisted.push(value),
      currentThreadDisplay: () => null,
      discardPersistentThreadDisplay: noop,
      readScope: null,
      readingPosition: () => ({ followMessages: true, scrollTop: 0, anchor: null }),
      rememberReadingPosition: noop,
      threadDisplayKey: id => id,
      threadDisplays: new Map(),
      threadEphemeralState: () => undefined,
    },
    "features/session/thread-display.js": { rememberThreadDisplay: noop },
    "features/session/related.js": { syncRelatedSessionLayout: noop },
    "features/session/related-state.js": {
      get relatedSessionView() { return relatedSessionViewVal; },
      setRelatedSessionView: v => { relatedSessionViewVal = v; },
      relatedThreadViews: new Map(),
      relatedNavigationOwner: "test",
      syncRelatedMenuCapabilities: noop,
      threadSideCapabilities: new Map(),
      threadSubagentCapabilities: new Map(),
    },
    "features/conversation/live-store.js": {
      cloneTurnsMap: (source, predicate = null) => {
        const list = source instanceof Map ? [...source.values()] : (Array.isArray(source) ? source : []);
        const out = new Map();
        for (const item of list) {
          if (!item || (predicate && !predicate(item))) continue;
          out.set(item.id, structuredClone(item));
        }
        return out;
      },
      currentLiveThreadLimit: () => 4,
      getLiveThreadStore: () => null,
      preserveUnchangedHistoryItems: (_prev, next) => next,
      putLiveThreadStore: (_scope, _id, entry) => { if (entry?.view) liveViews.push(entry.view); },
      removeLiveThreadStore: noop,
      takeLiveThreadView: () => null,
    },
    "features/conversation/stream-pacer.js": {
      clearStreamPacer: noop,
      seedStreamPacerFromTurns: noop,
      syncStreamText: noop,
    },
    "features/messages/activity-state.js": { stopActivityTimer: noop },
    "features/messages/media-state.js": {
      abortMessageImageRefreshes: noop,
      messageImageMediaReads: new WeakMap(),
    },
    "features/messages/message-edit.js": {
      abortIdleMessageEdit: noop,
      applyAcceptedMessageEdit: noop,
      editingMessage: null,
      isLocalMessageEditInFlight: () => false,
      noteLocalEditReverted: noop,
      prepareHistoryPageEditHandoff: noop,
      registerTranscriptPersistCanceler: noop,
      setEditingMessage: noop,
    },
    "features/queue/queue.js": { finishQueueDrag: noop },
    "features/shell-state.js": { composerScroll: null, messagesWidthAnchor: undefined },
    "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
    "features/composer/send-state.js": { clearPendingFeedbackTimer: noop, sending: null },
    "features/composer/draft-restore.js": { recoverFailedInput: asyncNoop },
    "features/composer/metrics.js": { updateContextUsage: noop },
    "features/composer/model-catalog.js": { reconcileRemoteFastPreference: noop },
    "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
    "features/composer/options-state.js": { setSelectedModel: noop, setSelectedEffort: noop },
    "features/conversation/event-sync.js": {
      pendingOpenReadVersion: 0,
      pendingPassiveReadThreadId: null,
      resetNotifiedPassiveState: noop,
      scheduleReload: noop,
      setPendingOpenReadVersion: noop,
      setPendingPassiveReadThreadId: noop,
    },
    "features/conversation/pending-state.js": { acceptedSendItem: () => null },
    "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
    "features/conversation/selection-state.js": {
      relatedReturnTranscript: null,
      selectionController: null,
      setRelatedReturnTranscript: noop,
      setSelectionController: noop,
      syncThreadHash: noop,
    },
    "features/messages/user-content.js": {
      loadMessageSkillChoices: noop,
      markVisibleThreadRead: asyncNoop,
      messageCopyText: () => "",
      textContent: item => item?.content?.[0]?.text || "",
      userDisplayContent: item => ({ text: item?.content?.[0]?.text || "" }),
      userMessageSkillOptions: () => ({}),
    },
    "features/messages/media.js": {
      bindMessageVideos: noop,
      messageImage: () => null,
      renderImageViewItem: () => makeEl("div"),
      scheduleMermaidBlocks: noop,
      setMarkdown: (node, text) => { node.text = text; },
    },
    "features/approval-state.js": {
      blockingRequestState: () => null,
      replaceBlockingRequests: noop,
    },
    "features/session/connection-state.js": {
      refreshTimer: null,
      setRefreshTimer: noop,
    },
  };

  const loader = createHarnessModuleLoader({ globals, mocks });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsMod, sentDisplayMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/queue/sent-display.js"),
  ]);
  stateMod.setSession({ device: { id: "device" } });
  actionsMod.registerActions({
    renderMessages: noop,
    renderApprovals: noop,
    renderSidebar: noop,
    resolvePending: asyncNoop,
    scheduleMessages: noop,
    selectThread: asyncNoop,
    updateComposer: noop,
  });

  const historyMod = withHistory ? await loader.importModule("features/conversation/history.js") : null;
  const transcriptMod = withTranscript ? await loader.importModule("features/conversation/transcript.js") : null;
  const historyViewMod = (withRestore || withRenderMessages) ? await loader.importModule("features/conversation/history-view.js") : null;

  const user = (id, clientId, text, extra = {}) => ({
    id: `${id}-user`, type: "userMessage", clientId, content: [{ type: "text", text }], ...extra,
  });
  const turn = (id, clientId, text, status = "completed") => ({
    id, status, items: [user(id, clientId, text), { id: `${id}-reply`, type: "agentMessage", text: `${text}的回复` }],
  });
  const texts = () => Array.from(
    sentDisplayMod.withSentMessageDisplays().flatMap(item => item.items).filter(item => item.type === "userMessage"),
    item => item.content[0].text
  );

  return {
    loader,
    stateMod,
    sentDisplayMod,
    historyMod,
    transcriptMod,
    historyViewMod,
    mainState,
    mainPane,
    saved,
    persisted,
    liveViews,
    setRelatedSessionView(v) { relatedSessionViewVal = v; },
    setCachedSnapshot(v) { cachedSnapshot = v; },
    getHydratedCalls: () => hydratedCalls,
    user,
    turn,
    texts,
  };
}

const displayedUserMessages = sentDisplayMod => sentDisplayMod.withSentMessageDisplays()
  .flatMap(turn => turn.items)
  .filter(item => item.type === "userMessage");

// ===========================================================================
// 全部 72 条静态测试（动态展开 77 条）— 顺序与标题 100% 保持原样
// ===========================================================================

test("其他 Codex 持有时原编辑器隐藏，提示仅提供重试且保留草稿和队列", async () => {
  const h = await createThreadOwnershipHarness();
  assert.equal(h.nodes.get("#composer").hidden, true);
  assert.equal(h.nodes.get("#thread-ownership").hidden, false);
  assert.equal(h.context.threadReadOnly(), true);
  assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  assert.equal(h.context.draft, h.draft);
  assert.equal(h.context.queue, h.queue);

  // 通过真实 features/composer/session-composer.js 验证挂载层级与占用横幅 DOM 结构（零源码切片）
  const comp = await createRealSessionComposerFixture({ thread: { id: "owned", backend: "codex", externalWriter: true, readOnly: true }, selectedId: "owned" });
  const dockStage = comp.host.querySelector(".composer-dock-stage");
  assert.ok(dockStage, "统一 session-composer 应渲染 composer-dock-stage");
  assert.ok(dockStage.children.some(c => c.classList?.contains("approval-area")));
  assert.ok(dockStage.children.some(c => c.classList?.contains("composer-context")));
  const anchor = comp.host.querySelector(".composer-anchor");
  assert.ok(anchor, "统一 session-composer 应渲染 composer-anchor");
  const banner = comp.refs.ownershipBanner;
  assert.equal(banner.id, "thread-ownership", "占用提示在统一 session-composer 中挂于 composerAnchor");
  assert.equal(banner.parentNode, anchor);
  assert.ok(anchor.children.indexOf(comp.refs.expiredBanner) < anchor.children.indexOf(banner));
  assert.ok(anchor.children.indexOf(banner) < anchor.children.indexOf(comp.refs.form));
  assert.match(banner.textContent, /已在另一个应用中打开/);
  assert.match(banner.textContent, /请先在那边关闭会话，才能在这里继续。/);
  assert.doesNotMatch(banner.textContent, /fork|分叉/);
  const retryBtn = comp.refs.ownershipRetryBtn;
  const releaseBtn = comp.refs.ownershipReleaseBtn;
  assert.ok(retryBtn && releaseBtn);
  assert.equal(retryBtn.parentNode, releaseBtn.parentNode);
  assert.ok(retryBtn.parentNode.children.indexOf(retryBtn) < retryBtn.parentNode.children.indexOf(releaseBtn),
    "“关闭其他占用”排在重试按钮右侧");
  assert.equal(releaseBtn.hidden, true, "默认隐藏，由服务端能力决定是否显示");

  h.context.thread = { id: "another", backend: "codex", externalWriter: true, readOnly: true };
  assert.equal(h.context.threadOwnedElsewhere(), false, "其他会话的状态不能隐藏当前编辑器");
  h.context.thread = { id: "owned", backend: "claude", externalWriter: true };
  assert.equal(h.context.threadOwnedElsewhere(), true, "Claude 会话被别的应用持有时同样原位提示");
  h.context.thread = { id: "owned", backend: "claude", externalWriter: false };
  assert.equal(h.context.threadOwnedElsewhere(), false, "服务端未报告占用时不显示提示");
});


test("外部占用与单会话局部只读均仅限制当前会话，新建及侧栏菜单仅遵守设备只读和离线限制", async () => {
  const newChat = makeEl("button");
  newChat.disabled = true;
  const rowMenu = makeEl("button", "row-menu-button");
  rowMenu.disabled = true;
  const nodes = new Map([
    ["#new-chat", newChat],
    ["#sidebar-view-toggle", makeEl("button")],
    ["#open-sidebar", makeEl("button")],
    ["#open-session-tools", makeEl("button")],
    ["#related-session-back", makeEl("button")],
    [".conversation", makeEl("main")],
    [".messages-shell", makeEl("div")],
    ["#messages", makeEl("div")],
    ["#scroll-to-bottom", makeEl("button")],
  ]);
  const mainState = {
    selectedId: "owned",
    creating: false,
    thread: { id: "owned", backend: "codex", externalWriter: true, readOnly: true },
  };
  let capturedAfterComposerUpdate = null;
  const CAPTURED_SENTINEL = Symbol("captured-shell-after-composer-update");
  const globals = createBaseBrowserGlobals({
    document: { querySelectorAll: sel => (sel === ".row-menu-button" ? [rowMenu] : []) },
  });

  await withHarnessMocks({
    "ui/dom.js": { $: sel => nodes.get(sel) || makeEl("div"), element: makeEl, button: makeBtn },
    "ui/icons.js": { icon: name => makeEl("span", `ui-icon-${name}`), productLogoSrc: () => "/logo.svg" },
    "ui/popup.js": { activePopup: null, closePopup: noop, fitPopup: noop, openPopup: noop, togglePopup: noop },
    "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      disposeAllConversationPanes: noop,
      getMainConversationPane: () => null,
      notifyAllPanesWorkspaceVisibility: noop,
    },
    "features/conversation/conversation-pane.js": {
      createSessionPanel: ({ callbacks }) => {
        capturedAfterComposerUpdate = callbacks.onAfterComposerUpdate;
        throw CAPTURED_SENTINEL;
      },
    },
    "features/conversation/history.js": {
      createMainSessionPanelCallbacks: () => ({}),
    },
    "features/main-navigation.js": { disposeMainNavigation: noop, mountMainNavigation: noop },
    "features/session/open-in.js": { mountWorkspaceOpenIn: () => ({ dispose: noop, updateContext: noop }) },
    "features/session/related.js": {
      returnToParentSession: asyncNoop,
      syncRelatedSessionLayout: noop,
      syncRequestedSideInput: noop,
    },
    "features/session/related-state.js": {
      relatedSessionView: null,
      stopRelatedSessionTimers: noop,
      relatedThreadViews: new Map(),
      relatedNavigationOwner: "test",
      syncRelatedMenuCapabilities: noop,
      threadSideCapabilities: new Map(),
      threadSubagentCapabilities: new Map(),
    },
    "features/session/thread-display.js": { syncRelatedModelDisplay: noop },
    "features/composer/claude-usage.js": { fitClaudeUsageTip: noop, resetClaudeUsage: noop, syncClaudeUsage: noop },
    "features/composer/metrics.js": { fitComposerMetrics: noop, resetComposerMetrics: noop, closeContextUsageTip: noop },
    "features/composer/prompt-editor.js": {
      resizeEditorInput: noop,
      syncRequestedPromptEndFocus: noop,
    },
    "features/composer/composer.js": { syncPendingFeedbackTimer: noop },
    "features/messages/message-edit.js": { editingMessage: null, updateMessageEditor: noop },
    "features/sidebar/actions.js": {
      changeSidebar: noop,
      openWorkspaceFileContextMenu: noop,
      renameSidebarThread: noop,
      sidebarBusy: false,
      sidebarFilters: {},
    },
    "features/shell-state.js": {
      composerScroll: null,
      loginPageCleanup: null,
      messagesResizeObserver: null,
      messagesWidthAnchor: null,
      sessionMenu: null,
      sessionTools: null,
      setCloseMobileSidebar: noop,
      setComposerScroll: noop,
      setMessagesResizeObserver: noop,
      setMessagesWidthAnchor: noop,
      setSessionMenu: noop,
      setSessionTools: noop,
      setSidebarLayoutCleanup: noop,
      setTaskPlanScroll: noop,
      setWorkspaceOpenIn: noop,
      sidebarLayoutCleanup: null,
      taskPlanScroll: null,
      workspaceOpenIn: null,
    },
    "features/appearance/theme.js": { appearance: { theme: "dark" } },
    "features/approval-state.js": { setApprovalSignature: noop },
  }, async loader => {
    const [stateMod, shellMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/shell.js"),
    ]);
    stateMod.setSession({ readOnly: false, serviceConnected: true, device: { id: "dev-1" }, capabilities: {} });
    stateMod.setConnected(true);
    stateMod.setTransportConnected(true);
    stateMod.setSidebar({ recent: [], pinnedThreads: [], projects: [] });

    try {
      shellMod.shell();
    } catch (err) {
      if (err !== CAPTURED_SENTINEL) throw err;
    }
    assert.equal(typeof capturedAfterComposerUpdate, "function");

    capturedAfterComposerUpdate();
    assert.equal(newChat.disabled, false);
    assert.equal(rowMenu.disabled, false);

    stateMod.setSession({ readOnly: true, serviceConnected: true, device: { id: "dev-1" }, capabilities: {} });
    capturedAfterComposerUpdate();
    assert.equal(newChat.disabled, true);
    assert.equal(rowMenu.disabled, true);

    stateMod.setSession({ readOnly: false, serviceConnected: true, device: { id: "dev-1" }, capabilities: {} });
    stateMod.setConnected(false);
    stateMod.setTransportConnected(false);
    capturedAfterComposerUpdate();
    assert.equal(newChat.disabled, true);
    assert.equal(rowMenu.disabled, true);

    // 非外部占用的单会话局部只读（如子智能体、缺失会话、已过期临时侧边）也不得连坐禁用全局新建和侧栏行菜单。
    stateMod.setConnected(true);
    stateMod.setTransportConnected(true);
    mainState.thread = { id: "owned", backend: "codex", externalWriter: false, readOnly: true };
    capturedAfterComposerUpdate();
    assert.equal(newChat.disabled, false);
    assert.equal(rowMenu.disabled, false);
  }, { globals });
});


test("占用重试只核对一次，仍被持有时保留提示和原输入", async () => {
  const h = await createThreadOwnershipHarness();
  const retry = h.nodes.get("#thread-ownership-retry");
  const pending = h.context.retryThreadOwnership();
  assert.equal(retry.disabled, true);
  assert.equal(retry.attributes["aria-busy"], "true");
  assert.equal(retry.textContent, "重试中…");
  await h.context.retryThreadOwnership();
  assert.deepEqual(h.reads, ["owned"]);
  h.resolve();
  await pending;
  assert.equal(h.nodes.get("#composer").hidden, true);
  assert.equal(retry.disabled, false);
  assert.equal(retry.textContent, "重试");
  assert.equal(retry.attributes["aria-busy"], "false");
  assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  assert.deepEqual(h.focusCalls, []);
  assert.deepEqual(h.notices, []);
});


test("确认外部锁释放后恢复原编辑器，手动重试可继续原草稿", async () => {
  const h = await createThreadOwnershipHarness();
  const pending = h.context.retryThreadOwnership();
  h.release();
  h.resolve();
  await pending;
  assert.equal(h.nodes.get("#composer").hidden, false);
  assert.equal(h.nodes.get("#thread-ownership").hidden, true);
  assert.equal(h.context.threadReadOnly(), false);
  assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  assert.equal(h.context.queue, h.queue);
  assert.deepEqual(h.focusCalls.map(options => options.preventScroll), [true]);
});


test("Claude 会话在本机客户端、网页、手机和 Android 上都提供“关闭其他占用”，Codex 和旧后台只有重试", async () => {
  const claude = (await createThreadOwnershipHarness({ claude: true })).nodes;
  const release = claude.get("#thread-ownership-release");
  assert.equal(release.hidden, false);
  assert.equal(release.textContent, "关闭其他占用");
  assert.equal(claude.get("#thread-ownership-retry").hidden, false);
  assert.equal((await createThreadOwnershipHarness()).nodes.get("#thread-ownership-release").hidden, true, "Codex 的占用提示仍只有重试");
  const remote = (await createThreadOwnershipHarness({ claude: true, remote: true })).nodes;
  assert.equal(remote.get("#thread-ownership-release").hidden, false, "远程网页、手机和 Android 与本机客户端一样显示");
  assert.equal(remote.get("#thread-ownership-release").textContent, "关闭其他占用");
  assert.equal((await createThreadOwnershipHarness({ claude: true, legacyServer: true })).nodes.get("#thread-ownership-release").hidden, true,
    "旧后台没有声明该能力，不显示一个会 404 的按钮");
  const readOnly = await createThreadOwnershipHarness({ claude: true });
  readOnly.context.session = { ...readOnly.context.session, readOnly: true };
  readOnly.context.renderThreadOwnership();
  assert.equal(readOnly.nodes.get("#thread-ownership-release").hidden, true, "设备只读授权时不能结束别的进程");
});


test("远程网页、手机和 Android 点“关闭其他占用”与本机客户端提交同一个请求并恢复输入", async () => {
  const h = await createThreadOwnershipHarness({ claude: true, remote: true });
  const pending = h.context.releaseThreadHolders();
  await settle();
  assert.equal(h.confirms.length, 1, "同样先弹出危险确认");
  assert.equal(h.confirms[0][3], true);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].path, "/api/action/releaseExternalHolders");
  assert.deepEqual({ ...h.calls[0].body }, { threadId: "owned" });
  h.respond({ requestId: "request-1", state: "completed", result: { ok: true, released: 1 } });
  await settle();
  assert.deepEqual(h.reads, ["owned"]);
  h.release();
  h.resolve();
  await pending;
  assert.equal(h.nodes.get("#composer").hidden, false);
  assert.equal(h.notices.at(-1).message, "已关闭其他占用，可以继续使用这个会话。");
});


test("关闭其他占用：弹窗写明占用进程，确认后由服务端结束并恢复编辑器，期间不重复提交", async () => {
  const h = await createThreadOwnershipHarness({ claude: true });
  const release = h.nodes.get("#thread-ownership-release");
  const pending = h.context.releaseThreadHolders();
  await settle();
  assert.equal(h.confirms.length, 1);
  const [title, message, action, danger] = h.confirms[0];
  assert.equal(title, "关闭其他占用");
  assert.equal(action, "关闭其他占用");
  assert.equal(danger, true, "结束别的应用的进程必须使用危险确认");
  assert.match(message, /2 个进程/);
  assert.match(message, /终端里打开的 claude（PID 4242）/);
  assert.match(message, /后台任务（旧版 Elves 或 claude --bg 启动，PID 4300）/);
  assert.match(message, /正在执行的任务会被中断/);
  assert.match(message, /Elves 自己的会话进程不受影响/);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].path, "/api/action/releaseExternalHolders");
  assert.deepEqual(Object.keys(h.calls[0].body), ["threadId"], "只提交会话标识，要结束哪些进程由服务端核对");
  assert.equal(h.calls[0].body.threadId, "owned");
  assert.equal(h.calls[0].id, "request-1");
  // 处理中：两个按钮都禁用，只有发起的按钮显示处理中，保留原宽度由样式负责。
  assert.equal(release.disabled, true);
  assert.equal(release.textContent, "关闭中…");
  assert.equal(release.attributes["aria-busy"], "true");
  const retry = h.nodes.get("#thread-ownership-retry");
  assert.equal(retry.disabled, true);
  assert.equal(retry.textContent, "重试");
  await h.context.releaseThreadHolders();
  await h.context.retryThreadOwnership();
  assert.equal(h.calls.length, 1, "进行中再次点击不重复提交");
  assert.deepEqual(h.reads, []);
  h.respond({ requestId: "request-1", state: "completed", result: { ok: true, released: 2 } });
  await settle();
  assert.deepEqual(h.reads, ["owned"], "服务端确认后重新读取会话，由服务端判定是否仍被占用");
  h.release();
  h.resolve();
  await pending;
  assert.equal(h.nodes.get("#composer").hidden, false);
  assert.equal(h.nodes.get("#thread-ownership").hidden, true);
  assert.equal(h.notices.at(-1).message, "已关闭其他占用，可以继续使用这个会话。");
  assert.equal(h.notices.at(-1).error, undefined);
  assert.equal(h.nodes.get("#prompt").value, h.draft.text, "草稿原样保留");
  assert.equal(h.context.queue, h.queue);
  assert.deepEqual(h.focusCalls.map(options => options.preventScroll), [true]);
  assert.equal(release.disabled, false);
  assert.equal(release.attributes["aria-busy"], "false");
});


test("取消关闭其他占用不发请求，会话仍被占用时给出提示并保留输入", async () => {
  const h = await createThreadOwnershipHarness({ claude: true });
  h.answer(false);
  await h.context.releaseThreadHolders();
  assert.equal(h.confirms.length, 1);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.notices, []);
  assert.equal(h.nodes.get("#thread-ownership-release").disabled, false);
  h.answer(true);
  const pending = h.context.releaseThreadHolders();
  await settle();
  h.respond({ requestId: "request-1", state: "completed", result: { ok: true, released: 1 } });
  await settle();
  h.resolve();
  await pending;
  assert.match(h.notices.at(-1).message, /仍被占用/);
  assert.equal(h.notices.at(-1).error, true);
  assert.equal(h.nodes.get("#composer").hidden, true);
  assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  assert.deepEqual(h.focusCalls, []);
});


test("服务端拒绝关闭其他占用时说明原因、重新读取实际占用并保留提示和输入", async () => {
  const h = await createThreadOwnershipHarness({ claude: true });
  const pending = h.context.releaseThreadHolders();
  await settle();
  h.respond({
    requestId: "request-1",
    state: "failed",
    result: { ok: false, code: 409, message: "仍有 1 个进程没有退出，未能关闭其他占用" },
  });
  await settle();
  assert.deepEqual(h.reads, ["owned"], "失败时可能已有部分进程退出，重新读取让提示反映实际占用");
  h.resolve();
  await pending;
  assert.deepEqual(h.notices, [{ message: "关闭其他占用失败：仍有 1 个进程没有退出，未能关闭其他占用", error: true }]);
  assert.equal(h.nodes.get("#composer").hidden, true);
  assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  assert.equal(h.nodes.get("#thread-ownership-release").disabled, false);
  assert.equal(h.nodes.get("#thread-ownership-release").textContent, "关闭其他占用");
});


test("关闭其他占用成功后重新读取会话失败时，不报成关闭失败", async () => {
  const h = await createThreadOwnershipHarness({ claude: true });
  const pending = h.context.releaseThreadHolders();
  await settle();
  h.respond({ requestId: "request-1", state: "completed", result: { ok: true, released: 2 } });
  await settle();
  h.reject(new Error("网络中断"));
  await pending;
  assert.deepEqual(h.notices, [{ message: "已关闭其他占用，但重新读取会话失败：网络中断，请点“重试”核对。", error: true }]);
  assert.equal(h.nodes.get("#thread-ownership-release").disabled, false);
  assert.equal(h.nodes.get("#thread-ownership-release").textContent, "关闭其他占用");
});


test("确认弹窗期间切换会话或连接后，旧确认不会结束别的会话的占用", async () => {
  for (const change of ["selectedId", "selectionToken", "scope", "nativeConnectionVersion"]) {
    const h = await createThreadOwnershipHarness({ claude: true });
    const pending = h.context.releaseThreadHolders();
    h.context[change] = change === "nativeConnectionVersion" ? 5 : "changed";
    await pending;
    assert.deepEqual(h.calls, [], change);
    assert.equal(h.nodes.get("#thread-ownership-release").textContent, "关闭其他占用", change);
  }
});


test("会话被其他应用占用时只限制输入：关闭其他占用可提交，设备只读和子代理仍拒绝", async () => {
  const mainState = {
    selectedId: "owned",
    creating: false,
    thread: { id: "owned", externalWriter: true, readOnly: true },
  };
  await withHarnessMocks({
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      getConversationPanesForThread: () => [],
      getSubscribedConversationPanes: () => [],
    },
    "features/session/related-state.js": {
      relatedSessionView: null,
      relatedThreadViews: new Map(),
      relatedNavigationOwner: "test",
      syncRelatedMenuCapabilities: noop,
      threadSideCapabilities: new Map(),
      threadSubagentCapabilities: new Map(),
    },
  }, async loader => {
    const [stateMod, capMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/session/capabilities.js"),
    ]);
    stateMod.setSession({ readOnly: false, device: { id: "dev" } });
    assert.equal(capMod.threadActionReadOnly("send"), true, "占用中仍不能发送");
    assert.equal(capMod.threadActionReadOnly("releaseExternalHolders"), false);
    assert.equal(capMod.threadReadOnlyApartFromOwnership(), false);
    stateMod.setSession({ readOnly: true, device: { id: "dev" } });
    assert.equal(capMod.threadActionReadOnly("releaseExternalHolders"), true, "设备只读授权不能结束别的进程");
    stateMod.setSession({ readOnly: false, device: { id: "dev" } });
    mainState.thread = { id: "owned", externalWriter: true, readOnly: true, viewKind: "subagent" };
    assert.equal(capMod.threadActionReadOnly("releaseExternalHolders"), true);
    mainState.thread = { id: "owned", externalWriter: false, readOnly: true };
    assert.equal(capMod.threadReadOnlyApartFromOwnership(), true, "并非因占用而只读时不放行");
  }, { globals: createBaseBrowserGlobals() });
});


test("Open in 不因会话被其他应用占用而隐藏，设备只读和子代理仍隐藏", async () => {
  const item = { id: "main", instanceId: "claude:wsl:fixture", wslDistribution: "claude-test", wslUser: "junes", cwd: "E:\\code" };
  const mainState = {
    selectedId: "main",
    creating: false,
    thread: { ...item, externalWriter: true, readOnly: true },
  };
  const globals = createBaseBrowserGlobals({
    window: { __TAURI__: { core: { invoke: noop } } },
  });
  await withHarnessMocks({
    "ui/dom.js": { element: makeEl, button: makeBtn },
    "ui/icons.js": { icon: name => makeEl("span", `ui-icon-${name}`) },
    "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
    "ui/dialog.js": { confirmAction: async () => true },
    "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, renderPopup: noop },
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      getConversationPanesForThread: () => [],
      getSubscribedConversationPanes: () => [],
    },
    "features/api.js": { api: async () => ({}) },
    "features/session/related-state.js": {
      relatedSessionView: null,
      relatedThreadViews: new Map(),
      relatedNavigationOwner: "test",
      syncRelatedMenuCapabilities: noop,
      threadSideCapabilities: new Map(),
      threadSubagentCapabilities: new Map(),
    },
    "features/session/thread-cache.js": { currentThreadDisplay: () => null },
  }, async loader => {
    const [stateMod, capMod, openInMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/session/capabilities.js"),
      loader.importModule("features/session/open-in.js"),
    ]);
    stateMod.setPageLeaving(false);
    stateMod.setNativeConnectionVersion(1);
    stateMod.setSession({
      transport: "desktop",
      readOnly: false,
      device: { id: "dev" },
      capabilities: { workspaceOpenIn: true },
    });
    stateMod.setSidebar({
      recent: [item],
      pinnedThreads: [],
      projects: [],
      preferences: { mode: "chronological", chats: "all", projects: "all", pinned: "all" },
    });

    assert.equal(capMod.threadReadOnly(), true, "占用时会话本身仍是只读");
    assert.equal(openInMod.clientOpenInContext()?.wslInstance, true, "顶部 Open in 入口保留");
    assert.ok(openInMod.threadOpenInMenu(item), "会话右键菜单里的打开方式保留");

    stateMod.setSession({ ...stateMod.session, readOnly: true });
    assert.equal(openInMod.clientOpenInContext(), null, "设备只读授权时仍不提供");

    stateMod.setSession({ ...stateMod.session, readOnly: false });
    mainState.thread.viewKind = "subagent";
    assert.equal(openInMod.clientOpenInContext(), null, "子代理阅读页仍不提供");

    mainState.thread = { ...item, externalWriter: false, readOnly: true };
    assert.equal(openInMod.clientOpenInContext(), null, "并非因占用而只读的会话仍不提供");
  }, { globals });
});


test("占用检查失败保留提示与输入，离线不发起重试", async () => {
  const h = await createThreadOwnershipHarness();
  const pending = h.context.retryThreadOwnership();
  h.reject(new Error("读取失败"));
  await pending;
  assert.equal(h.nodes.get("#composer").hidden, true);
  assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  assert.deepEqual(h.notices, [{ message: "检查会话占用失败：读取失败", error: true }]);
  h.context.connected = false;
  h.context.renderThreadOwnership();
  assert.equal(h.nodes.get("#thread-ownership-retry").disabled, true);
  await h.context.retryThreadOwnership();
  assert.deepEqual(h.reads, ["owned"]);
});


for (const change of ["selectedId", "selectionToken", "scope", "nativeConnectionVersion"])
  test(`切换${change}后迟到的占用重试不抢焦点、不清理草稿`, async () => {
    const h = await createThreadOwnershipHarness();
    const pending = h.context.retryThreadOwnership();
    h.context[change] = change === "nativeConnectionVersion" ? 5 : "changed";
    h.release();
    h.resolve();
    await pending;
    assert.deepEqual(h.focusCalls, []);
    assert.deepEqual(h.notices, []);
    assert.equal(h.context.queue, h.queue);
    assert.equal(h.nodes.get("#prompt").value, h.draft.text);
  });


test("过期侧边阅读后提交已读，清除父会话蓝点并保留其它侧边未读", async () => {
  const parent = { id: "parent", hasUnreadTurn: false, sideThreadAttention: { unread: true } };
  const otherParent = { id: "other-parent", sideThreadAttention: { unread: true } };
  const h = await createMarkReadHarness({
    selectedId: "side",
    thread: { id: "side", viewKind: "side", readOnly: true, sideThreadExpired: true, hasUnreadTurn: true },
    relatedSessionView: { threadId: "side", kind: "side" },
    sidebar: {
      recent: [parent, otherParent],
      pinnedThreads: [],
      projects: [],
      unreadSideThreads: [
        { id: "side", parentThreadId: "parent" },
        { id: "other-side", parentThreadId: "other-parent" },
      ],
    },
  });

  await h.markVisibleThreadRead();
  assert.equal(h.acknowledgements.length, 1, "侧边只读不应禁止已读回执");
  assert.equal(h.acknowledgements[0].action, "markRead");
  assert.equal(h.acknowledgements[0].payload.threadId, "side");
  assert.equal(h.transportCalls.length, 1, "已读须通过真实 api 和传输层，不得被中间的只读检查拦截");
  assert.equal(h.mainState.thread.hasUnreadTurn, false);
  assert.equal(parent.sideThreadAttention.unread, false);
  assert.equal(otherParent.sideThreadAttention.unread, true);
  assert.deepEqual(h.stateMod.getSidebar().unreadSideThreads.map(item => item.id), ["other-side"]);

  parent.sideThreadAttention.unread = true;
  h.stateMod.getSidebar().unreadSideThreads.push(
    { id: "side", parentThreadId: "parent" },
    { id: "same-parent-side", parentThreadId: "parent" }
  );
  h.markSidebarThreadReadLocally("side");
  assert.equal(parent.sideThreadAttention.unread, true, "同父会话仍有未读侧边时保留蓝点");
  h.markSidebarThreadReadLocally("same-parent-side");
  assert.equal(parent.sideThreadAttention.unread, false);

  h.stateMod.setSession({ ...h.stateMod.session, readOnly: true });
  await h.markVisibleThreadRead();
  assert.equal(h.acknowledgements.length, 1, "设备只读授权仍不允许提交已读");
  await assert.rejects(h.mutate("markRead", { threadId: "side" }), error => error.code === 403);

  h.stateMod.setSession({ ...h.stateMod.session, readOnly: false });
  await assert.rejects(h.mutate("send", { threadId: "side" }), error => error.code === 403);
  h.mainState.thread.viewKind = "subagent";
  await assert.rejects(h.mutate("markRead", { threadId: "side" }), error => error.code === 403);
});


test("显式打开主会话即使历史仍在读取且阅读位置不在底部也提交已读", async () => {
  const h = await createMarkReadHarness({
    selectedId: "main",
    thread: { id: "main", hasUnreadTurn: true },
    historyInitialized: false,
    historyError: "最新历史仍在读取",
    transcriptChecking: true,
    followMessages: false,
    sidebar: {
      recent: [{ id: "main", hasUnreadTurn: true }],
      pinnedThreads: [],
      projects: [],
      unreadSideThreads: [],
    },
  });
  await h.markVisibleThreadRead("main", { opened: true });
  assert.equal(h.acknowledgements.length, 1);
  assert.equal(h.acknowledgements[0].action, "markRead");
  assert.equal(h.mainState.thread.hasUnreadTurn, false);
});


test("删除主会话的确认文案保持精简并保留目标、永久删除、不可恢复与项目文件不受影响边界", async () => {
  const h = await createSidebarDeletionHarness();
  let confirmation = "";
  h.setConfirmAction(async (_title, message) => { confirmation = message; return true; });
  h.setLoadSidebar(asyncNoop);
  const deletion = h.deletionMod.deleteSidebarThread(h.target);
  await settle();
  assert.ok(confirmation.includes(h.target.title));
  assert.match(confirmation, /永久删除/);
  assert.match(confirmation, /原生会话历史/);
  assert.match(confirmation, /不可恢复/);
  assert.match(confirmation, /项目文件不受影响/);
  assert.doesNotMatch(confirmation, /执行中的任务需先停止/);
  h.reply.resolve({ ok: true, threadId: h.target.id, deleted: true, status: "local_deleted" });
  await deletion;
});


test("confirmAction 方案 A：区分 danger/info 语义槽、提供右上角关闭按钮且初始焦点落于取消按钮", async () => {
  const body = makeEl("body");
  const doc = {
    body,
    activeElement: body,
    createElement: tag => {
      const node = makeEl(tag);
      node.focus = () => { doc.activeElement = node; };
      node.showModal = () => { node.open = true; };
      node.close = value => { node.open = false; node.returnValue = value ?? ""; node.onclose?.(); };
      return node;
    },
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
  };
  await withHarnessMocks({}, async loader => {
    const { confirmAction } = await loader.importModule("ui/dialog.js");
    // 1) 危险确认：danger 语义类、右上角关闭按钮、初始焦点在取消按钮、点关闭返回 false
    const p1 = confirmAction("删除定时任务", "删除「每日巡检」？", "删除", true);
    const dlg1 = body.querySelector("#confirmation-dialog");
    assert.ok(dlg1, "应创建 #confirmation-dialog");
    assert.ok(dlg1.classList.contains("confirmation-dialog--danger"));
    assert.ok(dlg1.querySelector(".confirmation-icon"), "应包含左侧独立图标槽");
    const closeBtn1 = dlg1.querySelector(".confirmation-close");
    assert.ok(closeBtn1, "应包含右上角关闭按钮");
    assert.equal(doc.activeElement.textContent, "取消", "打开后初始焦点必须落在取消按钮上");
    closeBtn1.click();
    assert.equal(await p1, false, "点击右上角关闭应返回 false");

    // 2) 普通确认：info 语义类，点击确认按钮返回 true
    const p2 = confirmAction("重新读取设置", "未保存修改将被替换。", "重新读取", false);
    const dlg2 = body.querySelector("#confirmation-dialog");
    assert.ok(dlg2.classList.contains("confirmation-dialog--info"));
    const actions2 = dlg2.querySelector(".confirmation-actions");
    const confirmBtn2 = actions2.children[1];
    assert.ok(confirmBtn2.classList.contains("ui-button--primary"));
    confirmBtn2.click();
    assert.equal(await p2, true, "点击主操作按钮应返回 true");
  }, {
    globals: {
      document: doc,
      window: { addEventListener: noop, removeEventListener: noop },
    },
  });
});


test("Claude 和 Antigravity 删除须由新服务声明能力且确认永久删除", async () => {
  const cases = [
    ["claude", { id: "claude-0192b123-4567-7890-abcd-ef0123456789", title: "Claude 删除目标" }],
    ["antigravity", { id: "antigravity-delete-target", title: "AGY 删除目标" }],
  ];
  for (const [, target] of cases) {
    const h = await createSidebarDeletionHarness({ target });
    await h.deletionMod.deleteSidebarThread(h.target);
    assert.equal(h.calls.length, 0);
    assert.match(h.notices.at(-1).message, /更新 Elves/);
    h.stateMod.setSession({ ...h.stateMod.session, capabilities: { nativePermanentDeletion: true } });
    let confirmation;
    h.setConfirmAction(async (title, body, label) => { confirmation = { title, body, label }; return true; });
    h.setLoadSidebar(asyncNoop);
    const operation = h.deletionMod.deleteSidebarThread(h.target);
    await settle();
    assert.equal(confirmation.title, "删除会话");
    assert.equal(confirmation.label, "删除会话");
    assert.match(confirmation.body, /原生会话历史/);
    assert.match(confirmation.body, /项目文件不受影响/);
    assert.equal(h.calls[0].payload.permanent, true);
    h.reply.resolve({ ok: true, threadId: h.target.id, deleted: true, status: "permanently_deleted" });
    await operation;
    assert.equal(h.notices.at(-1).message, "会话已永久删除");
  }
});


test("确认删除清理取回及冲突草稿的持久记录，只作用于准确会话", async () => {
  const h = await createSidebarDeletionHarness();
  const removed = [];
  h.draftsMod.setRecoveryScope("scope");
  h.setRecoveryStore({
    remove: async (...args) => removed.push(args),
    put: asyncNoop,
    activate: asyncNoop,
    clear: asyncNoop,
  });
  h.queueStateMod.queuedEdits.set(h.target.id, { editId: "target-edit", state: "editing", threadId: h.target.id, deviceId: "device-a" });
  h.draftsMod.failedInputRecoveries.set("target", { deviceId: "device-a", payload: { threadId: h.target.id } });
  h.draftsMod.failedInputRecoveries.set("control", { deviceId: "device-a", payload: { threadId: h.control.id } });
  h.deletionMod.applyThreadDeletion(h.target.id);
  await settle();
  assert.equal(h.draftsMod.failedInputRecoveries.has("target"), false);
  assert.equal(h.draftsMod.failedInputRecoveries.has("control"), true);
  assert.equal(removed.some(entry => entry[0] === "scope" && entry[1] === "failed" && entry[2] === "target"), true);
  assert.equal(removed.some(entry => entry[0] === "scope" && entry[1] === "queue-edit" && entry[2] === "target-edit"), true);
  h.assertControlRetained();
});


test("删除空闲目标不受另一会话 busy/stopping 状态误阻止", async () => {
  const mainState = { selectedId: "running", creating: false, thread: { id: "running" } };
  await withHarnessMocks({
    "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
    "ui/dialog.js": { confirmAction: async () => true },
    "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      getMainPaneRef: () => null,
      getMainConversationPane: () => null,
      cancelPaneOptimizationsForThread: noop,
    },
    "core/stores.js": {
      readCache: { remove: asyncNoop },
      recoveryStore: { remove: asyncNoop },
      transcriptCache: { remove: noop },
    },
    "features/api.js": { api: async () => ({}) },
    "features/conversation/compaction.js": { compactionLocked: () => false, compactions: new Map(), persistCompactions: noop },
    "features/conversation/history-state.js": { clearThreadInlineError: noop },
    "features/conversation/live-store.js": { removeLiveThreadStore: noop },
    "features/conversation/receipt-registry.js": { allReceipts: () => [], receiptForPayload: () => null },
    "features/conversation/pending-store.js": { savePending: noop },
    "features/composer/prompt-optimization-state.js": { cancelPromptOptimizationsForThread: noop },
    "features/goal/composer.js": { persistGoalComposerRecoveries: () => true },
    "features/goal/state.js": {
      goalComposerAction: () => false, goalComposerRecoveries: new Map(),
      goalEditDraft: null, goalEditDraftFor: () => null, goalEditPending: null, goalEditPendingFor: () => null,
      goalRecordThreadId: () => null, setGoalEditDraft: noop, setGoalEditDraftFor: noop,
      setGoalEditPending: noop, setGoalEditPendingFor: noop, stopGoalLiveTimer: noop, stopGoalLiveTimerFor: noop,
    },
    "features/messages/user-content.js": { readMarkRequests: new Map() },
    "features/session/related.js": { returnToParentSession: asyncNoop },
    "features/session/related-state.js": { relatedBackPending: false, relatedSessionView: null, relatedThreadViews: new Map() },
    "features/session/thread-cache.js": { cacheDisplayData: noop, readScope: null, sidebarSnapshot: v => v, threadDisplayKey: id => id, threadDisplays: new Map() },
    "features/shell-state.js": { sessionMenu: null, sessionTools: undefined },
    "features/sidebar/actions.js": { sidebarBusy: false },
  }, async loader => {
    const [stateMod, deletionMod, queueStateMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/sidebar/thread-deletion.js"),
      loader.importModule("features/queue/state.js"),
    ]);
    stateMod.setSession({ device: { id: "device" } });
    stateMod.setBusy(true);
    stateMod.setStopping(false);

    assert.equal(deletionMod.threadDeletionConflict("idle"), false);
    assert.equal(deletionMod.threadDeletionConflict("running"), true);
    stateMod.setBusy(false);
    stateMod.setStopping(true);
    assert.equal(deletionMod.threadDeletionConflict("idle"), false);
    assert.equal(deletionMod.threadDeletionConflict("running"), true);
    queueStateMod.queuedEdits.set("idle", { state: "editing" });
    assert.equal(deletionMod.threadDeletionConflict("idle"), false, "仅有取回草稿允许删除");
    queueStateMod.queuedEdits.get("idle").state = "starting";
    assert.equal(deletionMod.threadDeletionConflict("idle"), true, "取回请求在途仍须保护");
    queueStateMod.queuedEdits.get("idle").state = "editing";
    queueStateMod.queuedActionBusy.add("idle:message");
    assert.equal(deletionMod.threadDeletionConflict("idle"), true, "编辑提交中仍须保护");
  }, { globals: createBaseBrowserGlobals() });
});


test("删除成功回执后迟到详情409只保留成功提示，不恢复会话或重发删除", async () => {
  const read = deferred(), timers = [], sidebarReads = [], locations = [], calls = [], notices = [];
  const reply = deferred();
  const target = { id: "delete-target", title: "本轮删除目标" };
  const control = { id: "control", title: "另一会话" };
  const memStorage = createMemoryStorage();
  const mainState = {
    selectedId: target.id,
    thread: { id: target.id },
    creating: false,
    selectionVersion: 1,
    selectionToken: "sel-del-409",
    threadReadVersion: 0,
    threadReadFailed: false,
    tokenUsageVersion: 0,
    questionVersion: 0,
    statusVersion: 0,
    compactionVersion: 0,
    messageVersion: 0,
    queueVersion: 0,
    queueSnapshotVersion: null,
    retiredQueueEpochs: new Set(),
    turns: new Map(),
    transcriptEvents: new Map(),
    renderedItems: new Map(),
    renderedTurns: new Map(),
    renderedActivities: new Map(),
    itemVersions: new Map(),
    turnVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
    lifecycle: null,
    historyInitialized: false,
    historyError: "",
  };

  let dataController = null;
  const mainPane = {
    primaryMain: true,
    mode: "main",
    get threadId() { return mainState.selectedId; },
    get bindingEpoch() { return mainState.selectionVersion; },
    state: mainState,
    reloadThread: () => dataController.reloadThread(),
    resetTranscriptState: () => dataController.abortReads("reset"),
    resetNotifiedSnapshots: noop,
  };

  const globals = createBaseBrowserGlobals({
    sessionStorage: memStorage,
    location: { hash: `#thread=${target.id}`, pathname: "/", search: "" },
    history: { replaceState(_state, _title, value) { locations.push(value); } },
    extra: {
      setTimeout: fn => { timers.push(fn); return timers.length; },
      clearTimeout: noop,
    },
  });

  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/notice.js": { notice: (message, error) => notices.push({ message, error }), syncNoticeOwner: noop },
      "core/util.js": { randomId: () => "original-delete-receipt" },
      "core/stores.js": {
        readCache: { remove: asyncNoop, get: async () => null, put: asyncNoop },
        recoveryStore: { remove: asyncNoop, put: asyncNoop, activate: asyncNoop, clear: asyncNoop },
        transcriptCache: { remove: noop, clear: noop, get: () => null, put: v => v },
      },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getMainPaneRef: () => null,
        getMainConversationPane: () => mainPane,
        cancelPaneOptimizationsForThread: noop,
        getConversationPanesForThread: () => [mainPane],
        getSubscribedConversationPanes: () => [mainPane],
        dispatchToSubscribedPanes: noop,
      },
      "features/api.js": {
        api: async (path, payload, _id, signal) => {
          assert.equal(path, "/api/read/thread");
          assert.equal(payload.threadId, target.id);
          read.signal = signal;
          return read.promise;
        },
        operationErrorState: err => err?.operationState || "failed",
        receiptResultState: r => r?.state || "unknown",
      },
      "features/conversation/compaction.js": {
        checkPendingCompactionReceipt: noop,
        compactionLocked: () => false,
        compactionVersion: 0,
        compactions: new Map(),
        currentCompaction: () => null,
        normalizeCompaction: v => v,
        persistCompactions: noop,
        reconcileCompaction: noop,
      },
      "features/conversation/history-state.js": {
        clearThreadInlineError: noop,
        currentClaudeHistoryOrder: () => null,
        historyLoadFrame: null,
        legacySentDisplayTurn: () => false,
        messageFrame: null,
        recentHistoryPage: null,
        setHistoryLoadFrame: noop,
        setMessageFrame: noop,
        setRecentHistoryPage: noop,
        visibleMessageAnchor: () => null,
      },
      "features/conversation/live-store.js": {
        cloneTurnsMap: m => new Map(m),
        currentLiveThreadLimit: () => 4,
        getLiveThreadStore: () => null,
        liveThreadMatchesFingerprint: () => false,
        putLiveThreadStore: (_scope, _id, entry) => { if (entry?.view) liveViews.push(entry.view); },
        removeLiveThreadStore: noop,
      },
      "features/conversation/receipt-registry.js": { allReceipts: () => [], receiptForPayload: () => null },
      "features/conversation/pending-store.js": { savePending: noop },
      "features/composer/prompt-optimization-state.js": { cancelPromptOptimizationsForThread: noop },
      "features/goal/composer.js": { persistGoalComposerRecoveries: () => true },
      "features/goal/state.js": {
        goalComposerAction: () => false, goalComposerRecoveries: new Map(),
        goalEditDraft: null, goalEditDraftFor: () => null, goalEditPending: null, goalEditPendingFor: () => null,
        goalRecordThreadId: () => null, setGoalEditDraft: noop, setGoalEditDraftFor: noop,
        setGoalEditPending: noop, setGoalEditPendingFor: noop, stopGoalLiveTimer: noop, stopGoalLiveTimerFor: noop,
      },
      "features/messages/user-content.js": { readMarkRequests: new Map() },
      "features/messages/activity-state.js": { stopActivityTimer: noop },
      "features/messages/media-state.js": { abortMessageImageRefreshes: noop, messageImageReadSequence: 0, setMessageImageReadSequence: noop },
      "features/messages/message-edit.js": { registerTranscriptPersistCanceler: noop },
      "features/queue/queue.js": { finishQueueDrag: noop },
      "features/session/related.js": { returnToParentSession: asyncNoop },
      "features/session/related-state.js": {
        relatedBackPending: false, relatedSessionView: null, relatedThreadViews: new Map(),
        relatedNavigationOwner: "test", syncRelatedMenuCapabilities: noop,
        threadSideCapabilities: new Map(), threadSubagentCapabilities: new Map(),
      },
      "features/session/thread-cache.js": {
        cacheDisplayData: noop, readScope: null, sidebarSnapshot: v => v, threadDisplayKey: id => id, threadDisplays: new Map(),
        readingPosition: () => ({ followMessages: true, scrollTop: 0, anchor: null }), rememberReadingPosition: noop, threadEphemeralState: () => undefined,
      },
      "features/session/thread-display.js": { rememberThreadDisplay: noop },
      "features/shell-state.js": { composerScroll: null, sessionMenu: { removeThread: noop }, sessionTools: undefined },
      "features/sidebar/actions.js": { sidebarBusy: false },
      "features/conversation/history.js": { applyHistoryPageToState: noop },
      "features/conversation/stream-pacer.js": { clearStreamPacer: noop, flushStreamPacer: noop, seedStreamPacerFromTurns: noop },
      "features/conversation/selection-state.js": { selectionController: null, setRelatedReturnTranscript: noop, setSelectionController: noop },
      "features/approval-requests.js": { mergeBlockingRequestsRead: noop, syncAsyncQuestionsInBlockingState: noop },
      "features/approval-state.js": {
        approvalDrafts: new Map(), approvalReplies: new Map(), blockingRequestStates: new Map(),
        blockingRequestState: () => ({ generation: 0 }), questionDrafts: new Map(), questionReplyReceipts: new Map(),
        replaceAsyncQuestions: noop, replaceBlockingRequests: noop,
      },
      "markdown.js": { isMarkdownRendererReady: () => true, waitForMarkdownRenderer: asyncNoop },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsMod, deletionStateMod, deletionMod, draftsMod, readerMod, modelMod, transcriptMod, eventSyncMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/sidebar/deletion-state.js"),
    loader.importModule("features/sidebar/thread-deletion.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/conversation/session-reader.js"),
    loader.importModule("features/conversation/session-model.js"),
    loader.importModule("features/conversation/transcript.js"),
    loader.importModule("features/conversation/event-sync.js"),
  ]);
  registerCleanup(() => deletionStateMod.clearAllThreadDeletionPolls());

  mainState.lifecycle = modelMod.createSessionLifecycleState();
  stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, readOnly: false, serviceConnected: true, capabilities: {} });
  stateMod.setConnected(true);
  stateMod.setTransportConnected(true);
  stateMod.setSidebar({ recent: [target, control], pinnedThreads: [target, control], projects: [{ id: "project", threads: [target, control] }] });
  draftsMod.drafts.set(target.id, "删除目标草稿");
  draftsMod.drafts.set(control.id, "另一会话草稿");

  dataController = readerMod.createSessionDataController({
    paneId: "main-pane",
    paneMode: "main",
    getThreadId: () => mainState.selectedId,
    getBindingEpoch: () => mainState.selectionVersion,
    getOwnerScope: () => JSON.stringify([stateMod.session?.device?.id, stateMod.session?.device?.createdAtMs ?? null]),
    state: mainState,
    getMessagesEl: () => null,
    isDisposed: () => false,
    isVisible: () => true,
    isScopeValid: () => true,
    isActiveThread: () => false,
    onThreadReadError: error => notices.push({ message: error.message, error: true }),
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
    onScheduledMessagesChanged: noop,
    onMarkVisibleRead: noop,
  });

  actionsMod.registerActions({
    mutate: async (action, payload, options) => { calls.push({ action, payload, options }); return reply.promise; },
    loadSidebar: async () => { sidebarReads.push(true); },
    reloadThread: () => mainPane.reloadThread(),
    showWelcome: () => {
      transcriptMod.resetMessages();
      mainState.selectionVersion++;
      mainState.threadReadVersion++;
      mainState.selectedId = null;
      mainState.thread = null;
      mainState.creating = true;
    },
    renderSidebar: noop,
    updateComposer: noop,
    renderApprovals: noop,
    renderMessages: noop,
    scheduleMessages: noop,
    selectThread: asyncNoop,
    resolvePending: asyncNoop,
  });

  eventSyncMod.scheduleReload();
  timers.shift()();
  const deletion = deletionMod.deleteSidebarThread(target);
  await settle();
  reply.resolve({ ok: true, deleted: true, threadId: target.id, status: "local_deleted" });
  await deletion;
  assert.equal(read.signal.aborted, true);
  assert.equal(deletionStateMod.threadDeleted(target.id), true);
  assert.equal(mainState.selectedId, null);
  assert.equal(draftsMod.drafts.has(target.id), false);
  assert.equal(stateMod.getSidebar().recent.some(item => item.id === target.id), false);
  assert.deepEqual(locations, ["/"]);
  read.reject(Object.assign(new Error(`Codex 操作失败：thread not loaded: ${target.id}`), { code: 409 }));
  await settle();
  await settle();
  assert.deepEqual(notices, [{ message: "会话已永久删除", error: false }]);
  assert.equal(deletionStateMod.threadDeletions.get(deletionStateMod.threadDeletionKey(target.id)).state, "deleted");
  assert.equal(draftsMod.drafts.get(control.id), "另一会话草稿");
  assert.equal(calls.length, 1);
  assert.equal(sidebarReads.length, 1);
});


test("删除挂起期间同设备同会话的原生删除事实先生效，迟到HTTP失败不得重建unknown或提示失败", async () => {
  const h = await createSidebarDeletionHarness();
  const deletion = h.deletionMod.deleteSidebarThread(h.target);
  await settle();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].action, "deleteThread");
  assert.equal(h.calls[0].payload.threadId, h.target.id);
  assert.equal(h.calls[0].options.receiptId, "original-delete-receipt");
  const key = h.deletionStateMod.threadDeletionKey(h.target.id, "device-a");
  assert.equal(h.deletionStateMod.threadDeletions.get(key).state, "submitting");
  h.deletionMod.applyThreadDeletion(h.target.id, "device-a");
  const confirmed = h.deletionStateMod.threadDeletions.get(key);
  assert.equal(confirmed.state, "deleted");
  assert.equal(confirmed.id, "original-delete-receipt");
  assert.equal(h.draftsMod.drafts.has(h.target.id), false);
  assert.equal(h.stateMod.getSidebar().recent.some(item => item.id === h.target.id), false);
  h.failReply();
  await deletion;
  assert.equal(h.deletionStateMod.threadDeletions.get(key), confirmed);
  assert.equal(h.persisted().find(record => record.threadId === h.target.id).state, "deleted");
  assert.deepEqual(h.notices, []);
  assert.equal(h.calls.length, 1);
  h.assertControlRetained();
});


test("删除尚无原生确认时迟到HTTP失败保留原回执unknown并弹出错误提示", async () => {
  const h = await createSidebarDeletionHarness();
  const deletion = h.deletionMod.deleteSidebarThread(h.target);
  await settle();
  h.failReply();
  await deletion;
  const record = h.deletionStateMod.threadDeletions.get(h.deletionStateMod.threadDeletionKey(h.target.id, "device-a"));
  assert.equal(record.id, "original-delete-receipt");
  assert.equal(record.state, "unknown");
  assert.equal(h.persisted().find(item => item.threadId === h.target.id).state, "unknown");
  assert.equal(h.draftsMod.drafts.get(h.target.id), "删除目标草稿");
  assert.equal(h.stateMod.getSidebar().recent.some(item => item.id === h.target.id), true);
  assert.deepEqual(h.notices, [{ message: "Failed to fetch", error: true }]);
  assert.equal(h.calls.length, 1);
  h.assertControlRetained();
});


test("其他 Codex 持有明确拒绝删除时展示简洁提示，解除锁定并保留会话和草稿", async () => {
  const h = await createSidebarDeletionHarness();
  const deletion = h.deletionMod.deleteSidebarThread(h.target);
  await settle();
  const message = "该会话由其他 Codex 持有，当前无法删除。";
  h.reply.reject(Object.assign(new Error(message), { code: 409, operationState: "failed" }));
  await deletion;
  assert.equal(h.deletionStateMod.threadDeletions.has(h.deletionStateMod.threadDeletionKey(h.target.id)), false);
  assert.equal(h.draftsMod.drafts.get(h.target.id), "删除目标草稿");
  assert.equal(h.stateMod.getSidebar().recent.some(item => item.id === h.target.id), true);
  assert.deepEqual(h.notices, [{ message, error: true }]);
  assert.equal(h.calls.length, 1);
  h.assertControlRetained();
});


test("旧版删除unknown回执使用删除提示且手动核对仍未知时反馈提示且绝不重发", async () => {
  const h = await createSidebarDeletionHarness();
  const deletion = h.deletionMod.deleteSidebarThread(h.target);
  await settle();
  const legacy = "送达状态未知，请查看原生会话，不要重复发送";
  const expected = "删除结果尚未确认，请在原生客户端核对，勿重复删除。";
  h.reply.reject(Object.assign(new Error(legacy), { operationState: "unknown", outcomeUnknown: true }));
  await deletion;
  const key = h.deletionStateMod.threadDeletionKey(h.target.id);
  const record = h.deletionStateMod.threadDeletions.get(key);
  assert.equal(record.state, "unknown");
  assert.deepEqual(h.notices, [{ message: expected, error: true }], "输入区无删除横幅时，unknown 结果必须立即弹删除提示");
  const reads = [];
  h.setApi(async path => {
    reads.push(path);
    return { requestId: record.id, state: "unknown", result: { message: legacy } };
  });
  await h.deletionMod.checkThreadDeletion(record);
  assert.deepEqual(reads, ["/api/receipts/original-delete-receipt"]);
  assert.equal(h.deletionStateMod.threadDeletions.get(key).state, "unknown");
  assert.equal(h.draftsMod.drafts.get(h.target.id), "删除目标草稿");
  assert.deepEqual(h.notices, [{ message: expected, error: true }, { message: expected, error: true }],
    "用户主动点击核对删除结果且仍未知时必须反馈提示");
  assert.equal(h.calls.length, 1);
  h.assertControlRetained();
});


test("服务模式返回明确删除回执后立即清理目标，不提示未确认", async () => {
  const h = await createSidebarDeletionHarness();
  let refreshed = 0;
  h.setLoadSidebar(async () => { refreshed++; });
  const deletion = h.deletionMod.deleteSidebarThread(h.target);
  await settle();
  h.reply.resolve({
    ok: true, threadId: h.target.id, deleted: true, status: "local_deleted",
    executionTransport: "app-server-stdio",
  });
  await deletion;
  assert.equal(h.deletionStateMod.threadDeleted(h.target.id), true);
  assert.equal(h.stateMod.getSidebar().recent.some(item => item.id === h.target.id), false);
  assert.deepEqual(h.notices, [{ message: "会话已永久删除", error: false }]);
  assert.equal(refreshed, 1);
  assert.equal(h.calls.length, 1);
  h.assertControlRetained();
});


test("旧服务删除回执恢复后只核对原回执，不再次派发删除", async () => {
  const h = await createSidebarDeletionHarness();
  const reads = [];
  const record = { id: "original-delete-receipt", threadId: h.target.id, deviceId: "device-a", state: "unknown" };
  h.deletionStateMod.threadDeletions.set(h.deletionStateMod.threadDeletionKey(h.target.id), record);
  h.setApi(async path => {
    reads.push(path);
    return {
      requestId: record.id, state: "completed",
      result: { ok: true, threadId: h.target.id, deleted: true, status: "local_deleted", executionTransport: "app-server-stdio" },
    };
  });
  await h.deletionMod.checkThreadDeletion(record);
  assert.deepEqual(reads, ["/api/receipts/original-delete-receipt"]);
  assert.equal(h.calls.length, 0);
  assert.equal(h.deletionStateMod.threadDeleted(h.target.id), true);
  assert.deepEqual(h.notices, [{ message: "已确认会话永久删除", error: false }]);
  h.assertControlRetained();
});


test("删除在后台读取原回执，pending 不提醒，切换会话后迟到结果不显示", async () => {
  const h = await createSidebarDeletionHarness();
  const key = h.deletionStateMod.threadDeletionKey(h.target.id);
  h.mainState.selectedId = h.target.id;
  h.deletionStateMod.threadDeletions.set(key, { id: "original", threadId: h.target.id, deviceId: "device-a", state: "pending" });
  let response;
  h.setApi((path, _body, _id, _signal, options) => {
    assert.equal(path, "/api/receipts/original");
    assert.equal(options.resourcePriority, "background");
    response = deferred();
    return response.promise;
  });
  for (const changeThread of [false, true, false]) {
    const check = h.deletionMod.checkThreadDeletion(h.deletionStateMod.threadDeletions.get(key), { background: true });
    if (changeThread) {
      h.mainState.selectedId = "other";
      response.reject(new Error("旧页读取失败"));
    } else {
      response.resolve({ requestId: "original", state: "pending", result: {} });
    }
    await check;
    assert.equal(h.deletionStateMod.threadDeletions.get(key).state, "pending");
    assert.deepEqual(h.notices, []);
    h.mainState.selectedId = h.target.id;
  }
  assert.equal(h.calls.length, 0);
});


test("删除核对拒绝串回执和矛盾成功，始终保留原会话、草稿和请求标识", async () => {
  for (const override of [
    { requestId: "different-request" },
    { state: "pending" },
    { state: "unknown" },
    { state: "failed" },
    { result: { ok: true, deleted: true, threadId: "delete-target", outcomeUnknown: true } },
    { result: { ok: true, deleted: true, threadId: "another-thread" } },
  ]) {
    const h = await createSidebarDeletionHarness();
    const record = { id: "original-delete-receipt", threadId: h.target.id, deviceId: "device-a", state: "unknown" };
    const key = h.deletionStateMod.threadDeletionKey(h.target.id);
    h.deletionStateMod.threadDeletions.set(key, record);
    h.setApi(async () => ({
      requestId: record.id,
      state: "completed",
      result: { ok: true, deleted: true, threadId: h.target.id },
      ...override,
    }));
    await h.deletionMod.checkThreadDeletion(record);
    assert.equal(h.deletionStateMod.threadDeleted(h.target.id), false);
    assert.equal(h.deletionStateMod.threadDeletions.get(key).id, record.id);
    assert.equal(h.draftsMod.drafts.get(h.target.id), "删除目标草稿");
    assert.equal(h.calls.length, 0);
    h.assertControlRetained();
  }
});


test("明确删除失败核对解除锁定，部分清理成功仍移除已删除会话", async () => {
  for (const outcome of ["failed", "partial"]) {
    const h = await createSidebarDeletionHarness();
    const record = { id: "original-delete-receipt", threadId: h.target.id, deviceId: "device-a", state: "unknown" };
    const key = h.deletionStateMod.threadDeletionKey(h.target.id);
    h.deletionStateMod.threadDeletions.set(key, record);
    h.setApi(async () => ({
      requestId: record.id,
      state: outcome === "failed" ? "failed" : "completed",
      result: outcome === "failed"
        ? { ok: false, notSent: true, message: "本次未删除" }
        : { ok: true, deleted: true, threadId: h.target.id, status: "partial", message: "已删除，清理待完成" },
    }));
    await h.deletionMod.checkThreadDeletion(record);
    assert.equal(h.deletionStateMod.threadDeleted(h.target.id), outcome === "partial");
    assert.equal(h.draftsMod.drafts.has(h.target.id), outcome === "failed");
    assert.equal(h.calls.length, 0);
    h.assertControlRetained();
  }
});


for (const [label, deletedId, deviceId] of [
  ["其他设备的同ID", "delete-target", "device-b"],
  ["同设备的其他会话", "another-deleted-thread", "device-a"],
])
  test(`${label}已删除不得清除当前删除的未知结果或改写其原回执`, async () => {
    const h = await createSidebarDeletionHarness();
    const deletion = h.deletionMod.deleteSidebarThread(h.target);
    await settle();
    h.deletionMod.applyThreadDeletion(deletedId, deviceId);
    const otherKey = h.deletionStateMod.threadDeletionKey(deletedId, deviceId);
    const confirmedOther = h.deletionStateMod.threadDeletions.get(otherKey);
    h.failReply();
    await deletion;
    const record = h.deletionStateMod.threadDeletions.get(h.deletionStateMod.threadDeletionKey(h.target.id, "device-a"));
    assert.equal(record.id, "original-delete-receipt");
    assert.equal(record.state, "unknown");
    assert.equal(h.deletionStateMod.threadDeletions.get(otherKey), confirmedOther);
    assert.equal(confirmedOther.state, "deleted");
    assert.equal(h.draftsMod.drafts.get(h.target.id), "删除目标草稿");
    assert.deepEqual(h.notices, [{ message: "Failed to fetch", error: true }]);
    assert.equal(h.calls.length, 1);
    h.assertControlRetained();
  });


test("删除超时返回 pending 后自动按退避轮询原回执：非当前会话异步失败解锁提示、超时转 unknown、原生删除取消定时器", async () => {
  // 场景 A：删除非当前选中会话后 40s 返回 pending，随后后台轮询收到明确 failed -> 解锁并弹错，绝不重发删除。
  {
    const timers = new Map(), reads = [];
    let nextTimer = 1;
    const h = await createSidebarDeletionHarness({
      customTimers: {
        setTimeout: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
        clearTimeout: id => { timers.delete(id); },
      },
    });
    let step = 0;
    h.setApi(async (path, _b, _id, _s, options) => {
      reads.push({ path, priority: options?.resourcePriority });
      return ++step === 1
        ? { requestId: "original-delete-receipt", state: "pending", result: {} }
        : { requestId: "original-delete-receipt", state: "failed", result: { ok: false, message: "WSL 删除进程超时前已被占用拒绝" } };
    });
    const deletion = h.deletionMod.deleteSidebarThread(h.target);
    await settle();
    h.reply.reject(Object.assign(new Error("操作仍在处理，请稍后查看会话或回执"), { operationState: "pending", outcomeUnknown: true }));
    await deletion;
    const key = h.deletionStateMod.threadDeletionKey(h.target.id, "device-a");
    assert.equal(h.mainState.selectedId, h.control.id, "目标会话非当前选中会话");
    assert.equal(h.deletionStateMod.threadDeletions.get(key).state, "pending");
    assert.deepEqual(h.notices, [], "刚转入 pending 保持静默");
    assert.equal(timers.size, 1, "必须自动排入退避轮询定时器");
    // 触发第 1 次轮询（仍 pending -> 静默并排入第 2 次退避）
    const [firstId, first] = [...timers.entries()][0];
    timers.delete(firstId);
    assert.equal(first.ms, 2000);
    first.fn();
    await settle();
    await settle();
    assert.equal(h.deletionStateMod.threadDeletions.get(key).state, "pending");
    assert.deepEqual(h.notices, []);
    assert.equal(timers.size, 1);
    // 触发第 2 次轮询（明确 failed -> 解锁并提示原因，定时器清空）
    const [secondId, second] = [...timers.entries()][0];
    timers.delete(secondId);
    assert.equal(second.ms, 3000);
    second.fn();
    await settle();
    await settle();
    assert.equal(h.deletionStateMod.threadDeletions.has(key), false, "明确失败必须解除锁定");
    assert.equal(timers.size, 0);
    assert.deepEqual(h.notices, [{ message: "WSL 删除进程超时前已被占用拒绝", error: true }]);
    assert.equal(h.calls.length, 1, "轮询只查原回执，绝不重发删除");
    assert.deepEqual(reads, [
      { path: "/api/receipts/original-delete-receipt", priority: "background" },
      { path: "/api/receipts/original-delete-receipt", priority: "background" },
    ]);
    h.assertControlRetained();
  }

  // 场景 B：6 次退避轮询均返回 pending -> 收敛为 unknown 并弹超时核对提示，保留原回执 ID。
  {
    const timers = new Map(), delays = [];
    let nextTimer = 1;
    const h = await createSidebarDeletionHarness({
      customTimers: {
        setTimeout: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); delays.push(ms); return id; },
        clearTimeout: id => { timers.delete(id); },
      },
    });
    h.setApi(async () => ({ requestId: "original-delete-receipt", state: "pending", result: {} }));
    const deletion = h.deletionMod.deleteSidebarThread(h.target);
    await settle();
    h.reply.reject(Object.assign(new Error("pending"), { operationState: "pending", outcomeUnknown: true }));
    await deletion;
    while (timers.size > 0) {
      const [id, entry] = [...timers.entries()][0];
      timers.delete(id);
      entry.fn();
      await settle();
      await settle();
    }
    const key = h.deletionStateMod.threadDeletionKey(h.target.id, "device-a");
    assert.deepEqual(delays, [2000, 3000, 4000, 5000, 5000, 5000]);
    assert.equal(h.deletionStateMod.threadDeletions.get(key).state, "unknown");
    assert.equal(h.deletionStateMod.threadDeletions.get(key).id, "original-delete-receipt");
    assert.equal(h.notices.length, 1);
    assert.match(h.notices[0].message, /删除处理超时/);
    assert.equal(h.notices[0].error, true);
    assert.equal(h.calls.length, 1);
  }

  // 场景 C：轮询待触发期间收到原生 thread/deleted（applyThreadDeletion）-> 立即取消定时器，不发多余查询。
  {
    const timers = new Map();
    let nextTimer = 1, apiCalled = 0;
    const h = await createSidebarDeletionHarness({
      customTimers: {
        setTimeout: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
        clearTimeout: id => { timers.delete(id); },
      },
    });
    h.setApi(async () => { apiCalled++; return {}; });
    const deletion = h.deletionMod.deleteSidebarThread(h.target);
    await settle();
    h.reply.reject(Object.assign(new Error("pending"), { operationState: "pending", outcomeUnknown: true }));
    await deletion;
    assert.equal(timers.size, 1);
    h.deletionMod.applyThreadDeletion(h.target.id, "device-a");
    assert.equal(timers.size, 0, "applyThreadDeletion 必须立即清理待触发轮询定时器");
    assert.equal(h.deletionStateMod.threadDeletionPollTimers.size, 0);
    assert.equal(apiCalled, 0);
  }
});


test("删除核对与提交遇到矛盾成功或矛盾失败回执时，禁止透传误导性成功文案", async () => {
  // 1) checkThreadDeletion 遇到矛盾 completed / 矛盾 failed
  for (const response of [
    {
      requestId: "original-delete-receipt", state: "completed",
      result: { ok: true, deleted: true, threadId: "another-thread", message: "会话已永久删除" },
    },
    {
      requestId: "original-delete-receipt", state: "failed",
      result: { ok: true, deleted: true, threadId: "delete-target", message: "会话已永久删除" },
    },
  ]) {
    const h = await createSidebarDeletionHarness();
    const record = { id: "original-delete-receipt", threadId: h.target.id, deviceId: "device-a", state: "unknown" };
    const key = h.deletionStateMod.threadDeletionKey(h.target.id);
    h.deletionStateMod.threadDeletions.set(key, record);
    h.setApi(async () => response);
    await h.deletionMod.checkThreadDeletion(record);
    assert.equal(h.deletionStateMod.threadDeletions.get(key).state, "unknown");
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0].error, true);
    assert.doesNotMatch(h.notices[0].message, /会话已永久删除/);
    assert.match(h.notices[0].message, /删除结果尚未确认/);
  }
  // 2) deleteSidebarThread 收到矛盾成功回执
  {
    const h = await createSidebarDeletionHarness();
    const deletion = h.deletionMod.deleteSidebarThread(h.target);
    await settle();
    h.reply.resolve({ ok: true, deleted: true, threadId: "another-thread", message: "会话已永久删除" });
    await deletion;
    const key = h.deletionStateMod.threadDeletionKey(h.target.id);
    assert.equal(h.deletionStateMod.threadDeletions.get(key).state, "unknown");
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0].error, true);
    assert.doesNotMatch(h.notices[0].message, /会话已永久删除/);
    assert.match(h.notices[0].message, /删除结果尚未确认/);
  }
});


test("删除锁定时可写设备在输入区与侧栏提示核对入口，全局只读设备保持只读提示优先", async () => {
  // 1) 运行时验证真实 session-composer 的 deleting / readOnly 优先级计算
  const comp = await createRealSessionComposerFixture({
    sessionReadOnly: false,
    locked: true,
    thread: { id: "t-1", backend: "antigravity" },
    selectedId: "t-1",
  });
  comp.refs.prompt.value = "hi";
  comp.composer.updateComposer();
  assert.equal(comp.refs.sendBtn.disabled, true);
  assert.match(comp.refs.sendBtn.title, /侧栏菜单核对/);
  assert.match(comp.refs.prompt.placeholder, /侧栏菜单核对/);

  comp.setState({ sessionReadOnly: true, locked: true });
  comp.composer.updateComposer();
  assert.equal(comp.refs.sendBtn.disabled, true);
  assert.equal(comp.refs.prompt.placeholder, "当前设备为只读模式");
  assert.doesNotMatch(comp.refs.sendBtn.title, /侧栏菜单核对/);

  // 2) 运行时验证真实 session-menu-controller 的 + 添加菜单在删除锁定与全局只读下均禁用且遵循只读口径
  const addBtn = makeEl("button");
  await withHarnessMocks({
    "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
    "ui/icons.js": { icon: name => makeEl("span", `ui-icon-${name}`) },
    "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
    "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, renderPopup: noop, togglePopup: noop },
    "core/pane-registry.js": {
      readMainSessionState: () => ({ selectedId: "t-1", creating: false, thread: { id: "t-1", backend: "antigravity" } }),
      getMainConversationPane: () => null,
      getMainPaneRef: () => null,
    },
    "features/sidebar/deletion-state.js": {
      threadDeletionLocked: () => true,
      threadDeleted: () => false,
    },
    "features/session/instances.js": { sessionInstanceEnabled: () => true, conversationInstanceId: () => "antigravity:local" },
    "features/conversation/compaction.js": { compactionLocked: () => false },
    "features/conversation/receipt-context.js": { receiptActivityForThread: () => null },
    "features/messages/message-edit.js": { editingMessage: null },
    "features/queue/state.js": { editingQueuedMessage: null, getPaneEditingQueuedMessage: () => null },
    "features/composer/composer-menus.js": { compactUsageDescription: () => "" },
    "features/composer/metrics.js": { contextUsage: () => null },
    "features/composer/prompt-editor.js": {
      focusPromptEditor: noop, promptPlainText: () => "", promptSelection: () => ({ start: 0, end: 0 }),
      writePromptContent: noop,
    },
    "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "" },
  }, async loader => {
    const [stateMod, menuCtrlMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/composer/session-menu-controller.js"),
    ]);
    let ro = false;
    stateMod.setSession({ readOnly: false, device: { id: "dev-1" }, capabilities: { scheduledMessages: true, localFileInput: true } });
    stateMod.setConnected(true);
    const menuCtrl = menuCtrlMod.createSessionMenuController({
      pane: { primaryMain: true, isActiveThread: () => false },
      capabilities: { allowCreating: true, allowEdit: true, queuedEdit: true },
      getThreadId: () => "t-1",
      isCreating: () => false,
      isReadOnly: () => ro,
      activeThread: () => ({ id: "t-1", backend: "antigravity" }),
      activePaneBackend: () => "antigravity",
      activePaneInstanceId: () => "antigravity:local",
      dom: {
        prompt: makeEl("textarea"),
        form: makeEl("form"),
        composerAnchor: makeEl("div"),
        addBtn,
        modelBtn: makeEl("button"),
        modelMenu: makeEl("div"),
        permissionsBtn: null,
        projectSelect: null,
        skillMenu: makeEl("div"),
        fileMentionMenu: makeEl("div"),
        optimizeBtn: makeEl("button"),
        sendBtn: makeEl("button"),
      },
      lifecycleAbort: new AbortController(),
      isDisposed: () => false,
      state: { selectedGoal: null, selectedScheduledAt: null, selectedSkills: [], selectedFileMentions: [], selectedInlineQuotes: [], sending: false, stopping: false },
      attachments: { isLoading: () => false, canAddLocalInputs: () => true, canAddImages: () => true, chooseLocalInputs: asyncNoop, chooseImages: noop },
      sendController: { hasPendingReceipt: () => false, goalComposerReason: () => "" },
      updateComposer: noop,
      rememberDraft: noop,
      canTakeFocus: () => false,
      openSchedulePicker: noop,
      triggerCompaction: asyncNoop,
      compactEntryVisible: () => false,
      compactEntryAvailable: () => false,
      goalEntryVisible: () => false,
      goalComposerReason: () => "",
      goalComposerIcon: () => makeEl("span"),
      composerLocalInputsSupported: () => true,
      hasPendingReceipt: () => false,
    });
    menuCtrl.syncAddMenuOptions();
    assert.equal(addBtn.disabled, true, "删除锁定时 + 添加菜单应全部禁用");
    ro = true;
    stateMod.setSession({ readOnly: true, device: { id: "dev-1" }, capabilities: { scheduledMessages: true, localFileInput: true } });
    menuCtrl.syncAddMenuOptions();
    assert.equal(addBtn.disabled, true, "全局只读设备 + 添加菜单保持只读禁用");
    menuCtrl.dispose?.();
  }, { globals: createBaseBrowserGlobals() });

  // 3) 运行时验证真实 sidebar/list.js 在 submitting 与 unknown 状态下的行标题 tooltip
  const sidebarContent = makeEl("div");
  sidebarContent.id = "sidebar-content";
  const viewToggle = makeEl("button");
  viewToggle.id = "sidebar-view-toggle";
  const typeFilter = makeEl("button");
  typeFilter.id = "sidebar-type-filter";
  await withHarnessMocks({
    "ui/dom.js": {
      $: sel => (sel === "#sidebar-content" ? sidebarContent : sel === "#sidebar-view-toggle" ? viewToggle : sel === "#sidebar-type-filter" ? typeFilter : null),
      element: makeEl,
      button: makeBtn,
    },
    "ui/icons.js": { icon: name => makeEl("span", `ui-icon-${name}`) },
    "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
    "ui/clipboard.js": { copyText: async () => true },
    "ui/popup.js": { activePopup: null, closePopup: noop, fitPopup: noop, openPopup: noop, renderPopup: noop, togglePopup: noop },
    "ui/select.js": { setSelectOptions: noop },
    "core/pane-registry.js": {
      readMainSessionState: () => ({ selectedId: null, creating: false, thread: null }),
      getMainConversationPane: () => null,
      getMainPaneRef: () => null,
    },
    "features/api.js": { api: async () => ({}), promoteReadPriority: noop },
    "features/appearance/theme.js": { appearance: { sidebarView: "recent", sidebarGroup: "flat" } },
    "features/composer/creation-state.js": { newChatProjectOptions: () => [] },
    "features/composer/drafts.js": { threadHasUnsentDraft: () => false },
    "features/composer/new-chat.js": { changeCreationProject: noop },
    "features/conversation/selection-state.js": { selectionController: null },
    "features/conversation/selection.js": { startNewChat: noop },
    "features/messages/user-content.js": { markVisibleThreadRead: asyncNoop },
    "features/session/instances.js": {
      enabledInstanceIds: () => null,
      availableSessionInstances: () => [],
      installedSessionInstances: () => [],
      sessionInstanceEnabled: () => true,
      conversationInstanceId: () => "antigravity:local",
    },
    "features/session/open-in.js": { applicationIcon: () => makeEl("span"), projectOpenInExplorer: () => null, threadOpenInMenu: () => null },
    "features/session/related-state.js": { relatedSessionView: null, syncSideThreadUnread: noop, relatedThreadViews: new Map() },
    "features/session/thread-cache.js": { cacheDisplayData: noop, sidebarSnapshot: v => v },
    "features/settings/shared-state.js": { sharedSettingsState: { settings: { sidebarView: "recent", sidebarRecentPrioritySort: "status" } } },
    "features/sidebar/actions.js": {
      bindSidebarRowMenu: noop, changeSidebar: noop, filterSideThreadSidebar: v => v,
      hasPendingRecentPrioritySort: () => false, independentThreadWindowAvailable: () => false,
      openIndependentThreadWindow: noop, renameSidebarThread: noop, restoreSidebarPreferences: noop,
      rowMenu: () => makeBtn("…", "", noop, "row-menu-button"), setLazyRowMenuOptions: noop, setRecentPrioritySort: noop,
      sidebarBusy: false, sidebarFilters: { instance: "all", status: "all" }, toggleRecentPinnedVisible: noop,
    },
  }, async loader => {
    const [stateMod, deletionStateMod, listMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/sidebar/deletion-state.js"),
      loader.importModule("features/sidebar/list.js"),
    ]);
    const item = { id: "t-1", title: "测试会话", backend: "antigravity", updatedAt: 1000 };
    stateMod.setSession({ readOnly: false, device: { id: "dev-1" }, capabilities: {} });
    stateMod.setConnected(true);
    stateMod.setTransportConnected(true);
    stateMod.setSidebar({
      recent: [item],
      pinnedThreads: [],
      projects: [],
      preferences: { mode: "chronological", chats: "all", projects: "all", pinned: "all" },
    });

    const key = deletionStateMod.threadDeletionKey(item.id, "dev-1");
    deletionStateMod.threadDeletions.set(key, { id: "del-1", deviceId: "dev-1", threadId: item.id, state: "submitting" });
    listMod.renderSidebar();
    const titleSubmitting = sidebarContent.querySelector(".thread-link");
    assert.equal(titleSubmitting.title, "测试会话 · 正在删除会话…");

    deletionStateMod.threadDeletions.set(key, { id: "del-1", deviceId: "dev-1", threadId: item.id, state: "unknown" });
    listMod.renderSidebar();
    const titleUnknown = sidebarContent.querySelector(".thread-link");
    assert.equal(titleUnknown.title, "测试会话 · 待核对删除结果");

    stateMod.setSession({ readOnly: true, serviceConnected: true, device: { id: "dev-1" }, capabilities: {} });
    listMod.renderSidebar();
    const titleReadOnly = sidebarContent.querySelector(".thread-link");
    assert.equal(titleReadOnly.title, "测试会话");
  }, { globals: createBaseBrowserGlobals() });
});


test("Codex 新建发送等待模型目录，默认设置先返回时仍保留记住的模型和深度", async () => {
  const h = await createSendRecoveryHarness();
  const defaults = deferred(), catalog = deferred();
  let catalogReady = false;
  h.mainState.creating = true;
  h.mainState.selectedId = null;
  h.stateMod.setSession({
    ...h.stateMod.session,
    capabilities: { codexSessionDefaults: true, sessionPermissions: true },
  });
  h.setBackend(() => "codex");
  h.setInstanceId(() => "codex:local");
  h.setCodexDefaultsKey(() => "same-project-and-authorization");
  h.setLoadCodexDefaults(() => defaults.promise);
  h.setLoadModels(async () => { await catalog.promise; catalogReady = true; return []; });
  h.setRememberedNewChatModel(() => (catalogReady ? { model: "remembered-model" } : null));
  h.setCurrentModelId(() => (catalogReady ? "remembered-model" : "native-model"));
  h.setCurrentEffort(() => (catalogReady ? "high" : "xhigh"));
  h.setNewCodexPermissionMode(() => "full-access");
  h.projectSelect.value = "project";
  h.permissionsBtn.value = "full-access";

  const sending = h.sendMessage();
  defaults.resolve({ model: "native-model", reasoningEffort: "xhigh" });
  await settle();
  assert.equal(h.actions.length, 0, "目录尚未返回时不能发送原生默认模型");
  catalog.resolve();
  await settle();
  assert.equal(h.actions.length, 1);
  assert.equal(h.actions[0].payload.model, "remembered-model");
  assert.equal(h.actions[0].payload.reasoningEffort, "high");
  assert.equal(h.actions[0].payload.permissionMode, "full-access");
  h.complete(0);
  await sending;
});


test("新建发送保留显式和旧草稿权限，Claude 展示实例默认时仍传配置继承", async () => {
  for (const [backend, draftMode, displayMode, expected] of [
    ["claude", null, "plan", "configured"],
    ["claude", null, "bypassPermissions", "configured"],
    ["claude", "bypassPermissions", "bypassPermissions", "bypassPermissions"],
    ["claude", "dontAsk", "", "dontAsk"],
    ["claude", "configured", "", "configured"],
    ["codex", "read-only", "auto", "read-only"],
  ]) {
    const h = await createSendRecoveryHarness();
    h.mainState.selectedId = null;
    h.mainState.creating = true;
    h.stateMod.setSession({ ...h.stateMod.session, capabilities: { sessionPermissions: true } });
    h.setBackend(() => backend);
    h.setInstanceId(() => (backend === "claude" ? "claude:wsl:fixture" : "codex:local"));
    h.setCustomSnapshotDraft(() => ({
      text: h.prompt.value,
      skills: [],
      attachments: [],
      goalMode: null,
      ...(draftMode ? { permissionMode: draftMode } : {}),
    }));
    h.projectSelect.value = "project";
    h.permissionsBtn.value = displayMode;
    const sending = h.sendMessage();
    await settle();
    assert.equal(h.actions.length, 1);
    assert.equal(h.actions[0].path, "/api/action/create");
    assert.equal(h.actions[0].payload.permissionMode, expected);
    h.complete(0);
    await sending;
    assert.equal(h.actions.length, 1, "发送不得额外改写实例全局权限");
  }
});


test("Claude 新建发送等待完整目录与同一权限读取，恢复 Max 和权限且不误用展示默认值", async () => {
  for (const scenario of ["remembered", "unsupported-permission", "explicit-draft", "changed-project", "catalog-failure"]) {
    const h = await createSendRecoveryHarness({ withRealModelSettings: true });
    const catalog = deferred(), permissionRead = deferred();
    const instanceId = "claude:wsl:wsl-elves-us";
    const permissionRequests = [];

    h.mainState.creating = true;
    h.mainState.selectedId = null;
    h.mainState.thread = null;
    h.creationStateMod.assignCreationBackend("claude");
    h.creationStateMod.setCreationInstanceId(instanceId);
    h.creationStateMod.setCreationProject("project");
    h.setBackend(() => "claude");
    h.setInstanceId(() => instanceId);
    h.stateMod.setSession({
      ...h.stateMod.session,
      capabilities: { sessionPermissions: true },
    });

    h.setLoadModels(async (_force, options) => {
      assert.equal(options.includeAvailable, true);
      await catalog.promise;
      h.optionsStateMod.setModels([{
        model: "gpt-6.1-sol",
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "max" }],
      }]);
      h.optionsStateMod.setModelDefaults({ model: "gpt-6.1-sol", reasoningEffort: "high" });
      h.optionsStateMod.setModelsLoadedAt(Date.now());
      return h.optionsStateMod.models;
    });
    h.setCustomApi((path, payload) => {
      if (path !== "/api/settings/permissions") return undefined;
      permissionRequests.push({ path, payload });
      return permissionRead.promise;
    });

    h.newChatSettingsMod.rememberNewChatSettings({
      model: "gpt-6.1-sol",
      reasoningEffort: "max",
      permissionMode: scenario === "unsupported-permission" ? "bypassPermissions" : "plan",
    });
    await settle();

    if (scenario === "explicit-draft") {
      h.setCustomSnapshotDraft(() => ({
        text: h.originalText,
        skills: [],
        attachments: [],
        goalMode: null,
        permissionMode: "acceptEdits",
      }));
    }
    h.projectSelect.value = "project";
    h.permissionsBtn.value = "acceptEdits";

    const readingPermissions = h.permissionsMod.loadInstancePermissionCatalog(instanceId);
    const sending = h.sendMessage();
    assert.equal(permissionRequests.length, 1, "发送复用已经开始的权限读取");
    if (scenario === "changed-project") {
      h.creationStateMod.setCreationProject("other-project");
      ++h.mainState.selectionVersion;
    }
    if (scenario !== "catalog-failure") catalog.resolve();
    await settle();
    assert.equal(h.actions.length, 0, "权限目录未返回时不能提前发送");
    permissionRead.resolve({
      backend: "claude",
      instanceId,
      settings: { permissionMode: "acceptEdits" },
      supportedModes: ["default", "acceptEdits", "plan"],
    });
    await readingPermissions;
    if (scenario === "catalog-failure") catalog.reject(new Error("隔离模型目录读取失败"));
    await settle();

    if (scenario === "changed-project" || scenario === "catalog-failure") {
      await sending;
      assert.equal(h.actions.length, 0);
      assert.equal(h.prompt.value, h.originalText);
      if (scenario === "catalog-failure") assert.match(h.notices.at(-1), /模型目录读取失败/);
      continue;
    }
    assert.equal(h.actions.length, 1);
    assert.equal(h.actions[0].payload.instanceId, instanceId);
    assert.equal(h.actions[0].payload.model, "gpt-6.1-sol");
    assert.equal(h.actions[0].payload.reasoningEffort, "max");
    assert.equal(
      h.actions[0].payload.permissionMode,
      scenario === "explicit-draft" ? "acceptEdits" : (scenario === "unsupported-permission" ? "configured" : "plan")
    );
    assert.deepEqual({ ...permissionRequests[0].payload }, { instanceId });
    h.complete(0);
    await sending;
    assert.equal(h.prompt.value, "", "恢复的权限属于发送参数，不能阻止成功后的输入框清空");
  }
});


test("继承权限的回执匹配原始草稿，不清除后来显式修改的权限或文字", async () => {
  for (const backend of ["codex", "claude"]) {
    const h = await createSendRecoveryHarness();
    const draft = h.draftSnapshot();
    const payload = { backend, projectId: "project", prompt: draft.text, permissionMode: "plan" };
    h.draftsMod.submittedDrafts.set(payload, draft);
    assert.equal(h.draftsMod.matchingDraft(draft, payload), true);
    assert.equal(h.draftsMod.matchingDraft({ ...draft, permissionMode: "plan" }, payload), false,
      "后来显式选择即使与发送时的默认权限相同，也属于新草稿");
    assert.equal(h.draftsMod.matchingDraft({ ...draft, text: "后来编辑的文字" }, payload), false);
    h.draftsMod.submittedDrafts.delete(payload);
    assert.equal(h.draftsMod.matchingDraft(draft, payload), false, "没有原始提交快照时保留原权限匹配约束");
  }
});


test("远程新建首条携带草稿 Fast 布尔值，开启时明确默认模型，发送不再额外查询能力", async () => {
  for (const enabled of [false, true]) {
    const h = await createSendRecoveryHarness();
    h.mainState.selectedId = null;
    h.mainState.creating = true;
    h.stateMod.setSession({
      ...h.stateMod.session,
      capabilities: { fastMode: true, serviceFastMode: true },
    });
    h.setBackend(() => "codex");
    h.setInstanceId(() => "codex:local");
    h.setCurrentModelId(() => "gpt-default");
    const scope = JSON.stringify([h.stateMod.session.device.id, h.stateMod.session.device.createdAtMs]);
    const fastOwner = JSON.stringify([scope, "codex:local", h.stateMod.getNativeConnectionVersion()]);
    h.optionsStateMod.setModelsScope(h.modelCatalogMod.modelContextKey("codex:local"));
    h.optionsStateMod.setModels([{ model: "gpt-default" }]);
    h.optionsStateMod.setModelDefaults({
      fastModeOwner: fastOwner,
      fastModeAvailability: { available: true },
      fastModelAliases: { "gpt-default": "gpt-5.4" },
    });
    h.optionsStateMod.setModelsLoadedAt(Date.now());
    h.optionsStateMod.setSelectedDraftFast(enabled);
    h.projectSelect.value = "project";

    const sending = h.sendMessage();
    await settle();
    assert.equal(h.actions.length, 1);
    assert.equal(h.actions[0].path, "/api/action/create");
    assert.equal(h.actions[0].payload.fastMode, enabled);
    if (enabled) assert.equal(h.actions[0].payload.model, "gpt-default");
    h.complete(0);
    await sending;
    assert.equal(h.actions.length, 1, "Fast 能力展示不成为每次发送的串行前置请求");
  }
});


test("Codex 新建将已解析的模型、思考深度和权限一并送达，读取期间换项目则取消发送", async () => {
  for (const changeProject of [false, true]) {
    const h = await createSendRecoveryHarness();
    const defaults = deferred();
    h.mainState.creating = true;
    h.mainState.selectedId = null;
    h.mainState.selectionVersion = 1;
    h.setBackend(() => "codex");
    h.setCurrentModelId(() => "gpt-default");
    h.setCurrentEffort(() => "medium");
    h.setNewCodexPermissionMode(() => "full-access");
    h.setCodexDefaultsKey(() => `project-${h.mainState.selectionVersion}`);
    h.setLoadCodexDefaults(() => defaults.promise);
    h.setLoadModels(async () => []);
    h.stateMod.setSession({
      ...h.stateMod.session,
      capabilities: { codexSessionDefaults: true, sessionPermissions: true },
    });
    h.projectSelect.value = "project";
    h.permissionsBtn.value = "full-access";

    const sending = h.sendMessage();
    assert.equal(h.actions.length, 0);
    if (changeProject) ++h.mainState.selectionVersion;
    defaults.resolve({ model: "gpt-default", reasoningEffort: "medium", permissionMode: "full-access" });
    await settle();
    if (changeProject) {
      await sending;
      assert.equal(h.actions.length, 0);
      assert.equal(h.prompt.value, h.originalText);
    } else {
      assert.equal(h.actions.length, 1);
      assert.equal(h.actions[0].payload.model, "gpt-default");
      assert.equal(h.actions[0].payload.reasoningEffort, "medium");
      assert.equal(h.actions[0].payload.permissionMode, "full-access");
      h.complete(0);
      await sending;
    }
  }
});


test("仅当前会话保存 Fast 期间阻止抢先发送，其他会话的保存不阻塞输入", async () => {
  const h = await createSendRecoveryHarness();
  h.stateMod.setSession({
    ...h.stateMod.session,
    capabilities: { fastMode: true, serviceFastMode: true },
  });
  h.setBackend(() => "codex");
  h.setInstanceId(() => "codex:local");
  h.setCurrentModelId(() => "gpt-5.4");
  const scope = JSON.stringify([h.stateMod.session.device.id, h.stateMod.session.device.createdAtMs]);
  const fastOwner = JSON.stringify([scope, "codex:local", h.stateMod.getNativeConnectionVersion()]);
  h.optionsStateMod.setModelsScope(h.modelCatalogMod.modelContextKey("codex:local"));
  h.optionsStateMod.setModels([{ model: "gpt-5.4" }]);
  h.optionsStateMod.setModelDefaults({
    fastModeOwner: fastOwner,
    fastModeAvailability: { available: true },
    fastModelAliases: { "gpt-5.4": "gpt-5.4" },
  });
  h.optionsStateMod.setModelsLoadedAt(Date.now());
  const currentPrefKey = JSON.stringify([fastOwner, "main"]);
  const otherPrefKey = JSON.stringify([fastOwner, "other"]);
  h.optionsStateMod.remoteFastWrites.set(currentPrefKey, { key: currentPrefKey });

  await h.sendMessage();
  assert.equal(h.actions.length, 0);
  assert.match(h.notices.at(-1), /正在保存 Fast/);
  assert.equal(h.prompt.value, h.originalText);

  h.optionsStateMod.remoteFastWrites.delete(currentPrefKey);
  h.optionsStateMod.remoteFastWrites.set(otherPrefKey, { key: otherPrefKey });
  const sending = h.sendMessage();
  await settle();
  assert.equal(h.actions.length, 1);
  assert.equal(Object.hasOwn(h.actions[0].payload, "fastMode"), false, "旧会话直接复用原生偏好");
  h.complete(0);
  await sending;
});


test("Claude 目录信任检查只在明确确认后附加精确目录，取消和已信任均不写确认参数", async () => {
  for (const state of ["trusted", "confirm", "cancel"]) {
    const calls = [];
    await withHarnessMocks({
      "features/api.js": {
        api: async (path, payload) => {
          calls.push({ path, payload });
          return {
            ok: true, instanceId: "claude:fixture", instanceLabel: "Claude · 测试",
            trusted: state === "trusted", trustPath: "/project",
          };
        },
      },
      "ui/dialog.js": {
        confirmAction: async (title, message, action) => {
          calls.push({ title, message, action });
          return state === "confirm";
        },
      },
    }, async loader => {
      const { prepareClaudeProjectCreation } = await loader.importModule("features/composer/send-state.js");
      const payload = { backend: "claude", instanceId: "claude:fixture", projectId: "project", prompt: "原消息" };
      assert.equal(await prepareClaudeProjectCreation(payload, () => true), state !== "cancel");
      assert.equal(calls[0].path, "/api/read/projectTrust");
      assert.equal(payload.trustProject, state === "confirm" ? true : undefined);
      assert.equal(payload.expectedProjectPath, state === "confirm" ? "/project" : undefined);
      assert.equal(payload.prompt, "原消息");
      if (state === "trusted") assert.equal(calls.length, 1);
      else {
        assert.match(calls[1].message, /Claude · 测试/);
        assert.match(calls[1].message, /\/project/);
        assert.equal(calls[1].action, "信任并继续");
      }
    });
  }
});


test("Claude 信任结果实例不匹配或确认期间切换选择时不能继续发送", async () => {
  let selected = true;
  await withHarnessMocks({
    "features/api.js": {
      api: async () => ({ ok: true, trusted: false, instanceId: "claude:fixture", trustPath: "/project" }),
    },
    "ui/dialog.js": {
      confirmAction: async () => { selected = false; return true; },
    },
  }, async loader => {
    const { prepareClaudeProjectCreation } = await loader.importModule("features/composer/send-state.js");
    const payload = { backend: "claude", instanceId: "claude:fixture", projectId: "project" };
    assert.equal(await prepareClaudeProjectCreation(payload, () => selected), false);
    assert.equal(payload.trustProject, undefined);
    await assert.rejects(
      prepareClaudeProjectCreation({ instanceId: "claude:other" }, () => true),
      /检查结果不匹配/
    );
  });
});


test("Claude 新建入口先等待目录信任，确认才提交一次创建，取消保留输入且不创建空会话", async () => {
  for (const accepted of [false, true]) {
    const h = await createSendRecoveryHarness();
    const approval = deferred();
    h.mainState.creating = true;
    h.mainState.selectedId = null;
    h.setBackend(() => "claude");
    h.setInstanceId(() => "claude:wsl:test");
    h.stateMod.setSession({
      ...h.stateMod.session,
      capabilities: { claudeProjectTrust: true },
    });
    h.setConfirmAction(() => approval.promise);
    h.projectSelect.value = "project";

    const sending = h.sendMessage();
    const submittedPayload = h.sendState.sendingPayload;
    assert.equal(h.actions.length, 1);
    assert.equal(h.actions[0].path, "/api/read/projectTrust");
    h.actions[0].resolve({ ok: true, instanceId: "claude:wsl:test", trusted: false, trustPath: "/project" });
    await settle();
    assert.equal(h.actions.length, 1, "确认前不得派发 create 或首条消息");
    approval.resolve(accepted);
    await settle();
    if (accepted) {
      assert.equal(h.actions.length, 2);
      const create = h.actions[1];
      assert.equal(create.path, "/api/action/create");
      assert.equal(create.payload.trustProject, true);
      assert.equal(create.payload.expectedProjectPath, "/project");
      create.resolve({ requestId: create.requestId, state: "completed", result: { ok: true, threadId: "created" } });
    }
    await sending;
    if (!accepted) {
      assert.equal(h.actions.length, 1);
      assert.equal(h.prompt.value, h.originalText);
      assert.equal(h.draftsMod.submittedDrafts.has(submittedPayload), false);
      assert.equal(h.stateMod.getBusy(), false);
    }
  }
});


test("纯文件和文件夹输入经过原可靠发送，成功前不显示正文且旧服务保留附件", async () => {
  const h = await createSendRecoveryHarness({ withQueue: true });
  const files = localInputFixtures();
  h.prompt.value = "";
  h.stateMod.setSession({
    ...h.stateMod.session,
    capabilities: { ...h.stateMod.session.capabilities, localFileInput: true },
  });
  h.setLocalInputsPayload(() => files);
  h.setCustomSnapshotDraft(() => ({ text: "", skills: [], attachments: structuredClone(files), goalMode: null }));
  const sending = h.sendMessage();
  await settle();
  assert.equal(h.actions.length, 1);
  assert.equal(h.actions[0].payload.prompt, "");
  assert.deepEqual(h.actions[0].payload.files, files);
  assert.equal(displayedUserMessages(h.sentDisplayMod).length, 0);
  const action = h.actions[0];
  action.resolve({
    requestId: action.requestId, state: "completed",
    result: { ok: true, threadId: "main", clientUserMessageId: action.payload.clientUserMessageId, deliveryState: "accepted" },
  });
  await sending;
  const confirmed = displayedUserMessages(h.sentDisplayMod);
  assert.equal(confirmed.length, 1);
  assert.deepEqual(Array.from(confirmed[0].content, part => part.type), ["mention", "mention", "mention"]);
  assert.deepEqual(Array.from(confirmed[0].content, part => part.name), ["需求说明.txt", "素材", "空文件夹"]);
  assert.equal(confirmed[0].content.some(part => part.type === "text"), false);
  assert.equal(h.notices.length, 0);

  const old = await createSendRecoveryHarness();
  old.prompt.value = "";
  old.setLocalInputsPayload(() => files);
  old.setCustomSnapshotDraft(() => ({ text: "", skills: [], attachments: structuredClone(files), goalMode: null }));
  await old.sendMessage();
  assert.equal(old.actions.length, 0);
  assert.match(old.notices[0], /附件已保留/);
});


test("仅确认入队的消息留在队列，运行状态变化不能提前展示正文", async () => {
  for (const mode of ["native", "service"]) {
    const h = await createSendRecoveryHarness({ withQueue: true, queueMode: mode });
    h.mainState.turns.set("previous", { id: "previous", status: "completed", items: [] });
    h.mainState.thread.status = { type: "active" };
    const send = h.sendMessage();
    await settle();
    const action = h.actions[0], queued = h.queued(action);
    h.queueMod.applyQueueSnapshot("main", [queued], [], h.snapshot([queued], 1));
    h.completeQueued(action, [queued], 1);
    await send;
    assert.equal(h.queue.hidden, false);
    assert.equal(displayedUserMessages(h.sentDisplayMod).length, 0);
    h.mainState.thread.status = { type: "idle" };
    h.mainPane.renderMessages();
    assert.equal(displayedUserMessages(h.sentDisplayMod).length, 0, "空闲本身不证明队列消息已发送");
    const accepted = { ...queued, remoteDeliveryState: "accepted" };
    h.queueMod.applyQueueSnapshot("main", [accepted], [], h.snapshot([accepted], 2));
    assert.equal(displayedUserMessages(h.sentDisplayMod).length, 1, "原生接受证据可确认后续自动发送");
    h.queueMod.applyQueueSnapshot("main", [], [], h.snapshot([], 3));
    assert.equal(displayedUserMessages(h.sentDisplayMod).length, 1);
    assert.equal(h.actions.length, 1);
  }
});


test("发送成功完整保留图片和技能，原生身份先到正文后到时不闪空", async () => {
  const h = await createSendRecoveryHarness({ withQueue: true, queueMode: "service" });
  h.mainState.turns.set("previous", { id: "previous", status: "completed", items: [] });
  const image = { id: "image-1", name: "附件.png", dataUrl: "data:image/png;base64,AA==" };
  h.setImagesPayload(() => [image]);
  h.stateMod.setSession({
    ...h.stateMod.session,
    capabilities: { ...h.stateMod.session.capabilities, imageInput: true },
  });
  h.setCustomSnapshotDraft(() => ({
    text: h.originalText,
    skills: [{ name: "示例", path: "/skills/example" }],
    attachments: [image],
  }));
  const send = h.sendMessage();
  await settle();
  const action = h.actions[0];
  assert.equal(displayedUserMessages(h.sentDisplayMod).length, 0);
  action.resolve({
    requestId: action.requestId, state: "completed",
    result: { ok: true, threadId: "main", deliveryState: "accepted", result: { status: "sent", turnId: "native-turn" } },
  });
  await send;
  const confirmed = displayedUserMessages(h.sentDisplayMod)[0];
  assert.equal(confirmed.content.find(part => part.type === "image").url, image.dataUrl);
  assert.equal(confirmed.content.find(part => part.type === "skill").name, "示例");
  h.mainState.turns.set("native-turn", {
    id: "native-turn",
    items: [{ id: "native-input", type: "userMessage", clientId: action.payload.clientUserMessageId, content: [] }],
  });
  const adopted = displayedUserMessages(h.sentDisplayMod);
  assert.equal(adopted.length, 1);
  assert.equal(adopted[0].id, "native-input");
  assert.equal(adopted[0].content.find(part => part.type === "image").url, image.dataUrl);
  assert.equal(h.actions.length, 1);
});


test("重进成功消息缓存后原生跨轮接替，正文和附件保留且只显示一次", async () => {
  for (const remoteHistoryContext of [false, true]) {
    const h = await createSentDisplayWindowHarness();
    const cached = {
      id: "cached-input", type: "userMessage", clientId: "cache-client",
      remotePendingInput: true, remoteConfirmedInput: true, remoteDirectSend: true,
      content: [{ type: "text", text: "已成功消息" }, { type: "image", url: "data:image/png;base64,AA==" }],
    };
    h.mainState.turns.set("cached-turn", { id: "cached-turn", status: "completed", items: [cached] });
    h.mainState.turns.set("native-turn", {
      id: "native-turn", status: "completed",
      items: [{ id: "native-input", type: "userMessage", clientId: "cache-client", remoteHistoryContext, content: [] }],
    });
    const messages = displayedUserMessages(h.sentDisplayMod);
    assert.equal(messages.length, 1, "分页补回的原生输入也应接替缓存中的成功副本");
    assert.equal(messages[0].id, "native-input");
    assert.equal(messages[0].content.length, 2);
    h.mainState.turns.clear();
    assert.equal(displayedUserMessages(h.sentDisplayMod).length, 1, "原生接替后短暂空历史也不能删除已显示消息");
  }
});


test("Claude 和 AGY 的文件展示原文随原生接替及历史重读保留，普通路径引用不被隐藏", async () => {
  await withHarnessMocks({
    "core/pane-registry.js": {
      readMainSessionState: () => ({ selectedId: "main" }),
      getMainConversationPane: () => null,
    },
    "features/shell-state.js": { sessionMenu: null },
  }, async userContentLoader => {
    const display = await userContentLoader.importModule("features/messages/user-content.js");
    for (const backend of ["claude", "antigravity"]) {
      for (const prompt of ["查看第一行", ""]) {
        const h = await createSentDisplayWindowHarness();
        const files = [
          { kind: "file", name: "SKILL (1).md", path: "/fixture/SKILL (1).md" },
          { kind: "folder", name: "中文目录", path: "/fixture/中文目录" },
        ];
        const transport = `${prompt}\n\n附加的本地文件和文件夹：\n"/fixture/SKILL (1).md"\n"/fixture/中文目录"`;
        const payload = { threadId: "main", clientUserMessageId: `${backend}-files`, prompt, files };
        h.sentDisplayMod.confirmSendDisplay(payload, { ok: true, threadId: "main", turnId: "native-turn", deliveryState: "accepted" });
        assert.equal(displayedUserMessages(h.sentDisplayMod)[0].content.filter(part => part.type === "mention").length, 2);
        const native = {
          id: "native-user", type: "userMessage", clientId: payload.clientUserMessageId,
          content: [{ type: "text", text: transport }], displayText: prompt, fileAttachments: files,
        };
        h.mainState.turns.set("native-turn", { id: "native-turn", items: [native] });
        const adopted = displayedUserMessages(h.sentDisplayMod);
        assert.equal(adopted.length, 1);
        assert.equal(adopted[0].fileAttachments.length, 2);
        assert.equal(display.userDisplayContent(adopted[0]).text, prompt);
        assert.equal(display.messageCopyText(adopted[0]), prompt);
        assert.equal(adopted[0].content[0].text, transport, "展示不能改写原生输入");
        h.sentDisplayMod.clearSentMessageDisplays("main");
        h.mainState.turns.clear();
        h.mainState.turns.set("native-turn", { id: "native-turn", items: [JSON.parse(JSON.stringify(native))] });
        assert.equal(displayedUserMessages(h.sentDisplayMod)[0].fileAttachments.length, 2, "重开不能依赖发送窗口缓存");
        assert.equal(display.userDisplayContent(displayedUserMessages(h.sentDisplayMod)[0]).text, prompt);
        const quote = { type: "userMessage", content: [{ type: "text", text: transport }] };
        assert.equal(display.userDisplayContent(quote).text, transport, "没有后端核对信息时保留原文");
      }
    }
  }, { globals: createBaseBrowserGlobals() });
});


test("附件展示元数据仅随相同正文合并，编辑后的新正文不能沿用旧文件或旧文字", async () => {
  await withHarnessMocks({
    "features/messages/media-state.js": { messageImageMediaReads: new WeakMap() },
    "core/pane-registry.js": { readMainSessionState: () => ({ selectedId: "main", transcriptEvents: new Map(), itemVersions: new Map() }) },
  }, async loader => {
    const { mergeItemProjection } = await loader.importModule("features/conversation/transcript-events.js");
    const previous = {
      id: "user", type: "userMessage", content: [{ type: "text", text: "原生路径块" }],
      displayText: "原问题", fileAttachments: [{ kind: "folder", name: "目录", path: "/fixture/目录" }],
    };
    const unchanged = mergeItemProjection(previous, {
      id: "user", type: "userMessage", content: structuredClone(previous.content),
    });
    assert.equal(unchanged.displayText, "原问题");
    assert.equal(unchanged.fileAttachments.length, 1);
    const changed = mergeItemProjection(previous, {
      id: "user", type: "userMessage", content: [{ type: "text", text: "新问题" }],
    });
    assert.equal(changed.displayText, undefined);
    assert.equal(changed.fileAttachments, undefined);
    const enriched = mergeItemProjection(previous, {
      id: "user", type: "userMessage", content: [{ type: "text", text: "新原生路径块" }],
      displayText: "", fileAttachments: [{ kind: "file", name: "新附件", path: "/fixture/new" }],
    });
    assert.equal(enriched.displayText, "");
    assert.equal(enriched.fileAttachments[0].name, "新附件");
  }, { globals: createBaseBrowserGlobals() });
});


test("附件边界：已核对原文不再解释为 Codex 包装，复制和编辑保留用户完整内容", async () => {
  await withHarnessMocks({
    "core/pane-registry.js": { readMainSessionState: () => ({ selectedId: "main" }), getMainConversationPane: () => null },
    "features/shell-state.js": { sessionMenu: null },
  }, async loader => {
    const { userDisplayContent, messageCopyText } = await loader.importModule("features/messages/user-content.js");
    for (const text of [
      "这是文档示例\n## My request:\n保留标题之前的内容",
      "# Browser comments:\n## Comment 1\nComment:\n这也是原文\n## My request:\n末尾",
      '<send_user_message_question_reply>[{"questionItemId":"q","question":"示例","answer":"原文"}]</send_user_message_question_reply>',
    ]) {
      const item = {
        type: "userMessage", displayText: text,
        content: [{ type: "text", text: `${text}\n\n附加的本地文件和文件夹：\n"/fixture/file"` }],
      };
      assert.equal(userDisplayContent(item).text, text);
      assert.equal(messageCopyText(item), text);
      const unavailable = { ...item, displayText: null, fileAttachments: [] };
      assert.equal(userDisplayContent(unavailable).text, item.content[0].text,
        "暂存核对失败时应完整展示原生文本，不能再次剥离用户标题");
    }
  }, { globals: createBaseBrowserGlobals() });
});


test("附件边界：不同消息和明确失效结果不复用旧展示元数据", async () => {
  await withHarnessMocks({
    "features/messages/media-state.js": { messageImageMediaReads: new WeakMap() },
    "core/pane-registry.js": { readMainSessionState: () => ({ selectedId: "main", transcriptEvents: new Map(), itemVersions: new Map() }) },
  }, async loader => {
    const { mergeItemProjection } = await loader.importModule("features/conversation/transcript-events.js");
    const previous = {
      id: "one", type: "userMessage", displayText: "原问题",
      content: [{ type: "text", text: "同一文字" }], fileAttachments: [{ name: "file", path: "/fixture/file" }],
    };
    const foreign = mergeItemProjection(previous, { id: "two", type: "userMessage", content: previous.content });
    assert.equal(foreign.displayText, undefined);
    assert.equal(foreign.fileAttachments, undefined, "文字相同不足以借用另一条消息的附件");
    const invalidated = mergeItemProjection(previous, {
      id: "one", type: "userMessage", content: previous.content, displayText: null, fileAttachments: [],
    });
    assert.equal(invalidated.displayText, null);
    assert.equal(invalidated.fileAttachments.length, 0);
  }, { globals: createBaseBrowserGlobals() });
});


test("历史同步空档内连续成功的消息按确认顺序显示，队列登记顺序不能把正文倒排", async () => {
  const h = await createSendRecoveryHarness({ withQueue: true });
  h.mainState.turns.set("previous", { id: "previous", status: "completed", items: [] });
  const first = { threadId: "main", clientUserMessageId: "first", prompt: "先登记后发送" };
  const second = { threadId: "main", clientUserMessageId: "second", prompt: "后登记先发送" };
  h.sentDisplayMod.rememberSendDisplay(first);
  h.sentDisplayMod.rememberSendDisplay(second);
  h.sentDisplayMod.confirmSendDisplay(second, { ok: true, threadId: "main", deliveryState: "accepted" });
  h.sentDisplayMod.confirmSendDisplay(first, { ok: true, threadId: "main", deliveryState: "accepted" });
  assert.deepEqual(Array.from(displayedUserMessages(h.sentDisplayMod), item => item.clientId), ["second", "first"]);
  h.queueMod.applyQueueSnapshot("main", [], [], { queueEpoch: "order", queueRevision: 1 });
  assert.deepEqual(Array.from(displayedUserMessages(h.sentDisplayMod), item => item.clientId), ["second", "first"]);
});


test("主会话和侧边会话的长轮次分页输入接替发送副本，附件、回复顺序与分页锚点保持一致", async () => {
  for (const kind of ["main", "side"]) {
    for (const withImage of [false, true]) {
      for (const receiptFirst of [false, true]) {
        const h = await createSentDisplayWindowHarness({ withHistory: true });
        h.mainState.selectedId = kind;
        h.setRelatedSessionView(kind === "side" ? { kind: "side", parentId: "parent" } : null);
        const image = { url: "data:image/png;base64,AA==" };
        const payload = {
          threadId: kind, clientUserMessageId: "page-client", prompt: "生成效果图",
          images: withImage ? [image] : [],
        };
        const receipt = {
          ok: true, threadId: kind, turnId: "long-turn",
          clientUserMessageId: payload.clientUserMessageId, deliveryState: "accepted",
        };
        const input = {
          id: "native-input", type: "userMessage", clientId: payload.clientUserMessageId,
          content: [{ type: "text", text: payload.prompt }, ...(withImage ? [{ type: "image", url: image.url }] : [])],
        };
        const items = [
          input,
          ...Array.from({ length: 82 }, (_, index) => ({
            id: `tool-${index}`, type: "commandExecution", status: "completed", command: "echo check",
          })),
          { id: "final", type: "agentMessage", text: "效果图已生成", phase: "final_answer" },
        ];
        h.sentDisplayMod.rememberSendDisplay(payload);
        if (receiptFirst) h.sentDisplayMod.confirmSendDisplay(payload, receipt);
        // 主会话和侧边历史都按最新 40 条记录返回，并额外补回被分页截走的原生首条输入。
        let turn = h.historyMod.mergeHistoryTurn({
          id: "long-turn", status: "completed",
          items: [{ ...input, remoteHistoryContext: true }, ...items.slice(-40)],
          itemsPageComplete: true, itemsComplete: false, itemsNextCursor: "older-page",
        }, 0);
        h.mainState.turns.set(turn.id, turn);
        if (!receiptFirst) {
          h.sentDisplayMod.withSentMessageDisplays();
          h.sentDisplayMod.confirmSendDisplay(payload, receipt);
        }
        const checkDisplay = () => {
          const displayed = h.sentDisplayMod.withSentMessageDisplays()[0].items;
          const messages = displayed.filter(item => item.type === "userMessage");
          assert.equal(messages.length, 1, `${kind} 的分页输入不能在回复后再显示一份`);
          assert.equal(messages[0].id, input.id);
          assert.equal(messages[0].remotePendingInput, undefined);
          assert.equal(messages[0].content.filter(part => part.type === "image").length, withImage ? 1 : 0);
          assert.equal(displayed[0].id, input.id);
          assert.equal(displayed.at(-1).id, "final");
        };
        checkDisplay();
        assert.equal(turn.items.length, 41, "发送副本接替不修改历史源数组");
        assert.equal(turn.items[0].remoteHistoryContext, true, "保留分页标记，不能把补回输入当作游标");
        assert.equal(turn.itemsCursorAnchor, items.at(-40).id);
        for (const [page, next] of [[items.slice(4, 44), "first-page"], [items.slice(0, 4), null]]) {
          turn = h.historyMod.mergeHistoryTurn({
            id: turn.id, items: page, itemsPageComplete: true,
            itemsComplete: next === null, itemsNextCursor: next,
          }, 0, { older: true, beforeId: turn.itemsCursorAnchor });
          h.mainState.turns.set(turn.id, turn);
          checkDisplay();
        }
        assert.deepEqual(Array.from(turn.items, item => item.id), items.map(item => item.id));
        assert.equal(turn.itemsComplete, true);
        assert.equal(turn.itemsNextCursor, null);
      }
    }
  }
});


test("分页补回输入只按稳定身份接替，不合并同文新消息或确认未送达输入", async () => {
  for (const confirmed of [false, true]) {
    const h = await createSentDisplayWindowHarness();
    const payload = { threadId: "main", clientUserMessageId: "new-client", prompt: "继续" };
    h.mainState.turns.set("old-turn", {
      id: "old-turn", status: "completed",
      items: [
        h.user("old", "old-client", payload.prompt, { remoteHistoryContext: true }),
        { id: "old-final", type: "agentMessage", text: "上一轮已完成" },
      ],
    });
    h.sentDisplayMod.rememberSendDisplay(payload);
    if (confirmed) h.sentDisplayMod.confirmSendDisplay(payload, { ok: true, threadId: "main", deliveryState: "accepted" });
    const messages = displayedUserMessages(h.sentDisplayMod);
    assert.deepEqual(Array.from(messages, item => item.clientId),
      confirmed ? ["old-client", "new-client"] : ["old-client"]);
    assert.equal([...h.sentDisplayMod.sentMessageDisplays.values()][0].confirmed, confirmed);
  }
});


test("切换会话后只读到最新几轮时，已被原生接替的旧消息不按旧窗口位置补插", async () => {
  const h = await createSentDisplayWindowHarness();
  const { turn, texts } = h;
  h.mainState.turns = new Map([["early", turn("early", "early-client", "早期消息")]]);
  // Codex 队列自动投递不给 accepted，原生正文出现后才确认；“立即发送”先由成功回执确认，再由原生正文接替。
  h.sentDisplayMod.reconcileSentMessageDisplays("main", [{
    id: "queued-x", clientUserMessageId: "x", text: "队列消息", submission: { status: "queued" },
  }]);
  h.mainState.turns.set("turn-x", turn("turn-x", "x", "队列消息"));
  h.sentDisplayMod.confirmSendDisplay(
    { threadId: "main", clientUserMessageId: "y", prompt: "立即发送消息" },
    { ok: true, threadId: "main", clientUserMessageId: "y", deliveryState: "accepted", turnId: "turn-y" }
  );
  h.mainState.turns.set("turn-y", turn("turn-y", "y", "立即发送消息"));
  assert.deepEqual(texts(), ["早期消息", "队列消息", "立即发送消息"]);
  h.sentDisplayMod.confirmSendDisplay(
    { threadId: "main", clientUserMessageId: "z", prompt: "尚未同步的成功消息" },
    { ok: true, threadId: "main", clientUserMessageId: "z", deliveryState: "accepted" }
  );

  // 切到其他会话再切回：清空旧轮次后重新读取，最新一页不含旧消息所在轮次。
  h.sentDisplayMod.settleSentMessageDisplays("main");
  h.mainState.turns = new Map([
    ["latest", turn("latest", "latest-client", "最近一轮")],
    ["running", turn("running", "running-client", "执行中的提问", "inProgress")],
  ]);
  assert.deepEqual(texts(), ["最近一轮", "执行中的提问", "尚未同步的成功消息"],
    "旧消息属于未加载的更早历史，不能补到执行中轮次前后；仍未见原生正文的成功消息继续显示");

  // 加载更早历史后，旧消息回到所在轮次且各只显示一次。
  h.mainState.turns = new Map([
    ["turn-x", turn("turn-x", "x", "队列消息")],
    ["turn-y", turn("turn-y", "y", "立即发送消息")],
    ...h.mainState.turns,
  ]);
  const loaded = texts();
  assert.deepEqual(loaded.slice(0, 2), ["队列消息", "立即发送消息"]);
  assert.equal(loaded.filter(text => text === "队列消息" || text === "立即发送消息").length, 2);

  // 切回后本视图内接替的消息仍保留原保护：整轮暂缺时不消失。
  h.sentDisplayMod.confirmSendDisplay(
    { threadId: "main", clientUserMessageId: "w", prompt: "切回后发送" },
    { ok: true, threadId: "main", clientUserMessageId: "w", deliveryState: "accepted", turnId: "turn-w" }
  );
  h.mainState.turns.set("turn-w", turn("turn-w", "w", "切回后发送"));
  assert.equal(texts().filter(text => text === "切回后发送").length, 1);
  h.mainState.turns.delete("turn-w");
  assert.equal(texts().filter(text => text === "切回后发送").length, 1, "本视图内已显示的成功消息不因整轮暂缺消失");
});


test("重启后从缓存恢复的原生副本以新读取的历史为准，旧缓存补插轮次不再插到执行中轮次之前", async () => {
  const h = await createSentDisplayWindowHarness();
  const { user, turn, texts } = h;
  const copy = (id, clientId, text) => ({
    id, status: "completed", items: [user(id, clientId, text, { remoteConfirmedInput: true })],
  });
  // 旧版本把补插出来的原生副本当作完成轮次写入缓存；未见原生正文的成功投影也随缓存恢复。
  h.mainState.turns = new Map([
    ["latest", copy("latest", "latest-client", "最近一轮")],
    ["turn-y", copy("turn-y", "y", "立即发送消息")],
    ["turn-x", copy("turn-x", "x", "队列消息")],
    ["remote-confirmed-turn:p", {
      id: "remote-confirmed-turn:p", status: "completed",
      items: [{
        id: "remote-confirmed-input:p", type: "userMessage", clientId: "p",
        remotePendingInput: true, remoteConfirmedInput: true,
        content: [{ type: "text", text: "尚未同步的成功消息" }],
      }],
    }],
  ]);
  assert.equal(texts().length, 4, "恢复缓存时先按缓存显示");
  // 最新一页只有最近两轮，核对缓存时已剪除多出的旧轮次。
  h.mainState.turns = new Map([
    ["latest", turn("latest", "latest-client", "最近一轮")],
    ["running", turn("running", "running-client", "执行中的提问", "inProgress")],
  ]);
  assert.deepEqual(texts(), ["最近一轮", "执行中的提问", "尚未同步的成功消息"]);
});


test("离开会话时只缓存已加载轮次和未见原生正文的成功投影，补插的原生副本不写成历史轮次", async () => {
  const h = await createSentDisplayWindowHarness({ withTranscript: true });
  const { turn, texts } = h;
  h.mainState.turns = new Map([
    ["turn-x", turn("turn-x", "x", "已接替消息")],
    ["latest", turn("latest", "latest-client", "最近一轮")],
  ]);
  h.sentDisplayMod.confirmSendDisplay(
    { threadId: "main", clientUserMessageId: "x", prompt: "已接替消息" },
    { ok: true, threadId: "main", clientUserMessageId: "x", deliveryState: "accepted", turnId: "turn-x" }
  );
  h.sentDisplayMod.withSentMessageDisplays();
  h.mainState.turns.delete("turn-x");
  h.sentDisplayMod.confirmSendDisplay(
    { threadId: "main", clientUserMessageId: "p", prompt: "尚未同步的成功消息" },
    { ok: true, threadId: "main", clientUserMessageId: "p", deliveryState: "accepted" }
  );
  assert.deepEqual(texts(), ["已接替消息", "最近一轮", "尚未同步的成功消息"], "当前视图仍保持已显示的消息");
  h.transcriptMod.rememberTranscript({ retainView: true });
  const [{ snapshot }] = h.saved;
  const view = h.liveViews[0] || h.saved[0].view;
  assert.deepEqual(Array.from(snapshot.turns, item => item.id), ["latest", "remote-confirmed-turn:p"]);
  assert.deepEqual([...view.turns.keys()], ["latest", "remote-confirmed-turn:p"]);
  assert.deepEqual(Array.from(h.persisted[0].turns, item => item.id), ["latest", "remote-confirmed-turn:p"]);
});


test("切换会话清空旧轮次后沉淀之前已接替的成功记录", async () => {
  const calls = [];
  const mainState = {
    selectedId: "main",
    creating: false,
    thread: { id: "main" },
    turns: new Map([["main-turn", { id: "main-turn", status: "completed", items: [] }]]),
    transcriptEvents: new Map(),
    renderedItems: new Map(),
    renderedTurns: new Map(),
    renderedActivities: new Map(),
    historyInitialized: true,
    historyLoading: false,
    historyError: "",
    selectionVersion: 1,
    selectionToken: "tok-1",
    notifiedQueue: null,
    notifiedQueueEdits: null,
  };
  const mainPane = {
    primaryMain: true,
    get threadId() { return mainState.selectedId; },
    state: mainState,
    resetTranscriptState: () => { mainState.turns.clear(); },
    resetNotifiedSnapshots: noop,
    rebind: ({ threadId }) => {
      mainState.selectedId = threadId;
      mainState.creating = false;
      mainState.selectionVersion += 1;
      return { bindingEpoch: mainState.selectionVersion, bindingToken: "tok-2", threadId };
    },
    hasInFlightRead: () => false,
    reloadThread: asyncNoop,
  };

  await withHarnessMocks({
    "markdown.js": { warmMarkdownRenderer: noop },
    "ui/dom.js": { $: () => makeEl("div"), element: makeEl, button: makeBtn },
    "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
    "ui/popup.js": { closePopup: noop },
    "ui/select.js": { setSelectValue: noop },
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      getMainConversationPane: () => mainPane,
      getMainPaneRef: name => (name === "messages" ? makeEl("div") : null),
      getMainPaneAttachments: () => null,
      getMainPaneComposer: () => null,
      canMainPaneTakeFocus: () => false,
      getConversationPanesForThread: () => [mainPane],
      getSubscribedConversationPanes: () => [mainPane],
    },
    "core/stores.js": {
      readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
      transcriptCache: { get: () => null, takeView: () => null, put: v => v, remove: noop },
    },
    "features/composer/creation-state.js": { assignCreationBackend: noop, creationInstanceId: "", setCreationInstanceId: noop, setCreationProject: noop },
    "features/composer/draft-restore.js": { restoreDraft: noop, restoreQueuedMessageEdit: noop },
    "features/composer/drafts.js": { draftKey: () => mainState.selectedId, rememberDraft: noop },
    "features/composer/model-catalog.js": { modelContextKey: () => "", reconcileRemoteFastPreference: noop },
    "features/composer/new-chat.js": { resetComposerOptions: noop },
    "features/composer/options-state.js": {
      modelCatalogByKey: new Map(), modelsLoadedAt: 0, modelsPromise: null, modelsScope: "",
      setModelLoadError: noop, setModelsPromise: noop, setModelsRetryAt: noop,
    },
    "features/composer/prompt-editor.js": { focusPromptEnd: noop, requestPromptEndFocus: noop, syncRequestedPromptEndFocus: noop },
    "features/composer/selected-skills.js": { renderSelectedSkills: noop },
    "features/composer/skill-catalog.js": { setSelectedSkills: noop },
    "features/composer/scheduled-state.js": { setSelectedScheduledAt: noop },
    "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
    "features/quotes/render.js": { closeQuotePreviewPopover: noop },
    "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays: noop },
    "features/conversation/compaction.js": { reconcileCompaction: noop },
    "features/conversation/event-sync.js": { setPendingOpenReadVersion: noop },
    "features/conversation/history-state.js": { clearThreadInlineError: noop, setRecentHistoryPage: noop },
    "features/conversation/history-view.js": { restoreTranscript: () => null, syncMessagesEmptyState: noop },
    "features/conversation/history.js": { historyPlaceholder: () => makeEl("div") },
    "features/conversation/live-store.js": { removeLiveThreadStore: noop },
    "features/conversation/receipt-registry.js": { syncReceiptSelection: noop },
    "features/conversation/transcript.js": {
      rememberTranscript: noop,
      resetMessages: () => { mainState.turns.clear(); },
    },
    "features/goal/state.js": { stopGoalLiveTimer: noop, stopGoalLiveTimerFor: noop },
    "features/messages/message-edit.js": { cancelMessageEdit: noop },
    "features/messages/user-content.js": { markVisibleThreadRead: asyncNoop },
    "features/queue/sent-display.js": {
      settleSentMessageDisplays: id => calls.push({ id, loadedTurns: mainState.turns.size }),
    },
    "features/queue/state.js": { setEditingQueuedMessage: noop, setPendingSteer: noop },
    "features/session/connection.js": { syncSelectedThreadConnection: noop, setConnection: noop },
    "features/session/related.js": {
      dismissSideCreation: noop, finishRelatedSessionExit: noop, prepareRelatedSessionExit: () => null,
      relatedViewForThread: () => null, requestSideComposerFocus: noop,
      syncRelatedSessionLayout: noop, syncRequestedSideInput: noop,
    },
    "features/session/related-state.js": {
      relatedMenuTimer: null, relatedNavigationOwner: "test", relatedSessionView: null,
      relatedThreadViews: new Map(), setRelatedBackPending: noop, setRelatedMenuTimer: noop,
      setRelatedSessionView: noop, sideCreationHistoryKey: "sc", sideCreationView: null,
      syncRelatedMenuCapabilities: noop, threadSideCapabilities: new Map(), threadSubagentCapabilities: new Map(),
    },
    "features/session/thread-cache.js": {
      readScope: null, rememberReadingPosition: noop, threadDisplayKey: id => id, threadDisplays: new Map(),
      threadEphemeralState: () => false,
    },
    "features/session/thread-display.js": { rememberThreadDisplay: noop, syncThreadHeader: noop },
    "features/shell-state.js": {
      closeMobileSidebar: noop, messagesWidthAnchor: undefined, sessionMenu: { close: noop, isOpen: () => false, isSuspended: () => false },
      sessionTools: { updateContext: noop },
    },
    "features/sidebar/deletion-state.js": { threadDeleted: () => false },
    "features/sidebar/thread-deletion.js": { applyThreadDeletion: noop },
  }, async loader => {
    const [stateMod, actionsMod, selectionMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("core/actions.js"),
      loader.importModule("features/conversation/selection.js"),
    ]);
    stateMod.setSession({ device: { id: "dev" }, capabilities: {} });
    stateMod.setConnected(true);
    actionsMod.registerActions({
      loadSidebar: asyncNoop, reloadThread: asyncNoop, renderApprovals: noop,
      renderMessages: noop, renderSidebar: noop, updateComposer: noop,
    });
    await selectionMod.selectThread("other");
    assert.equal(mainState.selectedId, "other");
    assert.deepEqual(calls, [{ id: "other", loadedTurns: 0 }]);
  }, { globals: createBaseBrowserGlobals() });
});


test("升级后恢复旧缓存时剔除旧版补插的提问轮次，真实轮次和仍未同步的成功投影保留", async () => {
  const h = await createSentDisplayWindowHarness({ withRestore: true });
  const { user, turn, texts } = h;
  const legacy = (id, clientId, text) => ({
    id, status: "completed",
    items: [user(id, clientId, text, { remoteConfirmedInput: true })],
  });
  const cached = {
    transcriptEvents: [], olderCursor: "older-cursor", followMessages: true,
    turns: [
      { ...turn("latest", "latest-client", "最近一轮"), startedAt: 1, itemsView: "full" },
      legacy("turn-y", "y", "立即发送消息"),
      legacy("turn-x", "x", "队列消息"),
      {
        id: "question-only", status: "completed", startedAt: 2, itemsView: "full",
        items: [user("question-only", "q", "只有提问的真实轮次", { remoteConfirmedInput: true })],
      },
      {
        id: "remote-confirmed-turn:p", status: "completed",
        items: [{
          id: "remote-confirmed-input:p", type: "userMessage", clientId: "p",
          remotePendingInput: true, remoteConfirmedInput: true,
          content: [{ type: "text", text: "尚未同步的成功消息" }],
        }],
      },
    ],
  };
  h.setCachedSnapshot(cached);
  assert.equal(h.historyViewMod.restoreTranscript("main"), cached);
  assert.deepEqual([...h.mainState.turns.keys()], ["latest", "question-only", "remote-confirmed-turn:p"]);
  assert.deepEqual(texts(), ["最近一轮", "只有提问的真实轮次", "尚未同步的成功消息"]);
});


test("暂停、结果未知和其他设备抢先执行都不能在成功前产生正文气泡", async () => {
  for (const outcome of ["paused", "unknown", "peer-turn"]) {
    const h = await createSendRecoveryHarness({ withQueue: true });
    h.mainState.turns.set("previous", { id: "previous", status: "completed", items: [] });
    const send = h.sendMessage();
    await settle();
    const action = h.actions[0], queued = h.queued(action);
    if (outcome === "paused") queued.pausedReason = "原生尚未接收";
    if (outcome === "unknown") queued.submission = { status: "outcome-unknown" };
    if (outcome === "peer-turn") h.mainState.thread.status = { type: "active" };
    h.queueMod.applyQueueSnapshot("main", [queued], [], h.snapshot([queued], 1));
    assert.equal(displayedUserMessages(h.sentDisplayMod).length, 0);
    h.completeQueued(action, [queued], 1);
    await send;
    assert.equal(displayedUserMessages(h.sentDisplayMod).length, 0);
    assert.equal(h.queue.hidden, false);
  }
});


test("授权清理后迟到发送回执不展示旧正文，也不删除新授权的展示记录", async () => {
  const h = await createSendRecoveryHarness({ withQueue: true });
  const send = h.sendMessage();
  await settle();
  const action = h.actions[0];
  await h.draftRestoreMod.clearPrivateInputs();
  assert.equal(h.sentDisplayMod.sentMessageDisplays.size, 0);
  h.stateMod.setSession({ ...h.stateMod.session, device: { id: "device-b", createdAtMs: 2 } });
  const record = h.sentDisplayMod.rememberSendDisplay({ threadId: "main", clientUserMessageId: "new-client", prompt: "新输入" });
  action.resolve({
    requestId: action.requestId, state: "completed",
    result: { ok: true, threadId: "main", deliveryState: "accepted" },
  });
  await send;
  assert.equal(h.sentDisplayMod.sentMessageDisplays.size, 1);
  assert.equal([...h.sentDisplayMod.sentMessageDisplays.values()][0], record);
  assert.equal(displayedUserMessages(h.sentDisplayMod).length, 0);
});


test("真实渲染入口过滤未确认占位，已确认正文在后续渲染保留", async () => {
  const loadedItems = [];
  const messagesRoot = makeEl("div", "messages");
  messagesRoot.id = "messages";
  const mainState = {
    selectedId: "main",
    creating: false,
    thread: { id: "main", status: { type: "idle" }, queuedMessages: [], queuedEdits: [] },
    turns: new Map([["native-pending", {
      id: "native-pending",
      items: [{
        id: "pending-user", type: "userMessage", remotePendingInput: true,
        clientId: "pending", content: [{ type: "text", text: "尚未成功" }],
      }],
    }]]),
    renderedItems: new Map(),
    renderedTurns: new Map(),
    renderedActivities: new Map(),
    transcriptEvents: new Map(),
    followMessages: true,
    historyInitialized: true,
    olderCursor: null,
    historyError: "",
  };
  await withHarnessMocks({
    "ui/dom.js": { $: sel => (sel === "#messages" ? messagesRoot : null), element: makeEl, button: makeBtn },
    "ui/icons.js": { icon: name => makeEl("span", `ui-icon-${name}`) },
    "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      getMainConversationPane: () => null,
      getMainPaneRef: () => null,
      dispatchToSubscribedPanes: noop,
    },
    "features/messages/user-content.js": {
      loadMessageSkillChoices: items => { loadedItems.push(items.length); },
      messageCopyText: () => "",
      textContent: item => item?.content?.[0]?.text || "",
      userDisplayContent: item => ({ text: item?.content?.[0]?.text || "" }),
      userMessageSkillOptions: () => ({}),
    },
    "features/messages/media.js": {
      scheduleMermaidBlocks: noop,
      setMarkdown: (node, text) => { node.text = text; },
      messageImage: () => null,
      renderImageViewItem: () => makeEl("div"),
    },
    "features/messages/items.js": {
      renderItem: item => makeEl("article", `message ${item.type}`, item.content?.[0]?.text || ""),
    },
    "features/messages/item-presentation.js": {
      reconcileChildren: (node, children) => node.replaceChildren(...children),
      renderTranscriptEvent: () => null,
      renderTurnPlan: () => null,
    },
    "features/messages/activity-state.js": {
      activityPresentation: () => ({ live: false }),
      syncActivityTimer: noop,
      stopActivityTimer: noop,
    },
    "features/messages/message-edit.js": { editingMessage: null, messageCanEdit: () => false },
    "features/session/thread-cache.js": { currentThreadDisplay: () => null, readScope: null },
    "features/session/related-state.js": { relatedSessionView: null, relatedThreadViews: new Map() },
    "features/conversation/live-store.js": { getLiveThreadStore: () => null, cloneTurnsMap: m => new Map(m) },
    "features/conversation/turn-error.js": { computeRetryChainState: () => ({ suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() }) },
    "features/shell-state.js": { composerScroll: null, messagesWidthAnchor: undefined },
  }, async loader => {
    const [stateMod, actionsMod, sentDisplayMod, historyViewMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("core/actions.js"),
      loader.importModule("features/queue/sent-display.js"),
      loader.importModule("features/conversation/history-view.js"),
    ]);
    actionsMod.registerActions({
      renderItem: item => makeEl("article", `message ${item.type}`, item.content?.[0]?.text || ""),
      selectThread: asyncNoop,
    });
    stateMod.setSession({ device: { id: "device-a" } });
    const pane = {
      mode: "main",
      threadId: "main",
      root: messagesRoot,
      turns: mainState.turns,
      renderedItems: mainState.renderedItems,
      renderedTurns: mainState.renderedTurns,
      renderedActivities: mainState.renderedActivities,
      transcriptEvents: mainState.transcriptEvents,
      followMessages: true,
      sessionPlan: null,
      creating: false,
      backend: "codex",
      thread: mainState.thread,
      olderCursor: null,
      historyError: "",
      historyInitialized: true,
      capabilities: { allowEdit: true, allowFork: true, allowCreating: true },
      isActiveThread: () => false,
      isReadOnly: () => false,
      compactionLocked: () => false,
      reconcileSentDisplays: () => sentDisplayMod.reconcileSentMessageDisplays("main", mainState.thread.queuedMessages),
      getSortedTurns: () => sentDisplayMod.withSentMessageDisplays(),
    };
    historyViewMod.renderMessages(true, pane);
    assert.equal(loadedItems.at(-1), 0);
    sentDisplayMod.confirmSendDisplay(
      { threadId: "main", clientUserMessageId: "success", prompt: "已经成功" },
      { ok: true, threadId: "main", deliveryState: "accepted" }
    );
    historyViewMod.renderMessages(true, pane);
    assert.equal(loadedItems.at(-1), 1);
    sentDisplayMod.clearSentMessageDisplays("main");
    historyViewMod.renderMessages(true, pane);
    assert.equal(loadedItems.at(-1), 0, "明确回退可清除成功展示缓存");
  }, { globals: createBaseBrowserGlobals() });
});


test("发送网络结果未知保留草稿和原回执，核对成功前没有正文也不重发", async () => {
  const h = await createSendRecoveryHarness({ withQueue: true, queueMode: "service" });
  h.mainState.turns.set("previous", { id: "previous", status: "completed", items: [] });
  let receiptChecks = 0;
  h.setCustomApi(path => {
    if (!path.startsWith("/api/receipts/")) return undefined;
    receiptChecks++;
    return deferred().promise;
  });
  const send = h.sendMessage();
  await settle();
  const action = h.actions[0], queued = h.queued(action);
  h.queueMod.applyQueueSnapshot("main", [queued], [], h.snapshot([queued], 1));
  action.reject(new TypeError("network unavailable"));
  await send;
  await settle();
  assert.equal(h.pendingStateMod.pending.id, action.requestId);
  assert.equal(h.pendingStateMod.pending.payload.clientUserMessageId, action.payload.clientUserMessageId);
  assert.equal(h.prompt.value, h.originalText);
  assert.equal(h.draftsMod.drafts.get("main"), h.originalText);
  assert.equal(displayedUserMessages(h.sentDisplayMod).length, 0);
  assert.equal(h.queue.querySelector(".queued-steer-button").disabled, true);
  assert.equal(receiptChecks, 1);
  assert.equal(h.actions.length, 1);
});


test("成功消息沿用普通用户气泡，正文不附加发送中或等待同步标签", async () => {
  await withHarnessMocks({
    "ui/dom.js": { $: (sel, root) => (root ? root.querySelector(sel) : null), element: makeEl, button: makeBtn },
    "ui/icons.js": { icon: name => makeEl("span", `ui-icon-${name}`) },
    "attachments.js": { bindMessageVideos: noop, renderMessageFileAttachment: () => null, videoPreviewMarkup: () => "" },
    "channels.js": { prepareRemoteTunnelAccess: noop },
    "core/pane-registry.js": { readMainSessionState: () => ({ selectedId: "main", thread: null }) },
    "features/messages/media.js": {
      messageImage: () => null,
      renderImageViewItem: () => makeEl("div"),
      setMarkdown: (node, text) => { node.text = text; },
    },
    "features/messages/message-edit.js": { editingMessage: null },
    "features/messages/user-content.js": {
      textContent: item => item.content?.[0]?.text || "",
      userDisplayContent: item => ({ text: item.content[0].text }),
      userMessageSkillOptions: () => ({}),
    },
    "features/messages/item-presentation.js": {
      genericToolPresentation: () => ({}),
      reconcileChildren: (node, children) => { node.children = children; },
      renderTranscriptEvent: () => null,
    },
  }, async loader => {
    const { renderItem } = await loader.importModule("features/messages/items.js");
    for (const confirmed of [false, true]) {
      const node = renderItem({
        id: "input", type: "userMessage", remoteDirectSend: confirmed,
        content: [{ type: "text", text: "成功输入" }],
      });
      assert.equal(node.className, "message user-message");
      assert.equal(node.children.length, 1);
      assert.equal(node.children[0].text, "成功输入");
    }
  }, { globals: createBaseBrowserGlobals() });
});


test("旧授权普通发送的迟到成功不得清理新授权同键同内容草稿或刷新新授权页面", async () => {
  for (const change of ["device", "created-at", "generation"]) {
    const h = await createSendRecoveryHarness();
    const oldSend = h.sendMessage();
    await settle();
    assert.equal(h.actions.length, 1);
    h.stateMod.setSession({
      device: { id: change === "device" ? "device-b" : "device-a", createdAtMs: change === "created-at" ? 2 : 1 },
      readOnly: false,
      capabilities: {},
    });
    if (change === "generation") h.draftsMod.setRecoveryGeneration(h.draftsMod.recoveryGeneration + 1);
    h.draftsMod.setRecoveryScope(JSON.stringify([h.stateMod.session.device.id, h.stateMod.session.device.createdAtMs]));
    h.pendingStateMod.setPending(null);
    ++h.mainState.selectionVersion;
    h.draftsMod.drafts.clear();
    h.draftsMod.drafts.set("main", h.originalText);
    h.complete(0);
    await oldSend;
    assert.equal(h.draftsMod.drafts.get("main"), h.originalText, change);
    assert.deepEqual(h.draftRemovals, [], change);
    assert.deepEqual(h.reads, [], change);
  }
});


test("清理旧授权后立即允许新发送，旧发送迟到成功不能释放新发送的busy或清理新稿", async () => {
  const h = await createSendRecoveryHarness();
  const oldSend = h.sendMessage();
  await settle();
  await h.draftRestoreMod.clearPrivateInputs();
  h.sendController.onRebind({ expectDraftRestore: false });
  assert.equal(h.stateMod.getBusy(), false);
  assert.equal(h.sendStateMod.sending, null);

  h.stateMod.setSession({ device: { id: "device-b", createdAtMs: 2 }, readOnly: false, capabilities: {} });
  h.draftsMod.setRecoveryScope(JSON.stringify(["device-b", 2]));
  ++h.mainState.selectionVersion;
  h.draftsMod.drafts.set("main", h.originalText);
  const newSend = h.sendMessage();
  await settle();
  assert.equal(h.actions.length, 2);
  const currentSending = h.sendStateMod.sending;

  h.complete(0);
  await oldSend;
  assert.equal(h.stateMod.getBusy(), true);
  assert.equal(h.sendStateMod.sending, currentSending);
  assert.equal(h.draftsMod.drafts.get("main"), h.originalText);
  assert.deepEqual(h.notices, []);

  h.complete(1);
  await newSend;
  assert.equal(h.stateMod.getBusy(), false);
  assert.equal(h.sendStateMod.sending, null);
  assert.equal(h.draftsMod.drafts.has("main"), false);
});


test("同授权切到另一会话后原发送成功仍清理原稿，不清当前会话新稿", async () => {
  const h = await createSendRecoveryHarness();
  const send = h.sendMessage();
  await settle();
  h.mainState.selectedId = "control";
  h.mainState.thread = { id: "control" };
  ++h.mainState.selectionVersion;
  h.sendController.onRebind({ expectDraftRestore: false });
  h.draftsMod.drafts.set("control", "另一会话的新稿");
  h.prompt.value = "另一会话的新稿";
  h.complete(0);
  await send;
  assert.equal(h.draftsMod.drafts.has("main"), false);
  assert.equal(h.draftsMod.drafts.get("control"), "另一会话的新稿");
  assert.equal(h.prompt.value, "另一会话的新稿");
});


// ---------------------------------------------------------------------------
// Group F：问答成功后迟到旧读（真实 approval-requests + session-reader + history）
//          与 offline/online 生命周期（真实 page-lifecycle + lifecycle + connection + connection-state）
// ---------------------------------------------------------------------------

for (const loading of [false, true]) test(`问答成功后迟到旧读不复活原题且保留其他题${loading ? "，当前详情仍在加载" : ""}`, async () => {
  const threadReads = [], frames = [];
  const question = id => ({ id, method: "remote/requestUserInputAsync", params: { questions: [{ id: `${id}-field` }] } });
  const first = question("answered"), remaining = question("remaining");
  const blocking = { id: "blocking", method: "item/tool/requestUserInput", params: {} };
  const key = JSON.stringify(["device-a", "main", first.id]);

  const mainState = {
    selectedId: "main",
    creating: false,
    thread: loading ? null : { id: "main", requests: [first, remaining, blocking] },
    selectionVersion: 1,
    selectionToken: "sel-q",
    threadReadVersion: 0,
    threadReadFailed: false,
    tokenUsageVersion: 0,
    questionVersion: 0,
    statusVersion: 0,
    compactionVersion: 0,
    messageVersion: 0,
    queueVersion: 0,
    queueSnapshotVersion: null,
    retiredQueueEpochs: new Set(),
    notifiedQuestions: null,
    turns: new Map(),
    transcriptEvents: new Map(),
    lifecycle: null,
    historyInitialized: false,
    historyError: "",
  };

  let dataController = null;
  let approvalStateMod = null;
  const mainPane = {
    primaryMain: true,
    mode: "main",
    visible: true,
    disposed: false,
    get threadId() { return mainState.selectedId; },
    get bindingEpoch() { return mainState.selectionVersion; },
    state: mainState,
    reloadThread: () => dataController.reloadThread(),
    applyAsyncQuestionResolved: requestId => {
      const sourceRequests = mainState.thread?.id === "main" ? mainState.thread.requests : mainState.notifiedQuestions;
      const nextAsync = Array.isArray(sourceRequests)
        ? sourceRequests.filter(req => req?.method === "remote/requestUserInputAsync" && req.id !== requestId)
        : null;
      mainState.questionVersion += 1;
      mainState.notifiedQuestions = nextAsync;
      if (mainState.thread?.id === "main") {
        const nextThread = { ...mainState.thread };
        approvalStateMod.replaceAsyncQuestions(nextThread, nextAsync || []);
        mainState.thread = nextThread;
      }
      return true;
    },
  };

  const receiptReply = {
    requestId: "answer-receipt",
    state: "completed",
    result: { ok: true, threadId: "main", requestId: first.id },
  };
  const globals = createBaseBrowserGlobals();

  await withHarnessMocks({
    "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
    "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      getMainConversationPane: () => mainPane,
      getMainPaneRef: () => null,
      getConversationPanesForThread: () => [mainPane],
      getSubscribedConversationPanes: () => [mainPane],
      notifySidePanesApprovalChanged: noop,
    },
    "features/api.js": {
      api: async (path) => {
        if (path === "/api/receipts/answer-receipt") return receiptReply;
        if (path === "/api/read/thread") {
          const d = deferred();
          threadReads.push(d);
          return d.promise;
        }
        return {};
      },
      operationErrorState: err => err?.operationState || "failed",
      receiptResultState: r => r?.state || "unknown",
    },
    "features/conversation/compaction.js": {
      checkPendingCompactionReceipt: noop, compactionVersion: 0, currentCompaction: () => null,
      normalizeCompaction: v => v, reconcileCompaction: noop,
    },
    "features/conversation/history-state.js": {
      clearThreadInlineError: noop, legacySentDisplayTurn: () => false, visibleMessageAnchor: () => null,
    },
    "features/conversation/history.js": { applyHistoryPageToState: noop },
    "features/conversation/live-store.js": {
      cloneTurnsMap: m => new Map(m), getLiveThreadStore: () => null,
      liveThreadMatchesFingerprint: () => false, putLiveThreadStore: noop, removeLiveThreadStore: noop,
    },
    "features/conversation/stream-pacer.js": { clearStreamPacer: noop, flushStreamPacer: noop, seedStreamPacerFromTurns: noop },
    "features/conversation/receipt-context.js": { receiptNotice: noop },
    "features/messages/media-state.js": { messageImageReadSequence: 0, setMessageImageReadSequence: noop },
    "features/queue/sent-display.js": { confirmedSendDisplayFor: () => null, reconcileSentMessageDisplays: () => false },
    "features/session/thread-display.js": { rememberThreadDisplay: noop },
    "features/sidebar/deletion-state.js": { threadDeleted: () => false },
    "markdown.js": { isMarkdownRendererReady: () => true, waitForMarkdownRenderer: asyncNoop },
  }, async loader => {
    const [stateMod, actionsMod, appStateMod, appReqMod, readerMod, modelMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("core/actions.js"),
      loader.importModule("features/approval-state.js"),
      loader.importModule("features/approval-requests.js"),
      loader.importModule("features/conversation/session-reader.js"),
      loader.importModule("features/conversation/session-model.js"),
    ]);
    approvalStateMod = appStateMod;
    mainState.lifecycle = modelMod.createSessionLifecycleState();
    stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, readOnly: false, serviceConnected: true, capabilities: {} });
    stateMod.setConnected(true);
    stateMod.setTransportConnected(true);

    appStateMod.questionReplyReceipts.set(key, {
      id: "answer-receipt", deviceId: "device-a", threadId: "main", requestId: first.id, state: "unknown",
    });
    appStateMod.questionDrafts.set(key, new Map([["answered-field", "原回答"]]));
    appStateMod.questionDrafts.set(
      JSON.stringify(["device-a", "main", remaining.id]),
      new Map([["remaining-field", "保留未提交回答"]])
    );

    const recordFrame = () => frames.push({
      ids: (mainState.thread?.requests || []).map(request => request.id),
      locked: appStateMod.questionReplyReceipts.has(key),
    });

    dataController = readerMod.createSessionDataController({
      paneId: "main-pane",
      paneMode: "main",
      getThreadId: () => mainState.selectedId,
      getBindingEpoch: () => mainState.selectionVersion,
      getOwnerScope: () => JSON.stringify(["device-a", 1]),
      state: mainState,
      getMessagesEl: () => null,
      isDisposed: () => false,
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
      onRequestsChanged: recordFrame,
      onAsyncQuestionsChanged: recordFrame,
      onScheduledMessagesChanged: noop,
      onMarkVisibleRead: noop,
    });

    actionsMod.registerActions({
      reloadThread: () => dataController.reloadThread(),
      renderApprovals: recordFrame,
      renderSidebar: noop,
      mutate: asyncNoop,
    });

    const oldRead = dataController.reloadThread();
    // 通过真实导出的 recoverQuestionReceipts() 触发真实内部 applyQuestionReceipt 路径
    const success = appReqMod.recoverQuestionReceipts();
    await settle();
    threadReads[0].resolve({ thread: { id: "main", title: "测试问答", cwd: "", requests: [first, remaining, blocking] } });
    await settle();
    const beforeFresh = (mainState.thread?.requests || []).map(request => request.id);
    const readsBeforeFresh = threadReads.length;
    if (threadReads[1]) {
      threadReads[1].resolve({ thread: { id: "main", title: "测试问答", cwd: "", requests: [remaining, blocking] } });
    }
    await Promise.all([oldRead, success]);

    assert.equal(readsBeforeFresh, 2);
    assert.equal(beforeFresh.includes(first.id), false);
    assert.equal(frames.some(frame => frame.ids.includes(first.id) && !frame.locked), false);
    assert.equal(appStateMod.questionReplyReceipts.has(key), false);
    // 真实 session-reader + approval-state 按阻塞请求优先、异步问答随后规范化顺序，同时确保已答复题不再复活。
    assert.deepEqual(mainState.thread.requests.map(request => request.id), [blocking.id, remaining.id]);
    assert.equal(
      appStateMod.questionDrafts.get(JSON.stringify(["device-a", "main", remaining.id])).get("remaining-field"),
      "保留未提交回答"
    );
  }, { globals });
});


test("实际offline再online回调立即退役旧显示读取并启动新读，保留原写和草稿", async () => {
  const listeners = new Map(), refreshes = [];
  const pendingWrite = new AbortController();
  const mainState = {
    selectedId: "thread-a",
    creating: false,
    thread: { id: "thread-a" },
    selectionVersion: 1,
    threadReadVersion: 0,
  };
  const mainPane = {
    primaryMain: true,
    get threadId() { return mainState.selectedId; },
    state: mainState,
    setThreadReadState: ({ bumpVersion } = {}) => { if (bumpVersion) mainState.threadReadVersion++; },
    setHistoryState: noop,
    abortReads: noop,
    hasInFlightRead: () => false,
    syncHistoryButtons: noop,
  };

  const scheduledTimers = new Set();
  const scheduledIntervals = new Set();
  const globals = createBaseBrowserGlobals({
    window: {
      addEventListener: (name, callback) => listeners.set(name, callback),
      removeEventListener: noop,
    },
    navigator: { onLine: true },
    extra: {
      setTimeout: (fn, ms) => {
        const id = { fn, ms };
        scheduledTimers.add(id);
        return id;
      },
      clearTimeout: id => { scheduledTimers.delete(id); },
      setInterval: (fn, ms) => {
        const id = { fn, ms };
        scheduledIntervals.add(id);
        return id;
      },
      clearInterval: id => { scheduledIntervals.delete(id); },
    },
  });
  registerCleanup(() => {
    scheduledTimers.clear();
    scheduledIntervals.clear();
  });

  let stateModRef = null;
  let connStateModRef = null;
  await withHarnessMocks({
    "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
    "ui/icons.js": { syncSessionActiveAnimations: noop },
    "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      getMainConversationPane: () => mainPane,
      getMainPaneRef: () => null,
      canMainPaneTakeFocus: () => false,
      notifySidePanesVisibilityChanged: noop,
      notifySidePanesConnectionChanged: noop,
      abortAllPaneReads: noop,
    },
    "features/approval-deck.js": { cancelAllQuestionAutoAdvance: noop },
    "features/approval-requests.js": { recoverQuestionReceipts: asyncNoop },
    "features/composer/claude-usage.js": { resetClaudeUsage: noop, syncClaudeUsage: noop },
    "features/composer/composer.js": { syncComposerMetrics: noop },
    "features/composer/metrics.js": { closeContextUsageTip: noop, resetComposerMetrics: noop },
    "features/composer/prompt-editor.js": { focusPromptEditor: noop, promptSelection: () => ({ start: 0, end: 0 }) },
    "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop, retireScheduledMessageRead: noop },
    "features/composer/send-state.js": { clearPendingFeedbackTimer: noop },
    "features/composer/skill-catalog.js": {
      messageSkillLoadScope: "", setMessageSkillLoadScope: noop, skillLoading: false,
      skillScope: "", stopCatalogRefresh: noop,
    },
    "features/composer/skills.js": { refreshCachedCatalogs: noop },
    "features/conversation/compaction.js": { checkPendingCompactionReceipt: noop },
    "features/conversation/history-view.js": { syncHistoryButtons: noop },
    "features/conversation/live-store.js": { markLiveThreadStale: noop },
    "features/conversation/receipt-registry.js": { allReceipts: () => [] },
    "features/conversation/selection-state.js": { selectionController: null, setSelectionController: noop },
    "features/conversation/transcript.js": { flushPendingTranscriptPersists: noop, rememberTranscript: noop },
    "features/goal/state.js": { stopGoalLiveTimer: noop, syncGoalLiveTimer: noop },
    "features/goal/status.js": { resumePendingGoalEditReceipts: noop },
    "features/messages/activity-state.js": { stopActivityTimer: noop, syncActivityTimer: noop },
    "features/messages/media-state.js": { abortMessageImageRefreshes: noop },
    "features/notifications.js": { drainPendingNotificationOpen: noop },
    "features/queue/queue.js": { finishQueueDrag: noop },
    "features/session/login.js": { handleInitialConnectionError: noop, showConnectionRecovery: noop },
    "features/session/related.js": { scheduleRelatedOperationCheck: noop, scheduleRelatedSessionCheck: noop },
    "features/session/related-state.js": {
      relatedExitTransition: null, relatedHistoryKey: "rh", relatedSessionView: null,
      stopRelatedSessionTimers: noop,
    },
    "features/session/thread-cache.js": { rememberReadingPosition: noop },
    "features/shell-state.js": { sessionTools: undefined, syncAppearanceThemeControls: noop },
    "features/sidebar/deletion-state.js": { threadDeletions: new Map() },
    "features/sidebar/thread-deletion.js": { checkThreadDeletion: asyncNoop },
    "features/sidebar/list-state.js": { sidebarRequest: null, setSidebarRequest: noop },
    "features/sidebar/list.js": { stopClientUnreadBadgePolling: noop },
    "features/sidebar/actions.js": { cancelPendingFileContextMenu: noop },
    "features/session/connection-indicator.js": { renderConnectionIndicator: noop },
    "features/session/connection.js": {
      beginConnectionGrace: noop,
      clearConnectionGrace: noop,
      CONNECTION_FLUCTUATION_GRACE_MS: 6000,
      CONNECTION_OFFLINE_GRACE_MS: 4500,
      refreshConnectedSession: async () => true,
      setConnection: value => { stateModRef.setConnected(value); },
      syncConnectionState: async source => {
        assert.equal(source, connStateModRef.stream);
        stateModRef.setConnected(true);
        return true;
      },
    },
  }, async loader => {
    const [stateMod, actionsMod, draftsMod, pendingStateMod, connStateMod, lifecycleMod, pageLifecycleMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("core/actions.js"),
      loader.importModule("features/composer/drafts.js"),
      loader.importModule("features/conversation/pending-state.js"),
      loader.importModule("features/session/connection-state.js"),
      loader.importModule("features/session/lifecycle.js"),
      loader.importModule("features/session/page-lifecycle.js"),
    ]);
    stateModRef = stateMod;
    connStateModRef = connStateMod;

    stateMod.setSession({ device: { id: "device-a" }, capabilities: {} });
    stateMod.setConnected(false);
    stateMod.setPageLeaving(false);
    connStateMod.setAuthenticationRequired(false);
    connStateMod.setStream(null);
    draftsMod.drafts.set("thread-a", "保留原草稿");
    pendingStateMod.setPending({ id: "original-write", controller: pendingWrite });

    actionsMod.registerActions({
      loadSidebar: asyncNoop,
      reloadThread: () => {
        const d = deferred();
        refreshes.push(d);
        return d.promise;
      },
      selectThread: asyncNoop,
      showWelcome: noop,
      resolvePending: asyncNoop,
      renderApprovals: noop,
      renderSidebar: noop,
      updateComposer: noop,
      scheduleMessages: noop,
    });

    pageLifecycleMod.installPageLifecycle();
    const oldRefresh = connStateMod.refreshAll();
    listeners.get("offline")();
    listeners.get("online")();
    await settle();
    const readsBeforeOldFinished = refreshes.length;
    const generation = connStateMod.foregroundReadGeneration;
    for (const request of refreshes) request.resolve();
    await settle();
    for (const request of refreshes) request.resolve();
    await oldRefresh;
    await settle();
    lifecycleMod.stopConnectionPoll();

    assert.equal(readsBeforeOldFinished, 2);
    assert.equal(generation, 1);
    assert.equal(pendingWrite.signal.aborted, false);
    assert.equal(pendingStateMod.pending.id, "original-write");
    assert.equal(draftsMod.drafts.get("thread-a"), "保留原草稿");
  }, { globals });
});
