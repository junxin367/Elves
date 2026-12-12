import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createHarnessModuleLoader as rawCreateHarnessModuleLoader,
} from "../harness-esm-loader.mjs";
import { messageActionState } from "../../assets/harness/features/messages/message-actions.js";
import { normalizeBackgroundTasks, taskNoticeText } from "../../assets/harness/background-tasks.js";

let cachedApiPureHelpers = null;
async function getApiPureHelpers() {
  if (cachedApiPureHelpers) return cachedApiPureHelpers;
  cachedApiPureHelpers = await withHarnessMocks(
    {
      "pwa.js": { beginPwaForegroundWork: () => noop },
      "diagnostics.js": {
        diagnosticLocation: value => ({ origin: value }),
        newDiagnosticRequestId: () => "diag-0",
        recordDiagnostic: noop,
        receiveDiagnosticRequest: noop,
        traceDiagnosticRequest: () => ({ response: noop, finish: noop }),
      },
      "platform.js": { getAndroidAppInfo: async () => ({}), isAndroidContainer: () => false },
    },
    async loader => {
      const apiMod = await loader.importModule("features/api.js");
      return {
        operationErrorState: apiMod.operationErrorState,
        receiptResultState: apiMod.receiptResultState,
      };
    },
    { globals: createBaseBrowserGlobals() }
  );
  return cachedApiPureHelpers;
}

// ===========================================================================
// 公共基础设施：Node 22 原生 ESM Loader 隔离 + 轻量 Fake DOM + 自动清理
// ===========================================================================

const HARNESS_ASSET_ROOT = resolve(import.meta.dirname, "../../assets/harness");
const moduleExportNamesCache = new Map();
const noop = () => {};
const asyncNoop = async () => {};
const activeCleanups = [];

function registerCleanup(fn) {
  if (typeof fn === "function") activeCleanups.push(fn);
  return fn;
}

afterEach(async () => {
  while (activeCleanups.length) {
    const fn = activeCleanups.pop();
    try { await fn(); } catch {}
  }
});

function deferred() {
  let resolveFn, rejectFn;
  const promise = new Promise((res, rej) => { resolveFn = res; rejectFn = rej; });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function settle() {
  return new Promise(res => setImmediate(res));
}

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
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
        readMainComposerState: () => ({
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
          stopping: false,
        }),
        readMainSessionState: () => ({
          selectedId: null,
          creating: false,
          selectionVersion: 1,
          queueVersion: 1,
          thread: null,
          turns: new Map(),
          transcriptEvents: new Map(),
          itemVersions: new Map(),
          turnVersions: new Map(),
          turnFieldVersions: new Map(),
          partialItems: new Set(),
        }),
        refitAllPaneMenus: noop,
        refitAllSidePaneMenus: noop,
        registerConversationPane: noop,
        registerMainConversationPane: noop,
        setFocusedConversationPane: noop,
        unregisterConversationPane: noop,
      };
    case "core/stores.js":
      return {
        recoveryStore: {
          activate: asyncNoop,
          list: async () => [],
          put: asyncNoop,
          remove: asyncNoop,
          clear: asyncNoop,
        },
        readCache: {
          activate: asyncNoop,
          list: async () => [],
          put: asyncNoop,
          remove: asyncNoop,
          clear: asyncNoop,
        },
        transcriptCache: {
          activate: asyncNoop,
          list: async () => [],
          put: asyncNoop,
          remove: asyncNoop,
          clear: asyncNoop,
        },
      };
    default:
      return {};
  }
}

// 仅对显式传入 mocks 的边界模块补齐未列出的命名导出，避免链接期 SyntaxError；未列入 mocks 的模块一律走真实 ESM 加载。
function prepareExplicitMocks(mocks) {
  const result = {};
  for (const [spec, value] of Object.entries(mocks || {})) {
    const normalized = String(spec || "").replace(/^\/+/, "");
    result[spec] = mergeMockWithDefaults(getBoundaryMockDefaults(normalized), value);
  }
  return result;
}

function createHarnessModuleLoader({ mocks = {}, globals = {}, ...rest } = {}) {
  const preparedMocks = prepareExplicitMocks(mocks);
  const mockEntries = Object.entries(preparedMocks);
  const rawLoader = rawCreateHarnessModuleLoader({
    ...rest,
    mocks: preparedMocks,
    globals,
  });
  let padPromise = null;
  const ensurePadded = () => {
    if (!padPromise) {
      padPromise = (async () => {
        for (const [spec, merged] of mockEntries) {
          if (!merged || typeof merged !== "object" || Array.isArray(merged)) continue;
          const normalized = String(spec || "").replace(/^\/+/, "");
          for (const name of await probeModuleExportNames(normalized)) {
            if (!Object.prototype.hasOwnProperty.call(merged, name)) {
              merged[name] = noop;
            }
          }
        }
      })();
    }
    return padPromise;
  };
  const wrapped = {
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
  registerCleanup(() => wrapped.dispose());
  return wrapped;
}

async function withHarnessMocks(mocks, fn, options = {}) {
  const loader = createHarnessModuleLoader({ ...options, mocks });
  try {
    return await fn(loader);
  } finally {
    loader.dispose();
  }
}

class FakeNode {
  constructor(tag = "div", className = "", text = "") {
    this.nodeType = 1;
    this.tagName = String(tag || "div").toUpperCase();
    this.tag = String(tag || "div").toLowerCase();
    this.className = String(className || "");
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
    this._text = text == null ? "" : String(text);
  }
  get text() { return this._text; }
  set text(v) { this.textContent = v; }
  get textContent() {
    return this._text + (this.children.length ? this.children.map(c => c?.textContent ?? "").join("") : "");
  }
  set textContent(v) {
    this.children = [];
    this._text = v == null ? "" : String(v);
  }
  get childNodes() { return this.children; }
  get firstChild() { return this.children[0] || null; }
  get firstElementChild() { return this.children.find(c => c && c.nodeType === 1) || null; }
  get childElementCount() { return this.children.filter(c => c && c.nodeType === 1).length; }
  get ownerDocument() { return globalThis.document; }
  get classList() {
    const n = this;
    return {
      add(...ls) {
        const s = new Set(n.className.split(/\s+/).filter(Boolean));
        for (const item of ls) {
          for (const part of String(item || "").split(/\s+/).filter(Boolean)) s.add(part);
        }
        n.className = [...s].join(" ");
      },
      remove(...ls) {
        const s = new Set(n.className.split(/\s+/).filter(Boolean));
        for (const item of ls) s.delete(item);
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
      const node = typeof item === "string" || typeof item === "number"
        ? { nodeType: 3, textContent: String(item), parentNode: this, parentElement: this }
        : item;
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
      const node = typeof item === "string" || typeof item === "number"
        ? { nodeType: 3, textContent: String(item), parentNode: this, parentElement: this }
        : item;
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
  before(...items) {
    const p = this.parentNode || this.parent;
    if (!p || !Array.isArray(p.children)) return;
    let idx = p.children.indexOf(this);
    if (idx < 0) return;
    for (const item of items) {
      if (item == null || item === false) continue;
      const node = typeof item === "string" || typeof item === "number"
        ? { nodeType: 3, textContent: String(item) }
        : item;
      if (node.parentNode && Array.isArray(node.parentNode.children)) {
        const oldIdx = node.parentNode.children.indexOf(node);
        if (oldIdx >= 0) {
          node.parentNode.children.splice(oldIdx, 1);
          if (node.parentNode === p && oldIdx < idx) idx -= 1;
        }
      }
      node.parentNode = p;
      node.parentElement = p;
      node.parent = p;
      p.children.splice(idx++, 0, node);
    }
  }
  after(...items) {
    const p = this.parentNode || this.parent;
    if (!p || !Array.isArray(p.children)) return;
    let idx = p.children.indexOf(this);
    if (idx < 0) return;
    for (const item of items) {
      if (item == null || item === false) continue;
      const node = typeof item === "string" || typeof item === "number"
        ? { nodeType: 3, textContent: String(item) }
        : item;
      if (node.parentNode && Array.isArray(node.parentNode.children)) {
        const oldIdx = node.parentNode.children.indexOf(node);
        if (oldIdx >= 0) {
          node.parentNode.children.splice(oldIdx, 1);
          if (node.parentNode === p && oldIdx <= idx) idx -= 1;
        }
      }
      node.parentNode = p;
      node.parentElement = p;
      node.parent = p;
      p.children.splice(++idx, 0, node);
    }
  }
  replaceWith(...items) {
    const p = this.parentNode || this.parent;
    if (!p || !Array.isArray(p.children)) return;
    const idx = p.children.indexOf(this);
    if (idx < 0) return;
    const nodes = items.filter(i => i != null && i !== false).map(i =>
      typeof i === "string" || typeof i === "number" ? { nodeType: 3, textContent: String(i) } : i);
    for (const n of nodes) {
      n.parentNode = p;
      n.parentElement = p;
      n.parent = p;
    }
    p.children.splice(idx, 1, ...nodes);
    this.parentNode = null;
    this.parentElement = null;
    this.parent = null;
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
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === "id") this.id = String(v);
    if (k === "title") this.title = String(v);
  }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
  hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k); }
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
  click(eventOverride = null) {
    const ev = eventOverride || { target: this, currentTarget: this, preventDefault: noop, stopPropagation: noop };
    const result = this.onclick?.(ev);
    for (const fn of this.listeners.get("click") || []) fn(ev);
    return result;
  }
  focus() { if (globalThis.document) globalThis.document.activeElement = this; }
  blur() {}
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  contains(target) {
    if (target === this) return true;
    return this.children.some(c => c && typeof c.contains === "function" && c.contains(target));
  }
  matches(selector) {
    return String(selector || "").split(",").some(rawPart => {
      const part = rawPart.trim().replace(/^:scope\s*>\s*/, "");
      if (!part) return false;
      const idMatch = part.match(/#([a-zA-Z0-9_-]+)/);
      if (idMatch && this.id !== idMatch[1]) return false;
      const tagMatch = part.match(/^([a-z][a-z0-9-]*)/i);
      if (tagMatch && this.tag !== tagMatch[1].toLowerCase()) return false;
      const classMatches = part.match(/\.[a-zA-Z0-9_-]+/g) || [];
      for (const cls of classMatches) {
        if (!this.classList.contains(cls.slice(1))) return false;
      }
      if (part.includes("[open]") && !this.open) return false;
      const attrMatches = [...part.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)];
      for (const [, name, expected] of attrMatches) {
        if (name === "open" && expected === undefined) continue;
        if (expected === undefined) {
          if (!this.hasAttribute(name)) return false;
        } else if (this.getAttribute(name) !== expected) {
          return false;
        }
      }
      return true;
    });
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (typeof cur.matches === "function" && cur.matches(sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  getBoundingClientRect() { return { left: 0, top: 0, right: 120, bottom: 32, width: 120, height: 32 }; }
  querySelectorAll(sel) {
    const trimmed = String(sel || "").trim();
    if (trimmed.startsWith(":scope >")) {
      const childSel = trimmed.replace(/^:scope\s*>\s*/, "");
      return this.children.filter(c => c && c.nodeType === 1 && c.matches(childSel));
    }
    const out = [];
    const walk = node => {
      for (const c of node.children || []) {
        if (c && c.nodeType === 1 && c.matches(trimmed)) out.push(c);
        if (c && c.children) walk(c);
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
  if (typeof action === "function") {
    n.onclick = action;
    n.action = action;
  }
  return n;
};
const makeIcon = name => Object.assign(makeEl("svg", name), { dataset: { icon: name } });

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
    getElementById: id => body.querySelector(`#${id}`),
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
    getSelection: () => null,
    ...(overrides.window || {}),
  };
  const loc = overrides.location || {
    origin: "http://127.0.0.1:45222",
    href: "http://127.0.0.1:45222/",
    pathname: "/",
    search: "",
    hash: "",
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
    navigator: { onLine: true, platform: "Win32", userAgent: "Windows", ...(overrides.navigator || {}) },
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

// ===========================================================================
// Group 1 Harness：真实 features/goal/status.js + features/goal/state.js
// ===========================================================================

async function createGoalControlHarness({ status = "active", readOnly = false } = {}) {
  const disk = createMemoryStorage();
  const calls = [];
  const notices = [];
  const globals = createBaseBrowserGlobals({ sessionStorage: disk });
  const goalArea = makeEl("section", "goal-area");
  globals.document.body.append(goalArea);

  const initialGoal = {
    objective: "手机目标操作回归",
    status,
    createdAt: 100,
    updatedAt: 110,
    tokenBudget: 8000,
    tokensUsed: 1200,
    timeUsedSeconds: 60,
  };
  const mainState = {
    selectedId: "main",
    creating: false,
    selectionVersion: 1,
    queueVersion: 1,
    thread: { id: "main", goal: initialGoal, messages: ["保留原会话消息"] },
  };
  let controller = null;
  let confirmImpl = async () => true;
  let respondImpl = (_path, payload, receiptId) => ({
    requestId: receiptId,
    state: "completed",
    result: {
      threadId: "main",
      goal: payload.operation === "delete"
        ? null
        : {
            ...initialGoal,
            objective: payload.objective,
            status: payload.operation === "pause"
              ? "paused"
              : payload.operation === "resume"
                ? "active"
                : payload.expectedStatus,
          },
    },
  });

  const mainPane = {
    id: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    threadId: "main",
    capabilities: { fullGoalControls: true },
    state: mainState,
    applyGoalUpdate(updated) {
      mainState.thread.goal = updated;
    },
    reloadThread: asyncNoop,
  };

  const { operationErrorState, receiptResultState } = await getApiPureHelpers();
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "features/api.js": {
        api: async (path, payload, receiptId) => {
          calls.push({ path, payload, receiptId });
          return respondImpl(path, payload, receiptId);
        },
        operationErrorState,
        receiptResultState,
      },
      "ui/dialog.js": {
        confirmAction: (...args) => confirmImpl(...args),
        createModalDialog: opts => {
          const dialog = makeEl("dialog", opts.className || "");
          dialog.id = opts.id || "";
          dialog.open = false;
          const title = makeEl("h2", "", opts.title || "");
          const body = makeEl("div", opts.bodyClassName || "");
          const foot = makeEl("div", opts.footClassName || "");
          dialog.append(title, body, foot);
          dialog.close = () => {
            dialog.open = false;
            dialog.remove();
          };
          return {
            dialog,
            title,
            body,
            foot,
            open() {
              dialog.open = true;
              dialog.isConnected = true;
              if (!globals.document.body.contains(dialog)) globals.document.body.append(dialog);
            },
          };
        },
      },
      "ui/dom.js": {
        $: (sel, r) => (r ? r.querySelector(sel) : globals.document.body.querySelector(sel)),
        element: makeEl,
        button: makeBtn,
      },
      "ui/button.js": {
        createButton: ({ label = "", accessibleLabel = "", onClick, disabled = false }) => {
          const b = makeBtn(label, accessibleLabel, onClick);
          b.disabled = Boolean(disabled);
          return b;
        },
      },
      "ui/input.js": {
        createTextarea: ({ id = "", value = "", className = "", ariaLabel = "" }) => {
          const t = makeEl("textarea", className);
          t.id = id;
          t.value = value;
          if (ariaLabel) t.setAttribute("aria-label", ariaLabel);
          return t;
        },
      },
      "ui/icons.js": { icon: makeIcon },
      "ui/notice.js": { notice: text => notices.push(text) },
      "core/util.js": { randomId: () => `goal-${calls.length}` },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getConversationPanesForThread: id => (id === "main" ? [mainPane] : []),
        getMainPaneComposer: () => ({ renderGoalStatus: () => controller?.render() }),
        getMainPaneRef: key => (key === "goalArea" ? goalArea : null),
        canMainPaneTakeFocus: () => false,
        notifySidePanesReceiptChanged: noop,
      },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => mainState.thread,
      },
    },
  });

  const [coreStateMod, actionsMod, goalStateMod, goalStatusMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/goal/state.js"),
    loader.importModule("features/goal/status.js"),
  ]);

  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "device-a" }, readOnly });
  actionsMod.registerActions({ reloadThread: asyncNoop });

  controller = goalStatusMod.createGoalStatusController({
    root: goalArea,
    pane: mainPane,
    capabilities: { fullGoalControls: true },
    getThreadId: () => mainState.selectedId,
    isReadOnly: () => readOnly,
    activeThread: () => mainState.thread,
    reloadThread: asyncNoop,
  });
  registerCleanup(() => {
    controller.dispose();
    goalStateMod.setGoalEditPollTimerFor("main", null);
    goalStateMod.stopGoalLiveTimer();
  });
  controller.render();

  const waitGoalAction = async () => {
    await settle();
    const inflight = goalStateMod.goalEditReceiptRequestFor("main");
    if (inflight) await inflight.catch(() => {});
    await settle();
  };

  return {
    goalArea,
    mainState,
    thread: mainState.thread,
    calls,
    notices,
    disk,
    controller,
    goalStateMod,
    pending: () => goalStateMod.goalEditPendingFor("main"),
    setRespond: fn => { respondImpl = fn; },
    setConfirm: fn => { confirmImpl = fn; },
    async clickToggle() {
      controller.render();
      const buttons = goalArea.querySelectorAll(".goal-action-button");
      const toggle = buttons.find(b => !b.classList.contains("goal-delete-button"));
      assert.ok(toggle, "应渲染目标暂停/恢复按钮");
      toggle.onclick?.();
      await waitGoalAction();
    },
    async clickDelete() {
      controller.render();
      const del = goalArea.querySelector(".goal-delete-button");
      assert.ok(del, "应渲染删除目标按钮");
      del.onclick?.();
      await waitGoalAction();
    },
    async openEditDialogAndSave(nextObjective) {
      controller.render();
      const editBtn = goalArea.querySelector(".goal-edit-button");
      assert.ok(editBtn, "应渲染编辑目标按钮");
      editBtn.onclick?.();
      await settle();
      const dialog = globals.document.body.querySelector("#goal-edit-dialog");
      assert.ok(dialog && dialog.open, "应打开目标编辑弹窗");
      const input = dialog.querySelector("#goal-edit-input");
      input.value = nextObjective;
      input.oninput?.();
      const saveBtn = dialog.querySelector('button[aria-label="保存目标内容"]');
      assert.ok(saveBtn, "应渲染保存目标按钮");
      saveBtn.onclick?.();
      await waitGoalAction();
    },
    async clickCheckReceipt() {
      controller.render();
      const editBtn = goalArea.querySelector(".goal-edit-button");
      assert.ok(editBtn, "应渲染核对回执入口按钮");
      editBtn.onclick?.();
      await settle();
      const dialog = globals.document.body.querySelector("#goal-edit-dialog");
      assert.ok(dialog && dialog.open, "应打开目标核对弹窗");
      const checkBtn = dialog.querySelector('button[aria-label="只查询目标操作回执，不会重复提交"]');
      assert.ok(checkBtn, "应渲染查回执按钮");
      checkBtn.onclick?.();
      await waitGoalAction();
    },
  };
}

// ===========================================================================
// Group 3 Harness：真实 features/queue/queue.js + queue/state.js + compaction.js
// ===========================================================================

async function createQueueDeliveryHarness(initialMessages, { realQueuedEdit = false } = {}) {
  const globals = createBaseBrowserGlobals();
  const root = makeEl("section", "queued-area");
  root.id = "queued-area";
  globals.document.body.append(root);

  const notices = [];
  const mutateCalls = [];
  let popupOpenCalls = 0;
  let popupCloseCalls = 0;
  let scheduleReloadCount = 0;
  const popupState = { trigger: null };
  let mutateImpl = async (action, payload, options) => {
    mutateCalls.push({ action, payload: { ...payload }, reliable: options?.reliable });
    return { ok: true, queuedMessages: mainState.thread.queuedMessages, queuedEdits: [] };
  };

  const mainState = {
    selectedId: "main",
    creating: false,
    selectionVersion: 1,
    queueVersion: 1,
    thread: { id: "main", queuedMessages: initialMessages },
  };
  const mainPane = {
    id: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    threadId: "main",
    state: mainState,
    applyQueueSnapshot(messages) {
      mainState.thread.queuedMessages = messages;
      return true;
    },
    reloadQueue: asyncNoop,
  };

  const mocks = {
    "ui/dom.js": {
      $: (sel, r) => (r ? r.querySelector(sel) : sel === "#queued-area" ? root : globals.document.body.querySelector(sel)),
      element: makeEl,
      button: makeBtn,
    },
    "ui/icons.js": { icon: makeIcon },
    "ui/notice.js": { notice: msg => notices.push(msg) },
    "ui/popup.js": {
      activePopup: popupState,
      openPopup: () => { popupOpenCalls += 1; },
      closePopup: () => { popupCloseCalls += 1; popupState.trigger = null; },
      togglePopup: noop,
    },
    "attachments.js": { renderQueuedMessageAttachments: () => null },
    "diagnostics.js": { recordDiagnostic: noop },
    "platform.js": { performAndroidHapticFeedback: noop },
    "features/conversation/event-sync.js": {
      scheduleReload: () => { scheduleReloadCount += 1; },
    },
    "features/conversation/live-store.js": { getLiveThreadStore: () => null },
    "features/composer/send-timing.js": { beginSendTiming: noop, observeSendTimingQueue: noop },
    "features/session/thread-cache.js": { currentThreadDisplay: () => mainState.thread },
    "features/session/instances.js": {
      activeInstanceId: () => "codex:local",
      conversationInstanceId: () => "codex:local",
      sessionInstanceEnabled: () => true,
    },
    "features/sidebar/list-state.js": { applySidebarThreadQueue: noop },
    "features/messages/message-edit.js": { editingMessage: null },
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      getMainConversationPane: () => mainPane,
      getConversationPanesForThread: id => (id === "main" ? [mainPane] : []),
      getMainPaneRef: key => (key === "queuedArea" ? root : null),
    },
  };
  if (!realQueuedEdit) {
    mocks["features/queue/queued-edit.js"] = {
      beginQueuedMessageEdit: asyncNoop,
      finishQueuedMessageEdit: noop,
    };
  }

  const loader = createHarnessModuleLoader({ globals, mocks });
  const modules = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/queue/queue.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/conversation/compaction.js"),
    ...(realQueuedEdit ? [loader.importModule("features/queue/queued-edit.js")] : []),
  ]);
  const [coreStateMod, actionsMod, queueStateMod, queueMod, pendingStateMod, compactionMod, queuedEditMod] = modules;

  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "dev-1" }, capabilities: {} });
  actionsMod.registerActions({
    mutate: (action, payload, options) => mutateImpl(action, payload, options),
    renderQueueArea: () => queueMod.renderQueueArea(root),
    updateComposer: noop,
    closeComposerMenus: noop,
    reloadThread: asyncNoop,
    renderMessages: noop,
    renderSidebar: noop,
  });

  function renderQueue(messages = mainState.thread.queuedMessages) {
    mainState.thread.queuedMessages = messages;
    delete root.dataset.queueSignature;
    queueMod.renderQueueArea(root);
    return root.children[0] || null;
  }

  return {
    root,
    mainState,
    thread: mainState.thread,
    notices,
    mutateCalls,
    coreStateMod,
    queueStateMod,
    queueMod,
    pendingStateMod,
    compactionMod,
    queuedEditMod,
    renderQueue,
    setMutate: fn => { mutateImpl = fn; },
    setActivePopup: val => { popupState.trigger = val?.trigger ?? null; },
    getPopupOpenCalls: () => popupOpenCalls,
    getPopupCloseCalls: () => popupCloseCalls,
    getScheduleReloadCount: () => scheduleReloadCount,
  };
}

// ===========================================================================
// Group 5 Harness：真实 features/composer/drafts.js / queued-edit.js / receipt-context.js
// ===========================================================================

async function createDraftOwnerHarness() {
  const globals = createBaseBrowserGlobals();
  const prompt = makeEl("textarea");
  const diskWrites = [];
  const mainState = {
    selectedId: null,
    creating: false,
    selectionVersion: 1,
    queueVersion: 1,
    thread: null,
  };
  let currentDraft = {
    text: "",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
  };

  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
      "ui/notice.js": { notice: noop },
      "core/stores.js": {
        recoveryStore: {
          activate: asyncNoop,
          list: async () => [],
          put: async (_scope, records) => { diskWrites.push({ op: "put", records }); },
          remove: async (_scope, kind, key) => { diskWrites.push({ op: "remove", kind, key }); },
          clear: asyncNoop,
        },
      },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        readMainComposerState: () => ({
          selectedSkills: currentDraft.skills,
          selectedFileMentions: currentDraft.fileMentions,
          selectedInlineQuotes: currentDraft.inlineQuotes,
          quotedReferences: currentDraft.quotes,
          selectedGoal: currentDraft.goalMode,
          selectedScheduledAt: currentDraft.scheduledAtMs,
          selectedModel: "",
          selectedEffort: "",
        }),
        getMainPaneRef: key => (key === "prompt" ? prompt : null),
        getMainPaneAttachments: () => ({ snapshot: () => currentDraft.attachments }),
        getMainPaneComposer: () => null,
      },
      "features/composer/prompt-editor.js": {
        sameSkills: (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []),
        serializeComposerPromptParts: text => ({ prompt: String(text || ""), inlineQuotesWithRanges: [] }),
        syncSelectedSkillsFromPrompt: noop,
      },
      "features/session/thread-cache.js": { threadEphemeralState: () => false },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
    },
  });

  const [coreStateMod, draftsMod, queueStateMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/queue/state.js"),
  ]);

  coreStateMod.setSession({ device: { id: "dev-draft", createdAtMs: 1 }, capabilities: {} });
  draftsMod.setRecoveryScope('["dev-draft",1]');

  draftsMod.storeDraft(draftsMod.NEW_DRAFT_KEY, {
    text: "尚未发送的新会话草稿\n保留第二行",
    skills: [{ name: "只读检查", path: "/test/skill" }],
    fileMentions: [],
    inlineQuotes: [],
    attachments: [{ kind: "inline", name: "test.png", dataUrl: "data:image/png;base64,dGVzdA==" }],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
  });
  draftsMod.storeDraft("owned-thread", {
    text: "会话自身草稿",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
  });
  await settle();
  diskWrites.length = 0;

  return {
    globals,
    prompt,
    mainState,
    diskWrites,
    draftsMod,
    queueStateMod,
    setCurrentDraft(next) {
      currentDraft = {
        text: "",
        skills: [],
        fileMentions: [],
        inlineQuotes: [],
        attachments: [],
        quotes: [],
        goalMode: null,
        scheduledAtMs: null,
        ...next,
      };
      prompt.value = currentDraft.text;
    },
  };
}

async function createQueuedEditPersistenceHarness() {
  const persisted = [];
  const draftDiskWrites = [];
  const syncSkillCalls = [];
  const disk = createMemoryStorage();
  const origSetItem = disk.setItem.bind(disk);
  disk.setItem = (key, value) => {
    persisted.push({ key, value });
    origSetItem(key, value);
  };
  disk.removeItem = () => assert.fail("仍有队列编辑时不能删除其存储");

  const globals = createBaseBrowserGlobals({ sessionStorage: disk });
  const host = makeEl("div");
  globals.document.body.append(host);

  const attachmentsList = [{ name: "保留的图片.png", kind: "inline" }];
  const edit = {
    threadId: "owned-thread",
    editId: "owned-edit",
    state: "editing",
    deviceId: "device-a",
    message: { id: "queued-a" },
    text: "原始消息",
    attachments: [],
  };
  const mainState = {
    selectedId: edit.threadId,
    creating: false,
    selectionVersion: 1,
    queueVersion: 1,
    thread: { id: edit.threadId, backend: "codex" },
    turns: new Map(),
    lifecycle: "ready",
  };

  let promptEl = null;
  let composerStateRef = null;
  const pane = {
    id: "main",
    mode: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    root: host,
    threadId: edit.threadId,
    bindingEpoch: 1,
    capabilities: { allowCreating: true, writable: true, queuedEdit: true, allowEdit: true, fixedThread: false },
    state: mainState,
    isActiveThread: () => false,
    syncTabState: noop,
    updateScrollControl: noop,
    scheduleMessages: noop,
    reloadThread: asyncNoop,
    callbacks: {},
  };

  let syncSkillImpl = () => { syncSkillCalls.push("sync"); };

  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { $: (sel, r) => (r ? r.querySelector(sel) : globals.document.body.querySelector(sel)), element: makeEl, button: makeBtn },
      "ui/icons.js": { icon: makeIcon },
      "ui/notice.js": { notice: noop },
      "ui/button.js": { createButton: ({ label = "", accessibleLabel = "", onClick }) => makeBtn(label, accessibleLabel, onClick) },
      "ui/dialog.js": { confirmAction: async () => true, createModalDialog: noop },
      "ui/tooltip.js": { composerTooltips: { update: noop, close: noop, reposition: noop } },
      "core/stores.js": {
        recoveryStore: {
          activate: asyncNoop,
          list: async () => [],
          put: async (_scope, records) => {
            for (const rec of records) if (rec.kind === "draft") draftDiskWrites.push(rec);
          },
          remove: async (_scope, kind, key) => {
            if (kind === "draft") draftDiskWrites.push({ remove: key });
          },
          clear: asyncNoop,
        },
      },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        readMainComposerState: () => composerStateRef || {
          selectedSkills: [],
          selectedFileMentions: [],
          selectedInlineQuotes: [],
          quotedReferences: [],
          selectedGoal: null,
          selectedScheduledAt: null,
          selectedModel: "",
          selectedEffort: "",
        },
        getMainConversationPane: () => pane,
        getMainPaneRef: key => (key === "prompt" ? promptEl : null),
        getMainPaneAttachments: () => ({ snapshot: () => structuredClone(attachmentsList), isLoading: () => false }),
        canPaneTakeFocus: () => false,
        canMainPaneTakeFocus: () => false,
        setFocusedConversationPane: noop,
      },
      "attachments.js": {
        LONG_PASTE_TEXT_THRESHOLD: 2000,
        createComposerAttachmentsController: () => ({
          root: makeEl("div", "attachments-area"),
          hasAttachments: () => attachmentsList.length > 0,
          localInputsPayload: () => [],
          imagesPayload: () => [],
          snapshot: () => structuredClone(attachmentsList),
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
          setAttachments: noop,
          dispose: noop,
        }),
      },
      "features/composer/prompt-editor.js": {
        composerPrompt: text => text,
        configurePromptEditor: noop,
        focusPromptEditor: noop,
        getPromptPmView: () => null,
        installPromptEditor: noop,
        promptPlainText: el => el?._promptText ?? "",
        promptSelection: () => ({ start: 0, end: 0 }),
        resizeEditorInput: noop,
        sameSkills: (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []),
        serializeComposerPromptParts: text => ({ prompt: String(text || ""), skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
        serializePromptSelectionForClipboard: () => null,
        setPromptSelection: noop,
        syncPromptContent: (el, val) => { if (el) el._promptText = String(val ?? ""); },
        syncSelectedSkillsFromPrompt: el => syncSkillImpl(el),
        writePromptContent: (el, val) => { if (el) el._promptText = String(val ?? ""); },
      },
      "features/composer/session-aux-controller.js": {
        createSessionAuxController: () => new Proxy({ dispose: noop, isScheduledLoaded: () => true }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/composer/session-menu-controller.js": {
        createSessionMenuController: () => new Proxy({ dispose: noop }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/composer/claude-usage.js": { syncClaudeUsage: noop, resetClaudeUsage: noop },
      "features/composer/composer-menus.js": { fitApprovalArea: noop },
      "features/quotes/render.js": { renderQuoteChipStrip: noop, renderComposerQuotesBar: noop },
      "features/composer/selected-skills.js": { renderSelectedSkills: noop },
      "features/session/thread-cache.js": { currentThreadDisplay: () => mainState.thread, threadEphemeralState: () => false },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
    },
  });

  const [coreStateMod, actionsMod, queueStateMod, draftsMod, composerMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/composer/session-composer.js"),
  ]);

  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "device-a" }, capabilities: {} });
  actionsMod.registerActions({ updateComposer: noop, mutate: async () => ({}) });

  queueStateMod.queuedEdits.set(edit.threadId, edit);
  queueStateMod.setEditingQueuedMessage(edit);

  const composer = composerMod.createSessionComposer(pane, pane.capabilities, {
    mountTarget: host,
    deferInitialUpdate: true,
    semanticIds: true,
  });
  registerCleanup(() => composer.dispose());

  promptEl = composer.refs.prompt;
  composerStateRef = composer.state;
  promptEl.value = "修改后的队列消息 ";

  return {
    composer,
    prompt: promptEl,
    edit,
    attachments: attachmentsList,
    persisted,
    draftWrites: draftDiskWrites,
    draftsMod,
    syncSkillCalls,
    setSyncSkills: fn => { syncSkillImpl = fn; },
  };
}

// ===========================================================================
// Group 6 Harness：真实 SessionComposer + SessionSendController + Compaction
// ===========================================================================

async function createComposerFeedbackHarness({ editingQueued = true } = {}) {
  const globals = createBaseBrowserGlobals();
  const host = makeEl("div");
  globals.document.body.append(host);

  const submissions = [];
  const notices = [];
  let activeThreadFlag = false;
  let hasAttachmentsFlag = false;
  let attachmentsDisabled = false;
  let threadReadOnlyFlag = false;
  let claudeNativeQueueFlag = true;
  let reloadThreadImpl = asyncNoop;
  let scheduleMessagesImpl = noop;
  let mutateImpl = async (action, payload) => {
    submissions.push({ action, payload });
    return { ok: true };
  };

  const edit = {
    threadId: "owned-thread",
    editId: "owned-edit",
    deviceId: "device-a",
    state: "editing",
    message: { id: "queued-a" },
    text: "修改后的队列消息 ",
    attachments: [],
  };

  const mainState = {
    selectedId: "owned-thread",
    creating: false,
    selectionVersion: 1,
    queueVersion: 1,
    thread: { id: "owned-thread", backend: "codex", serviceSide: true, ephemeral: true },
    turns: new Map(),
    lifecycle: "ready",
  };

  let promptEl = null;
  let composerStateRef = null;
  const pane = {
    id: "main",
    mode: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    root: host,
    get threadId() { return mainState.selectedId; },
    get bindingEpoch() { return mainState.selectionVersion; },
    streamKeyPrefix: "",
    capabilities: {
      allowCreating: true,
      writable: true,
      queuedEdit: true,
      allowEdit: true,
      fixedThread: false,
      promptPlaceholder: "给 Codex 发送消息，输入 / 选择命令或 Skill…",
    },
    state: mainState,
    isActiveThread: () => activeThreadFlag,
    syncTabState: noop,
    updateScrollControl: noop,
    scheduleMessages: () => scheduleMessagesImpl(),
    reloadThread: () => reloadThreadImpl(),
    callbacks: {},
  };

  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": {
        $: (sel, r) => (r ? r.querySelector(sel) : globals.document.body.querySelector(sel)),
        element: makeEl,
        button: makeBtn,
      },
      "ui/icons.js": { icon: makeIcon },
      "ui/notice.js": { notice: (...args) => notices.push(args) },
      "ui/button.js": { createButton: ({ label = "", accessibleLabel = "", onClick }) => makeBtn(label, accessibleLabel, onClick) },
      "ui/dialog.js": { confirmAction: async () => true, createModalDialog: noop },
      "ui/tooltip.js": { composerTooltips: { update: noop, close: noop, reposition: noop } },
      "platform.js": { isAndroidContainer: () => false },
      "diagnostics.js": { recordDiagnostic: noop },
      "features/conversation/stream-pacer.js": { flushStreamPacer: noop },
      "features/session/capabilities.js": {
        activeBackend: () => mainState.thread?.backend || "codex",
        backendCapability: () => true,
        backendConnected: () => coreStateModRef?.connected ?? true,
        claudeNativeQueue: () => claudeNativeQueueFlag,
        conversationBackend: t => t?.backend || mainState.thread?.backend || "codex",
        isActiveThread: () => activeThreadFlag,
        isAntigravity: () => mainState.thread?.backend === "antigravity",
        isClaude: () => mainState.thread?.backend === "claude",
        privateInputScope: s => s?.device?.id || "device-a",
        queueCapability: () => true,
        threadOwnedElsewhere: () => false,
        threadReadOnly: () => threadReadOnlyFlag,
        threadReadOnlyMessage: () => "当前为只读访问",
      },
      "features/session/instances.js": {
        activeInstanceId: () => `${mainState.thread?.backend || "codex"}:local`,
        conversationInstanceId: () => `${mainState.thread?.backend || "codex"}:local`,
        sessionInstanceEnabled: () => true,
        newChatBackendOptions: () => [],
      },
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => true,
        claudeCommandSupported: () => true,
      },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => mainState.thread,
        threadEphemeralState: () => false,
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/composer/prompt-editor.js": {
        composerPrompt: text => String(text ?? ""),
        configurePromptEditor: noop,
        focusPromptEditor: noop,
        getPromptPmView: () => null,
        installPromptEditor: noop,
        promptPlainText: el => el?._promptText ?? "",
        promptSelection: () => ({ start: 0, end: 0 }),
        resizeEditorInput: noop,
        sameSkills: (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []),
        serializeComposerPromptParts: text => ({ prompt: String(text || ""), skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
        serializePromptSelectionForClipboard: () => null,
        setPromptSelection: noop,
        syncPromptContent: (el, val) => { if (el) el._promptText = String(val ?? ""); },
        syncSelectedSkillsFromPrompt: noop,
        writePromptContent: (el, val) => { if (el) el._promptText = String(val ?? ""); },
      },
      "features/composer/session-aux-controller.js": {
        createSessionAuxController: () => new Proxy({ dispose: noop, isScheduledLoaded: () => true }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/composer/session-menu-controller.js": {
        createSessionMenuController: () => new Proxy({ dispose: noop }, { get: (t, p) => (p in t ? t[p] : noop) }),
      },
      "features/composer/claude-usage.js": { syncClaudeUsage: noop, resetClaudeUsage: noop },
      "features/composer/composer-menus.js": { fitApprovalArea: noop },
      "features/composer/selected-skills.js": { renderSelectedSkills: noop },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "今天 23:00" },
      "features/quotes/render.js": { renderQuoteChipStrip: noop, renderComposerQuotesBar: noop },
      "attachments.js": {
        LONG_PASTE_TEXT_THRESHOLD: 2000,
        createComposerAttachmentsController: () => ({
          root: makeEl("div", "attachments-area"),
          hasAttachments: () => hasAttachmentsFlag,
          localInputsPayload: () => [],
          imagesPayload: () => [],
          snapshot: () => [],
          isLoading: () => false,
          isConvertingStagedImages: () => false,
          stagedImageConversionNote: () => "",
          canInlineStagedImages: () => false,
          inlineStagedImages: asyncNoop,
          setDisabled: v => { attachmentsDisabled = Boolean(v); },
          canAddLocalInputs: () => true,
          canAddImages: () => true,
          chooseLocalInputs: asyncNoop,
          chooseImages: noop,
          clear: noop,
          restore: noop,
          setAttachments: noop,
          dispose: noop,
        }),
      },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        readMainComposerState: () => composerStateRef || {
          selectedSkills: [],
          selectedFileMentions: [],
          selectedInlineQuotes: [],
          quotedReferences: [],
          selectedGoal: null,
          selectedScheduledAt: null,
          selectedModel: "",
          selectedEffort: "",
          sending: false,
          stopping: false,
        },
        getMainConversationPane: () => pane,
        getMainPaneRef: key => (key === "prompt" ? promptEl : null),
        getMainPaneAttachments: () => ({ snapshot: () => [], isLoading: () => false }),
        canPaneTakeFocus: () => false,
        canMainPaneTakeFocus: () => false,
        setFocusedConversationPane: noop,
      },
    },
  });

  let coreStateModRef = null;
  const [
    coreStateMod,
    actionsMod,
    queueStateMod,
    pendingStateMod,
    compactionMod,
    optionsStateMod,
    composerMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/conversation/compaction.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/session-composer.js"),
  ]);
  coreStateModRef = coreStateMod;

  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "device-a" }, capabilities: {} });
  optionsStateMod.setModels([{ id: "gpt-5.4", model: "gpt-5.4", displayName: "GPT-5.4" }]);
  optionsStateMod.setModelsLoadedAt(Date.now());
  actionsMod.registerActions({
    mutate: (action, payload) => mutateImpl(action, payload),
    updateComposer: () => composer?.updateComposer(),
    reloadThread: () => reloadThreadImpl(),
    scheduleMessages: () => scheduleMessagesImpl(),
  });

  if (editingQueued) {
    queueStateMod.queuedEdits.set(edit.threadId, edit);
    queueStateMod.setEditingQueuedMessage(edit);
  }

  const composer = composerMod.createSessionComposer(pane, pane.capabilities, {
    mountTarget: host,
    deferInitialUpdate: true,
    semanticIds: true,
  });
  registerCleanup(() => composer.dispose());

  promptEl = composer.refs.prompt;
  composerStateRef = composer.state;
  promptEl.value = editingQueued ? edit.text : "";
  composer.updateComposer();

  return {
    composer,
    pane,
    mainState,
    prompt: promptEl,
    send: composer.refs.sendBtn,
    status: composer.refs.sendStatus,
    edit,
    submissions,
    notices,
    coreStateMod,
    queueStateMod,
    pendingStateMod,
    compactionMod,
    optionsStateMod,
    getAttachmentsDisabled: () => attachmentsDisabled,
    setActive: v => { activeThreadFlag = Boolean(v); },
    getActive: () => activeThreadFlag,
    setHasAttachments: v => { hasAttachmentsFlag = Boolean(v); },
    setReadOnly: v => { threadReadOnlyFlag = Boolean(v); },
    setClaudeNativeQueue: v => { claudeNativeQueueFlag = Boolean(v); },
    setMutate: fn => { mutateImpl = fn; },
    setReloadThread: fn => { reloadThreadImpl = fn; },
    setScheduleMessages: fn => { scheduleMessagesImpl = fn; },
  };
}

// ===========================================================================
// Group 7 Helper：真实 features/messages/item-presentation.js 压缩与事件渲染器
// ===========================================================================

async function createCompactionRenderer(composerTooltipsOverride = null) {
  const globals = createBaseBrowserGlobals();
  const tooltips = composerTooltipsOverride ? { update: noop, isOpen: () => false, close: noop, ...composerTooltipsOverride } : null;
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { element: makeEl, button: (text, label, action, cls) => { const b = makeBtn(text, label, action, cls); b.setAttribute("title", label); return b; } },
      "ui/icons.js": { icon: makeIcon },
      "ui/tooltip.js": { composerTooltips: tooltips },
      "ui/scroll-follow.js": { isElementLayoutVisible: () => true, markTrackedScrollersHiddenIn: noop, restoreTrackedScrollersIn: noop },
      "features/composer/options-state.js": { models: [] },
      "features/conversation/compaction.js": { compactionQueueSendReason: () => "" },
    },
  });
  const mod = await loader.importModule("features/messages/item-presentation.js");
  return mod.renderTranscriptEvent;
}

// ===========================================================================
// 全部 80 条测试用例（标题与顺序与 HEAD 100% 逐字一致）
// ===========================================================================

test("只读、预算受限和删除确认期间目标变化时不派发错误操作", async () => {
  const locked = await createGoalControlHarness({ readOnly: true });
  await locked.clickToggle();
  assert.equal(locked.calls.length, 0);

  const budget = await createGoalControlHarness({ status: "budgetLimited" });
  await budget.clickToggle();
  assert.equal(budget.calls.length, 0);

  const changed = await createGoalControlHarness();
  changed.setConfirm(async () => {
    changed.thread.goal = { ...changed.thread.goal, objective: "另一个目标", createdAt: 200 };
    return true;
  });
  await changed.clickDelete();
  assert.equal(changed.calls.length, 0);
  assert.equal(changed.thread.goal.objective, "另一个目标");
});


test("目标操作结果未知时只查原回执，不重复暂停或删除，不覆盖后来目标", async () => {
  const h = await createGoalControlHarness();
  const original = structuredClone(h.thread.goal);
  h.setRespond(() => ({ state: "unknown", result: { outcomeUnknown: true } }));
  await h.clickToggle();
  const receiptId = h.pending().id;
  await h.clickToggle();
  await h.clickDelete();
  assert.equal(h.calls.length, 1);

  h.thread.goal = { ...original, objective: "后来创建的目标", createdAt: 200 };
  h.setRespond(() => ({
    state: "completed",
    result: { threadId: "main", goal: { ...original, status: "paused" } },
  }));
  await h.clickCheckReceipt();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].path, `/api/receipts/${receiptId}`);
  assert.equal(h.pending(), null);
  assert.equal(h.thread.goal.objective, "后来创建的目标");
});


test("目标明确未提交的503解除回执锁，网关失败或显式未知仍保留原请求", async () => {
  for (const [failure, locked] of [
    [{ code: 503, notSubmitted: true }, false],
    [{ code: 409 }, false],
    [{ code: 502 }, true],
    [{ code: 409, outcomeUnknown: true }, true],
  ]) {
    const h = await createGoalControlHarness();
    h.setRespond(() => { throw Object.assign(new Error("原始失败原因"), failure); });
    await h.clickToggle();
    assert.equal(!!h.pending(), locked, JSON.stringify(failure));
    assert.deepEqual(h.notices, locked ? [] : ["原始失败原因"], "未知保留原恢复区，明确失败只通知原文");
    assert.equal(h.calls.length, 1);
  }
});


test("审批收到明确失败回执后不要求核对，503拒绝与409冲突保留原错误", async () => {
  const { operationErrorState, receiptResultState } = await getApiPureHelpers();
  for (const code of [409, 503]) {
    const request = { id: "approval", method: "item/commandExecution/requestApproval" };
    const notices = [];
    const globals = createBaseBrowserGlobals();
    const mainState = { selectedId: "main", thread: { id: "main", requests: [request] } };
    const loader = createHarnessModuleLoader({
      globals,
      mocks: {
        "features/api.js": { api: asyncNoop, operationErrorState, receiptResultState },
        "ui/notice.js": { notice: message => notices.push(message) },
        "core/pane-registry.js": {
          readMainSessionState: () => mainState,
          getConversationPanesForThread: () => [],
          notifySidePanesApprovalChanged: noop,
        },
        "features/session/capabilities.js": {
          approvalsAllowed: () => true,
          backendConnected: () => true,
          privateInputScope: () => "device",
          threadReadOnly: () => false,
        },
        "features/conversation/receipt-context.js": {
          receiptNotice: (_record, message) => notices.push(message),
        },
      },
    });
    const [coreStateMod, actionsMod, approvalStateMod, approvalReqMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("core/actions.js"),
      loader.importModule("features/approval-state.js"),
      loader.importModule("features/approval-requests.js"),
    ]);
    coreStateMod.setConnected(true);
    coreStateMod.setSession({ device: { id: "device" } });
    actionsMod.registerActions({
      renderApprovals: noop,
      renderSidebar: noop,
      reloadThread: asyncNoop,
      mutate: async () => { throw Object.assign(new Error("原生拒绝原文"), { approvalState: "failed", code }); },
    });
    await approvalReqMod.submitBlockingRequest("main", request, "approve", { decision: "accept" });
    assert.equal(approvalStateMod.approvalReplies.size, 0);
    assert.deepEqual(notices, ["原生拒绝原文"]);
  }
});


test("审批已接受后状态刷新失败，不得重新显示回执确认或清除之后的审批", async () => {
  const { operationErrorState, receiptResultState } = await getApiPureHelpers();
  const request = { id: "approval", method: "item/commandExecution/requestApproval" };
  const notices = [];
  const globals = createBaseBrowserGlobals();
  const mainState = { selectedId: "main", thread: { id: "main", requests: [request] } };
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "features/api.js": { api: asyncNoop, operationErrorState, receiptResultState },
      "ui/notice.js": { notice: message => notices.push(message) },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getConversationPanesForThread: () => [],
        notifySidePanesApprovalChanged: noop,
      },
      "features/session/capabilities.js": {
        approvalsAllowed: () => true,
        backendConnected: () => true,
        privateInputScope: () => "device",
        threadReadOnly: () => false,
      },
      "features/conversation/receipt-context.js": {
        receiptNotice: (_record, message) => notices.push(message),
      },
    },
  });
  const [coreStateMod, actionsMod, approvalStateMod, approvalReqMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/approval-state.js"),
    loader.importModule("features/approval-requests.js"),
  ]);
  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "device" } });
  actionsMod.registerActions({
    renderApprovals: noop,
    renderSidebar: noop,
    reloadThread: async () => { throw new Error("只读刷新失败"); },
    mutate: async () => ({ ok: true }),
  });
  await approvalReqMod.submitBlockingRequest("main", request, "approve", { decision: "accept" });
  const key = approvalStateMod.approvalReplyKey("main", request, "device");
  assert.equal(approvalStateMod.approvalReplies.get(key).state, "pending", "等原生快照同步，不变成送达未知");
  assert.deepEqual(notices, []);
});


test("原有目标正文编辑仍兼容没有operation的请求，不改变目标暂停状态", async () => {
  const h = await createGoalControlHarness({ status: "paused" });
  await h.openEditDialogAndSave("修改后的目标");
  assert.equal(h.calls.length, 1);
  assert.equal(Object.hasOwn(h.calls[0].payload, "operation"), false);
  assert.equal(h.thread.goal.objective, "修改后的目标");
  assert.equal(h.thread.goal.status, "paused");
});


test("排队压缩按操作展示，可删除和重排，执行中不能引导或编辑", async () => {
  const messages = [
    { id: "compact", action: "compact", text: "压缩上下文", submission: { status: "queued" } },
    { id: "ordinary", text: "普通消息", submission: { status: "queued" } },
  ];
  const h = await createQueueDeliveryHarness(messages);
  h.thread.status = "active";
  const row = h.renderQueue(messages).children[0];
  assert.equal(row.children.find(node => node.className === "queued-steer-button").disabled, true);
  const menu = row.children.find(node => node.className === "queued-menu-button");
  assert.equal(menu.menuOptions.length, 2);
  assert.equal(menu.menuOptions[0].value, "pause");
  assert.equal(menu.menuOptions[1].value, "remove");
  assert.equal(row.dataset.reorderable, "true");
  h.thread.status = "idle";
  assert.equal(h.renderQueue(messages).children[0].children
    .find(node => node.className === "queued-steer-button").disabled, false);
});


test("已接受的本地队列残留不算待执行，不提供引导、编辑或重排，保留明确移除入口", async () => {
  const messages = [
    {
      id: "consumed", clientUserMessageId: "client-a", createdAt: 1, text: "已接受的原消息",
      submission: { status: "queued" }, remoteDeliveryState: "accepted", remoteQueueSyncPending: true,
    },
    {
      id: "waiting", clientUserMessageId: "client-b", createdAt: 2, text: "尚未执行的消息",
      submission: { status: "queued" },
    },
  ];
  const h = await createQueueDeliveryHarness(messages);
  const queue = h.renderQueue(messages);
  assert.equal(queue.attributes["aria-label"], "原生消息队列，1 条待执行，1 条已发送待同步");
  const accepted = queue.children.find(row => row.dataset.messageId === "consumed");
  const status = accepted.children.find(node => node.className === "queued-steer-button");
  assert.equal(status.disabled, true);
  assert.equal(status.attributes["aria-label"], "消息已发送，队列记录待同步");
  const menu = accepted.children.find(node => node.className === "queued-menu-button");
  assert.equal(menu.disabled, false, "只限制受影响动作，保留用户显式移除记录");
  assert.equal(menu.menuOptions.find(option => option.label === "编辑消息").disabled, true);
  assert.equal(menu.menuOptions.find(option => option.value === "remove").label, "移除已发送记录");
  assert.equal(accepted.dataset.reorderable, "false");
  const waiting = queue.children.find(row => row.dataset.messageId === "waiting");
  assert.equal(waiting.children.find(node => node.className === "queued-steer-button").disabled, false);
  h.queueMod.applyQueuedSendResult("main", {
    threadId: "main", deliveryState: "accepted", queueSyncPending: true, queuedMessages: messages,
  }, 1);
  assert.deepEqual(h.notices, [], "已发送状态由队列条目展示，不额外弹出提示");
});


test("普通队列仍按待执行显示，保留引导、编辑、删除及排序", async () => {
  const messages = ["a", "b"].map((id, index) => ({
    id, clientUserMessageId: `client-${id}`, createdAt: index + 1, text: `待执行-${id}`,
    submission: { status: "queued" },
  }));
  const h = await createQueueDeliveryHarness(messages);
  const queue = h.renderQueue(messages);
  assert.equal(queue.attributes["aria-label"], "原生消息队列，2 条待执行");
  for (const row of queue.children) {
    assert.equal(row.dataset.reorderable, "true");
    assert.equal(row.children.find(node => node.className === "queued-steer-button").disabled, false);
    const menu = row.children.find(node => node.className === "queued-menu-button");
    assert.equal(menu.menuOptions.find(option => option.label === "编辑消息").disabled, false);
    assert.equal(menu.menuOptions.find(option => option.value === "remove").label, "删除消息");
  }
});


test("主会话与侧边压缩期间只禁用引导，队列编辑、删除和排序保持可用", async () => {
  for (const serviceSide of [false, true]) {
    const messages = ["a", "b"].map((id, index) => ({
      id, clientUserMessageId: `client-${id}`, createdAt: index + 1, text: `待执行-${id}`,
      submission: { status: "queued" },
    }));
    const h = await createQueueDeliveryHarness(messages);
    h.thread.serviceSide = serviceSide;
    h.compactionMod.reconcileCompaction("main", { state: "running" });
    assert.equal(h.compactionMod.compactionLocked("main"), true);
    for (const row of h.renderQueue(messages).children) {
      assert.equal(row.dataset.reorderable, "true");
      assert.equal(row.children.find(node => node.className === "queued-steer-button").disabled, true);
      assert.equal(row.children.find(node => node.className.includes("queued-drag-handle")).disabled, false);
      const menu = row.children.find(node => node.className === "queued-menu-button");
      assert.equal(menu.disabled, false);
      assert.equal(menu.menuOptions.find(option => option.label === "编辑消息").disabled, false);
      assert.equal(menu.menuOptions.find(option => option.value === "remove").disabled, undefined);
    }
  }
});


test("侧边已确认压缩可排队发送，未知回执和旧授权仍要求核对", async () => {
  const globals = createBaseBrowserGlobals();
  const mainState = {
    selectedId: "side",
    thread: { id: "side", backend: "codex", serviceSide: true },
  };
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getConversationPanesForThread: () => [],
      },
    },
  });
  const [coreStateMod, compactionMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/conversation/compaction.js"),
  ]);
  coreStateMod.setSession({ device: { id: "device" }, capabilities: { compactionQueueSend: true } });

  compactionMod.compactions.set("side", { state: "running", nativeConfirmed: true, threadId: "side" });
  assert.equal(compactionMod.compactionQueueSendReason(), "");

  compactionMod.compactions.set("side", { state: "unknown", threadId: "side" });
  assert.match(compactionMod.compactionQueueSendReason(), /结果仍待确认/);

  compactionMod.compactions.set("side", { state: "running", deviceId: "old-device", threadId: "side" });
  assert.match(compactionMod.compactionQueueSendReason(), /旧设备授权/);
});


test("Claude 仅按原生能力提供一次整队立即执行，不开放逐条编辑、删除或排序", async () => {
  const messages = ["a", "b"].map(id => ({ id, text: `待执行-${id}` }));
  const h = await createQueueDeliveryHarness(messages);
  h.thread.backend = "claude";
  h.thread.status = { type: "active" };
  h.thread.capabilities = { queueSendNow: true };
  const queue = h.renderQueue(messages);
  const actions = queue.children.flatMap(row =>
    row.children.filter(node => node.className === "queued-steer-button"));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].text, "立即执行全部");
  assert.equal(actions[0].disabled, false);
  for (const row of queue.children) {
    assert.equal(row.dataset.reorderable, "false");
    assert.equal(row.children.some(node => node.className === "queued-menu-button"), false);
    row.oncontextmenu({ preventDefault() {}, target: { closest: () => null } });
  }
  assert.equal(h.getPopupOpenCalls(), 0, "Claude 不应通过右键打开 Codex 队列菜单");
  actions[0].action();
  await settle();
  assert.deepEqual(
    h.mutateCalls.map(({ action, payload }) => ({ action, threadId: payload.threadId, messageId: payload.messageId })),
    [{ action: "steerQueued", threadId: "main", messageId: "a" }]
  );
  h.thread.capabilities.queueSendNow = false;
  assert.equal(h.renderQueue(messages).children.some(row =>
    row.children.some(node => node.className === "queued-steer-button")), false);
});


test("Claude 远程待发送队列逐条引导并开放编辑删除排序，原生已接收记录保持只读", async () => {
  const messages = ["B", "C", "D"].map((id, index) => ({
    id, clientUserMessageId: id, createdAt: index + 1, text: `待发送-${id}`,
    remoteQueueSource: "remote", submission: { status: "queued" },
  }));
  const h = await createQueueDeliveryHarness(messages);
  h.thread.backend = "claude";
  h.thread.status = { type: "active" };
  h.thread.capabilities = { remoteQueue: true, queueSendNow: false };
  const queue = h.renderQueue(messages);
  assert.equal(queue.attributes["aria-label"], "远程待发送队列，3 条待执行");
  for (const row of queue.children) {
    assert.equal(row.dataset.reorderable, "true");
    const action = row.children.find(n => n.className === "queued-steer-button");
    assert.equal(action.children.at(-1).text, "引导");
    assert.equal(action.disabled, false);
    const menu = row.children.find(n => n.className === "queued-menu-button");
    assert.equal(menu.menuOptions[0].disabled, false);
    assert.equal(menu.menuOptions[1].label, "暂停消息");
    assert.equal(menu.menuOptions[1].icon, "pauseMenu");
    assert.equal(menu.menuOptions[1].disabled, false);
    assert.equal(menu.menuOptions[2].label, "删除消息");
    assert.notEqual(row.children[0].hidden, true);
  }
  queue.children[1].children.find(n => n.className === "queued-steer-button").action();
  await settle();
  assert.deepEqual(
    h.mutateCalls.map(({ action, payload }) => ({ action, threadId: payload.threadId, messageId: payload.messageId })),
    [{ action: "steerQueued", threadId: "main", messageId: "C" }]
  );
  const accepted = {
    ...messages[0], remoteQueueSource: "native", remoteDeliveryState: "accepted",
    submission: { status: "accepted" }, canSendNow: false,
  };
  h.thread.queuedMessages = [accepted, ...messages.slice(1)];
  const readonly = h.renderQueue(h.thread.queuedMessages).children[0];
  assert.equal(readonly.children.find(n => n.className === "queued-steer-button").disabled, true);
  assert.equal(readonly.children.some(n => n.className === "queued-menu-button"), false);
});


test("原生暂停的队列消息显示可用重试按钮，点击仍操作原消息", async () => {
  for (const submission of [undefined, { status: "queued" }]) {
    const message = {
      id: "original-queue", text: "原图文消息", clientUserMessageId: "original-client",
      createdAt: 1, pausedReason: "原生准备失败", ...(submission ? { submission } : {}),
    };
    const h = await createQueueDeliveryHarness([message]);
    const row = h.renderQueue([message]).children[0];
    const retry = row.children.find(node => node.className === "queued-steer-button");
    assert.equal(retry.attributes["aria-label"], "重试此队列消息");
    assert.equal(retry.title, message.pausedReason);
    assert.equal(retry.children[0].className, "retry");
    assert.equal(retry.children[1].text, "重试");
    assert.equal(retry.disabled, false);
    retry.action();
    await settle();
    assert.deepEqual(
      h.mutateCalls.map(({ action, payload }) => ({ action, threadId: payload.threadId, messageId: payload.messageId })),
      [{ action: "steerQueued", threadId: "main", messageId: "original-queue" }]
    );
  }
});


test("会话恢复执行后，暂停的队列消息显示引导并操作原消息", async () => {
  for (const status of ["active", "inProgress", "running", "pending", { type: "active" }, { status: { type: "running" } }]) {
    const message = {
      id: "paused-queue", text: "保留的排队内容", pausedReason: "消息已暂停",
      submission: { status: "queued" }, canSendNow: true,
    };
    const h = await createQueueDeliveryHarness([message]);
    h.thread.status = status;
    const row = h.renderQueue([message]).children[0];
    const action = row.children.find(node => node.className === "queued-steer-button");
    assert.equal(action.children[1].text, "引导");
    assert.equal(action.children[0].className, "steer");
    assert.equal(action.attributes["aria-label"], "引导此队列消息");
    assert.equal(action.disabled, false);
    assert.equal(message.pausedReason, "消息已暂停", "显示更新不能伪造队列状态或自动重发");
    assert.equal(h.mutateCalls.length, 0);
    action.action();
    await settle();
    assert.deepEqual(
      h.mutateCalls.map(({ action: act, payload }) => ({ action: act, threadId: payload.threadId, messageId: payload.messageId })),
      [{ action: "steerQueued", threadId: "main", messageId: message.id }]
    );
  }
});


test("队列更多菜单在删除项上方提供单条暂停，执行中与空闲均立即切重试并经 resumeQueued 恢复正常态", async () => {
  const normal = {
    id: "m1", text: "第一条排队消息", clientUserMessageId: "c1", createdAt: 1,
    submission: { status: "queued" }, canSendNow: true,
  };
  const paused = {
    id: "m2", text: "第二条手动暂停消息", clientUserMessageId: "c2", createdAt: 2,
    manualPaused: true, pausedReason: "已暂停自动发送，点击重试恢复",
    submission: { status: "queued" }, canSendNow: true,
  };
  const compactPaused = {
    id: "m3", action: "compact", text: "压缩上下文", clientUserMessageId: "c3", createdAt: 3,
    manualPaused: true, pausedReason: "已暂停自动发送，点击重试恢复",
    submission: { status: "queued" }, canSendNow: true,
  };

  for (const activeStatus of [{ type: "active" }, { type: "idle" }]) {
    const h = await createQueueDeliveryHarness([normal, paused, compactPaused]);
    h.thread.status = activeStatus;
    const rows = h.renderQueue([normal, paused, compactPaused]).children;

    // 1) 未暂停消息：更多菜单依次为 编辑消息 -> 暂停消息 -> 删除消息；引导按钮仍保持正常引导。
    const normalBtn = rows[0].children.find(n => n.className === "queued-steer-button");
    const normalMenu = rows[0].children.find(n => n.className === "queued-menu-button");
    assert.deepEqual(Array.from(normalMenu.menuOptions, o => o.label), ["编辑消息", "暂停消息", "删除消息"]);
    assert.equal(normalMenu.menuOptions[1].icon, "pauseMenu");
    assert.equal(normalMenu.menuOptions[1].disabled, false);
    assert.equal(normalBtn.children[1].text, "引导");
    normalMenu.menuOptions[1].action();
    await settle();
    assert.deepEqual(
      h.mutateCalls.filter(c => c.action === "pauseQueued").map(c => c.payload),
      [{ threadId: "main", messageId: "m1" }]
    );

    // 2) 手动暂停消息：无论会话执行中还是空闲，引导按钮立即变为可用“重试”并调用 resumeQueued；暂停菜单项禁用。
    const pausedBtn = rows[1].children.find(n => n.className === "queued-steer-button");
    const pausedMenu = rows[1].children.find(n => n.className === "queued-menu-button");
    assert.equal(pausedBtn.children[0].className, "retry");
    assert.equal(pausedBtn.children[1].text, "重试");
    assert.equal(pausedBtn.attributes["aria-label"], "重试此队列消息");
    assert.equal(pausedBtn.title, "已暂停自动发送，点击重试恢复");
    assert.equal(pausedBtn.disabled, false);
    assert.equal(pausedMenu.menuOptions[1].label, "暂停消息");
    assert.equal(pausedMenu.menuOptions[1].disabled, true);
    pausedBtn.action();
    await settle();
    assert.deepEqual(
      h.mutateCalls.filter(c => c.action === "resumeQueued").map(c => c.payload),
      [{ threadId: "main", messageId: "m2" }]
    );
    assert.deepEqual(
      h.mutateCalls.filter(c => c.action === "steerQueued"),
      [],
      "手动暂停点击重试必须走 resumeQueued 恢复正常态，不得走 steerQueued 强制引导"
    );

    // 3) 排队压缩项：菜单依次为 暂停消息 -> 删除消息；手动暂停后在执行中同样可点击“重试”恢复。
    const compactBtn = rows[2].children.find(n => n.className === "queued-steer-button");
    const compactMenu = rows[2].children.find(n => n.className === "queued-menu-button");
    assert.deepEqual(Array.from(compactMenu.menuOptions, o => o.label), ["暂停消息", "删除消息"]);
    assert.equal(compactBtn.children[1].text, "重试");
    assert.equal(compactBtn.disabled, false);
    compactBtn.action();
    await settle();
    assert.deepEqual(
      h.mutateCalls.filter(c => c.action === "resumeQueued").map(c => c.payload),
      [{ threadId: "main", messageId: "m2" }, { threadId: "main", messageId: "m3" }]
    );
  }

  // 4) 验证实际 pauseQueuedMessage / resumeQueuedMessage 请求载荷与快照应用。
  const h4 = await createQueueDeliveryHarness([normal]);
  h4.thread.status = { type: "active" };
  h4.setMutate(async (action, payload, options) => {
    h4.mutateCalls.push({ action, payload: { ...payload }, reliable: options?.reliable });
    if (action === "pauseQueued") {
      return {
        ok: true, queueEpoch: "ep", queueRevision: 2,
        queuedMessages: [{ ...normal, manualPaused: true, pausedReason: "已暂停自动发送，点击重试恢复" }],
        queuedEdits: [],
      };
    }
    return {
      ok: true, queueEpoch: "ep", queueRevision: 3,
      queuedMessages: [{ ...normal, manualPaused: false, pausedReason: null }],
      queuedEdits: [],
    };
  });
  const menu4 = h4.renderQueue([normal]).children[0].children.find(n => n.className === "queued-menu-button");
  menu4.menuOptions[1].action();
  await settle();
  assert.equal(h4.mutateCalls[0].action, "pauseQueued");
  assert.deepEqual(h4.mutateCalls[0].payload, { threadId: "main", messageId: "m1" });
  assert.equal(h4.mutateCalls[0].reliable, true);
  assert.equal(h4.thread.queuedMessages[0].manualPaused, true);
  assert.equal(h4.getScheduleReloadCount(), 0);

  h4.thread.status = { type: "idle" };
  const retry4 = h4.renderQueue(h4.thread.queuedMessages).children[0].children.find(n => n.className === "queued-steer-button");
  retry4.action();
  await settle();
  assert.equal(h4.mutateCalls[1].action, "resumeQueued");
  assert.deepEqual(h4.mutateCalls[1].payload, { threadId: "main", messageId: "m1" });
  assert.equal(h4.mutateCalls[1].reliable, true);
  assert.equal(h4.thread.queuedMessages[0].manualPaused, false);
  assert.equal(h4.getScheduleReloadCount(), 1, "空闲态恢复暂停后应安排刷新以同步自动派发");

  // 5) 系统暂停项在执行态同样禁用“暂停消息”；而显式 paused:false（如 Codex recovering 过渡态）即使附带 pausedReason 仍允许暂停。
  const sysPaused = {
    id: "m-sys", text: "系统暂停项", clientUserMessageId: "c-sys", createdAt: 4,
    paused: true, manualPaused: false, pausedReason: "上一轮执行出错，队列已暂停",
    submission: { status: "queued" }, canSendNow: true,
  };
  const recoveringQueued = {
    id: "m-rec", text: "恢复核对中排队项", clientUserMessageId: "c-rec", createdAt: 5,
    paused: false, manualPaused: false, pausedReason: "上次任务状态待核对",
    submission: { status: "queued" }, canSendNow: true,
  };
  const h5 = await createQueueDeliveryHarness([sysPaused, normal, recoveringQueued]);
  h5.thread.status = { type: "active" };
  const rows5 = h5.renderQueue([sysPaused, normal, recoveringQueued]).children;
  const sysMenu = rows5[0].children.find(n => n.className === "queued-menu-button");
  assert.equal(sysMenu.menuOptions[1].label, "暂停消息");
  assert.equal(sysMenu.menuOptions[1].disabled, true, "系统暂停项在执行中也必须禁用暂停菜单");
  const recMenu = rows5[2].children.find(n => n.className === "queued-menu-button");
  assert.equal(recMenu.menuOptions[1].disabled, false, "显式 paused:false 的 recovering 过渡项仍应允许单条暂停");

  h5.pendingStateMod.setPending({ action: "pauseQueued", payload: { threadId: "main", messageId: "m1" }, receiptState: "pending" });
  let btnM1 = h5.renderQueue([sysPaused, normal]).children[1].children.find(n => n.className === "queued-steer-button");
  assert.equal(btnM1.children[0].className, "spinner");
  assert.equal(btnM1.children[1].text, "暂停中");
  assert.equal(btnM1.disabled, true);

  h5.pendingStateMod.setPending({ action: "resumeQueued", payload: { threadId: "main", messageId: "m1" }, receiptState: "pending" });
  btnM1 = h5.renderQueue([sysPaused, normal]).children[1].children.find(n => n.className === "queued-steer-button");
  assert.equal(btnM1.children[0].className, "spinner");
  assert.equal(btnM1.children[1].text, "恢复中");
  assert.equal(btnM1.disabled, true);

  h5.pendingStateMod.pending.receiptState = "checking";
  btnM1 = h5.renderQueue([sysPaused, normal]).children[1].children.find(n => n.className === "queued-steer-button");
  assert.equal(btnM1.children[1].text, "待确认");
  assert.equal(btnM1.disabled, true);

  // 6) renderQueueArea 签名包含 pending.receiptState 与 waitingForForm，且重绘前关闭指向队列内的陈旧弹层。
  const h6 = await createQueueDeliveryHarness([normal]);
  let replaceCount = 0;
  const fakeTrigger = makeEl("button");
  fakeTrigger.id = "queued-menu-m1";
  const origReplace = h6.root.replaceChildren.bind(h6.root);
  const origContains = h6.root.contains.bind(h6.root);
  h6.root.contains = node => node === fakeTrigger || origContains(node);
  h6.root.replaceChildren = (...items) => { replaceCount++; return origReplace(...items); };
  h6.setActivePopup({ trigger: fakeTrigger });

  h6.pendingStateMod.setPending({ id: "r1", action: "pauseQueued", payload: { threadId: "main", messageId: "m1" }, receiptState: "pending" });
  h6.queueMod.renderQueueArea(h6.root);
  assert.equal(replaceCount, 1);
  assert.equal(h6.getPopupCloseCalls(), 1, "队列重绘销毁旧按钮前应先收起队列内展开的旧菜单");

  h6.pendingStateMod.pending.receiptState = "checking";
  h6.queueMod.renderQueueArea(h6.root);
  assert.equal(replaceCount, 2, "同 id 回执从 pending 切至 checking 必须命中签名变更并重绘");

  h6.pendingStateMod.setPending(null);
  h6.thread.requests = [{ params: { nativeForm: true } }];
  h6.queueMod.renderQueueArea(h6.root);
  const afterForm = replaceCount;
  h6.thread.requests = [];
  h6.queueMod.renderQueueArea(h6.root);
  assert.equal(replaceCount, afterForm + 1, "waitingForForm 状态变化必须触发队列区重绘");
});


test("结果未知或正在核对回执时不把队列消息变成可重复提交的重试", async () => {
  for (const uncertain of ["native", "receipt"]) {
    const message = {
      id: "original-queue", text: "原消息", pausedReason: "之前的异常",
      ...(uncertain === "native" ? { submission: { status: "outcome-unknown" } } : {}),
    };
    const h = await createQueueDeliveryHarness([message]);
    if (uncertain === "receipt") {
      h.pendingStateMod.setPending({
        action: "steerQueued",
        payload: { threadId: "main", messageId: message.id },
      });
    }
    const row = h.renderQueue([message]).children[0];
    const action = row.children.find(node => node.className === "queued-steer-button");
    assert.equal(action.children[1].text, "待确认");
    assert.equal(action.disabled, true);
  }
});


test("各实例引导正常 pending 保持进行中，只有真实未知才显示待确认", async () => {
  for (const backend of ["codex", "claude", "antigravity"]) {
    const message = { id: "steer-message", text: "原引导内容", submission: { status: "sending" } };
    const h = await createQueueDeliveryHarness([message]);
    h.thread.backend = backend;
    h.thread.capabilities = { remoteQueue: true };
    h.pendingStateMod.setPending({ action: "steerQueued", payload: { threadId: "main", messageId: message.id } });
    const action = () => h.renderQueue([message]).children[0].children
      .find(node => node.className === "queued-steer-button");
    h.queueStateMod.queuedActionBusy.add(`main:${message.id}`);
    assert.equal(action().children[1].text, "引导中", backend);
    h.pendingStateMod.pending.receiptState = "pending";
    h.queueStateMod.queuedActionBusy.clear();
    assert.equal(action().children[1].text, "引导中", backend);
    assert.equal(action().children[0].className, "spinner", backend);
    assert.equal(action().disabled, true, "正常等待仍禁止重复提交");
    for (const state of ["checking", "unknown"]) {
      h.pendingStateMod.pending.receiptState = state;
      assert.equal(action().children[1].text, "待确认", `${backend}/${state}`);
      assert.equal(action().disabled, true);
    }
    h.pendingStateMod.pending.receiptState = "pending";
    message.submission.status = "outcome-unknown";
    assert.equal(action().children[1].text, "待确认", "原生未知不能被 pending 遮住");
  }
});


test("普通引导、原生禁止发送及已接受残留保持各自状态", async () => {
  const messages = [
    { id: "normal", text: "普通消息" },
    { id: "blocked", text: "暂不支持", pausedReason: "宿主暂不可用", canSendNow: false },
    { id: "accepted", text: "已接受", pausedReason: "旧异常", remoteDeliveryState: "accepted" },
  ];
  const h = await createQueueDeliveryHarness(messages);
  const actions = h.renderQueue(messages).children
    .map(row => row.children.find(node => node.className === "queued-steer-button"));
  assert.equal(actions[0].children[1].text, "引导");
  assert.equal(actions[0].disabled, false);
  assert.equal(actions[1].children[1].text, "重试");
  assert.equal(actions[1].disabled, true);
  assert.equal(actions[2].children[1].text, "已发送");
  assert.equal(actions[2].disabled, true);
});


test("欢迎页和只读初始页没有草稿所属会话，空输入不得覆盖已恢复的新会话草稿", async () => {
  const h = await createDraftOwnerHarness();
  const newKey = h.draftsMod.NEW_DRAFT_KEY;
  const original = structuredClone(h.draftsMod.storedDraft(newKey));
  h.draftsMod.rememberDraft();
  // 页面退出时会再次尝试记忆输入；仍不能把未激活的空编辑器当成用户清空。
  h.draftsMod.rememberDraft();
  await settle();
  assert.equal(h.diskWrites.length, 0);
  assert.deepEqual(h.draftsMod.storedDraft(newKey), original);

  h.mainState.creating = true;
  h.setCurrentDraft(structuredClone(original));
  h.draftsMod.rememberDraft();
  await settle();
  assert.deepEqual(h.draftsMod.storedDraft(newKey), original);
});


test("真实新会话和已有会话中的主动清空仍保存到各自草稿，不能因保护欢迎页而失效", async () => {
  const h = await createDraftOwnerHarness();
  const newKey = h.draftsMod.NEW_DRAFT_KEY;
  h.mainState.creating = true;
  h.setCurrentDraft({ text: "" });
  h.draftsMod.rememberDraft();
  assert.equal(h.draftsMod.storedDraft(newKey).text, "");
  assert.equal(h.draftsMod.storedDraft("owned-thread").text, "会话自身草稿");

  h.mainState.creating = false;
  h.mainState.selectedId = "owned-thread";
  h.setCurrentDraft({ text: "" });
  h.draftsMod.rememberDraft();
  assert.equal(h.draftsMod.storedDraft("owned-thread").text, "");
});


test("队列编辑的草稿继续使用准确编辑事务，不覆盖普通新会话草稿", async () => {
  const h = await createDraftOwnerHarness();
  const newKey = h.draftsMod.NEW_DRAFT_KEY;
  const original = structuredClone(h.draftsMod.storedDraft(newKey));
  const edit = { threadId: "owned-thread", editId: "owned-edit", state: "editing", deviceId: "dev-draft", text: "" };
  h.mainState.selectedId = "owned-thread";
  h.queueStateMod.queuedEdits.set("owned-thread", edit);
  h.queueStateMod.setEditingQueuedMessage(edit);
  h.setCurrentDraft({ text: "正在修改队列消息" });
  h.draftsMod.rememberDraft();
  await settle();
  const savedQueueEdits = JSON.parse(h.globals.sessionStorage.getItem("elves-queue-edits") || "[]");
  assert.deepEqual(savedQueueEdits.map(item => item.editId), ["owned-edit"]);
  assert.equal(savedQueueEdits[0].text, "正在修改队列消息");
  assert.equal(h.diskWrites.filter(w => w.kind === "draft" || w.records?.some(r => r.kind === "draft")).length, 0);
  assert.deepEqual(h.draftsMod.storedDraft(newKey), original);
});


test("队列编辑普通输入只持久化一次最终文本和附件，不写普通草稿", async () => {
  const h = await createQueuedEditPersistenceHarness();
  h.edit.hydrating = true;
  h.edit.completing = true;
  h.setSyncSkills(() => { h.prompt.value = "还原后的规范文本"; });
  h.prompt.oninput({ isComposing: false });
  await settle();
  assert.equal(h.persisted.length, 1);
  const [saved] = JSON.parse(h.persisted[0].value);
  assert.equal(saved.text, h.prompt.value);
  assert.deepEqual(saved.attachments, h.attachments);
  assert.equal("hydrating" in saved, false, "页面内附件读取状态不能在重启后锁住发送");
  assert.equal("completing" in saved, false);
  assert.equal(h.draftWrites.length, 0);
});


test("队列编辑组合输入仍保存一次当前文本，并延后规范化", async () => {
  const h = await createQueuedEditPersistenceHarness();
  h.setSyncSkills(() => assert.fail("组合输入尚未完成"));
  h.prompt.oninput({ isComposing: true });
  await settle();
  assert.equal(h.persisted.length, 1);
  assert.equal(JSON.parse(h.persisted[0].value)[0].text, h.prompt.value);
  assert.equal(h.draftWrites.length, 0);
});


test("排队消息取回即普通草稿：经 removeQueued(returnDraft: true) 原子取出并还原正文、Skill、引用、图片与文件，无编辑态限制", async () => {
  const globals = createBaseBrowserGlobals();
  const prompt = makeEl("textarea");
  const stored = new Map();
  const calls = [], notices = [], snapshots = [];
  const msg = {
    id: "q-1",
    text: "请帮我查 $review 日志",
    clientUserMessageId: "c-1",
    createdAt: 100,
    context: {
      prompt: "请帮我查 $review 日志",
      skills: [{ name: "review", path: "/skills/review/SKILL.md" }],
      composerDraft: {
        text: "请帮我查  日志",
        skills: [{ name: "review", path: "/skills/review/SKILL.md", _offset: 5, _order: 0 }],
      },
      quotes: [{ id: "q-ref-1", kind: "message", text: "引用片段" }],
      imageAttachments: [{ src: "inline:abc", name: "shot.png" }],
      fileAttachments: [{ kind: "file", name: "app.log", size: 42, source: "a".repeat(64) }],
    },
  };
  const stagedImg = { name: "shot.png", mime: "image/png", size: 321, staged: { id: "11111111-1111-4111-8111-111111111111", index: 0, entries: 1 } };
  const stagedFile = { kind: "file", name: "app.log", size: 42, staged: { id: "22222222-2222-4222-8222-222222222222", index: 0, entries: 1 } };
  const mainState = {
    selectedId: "t-main",
    creating: false,
    selectionVersion: 1,
    queueVersion: 2,
    thread: { id: "t-main", backend: "antigravity", queuedMessages: [msg], queuedEdits: [] },
  };
  const emptyDraft = () => ({ text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null });
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/notice.js": { notice: text => notices.push(text) },
      "ui/popup.js": { closePopup: noop },
      "attachments.js": { attachmentsFromQueuedMessage: async () => [] },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        readMainComposerState: () => ({ sending: false, stopping: false }),
        getMainPaneRef: key => (key === "prompt" ? prompt : null),
        getMainPaneAttachments: () => ({ isLoading: () => false }),
        getMainConversationPane: () => ({
          threadId: "t-main",
          state: mainState,
          applyQueueSnapshot: (messages, edits, snap, opts) => snapshots.push({ messages, edits, snap, opts }),
          reloadQueue: asyncNoop,
        }),
        getConversationPanesForThread: () => [],
      },
      "features/composer/drafts.js": {
        inputDraftEmpty: d => !d?.text && !d?.skills?.length && !d?.fileMentions?.length && !d?.inlineQuotes?.length && !d?.attachments?.length && !d?.quotes?.length && !d?.goalMode && !d?.scheduledAtMs,
        normalizeQueueInsertBeforeIds: v => (Array.isArray(v) && v.length ? [...v] : null),
        persistQueuedEditDraft: asyncNoop,
        persistQueuedEdits: noop,
        recoveryGeneration: 1,
        snapshotDraft: () => ({ ...emptyDraft(), text: prompt.value }),
        storedDraft: tid => structuredClone(stored.get(tid) || emptyDraft()),
        storeDraft: (tid, draft) => stored.set(tid, structuredClone(draft)),
      },
      "features/composer/draft-restore.js": {
        restoreDraft: tid => { prompt.value = stored.get(tid)?.text || ""; },
      },
      "features/composer/prompt-editor.js": {
        focusPromptEditor: noop,
        resizeComposerInput: noop,
        resizeEditorInput: noop,
      },
      "features/session/capabilities.js": {
        backendConnected: () => true,
        privateInputScope: s => s?.device?.id || "",
        threadReadOnly: () => false,
      },
      "features/session/instances.js": {
        activeInstanceId: () => "antigravity:local",
        conversationInstanceId: () => "antigravity:local",
        sessionInstanceEnabled: () => true,
      },
      "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
      "features/queue/sent-display.js": { confirmedSendDisplayFor: () => false },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: err => notices.push(err.message) },
      "features/messages/message-edit.js": { editingMessage: null },
    },
  });

  const [coreStateMod, actionsMod, queueStateMod, queuedEditMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/queue/queued-edit.js"),
  ]);
  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "dev-a" }, capabilities: { queuedWithdrawDraft: true } });
  actionsMod.registerActions({
    closeComposerMenus: noop,
    updateComposer: noop,
    mutate: async (action, payload) => {
      calls.push({ action, payload });
      return {
        ok: true,
        messageId: payload.messageId,
        queueEpoch: "ep-1",
        queueRevision: 3,
        queuedMessages: [],
        queuedEdits: [],
        draft: {
          prompt: "请帮我查 $review 日志",
          skills: [{ name: "review", path: "/skills/review/SKILL.md" }],
          composerDraft: {
            text: "请帮我查  日志",
            skills: [{ name: "review", path: "/skills/review/SKILL.md", _offset: 5, _order: 0 }],
          },
          quotes: [{ id: "q-ref-1", kind: "message", text: "引用片段" }],
          images: [stagedImg],
          files: [stagedFile],
        },
      };
    },
  });

  assert.equal(await queuedEditMod.beginQueuedMessageEdit("t-main", msg), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, "removeQueued");
  assert.equal(calls[0].payload.returnDraft, true);
  assert.equal(calls[0].payload.messageId, "q-1");
  assert.equal(queueStateMod.editingQueuedMessage, null, "取回后不再进入受限 editingQueuedMessage");
  assert.equal(queueStateMod.queuedEdits.size, 0, "取回后不再写入 queuedEdits");
  assert.equal(prompt.value, "请帮我查  日志");
  const saved = stored.get("t-main");
  assert.equal(saved.skills[0].name, "review");
  assert.equal(saved.skills[0]._offset, 5);
  assert.equal(saved.quotes[0].id, "q-ref-1");
  assert.equal(saved.attachments.length, 2);
  assert.equal(saved.attachments[0].kind, "staged-image");
  assert.equal(saved.attachments[1].kind, "file");
  assert.equal(snapshots.length, 1, "取回后应立即同步最新队列快照");
  assert.deepEqual(notices, []);

  // 幂等防护：断网恢复后的延迟回执若携带同一 messageId，不会重复合并两遍草稿
  assert.equal(queuedEditMod.applyWithdrawnQueuedMessageDraft("t-main", {
    ok: true, messageId: "q-1", queuedMessages: [], draft: { prompt: "请帮我查  日志" },
  }, { interactive: false }), false, "同一 messageId 不得重复合并两次");
});


test("排队消息取回位置锚定：真实 drafts+queued-edit 链路、队尾不穿透旧兜底、延迟回执不倒排最新队列与清空清零", async () => {
  const globals = createBaseBrowserGlobals();
  const prompt = makeEl("textarea");
  let liveQueue = [
    { id: "q-1", text: "第一条", createdAt: 100 },
    { id: "q-2", text: "第二条", createdAt: 200 },
    { id: "q-3", text: "第三条", createdAt: 300 },
  ];
  const composerState = {
    selectedSkills: [],
    selectedFileMentions: [],
    selectedInlineQuotes: [],
    quotedReferences: [],
    selectedGoal: null,
    selectedScheduledAt: null,
    selectedModel: "",
    selectedEffort: "",
  };
  let draftsModRef = null;

  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { closePopup: noop },
      "attachments.js": { attachmentsFromQueuedMessage: async () => [] },
      "core/pane-registry.js": {
        readMainSessionState: () => ({
          selectedId: "t-anchor",
          creating: false,
          selectionVersion: 1,
          queueVersion: 1,
          thread: { id: "t-anchor", backend: "codex", queuedMessages: liveQueue, queuedEdits: [] },
        }),
        readMainComposerState: () => composerState,
        getMainPaneComposer: () => null,
        getMainPaneRef: key => (key === "prompt" ? prompt : null),
        getMainPaneAttachments: () => ({ isLoading: () => false, snapshot: () => [] }),
        getMainConversationPane: () => ({
          threadId: "t-anchor",
          state: { historyInitialized: false, creating: false },
          applyQueueSnapshot: (messages, _edits, snap) => {
            if (snap?.staleIgnored) return;
            liveQueue = messages;
          },
          reloadQueue: asyncNoop,
        }),
        getConversationPanesForThread: () => [],
      },
      "features/composer/prompt-editor.js": {
        sameSkills: (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []),
        serializeComposerPromptParts: text => ({ prompt: String(text || ""), inlineQuotesWithRanges: [] }),
        syncSelectedSkillsFromPrompt: noop,
        focusPromptEditor: noop,
        resizeComposerInput: noop,
        resizeEditorInput: noop,
      },
      "features/composer/draft-restore.js": {
        restoreDraft: tid => { prompt.value = draftsModRef.storedDraft(tid).text || ""; },
      },
      "features/session/capabilities.js": {
        backendConnected: () => true,
        privateInputScope: s => s?.device?.id || "",
        threadReadOnly: () => false,
      },
      "features/session/instances.js": {
        activeInstanceId: () => "codex:local",
        conversationInstanceId: () => "codex:local",
        sessionInstanceEnabled: () => true,
      },
      "features/session/thread-cache.js": { threadEphemeralState: () => false },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/queue/sent-display.js": { confirmedSendDisplayFor: () => false },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: err => { throw err; }, validSkillSelection: Array.isArray },
      "features/messages/message-edit.js": { editingMessage: null },
    },
  });

  const [coreStateMod, actionsMod, draftsMod, queuedEditMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/queue/queued-edit.js"),
  ]);
  draftsModRef = draftsMod;
  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "dev-anchor" }, capabilities: { queuedWithdrawDraft: true, queueInsertAnchor: true } });
  actionsMod.registerActions({
    closeComposerMenus: noop,
    updateComposer: noop,
    mutate: async (action, payload) => {
      assert.equal(action, "removeQueued");
      const idx = liveQueue.findIndex(item => item.id === payload.messageId);
      const removed = liveQueue[idx];
      const afterIds = liveQueue.slice(idx + 1).map(item => item.id);
      const nextQueue = liveQueue.filter(item => item.id !== payload.messageId);
      return {
        ok: true,
        messageId: payload.messageId,
        queueEpoch: "ep-a",
        queueRevision: 2,
        queuedMessages: nextQueue,
        queuedEdits: [],
        queueInsertBeforeIds: afterIds,
        draft: { prompt: removed.text },
      };
    },
  });

  // 1) 取回第 1 条 q-1：真实 storeDraft 写入 queueAnchorDrafts = ["q-2", "q-3"]
  assert.equal(await queuedEditMod.beginQueuedMessageEdit("t-anchor", liveQueue[0]), true);
  assert.equal(prompt.value, "第一条");
  assert.deepEqual([...draftsMod.storedDraft("t-anchor").queueInsertBeforeIds], ["q-2", "q-3"]);
  assert.deepEqual([...draftsMod.snapshotDraft().queueInsertBeforeIds], ["q-2", "q-3"]);
  assert.equal(draftsMod.threadHasUnsentDraft("t-anchor"), true);

  // 2) 继续取回队尾 q-3：合并后仍保留最靠前锚点 ["q-2"]，剔除已取回的 q-3
  assert.equal(await queuedEditMod.beginQueuedMessageEdit("t-anchor", liveQueue[1]), true);
  assert.equal(prompt.value, "第一条\n第三条");
  assert.deepEqual([...draftsMod.storedDraft("t-anchor").queueInsertBeforeIds], ["q-2"]);

  // 3) 真实 matchingDraft：含 submittedDrafts 精确比对锚点；无 submittedDrafts（刷新后）切定时/目标/旧服务不卡空框清理
  const payloadWithAnchor = { prompt: "第一条\n第三条", queueInsertBeforeIds: ["q-2"] };
  draftsMod.submittedDrafts.set(payloadWithAnchor, draftsMod.snapshotDraft());
  assert.equal(draftsMod.matchingDraft(draftsMod.snapshotDraft(), payloadWithAnchor), true);
  const payloadNoAnchor = { prompt: "第一条\n第三条" };
  assert.equal(draftsMod.matchingDraft(draftsMod.snapshotDraft(), payloadNoAnchor), true, "刷新后无 submittedDrafts 且转为定时/目标/旧后端时不得误判失配");

  // 4) 清空可见内容：真实 inputDraftEmpty 忽略残留锚点，真实 storeDraft 自动清除 queueAnchorDrafts
  assert.equal(draftsMod.inputDraftEmpty({
    text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [],
    goalMode: null, scheduledAtMs: null, queueInsertBeforeIds: ["q-2"],
  }), true, "位置锚点不得让空草稿被误判为非空草稿");
  prompt.value = "";
  draftsMod.storeDraft("t-anchor", { ...draftsMod.storedDraft("t-anchor"), text: "" });
  assert.equal(draftsMod.storedDraft("t-anchor").queueInsertBeforeIds, undefined, "清空可见草稿后必须自动清除队列位置锚点");
  assert.equal(draftsMod.threadHasUnsentDraft("t-anchor"), false);

  // 5) P1-1 回归：服务端权威返回队尾（省略或空数组 queueInsertBeforeIds）时，绝不穿透继承本地陈旧 fallbackDraft 锚点
  liveQueue = [{ id: "q-other", text: "其他消息", createdAt: 400 }];
  assert.equal(queuedEditMod.applyWithdrawnQueuedMessageDraft("t-anchor", {
    ok: true,
    messageId: "q-tail-authoritative",
    queuedMessages: liveQueue,
    draft: { prompt: "权威队尾消息" },
  }, {
    fallbackDraft: { text: "权威队尾消息", queueInsertBeforeIds: ["q-other"] },
    interactive: false,
  }), true);
  assert.equal(draftsMod.storedDraft("t-anchor").queueInsertBeforeIds, undefined, "权威队尾取回不得误继承陈旧 fallbackDraft 锚点");

  // 6) P1-2 回归：断网延迟回执携带过期 queuedMessages 顺序 [q-a, q-b] 时，应优先采纳存活面板最新队列顺序 [q-b, q-a]
  prompt.value = "";
  draftsMod.deleteDraft("t-anchor");
  liveQueue = [
    { id: "q-b", text: "B", createdAt: 500 },
    { id: "q-a", text: "A", createdAt: 501 },
  ];
  draftsMod.storeDraft("t-anchor", {
    text: "已取回草稿", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [],
    goalMode: null, scheduledAtMs: null, queueInsertBeforeIds: ["q-b", "q-a"],
  });
  prompt.value = "已取回草稿";
  assert.equal(queuedEditMod.applyWithdrawnQueuedMessageDraft("t-anchor", {
    ok: true,
    messageId: "q-delayed",
    staleIgnored: true,
    queuedMessages: [{ id: "q-a" }, { id: "q-b" }],
    queueInsertBeforeIds: ["q-a", "q-b"],
    draft: { prompt: "延迟到达取回" },
  }, { interactive: false }), true);
  assert.deepEqual([...draftsMod.storedDraft("t-anchor").queueInsertBeforeIds], ["q-b", "q-a"], "过期回执不得将存活队列的最新锚点顺序倒排回旧顺序");

  // 7) 运行时行为验证：发送控制器 queueInsertAnchor 能力门控与非普通发送隔离 + login.js 登出时同步清空 queueAnchorDrafts
  const runAnchorSendCase = async ({ queueInsertAnchor = true, creating = false, goalMode = null, scheduledAt = null }) => {
    const mutated = [];
    const sendPrompt = makeEl("textarea");
    sendPrompt.value = "带锚点草稿";
    const sendState = {
      sending: false,
      stopping: false,
      selectedSkills: [],
      selectedFileMentions: [],
      selectedInlineQuotes: [],
      quotedReferences: [],
      selectedGoal: goalMode,
      selectedScheduledAt: scheduledAt,
      selectedModel: "gpt-5",
      selectedEffort: "high",
      modelChoiceVersion: 1,
      editingQueuedMessage: null,
      sendingSubmission: null,
    };
    const sendMainState = {
      selectedId: creating ? null : "t-anchor",
      creating,
      selectionVersion: 1,
      queueVersion: 1,
      thread: creating ? null : { id: "t-anchor", backend: "codex", instanceId: "codex:local", queuedMessages: [], queuedEdits: [] },
      turns: new Map(),
    };
    const sendLoader = createHarnessModuleLoader({
      globals: createBaseBrowserGlobals(),
      mocks: {
        "ui/dom.js": { $: () => null },
        "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
        "ui/popup.js": { closePopup: noop },
        "features/api.js": {
          api: async (path, payload) => {
            mutated.push({ action: path, payload });
            return { ok: true, id: "sch-1", threadId: "t-anchor" };
          },
        },
        "core/pane-registry.js": {
          readMainSessionState: () => sendMainState,
          readMainComposerState: () => sendState,
          getMainPaneRef: key => (key === "prompt" ? sendPrompt : null),
          getMainPaneAttachments: () => ({ isLoading: () => false, snapshot: () => [] }),
        },
        "features/composer/prompt-editor.js": {
          composerPrompt: text => String(text ?? ""),
          focusPromptEditor: noop,
          promptPlainText: el => el?.value ?? "",
          resizeEditorInput: noop,
          sameSkills: () => true,
          serializeComposerPromptParts: text => ({ prompt: String(text ?? ""), inlineQuotesWithRanges: [] }),
          syncSelectedSkillsFromPrompt: noop,
          writePromptContent: (el, v) => { if (el) el.value = String(v ?? ""); },
        },
        "features/composer/input-content.js": {
          composerInputContent: d => ({
            prompt: d.text,
            composerDraft: { text: d.text, skills: [] },
            quotes: [],
            images: [],
            files: [],
          }),
        },
        "features/session/capabilities.js": {
          backendCapability: () => true,
          backendConnected: () => true,
          claudeNativeQueue: () => false,
          privateInputScope: () => "scope",
          threadReadOnly: () => false,
        },
        "features/session/instances.js": {
          conversationInstanceId: () => "codex:local",
          sessionInstanceEnabled: () => true,
        },
        "features/session/action-capabilities.js": {
          antigravityCommandSupported: () => true,
          claudeCommandSupported: () => true,
        },
        "features/session/thread-cache.js": { currentThreadDisplay: () => sendMainState.thread, threadEphemeralState: () => false },
        "features/session/thread-display.js": { rememberThreadDisplay: noop },
        "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
        "features/conversation/stream-pacer.js": { flushStreamPacer: noop },
        "features/composer/send-timing.js": { beginSendTiming: noop },
      },
    });
    const [sCoreState, sActions, sDraftState, sSendCtrlMod] = await Promise.all([
      sendLoader.importModule("core/state.js"),
      sendLoader.importModule("core/actions.js"),
      sendLoader.importModule("features/composer/drafts.js"),
      sendLoader.importModule("features/composer/session-send-controller.js"),
    ]);
    sCoreState.setConnected(true);
    sCoreState.setSession({
      device: { id: "dev-anchor" },
      capabilities: {
        queueSendRecovery: true,
        queueInsertAnchor,
        goalComposer: true,
        scheduledMessages: true,
        projectlessCreation: true,
      },
    });
    const draftSlotKey = creating ? "$new" : "t-anchor";
    sDraftState.queueAnchorDrafts.set(draftSlotKey, ["q-2", "q-3"]);
    sActions.registerActions({
      mutate: async (action, payload) => {
        mutated.push({ action, payload });
        return { ok: true, threadId: "t-anchor", queuedMessages: [], queuedEdits: [] };
      },
      applyQueuedSendResult: noop,
      closeComposerMenus: noop,
      loadModels: asyncNoop,
      loadSidebar: asyncNoop,
      reloadThread: asyncNoop,
      renderApprovals: noop,
      renderMessages: noop,
      renderSidebar: noop,
      resolvePending: noop,
      scheduleMessages: noop,
      selectThread: asyncNoop,
      updateComposer: noop,
    });
    const sendController = sSendCtrlMod.createSessionSendController({
      pane: {
        id: "main",
        mode: "main",
        primaryMain: true,
        bindingEpoch: 1,
        streamKeyPrefix: "",
        state: sendMainState,
        isActiveThread: () => !creating,
        scheduleMessages: noop,
        reloadThread: asyncNoop,
      },
      capabilities: { allowCreating: true, writable: true, fixedThread: false },
      getThreadId: () => (creating ? null : "t-anchor"),
      isCreating: () => creating,
      getOwnerScope: () => "scope",
      getDraftKey: () => draftSlotKey,
      dom: {
        prompt: sendPrompt,
        optimizeBtn: makeEl("button"),
        fastBtn: makeEl("button"),
        ownershipRetryBtn: makeEl("button"),
        ownershipReleaseBtn: makeEl("button"),
        projectSelect: null,
        permissionsBtn: null,
      },
      state: sendState,
      attachments: {
        isLoading: () => false,
        snapshot: () => [],
        hasAttachments: () => false,
        imagesPayload: () => [],
        localInputsPayload: () => [],
        clear: noop,
      },
      isDisposed: () => false,
      isScopeValid: () => true,
      isReadOnly: () => false,
      activeThread: () => sendMainState.thread,
      activePaneBackend: () => "codex",
      activePaneInstanceId: () => "codex:local",
      effectiveModelId: () => "gpt-5",
      effectiveEffort: () => "high",
      canTakeFocus: () => false,
      updateComposer: noop,
      renderPendingArea: noop,
      loadScheduledMessages: asyncNoop,
    });
    registerCleanup(() => sendController.dispose());
    await sendController.sendMessage();
    assert.equal(mutated.length, 1);
    return mutated[0].payload;
  };

  assert.deepEqual(
    (await runAnchorSendCase({ queueInsertAnchor: true })).queueInsertBeforeIds,
    ["q-2", "q-3"],
    "普通发送且服务端支持 queueInsertAnchor 时应透传 queueInsertBeforeIds"
  );
  assert.equal(
    (await runAnchorSendCase({ queueInsertAnchor: false })).queueInsertBeforeIds,
    undefined,
    "服务端未宣告 queueInsertAnchor 能力时不得发送 queueInsertBeforeIds"
  );
  assert.equal(
    (await runAnchorSendCase({ queueInsertAnchor: true, goalMode: { mode: "goal" } })).queueInsertBeforeIds,
    undefined,
    "目标模式发送不得附带队列位置锚点"
  );
  assert.equal(
    (await runAnchorSendCase({ queueInsertAnchor: true, scheduledAt: Date.now() + 600_000 })).queueInsertBeforeIds,
    undefined,
    "定时发送不得附带队列位置锚点"
  );
  assert.equal(
    (await runAnchorSendCase({ queueInsertAnchor: true, creating: true })).queueInsertBeforeIds,
    undefined,
    "新建会话发送不得附带队列位置锚点"
  );

  // login.js 登出回登录页时同步清空 queueAnchorDrafts
  const loginApp = makeEl("div");
  const loginLoader = createHarnessModuleLoader({
    globals: createBaseBrowserGlobals(),
    mocks: {
      "ui/dom.js": {
        $: sel => (sel === "#app" ? loginApp : null),
        element: (tag, cls = "", text = "") => makeEl(tag, cls, text),
        button: (text = "", label = "", onclick = noop, cls = "") => {
          const btn = makeEl("button", cls, text);
          btn.setAttribute("aria-label", label);
          btn.onclick = onclick;
          return btn;
        },
      },
      "ui/icons.js": {
        icon: name => makeEl("span", `ui-icon icon-${name}`),
        productLogo: () => makeEl("img", "brand-logo"),
        productLogoSrc: () => "/logo.svg",
      },
      "ui/input.js": {
        createActionInput: () => {
          const wrap = makeEl("div");
          const input = makeEl("input");
          input.focus = noop;
          input.setSelectionRange = noop;
          return { wrap, input };
        },
      },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { closePopup: noop },
      "platform.js": { isAndroidContainer: () => false },
      "core/lazy-page.js": { SETTINGS_PAGE_PRELOAD_DEPS: [], mountLazyPage: () => noop },
      "features/main-navigation.js": { disposeMainNavigation: noop },
      "features/appearance/apply.js": { syncRemoteBackground: noop },
      "features/appearance/theme.js": { appearance: { theme: "dark" } },
    },
  });
  const [loginDraftState, loginMod] = await Promise.all([
    loginLoader.importModule("features/composer/drafts.js"),
    loginLoader.importModule("features/session/login.js"),
  ]);
  loginDraftState.queueAnchorDrafts.set("t-anchor", ["q-2", "q-3"]);
  loginMod.showLogin();
  assert.equal(loginDraftState.queueAnchorDrafts.size, 0, "showLogin() 登出时必须同步清空 queueAnchorDrafts");
});


test("排队消息取回接入真实 receipt-context 活动锁：主/侧面板不得因自身 busy 自锁，异步准备期外部并发写仍能拦截", async () => {
  const globals = createBaseBrowserGlobals();
  const mainPrompt = makeEl("textarea");
  const sidePrompt = makeEl("textarea");
  const calls = [], stored = new Map(), busyHistory = [];
  const selectedId = "t-main";
  const mainThread = { id: "t-main", backend: "antigravity", queuedMessages: [{ id: "q-main", text: "主面板排队消息", createdAt: 100 }], queuedEdits: [] };
  const sideThread = { id: "t-side", backend: "antigravity", queuedMessages: [{ id: "q-side", text: "侧边排队消息", createdAt: 200 }], queuedEdits: [] };
  let receiptCtxModRef = null;
  let coreStateModRef = null;
  const sidePane = {
    primaryMain: false, threadId: "t-side", bindingEpoch: 1, disposed: false,
    state: { thread: sideThread, queueVersion: 1 },
    composer: {
      state: { sending: false, stopping: false },
      refs: { prompt: sidePrompt },
      attachments: { isLoading: () => false },
      draftSnapshot: () => ({ text: sidePrompt.value, skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null }),
      closeMenus: noop,
      updateComposer() { busyHistory.push(["side", receiptCtxModRef.receiptActivityForThread("t-side").busy]); },
      restoreDraft: tid => { sidePrompt.value = stored.get(tid)?.text || ""; },
    },
    isVisible: () => true,
    applyQueueSnapshot: noop,
    reloadQueue: asyncNoop,
  };
  let fallbackGate = null;
  const emptyDraft = () => ({ text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null });
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
      "ui/popup.js": { closePopup: noop },
      "attachments.js": {
        attachmentsFromQueuedMessage: async () => {
          if (fallbackGate) await fallbackGate.promise;
          return [];
        },
      },
      "core/pane-registry.js": {
        readMainSessionState: () => ({
          selectedId, selectionVersion: 1, queueVersion: 1, creating: false,
          thread: selectedId === "t-main" ? mainThread : null,
        }),
        readMainComposerState: () => ({ sending: false, stopping: false }),
        getMainPaneRef: key => (key === "prompt" ? mainPrompt : null),
        getMainPaneAttachments: () => ({ isLoading: () => false }),
        getMainConversationPane: () => ({ threadId: selectedId, state: { historyInitialized: false, creating: false }, applyQueueSnapshot: noop, reloadQueue: asyncNoop }),
        getConversationPanesForThread: tid => (tid === "t-side" ? [sidePane] : []),
        notifySidePanesReceiptChanged: noop,
      },
      "features/composer/drafts.js": {
        inputDraftEmpty: d => !d?.text && !d?.skills?.length && !d?.fileMentions?.length && !d?.inlineQuotes?.length && !d?.attachments?.length && !d?.quotes?.length && !d?.goalMode && !d?.scheduledAtMs,
        normalizeQueueInsertBeforeIds: v => (Array.isArray(v) && v.length ? [...v] : null),
        persistQueuedEditDraft: asyncNoop,
        persistQueuedEdits: noop,
        recoveryGeneration: 0,
        snapshotDraft: () => ({ ...emptyDraft(), text: mainPrompt.value }),
        storedDraft: tid => structuredClone(stored.get(tid) || emptyDraft()),
        storeDraft: (tid, draft) => stored.set(tid, structuredClone(draft)),
      },
      "features/composer/draft-restore.js": {
        restoreDraft: tid => { mainPrompt.value = stored.get(tid)?.text || ""; },
      },
      "features/composer/prompt-editor.js": {
        focusPromptEditor: noop,
        resizeComposerInput: noop,
        resizeEditorInput: noop,
      },
      "features/session/capabilities.js": {
        backendConnected: () => true,
        privateInputScope: () => "scope-real",
        threadReadOnly: () => false,
      },
      "features/session/instances.js": {
        activeInstanceId: () => "antigravity:local",
        conversationInstanceId: () => "antigravity:local",
        sessionInstanceEnabled: () => true,
      },
      "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
      "features/queue/sent-display.js": { confirmedSendDisplayFor: () => false },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: noop },
      "features/messages/message-edit.js": { editingMessage: null },
    },
  });

  const [coreStateMod, actionsMod, receiptCtxMod, queuedEditMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/conversation/receipt-context.js"),
    loader.importModule("features/queue/queued-edit.js"),
  ]);
  coreStateModRef = coreStateMod;
  receiptCtxModRef = receiptCtxMod;
  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "dev-real" }, capabilities: { queuedWithdrawDraft: true } });
  actionsMod.registerActions({
    closeComposerMenus: noop,
    updateComposer: () => { busyHistory.push(["main", coreStateModRef.getBusy()]); },
    mutate: async (action, payload) => {
      calls.push({ action, payload });
      return {
        ok: true, messageId: payload.messageId, queuedMessages: [], queuedEdits: [],
        draft: { prompt: payload.threadId === "t-side" ? "侧边排队消息" : "主面板排队消息", images: [], files: [] },
      };
    },
  });

  // 1) 主面板：beginReceiptActivity 立即将 busy 置为 true，不得自锁，完成后释放 busy
  assert.equal(await queuedEditMod.beginQueuedMessageEdit("t-main", mainThread.queuedMessages[0]), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, "removeQueued");
  assert.equal(mainPrompt.value, "主面板排队消息");
  assert.equal(coreStateMod.getBusy(), false, "取回结束后应释放主面板 busy");
  assert.ok(busyHistory.some(([surface, isBusy]) => surface === "main" && isBusy === true), "取回期间应真实进入 busy 态");

  // 2) 侧边面板：receiptActivityForThread("t-side").busy 为 true 时同样不得自锁
  assert.equal(await queuedEditMod.beginQueuedMessageEdit("t-side", sideThread.queuedMessages[0], sidePane), true);
  assert.equal(calls.length, 2);
  assert.equal(sidePrompt.value, "侧边排队消息");
  assert.equal(receiptCtxMod.receiptActivityForThread("t-side").busy, false, "取回结束后应释放侧边面板活动锁");
  assert.ok(busyHistory.some(([surface, isBusy]) => surface === "side" && isBusy === true), "侧边取回期间应真实进入 busy 态");

  // 3) 老服务端异步兜底准备期间：无外部并发应放行，注入外部并发写活动时应拦截 removeQueued
  coreStateMod.session.capabilities.queuedWithdrawDraft = false;
  fallbackGate = deferred();
  const concurrentRun = queuedEditMod.beginQueuedMessageEdit("t-main", { id: "q-race", text: "并发项", createdAt: 300 });
  const finishExternal = receiptCtxMod.beginReceiptActivity({ threadId: "t-main" }, "write");
  fallbackGate.resolve();
  assert.equal(await concurrentRun, false, "异步准备期间同线程插入外部并发写活动必须被 hasOtherBusy 拦截");
  assert.equal(calls.length, 2, "被并发拦截时不得继续发送 removeQueued");
  finishExternal();
  assert.equal(coreStateMod.getBusy(), false);

  fallbackGate = null;
  assert.equal(await queuedEditMod.beginQueuedMessageEdit("t-main", { id: "q-old-ok", text: "老服务兜底", createdAt: 400 }), true);
  assert.equal(calls.length, 3);
});


test("排队消息取回前超限检查（图片/文件/引用/目标引用互斥）与老服务端兜底本地化保护", async () => {
  const globals = createBaseBrowserGlobals();
  const prompt = makeEl("textarea");
  prompt.value = "原草稿";
  const calls = [], notices = [], stored = new Map();
  const currentDraft = {
    text: "原草稿",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    attachments: Array.from({ length: 8 }, (_, idx) => ({
      kind: "inline", name: `i${idx}.png`, mime: "image/png", dataUrl: "data:image/png;base64,AQID", size: 3,
    })),
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
  };
  const msgWithImg = {
    id: "q-img", text: "带图排队消息", clientUserMessageId: "c-img", createdAt: 200,
    remoteImages: [{ source: "inline:1", url: "data:image/png;base64,AQID", mime: "image/png", name: "extra.png" }],
    context: { prompt: "带图排队消息", imageAttachments: [{ src: "inline:1", name: "extra.png" }], fileAttachments: [] },
  };
  const mainState = {
    selectedId: "t-1", creating: false, selectionVersion: 1, queueVersion: 1,
    thread: { id: "t-1", backend: "codex", queuedMessages: [msgWithImg], queuedEdits: [] },
  };
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/notice.js": { notice: text => notices.push(text) },
      "ui/popup.js": { closePopup: noop },
      "attachments.js": {
        attachmentsFromQueuedMessage: async () => [
          { kind: "remote", name: "extra.png", mime: "image/png", url: "data:image/png;base64,AQID", source: "inline:1" },
        ],
      },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        readMainComposerState: () => ({ sending: false, stopping: false }),
        getMainPaneRef: key => (key === "prompt" ? prompt : null),
        getMainPaneAttachments: () => ({ isLoading: () => false }),
        getMainConversationPane: () => ({ threadId: "t-1", state: mainState, applyQueueSnapshot: noop, reloadQueue: asyncNoop }),
        getConversationPanesForThread: () => [],
      },
      "features/composer/drafts.js": {
        inputDraftEmpty: d => !d?.text && !d?.skills?.length && !d?.fileMentions?.length && !d?.inlineQuotes?.length && !d?.attachments?.length && !d?.quotes?.length && !d?.goalMode && !d?.scheduledAtMs,
        normalizeQueueInsertBeforeIds: v => (Array.isArray(v) && v.length ? [...v] : null),
        persistQueuedEditDraft: asyncNoop,
        persistQueuedEdits: noop,
        recoveryGeneration: 1,
        snapshotDraft: () => structuredClone(currentDraft),
        storedDraft: tid => stored.get(tid) || structuredClone(currentDraft),
        storeDraft: (tid, draft) => stored.set(tid, structuredClone(draft)),
      },
      "features/composer/draft-restore.js": {
        restoreDraft: tid => { prompt.value = stored.get(tid)?.text || ""; },
      },
      "features/composer/prompt-editor.js": { focusPromptEditor: noop, resizeComposerInput: noop, resizeEditorInput: noop },
      "features/session/capabilities.js": { backendConnected: () => true, privateInputScope: s => s?.device?.id || "", threadReadOnly: () => false },
      "features/session/instances.js": { activeInstanceId: () => "codex:local", conversationInstanceId: () => "codex:local", sessionInstanceEnabled: () => true },
      "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
      "features/queue/sent-display.js": { confirmedSendDisplayFor: () => false },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: err => notices.push(err.message) },
      "features/messages/message-edit.js": { editingMessage: null },
    },
  });

  const [coreStateMod, actionsMod, queuedEditMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/queue/queued-edit.js"),
  ]);
  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "dev-a" }, capabilities: { queuedWithdrawDraft: false } });
  actionsMod.registerActions({
    closeComposerMenus: noop,
    updateComposer: noop,
    mutate: async (action, payload) => {
      calls.push({ action, payload });
      return { ok: true, messageId: payload.messageId, queuedMessages: [], queuedEdits: [] };
    },
  });

  // 1) 图片超限（8 + 1 > 8）：提前拦截提示，绝不发 removeQueued 删原队列项
  assert.equal(await queuedEditMod.beginQueuedMessageEdit("t-1", msgWithImg), false);
  assert.equal(calls.length, 0, "合并超限时不得移除原排队项");
  assert.match(notices[0], /图片总数超过 8 张上限/);

  // 2) 目标模式草稿合并带引用的排队消息：提前拦截不删队列
  notices.length = 0;
  currentDraft.attachments = [];
  currentDraft.goalMode = "goal-1";
  const msgWithQuote = { id: "q-quote", text: "带引用", context: { quotes: [{ id: "qr1", kind: "message", text: "ctx" }] } };
  assert.equal(await queuedEditMod.beginQueuedMessageEdit("t-1", msgWithQuote), false);
  assert.equal(calls.length, 0);
  assert.match(notices[0], /目标模式.*不支持合并带引用/);

  // 3) 连接老服务端（响应不含 draft）：前端先本地化 dataUrl 图片为 inline 普通附件，再移出队列并合并进普通草稿
  notices.length = 0;
  currentDraft.goalMode = null;
  assert.equal(await queuedEditMod.beginQueuedMessageEdit("t-1", msgWithImg), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, "removeQueued");
  const saved = stored.get("t-1");
  assert.equal(saved.text, "原草稿\n带图排队消息");
  assert.equal(saved.attachments.length, 1);
  assert.equal(saved.attachments[0].kind, "inline");
  assert.equal(saved.attachments[0].name, "extra.png");
});


test("取回 Skill 还原原位置并保留同名手写标记，不把未知文本推断成 Skill", async () => {
  const globals = createBaseBrowserGlobals();
  const loader = createHarnessModuleLoader({ globals });
  const [inputContentMod, promptEditorMod] = await Promise.all([
    loader.importModule("features/composer/input-content.js"),
    loader.importModule("features/composer/prompt-editor.js"),
  ]);
  const skills = [{ name: "review", path: "/skills/review/SKILL.md", _offset: 2 }];
  const message = {
    text: "前文 $review 后文 $review",
    context: {
      skills: skills.map(({ name, path }) => ({ name, path })),
      composerDraft: { text: "前文后文 $review", skills },
    },
  };
  const restored = inputContentMod.queuedMessageInputDraft(message);
  assert.equal(restored.text, "前文后文 $review");
  assert.equal(restored.skills[0]._offset, 2);
  assert.equal(promptEditorMod.composerPrompt(restored.text, restored.skills), message.text);
  const legacy = inputContentMod.queuedMessageInputDraft({ text: "前文 $review 后文 $review", context: { skills: message.context.skills } });
  assert.equal(promptEditorMod.composerPrompt(legacy.text, legacy.skills), message.text);
  const handwritten = inputContentMod.queuedMessageInputDraft({ text: "$unknown 手写标记", context: { skills: [] } });
  assert.equal(handwritten.skills.length, 0);
  assert.equal(handwritten.text, "$unknown 手写标记");
});


test("完整排队编辑可打开 Skill 菜单，旧服务和历史编辑仍受各自能力保护", async () => {
  const globals = createBaseBrowserGlobals();
  const prompt = makeEl("textarea");
  prompt.value = "/";
  prompt.selectionStart = 1;
  prompt.selectionEnd = 1;
  globals.document.activeElement = prompt;

  const skillMenu = makeEl("div", "skill-menu");
  skillMenu.hidden = true;
  const modelMenu = makeEl("div", "model-menu");
  modelMenu.hidden = true;
  const fileMentionMenu = makeEl("div", "file-mention-menu");
  fileMentionMenu.hidden = true;
  let allowQueueCap = true;

  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
      "ui/icons.js": { icon: makeIcon },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { closePopup: noop, openPopup: noop },
      "features/composer/prompt-editor.js": {
        promptPlainText: el => el?.value || "",
        promptSelection: el => ({ start: el?.selectionStart ?? 0, end: el?.selectionEnd ?? 0 }),
        promptSlashSnapshot: el => ({
          value: el?.value || "",
          selectionStart: el?.selectionStart ?? 0,
          selectionEnd: el?.selectionEnd ?? 0,
          minStart: 0,
        }),
        getPromptPmView: () => null,
        sameSkills: () => true,
      },
      "features/session/capabilities.js": {
        queueCapability: () => allowQueueCap,
        privateInputScope: () => "dev-1",
        backendConnected: () => true,
        isClaude: () => false,
        isAntigravity: () => false,
        threadReadOnly: () => false,
      },
      "features/composer/skill-catalog.js": {
        availableSkillsForContext: () => [{ name: "review", path: "/skills/review/SKILL.md", description: "代码审查" }],
        skillCatalogs: new Map([["context:same", { loadedAt: Date.now(), items: [{ name: "review", path: "/skills/review/SKILL.md" }] }]]),
        skillScopeKey: value => `context:${value}`,
        skillCatalogUsable: () => true,
        catalogUsable: () => true,
        skillTargetForContext: () => ({ scope: "same", payload: {} }),
        skillCatalogErrorForScope: () => "",
        skillCatalogLoadingForScope: () => false,
        isSkillCatalogDegraded: () => false,
      },
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => true,
        claudeCommandSupported: () => true,
      },
      "core/pane-registry.js": {
        readMainSessionState: () => ({ selectedId: "thread-a", creating: false, thread: { id: "thread-a", backend: "codex" } }),
        canMainPaneTakeFocus: () => true,
      },
    },
  });

  const [coreStateMod, actionsMod, queueStateMod, msgEditMod, menuCtrlMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/messages/message-edit.js"),
    loader.importModule("features/composer/session-menu-controller.js"),
  ]);

  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "dev-1" }, capabilities: {} });
  actionsMod.registerActions({ loadSkillChoices: asyncNoop, loadPaneSkillChoices: asyncNoop });
  queueStateMod.setEditingQueuedMessage({ state: "editing", completeInput: true, threadId: "thread-a" });

  const lifecycleAbort = new AbortController();
  const controller = menuCtrlMod.createSessionMenuController({
    pane: { id: "main", mode: "main", primaryMain: true, visible: true, bindingEpoch: 1, root: makeEl("div"), isActiveThread: () => false },
    capabilities: { allowEdit: true, queuedEdit: true, allowCreating: true, writable: true, fixedThread: false },
    lifecycleAbort,
    getThreadId: () => "thread-a",
    isCreating: () => false,
    getDraftKey: () => "thread-a",
    dom: {
      form: makeEl("form"),
      prompt,
      skillMenu,
      modelMenu,
      fileMentionMenu,
      addBtn: makeEl("button"),
      modelBtn: makeEl("button"),
      projectSelect: makeEl("select"),
    },
    state: {
      selectedSkills: [],
      selectedFileMentions: [],
      selectedInlineQuotes: [],
      quotedReferences: [],
      selectedGoal: null,
      selectedScheduledAt: null,
      selectedModel: "",
      selectedEffort: "",
    },
    attachments: { hasAttachments: () => false, isLoading: () => false, canAddLocalInputs: () => false, chooseLocalInputs: asyncNoop, canAddImages: () => false, chooseImages: noop },
    isDisposed: () => false,
    isReadOnly: () => false,
    isPromptReadOnly: () => false,
    activeThread: () => ({ id: "thread-a", backend: "codex" }),
    activePaneBackend: () => "codex",
    activePaneInstanceId: () => "codex:local",
    effectiveModelId: () => "",
    effectiveEffort: () => "",
    rememberDraft: noop,
    updateComposer: noop,
    canTakeFocus: () => true,
    goalComposerReason: () => "",
  });
  registerCleanup(() => {
    controller.dispose();
    lifecycleAbort.abort();
  });

  controller.updateSkillMenu();
  assert.equal(skillMenu.hidden, false, "完整排队编辑应打开 Skill 菜单");

  allowQueueCap = false;
  controller.updateSkillMenu();
  assert.equal(skillMenu.hidden, true, "旧服务缺少队列能力时应关闭 Skill 菜单");

  allowQueueCap = true;
  msgEditMod.setEditingMessage({ threadId: "thread-a", messageId: "m-1" });
  controller.updateSkillMenu();
  assert.equal(skillMenu.hidden, true, "历史编辑态下应关闭 Skill 菜单");
});


test("Codex 执行或压缩期间发送不把新模型冻结进队列，停止或完成后新发送才使用保留的选择", async () => {
  for (const [active, compacting] of [[true, false], [false, true], [false, false]]) {
    const globals = createBaseBrowserGlobals();
    const prompt = makeEl("textarea");
    prompt.value = "后续消息";
    const mutated = [];
    const mainState = {
      selectedId: "thread",
      creating: false,
      selectionVersion: 1,
      queueVersion: 1,
      thread: { id: "thread", backend: "codex" },
      turns: new Map(),
    };
    const state = {
      selectedModel: "gpt-new",
      selectedEffort: "high",
      selectedSkills: [],
      selectedFileMentions: [],
      selectedInlineQuotes: [],
      quotedReferences: [],
      selectedGoal: null,
      selectedScheduledAt: null,
      modelChoiceVersion: 1,
      sending: false,
      stopping: false,
    };

    const loader = createHarnessModuleLoader({
      globals,
      mocks: {
        "ui/notice.js": { notice: noop },
        "ui/dialog.js": { confirmAction: async () => true },
        "ui/tooltip.js": { composerTooltips: { update: noop } },
        "platform.js": { isAndroidContainer: () => false },
        "diagnostics.js": { recordDiagnostic: noop },
        "core/util.js": { randomId: () => "same-message" },
        "core/pane-registry.js": {
          readMainSessionState: () => mainState,
          readMainComposerState: () => state,
          getMainPaneRef: key => (key === "prompt" ? prompt : null),
          getMainPaneAttachments: () => ({ isLoading: () => false, snapshot: () => [] }),
        },
        "features/composer/prompt-editor.js": {
          composerPrompt: text => String(text ?? ""),
          focusPromptEditor: noop,
          promptPlainText: el => el?.value ?? "",
          resizeEditorInput: noop,
          sameSkills: () => true,
          serializeComposerPromptParts: text => ({ prompt: String(text ?? ""), inlineQuotesWithRanges: [] }),
          syncSelectedSkillsFromPrompt: noop,
          writePromptContent: (el, v) => { if (el) el.value = String(v ?? ""); },
        },
        "features/composer/input-content.js": {
          composerInputContent: d => ({
            prompt: d.text,
            composerDraft: { text: d.text, skills: [] },
            quotes: [],
            images: [],
            files: [],
          }),
        },
        "features/session/capabilities.js": {
          backendCapability: () => true,
          backendConnected: () => true,
          claudeNativeQueue: () => false,
          privateInputScope: () => "scope",
          threadReadOnly: () => false,
        },
        "features/session/instances.js": {
          conversationInstanceId: () => "codex:local",
          sessionInstanceEnabled: () => true,
        },
        "features/session/action-capabilities.js": {
          antigravityCommandSupported: () => true,
          claudeCommandSupported: () => true,
        },
        "features/session/thread-cache.js": { currentThreadDisplay: () => mainState.thread, threadEphemeralState: () => false },
        "features/session/thread-display.js": { rememberThreadDisplay: noop },
        "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
        "features/conversation/stream-pacer.js": { flushStreamPacer: noop },
        "features/composer/send-timing.js": { beginSendTiming: noop },
      },
    });

    const [coreStateMod, actionsMod, compactionMod, sendCtrlMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("core/actions.js"),
      loader.importModule("features/conversation/compaction.js"),
      loader.importModule("features/composer/session-send-controller.js"),
    ]);

    coreStateMod.setConnected(true);
    coreStateMod.setSession({
      device: { id: "dev-1" },
      capabilities: { queueSendRecovery: true, compactionQueueSend: true },
    });
    if (compacting) {
      compactionMod.compactions.set("thread", { state: "running", nativeConfirmed: true, threadId: "thread" });
    }
    actionsMod.registerActions({
      mutate: async (action, payload) => {
        mutated.push({ action, payload });
        return { ok: true, queuedMessages: [], queuedEdits: [] };
      },
      applyQueuedSendResult: noop,
      loadModels: asyncNoop,
      loadSidebar: asyncNoop,
      resolvePending: noop,
      selectThread: asyncNoop,
    });

    const sendController = sendCtrlMod.createSessionSendController({
      pane: {
        id: "main",
        mode: "main",
        primaryMain: true,
        bindingEpoch: 1,
        streamKeyPrefix: "",
        state: mainState,
        isActiveThread: () => active,
        scheduleMessages: noop,
        reloadThread: asyncNoop,
      },
      capabilities: { allowCreating: true, writable: true, fixedThread: false },
      getThreadId: () => "thread",
      isCreating: () => false,
      getOwnerScope: () => "scope",
      getDraftKey: () => "thread",
      dom: {
        prompt,
        optimizeBtn: makeEl("button"),
        fastBtn: makeEl("button"),
        ownershipRetryBtn: makeEl("button"),
        ownershipReleaseBtn: makeEl("button"),
        projectSelect: null,
        permissionsBtn: null,
      },
      state,
      attachments: {
        isLoading: () => false,
        snapshot: () => [],
        hasAttachments: () => false,
        imagesPayload: () => [],
        localInputsPayload: () => [],
        clear: noop,
      },
      isDisposed: () => false,
      isScopeValid: () => true,
      isReadOnly: () => false,
      activeThread: () => mainState.thread,
      activePaneBackend: () => "codex",
      activePaneInstanceId: () => "codex:local",
      effectiveModelId: () => "gpt-new",
      effectiveEffort: () => "high",
      canTakeFocus: () => false,
      updateComposer: noop,
      renderPendingArea: noop,
      loadScheduledMessages: asyncNoop,
    });
    registerCleanup(() => sendController.dispose());

    await sendController.sendMessage();
    assert.equal(mutated.length, 1);
    const actualPayload = mutated[0].payload;
    assert.equal("sendAtMs" in actualPayload, false);
    assert.equal(actualPayload.model, active || compacting ? undefined : "gpt-new");
    assert.equal(actualPayload.reasoningEffort, active || compacting ? undefined : "high");
    assert.equal(state.selectedModel, "gpt-new");
    assert.equal(state.selectedEffort, "high");
  }
});


test("队列草稿发送完成保留新模型选择，不恢复为取回前的旧模型", async () => {
  const globals = createBaseBrowserGlobals();
  const prompt = makeEl("textarea");
  const edit = {
    threadId: "thread",
    editId: "edit",
    model: "gpt-old",
    effort: "low",
    backup: { text: "" },
    modelChoiceVersion: 1,
  };
  const mainState = { selectedId: "thread", thread: { id: "thread", queuedEdits: [{ editId: "edit" }] } };
  const composerState = { selectedModel: "gpt-new", selectedEffort: "high", modelChoiceVersion: 2 };
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        readMainComposerState: () => composerState,
        getMainPaneComposer: () => ({ state: composerState }),
        getMainPaneRef: key => (key === "prompt" ? prompt : null),
        getMainConversationPane: () => ({ removeQueuedEditFromState: noop }),
        getConversationPanesForThread: () => [],
      },
      "features/composer/drafts.js": {
        persistQueuedEdits: noop,
        persistQueuedEditDraft: asyncNoop,
        storeDraft: noop,
      },
      "features/composer/draft-restore.js": { restoreDraft: noop },
      "features/composer/prompt-optimization-state.js": { cancelPromptOptimizationForScope: noop, promptOptimizationScopeKey: () => "" },
    },
  });
  const [actionsMod, queueStateMod, queuedEditMod] = await Promise.all([
    loader.importModule("core/actions.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/queue/queued-edit.js"),
  ]);
  actionsMod.registerActions({ updateComposer: noop });
  queueStateMod.queuedEdits.set("thread", edit);
  queueStateMod.setEditingQueuedMessage(edit);

  queuedEditMod.finishQueuedMessageEdit(edit);
  assert.equal(queueStateMod.editingQueuedMessage, null);
  assert.equal(composerState.selectedModel, "gpt-new");
  assert.equal(composerState.selectedEffort, "high");
});


test("跨端不自动拉回服务端 queuedEdits，且升级自动清理旧版会话存储残留", async () => {
  const disk = createMemoryStorage({
    "elves-queue-edits": JSON.stringify([{ threadId: "main", editId: "old-1" }]),
  });
  const globals = createBaseBrowserGlobals({ sessionStorage: disk });
  const writes = [];
  const prompt = makeEl("textarea");
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "core/pane-registry.js": {
        readMainSessionState: () => ({
          selectedId: "main",
          thread: { id: "main", queuedEdits: [{ editId: "unfinished-edit", messageId: "queued-original", state: "editing", originalText: "取回时原文" }] },
        }),
        getMainPaneRef: () => prompt,
      },
      "features/composer/drafts.js": {
        persistInputDraft: async id => writes.push(id),
        persistQueuedEditDraft: asyncNoop,
        persistQueuedEdits: noop,
      },
    },
  });
  const [queueStateMod, queuedEditMod] = await Promise.all([
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/queue/queued-edit.js"),
  ]);

  assert.equal(queuedEditMod.restoreUnfinishedQueuedMessageEdit(), false, "不再把服务端遗留 queuedEdits 自动拉回任何端输入框");
  assert.equal(prompt.value, "");
  assert.equal(queueStateMod.editingQueuedMessage, null);
  assert.deepEqual(writes, []);

  queueStateMod.restoreQueuedEdits();
  assert.equal(disk.getItem("elves-queue-edits"), null, "restoreQueuedEdits 须清理旧版 elves-queue-edits 残留");
  assert.equal(queueStateMod.queuedEdits.size, 0);
});


test("普通队列消息恢复编辑不显示图片保留提示，原消息有图片时才显示资格", async () => {
  const loader = createHarnessModuleLoader({ globals: createBaseBrowserGlobals() });
  const { queuedEditHasOriginalImages } = await loader.importModule("features/composer/send-state.js");
  assert.equal(queuedEditHasOriginalImages({
    state: "editing", imageRemoval: false, imageEditing: false,
    attachments: [], originalImageSources: [],
  }), false);
  assert.equal(queuedEditHasOriginalImages({
    state: "editing", imageRemoval: false, imageEditing: false,
    attachments: [{ source: "remote-image" }], originalImageSources: ["remote-image"],
  }), true);
  assert.equal(queuedEditHasOriginalImages({
    state: "editing", imageRemoval: true, imageEditing: false,
    attachments: [], originalImageSources: ["remote-image"],
  }), true);
});


test("服务端遗留 queuedEdits 不在队列区渲染旧版编辑恢复提示，且不干扰普通草稿", async () => {
  const h = await createQueueDeliveryHarness([]);
  h.mainState.thread = {
    id: "main",
    queuedMessages: [],
    queuedEdits: [
      { state: "editing", editId: "legacy-1", messageId: "original", originalText: "旧内容" },
      { state: "unknown", editId: "legacy-2", messageId: "original-2", originalText: "旧未知" },
    ],
  };
  h.queueMod.renderQueueArea(h.root);
  assert.equal(h.root.querySelector(".queued-edit-recovery"), null);
  assert.equal(h.root.hidden, true);
});


test("服务端已返回编辑完成后，清理残留 queuedEdits 且待确认回执仍保留", async () => {
  const globals = createBaseBrowserGlobals();
  const removedDraftEdits = [];
  const mainState = { selectedId: "main", thread: { id: "main", queuedMessages: [], queuedEdits: [] } };
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
      "ui/icons.js": { icon: makeIcon },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, togglePopup: noop },
      "attachments.js": { renderQueuedMessageAttachments: () => null, attachmentsFromQueuedMessage: async () => [] },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        readMainComposerState: () => ({ modelChoiceVersion: 2 }),
        getMainConversationPane: () => ({ removeQueuedEditFromState: noop }),
        getConversationPanesForThread: () => [],
        getMainPaneRef: () => null,
      },
      "features/composer/drafts.js": {
        persistQueuedEdits: noop,
        persistQueuedEditDraft: async (value, remove) => {
          assert.equal(remove, true);
          removedDraftEdits.push(value.editId);
        },
        recoveryGeneration: 1,
      },
      "features/composer/draft-restore.js": {
        restoreDraft: noop,
        restoreQueuedMessageEdit: () => assert.fail("完成的编辑不能再次恢复"),
      },
      "features/composer/prompt-optimization-state.js": { cancelPromptOptimizationForScope: noop, promptOptimizationScopeKey: () => "" },
      "features/session/thread-cache.js": { currentThreadDisplay: () => mainState.thread },
    },
  });

  const [coreStateMod, actionsMod, queueStateMod, pendingStateMod, queueMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/queue/queue.js"),
  ]);
  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "device-a" }, capabilities: {} });
  actionsMod.registerActions({ renderQueueArea: noop, updateComposer: noop });

  const edit = {
    threadId: "main", editId: "finished-edit", deviceId: "device-a", state: "editing",
    message: { id: "original" }, originalText: "原文", text: "已修改", backup: { text: "" },
  };
  queueStateMod.queuedEdits.set("main", edit);
  pendingStateMod.setPending(null);
  queueMod.reconcileQueuedEditRecovery("main", []);
  await settle();
  assert.equal(queueStateMod.queuedEdits.size, 0);
  assert.deepEqual(removedDraftEdits, ["finished-edit"]);

  const pending = { action: "editQueued", deviceId: "device-a", payload: { threadId: "main", editId: "pending-edit" } };
  const waiting = { ...edit, editId: "pending-edit" };
  queueStateMod.queuedEdits.set("main", waiting);
  pendingStateMod.setPending(pending);
  queueMod.reconcileQueuedEditRecovery("main", []);
  await settle();
  assert.equal(queueStateMod.queuedEdits.get("main"), waiting);
  assert.deepEqual(removedDraftEdits, ["finished-edit"], "待确认编辑不能清理");
});


test("客户端重启后仅恢复普通草稿，旧版持久化 queue-edit 记录自动清理而不锁死输入框", async () => {
  const globals = createBaseBrowserGlobals();
  const prompt = makeEl("textarea");
  const ordinary = {
    text: "重启前保留的普通草稿", skills: [], fileMentions: [], inlineQuotes: [],
    attachments: [], quotes: [], goalMode: null, scheduledAtMs: null,
  };
  const disk = new Map([
    ["main", structuredClone(ordinary)],
    ["$queue-edit:legacy-edit", {
      threadId: "main", editId: "legacy-edit", deviceId: "shared-device", state: "editing",
      message: { id: "original-message" }, originalText: "旧取回原文", text: "旧取回内容",
      backup: { text: "", skills: [], attachments: [], goalMode: null },
      attachments: [], skills: [], recoveryScope: JSON.stringify(["shared-device", 1]),
    }],
  ]);
  const removedLegacy = [];
  const mainState = { selectedId: "main", creating: false, thread: { id: "main", queuedEdits: [] } };

  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
      "ui/notice.js": { notice: noop },
      "core/stores.js": {
        recoveryStore: {
          activate: asyncNoop,
          list: async (_scope, kind) => {
            if (kind === "draft") {
              return [...disk].filter(([id]) => !id.startsWith("$queue-edit:"))
                .map(([id, value]) => ({ id, value: structuredClone(value) }));
            }
            if (kind === "queue-edit") {
              return [...disk].filter(([id]) => id.startsWith("$queue-edit:"))
                .map(([id, value]) => ({ id: id.slice("$queue-edit:".length), value: structuredClone(value) }));
            }
            return [];
          },
          remove: async (_scope, kind, id) => {
            if (kind === "queue-edit") removedLegacy.push(id);
          },
          put: asyncNoop,
          clear: asyncNoop,
        },
      },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getMainPaneRef: key => (key === "prompt" ? prompt : null),
        getMainPaneAttachments: () => ({ setAttachments: noop }),
        getMainPaneComposer: () => null,
      },
      "features/composer/selected-skills.js": { renderSelectedSkills: noop },
      "features/conversation/receipt-registry.js": {
        allReceipts: () => [],
        receiptBelongsHere: () => false,
        receiptById: () => null,
        installReceipt: noop,
      },
    },
  });

  const [coreStateMod, queueStateMod, draftRestoreMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/composer/draft-restore.js"),
  ]);
  const session = { device: { id: "shared-device", createdAtMs: 1 } };
  coreStateMod.setSession(session);

  await draftRestoreMod.restorePrivateInputs(session);
  await settle();
  draftRestoreMod.restoreDraft("main");
  assert.equal(prompt.value, "重启前保留的普通草稿");
  assert.equal(queueStateMod.queuedEdits.size, 0, "旧版 queue-edit 不得复活到 queuedEdits");
  assert.deepEqual(removedLegacy, ["legacy-edit"], "旧版 IndexedDB queue-edit 必须自动清理");
});


test("另一窗口结束队列编辑时直接清理编辑记录且不生成冲突提示，同时不把旧普通草稿备份写回", async () => {
  const globals = createBaseBrowserGlobals();
  const edit = {
    threadId: "main", editId: "edit", deviceId: "device", state: "editing",
    text: "本页修改", skills: [{ name: "review", path: "/skill", _offset: 1 }],
    attachments: [{ kind: "remote-file", name: "资料.txt", source: "a".repeat(64) }],
    backup: { text: "过期备份" },
  };
  const removed = [];
  const prompt = makeEl("textarea");
  prompt.value = edit.text;
  const mainState = { selectedId: "main", thread: { id: "main", queuedEdits: [] } };

  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/notice.js": { notice: message => assert.fail(message) },
      "core/stores.js": {
        recoveryStore: {
          put: async () => assert.fail("不再写入 queue-edit-ended 冲突恢复记录"),
          remove: async (_scope, kind, id) => {
            if (kind === "queue-edit") removed.push(id);
          },
        },
      },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        readMainComposerState: () => ({ modelChoiceVersion: 2 }),
        getMainPaneRef: key => (key === "prompt" ? prompt : null),
        getMainConversationPane: () => ({ removeQueuedEditFromState: noop }),
        getConversationPanesForThread: () => [],
      },
      "features/composer/draft-restore.js": {
        restoreDraft: () => { prompt.value = "另一窗口的新普通草稿"; },
      },
      "features/composer/prompt-optimization-state.js": { cancelPromptOptimizationForScope: noop, promptOptimizationScopeKey: () => "" },
      "features/session/thread-cache.js": { threadEphemeralState: () => false },
    },
  });

  const [coreStateMod, actionsMod, draftsMod, queueStateMod, queuedEditMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/queue/queued-edit.js"),
  ]);
  coreStateMod.setSession({ device: { id: "device" } });
  draftsMod.setRecoveryScope("scope");
  actionsMod.registerActions({ updateComposer: noop });
  queueStateMod.queuedEdits.set("main", edit);
  queueStateMod.setEditingQueuedMessage(edit);

  queuedEditMod.finishQueuedMessageEdit(edit);
  await settle();
  assert.deepEqual(removed, ["edit"]);
  assert.equal(draftsMod.failedInputRecoveries.size, 0);
  assert.equal(prompt.value, "另一窗口的新普通草稿");
  assert.equal(queueStateMod.editingQueuedMessage, null);
  assert.equal(draftsMod.drafts.has("main"), false, "不能用旧 backup 覆盖其他窗口的新草稿");
  assert.equal(draftsMod.drafts.size, 0, "普通草稿表不得被旧 backup 写入");
  assert.equal(draftsMod.skillDrafts.size, 0, "Skill 草稿表不得被旧 backup 写入");
  assert.equal(draftsMod.attachmentDrafts.size, 0, "附件草稿表不得被旧 backup 写入");
});


test("启动恢复与输入恢复横幅自动清理并忽略历史遗留的 queue-edit-ended 提示", async () => {
  const removedIds = [];
  const legacy = {
    id: "queue-old", action: "send", payload: { threadId: "main" }, deviceId: "dev",
    recoveryScope: '["dev",1]', recoveryReason: "queue-edit-ended",
    draft: { text: "旧冲突稿", skills: [], attachments: [] },
  };
  const realFailed = {
    id: "send-fail", action: "send", payload: { threadId: "main" }, deviceId: "dev",
    recoveryScope: '["dev",1]',
    draft: { text: "真发送失败", skills: [], attachments: [] },
  };
  const otherScopeFailed = {
    id: "other-fail", action: "send", payload: { threadId: "main" }, deviceId: "other-dev",
    recoveryScope: '["other-dev",2]', sessionRecovery: true,
    draft: { text: "其他授权失败稿", skills: [], attachments: [] },
  };
  const disk = createMemoryStorage({
    "elves-failed-inputs": JSON.stringify([legacy, { ...realFailed, sessionRecovery: true }, otherScopeFailed]),
  });
  const globals = createBaseBrowserGlobals({ sessionStorage: disk });
  const pendingArea = makeEl("div", "pending-area");
  const mainState = { selectedId: "main", creating: false, thread: { id: "main", backend: "codex" } };

  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { $: () => null, element: makeEl, button: makeBtn },
      "ui/button.js": { createButton: opts => makeBtn(opts.label || "", opts.accessibleLabel || "", opts.onClick) },
      "ui/icons.js": { icon: makeIcon },
      "ui/notice.js": { notice: noop },
      "ui/dialog.js": { confirmAction: async () => true, createModalDialog: noop },
      "ui/datetime.js": { closeDateTimePicker: noop },
      "ui/popup.js": { closePopup: noop },
      "ui/tooltip.js": { composerTooltips: { update: noop, close: noop } },
      "core/stores.js": {
        recoveryStore: {
          activate: asyncNoop,
          list: async (_scope, kind) => (kind === "failed"
            ? [{ id: legacy.id, value: structuredClone(legacy) }, { id: realFailed.id, value: structuredClone(realFailed) }]
            : []),
          remove: async (_scope, kind, id) => { if (kind === "failed") removedIds.push(id); },
          put: asyncNoop,
          clear: asyncNoop,
        },
      },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getMainPaneRef: () => null,
      },
      "features/conversation/receipt-registry.js": {
        allReceipts: () => [],
        receiptBelongsHere: () => false,
        receiptById: () => null,
        receiptForPayload: () => null,
        installReceipt: noop,
      },
      "features/conversation/receipt-context.js": {
        receiptActivityForThread: () => null,
        receiptActivityForPayload: () => null,
      },
      "features/approvals.js": { renderApprovals: noop },
      "features/claude-notices.js": { renderClaudeControlNotices: noop },
      "features/conversation/compaction.js": { compactionLocked: () => false, currentCompaction: () => null, renderCompactionBanner: noop },
      "features/goal/composer-submission.js": { manuallyResolveGoalComposer: asyncNoop, renderGoalComposerRecovery: noop },
      "features/goal/status.js": { createGoalStatusController: () => ({ render: noop, stopTimer: noop, onRebind: noop, dispose: noop }) },
      "features/session/related.js": { renderRelatedOperationStatus: noop },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
    },
  });

  const [coreStateMod, draftsMod, draftRestoreMod, auxCtrlMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/composer/draft-restore.js"),
    loader.importModule("features/composer/session-aux-controller.js"),
  ]);

  const session = { device: { id: "dev", createdAtMs: 1 } };
  coreStateMod.setConnected(true);
  coreStateMod.setSession(session);
  draftsMod.setRecoveryGeneration(1);
  draftsMod.setRecoveryScope('["dev",1]');

  draftsMod.restoreSmallInputRecoveries();
  assert.equal(draftsMod.failedInputRecoveries.has(legacy.id), false, "sessionStorage 中的旧 queue-edit-ended 应被丢弃");
  assert.equal(draftsMod.failedInputRecoveries.has(realFailed.id), true);
  assert.equal(draftsMod.failedInputRecoveries.has(otherScopeFailed.id), false, "其他授权的记录不能载入当前作用域内存");
  const storedAfterRestore = JSON.parse(disk.getItem("elves-failed-inputs"));
  assert.deepEqual(
    storedAfterRestore.map(item => item.id),
    [realFailed.id, otherScopeFailed.id],
    "清理旧 queue-edit-ended 时不得误删其他授权作用域的有效恢复记录"
  );

  draftsMod.failedInputRecoveries.clear();
  await draftRestoreMod.restorePrivateInputs(session);
  await settle();
  assert.deepEqual(removedIds, [legacy.id], "IndexedDB 中的历史 queue-edit-ended 记录应自动清理");
  assert.equal(draftsMod.failedInputRecoveries.has(legacy.id), false);
  assert.equal(draftsMod.failedInputRecoveries.has(realFailed.id), true);

  // 即使内存里人为塞入 queue-edit-ended，渲染层也不得再展示该提示，且不能遮挡后续有效失败记录。
  const aux = auxCtrlMod.createSessionAuxController({
    pane: { id: "main", primaryMain: true, visible: true, disposed: false, capabilities: { allowCreating: true, queuedEdit: true, allowEdit: true }, scheduleMessages: noop },
    capabilities: { allowCreating: true, queuedEdit: true, allowEdit: true },
    getThreadId: () => "main",
    isCreating: () => false,
    getOwnerScope: () => '["dev",1]',
    getDraftKey: () => "main",
    dom: {
      prompt: makeEl("textarea"),
      queuedArea: makeEl("section"),
      scheduledArea: makeEl("section"),
      goalArea: makeEl("section"),
      pendingArea,
      approvalArea: makeEl("section"),
      metricsNode: makeEl("div"),
    },
    state: { sending: false, stopping: false, selectedGoal: null, selectedScheduledAt: null },
    attachments: { isLoading: () => false },
    isDisposed: () => false,
    isScopeValid: () => true,
    isMissing: () => false,
    isReadOnly: () => false,
    activeThread: () => mainState.thread,
    activePaneBackend: () => "codex",
    activePaneInstanceId: () => "codex:local",
    getPendingReceipt: () => null,
    canTakeFocus: () => false,
    draftSnapshot: () => ({ text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null }),
    rememberDraft: noop,
    restoreDraft: noop,
    updateComposer: noop,
  });
  registerCleanup(() => aux.dispose());

  draftsMod.failedInputRecoveries.clear();
  draftsMod.failedInputRecoveries.set(legacy.id, legacy);
  aux.renderPendingArea();
  assert.equal(pendingArea.children.length, 0);

  draftsMod.failedInputRecoveries.set(realFailed.id, realFailed);
  aux.renderPendingArea();
  assert.equal(pendingArea.children.length, 1, "排在前面的 queue-edit-ended 不得遮挡有效发送失败恢复横幅");
  assert.match(pendingArea.children[0].text, /上次发送失败/);
});


test("压缩期间的队列编辑保留发送按钮、输入框和附件操作", async () => {
  const h = await createComposerFeedbackHarness({ editingQueued: true });
  h.compactionMod.compactions.set("owned-thread", { state: "running", nativeConfirmed: true, threadId: "owned-thread" });
  h.composer.updateComposer();
  assert.equal(h.send.disabled, false);
  assert.equal(h.send.dataset.action, "send");
  assert.equal(h.prompt.disabled, false);
  assert.equal(h.getAttachmentsDisabled(), false);
});


test("已确认压缩先于线程执行状态到达时，空输入显示可用停止按钮，有内容仍可排队发送", async () => {
  const h = await createComposerFeedbackHarness({ editingQueued: false });
  h.coreStateMod.setSession({
    device: { id: "device-a" },
    capabilities: { fastMode: true, serviceFastMode: true },
  });
  const fastOwner = JSON.stringify(["device-a", "codex:local", h.coreStateMod.getNativeConnectionVersion()]);
  h.optionsStateMod.setModelDefaults({
    fastModeOwner: fastOwner,
    fastModeAvailability: { available: true },
    fastModelAliases: ["gpt-5.4"],
  });
  const prefKey = JSON.stringify([fastOwner, "owned-thread"]);
  h.optionsStateMod.remoteFastWrites.set(prefKey, { key: prefKey });
  h.compactionMod.compactions.set("owned-thread", { state: "running", nativeConfirmed: true, threadId: "owned-thread" });

  h.composer.updateComposer();
  assert.equal(h.send.dataset.action, "stop");
  assert.equal(h.send.disabled, false, "Fast 保存和排队发送能力缺失均不能禁用停止压缩");
  h.optionsStateMod.remoteFastWrites.clear();
  assert.ok(h.send.querySelector(".stop"));
  assert.equal(h.send.attributes["aria-label"], "停止压缩");
  assert.equal(h.send.title, "停止压缩");

  h.coreStateMod.session.capabilities.compactionQueueSend = true;
  for (const [promptValue, hasAttachments] of [["补充消息", false], ["", true]]) {
    h.prompt.value = promptValue;
    h.setHasAttachments(hasAttachments);
    h.composer.updateComposer();
    assert.equal(h.send.dataset.action, "send");
    assert.equal(h.send.disabled, false);
    assert.ok(h.send.querySelector(".arrowUp"));
    assert.equal(h.send.attributes["aria-label"], "发送到原生消息队列");
  }

  h.prompt.value = "";
  h.setHasAttachments(false);
  h.compactionMod.compactions.set("owned-thread", { state: "idle", threadId: "owned-thread" });
  h.composer.updateComposer();
  assert.equal(h.send.dataset.action, "send");
  assert.equal(h.send.disabled, true, "压缩结束后恢复空输入的发送禁用状态");
});


test("设置了定时发送时只有标记仍可停止，有正文可在执行中保存且不受旧会话执行限制", async () => {
  const h = await createComposerFeedbackHarness({ editingQueued: false });
  h.composer.state.selectedScheduledAt = 1;
  h.compactionMod.compactions.set("owned-thread", { state: "idle", threadId: "owned-thread" });
  h.setActive(true);
  h.composer.updateComposer();
  assert.equal(h.send.dataset.action, "stop", "还没有正文时保留停止按钮");
  assert.equal(h.send.attributes["aria-label"], "停止生成");

  h.prompt.value = "晚点发";
  // 真实 prompt.value setter 按重置整稿语义清空 scheduledAt；用户在定时标记下输入正文时仍保留 selectedScheduledAt。
  h.composer.state.selectedScheduledAt = 1;
  h.mainState.thread = { ...h.mainState.thread, backend: "claude" };
  h.setClaudeNativeQueue(false);
  h.composer.updateComposer();
  assert.equal(h.send.dataset.action, "send");
  assert.equal(h.send.disabled, false, "定时发送只是保存，不受执行中旧 Claude 会话限制");
  assert.equal(h.send.title, "设置定时发送：今天 23:00");
});


test("未确认或未知压缩保留发送锁定，已确认压缩仍受只读和离线限制", async () => {
  const h = await createComposerFeedbackHarness({ editingQueued: false });
  const writes = [];
  h.setMutate(async (...input) => { writes.push(input); });

  for (const state of ["pending", "unknown"]) {
    h.compactionMod.compactions.set("owned-thread", { state, threadId: "owned-thread" });
    h.composer.updateComposer();
    assert.equal(h.send.dataset.action, "send");
    assert.equal(h.send.disabled, true);
    await h.composer.stopGeneration();
  }
  assert.equal(writes.length, 0);

  h.compactionMod.compactions.set("owned-thread", { state: "running", threadId: "owned-thread" });
  for (const lockedBy of ["read-only", "offline"]) {
    h.setReadOnly(lockedBy === "read-only");
    h.coreStateMod.setConnected(lockedBy !== "offline");
    h.composer.updateComposer();
    assert.equal(h.send.dataset.action, "stop");
    assert.equal(h.send.disabled, true);
    await h.composer.stopGeneration();
  }
  assert.equal(writes.length, 0);
});


test("停止压缩实际提交当前会话停止请求，在途重复点击不重复提交，回读后恢复发送状态", async () => {
  for (const compaction of [
    { state: "running" },
    { state: "pending", acknowledged: true },
    { state: "pending", nativeConfirmed: true },
  ]) {
    const h = await createComposerFeedbackHarness({ editingQueued: false });
    const response = deferred();
    const writes = [];
    h.compactionMod.compactions.set("owned-thread", { ...compaction, threadId: "owned-thread" });
    h.composer.updateComposer();
    h.setMutate(async (action, payload) => {
      writes.push({ action, ...payload });
      return response.promise;
    });
    let reloaded = 0;
    h.setReloadThread(async () => {
      reloaded++;
      h.compactionMod.compactions.set("owned-thread", { state: "idle", threadId: "owned-thread" });
    });

    const operation = h.composer.stopGeneration();
    assert.equal(h.composer.state.stopping, true);
    assert.equal(h.send.disabled, true);
    await h.composer.stopGeneration();
    assert.deepEqual(writes, [{ action: "stop", threadId: "owned-thread" }]);
    response.resolve({ ok: true });
    await operation;
    assert.equal(reloaded, 1);
    assert.equal(h.composer.state.stopping, false);
    assert.equal(h.send.dataset.action, "send");
    assert.equal(h.send.disabled, true);
  }
});


test("AGY 停止仅提示请求已发送，原生已结束和发送失败保留各自回执", async () => {
  for (const [response, expected] of [
    [{ ok: true, stopRequested: true }, "已请求停止"],
    [{ ok: true, stopped: true }, "本轮已结束"],
    [new Error("Antigravity 停止请求发送失败"), "Antigravity 停止请求发送失败"],
  ]) {
    const h = await createComposerFeedbackHarness({ editingQueued: false });
    h.setActive(true);
    h.mainState.thread = { ...h.mainState.thread, backend: "antigravity" };
    h.compactionMod.compactions.set("owned-thread", { state: "idle", threadId: "owned-thread" });
    h.setMutate(async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    h.setReloadThread(asyncNoop);
    await h.composer.stopGeneration();
    assert.equal(h.notices[0][0], expected);
    assert.equal(h.notices.some(([text]) => text === "已停止"), false);
    assert.equal(h.composer.state.stopping, false);
    assert.equal(h.getActive(), true, "发送停止请求本身不能提前改写原生执行状态");
    if (response instanceof Error) assert.equal(h.notices[0][1], true);
  }
});


test("AGY 点击停止后释放 stopping 必须补调 scheduleMessages 重绘消息编辑按钮（AGY-003）", async () => {
  const h = await createComposerFeedbackHarness({ editingQueued: false });
  const threadId = "antigravity-stop-edit-1";
  const turnId = "agy-turn-stop-1";
  const messageId = `${turnId}-user`;
  const userItem = {
    id: messageId,
    type: "userMessage",
    messageMetadata: { turnId, messageId, editable: false },
  };
  const renderSnapshots = [];
  const computeCanEdit = phase => {
    const allowed = h.mainState.thread?.capabilities?.messageEdit === true
      && h.mainState.thread?.messageEditReady === true
      && !(h.mainState.thread?.requests?.length);
    const state = messageActionState({
      item: userItem,
      readOnly: !allowed,
      turnInProgress: h.getActive(),
      editSupported: !h.composer.state.stopping && allowed,
    });
    const snap = { phase, stopping: h.composer.state.stopping, canEdit: state.canEdit };
    renderSnapshots.push(snap);
    return snap;
  };

  h.mainState.selectedId = threadId;
  h.setActive(true);
  h.mainState.thread = {
    id: threadId,
    backend: "antigravity",
    status: { type: "active" },
    capabilities: { messageEdit: true, messageEditHistory: false },
    messageEditReady: false,
    editableMessage: null,
    requests: [],
  };
  h.setMutate(async () => ({ ok: true, threadId, stopRequested: true }));
  h.setReloadThread(async () => {
    // 模拟停止回执后 turn/completed 合并进同一轮 await reloadThread()：后端已放行编辑，但 stopping 仍为 true。
    h.setActive(false);
    h.mainState.thread = {
      ...h.mainState.thread,
      status: { type: "idle" },
      messageEditReady: true,
      editableMessage: { turnId, messageId, editable: true },
    };
    userItem.messageMetadata = { turnId, messageId, editable: true };
    computeCanEdit("inside-reloadThread");
  });
  h.setScheduleMessages(() => {
    computeCanEdit("after-stop-finally");
  });

  await h.composer.stopGeneration();
  assert.equal(h.composer.state.stopping, false);
  assert.equal(renderSnapshots.length, 2, "finally 解除 stopping 后必须补调一次 scheduleMessages");
  assert.deepEqual(renderSnapshots[0], { phase: "inside-reloadThread", stopping: true, canEdit: false });
  assert.deepEqual(renderSnapshots[1], { phase: "after-stop-finally", stopping: false, canEdit: true });

  // 停止失败分支同样必须在解除 stopping 后补调 scheduleMessages，不留下卡死状态。
  const failRenders = [];
  h.setActive(true);
  h.setMutate(async () => { throw new Error("停止失败"); });
  h.setScheduleMessages(() => failRenders.push(h.composer.state.stopping));
  await h.composer.stopGeneration();
  assert.deepEqual(failRenders, [false], "停止失败退出 finally 时同样应在 stopping=false 后重绘消息");

  // 停止进行中切换主会话：旧会话 finally 不得误清已切换后新会话的 stopping，也不得向新会话误派发 scheduleMessages。
  const switchMutateA = deferred();
  const switchMutateB = deferred();
  const switchRenders = [];
  h.mainState.selectedId = "antigravity-stop-a";
  h.mainState.selectionVersion = 1;
  h.setActive(true);
  h.mainState.thread = { id: "antigravity-stop-a", backend: "antigravity", status: { type: "active" } };
  h.setMutate((_action, payload) => (payload.threadId === "antigravity-stop-a" ? switchMutateA.promise : switchMutateB.promise));
  h.setReloadThread(asyncNoop);
  h.setScheduleMessages(() => switchRenders.push(h.mainState.selectedId));

  const pendingStopA = h.composer.stopGeneration();
  assert.equal(h.composer.state.stopping, true);
  // 模拟切换至会话 B（bindingEpoch 推进、onRebind 重置局部 stopping）并在 B 上发起独立停止。
  h.mainState.selectedId = "antigravity-stop-b";
  h.mainState.selectionVersion = 2;
  h.mainState.thread = { id: "antigravity-stop-b", backend: "antigravity", status: { type: "active" } };
  h.composer.state.stopping = false;
  const pendingStopB = h.composer.stopGeneration();
  assert.equal(h.composer.state.stopping, true);
  switchMutateA.resolve({ ok: true, threadId: "antigravity-stop-a", stopRequested: true });
  await pendingStopA;
  assert.equal(h.composer.state.stopping, true, "旧会话 A 停止收尾不得误清当前会话 B 进行中的 stopping");
  assert.deepEqual(switchRenders, [], "旧会话 A 停止收尾不得向已切换的会话 B 误触发 scheduleMessages");
  switchMutateB.resolve({ ok: true, threadId: "antigravity-stop-b", stopRequested: true });
  await pendingStopB;
  assert.equal(h.composer.state.stopping, false);
  assert.deepEqual(switchRenders, ["antigravity-stop-b"]);
});


test("取回排队消息后沿用普通输入和发送入口，修改或清空均不自动恢复队列", async () => {
  const h = await createComposerFeedbackHarness({ editingQueued: true });
  for (const active of [false, true]) {
    h.setActive(active);
    h.queueStateMod.setEditingQueuedMessage(null);
    h.composer.updateComposer();
    const placeholder = h.prompt.placeholder;
    h.queueStateMod.setEditingQueuedMessage(h.edit);
    for (const value of ["继续修改的排队消息", ""]) {
      h.prompt.value = value;
      h.prompt.oninput({});
      h.composer.updateComposer();
      assert.equal(h.prompt.placeholder, placeholder);
      assert.equal(h.send.dataset.action, "send");
      assert.equal(h.send.dataset.queuedEditState, "editing");
      assert.equal(h.send.attributes["aria-label"], "发送消息");
      assert.equal(h.send.title, "发送消息（Ctrl + Enter）");
      assert.ok(h.send.querySelector(".arrowUp"));
      assert.equal(h.send.disabled, !value);
      assert.equal(h.edit.state, "editing");
      assert.equal(h.edit.text, value);
      assert.deepEqual(h.submissions, [], "输入变化不能恢复原消息或发出新消息");
    }
  }
});


test("排队消息取回失败（409/网络错误）时不改动普通草稿并刷新队列，侧边面板同样对等取回为普通草稿", async () => {
  const globals = createBaseBrowserGlobals();
  const mainPrompt = makeEl("textarea");
  mainPrompt.value = "原草稿";
  const sidePrompt = makeEl("textarea");
  const emptyDraft = () => ({ text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null });
  const stored = new Map([["t-side", emptyDraft()]]);
  const notices = [];
  let mainReloads = 0;
  let shouldFail = true;
  const msg = { id: "q-side-1", text: "侧边排队内容", clientUserMessageId: "cs-1", createdAt: 300 };
  const sidePane = {
    id: "side-1",
    primaryMain: false,
    threadId: "t-side",
    bindingEpoch: 1,
    disposed: false,
    state: { thread: { id: "t-side", backend: "codex", queuedMessages: [msg], queuedEdits: [] }, queueVersion: 1 },
    applyQueueSnapshot: noop,
    reloadQueue: asyncNoop,
    composer: {
      refs: { prompt: sidePrompt },
      state: { sending: false, stopping: false },
      attachments: { isLoading: () => false },
      draftSnapshot: () => ({ ...emptyDraft(), text: sidePrompt.value }),
      restoreDraft: tid => { sidePrompt.value = stored.get(tid)?.text || ""; },
      closeMenus: noop,
      updateComposer: noop,
    },
  };
  const mainState = {
    selectedId: "t-main", creating: false, selectionVersion: 1, queueVersion: 1,
    thread: { id: "t-main", backend: "codex", queuedMessages: [msg], queuedEdits: [] },
  };
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/notice.js": { notice: text => notices.push(text) },
      "ui/popup.js": { closePopup: noop },
      "attachments.js": { attachmentsFromQueuedMessage: async () => [] },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        readMainComposerState: () => ({ sending: false, stopping: false }),
        getMainPaneRef: key => (key === "prompt" ? mainPrompt : null),
        getMainPaneAttachments: () => ({ isLoading: () => false }),
        getMainConversationPane: () => ({
          threadId: "t-main",
          state: mainState,
          applyQueueSnapshot: noop,
          reloadQueue: async () => { mainReloads += 1; },
        }),
        getConversationPanesForThread: tid => (tid === "t-side" ? [sidePane] : []),
        notifySidePanesReceiptChanged: noop,
      },
      "features/composer/drafts.js": {
        inputDraftEmpty: d => !d?.text && !d?.skills?.length && !d?.fileMentions?.length && !d?.inlineQuotes?.length && !d?.attachments?.length && !d?.quotes?.length && !d?.goalMode && !d?.scheduledAtMs,
        normalizeQueueInsertBeforeIds: v => (Array.isArray(v) && v.length ? [...v] : null),
        persistQueuedEditDraft: asyncNoop,
        persistQueuedEdits: noop,
        recoveryGeneration: 1,
        snapshotDraft: () => ({ ...emptyDraft(), text: mainPrompt.value }),
        storedDraft: tid => structuredClone(stored.get(tid) || emptyDraft()),
        storeDraft: (tid, draft) => stored.set(tid, structuredClone(draft)),
      },
      "features/composer/draft-restore.js": {
        restoreDraft: tid => { mainPrompt.value = stored.get(tid)?.text || ""; },
      },
      "features/composer/prompt-editor.js": { focusPromptEditor: noop, resizeComposerInput: noop, resizeEditorInput: noop },
      "features/session/capabilities.js": { backendConnected: () => true, privateInputScope: s => s?.device?.id || "", threadReadOnly: () => false },
      "features/session/instances.js": { activeInstanceId: () => "codex:local", conversationInstanceId: () => "codex:local", sessionInstanceEnabled: () => true },
      "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
      "features/queue/sent-display.js": { confirmedSendDisplayFor: () => false },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/pending-state.js": { pending: null, reportMutationError: err => notices.push(err.message) },
      "features/messages/message-edit.js": { editingMessage: null },
    },
  });

  const [coreStateMod, actionsMod, queueStateMod, queuedEditMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/queue/queued-edit.js"),
  ]);
  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "dev-s" }, capabilities: { queuedWithdrawDraft: true } });
  actionsMod.registerActions({
    closeComposerMenus: noop,
    updateComposer: noop,
    mutate: async (_action, payload) => {
      if (shouldFail) throw Object.assign(new Error("队列消息已变化"), { code: 409 });
      return { ok: true, messageId: payload.messageId, queuedMessages: [], queuedEdits: [], draft: { prompt: "侧边排队内容" } };
    },
  });

  // 1) 主面板取回失败：保留原草稿、报原错、刷新队列
  assert.equal(await queuedEditMod.beginQueuedMessageEdit("t-main", msg), false);
  assert.equal(mainPrompt.value, "原草稿");
  assert.equal(notices[0], "队列消息已变化");
  assert.equal(mainReloads, 1);

  // 2) 侧边面板取回成功：直接写入侧边普通草稿，无 editingQueuedMessage
  shouldFail = false;
  assert.equal(await queuedEditMod.beginQueuedMessageEdit("t-side", msg, sidePane), true);
  assert.equal(sidePrompt.value, "侧边排队内容");
  assert.equal(queueStateMod.editingQueuedMessage, null);
});


test("其他编辑身份的请求不显示当前发送进度，取回期间禁用发送但不改变按钮用途", async () => {
  const h = await createComposerFeedbackHarness({ editingQueued: true });
  h.coreStateMod.setBusy(true);
  h.queueStateMod.queuedActionBusy.add(`${h.edit.threadId}:${h.edit.message.id}`);
  h.pendingStateMod.setPending({
    action: "cancelQueuedEdit",
    deviceId: "device-a",
    payload: { threadId: h.edit.threadId, editId: "other-edit" },
  });
  h.composer.updateComposer();
  assert.equal(h.status.textContent, "");
  assert.equal(h.send.dataset.action, "send");
  assert.equal(h.send.querySelector(".send-sending-icon"), null);

  h.edit.state = "starting";
  h.pendingStateMod.pending.payload.editId = h.edit.editId;
  h.composer.updateComposer();
  assert.equal(h.status.textContent, "");
  assert.equal(h.send.dataset.action, "send");
  assert.equal(h.send.disabled, true);
  assert.equal(h.send.dataset.queuedEditState, "starting");
  assert.equal(h.send.querySelector(".send-sending-icon"), null);
});


// ===========================================================================
// Group 2 Helper：真实 features/approval-requests.js + features/approval-state.js
// ===========================================================================

async function createQuestionReceiptHarness(readReceipt, { seedPendingReceipt = true } = {}) {
  const writes = [];
  const calls = [];
  const reloads = [];
  const disk = createMemoryStorage();
  const origSetItem = disk.setItem.bind(disk);
  disk.setItem = (name, value) => {
    writes.push({ name, value });
    origSetItem(name, value);
  };
  const globals = createBaseBrowserGlobals({ sessionStorage: disk });

  const key = JSON.stringify(["device-a", "thread-a", "question-a"]);
  const record = {
    id: "receipt-a",
    deviceId: "device-a",
    threadId: "thread-a",
    requestId: "question-a",
    state: "unknown",
  };
  const mainState = {
    selectedId: "thread-a",
    questionVersion: 0,
    notifiedQuestions: null,
    thread: {
      id: "thread-a",
      requests: [
        { id: "question-a", method: "remote/requestUserInputAsync" },
        { id: "question-new", method: "remote/requestUserInputAsync" },
      ],
    },
  };
  let approvalStateModRef = null;
  const mainPane = {
    id: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    applyAsyncQuestionResolved(requestId, { threadId } = {}) {
      if (mainState.thread?.id !== threadId) return;
      const nextAsync = (mainState.thread.requests || []).filter(
        r => r?.method === "remote/requestUserInputAsync" && r.id !== requestId
      );
      approvalStateModRef.replaceAsyncQuestions(mainState.thread, nextAsync);
    },
  };

  const { operationErrorState, receiptResultState } = await getApiPureHelpers();
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "features/api.js": {
        api: async (path, payload, receiptId) => {
          calls.push({ path, payload, receiptId });
          return readReceipt(path, payload, receiptId);
        },
        operationErrorState,
        receiptResultState,
      },
      "ui/notice.js": { notice: noop },
      "core/util.js": { randomId: () => "receipt-a" },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getConversationPanesForThread: id => (mainState.thread?.id === id ? [mainPane] : []),
        notifySidePanesApprovalChanged: noop,
      },
      "features/session/capabilities.js": {
        approvalsAllowed: () => true,
        backendConnected: () => coreStateModRef?.connected ?? true,
        privateInputScope: s => JSON.stringify([s?.device?.id, s?.device?.createdAtMs]),
        threadReadOnly: () => false,
      },
      "features/conversation/receipt-context.js": { receiptNotice: noop },
    },
  });

  let coreStateModRef = null;
  const [coreStateMod, actionsMod, approvalStateMod, approvalReqMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/approval-state.js"),
    loader.importModule("features/approval-requests.js"),
  ]);
  coreStateModRef = coreStateMod;
  approvalStateModRef = approvalStateMod;

  coreStateMod.setConnected(true);
  coreStateMod.setPageLeaving(false);
  coreStateMod.setSession({ device: { id: "device-a", createdAtMs: 1 } });
  actionsMod.registerActions({
    renderApprovals: noop,
    renderSidebar: noop,
    reloadThread: async () => { reloads.push(mainState.thread?.id); },
  });

  if (seedPendingReceipt) {
    approvalStateMod.questionReplyReceipts.set(key, { ...record });
  }
  approvalStateMod.questionDrafts.set(key, new Map([["question-field", "未提交的私密答案"]]));

  return {
    globals,
    key,
    record,
    writes,
    calls,
    reloads,
    mainState,
    coreStateMod,
    approvalStateMod,
    approvalReqMod,
  };
}


test("问答未知回执只查询原ID，完成后解除锁且不清除后来的问题", async () => {
  const h = await createQuestionReceiptHarness(async () => ({
    requestId: "receipt-a", state: "completed",
    result: { ok: true, threadId: "thread-a", requestId: "question-a" },
  }));
  await h.approvalReqMod.recoverQuestionReceipts();
  assert.deepEqual(
    h.calls.map(({ path, payload }) => ({ path, payload })),
    [{ path: "/api/receipts/receipt-a", payload: undefined }]
  );
  assert.equal(h.approvalStateMod.questionReplyReceipts.has(h.key), false);
  assert.deepEqual(Array.from(h.mainState.thread.requests, request => request.id), ["question-new"]);
  assert.deepEqual(h.reloads, ["thread-a"]);
  assert.ok(h.writes.every(write => !write.value.includes("未提交的私密答案")));
});


test("问答明确失败解锁但保留答案草稿，unknown和404不能解锁或重发", async () => {
  for (const outcome of ["failed", "unknown", "not-found", "failed-unknown"]) {
    const h = await createQuestionReceiptHarness(async () => {
      if (outcome === "not-found") throw Object.assign(new Error("未找到"), { code: 404 });
      return {
        requestId: "receipt-a",
        state: outcome === "failed-unknown" ? "failed" : outcome,
        result: { message: "未完成", outcomeUnknown: outcome === "failed-unknown" },
      };
    });
    await h.approvalReqMod.recoverQuestionReceipts();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].path, "/api/receipts/receipt-a");
    assert.equal(h.calls[0].payload, undefined);
    assert.equal(h.approvalStateMod.questionReplyReceipts.has(h.key), outcome !== "failed");
    assert.equal(h.approvalStateMod.questionDrafts.get(h.key).get("question-field"), "未提交的私密答案");
  }
});


test("并发问答回执核对共用一次读取，不能清除同键后来创建的操作锁", async () => {
  let finish;
  const h = await createQuestionReceiptHarness(() => new Promise(res => { finish = res; }));
  const first = h.approvalReqMod.recoverQuestionReceipts();
  const second = h.approvalReqMod.recoverQuestionReceipts();
  assert.equal(h.calls.length, 1);
  h.approvalStateMod.questionReplyReceipts.set(h.key, { ...h.approvalStateMod.questionReplyReceipts.get(h.key), id: "receipt-new" });
  finish({ requestId: "receipt-a", state: "completed", result: { ok: true } });
  await Promise.all([first, second]);
  assert.equal(h.approvalStateMod.questionReplyReceipts.get(h.key).id, "receipt-new");
  assert.equal(h.approvalStateMod.questionDrafts.has(h.key), true);
  assert.equal(h.approvalStateMod.questionReceiptChecks.size, 0);
});


test("迟到的初始问答回执和换授权后的读取不能清除新记录", async () => {
  // 1) 通过真实 submitAsyncQuestion 挂起初始提交请求，在返回前写入新记录 receipt-new，验证迟到的初始回执不覆盖新记录。
  let finishInitial;
  const direct = await createQuestionReceiptHarness(
    path => (path === "/api/action/answer"
      ? new Promise(res => { finishInitial = res; })
      : Promise.resolve({ requestId: "receipt-new", state: "pending" })),
    { seedPendingReceipt: false }
  );
  const submitting = direct.approvalReqMod.submitAsyncQuestion(
    "thread-a",
    direct.mainState.thread.requests[0],
    { "question-field": "答案" }
  );
  direct.approvalStateMod.questionReplyReceipts.set(direct.key, { ...direct.record, id: "receipt-new" });
  finishInitial({ requestId: "receipt-a", state: "completed", result: { ok: true } });
  await submitting;
  assert.equal(direct.approvalStateMod.questionReplyReceipts.get(direct.key)?.id, "receipt-new");

  // 2) 换授权后迟到的回执读取不能清除记录。
  let finish;
  const scoped = await createQuestionReceiptHarness(() => new Promise(res => { finish = res; }));
  const recovery = scoped.approvalReqMod.recoverQuestionReceipts();
  assert.equal(scoped.calls.length, 1);
  scoped.coreStateMod.setSession({ device: { id: "device-b", createdAtMs: 2 } });
  finish({ requestId: "receipt-a", state: "completed", result: { ok: true } });
  await recovery;
  assert.equal(scoped.approvalStateMod.questionReplyReceipts.has(scoped.key), true);
});


test("问答回执核对可在原生断开或只读时进行，但后台页和其他设备记录不发起读取", async () => {
  for (const situation of ["native-unavailable", "read-only", "hidden", "other-device"]) {
    const h = await createQuestionReceiptHarness(async () => ({
      requestId: "receipt-a", state: "pending", result: null,
    }));
    h.coreStateMod.setConnected(false);
    if (situation === "read-only") h.coreStateMod.session.readOnly = true;
    if (situation === "hidden") h.globals.document.hidden = true;
    if (situation === "other-device") h.coreStateMod.session.device.id = "device-b";
    await h.approvalReqMod.recoverQuestionReceipts();
    assert.equal(h.calls.length, ["hidden", "other-device"].includes(situation) ? 0 : 1, situation);
  }
});


test("切到另一会话后核对原回答，只解除原锁，不改当前会话的问题和草稿", async () => {
  const h = await createQuestionReceiptHarness(async () => ({
    requestId: "receipt-a", state: "completed",
    result: { ok: true, threadId: "thread-a", requestId: "question-a" },
  }));
  const other = { id: "thread-b", requests: [{ id: "other-question", method: "remote/requestUserInputAsync" }] };
  h.mainState.thread = other;
  h.mainState.selectedId = other.id;
  const ordinaryDraft = "另一会话中未发送的两行草稿\n保留内容";
  await h.approvalReqMod.recoverQuestionReceipts();
  assert.equal(h.approvalStateMod.questionReplyReceipts.has(h.key), false);
  assert.equal(h.mainState.thread, other);
  assert.deepEqual(other.requests, [{ id: "other-question", method: "remote/requestUserInputAsync" }]);
  assert.equal(ordinaryDraft, "另一会话中未发送的两行草稿\n保留内容");
  assert.deepEqual(h.reloads, []);
});


// ===========================================================================
// Group 7 Helper：真实 features/messages/items.js 工具条目渲染器
// ===========================================================================

async function createToolRenderer() {
  const globals = createBaseBrowserGlobals();
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { $: (sel, r) => r?.querySelector?.(sel) ?? null, element: makeEl, button: makeBtn },
      "ui/icons.js": { icon: makeIcon },
      "features/messages/subagents.js": { isSubagentItem: () => false, renderSubagentItem: () => makeEl("article") },
      "features/conversation/transcript-events.js": { transcriptEventTypes: new Set() },
      "features/messages/tool-info.js": {
        skillReadInfo: () => null,
        renderSkillReadItem: () => makeEl("article"),
        commandText: item => item.command || "",
      },
      "features/messages/tool-output.js": { renderToolOutput: noop },
      "features/messages/question-reply.js": {
        claudeQuestionReplies: () => null,
        renderClaudeQuestionReply: () => makeEl("article"),
        renderQuestionReplyPairs: noop,
      },
      "features/messages/item-presentation.js": {
        genericToolPresentation: () => ({ description: "测试工具", icon: "tool" }),
        reconcileChildren: (root, children) => root.replaceChildren(...children),
        renderTranscriptEvent: () => makeEl("div"),
      },
      "features/messages/media.js": { messageImage: () => null, renderImageViewItem: () => makeEl("div"), setMarkdown: noop },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/messages/user-content.js": { textContent: () => "", userDisplayContent: () => ({ text: "" }), userMessageSkillOptions: () => ({}) },
      "features/conversation/stream-pacer.js": { syncStreamText: noop },
      "features/conversation/turn-error.js": { appendLinkedText: noop, renderActivityErrorItem: () => makeEl("div") },
      "features/quotes/render.js": { renderMessageQuotesBar: noop },
      "attachments.js": { bindMessageVideos: noop, renderMessageFileAttachment: () => null, videoPreviewMarkup: () => "" },
      "channels.js": { prepareRemoteTunnelAccess: noop },
    },
  });
  const mod = await loader.importModule("features/messages/items.js");
  return mod.renderItem;
}


test("Claude 压缩沿用同一正文行，状态和说明不写死执行器且保留原生统计", async () => {
  const render = await createCompactionRenderer();
  const base = {
    id: "operation", type: "contextCompaction", remoteCompactionLifecycle: true,
    status: "inProgress", startedAtMs: 1000,
  };
  const node = render(base);
  assert.match(node.textContent, /正在压缩上下文/);
  assert.doesNotMatch(node.attributes["aria-label"], /Codex|Claude/);
  assert.equal(render({ ...base, phase: "stopping" }, node), node);
  assert.match(node.textContent, /正在停止压缩/);
  render({ ...base, status: "unknown" }, node);
  assert.match(node.textContent, /压缩结果待确认/);
  assert.equal(node.attributes.role, "note");
  render({
    ...base, status: "completed", completed: true, source: "automatic",
    preTokens: 21279, postTokens: 5086, durationMs: 105521,
  }, node);
  assert.match(node.textContent, /上下文已自动压缩/);
  assert.match(node.attributes["aria-label"], /压缩前：21\.3k\n压缩后：5\.1k[\s\S]*压缩耗时：1m45s/);
  render({ ...base, status: "interrupted", completed: true }, node);
  assert.match(node.textContent, /已中断/);
  render({ ...base, status: "failed", completed: true }, node);
  assert.match(node.textContent, /失败/);
  render({ ...base, status: "completed", completed: true, outcome: "noop" }, node);
  assert.match(node.textContent, /无需压缩/);
});


test("同次压缩刷新和结束复用信息按钮，原位更新固定详情且不重置展开状态", async () => {
  const updates = [];
  const render = await createCompactionRenderer({ update: (trigger, text) => updates.push({ trigger, text }) });
  const item = { id: "compact-live", type: "contextCompaction", status: "inProgress", completed: false };
  const row = render(item);
  const [symbol, label, info] = row.children;
  info.setAttribute("aria-expanded", "true");
  render({ ...item, compactionModel: "compression-model", preTokens: 20000 }, row);
  assert.deepEqual(row.children, [symbol, label, info], "刷新不得移除再放回原按钮，否则浏览器仍会触发失焦");
  assert.equal(info.attributes["aria-expanded"], "true");
  assert.equal(updates.at(-1).trigger, info);
  assert.match(updates.at(-1).text, /compression-model[\s\S]*压缩前：20k(?:\n|$)/);
  render({ ...item, status: "completed", completed: true, preTokens: 20000, postTokens: 1000 }, row);
  assert.equal(row.children[2], info);
  assert.equal(info.attributes["aria-expanded"], "true", "压缩完成只更新详情，不等同用户关闭");
  assert.match(updates.at(-1).text, /已缩短[\s\S]*压缩后：1k(?:\n|$)/);
  render({ ...item, id: "another-compaction" }, row);
  assert.notEqual(row.children[2], info, "不同压缩事件不能沿用旧气泡身份");
  assert.equal(row.children[2].attributes["aria-expanded"], "false");
});


test("压缩提示分行保留同次实际模型和统计，缺失字段不借用当前模型", async () => {
  const opened = [];
  const render = await createCompactionRenderer({ toggleCompaction: trigger => opened.push(trigger) });
  const node = render({
    id: "compact", type: "contextCompaction", completed: true,
    compactionModel: "actual-compression-model", preTokens: 283393, postTokens: 9878, durationMs: 198244,
  });
  assert.match(node.attributes["aria-label"], /\n压缩模型：actual-compression-model\n/);
  assert.match(node.attributes["aria-label"], /\n压缩前：283\.4k\n压缩后：9\.9k\n缩减：96\.5%\n压缩耗时：3m18s/);
  const info = node.children[2];
  const click = { currentTarget: info, stopPropagation() { this.stopped = true; } };
  assert.equal(info.attributes["aria-expanded"], "false");
  assert.match(info.attributes.title, /\n压缩模型：actual-compression-model\n/);
  info.click(click);
  assert.equal(click.stopped, true);
  assert.deepEqual(opened, [info]);
  const modelInfo = render({ type: "modelChanged", fromModel: "a", toModel: "b" }).children[2];
  modelInfo.click({ ...click, currentTarget: modelInfo });
  assert.equal(modelInfo.attributes["aria-expanded"], undefined);
  assert.deepEqual(opened, [info], "普通模型变更事件不展开压缩详情");
  const missing = render({ id: "missing", type: "contextCompaction", completed: true, postTokens: 0, durationMs: 0 });
  assert.match(missing.attributes["aria-label"], /压缩模型：未记录/);
  assert.match(missing.attributes["aria-label"], /压缩后：0\n/);
  assert.match(missing.attributes["aria-label"], /压缩耗时：0ms/);
  assert.doesNotMatch(missing.attributes["aria-label"], /压缩前：|缩减：/);
  const invalid = render({
    id: "invalid", type: "contextCompaction", completed: true,
    compactionModel: "invalid\nmodel", preTokens: 10, postTokens: 20, durationMs: -1,
  });
  assert.match(invalid.attributes["aria-label"], /压缩模型：未记录/);
  assert.doesNotMatch(invalid.attributes["aria-label"], /缩减：|压缩耗时：/);
});


test("压缩详情按同次证据升级，AGY 两种来源都展示摘要用量而非压缩比例", async () => {
  const globals = createBaseBrowserGlobals();
  const loader = createHarnessModuleLoader({ globals });
  const eventsMod = await loader.importModule("features/conversation/transcript-events.js");
  const render = await createCompactionRenderer();
  for (const source of ["automatic", "manual"]) {
    const cp = {
      id: "cut", type: "contextCompaction", backend: "antigravity", source, completed: true,
      ...(source === "automatic" ? { nativeCheckpointStep: 4 } : {}), recordedAtMs: 1700000000000,
      summaryInputTokens: 120, summaryOutputTokens: 0, preTokens: 100, postTokens: 1,
    };
    const inferred = { ...cp, compactionModel: "a", compactionModelSource: "inferred" };
    const native = { ...cp, compactionModel: "b", compactionModelSource: "native", durationMs: 1234, compactionDurationSource: "observed" };
    const chosen = { ...cp, compactionModel: "c", compactionModelSource: "specified" };
    const late = eventsMod.mergeItemProjection(eventsMod.mergeItemProjection(inferred, native), chosen);
    assert.deepEqual([late.compactionModel, late.compactionModelSource, late.durationMs], ["b", "native", 1234]);
    assert.match(render(inferred).attributes["aria-label"], /压缩模型：a（推定）\n记录时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    assert.match(render(chosen).attributes["aria-label"], /压缩模型：c（指定）/);
    const text = render(late).attributes["aria-label"];
    assert.match(text, /摘要输入：120\n摘要输出：0\n压缩耗时：1\.23s（实测）/);
    assert.doesNotMatch(text, /压缩前|压缩后|缩减/);
    assert.doesNotMatch(render(cp).attributes["aria-label"], /压缩耗时/);
    const calculated = { ...cp, durationMs: 49000, compactionDurationSource: "calculated" };
    const calcText = render(calculated).attributes["aria-label"];
    assert.match(calcText, /摘要输入：120\n摘要输出：0\n压缩耗时：49s$/);
    assert.doesNotMatch(calcText, /实测|计算|估算|推定/);
    const keptCalc = eventsMod.mergeItemProjection(calculated, cp);
    assert.deepEqual([keptCalc.durationMs, keptCalc.compactionDurationSource], [49000, "calculated"]);
    const upgradedCalc = eventsMod.mergeItemProjection(calculated, native);
    assert.deepEqual([upgradedCalc.durationMs, upgradedCalc.compactionDurationSource], [1234, "observed"]);
  }
  for (const status of ["failed", "interrupted", "unknown"]) {
    const label = render({ id: "bad", type: "contextCompaction", status, completed: true, preTokens: 100, postTokens: 1 }).attributes["aria-label"];
    assert.doesNotMatch(label, /压缩后|缩减/);
  }
});


test("Claude 目标统计只显示显式返回值，等待期间不自行累计耗时", async () => {
  const globals = createBaseBrowserGlobals();
  const loader = createHarnessModuleLoader({ globals });
  const goalStateMod = await loader.importModule("features/goal/state.js");
  registerCleanup(() => goalStateMod.stopGoalLiveTimer());

  const rows = new Map(["tokens-used", "token-budget", "tokens-remaining", "iterations", "duration"]
    .map(key => [key, { hidden: false, output: {}, querySelector() { return this.output; } }]));
  const metrics = {};
  const root = {
    querySelector: selector => (selector === ".goal-metrics"
      ? metrics
      : rows.get(selector.replace(".goal-metric-", ""))),
  };
  const goal = { source: "claude", status: "active", updatedAt: 100, tokensUsed: 134, timeUsedSeconds: 28.29, iterations: 1 };
  assert.equal(goalStateMod.goalDurationSeconds(goal, 200000), 28.29);
  goalStateMod.updateGoalLiveView(root, goal, { syncTimer: false });
  assert.equal(rows.get("tokens-used").output.textContent, "134");
  assert.equal(rows.get("iterations").output.textContent, "1");
  assert.equal(rows.get("token-budget").hidden, true);
  goalStateMod.updateGoalLiveView(root, { source: "claude", status: "active" }, { syncTimer: false });
  assert.equal(metrics.hidden, true);
});


test("Claude 压缩输入区只保留一处待确认，目标原文折叠展示并保留展开状态", async () => {
  const globals = createBaseBrowserGlobals();
  const mainState = {
    selectedId: "claude-fixture",
    thread: {
      id: "claude-fixture",
      backend: "claude",
      capabilities: { queue: true },
      nativeCommands: [{ name: "compact", state: "unknown" }],
    },
  };
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { element: makeEl, button: makeBtn },
      "ui/button.js": { createButton: ({ label = "", accessibleLabel = "", onClick }) => makeBtn(label, accessibleLabel, onClick) },
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/notice.js": { notice: noop },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getConversationPanesForThread: () => [],
      },
      "features/session/capabilities.js": {
        backendConnected: () => true,
        claudeNativeQueue: () => true,
        claudeThreadId: () => true,
        isAntigravity: () => false,
        isClaude: () => true,
        privateInputScope: () => "auth",
        threadReadOnly: () => false,
      },
    },
  });

  const [coreStateMod, claudeNoticesMod, compactionMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/claude-notices.js"),
    loader.importModule("features/conversation/compaction.js"),
  ]);
  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "device" } });
  compactionMod.compactions.set("claude-fixture", { state: "unknown", receiptId: "receipt", threadId: "claude-fixture" });

  const root = makeEl("div");
  claudeNoticesMod.renderClaudeControlNotices(root);
  compactionMod.renderCompactionBanner(root, "claude-fixture", { state: "unknown", receiptId: "receipt" });
  assert.equal(root.children.length, 1);

  mainState.thread.nativeCommands = [{ name: "compact", state: "completed", message: "压缩已停止" }];
  const stopped = makeEl("div");
  claudeNoticesMod.renderClaudeControlNotices(stopped);
  assert.equal(stopped.children.length, 0, "终态不能长期残留输入区");

  mainState.thread.goalNotice = "Goal still active · the goal check could not complete";
  const noticeRoot = makeEl("div");
  claudeNoticesMod.renderClaudeControlNotices(noticeRoot);
  const details = noticeRoot.children[0];
  assert.match(details.children[0].text, /^目标评估暂未完成/);
  assert.equal(details.children[1].text, mainState.thread.goalNotice);
  details.open = true;
  details.ontoggle();
  const redrawn = makeEl("div");
  claudeNoticesMod.renderClaudeControlNotices(redrawn);
  assert.equal(redrawn.children[0].open, true);
});


test("Claude 模型和等级变化沿用 Codex 变更行，纯等级调整不显示假模型切换", async () => {
  const render = await createCompactionRenderer();
  const effort = render({
    id: "effort", type: "modelChanged", source: "claude",
    fromModel: "claude-opus-5-5", toModel: "claude-opus-5-5", fromEffort: "max", toEffort: "xhigh",
  });
  assert.match(effort.className, /transcript-event.*model-change/);
  assert.match(effort.textContent, /思考深度已从 Max 更改为 极高/);
  assert.doesNotMatch(effort.textContent, /模型已从|command-name|local-command-stdout/);
  assert.match(effort.attributes["aria-label"], /原生实际请求确认/);
  const partial = render({
    id: "partial", type: "modelChanged", source: "claude",
    fromModel: null, toModel: "model-b", fromEffort: "high", toEffort: "max",
  });
  assert.match(partial.textContent, /思考深度已从 高 更改为 Max/);
  assert.doesNotMatch(partial.textContent, /模型已从|未知模型/, "缺失旧型号不能猜造型号切换");
  const both = render({
    id: "both", type: "modelChanged", source: "claude",
    fromModel: "model-a", toModel: "model-b", fromEffort: "high", toEffort: "max",
  });
  assert.match(both.textContent, /模型已从 model-a 更改为 model-b，思考深度从 高 更改为 Max/);
  const codex = render({ id: "codex", type: "modelChanged", fromModel: "model-a", toModel: "model-b" });
  assert.equal(codex.textContent, "模型已从 model-a 更改为 model-b");
  assert.match(codex.attributes["aria-label"], /模型切换可能触发上下文压缩/);
});


test("Claude 首次生效提示位于对应问题前，中途变更保持原生请求位置且重绘不重复", async () => {
  const globals = createBaseBrowserGlobals();
  const mainState = { transcriptEvents: new Map(), itemVersions: new Map() };
  const loader = createHarnessModuleLoader({
    globals,
    mocks: { "core/pane-registry.js": { readMainSessionState: () => mainState } },
  });
  const eventsMod = await loader.importModule("features/conversation/transcript-events.js");
  const input = { id: "input", type: "userMessage" };
  const first = { id: "first", type: "agentMessage" };
  const second = { id: "second", type: "agentMessage" };
  const initial = { id: "initial-change", type: "modelChanged", source: "claude", beforeItemId: "input" };
  const inline = { id: "inline-change", type: "modelChanged", source: "claude", remoteInlineEvent: true, beforeItemId: "second" };
  let turn = { id: "turn", status: "completed", items: [input, initial, first, inline, second] };
  for (let index = 0; index < 3; index++) turn = eventsMod.enrichTurnTranscriptEvents(turn);
  assert.deepEqual([...turn.items.map(item => item.id)], ["initial-change", "input", "first", "inline-change", "second"]);
  assert.equal(turn.items.filter(item => item.type === "modelChanged").length, 2);
});


test("Claude 压缩只按原生锚点定位，手动完成与后续没有用户输入均不能推断轮次末尾", async () => {
  const globals = createBaseBrowserGlobals();
  const mainState = { transcriptEvents: new Map(), itemVersions: new Map() };
  const loader = createHarnessModuleLoader({
    globals,
    mocks: { "core/pane-registry.js": { readMainSessionState: () => mainState } },
  });
  const [historyStateMod, eventsMod] = await Promise.all([
    loader.importModule("features/conversation/history-state.js"),
    loader.importModule("features/conversation/transcript-events.js"),
  ]);
  const input = { id: "input", type: "userMessage" };
  const reply = { id: "reply", type: "agentMessage", text: "已完成回复" };
  const manual = {
    id: "manual", type: "contextCompaction", backend: "claude", source: "manual",
    status: "completed", completed: true, remoteCompactionLifecycle: true,
  };
  assert.equal(historyStateMod.completedItem(manual), true);
  const anchored = { ...manual, compactionAnchor: { afterItemId: "reply", afterTurn: true } };
  const moved = eventsMod.enrichTurnTranscriptEvents({ id: "after-reply", items: [input, anchored, reply] });
  assert.deepEqual([...moved.items.map(item => item.id)], ["input", "reply", "manual"]);
  for (const source of ["manual", "automatic"]) {
    const before = eventsMod.enrichTurnTranscriptEvents({
      id: "before-reply",
      items: [input, { ...manual, source }, reply],
      status: "completed",
    });
    assert.deepEqual([...before.items.map(item => item.id)], ["input", "manual", "reply"]);
    const missing = eventsMod.enrichTurnTranscriptEvents({
      ...before,
      items: [input, { ...manual, source, compactionAnchor: { afterItemId: "missing", afterTurn: true } }, reply],
    });
    assert.deepEqual([...missing.items.map(item => item.id)], ["input", "manual", "reply"]);
  }
  const started = {
    ...manual, status: "inProgress", completed: false,
    compactionAnchor: { afterItemId: "input", afterTurn: false },
  };
  const ended = eventsMod.mergeItemProjection(started, anchored);
  assert.equal(ended.status, "completed");
  assert.deepEqual(ended.compactionAnchor, started.compactionAnchor);
  const late = eventsMod.mergeItemProjection(ended, { ...anchored, status: "inProgress", completed: false });
  assert.equal(late.status, "completed");
  const restored = eventsMod.enrichTurnTranscriptEvents({ id: "restored", items: [input, reply, late] });
  assert.deepEqual([...restored.items.map(item => item.id)], ["input", "manual", "reply"]);
  const sibling = { ...anchored, id: "second" };
  const chained = { ...anchored, id: "third", compactionAnchor: { afterItemId: "second", afterTurn: true } };
  let multiple = { id: "many", items: [input, anchored, sibling, chained, reply] };
  for (let i = 0; i < 3; i++) {
    multiple = eventsMod.enrichTurnTranscriptEvents(multiple);
    assert.deepEqual([...multiple.items.map(item => item.id)], ["input", "reply", "manual", "second", "third"]);
  }
  const codex = eventsMod.enrichTurnTranscriptEvents({ id: "codex", items: [input, { ...manual, backend: "codex" }, reply] });
  assert.deepEqual([...codex.items.map(item => item.id)], ["input", "reply", "manual"], "其他实例既有定位不变");
});


test("压缩历史仅有时间字段时，切回会话即可显示进行中或已完成", async () => {
  const render = await createCompactionRenderer();
  // 真实服务历史没有 completed 字段，不能依赖下一次实时事件才补全显示状态。
  const item = { type: "contextCompaction", id: "compact", startedAtMs: 1794147063807 };
  assert.match(render(item).textContent, /正在压缩上下文/);
  assert.match(render({ ...item, completedAtMs: 1794147151527 }).textContent, /上下文已压缩/);
  assert.doesNotMatch(render({ ...item, completedAtMs: 1794147151527 }).textContent, /正在压缩|状态已更新/);
});


test("AGY 自动压缩按原生锚点渲染一次，摘要输出不能冒充压缩后的上下文", async () => {
  const globals = createBaseBrowserGlobals();
  const mainState = { transcriptEvents: new Map(), itemVersions: new Map() };
  const loader = createHarnessModuleLoader({
    globals,
    mocks: { "core/pane-registry.js": { readMainSessionState: () => mainState } },
  });
  const eventsMod = await loader.importModule("features/conversation/transcript-events.js");
  const input = { id: "input", type: "userMessage" };
  const reply = { id: "reply", type: "agentMessage" };
  const event = {
    type: "contextCompaction", backend: "antigravity", source: "automatic", status: "completed",
    completed: true, id: "agy-local-compact-7", nativeCheckpointStep: 7, beforeItemId: "reply",
    recordedAtMs: 1795662785000, summaryInputTokens: 515517, summaryOutputTokens: 6665,
  };
  const old = { id: event.id, type: "contextCompaction", source: "manual", completed: true, postTokens: 6665 };
  eventsMod.mergeTranscriptEvents([{ turnId: "t", item: event }, { turnId: "t", item: old }]);
  let turn = { id: "t", items: [input, reply, old] };
  for (let i = 0; i < 2; i++) turn = eventsMod.enrichTurnTranscriptEvents(turn);
  assert.deepEqual(Array.from(turn.items, i => i.id), ["input", event.id, "reply"]);
  const render = await createCompactionRenderer();
  const node = render(turn.items[1]);
  assert.equal(node.textContent, "上下文已自动压缩");
  assert.match(node.attributes["aria-label"], /记录时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\n摘要输入：515\.5k\n摘要输出：6\.7k/);
  assert.doesNotMatch(node.attributes["aria-label"], /压缩后：|缩减：|用时：/);
});


test("压缩失败、中断和未知历史不能显示为成功完成", async () => {
  const render = await createCompactionRenderer();
  const item = { type: "contextCompaction", id: "compact" };
  assert.match(render({ ...item, status: "failed", completedAtMs: 100 }).textContent, /失败/);
  for (const status of ["interrupted", "cancelled", "canceled"]) {
    assert.match(render({ ...item, status, completedAtMs: 100 }).textContent, /中断/);
  }
  assert.match(render(item).textContent, /状态已更新/);
});


test("切回会话的迟到快照不能抹掉压缩完成事件或把它恢复为进行中", async () => {
  const globals = createBaseBrowserGlobals();
  const mainState = { transcriptEvents: new Map(), turns: new Map(), itemVersions: new Map() };
  const loader = createHarnessModuleLoader({
    globals,
    mocks: { "core/pane-registry.js": { readMainSessionState: () => mainState } },
  });
  const eventsMod = await loader.importModule("features/conversation/transcript-events.js");
  const render = await createCompactionRenderer();

  const completed = {
    turnId: "compact-turn",
    item: { type: "contextCompaction", id: "compact", completed: true, completedAtMs: 2000, compactionModel: "actual-compact-model" },
  };
  eventsMod.mergeTranscriptEvents([completed]);
  mainState.itemVersions.set("compact-turn:compact", 2);
  eventsMod.replaceTranscriptEvents([], 1);
  assert.equal(mainState.transcriptEvents.size, 1);
  eventsMod.mergeTranscriptEvents([{ ...completed, item: { ...completed.item, completed: false, completedAtMs: undefined } }]);
  const restored = eventsMod.enrichTurnTranscriptEvents({ id: "compact-turn", items: [] });
  assert.equal(restored.items.length, 1);
  assert.equal(restored.items[0].completed, true);
  assert.match(render(restored.items[0]).textContent, /上下文已压缩/);
  eventsMod.mergeTranscriptEvents([{ ...completed, item: { ...completed.item, compactionModel: null } }]);
  assert.equal(
    eventsMod.enrichTurnTranscriptEvents({ id: "compact-turn", items: [] }).items[0].compactionModel,
    "actual-compact-model",
    "同一压缩的旧历史空字段不能抹去已确认型号"
  );
  // 新选择用另一会话的快照时仍必须隔离，不能把上一会话的事件带过去。
  eventsMod.replaceTranscriptEvents([]);
  assert.equal(mainState.transcriptEvents.size, 0);
  const interrupted = eventsMod.enrichTurnTranscriptEvents({
    id: "stopped", status: "interrupted",
    items: [{ type: "contextCompaction", id: "unfinished", startedAtMs: 1000 }],
  });
  assert.match(render(interrupted.items[0]).textContent, /已中断/);
  const finishedBeforeInterruption = eventsMod.enrichTurnTranscriptEvents({
    id: "stopped", status: "interrupted",
    items: [{ type: "contextCompaction", id: "finished", startedAtMs: 1000, completedAtMs: 2000 }],
  });
  assert.match(render(finishedBeforeInterruption.items[0]).textContent, /上下文已压缩/);
});


test("服务历史先补回继续消息，再翻页时保留顺序且不重复首条输入", async () => {
  const globals = createBaseBrowserGlobals();
  const mainState = {
    turns: new Map(),
    transcriptEvents: new Map(),
    itemVersions: new Map(),
    turnVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
    thread: null,
  };
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "core/pane-registry.js": { readMainSessionState: () => mainState, getMainConversationPane: () => null },
      "features/queue/sent-display.js": { reconcileConfirmedInputOrder: () => false, reconcileSentMessageDisplays: () => false },
    },
  });
  const historyMod = await loader.importModule("features/conversation/history.js");
  const items = Array.from({ length: 114 }, (_, index) => ({
    id: `item-${String(index).padStart(3, "0")}`,
    ...(index === 0
      ? { type: "userMessage", content: [{ type: "text", text: "继续" }] }
      : { type: "commandExecution", command: "echo check", status: "completed" }),
  }));
  let turn = historyMod.mergeHistoryTurn({
    id: "turn", status: "completed",
    items: [{ ...items[0], remoteHistoryContext: true }, ...items.slice(74)],
    itemsPageComplete: true, itemsComplete: false, itemsNextCursor: "page-2",
  }, 0);
  mainState.turns.set(turn.id, turn);
  assert.equal(turn.items[0].content[0].text, "继续");
  assert.equal(turn.itemsCursorAnchor, "item-074");
  for (const [pageItems, next] of [[items.slice(34, 74), "page-3"], [items.slice(0, 34), null]]) {
    turn = historyMod.mergeHistoryTurn(
      { id: "turn", items: pageItems, itemsPageComplete: true, itemsComplete: next == null, itemsNextCursor: next },
      0,
      { older: true, beforeId: turn.itemsCursorAnchor }
    );
    mainState.turns.set(turn.id, turn);
  }
  assert.equal(turn.items.length, 114);
  assert.deepEqual(Array.from(turn.items, item => item.id), items.map(item => item.id));
  assert.equal(turn.items.filter(item => item.type === "userMessage").length, 1);
  assert.equal(turn.itemsComplete, true);
  assert.equal(turn.itemsNextCursor, null);
});


test("工具证据未知时实际渲染状态未知，不能因父轮运行或结束显示完成勾号", async () => {
  const render = await createToolRenderer();
  for (const type of ["sleep", "reasoning", "dynamicToolCall", "commandExecution"]) {
    for (const parentRunning of [false, true]) {
      const node = render({ id: "unknown-tool", type, status: "unknown", remoteItemCompleted: false },
        null, false, parentRunning);
      const stateIcon = node.children[0]?.children[0];
      assert.match(node.textContent, /状态未知/);
      assert.doesNotMatch(node.textContent, /✓|已完成思考|已运行|进行中/);
      assert.notEqual(stateIcon?.dataset?.icon, "toolDone");
      assert.equal(stateIcon?.className.includes("is-done"), false);
      if (type !== "dynamicToolCall") {
        assert.equal(stateIcon?.dataset?.icon, "toolUnknown");
        assert.equal(stateIcon?.className.includes("is-unknown"), true);
      }
    }
  }
});


test("等待工具在真实进行中与完成两态分别渲染，不以预计时长冒充完成", async () => {
  const render = await createToolRenderer();
  const active = render({
    type: "sleep", id: "sleep", status: "inProgress",
    startedAtMs: 10, durationMs: 15000, remoteItemCompleted: false,
  }, null, false, true);
  const activeIcon = active.children[0]?.children[0];
  assert.match(active.textContent, /进行中/);
  assert.equal(activeIcon?.dataset?.icon, "sessionActive");
  assert.equal(activeIcon?.className.includes("is-active"), true);
  assert.notEqual(activeIcon?.dataset?.icon, "toolDone");
  const completed = render({
    type: "sleep", id: "sleep", status: "completed",
    startedAtMs: 10, completedAtMs: 15010, remoteItemCompleted: true,
  }, null, false, false);
  const completedIcon = completed.children[0]?.children[0];
  assert.equal(completedIcon?.dataset?.icon, "toolDone");
  assert.equal(completedIcon?.className.includes("is-done"), true);
  assert.doesNotMatch(completed.textContent, /进行中|状态未知/);
});


test("失败与中断的工具条目不能渲染成功勾号", async () => {
  const render = await createToolRenderer();
  for (const status of ["failed", "interrupted", "cancelled", "canceled"]) {
    const node = render({ type: "sleep", id: "sleep", status }, null, false, false);
    const stateIcon = node.children[0]?.children[0];
    assert.doesNotMatch(node.textContent, /✓/);
    assert.notEqual(stateIcon?.dataset?.icon, "toolDone");
    assert.equal(stateIcon?.dataset?.icon, status === "failed" ? "toolFailed" : "toolInterrupted");
    assert.equal(stateIcon?.className.includes(status === "failed" ? "is-failed" : "is-interrupted"), true);
    assert.match(node.textContent, status === "failed" ? /失败/ : /已中断/);
  }
});


test("Claude 内置工具按原生动作展示，工作摘要不把内置工具称为集成", async () => {
  const globals = createBaseBrowserGlobals();
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "ui/dom.js": { element: makeEl, button: makeBtn },
      "ui/icons.js": { icon: makeIcon },
      "ui/tooltip.js": { composerTooltips: null },
      "features/messages/tool-info.js": { skillReadInfo: () => null },
    },
  });
  const [itemPresMod, activityStateMod] = await Promise.all([
    loader.importModule("features/messages/item-presentation.js"),
    loader.importModule("features/messages/activity-state.js"),
  ]);
  const claude = (tool, args = {}) => ({ type: "dynamicToolCall", source: "claude", tool, arguments: args, status: "completed" });
  const shown = item => {
    const { icon, description, explore } = itemPresMod.genericToolPresentation(item);
    return { icon, description, explore: explore === true };
  };
  assert.deepEqual(shown(claude("Read", { file_path: "/w/src/app.js" })), { icon: "eye", description: "读取文件 · app.js", explore: true });
  assert.deepEqual(shown(claude("Grep", { pattern: "foo  bar", path: "/w/src/" })), { icon: "search", description: "搜索 · “foo bar” · src", explore: true });
  assert.deepEqual(shown(claude("WebFetch", { url: "https://example.com/a?b=1" })), { icon: "globe", description: "读取网页 · example.com", explore: false });
  assert.deepEqual(shown(claude("TaskUpdate", { taskId: 3 })), { icon: "queue", description: "更新任务 · #3", explore: false });
  assert.deepEqual(shown(claude("Monitor", { description: "等待测试结束", command: "until ..." })), { icon: "eye", description: "监控 · 等待测试结束", explore: false });
  assert.equal(shown(claude("SendFeedback")).description, "Send Feedback");
  // 未标记来源的 Codex 动态工具保持原有展示。
  assert.equal(shown({ type: "dynamicToolCall", tool: "Read", arguments: { title: "原标题" } }).description, "原标题");

  const summary = activityStateMod.workGroupSummary([
    claude("Read", { file_path: "/w/a.js" }), claude("Skill", { skill: "review" }),
    { type: "mcpToolCall", source: "claude", server: "fetch", tool: "fetch", status: "completed" },
    { type: "commandExecution", command: "ls", status: "completed", exitCode: 0 },
  ]);
  assert.equal(summary.text, "已使用 fetch 集成浏览了文件使用了工具运行了命令");
  assert.equal(summary.description, "1 条命令，3 次工具调用");
  assert.equal(activityStateMod.workGroupSummary([claude("Glob", { pattern: "**/*.rs" })]).text, "浏览了文件");
});


test("Claude 终端回退菜单提示说明消息排队与回退后的执行位置", async () => {
  const loader = createHarnessModuleLoader({ globals: createBaseBrowserGlobals() });
  const { claudeRewindDialogText } = await loader.importModule("features/claude-notices.js");
  const queued = "此时发送的消息会先排队，等终端完成或取消回退后再执行；如果终端确认回退，这些消息会接在回退点之后执行。";
  assert.deepEqual(
    [...claudeRewindDialogText({ kind: "rewind", step: "select", description: "" })],
    ["终端正在选择要回退到哪条消息之前。", queued]
  );
  assert.deepEqual(
    [...claudeRewindDialogText({ kind: "rewind", step: "confirm", description: "只回复\n  R2-OK" })],
    ["终端正在确认回退到这条消息之前：只回复 R2-OK", queued]
  );
  assert.equal(claudeRewindDialogText({ step: "confirm" })[0], "终端正在确认回退到这条消息之前：（未读到消息原文）");
});


test("Claude 自动续跑提示使用中文，recap 沿用原生前缀，未知写法保留原文", async () => {
  const render = await createCompactionRenderer();
  const text = item => taskNoticeText({ type: "claudeTaskNotification", source: "claude", taskId: "id", ...item });
  assert.equal(text({ kind: "command", status: "failed" }), null);
  assert.equal(text({ kind: "command", status: "completed" }), null);
  assert.deepEqual(text({ kind: "monitor", summary: "Monitor event: \"等待\"", event: "EXIT=0" }),
    { label: "监控收到事件", description: "Monitor event: \"等待\"\nEXIT=0" });
  assert.equal(text({ kind: "monitor", status: "completed", summary: "Monitor stream ended" }), null);
  assert.deepEqual(text({ kind: "schedule", summary: "只回复“定时触发成功”。", event: "Running scheduled task (Nov 14 12:27am)" }),
    { label: "定时任务已触发", description: "只回复“定时触发成功”。\nRunning scheduled task (Nov 14 12:27am)" });
  assert.equal(text({ type: "backgroundTaskContinuation", kind: "agent", status: "completed" }).label,
    "后台子代理已完成 · Claude 自动继续");
  assert.equal(text({ kind: "task", status: "killed" }), null);
  assert.equal(text({}), null);
  const backgroundLabel = value => normalizeBackgroundTasks(null, value).map(item => item.name).join("、");
  assert.equal(backgroundLabel("1 shell"), "1 个后台命令");
  assert.equal(backgroundLabel("2 shells, 1 monitor"), "2 个后台命令、1 个监控");
  assert.equal(backgroundLabel("1 local agent"), "1 个后台子代理");
  assert.equal(backgroundLabel("background"), "后台任务");
  assert.equal(backgroundLabel("3 bashes running"), "3 bashes running");
  const event = item => {
    const node = render(item);
    return {
      label: node.children[1].textContent,
      description: node.children[2].attributes.title,
    };
  };
  assert.deepEqual(event({ type: "claudeLocalCommand", name: "/resume", args: "", output: "已在后台运行" }),
    { label: "终端执行了 /resume", description: "已在后台运行" });
  assert.deepEqual(event({ type: "claudeLocalCommand", name: "/context", args: "", via: "sdk", output: "## Context Usage" }),
    { label: "执行了 /context", description: "## Context Usage" }, "经 SDK 执行的命令不是在终端里执行的");
  assert.equal(event({ type: "claudeLocalCommand", name: "/usage", args: "", via: "sdk", output: null }).label, "执行了 /usage");
  assert.equal(event({ type: "claudeLocalCommand", name: "/skills", output: null }).description, "尚未收到命令输出。");
  assert.equal(event({ type: "claudeLocalCommand", name: "/skills", output: "" }).description, "命令没有输出。");
  assert.equal(event({ type: "claudeNotice", kind: "awaySummary", text: "已问候" }).label, "※ recap: 已问候");
  assert.deepEqual(event({ type: "claudeNotice", kind: "stopHook", prevented: true, reason: "测试未通过", errors: ["exit 2"] }),
    { label: "Stop Hook 阻止了继续执行", description: "测试未通过\nexit 2" });
  assert.equal(event({ type: "claudeNotice", kind: "informational", text: "x".repeat(130) }).label, `Claude 提示：${"x".repeat(120)}…`);
});


// ===========================================================================
// Group 8 Harness：真实 features/api.js + channels.js 传输线路与退避隔离
// ===========================================================================

async function createTransportClient(fetchResponse) {
  const calls = [];
  const globals = createBaseBrowserGlobals({
    location: new URL("http://127.0.0.1:54321/"),
    extra: {
      fetch: async (url, options) => {
        const call = { path: new URL(url).pathname, options };
        calls.push(call);
        return fetchResponse(call, calls.length);
      },
    },
  });
  const loader = createHarnessModuleLoader({
    globals,
    mocks: {
      "platform.js": { getAndroidAppInfo: async () => ({}), isAndroidContainer: () => false },
      "diagnostics.js": {
        diagnosticLocation: value => ({ origin: value }),
        newDiagnosticRequestId: () => "diag-1",
        recordDiagnostic: noop,
        receiveDiagnosticRequest: noop,
        traceDiagnosticRequest: () => ({ response: noop, finish: noop }),
      },
      "pwa.js": { beginPwaForegroundWork: () => noop },
      "features/session/capabilities.js": { threadActionReadOnly: () => false },
      "features/session/connection-state.js": {
        currentChannelMeasurements: () => [],
        markMessageChannelUnavailable: noop,
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
    },
  });

  const [coreStateMod, actionsMod, apiMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/api.js"),
  ]);
  coreStateMod.setSession(null);
  coreStateMod.setPageLeaving(false);
  actionsMod.registerActions({ requireAuthentication: noop });

  return { api: apiMod.api, calls };
}


test("单项原生读取返回业务503后，主会话状态读取和单次发送仍能使用同一线路", async () => {
  const { api, calls } = await createTransportClient(({ path, options }) => {
    if (path === "/api/read/relatedThreads") {
      return jsonResponse({ ok: false, message: "侧边会话暂不可用" }, 503);
    }
    if (path === "/api/session") return jsonResponse({ ok: true, serviceConnected: true });
    return jsonResponse({
      requestId: options.headers.get("Idempotency-Key"),
      state: "completed",
      result: { ok: true, threadId: "owned" },
    });
  });
  await assert.rejects(
    api("/api/read/relatedThreads", { threadId: "owned" }),
    error => error.code === 503 && error.message === "侧边会话暂不可用"
  );
  assert.equal((await api("/api/session")).serviceConnected, true);
  assert.equal((await api("/api/action/send", { threadId: "owned", prompt: "测试" }, "only-once")).state, "completed");
  assert.deepEqual(calls.map(call => call.path), ["/api/read/relatedThreads", "/api/session", "/api/action/send"]);
});


test("迟到的业务503保持中性，不能清除并发服务状态失败建立的退避", async () => {
  let replySession, replyFeature;
  const sessionStarted = deferred();
  const featureStarted = deferred();
  const { api, calls } = await createTransportClient(({ path, options }) => {
    if (path === "/api/session") {
      return new Promise(res => { replySession = res; sessionStarted.resolve(); });
    }
    if (path === "/api/read/relatedThreads") {
      return new Promise(res => { replyFeature = res; featureStarted.resolve(); });
    }
    return jsonResponse({
      requestId: options.headers.get("Idempotency-Key"),
      state: "completed",
      result: { ok: true },
    });
  });
  const sessionRead = api("/api/session").catch(error => error);
  const featureRead = api("/api/read/relatedThreads", { threadId: "owned" }).catch(error => error);
  await Promise.all([sessionStarted.promise, featureStarted.promise]);
  replySession(jsonResponse({ ok: false, message: "服务暂不可用" }, 503));
  assert.equal((await sessionRead).code, 503);
  await assert.rejects(
    api("/api/action/send", { threadId: "owned", prompt: "测试" }, "before-feature"),
    error => error.notSubmitted === true
  );
  replyFeature(jsonResponse({ ok: false, message: "侧边会话暂不可用" }, 503));
  assert.equal((await featureRead).code, 503);
  await assert.rejects(
    api("/api/action/send", { threadId: "owned", prompt: "测试" }, "after-feature"),
    error => error.notSubmitted === true
  );
  assert.deepEqual(calls.map(call => call.path), ["/api/session", "/api/read/relatedThreads"]);
});


test("网关503、非业务JSON、429及Retry-After仍阻止冷却期内的新请求", async () => {
  for (const response of [
    () => new Response("<html>gateway unavailable</html>", { status: 503 }),
    () => jsonResponse({ message: "unknown gateway" }, 503),
    () => jsonResponse({ ok: false, message: "限流" }, 429, { "Retry-After": "60" }),
    () => jsonResponse({ ok: false, message: "稍后重试" }, 503, { "Retry-After": "30" }),
  ]) {
    const { api, calls } = await createTransportClient(response);
    await assert.rejects(api("/api/read/relatedThreads", { threadId: "owned" }));
    await assert.rejects(
      api("/api/action/send", { threadId: "owned", prompt: "测试" }, "only-once"),
      error => error.notSubmitted === true
    );
    assert.equal(calls.length, 1, "传输退避期间不得偷偷发送");
  }
});


test("整个服务状态读取失败与破损回包仍按线路失败处理", async () => {
  for (const response of [
    () => jsonResponse({ ok: false, message: "服务已停止" }, 503),
    () => new Response("{broken", { status: 200, headers: { "Content-Type": "application/json" } }),
  ]) {
    const { api, calls } = await createTransportClient(response);
    await assert.rejects(api("/api/session"));
    await assert.rejects(
      api("/api/read/thread", { threadId: "owned" }),
      error => error.notSubmitted === true
    );
    assert.equal(calls.length, 1);
  }
});


test("未知写回执仍保持未知并且只派发一次，不因业务错误隔离而重放", async () => {
  const { api, calls } = await createTransportClient(() =>
    jsonResponse({ ok: false, message: "结果待确认", outcomeUnknown: true }, 503));
  await assert.rejects(
    api("/api/action/send", { threadId: "owned", prompt: "测试" }, "only-once"),
    error => error.code === 503 && error.outcomeUnknown === true
  );
  assert.equal(calls.length, 1);
});
