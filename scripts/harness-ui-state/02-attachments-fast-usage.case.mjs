import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader as rawCreateHarnessModuleLoader } from "../harness-esm-loader.mjs";
import { spawnHidden } from "../hidden-process.mjs";
import { localFileReference } from "../../assets/harness/file-reference.js";
import * as realLocalInputs from "../../assets/harness/local-inputs.js";
import {
  localInputBridge,
  stagedImageUrl,
  validateLocalInputs,
} from "../../assets/harness/local-inputs.js";
import * as realTransferInputs from "../../assets/harness/transfer-inputs.js";
import {
  captureTransferInputs,
  hasTransferFiles,
  readTransferInputs,
} from "../../assets/harness/transfer-inputs.js";
import {
  formatQuotaResetCompact,
  formatTokenCount,
} from "../../assets/harness/format.js";
import { workspaceFileIconKind } from "../../assets/harness/ui/file-icons.js";

const HARNESS_ASSET_ROOT = resolve(import.meta.dirname, "../../assets/harness");
const DEV_HARNESS_PATH = resolve(import.meta.dirname, "../dev-harness.mjs");
const noop = () => {};
const asyncNoop = async () => {};
const activeCleanups = [];
const moduleExportNamesCache = new Map();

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

function mergeMockWithDescriptors(defaults, override) {
  const out = {};
  for (const src of [defaults, override]) {
    if (!src || typeof src !== "object") continue;
    for (const key of Object.getOwnPropertyNames(src)) {
      Object.defineProperty(out, key, Object.getOwnPropertyDescriptor(src, key));
    }
  }
  return out;
}

function prepareBoundaryMocks(mocks = {}) {
  const prepared = {};
  for (const [key, value] of Object.entries(mocks || {})) {
    prepared[key] = mergeMockWithDescriptors(null, value);
  }
  return prepared;
}

function createHarnessModuleLoader({ mocks = {}, globals = {}, ...rest } = {}) {
  const preparedMocks = prepareBoundaryMocks(mocks);
  const mockEntries = Object.entries(preparedMocks);
  const rawLoader = rawCreateHarnessModuleLoader({
    mocks: preparedMocks,
    globals,
    ...rest,
  });
  let padPromise = null;
  const ensurePadded = () => {
    if (!padPromise) {
      padPromise = (async () => {
        for (const [key, merged] of mockEntries) {
          if (!merged || typeof merged !== "object" || Array.isArray(merged)) continue;
          // 仅为显式 mock 的边界依赖补齐剩余未用到的命名导出，未列入 mocks 的模块一律加载真实生产源码。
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

function deferred() {
  let resolvePromise, rejectPromise;
  const promise = new Promise((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function flush() {
  return new Promise(resolvePromise => setImmediate(resolvePromise));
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
  constructor(tag = "div", className = "", text = "", { animate = null } = {}) {
    this.tag = String(tag || "div").toLowerCase();
    this.tagName = this.tag.toUpperCase();
    this.className = className ? String(className) : "";
    this.children = [];
    this.childNodes = this.children;
    this.parentNode = null;
    this.parentElement = null;
    this.attributes = {};
    this.attrs = this.attributes;
    this.dataset = {};
    this.style = {
      setProperty(k, v) { this[k] = String(v); },
      removeProperty(k) { delete this[k]; },
      getPropertyValue(k) { return this[k] || ""; },
    };
    this.hidden = false;
    this.disabled = false;
    this.readOnly = false;
    this.inert = false;
    this.open = false;
    this.value = "";
    this.rows = 0;
    this.title = "";
    this.id = "";
    this.type = "";
    this.href = "";
    this.placeholder = "";
    this.isConnected = true;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 120;
    this.scrollWidth = 120;
    this.clientWidth = 120;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.listeners = new Map();
    this._text = text ? String(text) : "";
    this._src = "";
    this.innerHTML = "";
    this.currentTime = 0;
    this.duration = 10;
    this.readyState = 0;
    this.paused = true;
    this.ended = false;
    if (animate) this.animate = animate;
  }
  get textContent() {
    return this._text + (this.children.length ? this.children.map(c => c?.textContent || "").join("") : "");
  }
  set textContent(v) {
    for (const child of this.children) {
      if (child && typeof child === "object") {
        child.parentNode = null;
        child.parentElement = null;
      }
    }
    this.children = [];
    this.childNodes = this.children;
    this._text = v == null ? "" : String(v);
  }
  get src() { return this._src; }
  set src(v) {
    this._src = v == null ? "" : String(v);
    this.attributes.src = this._src;
    this.currentSrc = this._src;
  }
  get firstElementChild() { return this.children[0] || null; }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children.at(-1) || null; }
  get classList() {
    const n = this;
    return {
      get tokens() { return new Set(String(n.className || "").split(/\s+/).filter(Boolean)); },
      add(...names) {
        const s = new Set(String(n.className || "").split(/\s+/).filter(Boolean));
        for (const name of names) if (name) s.add(String(name));
        n.className = [...s].join(" ");
      },
      remove(...names) {
        const drop = new Set(names.map(String));
        n.className = String(n.className || "").split(/\s+/).filter(t => t && !drop.has(t)).join(" ");
      },
      toggle(name, force) {
        const s = new Set(String(n.className || "").split(/\s+/).filter(Boolean));
        const next = force === undefined ? !s.has(name) : Boolean(force);
        if (next) s.add(name); else s.delete(name);
        n.className = [...s].join(" ");
        return next;
      },
      contains(name) {
        return String(n.className || "").split(/\s+/).includes(name);
      },
    };
  }
  append(...items) {
    for (const item of items) {
      if (item == null || item === false) continue;
      const node = (typeof item === "string" || typeof item === "number")
        ? { nodeType: 3, textContent: String(item), parentNode: this, parentElement: this }
        : item;
      if (node.parentNode && Array.isArray(node.parentNode.children)) {
        const idx = node.parentNode.children.indexOf(node);
        if (idx >= 0) node.parentNode.children.splice(idx, 1);
      }
      node.parentNode = this;
      node.parentElement = this;
      this.children.push(node);
    }
  }
  prepend(...items) {
    for (const item of [...items].reverse()) {
      if (item == null || item === false) continue;
      const node = (typeof item === "string" || typeof item === "number")
        ? { nodeType: 3, textContent: String(item), parentNode: this, parentElement: this }
        : item;
      node.parentNode = this;
      node.parentElement = this;
      this.children.unshift(node);
    }
  }
  insertBefore(node, before) {
    if (!node) return node;
    if (node.parentNode && Array.isArray(node.parentNode.children)) {
      const oldIdx = node.parentNode.children.indexOf(node);
      if (oldIdx >= 0) node.parentNode.children.splice(oldIdx, 1);
    }
    const idx = before ? this.children.indexOf(before) : -1;
    node.parentNode = this;
    node.parentElement = this;
    if (idx >= 0) this.children.splice(idx, 0, node);
    else this.children.push(node);
    return node;
  }
  before(...items) {
    const parent = this.parentNode;
    if (!parent || !Array.isArray(parent.children)) return;
    let idx = parent.children.indexOf(this);
    if (idx < 0) return;
    for (const item of items) {
      if (item == null || item === false) continue;
      const node = (typeof item === "string" || typeof item === "number")
        ? { nodeType: 3, textContent: String(item), parentNode: parent, parentElement: parent }
        : item;
      node.parentNode = parent;
      node.parentElement = parent;
      parent.children.splice(idx++, 0, node);
    }
  }
  after(...items) {
    const parent = this.parentNode;
    if (!parent || !Array.isArray(parent.children)) return;
    let idx = parent.children.indexOf(this);
    if (idx < 0) return;
    for (const item of items) {
      if (item == null || item === false) continue;
      const node = (typeof item === "string" || typeof item === "number")
        ? { nodeType: 3, textContent: String(item), parentNode: parent, parentElement: parent }
        : item;
      node.parentNode = parent;
      node.parentElement = parent;
      parent.children.splice(++idx, 0, node);
    }
  }
  replaceChildren(...items) {
    for (const old of this.children) {
      if (old && typeof old === "object") {
        old.parentNode = null;
        old.parentElement = null;
      }
    }
    this.children = [];
    this.childNodes = this.children;
    this._text = "";
    this.append(...items);
  }
  remove() {
    this.isConnected = false;
    if (this.parentNode && Array.isArray(this.parentNode.children)) {
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
    }
    this.parentNode = null;
    this.parentElement = null;
  }
  setAttribute(name, value) {
    const str = String(value);
    this.attributes[name] = str;
    if (name === "id") this.id = str;
    if (name === "src") { this._src = str; this.currentSrc = str; }
  }
  getAttribute(name) {
    if (name === "src") return this._src || this.attributes.src || null;
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
    if (name === "src") { this._src = ""; this.currentSrc = ""; }
  }
  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event) {
    const evt = typeof event === "string" ? { type: event, target: this } : { target: this, ...event };
    for (const fn of [...(this.listeners.get(evt.type) || [])]) fn.call(this, evt);
    this[`on${evt.type}`]?.(evt);
    return true;
  }
  focus() {}
  blur() {}
  click() { if (!this.disabled) this.onclick?.({ target: this, preventDefault: noop, stopPropagation: noop }); }
  showModal() { this.open = true; }
  close() {
    if (!this.open) return;
    this.open = false;
    this.onclose?.();
  }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  load() {}
  matches(sel) {
    if (sel === ":popover-open") return false;
    if (sel === "dialog[open]") return this.tag === "dialog" && this.open;
    return false;
  }
  closest(selector) {
    const parts = String(selector || "").split(",").map(s => s.trim()).filter(Boolean);
    const matchOne = (node, s) => {
      if (!node || !node.tag) return false;
      if (s === "[hidden]") return Boolean(node.hidden);
      if (s === "[inert]") return Boolean(node.inert);
      if (s.startsWith("#")) return node.id === s.slice(1);
      if (s.startsWith(".")) return node.classList.contains(s.slice(1));
      return node.tag === s.toLowerCase();
    };
    for (let cur = this; cur; cur = cur.parentNode) {
      if (parts.some(p => matchOne(cur, p))) return cur;
    }
    return null;
  }
  getBoundingClientRect() {
    return this._rect || { left: 400, top: 700, right: 520, bottom: 730, width: 120, height: 30 };
  }
  querySelectorAll(selector) {
    const parts = String(selector || "").split(",").map(s => s.trim()).filter(Boolean);
    const matchOne = (node, s) => {
      if (!node || !node.tag) return false;
      if (s === "dialog[open]") return node.tag === "dialog" && node.open;
      if (s.startsWith("#")) return node.id === s.slice(1);
      if (s.startsWith(".")) return node.classList.contains(s.slice(1));
      return node.tag === s.toLowerCase();
    };
    const out = [];
    const walk = node => {
      for (const child of node.children || []) {
        if (parts.some(p => matchOne(child, p))) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function makeEl(tag = "div", className = "", text = "") {
  return new FakeNode(tag, className, text);
}

function localInputFixtures() {
  return [
    { kind: "file", name: "需求说明.txt", size: 3, files: [{ path: "需求说明.txt", data: "YWJj" }], directories: [] },
    { kind: "folder", name: "素材", size: 2, files: [{ path: "子目录/a.txt", data: "aGk=" }],
      directories: ["子目录", "空目录"] },
    { kind: "folder", name: "空文件夹", size: 0, files: [], directories: [] }
  ];
}

// 底栏按窗口名称核对数值，避免布局调整后把 7d 的比例误当成 5h。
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

// ---------------------------------------------------------------------------
// Cluster A：正文浏览器菜单与本机打开文件（真实 features/local-files.js）
// ---------------------------------------------------------------------------
async function localFileBrowserHarness({ android = false, desktop = true, nativeClient = false } = {}) {
  const opened = [], requests = [], notices = [];
  const state = {
    android,
    creating: false,
    selectedId: "thread-1",
    thread: { id: "thread-1", cwd: "E:/repo" },
    relatedSessionView: null,
    openAndroidBrowser: async url => { opened.push(["android", url]); },
    api: async (path, payload) => {
      requests.push([path, JSON.parse(JSON.stringify(payload))]);
      return { ok: true };
    },
  };
  const loader = createHarnessModuleLoader({
    globals: {
      document: { querySelector: () => null, querySelectorAll: () => [], hidden: false },
      location: new URL("http://127.0.0.1:45222/#thread=thread-1"),
      matchMedia: () => ({ matches: desktop }),
      window: {
        ...(nativeClient ? { __TAURI__: { core: { invoke() {} } } } : {}),
        open: (...args) => { opened.push(["web", ...args]); return {}; },
        addEventListener: noop,
        removeEventListener: noop,
      },
    },
    mocks: {
      "platform.js": {
        desktopWindowBridge: () => null,
        isAndroidContainer: () => state.android,
        openAndroidBrowser: url => state.openAndroidBrowser(url),
      },
      "workspace-preview.js": { openWorkspacePreviewWindow: noop },
      "ui/notice.js": { notice: (...args) => notices.push(args) },
      "ui/clipboard.js": { copyText: noop },
      "ui/popup.js": { activePopup: null, cancelPendingPopup: noop, openDeferredPopup: noop, openPopup: noop },
      "core/pane-registry.js": {
        readMainSessionState: () => ({
          creating: state.creating,
          selectedId: state.selectedId,
          thread: state.thread,
          turns: new Map(),
        }),
      },
      "features/api.js": {
        api: (...args) => state.api(...args),
      },
      "features/session/capabilities.js": {
        privateInputScope: value => value?.device?.id || "",
      },
      "features/session/open-in.js": {
        applicationIcon: () => ({}),
        fileOpenInMenu: () => ({ disabled: false, submenu: [], openTarget: noop }),
      },
      "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
      "features/session/related-state.js": {
        get relatedSessionView() { return state.relatedSessionView; },
      },
    },
  });

  const [coreStateMod, localFilesMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/local-files.js"),
  ]);
  coreStateMod.setPageLeaving(false);
  coreStateMod.setSession({ device: { id: "menu-device" } });

  return {
    state,
    opened,
    requests,
    notices,
    coreStateMod,
    localFilesMod,
    dispose: () => loader.dispose(),
  };
}

test("正文浏览器菜单沿用平台入口和所属会话，切换授权后旧菜单不能再打开", async () => {
  for (const android of [true, false]) {
    const h = await localFileBrowserHarness({ android, desktop: false });
    try {
      const actions = h.localFilesMod.localFileReferenceActions();
      // UI-005：Markdown/代码不展示浏览器入口；HTML 展示浏览器入口且不依赖正文预览回调。
      assert.equal(actions.getMenuOptions("./README.md", null).find(o => o.value === "openBrowser"), undefined);
      const options = actions.getMenuOptions("./index.html", null);
      const browserOption = options.find(o => o.value === "openBrowser");
      assert.ok(browserOption);
      assert.equal(browserOption.disabled, false, "浏览器入口不依赖正文预览回调");
      browserOption.action();
      await flush();
      if (android) {
        assert.equal(h.opened[0][0], "android");
        assert.equal(new URL(h.opened[0][1]).pathname, "/api/workspace/view/thread-1/E%3A/repo/index.html");
        assert.deepEqual(h.requests, []);
      } else {
        assert.deepEqual(h.requests[0], ["/api/workspace/open-browser", { threadId: "thread-1", path: "E:/repo/index.html" }]);
        assert.deepEqual(h.opened, []);
      }
      h.coreStateMod.setSession({ device: { id: "other-device" } });
      browserOption.action();
      await flush();
      assert.equal(android ? h.opened.length : h.requests.length, 1);
      assert.deepEqual(h.notices, []);
    } finally {
      h.dispose();
    }
  }
});


test("Android 浏览器文件地址保留绝对路径及编码，拒绝父级路径且失败不转系统浏览器", async () => {
  const h = await localFileBrowserHarness({ android: true });
  await h.localFilesMod.openLocalFileInBrowser("/home/junes/文档/文件 #1.html");
  const url = new URL(h.opened[0][1]);
  assert.equal(url.pathname, "/api/workspace/view/thread-1/%2Fhome/junes/%E6%96%87%E6%A1%A3/%E6%96%87%E4%BB%B6%20%231.html");
  assert.equal(url.hash, "");
  await h.localFilesMod.openLocalFileInBrowser("../private.html");
  assert.equal(h.opened.length, 1);
  assert.equal(h.notices.at(-1)[0], "文件路径无效");
  h.state.openAndroidBrowser = async () => { throw new Error("当前 App 不支持浏览器"); };
  await h.localFilesMod.openLocalFileInBrowser("./README.md");
  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.notices.at(-1), ["当前 App 不支持浏览器", true]);
});


test("PC 原生文件打开失败只提示实际错误，不回退到 HTTP 预览或自动重复打开", async () => {
  const h = await localFileBrowserHarness();
  h.state.api = async () => { throw new Error("文件不存在或已被删除"); };
  await h.localFilesMod.openLocalFileInBrowser("removed.md");
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.notices, [["文件不存在或已被删除", true]]);
  h.state.selectedId = null;
  await h.localFilesMod.openLocalFileInBrowser("AGENTS.md");
  assert.equal(h.notices.at(-1)[0], "当前会话没有可用的工作区文件");
});


// ---------------------------------------------------------------------------
// Cluster B：独立客户端未读角标（真实 features/sidebar/list-state.js + list.js）
// ---------------------------------------------------------------------------
async function clientUnreadBadgeHarness() {
  const counts = [], requests = [], intervals = [];
  const doc = { hidden: true };
  const win = { __ELVES_UNREAD_BADGE__: { setCount: count => counts.push(count) } };
  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      navigator: { onLine: true },
      window: win,
      setInterval: (callback, delay) => { intervals.push({ callback, delay }); return intervals.length; },
      clearInterval: noop,
    },
    mocks: {
      "ui/dom.js": { $: () => null, button: makeEl, element: makeEl },
      "ui/clipboard.js": { copyText: noop },
      "ui/icons.js": { icon: () => makeEl("span") },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { activePopup: null, closePopup: noop, fitPopup: noop, openPopup: noop, renderPopup: noop, togglePopup: noop },
      "ui/select.js": { setSelectOptions: noop },
      "core/actions.js": { mutate: asyncNoop, reloadThread: asyncNoop, selectThread: asyncNoop },
      "core/pane-registry.js": {
        getMainConversationPane: () => null,
        getMainPaneRef: () => null,
        readMainSessionState: () => ({ creating: false, selectedId: null, thread: null, turns: new Map() }),
      },
      "features/api.js": {
        api: async (path, payload, _id, signal, options) => {
          assert.equal(path, "/api/read/sidebar");
          assert.equal(options.resourcePriority, "background");
          const request = { ...deferred(), payload, signal };
          requests.push(request);
          return request.promise;
        },
        promoteReadPriority: noop,
      },
      "features/appearance/theme.js": { appearance: {} },
      "features/composer/creation-state.js": { newChatProjectOptions: () => [] },
      "features/composer/drafts.js": { threadHasUnsentDraft: () => false },
      "features/composer/new-chat.js": { changeCreationProject: noop },
      "features/conversation/selection-state.js": { selectionController: null },
      "features/conversation/selection.js": { startNewChat: noop },
      "features/messages/user-content.js": { markVisibleThreadRead: asyncNoop },
      "features/session/capabilities.js": {
        antigravityThreadId: id => String(id || "").startsWith("antigravity-"),
        anyBackendConnected: () => true,
        claudeThreadId: id => String(id || "").startsWith("claude-"),
        isActiveThread: () => false,
        privateInputScope: value => value?.device?.id || "",
      },
      "features/session/connection-state.js": {
        foregroundReadGeneration: 0,
        initialAuthenticationRequired: false,
        recordRuntimeDiagnostic: noop,
      },
      "features/session/instances.js": {
        enabledInstanceIds: () => ["codex:local", "claude:wsl:test"],
      },
      "features/session/open-in.js": { applicationIcon: () => makeEl("span"), projectOpenInExplorer: () => null, threadOpenInMenu: () => null },
      "features/session/related-state.js": { relatedSessionView: null, syncSideThreadUnread: noop },
      "features/session/thread-cache.js": { cacheDisplayData: noop, sidebarSnapshot: v => v },
      "features/sidebar/actions.js": {
        filterSideThreadSidebar: noop,
        hasPendingRecentPrioritySort: () => false,
        independentThreadWindowAvailable: () => false,
        sidebarBusy: false,
        sidebarFilters: {},
      },
      "features/settings/shared-state.js": { sharedSettingsState: { ready: true, settings: {} } },
      "features/sidebar/deletion-state.js": {
        filterDeletedSidebar: noop,
        threadDeletionChecks: new Map(),
        threadDeletionKey: id => id,
        threadDeletions: new Map(),
      },
      "features/sidebar/filters.js": { projectTypeVisible: () => true, renderSessionFilter: noop, sessionTypeVisible: () => true },
      "features/sidebar/thread-deletion.js": { checkThreadDeletion: asyncNoop, deleteSidebarThread: asyncNoop, threadDeletionConflict: () => false },
    },
  });

  const [coreStateMod, listStateMod, listMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/sidebar/list-state.js"),
    loader.importModule("features/sidebar/list.js"),
  ]);
  coreStateMod.setPageLeaving(false);
  coreStateMod.setSession({ device: { id: "device-a" } });
  coreStateMod.setSidebar(null);

  return {
    doc,
    win,
    counts,
    requests,
    intervals,
    coreStateMod,
    listStateMod,
    listMod,
    // document.hidden === true 时，真实 loadSidebar() 直接委派至内部 refreshClientUnreadBadge()
    refreshClientUnreadBadge: () => listMod.loadSidebar(),
    dispose: () => loader.dispose(),
  };
}


async function loadSidebarListState() {
  const loader = createHarnessModuleLoader({
    globals: {
      document: { querySelector: () => null, querySelectorAll: () => [], hidden: false },
    },
    mocks: {
      "ui/dom.js": { $: () => null, element: makeEl },
      "features/session/capabilities.js": {
        antigravityThreadId: id => String(id || "").startsWith("antigravity-"),
        claudeThreadId: id => String(id || "").startsWith("claude-"),
      },
    },
  });
  return loader.importModule("features/sidebar/list-state.js");
}


test("独立客户端角标按未读主会话去重，最近/项目/置顶重复与子会话不增加数字", async () => {
  const { clientUnreadThreadCount } = await loadSidebarListState();
  const main = { id: "codex-a", hasUnreadTurn: true };
  const value = {
    recent: [main, { id: "claude-b", hasUnreadTurn: true },
      { id: "side", hasUnreadTurn: true }, { id: "agent", threadSource: "subagent", hasUnreadTurn: true },
      { id: "child", parentThreadId: "codex-a", hasUnreadTurn: true },
      { id: "archived", archived: true, hasUnreadTurn: true },
      { id: "read", hasUnreadTurn: false, priority: { attentionState: "unread" } }],
    pinnedThreads: [main],
    projects: [{ threads: [main, { id: "only-project", hasUnreadTurn: true }] }],
    sideThreadIds: ["side"],
  };
  assert.equal(clientUnreadThreadCount(value), 3);
  value.recent[1].hasUnreadTurn = false;
  assert.equal(clientUnreadThreadCount(value), 2);
  assert.equal(clientUnreadThreadCount(null), 0);
});


test("任务栏角标按会话栏未读状态计数并排除执行中会话", async () => {
  const { clientUnreadThreadCount } = await loadSidebarListState();
  const value = { pinnedThreads: [], projects: [], recent: [
    { id: "idle-unread", hasUnreadTurn: true },
    { id: "priority-running", hasUnreadTurn: true, priority: { attentionState: "unread", active: true } },
    { id: "status-running", hasUnreadTurn: true, status: { type: "inProgress" } },
    { id: "waiting-reply", hasUnreadTurn: true, status: { type: "waiting" } },
    { id: "side-running", hasUnreadTurn: true, sideThreadAttention: { active: true } },
    { id: "explicit-idle", hasUnreadTurn: true, status: { type: "active" },
      priority: { attentionState: "unread", active: false } },
  ] };
  assert.equal(clientUnreadThreadCount(value), 2, "执行中会话不计入，明确的 idle 优先于旧 status");
  value.recent[0].priority = { attentionState: "unread", active: true };
  assert.equal(clientUnreadThreadCount(value), 1, "未读会话开始执行后立即减少角标");
  value.recent[0].priority.active = false;
  assert.equal(clientUnreadThreadCount(value), 2, "执行结束后仍按原未读标记恢复计数");
});


test("后台角标读取共享请求并合并后续刷新，携带轻量标记且不更新聊天正文或侧栏对象", async () => {
  const h = await clientUnreadBadgeHarness();
  const original = { recent: [], projects: [], pinnedThreads: [] };
  h.coreStateMod.setSidebar(original);
  const first = h.refreshClientUnreadBadge(), second = h.refreshClientUnreadBadge();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].payload.lightweight, true);
  h.requests[0].resolve({ recent: [{ id: "a", hasUnreadTurn: true }], pinnedThreads: [], projects: [] });
  await flush();
  assert.equal(h.requests.length, 2);
  h.requests[1].resolve({ recent: [], pinnedThreads: [], projects: [] });
  await Promise.all([first, second]);
  assert.deepEqual(h.counts, [1, 0]);
  assert.equal(h.coreStateMod.getSidebar(), original);
});


test("角标授权切换和回到前台拒绝旧结果，网络错误不伪造清零", async () => {
  for (const reason of ["authorization", "visible", "network"]) {
    const h = await clientUnreadBadgeHarness();
    try {
      const operation = h.refreshClientUnreadBadge();
      if (reason === "authorization") h.coreStateMod.setSession({ device: { id: "device-b" } });
      if (reason === "visible") h.doc.hidden = false;
      if (reason === "network") h.requests[0].reject(new Error("暂时离线"));
      else h.requests[0].resolve({ recent: [{ id: "stale", hasUnreadTurn: true }] });
      await operation;
      assert.deepEqual(h.counts, [], reason);
    } finally {
      h.dispose();
    }
  }
});


test("仅独立客户端后台保留六十秒轻量角标轮询，停止后清零且迟到读取不能恢复旧数字", async () => {
  const h = await clientUnreadBadgeHarness();
  h.listMod.startClientUnreadBadgePolling();
  assert.equal(h.intervals[0].delay, 60000);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].payload.lightweight, true);
  h.listMod.stopClientUnreadBadgePolling(true);
  assert.equal(h.requests[0].signal.aborted, true);
  h.requests[0].resolve({ recent: [{ id: "late", hasUnreadTurn: true }] });
  await flush();
  assert.deepEqual(h.counts, [0]);
  delete h.win.__ELVES_UNREAD_BADGE__;
  await h.refreshClientUnreadBadge();
  h.listMod.startClientUnreadBadgePolling();
  assert.equal(h.requests.length, 1, "普通网页没有新增后台查询");
  assert.equal(h.intervals.length, 1);
});


// ---------------------------------------------------------------------------
// Cluster C：历史消息编辑（真实 action-capabilities.js / message-edit.js / queue/state.js / pending-state.js / theme.js）
// ---------------------------------------------------------------------------
async function createMessageEditHarness({
  backend = "claude",
  id = null,
  thread = null,
  turns = null,
  mutateImpl = null,
  selectThreadImpl = null,
  loadSidebarImpl = null,
  scheduleMessagesImpl = null,
  noticeImpl = null,
  rememberDraftImpl = null,
  beginReceiptActivityImpl = null,
  setButtonLoadingImpl = null,
  promptNode = null,
  writePromptContentImpl = null,
  antigravityUnsupportedGoalControlImpl = null,
  randomIdImpl = null,
} = {}) {
  const threadId = id || (
    backend === "claude" ? "claude-11111111-2222-4333-8444-555555555555"
      : backend === "antigravity" ? "antigravity-11111111-2222-4333-8444-555555555555"
        : "11111111-2222-4333-8444-555555555555"
  );
  const first = {
    id: "first-message", type: "userMessage", text: "较早的问题",
    messageMetadata: { turnId: "first-turn", messageId: "first-message", editable: true },
  };
  const second = {
    id: "second-message", type: "userMessage", text: "较晚的问题",
    messageMetadata: { turnId: "second-turn", messageId: "second-message", editable: true },
  };
  const state = {
    selectedId: threadId,
    selectionVersion: 1,
    creating: false,
    historyInitialized: false,
    thread: thread || {
      id: threadId,
      editableMessage: null,
      editHistoryHead: "native-head",
      messageEditReady: true,
      requests: [],
      capabilities: { messageEdit: true, messageEditHistory: true },
    },
    turns: turns || new Map([
      ["first-turn", { id: "first-turn", items: [first] }],
      ["second-turn", { id: "second-turn", items: [second] }],
    ]),
    activeThread: false,
    selectedModel: "",
    selectedEffort: "",
  };
  let seq = 0;
  const promptEl = promptNode || makeEl("div");

  const loader = createHarnessModuleLoader({
    globals: {
      document: { hidden: false, execCommand: () => false, querySelector: () => null, querySelectorAll: () => [] },
      window: { addEventListener: noop, removeEventListener: noop },
      navigator: { userAgent: "" },
    },
    mocks: {
      "platform.js": { isAndroidContainer: () => false },
      "ui/button.js": {
        createButton: ({ label, className, onClick }) => {
          const btn = makeEl("button", className, label);
          if (onClick) btn.onclick = onClick;
          return btn;
        },
        setButtonLoading: setButtonLoadingImpl
          || ((node, loading, opts = {}) => {
            node.disabled = Boolean(loading || opts.disabled);
            node.setAttribute("aria-busy", String(Boolean(loading)));
          }),
      },
      "ui/clipboard.js": { copyText: async () => true },
      "ui/dom.js": { $: sel => (sel === "#prompt" ? promptEl : null), element: makeEl },
      "ui/icons.js": { icon: name => makeEl("span", `ui-icon ui-icon-${name}`) },
      "ui/notice.js": { notice: noticeImpl || noop },
      "core/pane-registry.js": {
        getMainConversationPane: () => null,
        getMainPaneComposer: () => null,
        getMainPaneRef: ref => (ref === "prompt" ? promptEl : null),
        readMainComposerState: () => ({ selectedModel: state.selectedModel, selectedEffort: state.selectedEffort }),
        readMainSessionState: () => state,
      },
      "core/stores.js": {
        readCache: { remove: asyncNoop },
        transcriptCache: { remove: noop },
      },
      "core/util.js": {
        randomId: randomIdImpl || (() => (backend === "antigravity" ? `edit-client-${++seq}` : "edit-client")),
      },
      "features/api.js": { api: async () => ({ ok: true }) },
      "features/composer/drafts.js": { rememberDraft: rememberDraftImpl || noop },
      "features/composer/file-mentions.js": { isMentionOwnedByInlineFileMentions: () => false },
      "features/composer/model-catalog.js": { modelContextKey: () => backend },
      "features/composer/model-choice.js": { currentModelId: () => state.selectedModel },
      "features/composer/options-state.js": { modelDefaults: {}, modelsScope: backend },
      "features/composer/prompt-editor.js": {
        focusPromptEditor: noop,
        promptPlainText: el => el?.textContent || "",
        resizeEditorInput: noop,
        writePromptContent: writePromptContentImpl || noop,
      },
      "features/composer/skill-context.js": { readSkillCatalogRecordForContext: () => null },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/history-state.js": {
        clearThreadInlineError: noop,
        currentClaudeHistoryOrder: () => null,
        setRecentHistoryPage: noop,
      },
      "features/conversation/live-store.js": { removeLiveThreadStore: noop },
      "features/conversation/pending-state.js": {
        acceptedSendItem: () => null,
        pending: null,
        reportMutationError: noop,
      },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: beginReceiptActivityImpl || (() => noop),
        captureReceiptOwner: payload => ({ payload }),
        receiptActivityForThread: () => null,
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/transcript-events.js": { enrichTurnTranscriptEvents: t => t },
      "features/goal/state.js": {
        antigravityUnsupportedGoalControl: antigravityUnsupportedGoalControlImpl || (() => ""),
      },
      "features/messages/user-content.js": {
        messageCopyText: item => item?.text || "",
        messageEditText: item => item?.text || "",
        textContent: item => item?.text || "",
      },
      "features/queue/sent-display.js": { clearSentMessageDisplays: noop, confirmSendDisplay: noop },
      "features/quotes/render.js": { closeQuotePreviewPopover: noop, renderComposerQuotesBar: noop },
      "features/session/capabilities.js": {
        antigravityThreadId: value => backend === "antigravity" && value === threadId,
        claudeThreadId: value => backend === "claude" && value === threadId,
        isActiveThread: () => state.activeThread,
        privateInputScope: value => value?.device?.id || "scope",
        threadReadOnly: () => false,
      },
      "features/session/related.js": { relatedViewForThread: () => null },
      "features/session/thread-cache.js": { readScope: "scope" },
      "features/settings/shared-state.js": { sharedSettingsState: { ready: true, settings: {} } },
    },
  });

  const [coreStateMod, actionsMod, actionCapsMod, queueStateMod, messageEditMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/session/action-capabilities.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/messages/message-edit.js"),
  ]);

  coreStateMod.setConnected(true);
  coreStateMod.setBusy(false);
  coreStateMod.setStopping(false);
  coreStateMod.setSession({ device: { id: "edit-device" }, capabilities: { queueSendRecovery: true } });

  actionsMod.registerActions({
    closeComposerMenus: noop,
    loadSidebar: loadSidebarImpl || asyncNoop,
    mutate: mutateImpl || (async () => ({ ok: true, edited: true })),
    reloadThread: asyncNoop,
    renderMessages: noop,
    scheduleMessages: scheduleMessagesImpl || noop,
    selectThread: selectThreadImpl || asyncNoop,
    updateComposer: noop,
  });

  return {
    id: threadId,
    first,
    second,
    state,
    promptEl,
    coreStateMod,
    actionCapsMod,
    queueStateMod,
    messageEditMod,
    submitEdit() {
      const form = messageEditMod.editingMessage?.form || messageEditMod.messageEditor();
      form.onsubmit({ preventDefault: noop });
    },
    dispose: () => loader.dispose(),
  };
}


for (const backend of ["claude", "codex"]) {
test(`${backend} 历史编辑保留每条原生消息的编辑能力，并能选择较早问题`, async () => {
  const h = await createMessageEditHarness({ backend });
  h.queueStateMod.syncEditableMessageMetadata();
  assert.equal(h.first.messageMetadata.editable, true);
  h.messageEditMod.beginMessageEdit(h.id, h.first);
  assert.equal(h.messageEditMod.editingMessage.turnId, "first-turn");
  assert.equal(h.messageEditMod.editingMessage.historyHead, "native-head");
  assert.equal(h.messageEditMod.editingMessage.clientUserMessageId, "edit-client");
  h.state.thread.messageEditReady = false;
  assert.equal(h.actionCapsMod.threadSentMessageEditAllowed(h.id), false, "未知/执行中状态不能开放编辑");
  h.state.thread.messageEditReady = true;
  h.messageEditMod.setEditingMessage(null);
  h.state.activeThread = true;
  h.messageEditMod.beginMessageEdit(h.id, h.first);
  assert.equal(h.messageEditMod.editingMessage, null);
});

test(`${backend} 历史编辑核对原生历史头与具体节点，旧引擎保留最后一条校验`, async () => {
  const h = await createMessageEditHarness({ backend });
  // 通过真实 beginMessageEdit + messageEditor + updateMessageEditor 验证原生历史头与逐条节点陈旧判定。
  h.messageEditMod.beginMessageEdit(h.id, h.first);
  h.messageEditMod.messageEditor();
  assert.equal(h.messageEditMod.editingMessage.send.disabled, false);
  h.state.thread.editHistoryHead = "new-native-head";
  h.messageEditMod.updateMessageEditor();
  assert.equal(h.messageEditMod.editingMessage.send.disabled, true);
  h.state.thread.editHistoryHead = "native-head";
  h.first.messageMetadata.editable = false;
  h.messageEditMod.updateMessageEditor();
  assert.equal(h.messageEditMod.editingMessage.send.disabled, true);
  h.state.thread.capabilities = { messageEdit: true };
  h.state.thread.editableMessage = { turnId: "second-turn", messageId: "second-message" };
  h.messageEditMod.updateMessageEditor();
  assert.equal(h.messageEditMod.editingMessage.send.disabled, true);
  // 旧引擎下切换到最后一条 editableMessage 节点应放行编辑与发送。
  h.messageEditMod.setEditingMessage(null);
  h.messageEditMod.beginMessageEdit(h.id, h.second);
  h.messageEditMod.messageEditor();
  assert.equal(h.messageEditMod.editingMessage.send.disabled, false);
});

test(`${backend} 历史编辑的未知回执只核对同一新消息，排队证据不能确认编辑成功`, async () => {
  const id = backend === "claude"
    ? "claude-11111111-2222-4333-8444-555555555555"
    : "11111111-2222-4333-8444-555555555555";
  const calls = [];
  let state = "queued";
  const loader = createHarnessModuleLoader({
    globals: {
      document: { hidden: false, querySelector: () => null, querySelectorAll: () => [] },
    },
    mocks: {
      "ui/dom.js": { $: () => null, element: makeEl },
      "ui/notice.js": { notice: noop },
      "core/actions.js": { updateComposer: noop },
      "core/pane-registry.js": {
        readMainSessionState: () => ({ selectedId: id, turns: new Map(), thread: { id } }),
      },
      "features/api.js": {
        api: async (path, payload) => {
          calls.push(path);
          assert.equal(path, "/api/read/sendState");
          return { confirmed: true, threadId: id, clientUserMessageId: payload.clientUserMessageId, deliveryState: state };
        },
      },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false,
        claudeThreadId: value => backend === "claude" && value === id,
      },
      "features/conversation/receipt-context.js": { receiptNotice: noop },
    },
  });
  const [coreStateMod, pendingStateMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/conversation/pending-state.js"),
  ]);
  coreStateMod.setSession({ device: { id: "device" }, capabilities: { queueSendRecovery: true } });
  const current = {
    action: "editMessage", deviceId: "device",
    payload: { threadId: id, clientUserMessageId: "edit-client" },
  };
  assert.equal(await pendingStateMod.confirmPendingSend(current), null);
  state = "accepted";
  assert.equal((await pendingStateMod.confirmPendingSend(current)).deliveryState, "accepted");
  assert.equal(calls.length, 2);
});
}


test("Antigravity 会话仅开放最后一条消息编辑，且在编辑框按钮行左侧提示会回退文件", async () => {
  const id = "antigravity-11111111-2222-4333-8444-555555555555";
  const earlier = {
    id: "first-message", type: "userMessage", text: "旧问题",
    messageMetadata: { turnId: "first-turn", messageId: "first-message", editable: false },
  };
  const latest = {
    id: "last-message", type: "userMessage", text: "最后问题",
    messageMetadata: { turnId: "last-turn", messageId: "last-message", editable: true },
  };
  const mutated = [];
  const h = await createMessageEditHarness({
    backend: "antigravity",
    id,
    thread: {
      id,
      editableMessage: { turnId: "last-turn", messageId: "last-message", editable: true },
      editHistoryHead: "agy-head-2",
      messageEditReady: true,
      requests: [],
      capabilities: { messageEdit: true, messageEditHistory: false, messageEditRevertsFiles: true, messageEditModelSettings: true },
    },
    turns: new Map([
      ["first-turn", { id: "first-turn", items: [earlier] }],
      ["last-turn", { id: "last-turn", items: [latest] }],
    ]),
    antigravityUnsupportedGoalControlImpl: prompt => (prompt === "/goal clear" ? "Antigravity 不支持 /goal clear" : ""),
    mutateImpl: async (action, payload, opts) => {
      mutated.push({ action, payload, opts });
      return { ok: true, edited: true };
    },
  });

  // 1. 仅最后一条可编辑，较早消息不能进入编辑；未就绪或存在阻塞问答请求时拦截。
  assert.equal(h.actionCapsMod.threadSentMessageEditAllowed(id), true);
  h.messageEditMod.beginMessageEdit(id, earlier);
  assert.equal(h.messageEditMod.editingMessage, null, "较早轮次不可进入编辑");
  h.state.thread.requests = [{ id: "req-1" }];
  assert.equal(h.actionCapsMod.threadSentMessageEditAllowed(id), false, "存在待处理审批/问答请求时禁止编辑");
  h.state.thread.requests = [];
  h.state.thread.messageEditReady = false;
  assert.equal(h.actionCapsMod.threadSentMessageEditAllowed(id), false, "非空闲/未就绪状态禁止编辑");
  h.state.thread.messageEditReady = true;

  // 2. 进入最后一条消息编辑，按钮行左侧展示“提交会回退本轮已修改的文件”警告提示并建立 aria-describedby 关联。
  h.messageEditMod.beginMessageEdit(id, latest);
  assert.equal(h.messageEditMod.editingMessage?.turnId, "last-turn");
  assert.equal(h.messageEditMod.editingMessage?.historyHead, "agy-head-2");
  assert.ok(h.messageEditMod.editingMessage?.clientUserMessageId, "必须独立生成 clientUserMessageId");
  const form = h.messageEditMod.messageEditor();
  const actions = form.children[1];
  assert.equal(actions.className, "message-editor-actions");
  assert.equal(actions.children[0].className, "message-editor-hint");
  assert.equal(actions.children[0].hidden, false, "AGY 回退文件提示应在按钮行左侧可见");
  assert.equal(actions.children[0].children[1].textContent, "提交会回退本轮已修改的文件");
  assert.equal(h.messageEditMod.editingMessage.input.attrs["aria-describedby"], h.messageEditMod.editingMessage.hint.id);
  assert.equal(h.messageEditMod.editingMessage.send.attrs["aria-describedby"], h.messageEditMod.editingMessage.hint.id);
  assert.equal(actions.children[2].className, "message-editor-cancel");
  assert.equal(actions.children[3].className, "message-editor-send");

  // 3. 出现错误或状态提示时，左侧让位于 status 文本并切换 aria-describedby。
  h.messageEditMod.editingMessage.error = "回退失败";
  h.messageEditMod.updateMessageEditor();
  assert.equal(h.messageEditMod.editingMessage.status.hidden, false);
  assert.equal(h.messageEditMod.editingMessage.hint.hidden, true);
  assert.equal(h.messageEditMod.editingMessage.input.attrs["aria-describedby"], h.messageEditMod.editingMessage.status.id);
  h.messageEditMod.editingMessage.error = "";
  h.messageEditMod.updateMessageEditor();
  assert.equal(h.messageEditMod.editingMessage.hint.hidden, false);
  assert.equal(h.messageEditMod.editingMessage.input.attrs["aria-describedby"], h.messageEditMod.editingMessage.hint.id);

  // 4. 非法 /goal 控制子命令在前端预拦截，不发往后端。
  h.messageEditMod.editingMessage.text = "/goal clear";
  h.submitEdit();
  await flush();
  assert.equal(mutated.length, 0);
  assert.match(h.messageEditMod.editingMessage.error, /不支持 \/goal clear/);
  h.messageEditMod.editingMessage.error = "";

  // 5. editHistoryHead 变化时提前判陈旧拦截，防止提交过期目标。
  h.state.thread.editHistoryHead = "agy-head-3";
  h.messageEditMod.updateMessageEditor();
  assert.equal(h.messageEditMod.editingMessage.send.disabled, true, "editHistoryHead 变化后应判陈旧禁用发送");
  h.state.thread.editHistoryHead = "agy-head-2";
  h.messageEditMod.editingMessage.text = "修改后的问题";
  h.messageEditMod.updateMessageEditor();
  assert.equal(h.messageEditMod.editingMessage.send.disabled, false);

  // 6. 正常提交携带 historyHead 与 clientUserMessageId；无 editHistoryHead 时仍独立携带 clientUserMessageId。
  h.submitEdit();
  await flush();
  assert.equal(mutated.length, 1);
  assert.equal(mutated[0].action, "editMessage");
  assert.equal(mutated[0].payload.historyHead, "agy-head-2");
  assert.ok(mutated[0].payload.clientUserMessageId);

  // 7. 不回退文件的引擎（如 Codex/Claude）隐藏该提示且移除 aria-describedby。
  h.state.thread.editHistoryHead = null;
  h.messageEditMod.beginMessageEdit(id, latest);
  assert.ok(h.messageEditMod.editingMessage.clientUserMessageId, "即使 editHistoryHead 为空也必须生成 clientUserMessageId");
  h.messageEditMod.messageEditor();
  h.state.thread.capabilities.messageEditRevertsFiles = false;
  h.messageEditMod.updateMessageEditor();
  assert.equal(h.messageEditMod.editingMessage.hint.hidden, true);
  assert.equal(h.messageEditMod.editingMessage.input.attrs["aria-describedby"], undefined);
  h.dispose();

  // 8. 视觉与排版契约：始终单行不折行、--warning-text 满足 4.5:1、图标首行等高槽位与 status/hint 字号行高统一。
  assert.equal(actions.children[0].children[0].className, "message-editor-hint-icon");
  const sheet = loadHarnessCss();
  assert.ok(sheet.findRules(".message-editor-actions").length > 0);
  assert.equal(
    sheet.hasAnyDeclaration(".message-editor-actions", "flex-wrap", /^wrap\b/),
    false,
    "用户要求编辑框按钮行始终保持单行不折行",
  );
  assert.ok(
    sheet.hasDeclaration(".message-editor-status", "font-size", /^var\(--control-font-size-sm,\s*(?:0)?\.85714rem\)$/, { media: null })
      && sheet.hasDeclaration(".message-editor-status", "line-height", "1.45", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".message-editor-hint", "align-items", "flex-start", { media: null })
      && sheet.hasDeclaration(".message-editor-hint", "color", /^var\(--warning-text,\s*var\(--warning\)\)$/, { media: null })
      && sheet.hasDeclaration(".message-editor-hint", "font-size", /^var\(--control-font-size-sm,\s*(?:0)?\.85714rem\)$/, { media: null })
      && sheet.hasDeclaration(".message-editor-hint", "line-height", "1.45", { media: null }),
  );
  assert.ok(sheet.hasDeclaration(".message-editor-hint-icon", "height", "1.45em", { media: null }));

  const themeLoader = createHarnessModuleLoader({
    globals: {
      matchMedia: () => ({ matches: false }),
      localStorage: createMemoryStorage(),
      fetch: async url => {
        const cleanPath = String(url).replace(/^\/+/, "");
        if (!cleanPath.endsWith(".json")) throw new Error(`只允许加载主题 JSON 资源: ${cleanPath}`);
        const body = await readFile(resolve(HARNESS_ASSET_ROOT, cleanPath), "utf8");
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      },
    },
    mocks: {
      "diagnostics.js": { recordDiagnostic: noop },
      "platform.js": { isAndroidContainer: () => false },
    },
  });
  try {
    const themeApi = await themeLoader.importModule("features/appearance/theme.js");
    const loaded = await themeApi.loadBuiltinThemes({ force: true });
    assert.equal(loaded.ok, true, "内置主题 JSON 应成功加载");
    for (const [mode, palette, label] of [
      ["light", themeApi.appearanceThemes.elver.colors.light, "Elver 浅色"],
      ["light", themeApi.appearanceThemes.chatgpt.colors.light, "ChatGPT 浅色"],
      ["light", themeApi.appearanceThemes["vscode-plus"].colors.light, "VS Code Plus 浅色"],
      ["light", { ...themeApi.appearanceThemes.elver.colors.light, contrast: 100 }, "Elver 浅色 100%"],
      ["light", { background: "#e5e7eb", foreground: "#1f2328", accent: "#16a34a", contrast: 45 }, "自定义浅灰"],
      ["dark", themeApi.appearanceThemes.elver.colors.dark, "Elver 深色"],
    ]) {
      const colors = themeApi.appearanceThemeColors(mode, palette);
      const alphaMatch = String(colors.hover || "").match(/,\s*([0-9.]+)\)$/);
      assert.ok(alphaMatch, `${label} 应输出有效 --hover 透明色`);
      const alpha = Number(alphaMatch[1]);
      const hoverSolid = themeApi.mixColor(palette.background, palette.foreground, alpha);
      const ratio = themeApi.appearanceContrastRatio(colors["warning-text"], hoverSolid);
      assert.ok(ratio >= 4.5, `${label} 下 --warning-text (${colors["warning-text"]}) 在编辑框底色 ${hoverSolid} 对比度应 >= 4.5:1，实测 ${ratio.toFixed(2)}`);
    }
  } finally {
    themeLoader.dispose();
  }
});


test("历史消息编辑提交启用锁宽按钮加载态、实时响应分阶段进度且侧栏刷新不阻塞解锁", async () => {
  const id = "antigravity-progress";
  const latest = {
    id: "user-last", type: "userMessage", text: "旧问题",
    messageMetadata: { turnId: "last-turn", messageId: "user-last", editable: true },
  };
  let resolveMutate;
  let resolveSidebar;
  let sidebarCalls = 0;
  let finished = 0;
  const scheduledAfterBusy = [];
  const loadingHistory = [];
  let h;
  h = await createMessageEditHarness({
    backend: "antigravity",
    id,
    thread: {
      id, status: "idle", messageEditReady: true, editHistoryHead: "h-1",
      editableMessage: { turnId: "last-turn", messageId: "user-last" },
      capabilities: { messageEdit: true, messageEditHistory: false, messageEditRevertsFiles: true, messageEditModelSettings: true },
      requests: [],
    },
    turns: new Map([["last-turn", { id: "last-turn", items: [latest] }]]),
    randomIdImpl: () => "edit-cid",
    scheduleMessagesImpl: () => { scheduledAfterBusy.push(h.coreStateMod.getBusy()); },
    beginReceiptActivityImpl: () => {
      h.coreStateMod.setBusy(true);
      return () => { h.coreStateMod.setBusy(false); finished += 1; };
    },
    // 真实 selectThread 在 busy=true 期间会安排一次正文渲染，随后 finally 解除 busy 后必须补调一次 scheduleMessages(busy=false)。
    selectThreadImpl: async () => { scheduledAfterBusy.push(h.coreStateMod.getBusy()); },
    loadSidebarImpl: () => { sidebarCalls += 1; return new Promise(resolvePromise => { resolveSidebar = resolvePromise; }); },
    mutateImpl: () => new Promise(resolvePromise => { resolveMutate = resolvePromise; }),
    setButtonLoadingImpl: (node, loading, opts = {}) => {
      node.disabled = Boolean(loading || opts.disabled);
      node.attrs["aria-busy"] = String(Boolean(loading));
      loadingHistory.push(Boolean(loading));
    },
  });

  h.messageEditMod.beginMessageEdit(id, latest);
  h.messageEditMod.messageEditor();
  h.messageEditMod.editingMessage.text = "修改后的问题";

  h.submitEdit();
  assert.equal(h.messageEditMod.editingMessage.send.attrs["aria-busy"], "true", "提交开始后发送按钮应立即进入加载态");
  assert.equal(h.messageEditMod.editingMessage.status.textContent, "正在确认送达，请勿重复发送。");
  assert.equal(h.messageEditMod.editingMessage.status.classList.tokens.has("error-text"), false, "进行态提示不应标红为错误");

  // 忽略无关会话的进度事件，仅更新当前编辑会话。
  h.messageEditMod.applyMessageEditProgress("other-thread", "rewinding");
  assert.equal(h.messageEditMod.editingMessage.status.textContent, "正在确认送达，请勿重复发送。");
  h.messageEditMod.applyMessageEditProgress(id, "rewinding");
  assert.equal(h.messageEditMod.editingMessage.status.textContent, "正在回退本轮，请勿重复发送。");
  h.messageEditMod.applyMessageEditProgress(id, "reconnecting");
  assert.equal(h.messageEditMod.editingMessage.status.textContent, "正在重新连接，请勿重复发送。");
  h.messageEditMod.applyMessageEditProgress(id, "sending");
  assert.equal(h.messageEditMod.editingMessage.status.textContent, "正在发送并确认送达，请勿重复发送。");

  // editMessage 返回后，即使 loadSidebar 尚未完成，submitMessageEdit 也必须立即收尾解锁。
  resolveMutate({ ok: true, edited: true });
  await flush();
  assert.equal(sidebarCalls, 1, "应后台触发一次侧栏刷新");
  assert.equal(finished, 1, "不得被未完成的 loadSidebar 阻塞解锁");
  assert.equal(h.coreStateMod.getBusy(), false);
  assert.deepEqual(scheduledAfterBusy, [true, false], "submitMessageEdit 在 busy 期间触发过渲染，finally 解除 busy 后必须补调一次 scheduleMessages(busy=false)");
  assert.equal(h.messageEditMod.editingMessage, null, "提交成功后应立即退出编辑态");
  resolveSidebar?.();
});


test("历史已回退但后续发送失败时自动退出幽灵编辑态，并向 #prompt 节点安全回填正文", async () => {
  const id = "claude-reverted-fail";
  const latest = {
    id: "user-last", type: "userMessage", text: "旧问题",
    messageMetadata: { turnId: "last-turn", messageId: "user-last", editable: true },
  };
  const promptNode = {
    tagName: "DIV", textContent: "", value: "",
    inlineToken: false,
    querySelector(selector) { return this.inlineToken && selector.includes(".inline-skill") ? {} : null; },
    focus() {},
  };
  const writes = [];
  const notices = [];
  const selected = [];
  let remembered = 0;

  const h = await createMessageEditHarness({
    backend: "claude",
    id,
    thread: {
      id, status: "idle", messageEditReady: true, editHistoryHead: "h-1",
      editableMessage: { turnId: "last-turn", messageId: "user-last" },
      capabilities: { messageEdit: true, messageEditHistory: true, messageEditModelSettings: true },
      requests: [],
    },
    turns: new Map([["last-turn", { id: "last-turn", items: [latest] }]]),
    promptNode,
    randomIdImpl: () => "edit-cid",
    rememberDraftImpl: () => { remembered += 1; },
    writePromptContentImpl: (el, text, skills, goalMode, scheduledAt) => {
      assert.strictEqual(el, promptNode, "writePromptContent 第 1 参数必须是 #prompt DOM 节点");
      writes.push({ text, skills, goalMode, scheduledAt });
      el.textContent = text;
    },
    selectThreadImpl: async (tid, opts) => { selected.push({ tid, opts }); },
    noticeImpl: (msg, isError) => { notices.push({ msg, isError }); },
    mutateImpl: async () => { throw new Error("历史已回退，但原生会话未能重新启动；修改后的消息未发送，可直接重新发送"); },
  });

  h.messageEditMod.beginMessageEdit(id, latest);
  h.messageEditMod.messageEditor();
  h.messageEditMod.editingMessage.text = "修改后待重发内容";
  h.submitEdit();
  await flush();
  assert.equal(h.messageEditMod.editingMessage, null, "历史已回退失败后必须退出幽灵编辑态");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].text, "修改后待重发内容");
  assert.equal(writes[0].skills.length, 0);
  assert.equal(writes[0].goalMode, false);
  assert.equal(writes[0].scheduledAt, null);
  assert.equal(remembered, 2, "进入编辑与回填主输入框均应保存草稿");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].isError, true);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].opts.force, true);

  // 主输入框已有内容或内联胶囊时不得覆盖用户既有草稿。
  promptNode.textContent = "";
  promptNode.inlineToken = true;
  h.messageEditMod.beginMessageEdit(id, latest);
  h.messageEditMod.messageEditor();
  h.messageEditMod.editingMessage.text = "不应覆盖内联标记";
  h.submitEdit();
  await flush();
  assert.equal(writes.length, 1, "存在内联胶囊时不得覆盖主输入框");
  assert.equal(h.messageEditMod.editingMessage, null);
});


// ---------------------------------------------------------------------------
// Cluster D：真实运行 scripts/dev-harness.mjs HTTP 代理验证 allowedApi 白名单
// ---------------------------------------------------------------------------
function allocateEphemeralPort() {
  return new Promise((resolvePromise, rejectPromise) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", rejectPromise);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(err => (err ? rejectPromise(err) : resolvePromise(port)));
    });
  });
}

test("设置 Select 的调试代理只放行固定设置接口，不扩大到任意路径", async () => {
  const upstreamHits = [];
  const upstream = http.createServer((req, res) => {
    upstreamHits.push([req.method, req.url]);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, proxied: true }));
  });
  await new Promise((resolvePromise, rejectPromise) => {
    upstream.once("error", rejectPromise);
    upstream.listen(0, "127.0.0.1", resolvePromise);
  });
  registerCleanup(() => new Promise(resolvePromise => upstream.close(() => resolvePromise())));

  const upstreamPort = upstream.address().port;
  const devPort = await allocateEphemeralPort();
  const child = spawnHidden(process.execPath, [
    DEV_HARNESS_PATH,
    "--port", String(devPort),
    "--upstream", `http://127.0.0.1:${upstreamPort}`,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  registerCleanup(async () => {
    if (child.exitCode == null && !child.killed) {
      child.kill();
      await new Promise(resolvePromise => child.once("exit", resolvePromise));
    }
  });

  await new Promise((resolvePromise, rejectPromise) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => rejectPromise(new Error(`dev-harness 启动超时: ${stderr || stdout}`)), 10000);
    child.stdout.on("data", chunk => {
      stdout += chunk.toString("utf8");
      if (stdout.includes("Elves 本机网页调试")) {
        clearTimeout(timer);
        resolvePromise();
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
    child.once("exit", code => {
      clearTimeout(timer);
      rejectPromise(new Error(`dev-harness 意外退出(${code}): ${stderr || stdout}`));
    });
  });

  const probe = (method, path) => new Promise((resolvePromise, rejectPromise) => {
    const req = http.request({
      host: "127.0.0.1",
      port: devPort,
      method,
      path,
      headers: {
        host: `127.0.0.1:${devPort}`,
        origin: `http://127.0.0.1:${devPort}`,
      },
    }, res => {
      res.resume();
      res.once("end", () => resolvePromise(res.statusCode));
    });
    req.once("error", rejectPromise);
    req.end();
  });

  for (const path of ["/api/settings/environments", "/api/settings/instructions"]) {
    assert.equal(await probe("POST", path), 200, `POST ${path} 应被调试代理放行`);
  }
  assert.equal(await probe("GET", "/api/settings/prompt-optimization"), 200, "GET /api/settings/prompt-optimization 应被放行");
  assert.equal(await probe("POST", "/api/settings/prompt-optimization"), 404, "POST /api/settings/prompt-optimization 应被拦截");
  for (const [method, path] of [
    ["GET", "/api/settings/instructions"],
    ["POST", "/api/settings/other"],
    ["POST", "/api/settings/instructions/extra"],
    ["DELETE", "/api/settings/instructions"],
    ["POST", "/settings/instructions"],
  ]) {
    assert.equal(await probe(method, path), 404, `${method} ${path} 不得被调试代理放行`);
  }
  assert.deepEqual(upstreamHits, [
    ["POST", "/api/settings/environments"],
    ["POST", "/api/settings/instructions"],
    ["GET", "/api/settings/prompt-optimization"],
  ]);
});


// ---------------------------------------------------------------------------
// Cluster E：侧栏时间与日期分组（真实 features/sidebar/list-state.js）
// ---------------------------------------------------------------------------
test("服务模式秒级会话时间按毫秒进入今天分组，并与 Claude 毫秒时间正确排序", async () => {
  const { sidebarUpdatedAt } = await loadSidebarListState();
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const now = Date.now();
  // 旧后台或旧缓存仍可能给出 app-server 的 Unix 秒，不能因此全部落入“历史”。
  assert.ok(sidebarUpdatedAt({ updatedAt: Math.floor(now / 1000) }) >= today.getTime());
  assert.equal(sidebarUpdatedAt({ updatedAt: 1792320819000 }), 1792320819000, "毫秒保持不变");
  assert.equal(sidebarUpdatedAt({ updatedAt: null, recencyAt: 1792320819 }), 1792320819000);
  assert.equal(sidebarUpdatedAt({}), 0);
  const codex = { updatedAt: Math.floor(now / 1000) }, claude = { updatedAt: now - 60_000 };
  assert.ok(sidebarUpdatedAt(codex) > sidebarUpdatedAt(claude), "较新的 Codex 会话排在较早的 Claude 会话前");
});


test("最近会话按原生活动时间排序，桌面仅打开和已读更新不改变顺序或日期分组", async () => {
  const { sidebarUpdatedAt, sidebarRecentDateGroups } = await loadSidebarListState();
  const now = new Date(2026, 10, 15, 20, 45).getTime();
  const yesterday = new Date(2026, 10, 14, 18).getTime();
  const oldActivity = new Date(2026, 9, 22, 18).getTime();
  const current = { id: "current", recencyAt: now - 60_000, updatedAt: now - 60_000 };
  const recent = { id: "recent", recencyAt: yesterday, updatedAt: yesterday };
  const old = { id: "old", recencyAt: oldActivity, updatedAt: oldActivity };
  const rows = [old, recent, current];
  const order = () => [...rows].sort((left, right) =>
    sidebarUpdatedAt(right) - sidebarUpdatedAt(left)).map(item => item.id);
  assert.deepEqual(order(), ["current", "recent", "old"]);
  for (const row of [recent, old]) {
    // Codex App 打开旧会话会更新元数据；相同活动时间下的只读变化不能把它推到最近。
    row.updatedAt = now + 1_000;
    row.hasUnreadTurn = false;
    row.status = { type: "idle" };
  }
  assert.deepEqual(order(), ["current", "recent", "old"]);
  const groups = sidebarRecentDateGroups(rows, now);
  assert.deepEqual(Array.from(groups.find(group => group.key === "today").items, item => item.id), ["current"]);
  assert.deepEqual(Array.from(groups.find(group => group.key === "yesterday").items, item => item.id), ["recent"]);
  assert.deepEqual(Array.from(groups.find(group => group.key === "history").items, item => item.id), ["old"]);
});


test("最近会话在桌面真实执行和新建后更新，并兼容缺少活动时间的旧数据及 Claude", async () => {
  const { sidebarUpdatedAt } = await loadSidebarListState();
  const now = new Date(2026, 10, 15, 20, 45).getTime();
  const current = { id: "current", recencyAt: now - 60_000, updatedAt: now - 60_000 };
  const old = { id: "old", recencyAt: now - 86_400_000, updatedAt: now };
  assert.ok(sidebarUpdatedAt(old) < sidebarUpdatedAt(current));
  old.recencyAt = now;
  assert.ok(sidebarUpdatedAt(old) > sidebarUpdatedAt(current), "真实执行推进原生活动时间后必须重排");
  assert.equal(sidebarUpdatedAt({ createdAt: now }), now, "新建会话仍可按创建时间进入最近列表");
  for (const recencyAt of [undefined, null, 0, -1, NaN, "unknown"]) {
    assert.equal(sidebarUpdatedAt({ recencyAt, updatedAt: now }), now, "旧数据缺少有效活动时间时回退到更新时间");
  }
  assert.equal(sidebarUpdatedAt({ recencyAt: Math.floor(now / 1000), updatedAt: now + 60_000 }), now,
    "旧缓存秒级活动时间仍应优先于毫秒元数据时间");
  assert.equal(sidebarUpdatedAt({ backend: "claude", recencyAt: now, updatedAt: now }), now);
});


test("最近会话按今天、昨天、前天、近四个星期日历日和历史分组", async () => {
  const { sidebarRecentDateGroups } = await loadSidebarListState();
  const now = new Date(2026, 10, 15, 12, 0, 0);
  const items = Array.from({ length: 8 }, (_, offset) => {
    const date = new Date(now);
    date.setDate(date.getDate() - offset);
    return { id: `day-${offset}`, updatedAt: date.getTime() };
  });
  const old = new Date(now);
  old.setDate(old.getDate() - 10);
  items.push({ id: "history", updatedAt: old.getTime() });
  const groups = sidebarRecentDateGroups(items, now.getTime());
  assert.deepEqual(Array.from(groups, group => group.label),
    ["今天", "昨天", "前天", "星期四", "星期三", "星期二", "星期一", "历史"]);
  assert.deepEqual(Array.from(groups, group => Array.from(group.items, item => item.id)),
    [["day-0"], ["day-1"], ["day-2"], ["day-3"], ["day-4"], ["day-5"], ["day-6"], ["day-7", "history"]]);
});


// ---------------------------------------------------------------------------
// Cluster F：单会话重同步（真实 features/conversation/events.js + history.js + core/pane-registry.js）
// ---------------------------------------------------------------------------
test("单会话重同步只补对应正文与列表，不重复刷新整个连接", async () => {
  let reloads = 0, sidebars = 0, connections = 0;
  const workspaceUpdates = [];
  const loader = createHarnessModuleLoader({
    globals: {
      document: {
        hidden: false,
        documentElement: makeEl("html"),
        body: makeEl("body"),
        createElement: makeEl,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: noop,
        removeEventListener: noop,
      },
      window: { dispatchEvent: noop, addEventListener: noop, removeEventListener: noop },
      EventSource: { OPEN: 1, CONNECTING: 0, CLOSED: 2 },
    },
    mocks: {
      "channels.js": { handleRemoteChannelEvent: () => false },
      "diagnostics.js": { recordDiagnostic: noop },
      "markdown.js": {},
      "pwa.js": { pwaInstalled: () => false },
      "ui/notice.js": { notice: noop },
      "features/shell-state.js": {
        sessionMenu: { observeTaskEvent: noop, invalidate: noop },
        sessionTools: { workspaceChanged: id => workspaceUpdates.push(id) },
      },
      "features/composer/prompt-editor.js": { focusPromptEditor: noop },
      "features/composer/prompt-pm.js": { getPromptPmView: () => null },
      "features/composer/scheduled-message.js": { retireScheduledMessageRead: noop },
      "features/conversation/compaction.js": { receiveCompactionLifecycle: noop },
      "features/conversation/event-sync.js": {
        scheduleReload: () => { reloads++; },
        scheduleSidebarRefresh: () => { sidebars++; },
        scheduleRelatedMenuRefresh: noop,
      },
      "features/conversation/history-state.js": {
        currentClaudeHistoryOrder: () => null,
        setRecentHistoryPage: noop,
        transcriptEventTypes: new Set(),
      },
      "features/conversation/live-ingest.js": {
        applyAnchoredCompactionsToLiveStore: () => ({ applied: false }),
        ingestBackgroundThreadEvent: () => null,
      },
      "features/conversation/live-store.js": { markLiveThreadStale: noop },
      "features/conversation/pending-state.js": { pending: null },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/stream-pacer.js": { flushStreamPacer: noop },
      "features/messages/message-edit.js": {
        applyAcceptedMessageEdit: () => null,
        applyAgyOnboardingFailure: () => false,
        applyMessageEditProgress: noop,
        clearCompletedLocalEditReverts: noop,
        consumeLocalEditRevertEcho: () => false,
        editingMessage: null,
        isLocalMessageEditInFlight: () => false,
        noteLocalEditReverted: noop,
      },
      "features/messages/user-content.js": { markVisibleThreadRead: asyncNoop },
      "features/queue/queue.js": { confirmQueuedSteerDisplay: noop },
      "features/queue/sent-display.js": { clearSentMessageDisplays: noop },
      "features/session/capabilities.js": {
        backendAvailable: () => true,
        privateInputScope: () => "scope",
      },
      "features/session/connection-state.js": {
        stream: { readyState: 1 },
        withRecoveryErrorSilence: async run => run(),
      },
      "features/session/connection.js": {
        refreshConnectedSession: async () => { connections++; },
        setConnection: noop,
      },
      "features/session/related-state.js": {
        relatedMenuTimer: null,
        relatedSessionView: null,
        setRelatedMenuTimer: noop,
      },
      "features/session/related.js": { retireNativeSideThreads: noop },
      "features/session/thread-cache.js": {
        readScope: "scope",
        threadDisplayKey: id => id,
        threadDisplays: new Map(),
      },
      "features/session/thread-display.js": { rememberBackgroundThreadDisplay: noop },
      "features/settings/shared-state.js": { receiveSharedSettings: noop },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/list-state.js": {
        applySidebarThreadOutcome: () => false,
        applySidebarThreadQueue: () => false,
        applySidebarThreadReadState: () => false,
        applySidebarThreadStarted: () => false,
        applySidebarThreadStatus: () => false,
        applySidebarThreadTitle: () => false,
        sidebarDeferredReadRefreshIds: new Set(),
        sidebarPriorityRefreshSuppressions: new Map(),
        sidebarReadRefreshSuppressions: new Set(),
      },
      "features/sidebar/thread-deletion.js": { applyThreadDeletion: noop },
    },
  });

  const [coreStateMod, actionsMod, paneRegMod, historyMod, eventsMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/conversation/history.js"),
    loader.importModule("features/conversation/events.js"),
  ]);

  coreStateMod.setSession({ device: { id: "device-resync" } });
  actionsMod.registerActions({
    requireAuthentication: noop,
  });

  const callbacks = historyMod.createMainSessionPanelCallbacks();
  const mainPane = {
    id: "main",
    mode: "main",
    primaryMain: true,
    disposed: false,
    threadId: "selected",
    state: { selectedId: "selected", threadId: "selected", thread: { id: "selected" }, turns: new Map() },
    scheduleReload: () => { reloads++; },
    handleBusEvent(packet) {
      if (packet?.kind === "resync") callbacks.onBusResync?.(packet.params, mainPane);
    },
  };
  paneRegMod.registerMainConversationPane(mainPane);
  registerCleanup(() => paneRegMod.unregisterMainConversationPane(mainPane));

  eventsMod.receive({ method: "remote/resync", params: { threadId: "background" } });
  assert.equal(reloads, 0); assert.equal(sidebars, 1); assert.equal(connections, 0);
  eventsMod.receive({ method: "remote/resync", params: { threadId: "selected" } });
  assert.equal(reloads, 1); assert.equal(sidebars, 2); assert.equal(connections, 0);
  eventsMod.receive({ method: "remote/resync", params: {} });
  assert.equal(connections, 1);
  assert.deepEqual(workspaceUpdates, [undefined]);
  eventsMod.receive({ method: "workspace/changed", params: { watchId: "workspace-a" } });
  assert.deepEqual(workspaceUpdates, [undefined, "workspace-a"]);
  assert.equal(connections, 1, "工作区变化不刷新会话连接");
  eventsMod.receive({ method: "workspace/changed", params: {} });
  assert.equal(workspaceUpdates.length, 2, "无监听身份的通知不能触发全部页面读取");
});


// ---------------------------------------------------------------------------
// Cluster G：附件系统（真实 local-inputs.js / transfer-inputs.js / attachments.js / ui/file-icons.js）
// ---------------------------------------------------------------------------
test("本地附件验证保留文件、嵌套目录和空目录，拒绝越界、同名冲突及错误大小", () => {
  const inputs = localInputFixtures(), copied = validateLocalInputs(inputs);
  assert.deepEqual(copied, inputs);
  copied[1].directories.push("另一个目录");
  assert.equal(inputs[1].directories.length, 2);
  for (const change of [
    input => { input.name = "../escape"; },
    input => { input.files[0].path = "C:/escape"; },
    input => { input.files[0].path = "../escape"; },
    input => { input.files[0].data = "bad"; },
    input => { input.size += 1; },
    input => { input.directories.push("子目录/A.TXT"); },
    input => { input.files.push({ path: "子目录/a.txt/child", data: "" }); },
  ]) {
    const candidate = structuredClone(inputs[1]); change(candidate);
    assert.throws(() => validateLocalInputs([candidate]), /无效|大小|越界|冲突/);
  }
  assert.throws(() => validateLocalInputs(Array.from({ length: 17 }, () => inputs[0])), /16/);
  const large = { kind: "folder", name: "too-large", size: 12 * 1024 * 1024 + 1,
    files: [{ path: "one", data: Buffer.alloc(6 * 1024 * 1024).toString("base64") },
      { path: "two", data: Buffer.alloc(6 * 1024 * 1024 + 1).toString("base64") }], directories: [] };
  assert.throws(() => validateLocalInputs([large]), /12 MiB/);
});


test("普通浏览器没有本机文件入口，同源客户端侧边页可复用原生入口", () => {
  const previous = globalThis.window;
  try {
    globalThis.window = { __TAURI__: { core: { invoke() {} } } };
    assert.equal(localInputBridge(), null);
    const bridge = { pick() {}, paste() {} };
    globalThis.window = { parent: { __ELVES_LOCAL_INPUTS__: bridge } };
    assert.equal(localInputBridge(), bridge);
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});


async function localAttachmentHarness(overrides = {}) {
  const h = {
    notices: [],
    changes: 0,
    pasted: 0,
    picked: [],
    mixedPicks: 0,
    next: localInputFixtures(),
    timers: [],
    desktopImageInputAvailable: overrides.desktopImageInputAvailable || (() => false),
    desktopStagedImageReadAvailable: overrides.desktopStagedImageReadAvailable || (() => false),
    unifiedStagedInputsAvailable: overrides.unifiedStagedInputsAvailable || (() => false),
    stagedVideoPreviewAvailable: overrides.stagedVideoPreviewAvailable || (() => false),
    fileInputsAvailable: overrides.fileInputsAvailable || (() => true),
    stageTransferredInputs: overrides.stageTransferredInputs || realTransferInputs.stageTransferredInputs,
    readClipboardContent: overrides.readClipboardContent || (async () => ({ ok: false })),
    sha256Hex: overrides.sha256Hex || null,
    fetch: overrides.fetch || (async () => ({ ok: true, status: 200, headers: new Headers() })),
    icon: overrides.icon || (name => ({ icon: name })),
    localInputBridge: null,
  };
  h.bridge = {
    pickAny: async () => { ++h.mixedPicks; return h.next; },
    pick: async folders => { h.picked.push(folders); return h.next; },
    paste: async () => { ++h.pasted; return h.next; },
  };
  h.localInputBridge = overrides.localInputBridge || (() => h.bridge);

  const defaultBody = makeEl("body");
  const createDefaultEl = tag => makeEl(tag);
  let docObj = overrides.document
    ? {
        body: defaultBody,
        documentElement: makeEl("html"),
        activeElement: null,
        hidden: false,
        visibilityState: "visible",
        addEventListener: noop,
        removeEventListener: noop,
        querySelector: sel => defaultBody.querySelector(sel),
        querySelectorAll: sel => defaultBody.querySelectorAll(sel),
        ...overrides.document,
      }
    : {
        body: defaultBody,
        documentElement: makeEl("html"),
        activeElement: null,
        hidden: false,
        visibilityState: "visible",
        createElement: createDefaultEl,
        addEventListener: noop,
        removeEventListener: noop,
        querySelector: sel => defaultBody.querySelector(sel),
        querySelectorAll: sel => defaultBody.querySelectorAll(sel),
      };

  const mocks = {
    "channels.js": {
      remoteMediaCandidates: overrides.remoteMediaCandidates || (url => [url]),
      remoteMediaUrl: url => url,
    },
    "local-inputs.js": {
      ...realLocalInputs,
      localInputBridge: () => h.localInputBridge(),
    },
    "transfer-inputs.js": {
      ...realTransferInputs,
      stageTransferredInputs: (...args) => h.stageTransferredInputs(...args),
    },
    "ui/clipboard.js": {
      readClipboardContent: (...args) => h.readClipboardContent(...args),
    },
    "ui/icons.js": {
      icon: name => h.icon(name),
    },
    "ui/media-menu.js": {
      bindImageContextMenu: overrides.bindImageContextMenu || noop,
    },
  };
  if (h.sha256Hex) {
    mocks["sha256.js"] = { sha256Hex: (...args) => h.sha256Hex(...args) };
  }

  const loader = createHarnessModuleLoader({
    globals: {
      document: new Proxy({}, {
        get: (_t, prop) => docObj[prop],
        set: (_t, prop, val) => { docObj[prop] = val; return true; },
      }),
      window: {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener: noop,
        removeEventListener: noop,
      },
      location: overrides.location || { href: "http://127.0.0.1:45223/" },
      fetch: (...args) => h.fetch(...args),
      FileReader: class {
        readAsDataURL(blob) {
          void blob.arrayBuffer().then(bytes => {
            this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString("base64")}`;
            this.onload();
          });
        }
      },
      createImageBitmap: async () => ({ width: 1, height: 1, close() {} }),
      Image: class extends FakeNode { constructor() { super("img"); } },
      ResizeObserver: class { observe() {} disconnect() {} },
      setTimeout: callback => { h.timers.push(callback); return h.timers.length; },
      clearTimeout: noop,
      getComputedStyle: () => ({
        objectFit: "contain",
        position: "static",
        display: "block",
        getPropertyValue: () => "0",
      }),
    },
    mocks,
  });

  const attachmentsMod = await loader.importModule("attachments.js");
  h.formListeners = new Map();
  h.fileInput = null;
  const form = {
    classList: { add() {}, remove() {} },
    addEventListener(type, fn) {
      if (!h.formListeners.has(type)) h.formListeners.set(type, []);
      h.formListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = h.formListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    append(...nodes) {
      for (const n of nodes) {
        if (n && n.tag === "input" && n.type === "file") h.fileInput = n;
      }
    },
  };
  h.form = form;
  const prompt = { before(node) { h.root = node; } };
  const controller = attachmentsMod.createComposerAttachmentsController({
    form,
    prompt,
    onChange: () => { ++h.changes; },
    notice: message => h.notices.push(message),
    allowDesktopImages: () => h.desktopImageInputAvailable(),
    canReadDesktopImages: () => h.desktopStagedImageReadAvailable(),
    allowUnifiedStagedInputs: () => h.unifiedStagedInputsAvailable(),
    allowStagedVideoPreview: () => h.stagedVideoPreviewAvailable(),
    allowFileInputs: () => h.fileInputsAvailable(),
  });
  h.controller = controller;
  h.attachmentsMod = attachmentsMod;
  h.root = controller.root;
  h.setDocument = nextDoc => {
    docObj = {
      body: defaultBody,
      documentElement: makeEl("html"),
      activeElement: null,
      hidden: false,
      visibilityState: "visible",
      addEventListener: noop,
      removeEventListener: noop,
      querySelector: sel => defaultBody.querySelector(sel),
      querySelectorAll: sel => defaultBody.querySelectorAll(sel),
      ...nextDoc,
    };
  };
  h.dispose = () => {
    try { attachmentsMod.closeActiveMediaPreviews(); } catch {}
    try { attachmentsMod.setVideoPreviewObserver(null); } catch {}
    try { controller.dispose(); } catch {}
    loader.dispose();
  };
  return h;
}


const attachmentTestFile = (name, content = "x", type = "") => Object.assign(new Blob([content], { type }), { name });

const attachmentTestEntry = file => ({ name: file.name, isFile: true, isDirectory: false,
  file(resolvePromise) { queueMicrotask(() => resolvePromise(file)); } });

const attachmentTestDirectory = (name, pages = []) => ({ name, isFile: false, isDirectory: true,
  createReader() { let index = 0; return { readEntries(resolvePromise) { queueMicrotask(() => resolvePromise(pages[index++] || [])); } }; } });


test("拖放入口在事件内捕获，文件夹读取全部分页并保留空目录和图片分类", async () => {
  const files = Array.from({ length: 123 }, (_, index) => attachmentTestEntry(attachmentTestFile(`${index}.txt`)));
  const nested = attachmentTestDirectory("子目录", [[attachmentTestEntry(attachmentTestFile("说明.txt", "hi"))]]);
  const directory = attachmentTestDirectory("素材", [files.slice(0, 100), [...files.slice(100), nested,
    attachmentTestDirectory("空目录")]]);
  const image = attachmentTestFile("截图.png", "fixture-image", "image/png");
  let active = true;
  const captured = captureTransferInputs({ items: [
    { kind: "file", getAsFile: () => null, webkitGetAsEntry() { assert.equal(active, true); return directory; } },
    { kind: "file", getAsFile: () => image },
    { kind: "file", getAsFile: () => null, webkitGetAsEntry: () => attachmentTestDirectory("空文件夹") },
  ] });
  active = false;
  const result = await readTransferInputs(captured, { isImageFile: file => file.type === "image/png" });
  assert.equal(result.images[0], image);
  assert.equal(result.inputs.length, 2);
  assert.equal(result.inputs[0].files.length, 124);
  assert.equal(result.inputs[0].size, 125);
  assert.deepEqual(result.inputs[0].directories, ["子目录", "空目录"]);
  assert.equal(result.inputs[0].files.at(-1).path, "子目录/说明.txt");
  assert.equal(result.inputs[1].kind, "folder");
  assert.deepEqual(result.inputs[1].files, []);
  assert.deepEqual(result.inputs[1].directories, []);
  assert.equal(hasTransferFiles({ types: ["Files"] }), true);
  assert.equal(hasTransferFiles({ types: ["text/plain"], files: [], items: [{ kind: "string" }] }), false);
});


test("浏览器目录和文件读取拒绝超限、越界和迟到结果，不静默截断", async () => {
  await assert.rejects(() => readTransferInputs(Array.from({ length: 17 }, () => ({
    file: attachmentTestFile("a.txt"),
  }))), /16/);
  await assert.rejects(() => readTransferInputs(Array.from({ length: 9 }, () => ({
    file: attachmentTestFile("a.png", "x", "image/png"),
  })), { isImageFile: () => true }), /8/);
  const many = attachmentTestDirectory("many", [Array.from({ length: 512 }, (_, i) =>
    attachmentTestEntry(attachmentTestFile(`${i}.txt`)))]);
  await assert.rejects(() => readTransferInputs([{ entry: many }]), /512/);
  await assert.rejects(() => readTransferInputs([{ file: attachmentTestFile("../escape", "x") }]), /无效/);
  await assert.rejects(() => readTransferInputs([{ file: attachmentTestFile("big.bin", new Uint8Array(12 * 1024 * 1024 + 1)) }]), /12 MiB/);
  let deep = attachmentTestEntry(attachmentTestFile("a.txt"));
  for (let index = 0; index < 33; index++) deep = attachmentTestDirectory(`d${index}`, [[deep]]);
  await assert.rejects(() => readTransferInputs([{ entry: deep }]), /32/);
  let current = true, finish, second = false;
  const pending = readTransferInputs([
    { entry: { name: "a.txt", isFile: true, file(resolvePromise) { finish = resolvePromise; } } },
    { entry: { name: "b.txt", isFile: true, file() { second = true; } } },
  ], { isCurrent: () => current });
  current = false; finish(attachmentTestFile("a.txt"));
  await assert.rejects(() => pending, { name: "AbortError" });
  assert.equal(second, false);
});


test("本机附件拖入 40 MiB 只暂存文件流，草稿及发送保留引用，远程仍拒绝", async () => {
  const h = await localAttachmentHarness();
  const c = h.controller;
  const file = attachmentTestFile("大文件.bin", new Uint8Array(40 * 1024 * 1024 + 17));
  file.arrayBuffer = () => assert.fail("本机不能整文件读进 WebView 内存");
  const entry = { kind: "file", name: file.name, size: file.size,
    staged: { id: "00000000-0000-4000-8000-000000000001", index: 0, entries: 1 } };
  h.bridge.pickStaged = async () => [entry];
  const calls = [];
  h.stageTransferredInputs = async (manifest, blobs, signal) => {
    calls.push({ manifest, blobs, signal });
    return [entry];
  };
  await c.addTransferredInputs([{ file }]);
  assert.deepEqual(h.notices, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].blobs[0], file);
  assert.deepEqual(calls[0].manifest[0].files, [{ path: file.name, size: file.size }]);
  const draft = c.snapshot();
  c.clear();
  c.setAttachments(draft);
  assert.deepEqual(JSON.parse(JSON.stringify(c.localInputsPayload())), [entry]);
  assert.throws(() => validateLocalInputs([entry]), /引用无效/);
  assert.throws(() => validateLocalInputs([entry, { ...entry, kind: "folder",
    staged: { ...entry.staged, entries: 510 } }], { allowStaged: true }), /512/);
  await assert.rejects(() => readTransferInputs([{ file }]), /12 MiB/);
});


test("本机 Codex 选择、拖放和截图粘贴保留大图字节与引用；其他端仍按原额度拒绝", async () => {
  for (const source of ["picker", "drop", "paste", "side-panel-drop"]) {
    const h = await localAttachmentHarness();
    try {
      const c = h.controller;
      const bytes = new Uint8Array(13 * 1024 * 1024);
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const file = attachmentTestFile("截图.png", bytes, "image/png");
      file.arrayBuffer = () => assert.fail("本机大图不能整体转成 Base64");
      const entry = { kind: "file", name: file.name, size: file.size,
        staged: { id: "00000000-0000-4000-8000-000000000002", index: 0, entries: 1 } };
      const calls = [];
      if (source === "side-panel-drop") h.localInputBridge = () => null;
      else h.bridge.pickStaged = () => [];
      h.desktopImageInputAvailable = () => true;
      h.stageTransferredInputs = async (manifest, blobs) => {
        assert.equal(blobs[0], file);
        assert.equal(manifest[0].size, file.size);
        calls.push("stage");
        return [entry];
      };
      h.fetch = async (url, options) => {
        assert.equal(url, stagedImageUrl(entry));
        assert.equal(options.method, "HEAD");
        calls.push("verify");
        return { ok: true, headers: new Headers({ "Content-Type": "image/png" }) };
      };
      if (source.endsWith("drop")) await c.addTransferredInputs([{ file }]);
      else if (source === "paste") {
        assert.equal(c.handleImagePaste({ clipboardData: { files: [file] }, preventDefault() {} }), true);
        while (c.isLoading()) await flush();
      } else await c.addImageFiles([file]);
      assert.deepEqual(calls, ["stage", "verify"]);
      assert.deepEqual(h.notices, []);
      const draft = c.snapshot();
      c.clear();
      c.setAttachments(draft);
      assert.deepEqual(JSON.parse(JSON.stringify(c.imagesPayload())),
        [{ name: entry.name, mime: "image/png", size: file.size, staged: entry.staged }]);
      const thumbnail = {};
      h.attachmentsMod.loadAttachmentThumbnail(thumbnail, stagedImageUrl(entry), "image/png");
      assert.equal(thumbnail.src, `${stagedImageUrl(entry)}/thumbnail`);
      assert.equal(thumbnail.originalImageSource, stagedImageUrl(entry));
      c.clear();
      h.desktopImageInputAvailable = () => false;
      await c.addImageFiles([file]);
      assert.match(h.notices.at(-1), /12 MiB/);
      assert.deepEqual(calls, ["stage", "verify"]);
    } finally {
      h.dispose();
    }
  }
});


test("本机 Codex 暂存原图切到 Claude/Antigravity 后自动转内联，超限图保留并提示且切换时中断迟到结果", async () => {
  const h = await localAttachmentHarness();
  const c = h.controller;
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
  const validStaged = {
    kind: "staged-image", name: "截图.png", mime: "image/png", size: pngBytes.length,
    staged: { id: "00000000-0000-4000-8000-000000000010", index: 0, entries: 1 }
  };
  const oversizedStaged = {
    kind: "staged-image", name: "大图.png", mime: "image/png", size: 6 * 1024 * 1024,
    staged: { id: "00000000-0000-4000-8000-000000000011", index: 0, entries: 1 }
  };
  const fetched = [];
  h.fetch = async (url, options) => {
    fetched.push({ url, signal: options.signal });
    return {
      ok: true,
      headers: new Headers({ "Content-Type": "image/png" }),
      blob: async () => new Blob([pngBytes], { type: "image/png" }),
    };
  };
  // 1) 远程无本机读能力时不触发转换
  c.setAttachments([validStaged]);
  h.desktopImageInputAvailable = () => false;
  h.desktopStagedImageReadAvailable = () => false;
  assert.equal(c.canInlineStagedImages(), false);
  // 2) 本机切到 Claude/Antigravity 时自动将 5 MiB 内暂存原图转为 inline
  h.desktopStagedImageReadAvailable = () => true;
  assert.equal(c.canInlineStagedImages(), true);
  assert.equal(await c.inlineStagedImages(), true);
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].url, stagedImageUrl(validStaged));
  assert.equal(c.stagedImageConversionNote(), "");
  assert.equal(c.canInlineStagedImages(), false);
  const convertedPayload = JSON.parse(JSON.stringify(c.imagesPayload()));
  assert.equal(convertedPayload.length, 1);
  assert.equal(convertedPayload[0].staged, undefined);
  assert.equal(convertedPayload[0].name, "截图.png");
  assert.equal(convertedPayload[0].mime, "image/png");
  assert.match(convertedPayload[0].dataUrl, /^data:image\/png;base64,/);
  // 3) 混合批次：合法图转换成功，超 5 MiB 原图不发请求、保持保留并说明原因，且不重复重试
  c.setAttachments([validStaged, oversizedStaged]);
  assert.equal(await c.inlineStagedImages(), true);
  assert.equal(fetched.length, 2, "超过 5 MiB 的暂存图在预检拦截，不下载原图");
  const mixedPayload = JSON.parse(JSON.stringify(c.imagesPayload()));
  assert.equal(mixedPayload[0].staged, undefined);
  assert.deepEqual(mixedPayload[1].staged, oversizedStaged.staged);
  assert.match(c.stagedImageConversionNote(), /大图\.png.*5 MiB/);
  assert.equal(c.canInlineStagedImages(), false, "失败后同版本草稿不得循环重试");
  // 4) 转换期间切回其他会话/重置附件时中止并丢弃迟到结果
  let resolveFetch;
  h.fetch = (url, options) => new Promise(resolvePromise => { resolveFetch = () => resolvePromise({
    ok: true, headers: new Headers({ "Content-Type": "image/png" }),
    blob: async () => new Blob([pngBytes], { type: "image/png" }),
    aborted: options.signal.aborted,
  }); });
  c.setAttachments([validStaged]);
  const pending = c.inlineStagedImages({ silentStart: true });
  assert.equal(c.isConvertingStagedImages(), true);
  assert.equal(c.isLoading(), true);
  c.setAttachments([{ kind: "inline", name: "新图.png", mime: "image/png", size: 4, dataUrl: "data:image/png;base64,AAAA" }]);
  resolveFetch();
  assert.equal(await pending, false);
  assert.equal(c.isConvertingStagedImages(), false);
  assert.equal(c.imagesPayload()[0].name, "新图.png");
});


test("统一暂存架构下原位复用 DOM 与禁用态短路，切实例零重载、零提示跳动且支持远程大图", async () => {
  let imgSrcWrites = 0;
  let replaceChildrenCalls = 0;
  let rootNode = null;
  const create = tag => {
    const node = {
      tag, children: [], attributes: {}, classes: new Set(), _src: "",
      append(...children) { for (const child of children) { child.parentNode = this; this.children.push(child); } },
      insertBefore(child, before) {
        const oldIdx = this.children.indexOf(child);
        if (oldIdx >= 0) this.children.splice(oldIdx, 1);
        const idx = before ? this.children.indexOf(before) : -1;
        child.parentNode = this;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
      },
      remove() {
        const idx = this.parentNode?.children?.indexOf(this) ?? -1;
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      replaceChildren(...children) {
        if (this === rootNode) ++replaceChildrenCalls;
        this.children = [];
        this.append(...children);
      },
      setAttribute(name, value) { this.attributes[name] = value; },
      getAttribute(name) { return name === "src" ? this._src : this.attributes[name] ?? null; },
    };
    if (tag === "img") {
      Object.defineProperty(node, "src", {
        get() { return this._src; },
        set(v) { ++imgSrcWrites; this._src = v; this.currentSrc = v; }
      });
    }
    node.classList = {
      add: (...names) => names.forEach(name => node.classes.add(name)),
      toggle: (name, value) => value ? node.classes.add(name) : node.classes.delete(name),
      contains: name => node.classes.has(name),
    };
    return node;
  };
  const h = await localAttachmentHarness({
    document: { createElement: create },
    bindImageContextMenu: noop,
    remoteMediaCandidates: url => [url],
  });
  const c = h.controller;
  rootNode = h.root;
  h.localInputBridge = () => null; // 模拟普通浏览器/远程客户端（无 Tauri 原生桥）
  const stagedEndpoints = [];
  const bigBytes = new Uint8Array(7 * 1024 * 1024);
  bigBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const bigFile = attachmentTestFile("高分截图.png", bigBytes, "image/png");
  const stagedRef = {
    kind: "file", name: "高分截图.png", size: bigBytes.length,
    staged: { id: "00000000-0000-4000-8000-000000000099", index: 0, entries: 1 }
  };
  h.stageTransferredInputs = async (manifest, blobs, signal, options) => {
    stagedEndpoints.push(options?.endpoint);
    return [stagedRef];
  };
  h.fetch = async (url, options) => {
    assert.equal(url, "/api/input-files/00000000-0000-4000-8000-000000000099/0/image");
    assert.equal(options.method, "HEAD");
    return { ok: true, status: 200, headers: new Headers({ "Content-Type": "image/png" }) };
  };
  h.unifiedStagedInputsAvailable = () => true;
  h.desktopImageInputAvailable = () => false;
  await c.addImageFiles([bigFile]);
  assert.deepEqual(h.notices, [], "统一暂存架构下远程上传 7 MiB 大图不应报 5 MiB 错误");
  assert.deepEqual(stagedEndpoints, ["/api/input-files"]);
  assert.equal(c.canInlineStagedImages(), false, "统一架构下切到 Claude/AGY 不得触发前端内联转换");
  assert.equal(h.root.children.length, 1);
  const firstFigure = h.root.children[0];
  const firstImage = firstFigure.children[0].children[0];
  assert.equal(firstImage.src, "/api/input-files/00000000-0000-4000-8000-000000000099/0/image/thumbnail");
  assert.equal(imgSrcWrites, 1);
  assert.equal(replaceChildrenCalls, 0);

  // 多次重复设置未变化的 disabled(false) 与重渲染必须原位复用节点且 0 次重载 img.src
  for (let i = 0; i < 6; i++) {
    c.setDisabled(false);
    c.setAttachments(c.snapshot());
  }
  assert.equal(h.root.children[0], firstFigure, "已有 <figure> 必须原位复用");
  assert.equal(h.root.children[0].children[0].children[0], firstImage, "已有 <img> 必须原位复用");
  assert.equal(imgSrcWrites, 1, "重复渲染不得重新赋值 img.src 导致闪缩");

  // 切换 disabled true <-> false 仅切换移除按钮状态，同样不销毁 DOM
  c.setDisabled(true);
  assert.equal(firstFigure._removeButton.disabled, true);
  c.setDisabled(false);
  assert.equal(firstFigure._removeButton.disabled, false);
  assert.equal(h.root.children[0], firstFigure);
  assert.equal(imgSrcWrites, 1);

  // 前方追加新项再删除前项时，保留项依然原位复用且移除按钮闭包仍能准确删掉自身
  const second = {
    kind: "staged-image", name: "第二张.png", mime: "image/png", size: 1024,
    staged: { id: "00000000-0000-4000-8000-000000000098", index: 0, entries: 1 }
  };
  c.setAttachments([second, ...c.snapshot()]);
  assert.equal(h.root.children.length, 2);
  assert.equal(h.root.children[1], firstFigure, "插入前序项后既有图节点仍须原位复用");
  assert.equal(imgSrcWrites, 2, "仅新增图片加载一次缩略图");
  // 移除第 0 项后，原第 1 项成为唯一项，再次点其移除按钮应正确清空列表
  h.root.children[0]._removeButton.onclick();
  assert.equal(h.root.children.length, 1);
  assert.equal(h.root.children[0], firstFigure);
  firstFigure._removeButton.onclick();
  assert.equal(h.root.children.length, 0);
});


test("编辑区暂存视频渲染封面缩略图与播放角标，点击复用统一视频预览弹窗", async () => {
  const opened = [];
  const h = await localAttachmentHarness({
    location: { href: "http://127.0.0.1:45223/" },
    remoteMediaCandidates: url => [url],
  });
  const c = h.controller;
  h.attachmentsMod.setVideoPreviewObserver((triggerEl, dialogEl) => {
    opened.push({ trigger: triggerEl, dialog: dialogEl });
  });
  const videoEntry = {
    kind: "file", name: "录屏演示.mp4", size: 2048,
    staged: { id: "00000000-0000-4000-8000-000000000077", index: 0, entries: 1 }
  };
  h.unifiedStagedInputsAvailable = () => true;
  h.stagedVideoPreviewAvailable = () => true;
  c.setAttachments([videoEntry]);
  assert.equal(h.root.children.length, 1);
  const card = h.root.children[0];
  assert.equal(card.classList.contains("composer-video-attachment"), true);
  const trigger = card.children[0];
  assert.equal(trigger.tag, "button");
  const poster = trigger.children[0];
  assert.equal(poster.src, "/api/input-files/00000000-0000-4000-8000-000000000077/0/video/poster");
  assert.equal(trigger.children[1].className, "composer-video-play-badge");
  trigger.onclick();
  assert.equal(opened.length, 1);
  const { dialog } = opened[0];
  assert.equal(dialog.id, "video-preview-dialog");
  assert.equal(dialog.open, true);
  assert.equal(dialog.getAttribute("aria-label"), "视频预览：录屏演示.mp4");
  const videoEl = dialog.querySelector("video");
  assert.ok(videoEl);
  assert.equal(videoEl.poster, "/api/input-files/00000000-0000-4000-8000-000000000077/0/video/poster");
  const playBtn = dialog.querySelector(".video-preview-play");
  assert.ok(playBtn);
  playBtn.onclick();
  assert.equal(videoEl.src, "/api/input-files/00000000-0000-4000-8000-000000000077/0/video");
  dialog.close();
});


test("超长粘贴文本自动折叠为递增命名的 .txt 文件附件，短文本或超上限安全回退", async () => {
  const h = await localAttachmentHarness();
  const c = h.controller;
  const uploads = [];
  let seq = 0;
  h.stageTransferredInputs = async (manifest, blobs, signal, options) => {
    uploads.push({ name: manifest[0].name, size: manifest[0].size, endpoint: options?.endpoint });
    return [{
      kind: "file", name: manifest[0].name, size: manifest[0].size,
      staged: { id: `00000000-0000-4000-8000-0000000000${String(++seq).padStart(2, "0")}`, index: 0, entries: 1 }
    }];
  };
  h.unifiedStagedInputsAvailable = () => true;
  h.fileInputsAvailable = () => true;
  assert.equal(c.shouldFoldPastedText("短文本"), false);
  const longText = "日志行\n".repeat(5000); // > 16 KiB
  assert.equal(c.shouldFoldPastedText(longText), true);
  assert.equal(await c.foldPastedTextToAttachment(longText), true);
  assert.equal(await c.foldPastedTextToAttachment(longText), true);
  assert.deepEqual(uploads.map(u => u.name), ["pasted-text-1.txt", "pasted-text-2.txt"]);
  assert.equal(uploads[0].endpoint, "/api/input-files");
  assert.equal(c.localInputsPayload().length, 2);

  // 文件输入关闭时自动返回 false，保证调用方回退普通文本粘贴而不吞字
  h.fileInputsAvailable = () => false;
  assert.equal(c.shouldFoldPastedText(longText), false);
  assert.equal(await c.foldPastedTextToAttachment(longText), false);

  // 排队编辑已含 16 个 remote-file 时应纳入上限计数，阻止超限折叠与新增拖入
  h.fileInputsAvailable = () => true;
  const queuedSixteen = Array.from({ length: 16 }, (_, i) => ({
    kind: "remote-file", name: `q${i}.txt`, size: 10, source: String(i).padStart(64, "a")
  }));
  c.setAttachments(queuedSixteen);
  assert.equal(c.shouldFoldPastedText(longText), false, "排队已含 16 个 remote-file 时不得再折叠长文本");

  // 异步折叠上传期间切换会话中止：catch 分支必须返回 true，防止右键粘贴串页把长文本插入新会话
  c.setAttachments([]);
  let rejectUpload;
  h.stageTransferredInputs = () => new Promise((_, rejectPromise) => { rejectUpload = rejectPromise; });
  const pendingFold = c.foldPastedTextToAttachment(longText);
  c.setAttachments([]);
  rejectUpload(Object.assign(new Error("aborted"), { name: "AbortError" }));
  assert.equal(await pendingFold, true, "会话切换中止折叠上传时必须返回 true 阻止回退插字");

  // 服务端拒绝超限（如 413）时提示原因并返回 true，避免将巨型文本塞回 contenteditable
  h.stageTransferredInputs = async () => { throw new Error("远程上传单个文件不能超过 100 MiB"); };
  assert.equal(await c.foldPastedTextToAttachment(longText), true);
  assert.match(h.notices.at(-1), /100 MiB/);

  // 已含 511 项目录（加上自身共 512 项）时预检直接跳过折叠，不发无效上传
  let unexpectedUpload = 0;
  h.stageTransferredInputs = async () => { ++unexpectedUpload; return []; };
  c.setAttachments([{
    kind: "folder", name: "满额目录", size: 511,
    staged: { id: "00000000-0000-4000-8000-000000000066", index: 0, entries: 511 }
  }]);
  assert.equal(c.shouldFoldPastedText(longText), false);
  assert.equal(await c.foldPastedTextToAttachment(longText), false);
  assert.equal(unexpectedUpload, 0);

  // 附件正在读取期间右键粘贴超长文本须拦截提示，不返回 text 穿透塞进编辑框
  c.setAttachments([]);
  h.readClipboardContent = async () => ({ ok: true, text: longText, images: [] });
  let finishPick;
  h.bridge.pickAny = () => new Promise(resolvePromise => { finishPick = resolvePromise; });
  const pendingPick = c.chooseLocalInputs();
  assert.equal(c.isLoading(), true);
  const pastedWhileReading = await c.pasteFromContextMenu();
  assert.equal(pastedWhileReading.handled, true);
  assert.equal(pastedWhileReading.text, undefined);
  assert.match(h.notices.at(-1), /稍后再粘贴长文本/);
  finishPick([]);
  await pendingPick;
});


test("统一暂存能力下新建跨实例（AGY/Codex/Claude）发送与渲染不再触发旧暂存图限制提示", async () => {
  const stagedImage = {
    kind: "staged-image",
    name: "screenshot.png",
    mime: "image/png",
    size: 128,
    staged: { id: "00000000-0000-4000-8000-000000000011", index: 0, entries: 1 },
  };
  const stagedPayloadImage = {
    name: stagedImage.name,
    mime: stagedImage.mime,
    size: stagedImage.size,
    staged: stagedImage.staged,
  };

  // 1) composer-view-model.js 真实渲染：unifiedStagedInputs=true 下 AGY/Codex/Claude 新建会话均不出现旧暂存图限制提示；
  //    对照组 unifiedStagedInputs=false 下 Claude/AGY 会明确展示旧暂存图限制提示。
  for (const [backend, instanceId] of [
    ["antigravity", "antigravity:local"],
    ["codex", "codex:local"],
    ["claude", "claude:local"],
  ]) {
    for (const unifiedStagedInputs of [true, false]) {
      const notices = [];
      const mutated = [];
      const loader = createHarnessModuleLoader({
        globals: {
          document: {
            hidden: false,
            documentElement: makeEl("html"),
            activeElement: null,
            createElement: tag => makeEl(tag),
            createTextNode: text => ({ nodeType: 3, textContent: String(text || "") }),
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: noop,
            removeEventListener: noop,
          },
          window: {
            innerWidth: 1280,
            innerHeight: 800,
            addEventListener: noop,
            removeEventListener: noop,
            matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
          },
        },
        mocks: {
          "attachments.js": {
            createComposerAttachmentsController: () => ({
              root: makeEl("div"),
              isLoading: () => false,
              hasAttachments: () => true,
              snapshot: () => [stagedImage],
              imagesPayload: () => [stagedPayloadImage],
              localInputsPayload: () => [],
              remoteAttachmentSources: () => [],
              remoteFileSources: () => [],
              canInlineStagedImages: () => false,
              isConvertingStagedImages: () => false,
              stagedImageConversionNote: () => "",
              setDisabled: noop,
              setLocked: noop,
              setAttachments: noop,
              clear: noop,
              dispose: noop,
            }),
          },
          "background-tasks.js": { normalizeBackgroundTasks: () => [], withBackgroundTaskPlaceholder: text => text },
          "channels.js": { validateRemoteReceipt: () => true },
          "diagnostics.js": { recordDiagnostic: noop },
          "permissions.js": { permissionLabel: () => "", permissionModeKnown: () => true, permissionOptions: () => [] },
          "platform.js": { isAndroidContainer: () => false },
          "ui/button.js": { createButton: ({ label, className }) => makeEl("button", className, label), setButtonLoading: noop },
          "ui/dom.js": { $: () => null, button: makeEl, element: makeEl },
          "ui/icons.js": { icon: name => makeEl("span", `ui-icon ${name}`) },
          "ui/notice.js": { notice: (msg, err) => notices.push({ msg, err }) },
          "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, togglePopup: noop },
          "ui/select.js": {
            selectControl: (id = "", _label = "", opts = [], val = "", cls = "") => {
              const n = makeEl("button", cls);
              n.id = id;
              n.value = val;
              n.selectOptions = opts;
              return n;
            },
            createSelectComponent: () => ({}),
            setSelectOptions: noop,
            setSelectValue: noop,
          },
          "ui/tooltip.js": { composerTooltips: null, registerTooltip: noop },
          "core/pane-registry.js": {
            getMainConversationPane: () => null,
            getMainPaneRef: () => null,
            readMainComposerState: () => ({ selectedModel: "", selectedEffort: "" }),
            readMainSessionState: () => ({ selectedId: null, creating: true, thread: null, turns: new Map() }),
          },
          "core/stores.js": { readCache: { get: async () => null, put: asyncNoop }, recoveryStore: { get: async () => null } },
          "features/api.js": { api: async () => ({ ok: true }) },
          "features/approval-state.js": { blockingRequestState: () => ({ requests: [] }) },
          "features/composer/creation-state.js": {
            creationBackend: backend,
            creationInstanceId: instanceId,
            creationProject: "p1",
            newChatProjectOptions: () => [],
          },
          "features/composer/drafts.js": {
            draftKey: () => "$new",
            storedDraft: () => null,
            submittedDrafts: new Map(),
            queueAnchorDrafts: new Map(),
            scheduledMessageDrafts: new Map(),
            clearSubmittedDraft: noop,
            deleteDraft: noop,
            storeDraft: noop,
          },
          "features/composer/file-mentions.js": { MAX_FILE_MENTIONS: 16, normalizeFileMentionEntry: v => v, sameFileMentionsList: () => true },
          "features/composer/metrics.js": { mountContextUsageFor: noop, updateContextUsageFor: noop, updateContextUsage: noop },
          "features/composer/model-catalog.js": {
            claudePendingSetting: () => null,
            modelContextKey: () => backend,
            modelForId: () => null,
            readModelCatalogForInstance: () => ({ models: [], defaults: {}, loadedAt: 1, error: "", promise: null }),
            syncBackendModels: noop,
          },
          "features/composer/new-chat-settings.js": {
            codexCreationDefaults: () => null,
            newAntigravityPermissionMode: () => "",
            newClaudePermissionMode: () => "",
            newCodexPermissionMode: () => "",
            rememberedNewChatModel: () => null,
            rememberedNewChatSettings: () => ({}),
          },
          "features/composer/options-state.js": {
            draftPermissionBackends: new Map(),
            draftPermissionChoices: new Map(),
            instancePermissionCatalogs: new Map(),
            modelDefaults: {},
            modelLoadError: "",
            models: [],
            modelsLoadedAt: 1,
            modelsPromise: null,
            modelsScope: backend,
            permissionSelections: new Map(),
            permissionWrites: new Map(),
            remoteFastState: null,
            selectedDraftFast: false,
          },
          "features/composer/permissions.js": {
            composerPermissionOptions: () => [],
            loadInstancePermissionCatalog: asyncNoop,
            syncComposerPermissionsFor: noop,
          },
          "features/composer/prompt-editor.js": {
            clearPromptEditor: noop,
            composerPrompt: text => String(text ?? ""),
            focusPromptEditor: noop,
            pastePromptCodexSkills: noop,
            pastePromptInlineMentions: noop,
            promptPlainText: () => "发图",
            registerPromptEditorHandlers: noop,
            resizeEditorInput: noop,
            sameSkills: () => true,
            serializeComposerPromptParts: text => ({ prompt: String(text ?? ""), skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
            syncPromptContent: noop,
            writePromptContent: noop,
          },
          "features/composer/prompt-pm.js": { getPromptPmView: () => null },
          "features/composer/prompt-optimization-state.js": {
            promptOptimizations: new Map(),
            promptOptimizationScopeKey: () => "",
            registerPromptOptimizationHost: () => noop,
          },
          "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
          "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "", setSelectedScheduledAt: noop },
          "features/composer/selected-skills.js": { removeAdjacentPromptToken: noop, renderSelectedSkills: noop },
          "features/composer/session-aux-controller.js": { createSessionAuxController: () => new Proxy({}, { get: () => noop }) },
          "features/composer/session-menu-controller.js": { createSessionMenuController: () => new Proxy({}, { get: () => noop }) },
          "features/composer/input-content.js": {
            composerInputContent: () => ({
              prompt: "发图",
              composerDraft: { text: "发图", skills: [] },
              quotes: [],
              images: [stagedPayloadImage],
              files: [],
            }),
          },
          "features/conversation/compaction.js": {
            compactionInProgress: () => false,
            compactionLocked: () => false,
            compactionQueueSendReason: () => "",
          },
          "features/conversation/pending-state.js": { pending: null },
          "features/conversation/receipt-context.js": {
            beginReceiptActivity: () => noop,
            captureReceiptOwner: () => ({ ownerScope: "scope" }),
            receiptActivityForPayload: () => null,
            receiptActivityForThread: () => null,
            receiptOwnerKey: () => "new",
          },
          "features/goal/composer.js": { goalComposerPlaceholder: "", goalComposerReason: () => "" },
          "features/messages/message-edit.js": { editingMessage: null, queuedEditSubmittingAction: () => "" },
          "features/queue/queued-edit.js": { maybeEditLastQueuedMessageFromKeydown: () => false, queuedEditHasOriginalImages: () => false },
          "features/queue/state.js": { editingQueuedMessage: null, getPaneEditingQueuedMessage: () => null, queuedActionBusy: new Set() },
          "features/quotes/render.js": { closeQuotePreviewPopover: noop, renderComposerQuotes: noop, renderComposerQuotesBar: noop },
          "features/session/action-capabilities.js": { antigravityCommandSupported: () => false, claudeCommandSupported: () => false },
          "features/session/capabilities.js": {
            backendCapability: () => true,
            backendConnected: () => true,
            claudeNativeQueue: () => false,
            privateInputScope: () => "scope",
            threadReadOnly: () => false,
            threadReadOnlyMessage: () => "",
          },
          "features/session/connection-state.js": {
            composerDiagnosticState: "",
            recordRuntimeDiagnostic: noop,
            setComposerDiagnosticState: noop,
            stream: { readyState: 1 },
          },
          "features/session/instances.js": {
            activeInstanceId: () => instanceId,
            conversationInstanceId: () => instanceId,
            sessionInstanceEnabled: () => true,
          },
          "features/session/related-state.js": { relatedSessionView: null, relatedThreadViews: new Map() },
          "features/session/thread-cache.js": { currentThreadDisplay: () => null },
          "features/settings/shared-state.js": { sharedSettingsState: { ready: true, settings: {} }, subscribeSharedSettings: () => noop },
          "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
          "features/conversation/stream-pacer.js": { flushStreamPacer: noop },
          "features/composer/send-timing.js": { beginSendTiming: noop },
        },
      });
      const [coreStateMod, actionsMod, composerMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/composer/session-composer.js"),
      ]);
      coreStateMod.setConnected(true);
      coreStateMod.setBusy(false);
      coreStateMod.setStopping(false);
      coreStateMod.setSession({
        device: { id: "dev-staged" },
        capabilities: {
          unifiedStagedInputs,
          desktopCodexImageInput: false,
          projectlessCreation: true,
        },
      });
      actionsMod.registerActions({
        loadModels: asyncNoop,
        loadSidebar: asyncNoop,
        selectThread: asyncNoop,
        resolvePending: noop,
        mutate: async (action, payload) => {
          mutated.push({ action, payload });
          return { ok: true, threadId: "t-created" };
        },
      });
      const pane = {
        id: "main-pane",
        mode: "main",
        primaryMain: true,
        disposed: false,
        visible: true,
        bindingEpoch: 1,
        streamKeyPrefix: "",
        root: makeEl("div", "conversation-pane"),
        threadId: "",
        creating: true,
        state: { selectedId: null, threadId: "", thread: null, turns: new Map(), creating: true, selectionVersion: 1 },
        capabilities: { allowCreating: true, allowEdit: true, fixedThread: false, writable: true, queuedEdit: true, recordDiagnostics: false },
        isDisposed: () => false,
        isActiveThread: () => false,
        isReadOnly: () => false,
        activeBackend: () => backend,
        activeInstanceId: () => instanceId,
        stopGeneration: asyncNoop,
        syncTabState: noop,
        updateScrollControl: noop,
        scheduleMessages: noop,
        reloadThread: asyncNoop,
      };
      const composer = composerMod.createSessionComposer(pane, pane.capabilities, { deferInitialUpdate: true });
      composer.updateComposer();
      if (unifiedStagedInputs) {
        assert.equal(composer.refs.attachmentNote.hidden, true, `${backend} 开启 unifiedStagedInputs 后渲染不得显示旧暂存图限制提示`);
        assert.equal(composer.refs.attachmentNote.textContent, "");
      } else {
        assert.equal(composer.refs.attachmentNote.hidden, false, `${backend} 关闭 unifiedStagedInputs 时应触发旧暂存图限制提示`);
        assert.match(composer.refs.attachmentNote.textContent, /原图仅支持/);
      }

      // 2) session-send-controller.js 真实发送门控：unifiedStagedInputs=true 放行发送，false 拦截并弹旧提示
      await composer.sendMessage();
      if (unifiedStagedInputs) {
        assert.equal(mutated.length, 1, `${backend} 开启 unifiedStagedInputs 后新建会话带暂存图应放行发送`);
        assert.equal(mutated[0].action, "create");
        assert.equal(notices.some(n => /原图/.test(n.msg)), false);
      } else {
        assert.equal(mutated.length, 0, `${backend} 关闭 unifiedStagedInputs 且无 desktopCodexImageInput 时应拦截旧暂存图发送`);
        assert.equal(notices.some(n => /原图/.test(n.msg)), true);
      }
      composer.dispose();
      loader.dispose();
    }
  }

  // 3) 用户要求（2026-12-09）：排队消息取回后直接作为普通草稿走统一发送链路（session-send-controller.js），不再保留独立 commitQueuedEdit 路径，
  //    且取回请求必须向服务端携带 returnDraft: true。
  const queuedMutates = [];
  const qPrompt = makeEl("textarea");
  const qMainState = {
    selectedId: "t-q",
    selectionVersion: 1,
    queueVersion: 1,
    thread: { id: "t-q", backend: "codex", queuedMessages: [{ id: "q-1", text: "排队原稿", createdAt: 100 }], queuedEdits: [] },
  };
  const qLoader = createHarnessModuleLoader({
    globals: {
      document: {
        hidden: false,
        documentElement: makeEl("html"),
        head: makeEl("head"),
        activeElement: null,
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: noop,
        removeEventListener: noop,
      },
      window: {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener: noop,
        removeEventListener: noop,
        dispatchEvent: () => true,
        matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
      },
      getComputedStyle: () => ({ lineHeight: "20px", paddingTop: "0", paddingBottom: "0", borderTopWidth: "0", borderBottomWidth: "0", getPropertyValue: () => "0" }),
    },
    mocks: {
      "pwa.js": { beginPwaForegroundWork: () => noop },
      "ui/dom.js": { $: () => null },
      "ui/notice.js": { notice: noop, syncNoticeOwner: noop },
      "ui/popup.js": { closePopup: noop },
      "core/pane-registry.js": {
        readMainSessionState: () => qMainState,
        readMainComposerState: () => ({ sending: false, stopping: false }),
        getMainConversationPane: () => ({ primaryMain: true, threadId: "t-q", state: qMainState, composer: { state: { sending: false, stopping: false } }, isVisible: () => true }),
        getMainPaneRef: key => (key === "prompt" ? qPrompt : null),
        getMainPaneAttachments: () => ({ isLoading: () => false, snapshot: () => [] }),
        getConversationPanesForThread: () => [],
      },
      "features/composer/draft-restore.js": { restoreDraft: noop },
      "features/composer/drafts.js": {
        drafts: new Map(),
        snapshotDraft: () => ({ text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null }),
        storedDraft: () => null,
        storeDraft: noop,
        restoreDraft: noop,
        inputDraftEmpty: () => true,
        draftKey: () => "t-q",
      },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => Object.assign(() => {}, { hasOtherBusy: () => false }),
        captureReceiptOwner: () => ({ ownerScope: "scope" }),
        receiptActivityForThread: () => ({ busy: false, stopping: false }),
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/session/capabilities.js": {
        backendConnected: () => true,
        privateInputScope: () => "scope",
        queueCapability: () => true,
        threadReadOnly: () => false,
      },
      "features/conversation/pending-state.js": {
        pending: null,
        reportMutationError: err => { throw err; },
        validSkillSelection: Array.isArray,
      },
      "features/session/instances.js": {
        activeInstanceId: () => "codex:local",
        conversationInstanceId: () => "codex:local",
        sessionInstanceEnabled: () => true,
      },
      "features/session/thread-cache.js": { threadEphemeralState: () => false },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
      "features/messages/message-edit.js": { editingMessage: null },
      "features/queue/sent-display.js": { confirmedSendDisplayFor: () => false },
    },
  });
  const [qCoreState, qActions, queuedEditMod] = await Promise.all([
    qLoader.importModule("core/state.js"),
    qLoader.importModule("core/actions.js"),
    qLoader.importModule("features/queue/queued-edit.js"),
  ]);
  assert.equal("commitQueuedEdit" in queuedEditMod, false, "queued-edit.js 不得再保留独立 commitQueuedEdit 导出");
  qCoreState.setConnected(true);
  qCoreState.setSession({ device: { id: "dev-q" }, capabilities: { queuedWithdrawDraft: true } });
  qActions.registerActions({
    closeComposerMenus: noop,
    updateComposer: noop,
    mutate: async (action, payload) => {
      queuedMutates.push({ action, payload });
      return { ok: true, messageId: payload.messageId, queuedMessages: [], queuedEdits: [], draft: { prompt: "排队原稿" } };
    },
  });
  assert.equal(await queuedEditMod.beginQueuedMessageEdit("t-q", qMainState.thread.queuedMessages[0]), true);
  assert.equal(queuedMutates.length, 1);
  assert.equal(queuedMutates[0].action, "removeQueued");
  assert.equal(queuedMutates[0].payload.returnDraft, true, "取回排队消息必须发送 returnDraft: true");
});


test("现代目录 handle 同样保留目录，捕获拒绝不会降级为空文件", async () => {
  const child = { kind: "file", name: "a.txt", getFile: async () => attachmentTestFile("a.txt", "hi") };
  const empty = { kind: "directory", name: "空目录", async *values() {} };
  const root = { kind: "directory", name: "handle目录", async *values() { yield child; yield empty; } };
  const captured = captureTransferInputs({ items: [{ kind: "file", getAsFile: () => null,
    getAsFileSystemHandle: () => Promise.resolve(root) }] });
  const result = await readTransferInputs(captured);
  assert.equal(result.inputs[0].size, 2);
  assert.deepEqual(result.inputs[0].directories, ["空目录"]);
  const denied = captureTransferInputs({ items: [{ kind: "file", getAsFile: () => null,
    getAsFileSystemHandle: () => Promise.reject(new Error("denied")) }] });
  await assert.rejects(() => readTransferInputs(denied), /未允许读取/);
  await assert.rejects(() => readTransferInputs([]), /未提供/);
});


test("普通浏览器混合粘贴图片、文件和目录，不调用原生路径读取且纯文字不被拦截", async () => {
  const h = await localAttachmentHarness();
  const c = h.controller;
  h.localInputBridge = () => null;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
  const image = attachmentTestFile("截图.png", png, "image/png"), file = attachmentTestFile("说明.txt", "abc");
  const directory = attachmentTestDirectory("空文件夹");
  let prevented = 0;
  const paste = { clipboardData: { files: [image, file], items: [
    { kind: "file", getAsFile: () => image }, { kind: "file", getAsFile: () => file },
    { kind: "file", getAsFile: () => null, webkitGetAsEntry: () => directory },
  ], getData: () => "" }, preventDefault() { ++prevented; } };
  assert.equal(c.handleLocalPaste(paste), true);
  while (c.isLoading()) await flush();
  assert.equal(prevented, 1);
  assert.equal(c.imagesPayload().length, 1);
  assert.equal(c.localInputsPayload().length, 2);
  assert.equal(h.pasted, 0);
  assert.deepEqual(h.notices, []);
  assert.equal(c.handleLocalPaste({ clipboardData: { files: [], getData: () => "C:\\文字路径.txt" },
    preventDefault() { assert.fail("文字路径不能被当作文件读取"); } }), false);
  c.setDisabled(true);
  paste.clipboardData.files = [file]; paste.clipboardData.items = [{ kind: "file", getAsFile: () => file }];
  c.handleLocalPaste(paste);
  assert.equal(c.localInputsPayload().length, 2);
  assert.match(h.notices.at(-1), /不能添加/);
});


test("原生剪贴板混合图片和目录时图片进入图像通道，目录内容和空目录保留", async () => {
  const h = await localAttachmentHarness();
  const c = h.controller;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
  h.next = [{ kind: "file", name: "剪贴图.png", size: png.length,
    files: [{ path: "剪贴图.png", data: png.toString("base64") }], directories: [] }, ...localInputFixtures()];
  assert.equal(c.handleLocalPaste({ clipboardData: { files: [], getData: () => "" },
    preventDefault() {} }), true);
  while (c.isLoading()) await flush();
  assert.equal(h.pasted, 1);
  assert.equal(c.imagesPayload().length, 1);
  assert.equal(c.imagesPayload()[0].name, "剪贴图.png");
  assert.deepEqual(JSON.parse(JSON.stringify(c.localInputsPayload())), localInputFixtures());
  assert.deepEqual(h.notices, []);
});


test("额外图片格式解码后转为 PNG，常见 JPEG 别名保留，危险 SVG 在解码前拒绝", async () => {
  const h = await localAttachmentHarness();
  const c = h.controller;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
  let draws = 0;
  h.setDocument({
    createElement: tag => {
      if (tag === "canvas") {
        return {
          getContext: () => ({ drawImage() { ++draws; } }),
          toBlob: callback => callback(new Blob([png], { type: "image/png" })),
        };
      }
      return makeEl(tag);
    },
  });
  const bmp = Buffer.alloc(14); bmp.write("BM");
  const avif = Buffer.alloc(24); avif.writeUInt32BE(24); avif.write("ftypavif", 4);
  const icon = Uint8Array.from([0, 0, 1, 0, 1, 0]);
  const cursor = Uint8Array.from([0, 0, 2, 0, 1, 0]);
  for (const [name, content, type] of [
    ["one.bmp", bmp, "image/x-ms-bmp"], ["one.avif", avif, "image/avif"],
    ["one.ico", icon, "image/vnd.microsoft.icon"], ["one.cur", cursor, ""],
    ["one.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>', "image/svg+xml"],
  ]) {
    c.clear();
    h.notices.length = 0;
    await c.addImageFiles([attachmentTestFile(name, content, type)]);
    assert.deepEqual(h.notices, [], `${name} 转换不应报错`);
    const [result] = c.imagesPayload();
    assert.equal(result.mime, "image/png");
    assert.equal(result.size, png.length);
    assert.equal(result.name, name);
    assert.match(result.dataUrl, /^data:image\/png;base64,/);
  }
  assert.equal(draws, 5);
  c.clear();
  await c.addImageFiles([attachmentTestFile("one.jfif", Uint8Array.from([255, 216, 255, 0]), "image/pjpeg")]);
  assert.equal(c.imagesPayload()[0].mime, "image/jpeg");
  for (const body of ['<svg><script>alert(1)</script></svg>', '<svg><image href="file:///secret"/></svg>',
    '<svg><image href="/api/secret"/></svg>', '<svg><style>rect{fill:url(other.svg)}</style></svg>']) {
    c.clear();
    h.notices.length = 0;
    await c.addImageFiles([attachmentTestFile("blocked.svg", body, "image/svg+xml")]);
    assert.equal(c.imagesPayload().length, 0);
    assert.match(h.notices.at(-1), /SVG/);
  }
  assert.equal(draws, 5, "脚本或外部引用不能进入图片解码和转换");
});


test("图片转换后重新校验单张及合计大小，超限时保留已有附件", async () => {
  const h = await localAttachmentHarness();
  const c = h.controller;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
  c.setAttachments([{ kind: "inline", name: "保留.png", mime: "image/png",
    dataUrl: `data:image/png;base64,${png.toString("base64")}`, size: png.length, width: 1, height: 1 }]);
  const before = JSON.stringify(c.snapshot());
  let convertedSize = 5 * 1024 * 1024;
  h.setDocument({
    createElement: tag => {
      if (tag === "canvas") {
        return {
          getContext: () => ({ drawImage() {} }),
          toBlob: callback => callback(new Blob([png, new Uint8Array(convertedSize - png.length)], { type: "image/png" })),
        };
      }
      return makeEl(tag);
    },
  });
  const bmp = Buffer.alloc(14); bmp.write("BM");
  await c.addImageFiles(Array.from({ length: 3 }, (_, i) => attachmentTestFile(`${i}.bmp`, bmp, "image/bmp")));
  assert.match(h.notices.at(-1), /12 MiB/);
  assert.equal(JSON.stringify(c.snapshot()), before);
  convertedSize = 6 * 1024 * 1024;
  await c.addImageFiles([attachmentTestFile("large.bmp", bmp, "image/bmp")]);
  assert.match(h.notices.at(-1), /5 MiB/);
  assert.equal(JSON.stringify(c.snapshot()), before);
});


test("本机文件及文件夹预览显示两种图标和下方名称，移除后同步草稿", async () => {
  const h = await localAttachmentHarness();
  const c = h.controller;
  c.setAttachments(localInputFixtures());
  assert.equal(h.root.children.length, 3);
  const [file, folder] = h.root.children;
  const fileIcon = file.children[0].children[0];
  const folderIcon = folder.children[0].children[0];
  assert.equal(fileIcon.getAttribute("data-file-icon"), workspaceFileIconKind("需求说明.txt"));
  assert.equal(folderIcon.getAttribute("data-file-icon"), "folder");
  assert.notEqual(fileIcon.getAttribute("data-file-icon"), folderIcon.getAttribute("data-file-icon"));
  assert.equal(file.children[1].tag, "figcaption");
  assert.equal(file.children[1].textContent, "需求说明.txt");
  assert.equal(file.children[1].title, "需求说明.txt");
  const changes = h.changes;
  file.children[2].onclick();
  assert.equal(h.root.children.length, 2);
  assert.equal(h.changes, changes + 1);
  const sheet = loadHarnessCss();
  assert.ok(sheet.hasDeclaration(".composer-attachments", "--composer-attachment-size", "80px", { media: null }));
  assert.ok(
    sheet.hasDeclaration(".composer-attachments", "--composer-attachment-size", "40px", {
      media: "(max-width: 760px), (hover: none) and (pointer: coarse)",
    }),
  );
  assert.ok(
    sheet.hasDeclaration(
      ".remote-shell[data-mobile-navigation=false] .composer-attachments",
      "--composer-attachment-size",
      "80px",
      { media: null },
    ),
  );
  assert.ok(
    sheet.hasDeclaration(
      ".remote-shell[data-mobile-navigation=true] .composer-attachments",
      "--composer-attachment-size",
      "40px",
      { media: null },
    ),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-attachment", "flex", "0 0 var(--composer-attachment-size)", { media: null })
      && sheet.hasDeclaration(".composer-attachment", "width", "var(--composer-attachment-size)", { media: null })
      && sheet.hasDeclaration(".composer-attachment", "height", "var(--composer-attachment-size)", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-attachment-preview", "width", "var(--composer-attachment-size)", { media: null })
      && sheet.hasDeclaration(".composer-attachment-preview", "height", "var(--composer-attachment-size)", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-attachment-image", "width", "var(--composer-attachment-size)", { media: null })
      && sheet.hasDeclaration(".composer-attachment-image", "height", "var(--composer-attachment-size)", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-attachment.composer-local-attachment", "height", "auto", { media: null })
      && sheet.hasDeclaration(
        ".composer-attachment.composer-local-attachment",
        "min-height",
        "calc(var(--composer-attachment-size) + 20px)",
        { media: null },
      ),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-local-attachment > figcaption", "display", "block", { media: null })
      && sheet.hasDeclaration(".composer-local-attachment > figcaption", "width", "var(--composer-attachment-size)", { media: null })
      && sheet.hasDeclaration(".composer-local-attachment > figcaption", "text-overflow", "ellipsis", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".composer-video-preview-trigger > .composer-video-poster", "width", "100%", { media: null })
      && sheet.hasDeclaration(".composer-video-preview-trigger > .composer-video-poster", "height", "100%", { media: null })
      && sheet.hasDeclaration(".composer-video-preview-trigger > .composer-video-poster", "border", "0", { media: null })
      && sheet.hasDeclaration(".composer-video-preview-trigger > .composer-video-poster", "border-radius", "inherit", { media: null }),
  );
});


test("本机文件和文件夹直开混选，取消或迟到结果不改变其他会话的附件", async () => {
  const h = await localAttachmentHarness();
  const c = h.controller;
  await c.chooseLocalInputs();
  assert.equal(h.mixedPicks, 1);
  assert.deepEqual(h.picked, []);
  assert.deepEqual(JSON.parse(JSON.stringify(c.localInputsPayload())), h.next);
  h.next = [];
  await c.chooseLocalInputs();
  assert.deepEqual(JSON.parse(JSON.stringify(c.localInputsPayload())), localInputFixtures(), "取消保留已有附件");
  c.setAttachments(c.snapshot());
  assert.equal(c.hasAttachments(), true);
  assert.equal(c.imagesPayload().length, 0);
  let finish;
  h.bridge.pickAny = () => new Promise(resolvePromise => { finish = resolvePromise; });
  const reading = c.chooseLocalInputs();
  assert.equal(c.isLoading(), true);
  c.setAttachments([]);
  finish(localInputFixtures()); await reading;
  assert.equal(c.hasAttachments(), false);
  assert.deepEqual(h.notices, []);
});


test("新版网页配合旧本机选择器直接选文件，提示文件夹替代方式且不覆盖读取错误", async () => {
  const h = await localAttachmentHarness();
  const c = h.controller;
  delete h.bridge.pickAny;
  h.next = [localInputFixtures()[0]];
  await c.chooseLocalInputs();
  assert.deepEqual(h.picked, [false]);
  assert.equal(c.localInputsPayload().length, 1);
  assert.match(h.notices.at(-1), /拖放或粘贴文件夹/);
  h.bridge.pick = async () => { throw new Error("读取附件失败"); };
  await c.chooseLocalInputs();
  assert.equal(h.notices.at(-1), "读取附件失败");
  assert.equal(c.localInputsPayload().length, 1);
});


test("Ctrl+V 粘贴本机文件及目录只添加一次，纯文字和图片继续走原有粘贴", async () => {
  const h = await localAttachmentHarness();
  const c = h.controller;
  const event = { key: "v", ctrlKey: true };
  c.handleLocalPasteShortcut(event);
  const paste = { clipboardData: { files: [], getData: () => "" }, preventDefault() {} };
  assert.equal(c.handleLocalPaste(paste), true);
  await flush();
  h.timers.forEach(callback => callback());
  assert.equal(h.pasted, 1);
  assert.equal(c.localInputsPayload().length, 3);
  for (const clipboardData of [
    { files: [], getData: () => "C:\\普通文字路径.txt" },
    { files: [{ type: "image/png" }], getData: () => "" },
  ]) {
    const nonLocalPaste = { clipboardData, preventDefault() { assert.fail("普通文字和原有图片不由本机文件粘贴拦截"); } };
    assert.equal(c.handleLocalPaste(nonLocalPaste), false);
  }
  c.setAttachments([]);
  c.handleLocalPasteShortcut(event);
  h.timers.at(-1)();
  await flush();
  assert.equal(h.pasted, 2, "仅目录剪贴板没有 DOM paste 时仍应从原生 CF_HDROP 恢复");
});


test("Codex/Claude 图片添加和草稿/队列恢复完整保留八张，第九张拒绝且不丢原图", async () => {
  const h = await localAttachmentHarness({ sha256Hex: async () => "test-hash" });
  const c = h.controller;
  const notices = h.notices;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
  for (const backend of ["codex", "claude"]) {
    const files = Array.from({ length: 8 }, (_, i) => Object.assign(new Blob([png], { type: "image/png" }), { name: `${i}.png` }));
    c.clear();
    await c.addImageFiles(files);
    const payload = c.imagesPayload();
    assert.equal(payload.length, 8, `${backend} 发送不能截为四张`);
    c.setAttachments(c.snapshot());
    assert.equal(c.imagesPayload().length, 8);
    await c.addImageFiles([files[0]]);
    assert.match(notices.at(-1), /最多添加 8 张图片/);
    assert.deepEqual(c.imagesPayload(), payload);
    const queued = { context: { imageAttachments: payload.map(image => ({ src: image.dataUrl, filename: image.name })) } };
    const images = await h.attachmentsMod.attachmentsFromQueuedMessage(queued);
    c.setAttachments(images, { readOnly: true, removableRemote: true });
    assert.equal(c.snapshot().length, 8);
    assert.equal(c.remoteAttachmentSources().length, 8);
    queued.context.fileAttachments = [
      { kind: "file", name: "资料.txt", size: 3, source: "a".repeat(64) },
      { kind: "folder", name: "素材", size: 4, source: "b".repeat(64) }
    ];
    const items = await h.attachmentsMod.attachmentsFromQueuedMessage(queued);
    c.setAttachments(items);
    assert.equal(c.snapshot().length, 10, "文件不占用八张图片名额");
    assert.equal(c.remoteAttachmentSources().length, 8);
    assert.deepEqual(Array.from(c.remoteFileSources()), ["a".repeat(64), "b".repeat(64)]);
    c.setAttachments(c.snapshot().filter(item => item.kind !== "remote-file"));
    assert.deepEqual(Array.from(c.remoteFileSources()), ["b".repeat(64)], "移除文件只改变文件保留集合");
    assert.equal(c.remoteAttachmentSources().length, 8);
  }
  // 真实触发文件选择 input.onchange、表单拖放 drop 与图片粘贴 handleImagePaste 三条入口，验证图片均真实进入 imagesPayload。
  c.clear();
  const sampleFile = name => Object.assign(new Blob([png], { type: "image/png" }), { name });
  assert.ok(h.fileInput && typeof h.fileInput.onchange === "function", "附件控制器应绑定文件选择器 input.onchange");
  h.fileInput.onchange({ target: { files: [sampleFile("picked.png")] } });
  while (c.isLoading()) await flush();
  assert.equal(c.imagesPayload().some(img => img.name === "picked.png"), true, "input.onchange 应将所选图片加入附件");

  const dropHandlers = h.formListeners.get("drop") || [];
  assert.ok(dropHandlers.length > 0, "附件控制器应向表单绑定 drop 事件");
  const dropped = sampleFile("dropped.png");
  let dropPrevented = 0;
  for (const fn of dropHandlers) {
    fn({
      dataTransfer: { files: [dropped], items: [{ kind: "file", getAsFile: () => dropped }] },
      preventDefault() { dropPrevented += 1; },
    });
  }
  while (c.isLoading()) await flush();
  assert.equal(dropPrevented, 1);
  assert.equal(c.imagesPayload().some(img => img.name === "dropped.png"), true, "表单 drop 应经 addTransferred 将图片加入附件");

  const pasted = sampleFile("pasted.png");
  let pastePrevented = 0;
  assert.equal(
    c.handleImagePaste({ clipboardData: { files: [pasted] }, preventDefault() { pastePrevented += 1; } }),
    true
  );
  while (c.isLoading()) await flush();
  assert.equal(pastePrevented, 1);
  assert.equal(c.imagesPayload().some(img => img.name === "pasted.png"), true, "handleImagePaste 应将粘贴图片加入附件");
});


async function mediaPreviewDismissHarness(width, height) {
  const rect = (left, top, w, h) => ({ left, top, width: w, height: h, right: left + w, bottom: top + h });
  const listeners = new Map(), events = [];
  let closes = 0, picture = rect((width - 200) / 2, (height - 100) / 2, 200, 100);
  const viewport = { getBoundingClientRect: () => rect(0, 0, width, height), closest: () => null };
  const media = { naturalWidth: 200, naturalHeight: 100, getBoundingClientRect: () => picture };
  const dialog = {
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: name => listeners.delete(name),
    close: () => closes++,
  };
  const loader = createHarnessModuleLoader({
    globals: {
      getComputedStyle: () => ({ objectFit: "contain" }),
    },
  });
  const attachmentsMod = await loader.importModule("attachments.js");
  const disposeBind = attachmentsMod.bindMediaPreviewDismiss(dialog, media, viewport);
  const fire = (type, x, y, options = {}) => {
    const event = {
      target: viewport, pointerId: 1, button: 0, isPrimary: true, clientX: x, clientY: y,
      preventDefault: () => events.push("preventDefault"), stopPropagation: () => events.push("stopPropagation"), ...options,
    };
    listeners.get(type)?.(event);
  };
  const tap = (x, y, options) => { fire("pointerdown", x, y, options); fire("pointerup", x, y, options); fire("click", x, y, options); };
  return {
    fire, tap, listeners, events,
    dispose: () => { disposeBind(); loader.dispose(); },
    closes: () => closes,
    picture: box => { picture = rect(...box); },
  };
}


test("PC/手机图片预览仅点击实际内容周围空白关闭，放大覆盖区域及按钮不误关", async () => {
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    const h = await mediaPreviewDismissHarness(width, height);
    try {
      h.tap(width / 2, height / 2);
      assert.equal(h.closes(), 0, "点击原始图片不关闭");
      h.tap(16, 16, { target: { closest: () => ({ tagName: "BUTTON" }) } });
      assert.equal(h.closes(), 0, "关闭以外的操作控件由自身处理");
      h.tap(16, 16);
      assert.equal(h.closes(), 1, "透明内容容器中的空白与遮罩均可关闭");
      assert.deepEqual(h.events, ["preventDefault", "stopPropagation"], "关闭时消费完整单击，避免穿透");
      const scaledWidth = Math.max(width, height) * 4;
      h.picture([-scaledWidth / 4, -scaledWidth / 8, scaledWidth, scaledWidth / 2]);
      h.tap(16, 16);
      assert.equal(h.closes(), 1, "图片放大覆盖了原空白区域，即使事件被视口捕获也不能关闭");
      h.dispose();
      assert.equal(h.listeners.size, 0);
    } finally {
      h.dispose();
    }
  }
});


test("PC/手机图片拖动、双指缩放和取消手势结束时不会关闭预览", async () => {
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    const h = await mediaPreviewDismissHarness(width, height);
    try {
      h.fire("pointerdown", width / 2, height / 2);
      h.fire("pointermove", 16, 16);
      h.fire("pointerup", 16, 16);
      h.fire("click", 16, 16);
      assert.equal(h.closes(), 0, "从图片拖动到空白不能关闭");
      h.fire("pointerdown", 16, 16);
      h.fire("pointermove", 30, 16);
      h.fire("pointermove", 16, 16);
      h.fire("pointerup", 16, 16);
      h.fire("click", 16, 16);
      assert.equal(h.closes(), 0, "拖动回到原处也不能视为单击");
      h.fire("pointerdown", 16, 16);
      h.fire("pointerdown", 30, 30, { pointerId: 2, isPrimary: false });
      h.fire("pointerup", 30, 30, { pointerId: 2, isPrimary: false });
      h.fire("pointerup", 16, 16);
      h.fire("click", 16, 16);
      assert.equal(h.closes(), 0, "双指手势不能被最后一个 click 关闭");
      h.fire("pointerdown", 16, 16);
      h.fire("pointercancel", 16, 16);
      h.fire("click", 16, 16);
      h.tap(16, 16, { button: 2 });
      assert.equal(h.closes(), 0, "取消及右键不能关闭");
      h.tap(16, 16);
      assert.equal(h.closes(), 1, "手势结束后下一次普通点击仍可关闭");
    } finally {
      h.dispose();
    }
  }
});


test("媒体 contain 留白按实际图像尺寸判断，按下或抬起落入图像均不关闭", async () => {
  const h = await mediaPreviewDismissHarness(400, 800);
  h.picture([0, 0, 400, 800]);
  h.tap(200, 400);
  assert.equal(h.closes(), 0);
  h.fire("pointerdown", 200, 16);
  h.picture([0, -400, 1600, 1600]);
  h.fire("pointerup", 200, 16);
  h.fire("click", 200, 16);
  assert.equal(h.closes(), 0, "按下后图片覆盖了空白也不能关闭");
  h.picture([0, 0, 400, 800]);
  h.tap(200, 16);
  assert.equal(h.closes(), 1, "contain 产生的上下留白可关闭");
});


// ---------------------------------------------------------------------------
// Cluster H：远程 Fast 模式与模型按钮锁定（真实 session-send-controller.js / model-catalog.js / options-state.js / composer-rules.js / thread-display.js / session-composer.js）
// ---------------------------------------------------------------------------
async function remoteFastHarness({ editingMessage = null, editingQueuedMessage = null } = {}) {
  const RealDate = globalThis.Date;
  const attributes = new Map(), reads = [], writes = [], notices = [], refreshes = [];
  const control = {
    disabled: true,
    hidden: true,
    title: "",
    setAttribute: (key, value) => attributes.set(key, String(value)),
    getAttribute: key => attributes.get(key) ?? null,
    removeAttribute: key => attributes.delete(key),
  };
  const h = {
    now: 1000,
    selectedId: "thread-fast-a",
    creating: false,
    selectionVersion: 1,
    fastModeVersion: 0,
    thread: null,
    model: "gpt-6.1-sol",
    instanceId: "codex:local",
    claude: false,
    readOnly: false,
    editingMessage,
    editingQueuedMessage,
    paneState: { sending: false, stopping: false },
    control,
    attributes,
    reads,
    writes,
    notices,
    refreshes,
    flush,
  };
  class FakeDate extends RealDate {
    constructor(...args) {
      super(...(args.length === 0 ? [h.now] : args));
    }
    static now() { return h.now; }
  }

  let paneRef = null;
  let coreStateMod = null;
  let optionsStateMod = null;
  let sendController = null;

  const loader = createHarnessModuleLoader({
    globals: {
      Date: FakeDate,
      document: { hidden: false, activeElement: null, querySelector: () => null, querySelectorAll: () => [] },
      window: { innerWidth: 1280, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
      matchMedia: () => ({ matches: false }),
    },
    mocks: {
      "channels.js": { validateRemoteReceipt: () => true },
      "skill-path.js": { isCommandSkillPath: () => false },
      "diagnostics.js": { recordDiagnostic: noop },
      "permissions.js": { permissionModeKnown: () => true },
      "platform.js": { isAndroidContainer: () => false },
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/dom.js": { $: sel => (sel === "#fast-button" ? control : null), element: makeEl },
      "ui/notice.js": { notice: message => notices.push(message) },
      "ui/tooltip.js": { composerTooltips: null },
      "core/lazy-page.js": { loadDeferredModule: async () => ({}) },
      "core/pane-registry.js": {
        getConversationPanesForThread: id => (paneRef && h.selectedId === id ? [paneRef] : []),
        getMainConversationPane: () => paneRef,
        getMainPaneComposer: () => null,
        notifySidePanesModelsUpdated: noop,
        readMainSessionState: () => ({
          selectedId: h.selectedId,
          creating: h.creating,
          selectionVersion: h.selectionVersion,
          fastModeVersion: h.fastModeVersion,
          thread: h.thread,
          turns: new Map(),
        }),
      },
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop, activate: asyncNoop },
        recoveryStore: { get: async () => null, put: asyncNoop, remove: asyncNoop, list: async () => [] },
        transcriptCache: { get: () => null, put: noop, remove: noop },
      },
      "core/util.js": { randomId: () => "fast-rid" },
      "features/api.js": {
        api: (path, payload) => {
          const result = deferred();
          reads.push({ path, payload, ...result });
          return result.promise;
        },
      },
      "features/composer/creation-state.js": { codexCreationDefaultsState: {}, creationProject: "project" },
      "features/composer/drafts.js": {
        deleteDraft: noop,
        failedInputRecoveries: new Map(),
        inputDraftEmpty: () => true,
        isNewDraftKey: () => false,
        matchingDraft: () => false,
        newDraftKey: () => "$new:project",
        persistQueuedEditDraft: noop,
        persistQueuedEdits: noop,
        persistSmallInputRecoveries: noop,
        queueAnchorDrafts: new Map(),
        recoveryGeneration: 0,
        rememberQueuedMessageEdit: noop,
        sameQueueInsertBeforeIds: () => true,
        scheduledMessageDrafts: new Map(),
        storeDraft: noop,
        storedDraft: () => null,
        submittedDrafts: new Map(),
      },
      "features/composer/file-mentions.js": {
        MAX_FILE_MENTIONS: 16,
        normalizeFileMentionEntry: v => v,
        sameFileMentionsList: () => true,
      },
      "features/composer/input-content.js": { composerInputContent: () => ({ text: "" }) },
      "features/composer/metrics.js": {
        contextUsage: () => null,
        normalizeComposerMetrics: () => null,
        tokenCount: formatTokenCount,
      },
      "features/composer/new-chat-settings.js": {
        codexCreationDefaultsKey: () => "",
        loadCodexCreationDefaults: async () => null,
        newAntigravityPermissionMode: () => "",
        newChatPreferenceScope: () => "",
        newClaudePermissionMode: () => "",
        newCodexPermissionMode: () => "",
        rememberedNewChatModel: () => null,
        rememberedNewChatSettings: () => ({}),
        selectCreatedThread: asyncNoop,
      },
      "features/composer/permissions.js": { loadInstancePermissionCatalog: asyncNoop },
      "features/composer/prompt-editor.js": {
        composerPrompt: v => String(v || "").trim(),
        focusPromptEditor: noop,
        promptPlainText: () => "",
        resizeEditorInput: noop,
        sameSkills: () => true,
        syncSelectedSkillsFromPrompt: noop,
        writePromptContent: noop,
      },
      "features/composer/prompt-optimization-state.js": {
        cancelPromptOptimizationForScope: noop,
        clampPromptOptimizationFileMentions: v => v,
        clampPromptOptimizationInlineQuotes: v => v,
        clampPromptOptimizationSkills: v => v,
        normalizePromptOptimizationText: v => v,
        promptOptimizationHosts: new Map(),
        promptOptimizationScopeKey: () => "",
        promptOptimizationSignature: () => "",
        promptOptimizations: new Map(),
        prunePromptOptimizations: noop,
        registerPromptOptimizationHost: () => noop,
      },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop, submitScheduledMessage: asyncNoop },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "" },
      "features/composer/send-state.js": { prepareClaudeProjectCreation: async () => null, sendSyncSatisfied: () => true },
      "features/composer/send-timing.js": { beginSendTiming: () => ({ finish: noop }) },
      "features/conversation/compaction.js": {
        compactContextForThread: asyncNoop,
        compactionInProgress: () => false,
        compactionLocked: () => false,
        compactionModelChoice: () => null,
        compactionQueueSendReason: () => "",
        currentCompaction: () => null,
      },
      "features/conversation/history-state.js": { clearThreadInlineError: noop, setThreadInlineError: noop },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => noop,
        captureReceiptOwner: payload => ({ payload }),
        receiptActivityForPayload: () => null,
        receiptActivityForThread: () => null,
        receiptInView: rec => Boolean(rec),
        receiptNotice: noop,
        receiptOwnerKey: () => "",
      },
      "features/conversation/receipt-registry.js": {
        receiptById: () => null,
        receiptForPayload: () => null,
        retryReceipt: asyncNoop,
      },
      "features/conversation/session-model.js": {
        evaluateQueueSnapshot: () => ({ decision: "ignore" }),
        isVersionedQueueSnapshot: () => false,
      },
      "features/conversation/stream-pacer.js": { flushStreamPacer: noop },
      "features/conversation/turn-error.js": { isRetryableTurnError: () => false },
      "features/goal/composer.js": { antigravityUnsupportedGoalControl: () => "", goalComposerReason: () => "" },
      "features/goal/composer-submission.js": { applyGoalComposerReceipt: noop },
      "features/goal/state.js": { goalComposerRecoveries: new Map() },
      "features/messages/item-presentation.js": { transcriptModelName: m => m || "" },
      "features/messages/message-edit.js": {
        get editingMessage() { return h.editingMessage; },
      },
      "features/messages/user-content.js": { messageCopyText: item => item?.text || "" },
      "features/queue/queue.js": { isQueuedSendResult: () => false },
      "features/queue/queued-edit.js": { submitQueuedMessageEdit: asyncNoop },
      "features/queue/sent-display.js": {
        confirmSendDisplay: noop,
        finishSendDisplay: noop,
        reconcileSentMessageDisplays: () => false,
        rememberSendDisplay: noop,
      },
      "features/queue/state.js": {
        get editingQueuedMessage() { return h.editingQueuedMessage; },
        getPaneEditingQueuedMessage: () => h.editingQueuedMessage,
        queuedEdits: new Map(),
      },
      "features/quotes/model.js": {
        MAX_INLINE_QUOTES: 8,
        isGoalSlashPrompt: () => false,
        normalizeInlineQuoteEntry: v => v,
        normalizeQuoteInput: v => v,
        sameInlineQuotesList: () => true,
        sameQuotesList: () => true,
      },
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: () => false,
        claudeCommandSupported: () => false,
      },
      "features/session/capabilities.js": {
        activeBackend: () => (h.claude ? "claude" : "codex"),
        antigravityThreadId: () => false,
        backendCapability: () => true,
        backendConnected: () => coreStateMod?.getConnected() ?? true,
        claudeNativeQueue: () => false,
        claudeThreadId: () => false,
        conversationBackend: v => v?.backend || "codex",
        isClaude: () => h.claude,
        normalizeRelatedView: () => null,
        privateInputScope: value => value?.device?.id || "",
        threadReadOnly: () => h.readOnly,
        validRelatedThreadId: id => typeof id === "string" && id.startsWith("thread-fast-"),
      },
      "features/session/instances.js": {
        activeInstanceId: () => h.instanceId,
        conversationInstanceId: () => h.instanceId,
        sessionInstanceEnabled: () => true,
      },
      "features/session/related-state.js": {
        relatedHistoryKey: "elvesRelatedSession",
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/settings/shared-state.js": { sharedSettingsState: { ready: true, settings: {} } },
      "features/sidebar/deletion-state.js": {
        threadDeleted: () => false,
        threadDeletionLocked: () => false,
      },
    },
  });

  const [
    loadedCoreState,
    actionsMod,
    pendingStateMod,
    loadedOptionsState,
    modelCatalogMod,
    threadCacheMod,
    threadDisplayMod,
    sendCtrlMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/composer/options-state.js"),
    loader.importModule("features/composer/model-catalog.js"),
    loader.importModule("features/session/thread-cache.js"),
    loader.importModule("features/session/thread-display.js"),
    loader.importModule("features/composer/session-send-controller.js"),
  ]);
  coreStateMod = loadedCoreState;
  optionsStateMod = loadedOptionsState;

  coreStateMod.setConnected(true);
  coreStateMod.setPageLeaving(false);
  coreStateMod.setNativeConnectionVersion(1);
  coreStateMod.setSession({
    device: { id: "fast-device" },
    capabilities: { fastMode: true, serviceFastMode: true },
    runtime: { revision: 1 },
  });

  actionsMod.registerActions({
    loadModels: async () => { refreshes.push("models"); },
    loadSidebar: asyncNoop,
    mutate: (action, payload) => {
      const result = deferred();
      writes.push({ action, payload, ...result });
      return result.promise;
    },
    resolvePending: asyncNoop,
    selectThread: asyncNoop,
    applyQueuedSendResult: noop,
  });

  optionsStateMod.setModelsScope("codex");
  optionsStateMod.setModelsLoadedAt(1000);
  optionsStateMod.setModelLoadError("");
  optionsStateMod.setSelectedDraftFast(false);
  optionsStateMod.setRemoteFastState(null);
  optionsStateMod.setRemoteFastWriting(null);
  optionsStateMod.setModels([
    { model: "gpt-6.1-sol", serviceTiers: [{ id: "priority" }] },
    { model: "gpt-6.1-other", serviceTiers: [{ id: "fast" }] },
    { model: "gpt-6.1-unsupported", serviceTiers: [] },
    { model: "gpt-6.1-denied", serviceTiers: [{ id: "priority" }], fastModeSupported: false },
    { model: "claude-opus", serviceTiers: [{ id: "priority" }] },
    { model: "sol-alias", serviceTiers: [{ id: "priority" }], fastModeSupported: true },
  ]);
  optionsStateMod.setModelDefaults({
    fastModeAvailability: { available: true },
    fastModeOwner: JSON.stringify(["fast-device", "codex:local", 1]),
  });

  paneRef = {
    id: "main",
    primaryMain: true,
    capabilities: { allowCreating: true, fixedThread: false },
    get state() {
      return {
        get thread() { return h.thread; },
        set thread(v) { h.thread = v; },
        get fastModeVersion() { return h.fastModeVersion; },
        set fastModeVersion(v) { h.fastModeVersion = v; },
      };
    },
    applyFastMode(enabled, { threadId, bumpVersion = true } = {}) {
      if (bumpVersion) h.fastModeVersion += 1;
      if (h.thread && (!threadId || h.thread.id === threadId)) {
        h.thread = { ...h.thread, fastMode: enabled };
      }
    },
    reloadThread: async () => { refreshes.push("thread"); },
    syncLiveStore: noop,
    isActiveThread: () => false,
    scheduleMessages: noop,
  };

  sendController = sendCtrlMod.createSessionSendController({
    pane: paneRef,
    capabilities: paneRef.capabilities,
    getThreadId: () => h.selectedId,
    isCreating: () => h.creating === true,
    getOwnerScope: () => coreStateMod.session?.device?.id || "",
    getDraftKey: () => h.selectedId || "$new:project",
    dom: {
      prompt: makeEl("textarea"),
      optimizeBtn: makeEl("button"),
      fastBtn: control,
      ownershipRetryBtn: makeEl("button"),
      ownershipReleaseBtn: makeEl("button"),
      permissionsBtn: makeEl("button"),
      projectSelect: makeEl("select"),
    },
    state: h.paneState,
    attachments: {
      isLoading: () => false,
      snapshot: () => [],
      clear: noop,
      imagesPayload: () => [],
      localInputsPayload: () => [],
      remoteAttachmentSources: () => [],
      remoteFileSources: () => [],
    },
    isDisposed: () => false,
    isScopeValid: () => true,
    isReadOnly: () => h.readOnly,
    activeThread: () => h.thread,
    activePaneBackend: () => (h.claude ? "claude" : "codex"),
    activePaneInstanceId: () => h.instanceId,
    effectiveModelId: () => h.model,
    effectiveEffort: () => "",
    canTakeFocus: () => false,
    updateComposer: () => sendController.updateFastButton(),
    renderPendingArea: noop,
    loadScheduledMessages: asyncNoop,
  });

  for (const id of ["thread-fast-a", "thread-fast-b"]) {
    threadDisplayMod.rememberThreadDisplay({ id, model: "gpt-6.1-sol", fastMode: false });
  }

  Object.assign(h, {
    coreStateMod,
    pendingStateMod,
    optionsStateMod,
    modelCatalogMod,
    threadCacheMod,
    threadDisplayMod,
    sendController,
    updateRemoteFast: () => sendController.updateFastButton(),
    toggleRemoteFast: () => sendController.toggleFast(),
    rememberThreadDisplay: v => threadDisplayMod.rememberThreadDisplay(v),
    currentThreadDisplay: () => threadCacheMod.currentThreadDisplay(),
    rememberRemoteFastPreference: (id, enabled) => modelCatalogMod.rememberRemoteFastPreference(id, enabled),
    reconcileRemoteFastPreference: (v, ver) => modelCatalogMod.reconcileRemoteFastPreference(v, ver),
    dispose: () => {
      sendController.dispose();
      loader.dispose();
    },
  });
  return h;
}


test("服务模式 Fast 明确声明独立能力后可在执行中直接提交开关，不中断任务", async () => {
  const h = await remoteFastHarness();
  delete h.coreStateMod.session.capabilities.serviceFastMode;

  h.thread = { id: h.selectedId, model: h.model, status: { type: "active" } };
  h.updateRemoteFast();
  assert.equal(h.control.hidden, true, "未声明独立 Fast 能力的服务保持隐藏");
  h.coreStateMod.session.capabilities.serviceFastMode = true;
  h.updateRemoteFast();
  assert.equal(h.control.hidden, false);
  assert.equal(h.control.disabled, false, "执行中不锁定未来轮次的 Fast 偏好");
  const operation = h.toggleRemoteFast();
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].action, "setFast");
  h.writes[0].resolve({ threadId: h.selectedId, model: h.model,
    supported: true, enabled: true, effectiveFrom: "nextTurn" });
  await operation;
  assert.equal(h.attributes.get("aria-pressed"), "true");
  assert.match(h.control.title, /本会话 Fast 已开启/);
  assert.equal(h.thread.status.type, "active");
});


test("消息编辑和队列草稿都可直接切换 Fast，实际提交和回执待确认仍锁定", async () => {
  for (const kind of ["message", "queue"]) {
    const h = await remoteFastHarness(
      kind === "queue"
        ? { editingQueuedMessage: { state: "editing" } }
        : { editingMessage: { state: "editing" } },
    );
    try {
      h.coreStateMod.session.capabilities.serviceFastMode = true;
      h.thread = { id: h.selectedId, model: h.model, status: { type: "active" } };
      h.updateRemoteFast();
      assert.equal(h.control.disabled, false, `${kind} 编辑标记不能禁用 Fast`);
      const saved = h.toggleRemoteFast();
      assert.equal(h.writes.length, 1);
      h.writes[0].resolve({ threadId: h.selectedId, model: h.model, supported: true, enabled: true });
      await saved;
      for (const patch of [{ busy: true }, { pending: { action: "editQueued" } }, { connected: false }]) {
        h.paneState.sending = Boolean(patch.busy);
        h.pendingStateMod.setPending(patch.pending ?? null);
        h.coreStateMod.setConnected(patch.connected !== false);
        h.updateRemoteFast();
        assert.equal(h.control.disabled, true);
      }
    } finally {
      h.dispose();
    }
  }
});


test("模型按钮允许编辑消息及队列草稿时选择，仅在编辑提交或回执待确认时锁定", async () => {
  for (const kind of ["none", "message", "queue", "side", "side-queue"]) {
    const isSide = kind.startsWith("side");
    let busySending = false;
    let curEditingMsg = kind === "message" ? { threadId: "t1" } : null;
    let curEditingQueued = ["queue", "side-queue"].includes(kind) ? { state: "editing", threadId: "t1", message: { id: "q1" } } : null;
    const body = makeEl("body");
    const doc = {
      hidden: false,
      body,
      documentElement: makeEl("html"),
      activeElement: body,
      createElement: makeEl,
      createTextNode: t => ({ nodeType: 3, textContent: String(t) }),
      querySelector: sel => body.querySelector(sel),
      querySelectorAll: sel => body.querySelectorAll(sel),
      addEventListener: noop,
      removeEventListener: noop,
    };
    const loader = createHarnessModuleLoader({
      globals: {
        document: doc,
        window: { innerWidth: 1280, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
        navigator: { userAgent: "", maxTouchPoints: 0 },
        matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
        ResizeObserver: class { observe() {} disconnect() {} },
        requestAnimationFrame: fn => { fn(); return 1; },
        cancelAnimationFrame: noop,
      },
      mocks: {
        "attachments.js": {
          createComposerAttachmentsController: () => ({
            root: makeEl("div"),
            isLoading: () => false,
            hasAttachments: () => false,
            snapshot: () => [],
            imagesPayload: () => [],
            localInputsPayload: () => [],
            remoteAttachmentSources: () => [],
            remoteFileSources: () => [],
            canInlineStagedImages: () => false,
            isConvertingStagedImages: () => false,
            stagedImageConversionNote: () => "",
            setDisabled: noop,
            setLocked: noop,
            setAttachments: noop,
            clear: noop,
            dispose: noop,
          }),
        },
        "background-tasks.js": {
          normalizeBackgroundTasks: () => [],
          withBackgroundTaskPlaceholder: text => text,
        },
        "channels.js": { validateRemoteReceipt: () => true },
        "diagnostics.js": { recordDiagnostic: noop },
        "permissions.js": { permissionLabel: () => "", permissionModeKnown: () => true, permissionOptions: () => [] },
        "platform.js": { isAndroidContainer: () => false },
        "ui/button.js": {
          createButton: ({ label, className }) => makeEl("button", className, label),
          setButtonLoading: noop,
        },
        "ui/dom.js": { $: () => null, button: makeEl, element: makeEl },
        "ui/icons.js": { icon: name => makeEl("span", `ui-icon ${name}`) },
        "ui/notice.js": { notice: noop },
        "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, togglePopup: noop },
        "ui/select.js": { createSelectComponent: () => ({}), setSelectOptions: noop, setSelectValue: noop },
        "ui/tooltip.js": { composerTooltips: null, registerTooltip: noop },
        "core/pane-registry.js": {
          getMainConversationPane: () => null,
          getMainPaneRef: () => null,
          readMainComposerState: () => ({ selectedModel: "", selectedEffort: "" }),
          readMainSessionState: () => ({ selectedId: "t1", creating: false, thread: { id: "t1" }, turns: new Map() }),
        },
        "core/stores.js": { readCache: { get: async () => null, put: asyncNoop }, recoveryStore: { get: async () => null } },
        "features/api.js": { api: async () => ({ ok: true }) },
        "features/approval-state.js": { blockingRequestState: () => ({ requests: [] }) },
        "features/composer/creation-state.js": {
          creationBackend: "codex",
          creationInstanceId: "codex:local",
          creationProject: "p1",
          newChatProjectOptions: () => [],
        },
        "features/composer/drafts.js": { storedDraft: () => null },
        "features/composer/file-mentions.js": {
          MAX_FILE_MENTIONS: 16,
          normalizeFileMentionEntry: v => v,
          sameFileMentionsList: () => true,
        },
        "features/composer/metrics.js": {
          mountContextUsageFor: noop,
          updateContextUsageFor: noop,
          updateContextUsage: noop,
        },
        "features/composer/model-catalog.js": {
          claudePendingSetting: () => null,
          modelContextKey: () => "codex",
          modelForId: () => null,
          readModelCatalogForInstance: () => ({ models: [], defaults: {}, loadedAt: 1, error: "", promise: null }),
          syncBackendModels: noop,
        },
        "features/composer/new-chat-settings.js": {
          codexCreationDefaults: () => null,
          newAntigravityPermissionMode: () => "",
          newClaudePermissionMode: () => "",
          newCodexPermissionMode: () => "",
          rememberedNewChatModel: () => null,
          rememberedNewChatSettings: () => ({}),
        },
        "features/composer/options-state.js": {
          draftPermissionBackends: new Map(),
          draftPermissionChoices: new Map(),
          instancePermissionCatalogs: new Map(),
          modelDefaults: {},
          modelLoadError: "",
          models: [],
          modelsLoadedAt: 1,
          modelsPromise: null,
          modelsScope: "codex",
          permissionSelections: new Map(),
          permissionWrites: new Map(),
          remoteFastState: null,
          selectedDraftFast: false,
        },
        "features/composer/permissions.js": {
          composerPermissionOptions: () => [],
          loadInstancePermissionCatalog: asyncNoop,
          syncComposerPermissionsFor: noop,
        },
        "features/composer/prompt-editor.js": {
          clearPromptEditor: noop,
          composerPrompt: () => "",
          focusPromptEditor: noop,
          pastePromptCodexSkills: noop,
          pastePromptInlineMentions: noop,
          promptPlainText: () => "",
          registerPromptEditorHandlers: noop,
          resizeEditorInput: noop,
          sameSkills: () => true,
          serializeComposerPromptParts: () => ({ prompt: "", skills: [], fileMentions: [], inlineQuotesWithRanges: [] }),
          syncPromptContent: noop,
          writePromptContent: noop,
        },
        "features/composer/prompt-pm.js": { getPromptPmView: () => null },
        "features/composer/prompt-optimization-state.js": {
          promptOptimizations: new Map(),
          promptOptimizationScopeKey: () => "",
        },
        "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
        "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "", setSelectedScheduledAt: noop },
        "features/composer/selected-skills.js": { removeAdjacentPromptToken: noop, renderSelectedSkills: noop },
        "features/composer/session-aux-controller.js": {
          createSessionAuxController: () => new Proxy({}, { get: () => noop }),
        },
        "features/composer/session-menu-controller.js": {
          createSessionMenuController: () => new Proxy({}, { get: () => noop }),
        },
        "features/composer/session-send-controller.js": {
          createSessionSendController: () => new Proxy({
            draftSnapshot: () => ({ text: "", skills: [], attachments: [], quotes: [] }),
            currentPendingReceipt: () => null,
            hasPendingReceipt: () => false,
            isReceiptSending: () => false,
            goalComposerReason: () => "",
            evaluateActionGuards: () => ({}),
            isFastWriting: () => false,
            canRetryFailedTurn: () => false,
            isRetryingTurn: () => false,
          }, { get: (t, p) => (p in t ? t[p] : noop) }),
        },
        "features/conversation/compaction.js": {
          compactionInProgress: () => false,
          compactionLocked: () => false,
          compactionQueueSendReason: () => "",
        },
        "features/conversation/pending-state.js": { pending: null },
        "features/conversation/receipt-context.js": {
          receiptActivityForPayload: () => null,
          receiptActivityForThread: () => null,
        },
        "features/goal/composer.js": { goalComposerPlaceholder: "", goalComposerReason: () => "" },
        "features/messages/message-edit.js": {
          get editingMessage() { return curEditingMsg; },
          queuedEditSubmittingAction: () => "",
        },
        "features/queue/queued-edit.js": {
          maybeEditLastQueuedMessageFromKeydown: () => false,
          queuedEditHasOriginalImages: () => false,
        },
        "features/queue/state.js": {
          get editingQueuedMessage() { return curEditingQueued; },
          getPaneEditingQueuedMessage: () => curEditingQueued,
          queuedActionBusy: new Set(),
        },
        "features/quotes/render.js": {
          closeQuotePreviewPopover: noop,
          renderComposerQuotes: noop,
          renderComposerQuotesBar: noop,
        },
        "features/session/action-capabilities.js": {
          antigravityCommandSupported: () => false,
          claudeCommandSupported: () => false,
        },
        "features/session/capabilities.js": {
          backendCapability: () => true,
          backendConnected: () => true,
          claudeNativeQueue: () => false,
          privateInputScope: () => "scope",
          threadReadOnly: () => false,
          threadReadOnlyMessage: () => "",
        },
        "features/session/connection-state.js": {
          composerDiagnosticState: "",
          recordRuntimeDiagnostic: noop,
          setComposerDiagnosticState: noop,
          stream: { readyState: 1 },
        },
        "features/session/instances.js": {
          activeInstanceId: () => "codex:local",
          sessionInstanceEnabled: () => true,
        },
        "features/session/related-state.js": {
          relatedSessionView: null,
          relatedThreadViews: new Map(),
        },
        "features/session/thread-cache.js": { currentThreadDisplay: () => null },
        "features/settings/shared-state.js": {
          sharedSettingsState: { ready: true, settings: {} },
          subscribeSharedSettings: () => noop,
        },
        "features/sidebar/deletion-state.js": { threadDeletionLocked: () => false },
      },
    });
    try {
      const [coreStateMod, actionsMod, composerMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/composer/session-composer.js"),
      ]);
      coreStateMod.setConnected(true);
      coreStateMod.setBusy(false);
      coreStateMod.setStopping(false);
      coreStateMod.setSession({ device: { id: "dev-model" }, capabilities: {} });
      actionsMod.registerActions({ loadModels: asyncNoop });

      const threadObj = {
        id: "t1",
        backend: "codex",
        instanceId: "codex:local",
        status: { type: "active" },
        ...(isSide ? { serviceSide: true, ephemeral: true } : {}),
      };
      const pane = {
        id: isSide ? "side-pane" : "main-pane",
        mode: isSide ? "side" : "main",
        primaryMain: !isSide,
        disposed: false,
        visible: true,
        root: makeEl("div", "conversation-pane"),
        threadId: "t1",
        state: {
          selectedId: "t1",
          threadId: "t1",
          thread: threadObj,
          turns: new Map(),
          creating: false,
          selectionVersion: 1,
        },
        capabilities: {
          allowCreating: false,
          allowEdit: !isSide,
          fixedThread: isSide,
          writable: true,
          queuedEdit: true,
          recordDiagnostics: false,
        },
        isDisposed: () => false,
        isActiveThread: () => true,
        isReadOnly: () => false,
        activeBackend: () => "codex",
        activeInstanceId: () => "codex:local",
        stopGeneration: asyncNoop,
        syncTabState: noop,
        updateScrollControl: noop,
      };
      const composer = composerMod.createSessionComposer(pane, pane.capabilities, { deferInitialUpdate: true });
      composer.updateComposer();
      assert.equal(composer.refs.modelBtn.disabled, false, `${kind} 状态仍可选择后续模型`);
      if (["message", "queue", "side-queue"].includes(kind)) {
        busySending = true;
        composer.state.sending = busySending;
        coreStateMod.setBusy(busySending);
        composer.updateComposer();
        assert.equal(composer.refs.modelBtn.disabled, true);
        busySending = false;
        composer.state.sending = false;
        coreStateMod.setBusy(false);
      }
      composer.dispose();
    } finally {
      loader.dispose();
    }
  }
});


test("API 服务模式按实际 GPT 模型开放 Fast，缺失档位或旧否定标记不拦截，别名不向非 GPT 泄漏", async () => {
  const h = await remoteFastHarness();
  h.coreStateMod.session.capabilities.serviceFastMode = true;
  const allowed = [
    { model: "gpt-6.1-sol" },
    { model: "gpt-6.1-without-tiers", serviceTiers: [] },
    { model: "gpt-6.1-old-denial", serviceTiers: [], fastModeSupported: false },
    { model: "sol-alias", requestModel: "openai/GPT-6.1-sol", serviceTiers: [] },
    { model: "sol-visible-name", id: "gpt-6.1-catalog-id", requestModel: "gpt-6.1-sol" },
  ];
  const denied = [
    { model: "gpt-6.1-claude-alias", requestModel: "claude-opus", fastModeSupported: true },
    { model: "unknown-alias", fastModeSupported: true, serviceTiers: [{ id: "priority" }] },
    { model: "claude-opus", serviceTiers: [{ id: "priority" }] },
  ];
  h.optionsStateMod.setModels([...allowed, ...denied]);
  h.optionsStateMod.modelDefaults.fastModelAliases = {
    "API别名": "gpt-6.1-sol", "gpt-6.1-missing-alias": "claude-opus",
  };
  for (const model of allowed) {
    h.model = model.model;
    h.updateRemoteFast();
    assert.equal(h.control.hidden, false);
    assert.equal(h.control.disabled, false, model.model);
    assert.equal(h.attributes.get("aria-pressed"), "false");
  }
  for (const name of ["gpt-6.1-catalog-id", "gpt-6.1-unlisted", "API别名"]) {
    h.model = name;
    h.updateRemoteFast();
    assert.equal(h.control.disabled, false, "目录 ID、实际 GPT 名称和显式 GPT 别名均可使用");
  }
  h.rememberRemoteFastPreference(h.selectedId, true);
  for (const name of [...denied.map(model => model.model), "gpt-6.1-missing-alias"]) {
    h.model = name;
    h.updateRemoteFast();
    assert.equal(h.optionsStateMod.remoteFastState.supported, false, name);
    assert.equal(h.control.hidden, true, "实际请求模型不支持时，即使保存过 Fast 偏好也隐藏按钮");
    assert.equal(h.attributes.get("aria-pressed"), "false");
    assert.match(h.control.title, /不是 GPT/);
  }
  h.model = allowed[0].model;
  h.optionsStateMod.modelDefaults.fastModeAvailability = { available: false, reason: "管理员关闭 Fast" };
  h.rememberRemoteFastPreference(h.selectedId, false);
  h.updateRemoteFast();
  assert.equal(h.control.disabled, true);
  assert.match(h.control.title, /管理员/);
});


test("服务模式 Fast 被管理员禁用后仍可关闭旧偏好，不能再次开启", async () => {
  const h = await remoteFastHarness();
  h.coreStateMod.session.capabilities.serviceFastMode = true;
  h.rememberRemoteFastPreference(h.selectedId, true);
  h.optionsStateMod.modelDefaults.fastModeAvailability = { available: false, reason: "管理员关闭 Fast" };
  h.updateRemoteFast();
  assert.equal(h.optionsStateMod.remoteFastState.supported, false);
  assert.equal(h.control.disabled, false);
  assert.match(h.control.title, /点击关闭本会话 Fast/);
  const operation = h.toggleRemoteFast();
  assert.equal(h.writes[0].payload.enabled, false, "只允许清除已保存偏好");
  h.writes[0].resolve({ threadId: h.selectedId, model: h.model, supported: true, enabled: false });
  await operation;
  assert.equal(h.control.disabled, true);
  await h.toggleRemoteFast();
  assert.equal(h.writes.length, 1);
});


test("远程 Fast 只在保存确认后点亮，防止连点且迟到写入不改变新会话", async () => {
  const h = await remoteFastHarness();
  h.updateRemoteFast();
  const first = h.toggleRemoteFast();
  await h.toggleRemoteFast();
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].action, "setFast");
  assert.equal(h.writes[0].payload.threadId, "thread-fast-a");
  assert.equal(h.writes[0].payload.enabled, true);
  assert.equal(h.attributes.get("aria-pressed"), "false", "请求开始不能冒充保存成功");
  assert.equal(h.control.disabled, true);
  h.selectedId = "thread-fast-b"; ++h.selectionVersion; h.updateRemoteFast();
  h.writes[0].resolve({ threadId: "thread-fast-a", model: "gpt-6.1-sol", supported: true, enabled: true });
  await first;
  assert.equal(h.attributes.get("aria-pressed"), "false");
  assert.equal(h.control.disabled, false);
  const second = h.toggleRemoteFast();
  h.writes[1].resolve({ threadId: "thread-fast-b", model: "gpt-6.1-sol", supported: true, enabled: true });
  await second;
  assert.equal(h.attributes.get("aria-pressed"), "true");
  h.readOnly = true; h.updateRemoteFast();
  assert.equal(h.control.disabled, true);
  assert.equal(h.reads.length, 0);
});


test("远程新会话 Fast 默认关闭，草稿开关不修改其他原生会话或提前提交", async () => {
  const h = await remoteFastHarness();
  h.rememberRemoteFastPreference("thread-fast-a", true);
  h.selectedId = null; h.creating = true; h.updateRemoteFast();
  assert.equal(h.attributes.get("aria-pressed"), "false", "旧会话状态不能开启新草稿");
  await h.toggleRemoteFast();
  assert.equal(h.attributes.get("aria-pressed"), "true");
  assert.equal(h.optionsStateMod.selectedDraftFast, true);
  assert.equal(h.writes.length, 0);
  await h.toggleRemoteFast();
  assert.equal(h.attributes.get("aria-pressed"), "false");
  assert.equal(h.reads.length, 0);
});


test("Fast 随原有会话展示复用，A→B→A 和新草稿均不重复读取模型能力", async () => {
  const h = await remoteFastHarness();
  h.rememberRemoteFastPreference("thread-fast-a", true);
  h.updateRemoteFast();
  h.selectedId = "thread-fast-b"; ++h.selectionVersion; h.updateRemoteFast();
  h.selectedId = "thread-fast-a"; ++h.selectionVersion;
  h.optionsStateMod.setRemoteFastState(null); h.updateRemoteFast();
  assert.equal(h.reads.length, 0);
  assert.equal(h.attributes.get("aria-pressed"), "true");
  h.selectedId = null; h.creating = true; ++h.selectionVersion; h.updateRemoteFast();
  assert.equal(h.reads.length, 0);
  assert.equal(h.attributes.get("aria-pressed"), "false");
});


test("Fast 换模型只读取同一目录，非支持模型不能改写真实会话开关", async () => {
  const h = await remoteFastHarness();
  h.rememberRemoteFastPreference("thread-fast-a", true);
  h.updateRemoteFast();
  // 当前服务按真实 GPT 身份开放 Fast；不支持场景使用非 GPT，不能再用“缺少档位的 GPT”代替。
  h.model = "claude-opus"; h.updateRemoteFast();
  assert.equal(h.attributes.get("aria-pressed"), "false");
  h.model = "gpt-6.1-sol"; h.updateRemoteFast();
  assert.equal(h.attributes.get("aria-pressed"), "true");
  h.model = "gpt-6.1-other"; h.updateRemoteFast();
  const save = h.toggleRemoteFast();
  h.writes[0].resolve({ threadId: h.selectedId, model: "gpt-6.1-other", supported: true, enabled: false });
  await save;
  h.model = "gpt-6.1-sol"; h.updateRemoteFast();
  assert.equal(h.attributes.get("aria-pressed"), "false", "同一会话切回旧模型也使用最新关闭状态");
  assert.equal(h.reads.length, 0);
});


test("Fast 不支持模型隐藏按钮且不能触发隐藏操作，切回后恢复会话及草稿偏好", async () => {
  const h = await remoteFastHarness();
  h.rememberRemoteFastPreference(h.selectedId, true);
  h.updateRemoteFast();
  assert.equal(h.control.hidden, false);
  assert.equal(h.attributes.get("aria-pressed"), "true");
  h.model = "claude-opus"; h.updateRemoteFast();
  assert.equal(h.control.hidden, true);
  await h.toggleRemoteFast();
  assert.equal(h.writes.length, 0, "隐藏按钮不能借用清除旧偏好的能力提交操作");
  h.model = "gpt-6.1-sol"; h.updateRemoteFast();
  assert.equal(h.control.hidden, false);
  assert.equal(h.attributes.get("aria-pressed"), "true", "隐藏不改写当前会话保存的 Fast 偏好");
  h.creating = true; h.selectedId = null; h.optionsStateMod.setSelectedDraftFast(true);
  h.model = "claude-opus"; h.updateRemoteFast();
  assert.equal(h.control.hidden, true);
  await h.toggleRemoteFast();
  assert.equal(h.optionsStateMod.selectedDraftFast, true);
  h.model = "gpt-6.1-sol"; h.updateRemoteFast();
  assert.equal(h.control.hidden, false);
  assert.equal(h.attributes.get("aria-pressed"), "true", "草稿切回支持模型后恢复原选择");
  assert.equal(h.reads.length, 0);
  assert.equal(h.writes.length, 0);
});


test("Fast 复用目录的有效期，不另设更短的 TTL；会话详情未到时不猜测开关", async () => {
  const h = await remoteFastHarness();
  h.rememberRemoteFastPreference("thread-fast-a", true);
  h.updateRemoteFast();
  h.now += 300001; h.updateRemoteFast();
  assert.equal(h.reads.length, 0);
  assert.equal(h.control.disabled, false);
  assert.equal(h.attributes.get("aria-pressed"), "true");
  assert.equal(h.attributes.get("aria-busy"), "false");
  assert.doesNotMatch(h.control.title, /正在读取/);
  h.selectedId = "thread-fast-new"; h.updateRemoteFast();
  assert.equal(h.control.disabled, true); assert.match(h.control.title, /正在读取会话设置/);
  h.rememberThreadDisplay({ id: h.selectedId, fastMode: false });
  h.updateRemoteFast();
  assert.equal(h.control.disabled, false);
  assert.equal(h.reads.length, 0);
});


test("Fast 保存中切走再切回仍等待同一写入，成功后更新会话详情", async () => {
  const h = await remoteFastHarness();
  h.updateRemoteFast();
  const operation = h.toggleRemoteFast();
  h.selectedId = "thread-fast-b"; ++h.selectionVersion; h.updateRemoteFast();
  assert.equal(h.control.disabled, false);
  h.selectedId = "thread-fast-a"; ++h.selectionVersion; h.optionsStateMod.setRemoteFastState(null);
  h.updateRemoteFast();
  assert.equal(h.control.disabled, true);
  assert.match(h.control.title, /正在保存/);
  assert.equal(h.reads.length, 0);
  h.writes[0].resolve({ threadId: "thread-fast-a", model: "gpt-6.1-sol", supported: true, enabled: true });
  await operation;
  assert.equal(h.control.disabled, false);
  assert.equal(h.attributes.get("aria-pressed"), "true");
  assert.equal(h.reads.length, 0);
  assert.equal(h.currentThreadDisplay().fastMode, true);
});


test("Fast 目录不跨授权、实例或运行模式，迟到保存也不能串用", async () => {
  for (const change of ["device", "runtime", "instance"]) {
    const h = await remoteFastHarness();
    try {
      h.updateRemoteFast();
      const operation = h.toggleRemoteFast();
      if (change === "device") h.coreStateMod.session.device.id = "other-device";
      else if (change === "runtime") h.coreStateMod.setNativeConnectionVersion(h.coreStateMod.getNativeConnectionVersion() + 1);
      else h.instanceId = "codex:wsl:test";
      h.updateRemoteFast();
      assert.equal(h.control.disabled, true);
      h.writes[0].resolve({ threadId: "thread-fast-a", model: "gpt-6.1-sol", supported: true, enabled: true });
      await operation;
      assert.equal(h.control.disabled, true);
      assert.equal(h.reads.length, 0);
    } finally {
      h.dispose();
    }
  }
  const h = await remoteFastHarness();
  h.updateRemoteFast();
  const readVersion = h.fastModeVersion;
  const operation = h.toggleRemoteFast();
  h.writes[0].resolve({ threadId: h.selectedId, model: "gpt-6.1-sol", supported: true, enabled: true });
  await operation;
  const delayed = h.reconcileRemoteFastPreference({ id: h.selectedId, fastMode: false }, readVersion);
  h.rememberThreadDisplay(delayed); h.updateRemoteFast();
  assert.equal(h.attributes.get("aria-pressed"), "true");
  h.updateRemoteFast();
  assert.equal(h.control.hidden, false, "同一实例支持的模型继续显示已确认 Fast 的关闭入口");
});


test("Fast 保存失败保留已确认开关，通过原模型目录和会话详情核对", async () => {
  const h = await remoteFastHarness();
  h.updateRemoteFast();
  const operation = h.toggleRemoteFast();
  h.writes[0].reject(new Error("管理员已关闭 Fast"));
  await operation; await h.flush();
  assert.equal(h.attributes.get("aria-pressed"), "false");
  assert.deepEqual(h.refreshes, ["models", "thread"]);
  assert.deepEqual(h.notices, ["管理员已关闭 Fast"]);
  assert.equal(h.reads.length, 0);
});


// ---------------------------------------------------------------------------
// Cluster I：Claude 完整历史同步（真实单源主面板管线）
// ---------------------------------------------------------------------------
test("Claude 完整历史同步移除旧摘要轮次，迟到的历史响应不能复活摘要", async () => {
  const id = "claude-00000000-0000-4000-8000-000000000001";
  const summary = { id: "compact", _nativeUserId: "summary-native", items: [{ id: "summary-item" }] };
  const initialTurns = new Map([
    [summary.id, summary],
    ["real", { id: "real", _nativeUserId: "native-real", items: [] }],
    ["pending", { id: "pending", items: [] }],
  ]);
  let respond;
  let paneState = null;

  const loader = createHarnessModuleLoader({
    globals: {
      document: {
        hidden: false,
        documentElement: makeEl("html"),
        body: makeEl("body"),
        createElement: makeEl,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: noop,
        removeEventListener: noop,
      },
      window: { innerWidth: 1280, innerHeight: 800, dispatchEvent: noop, addEventListener: noop, removeEventListener: noop },
      EventSource: { OPEN: 1, CONNECTING: 0, CLOSED: 2 },
    },
    mocks: {
      "channels.js": { handleRemoteChannelEvent: () => false },
      "diagnostics.js": { recordDiagnostic: noop },
      "markdown.js": {},
      "pwa.js": { pwaInstalled: () => false },
      "ui/dom.js": { $: () => null, element: makeEl },
      "ui/notice.js": { notice: message => assert.fail(message) },
      "core/stores.js": {
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        transcriptCache: { get: () => null, put: noop, remove: noop, clear: noop },
      },
      "features/api.js": {
        api: () => new Promise(resolvePromise => { respond = resolvePromise; }),
      },
      "features/approval-requests.js": {
        applyBlockingRequestsSnapshot: noop,
        invalidateBlockingRequests: noop,
        mergeBlockingRequestsRead: noop,
        replaceAsyncQuestions: noop,
        replaceBlockingRequests: noop,
        syncAsyncQuestionsInBlockingState: noop,
      },
      "features/approval-state.js": {
        blockingRequestState: () => ({ generation: 0, requests: [] }),
      },
      "features/composer/metrics.js": { updateContextUsage: noop },
      "features/composer/model-catalog.js": {
        reconcileRemoteFastPreference: v => v,
        rememberRemoteFastPreference: noop,
      },
      "features/composer/options-state.js": { rememberPermissionSelection: noop },
      "features/composer/prompt-editor.js": { focusPromptEditor: noop },
      "features/composer/prompt-pm.js": { getPromptPmView: () => null },
      "features/composer/scheduled-message.js": {
        reloadScheduledMessages: asyncNoop,
        retireScheduledMessageRead: noop,
      },
      "features/composer/send-state.js": { sending: null },
      "features/composer/skills.js": { refreshSkillCatalog: asyncNoop },
      "features/conversation/compaction.js": {
        checkPendingCompactionReceipt: noop,
        currentCompaction: () => null,
        normalizeCompaction: v => v,
        receiveCompactionLifecycle: noop,
        reconcileCompaction: noop,
      },
      "features/conversation/event-sync.js": {
        pendingOpenReadVersion: null,
        pendingPassiveReadThreadId: null,
        scheduleReload: noop,
        scheduleSidebarRefresh: noop,
        setPendingOpenReadVersion: noop,
        setPendingPassiveReadThreadId: noop,
      },
      "features/conversation/pending-state.js": { acceptedSendItem: () => null, pending: null },
      "features/conversation/receipt-context.js": { receiptActivityForThread: () => null },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/selection.js": { clearMissingThreadSelection: asyncNoop },
      "features/conversation/stream-pacer.js": {
        clearStreamPacer: noop,
        flushStreamPacer: noop,
        seedStreamPacerFromTurns: noop,
      },
      "features/conversation/transcript-events.js": {
        enrichTurnTranscriptEvents: value => value,
        mergeTranscriptEventEntry: () => false,
        mergeTranscriptEvents: noop,
        refreshTranscriptEvents: noop,
        replaceTranscriptEvents: noop,
      },
      "features/conversation/transcript.js": {
        cancelPendingTranscriptPersist: noop,
        rememberTranscript: noop,
      },
      "features/messages/message-edit.js": {
        applyAcceptedMessageEdit: () => null,
        applyAgyOnboardingFailure: () => false,
        applyMessageEditProgress: noop,
        clearCompletedLocalEditReverts: noop,
        consumeLocalEditRevertEcho: () => false,
        editingMessage: null,
        isLocalMessageEditInFlight: () => false,
        noteLocalEditReverted: noop,
        prepareHistoryPageEditHandoff: () => null,
        setEditingMessage: noop,
      },
      "features/messages/subagents.js": { isSubagentItem: () => false },
      "features/messages/user-content.js": {
        markVisibleThreadRead: asyncNoop,
        textContent: item => item?.text || "",
      },
      "features/queue/queue.js": {
        applyQueueRead: noop,
        applyQueueSnapshot: noop,
        confirmQueuedSteerDisplay: noop,
        reloadQueue: asyncNoop,
      },
      "features/queue/sent-display.js": {
        clearSentMessageDisplays: noop,
        legacySentDisplayTurn: () => false,
        reconcileConfirmedInputOrder: () => false,
        reconcileSentMessageDisplays: () => false,
      },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        syncEditableMessageMetadata: noop,
      },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false,
        backendAvailable: () => true,
        claudeThreadId: tid => String(tid || "").startsWith("claude-"),
        isActiveThread: () => false,
        isMissingThreadError: () => false,
        normalizeRelatedView: v => v || null,
        privateInputScope: () => "scope",
        sideThreadsEnabled: () => true,
        subagentsEnabled: () => true,
      },
      "features/session/connection-state.js": {
        foregroundReadGeneration: 0,
        recoveryErrorSilenceDepth: 0,
        stream: { readyState: 1 },
        withRecoveryErrorSilence: async run => run(),
      },
      "features/session/connection.js": {
        refreshConnectedSession: asyncNoop,
        setConnection: noop,
      },
      "features/session/related-state.js": {
        relatedMenuTimer: null,
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        setRelatedMenuTimer: noop,
      },
      "features/session/related.js": {
        applyRelatedThreadMetadata: noop,
        retireNativeSideThreads: noop,
        sideThreadExpired: () => false,
      },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => paneState?.thread ?? null,
        discardPersistentThreadDisplay: noop,
        readScope: "scope",
        threadDisplayKey: tid => tid,
        threadDisplays: new Map(),
        threadEphemeralState: () => false,
      },
      "features/session/thread-display.js": {
        rememberBackgroundThreadDisplay: noop,
        rememberThreadDisplay: noop,
      },
      "features/settings/shared-state.js": { receiveSharedSettings: noop },
      "features/shell-state.js": {
        sessionMenu: { observeTaskEvent: noop, invalidate: noop },
        sessionTools: { workspaceChanged: noop },
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/list-state.js": {
        applySidebarThreadOutcome: () => false,
        applySidebarThreadQueue: () => false,
        applySidebarThreadReadState: () => false,
        applySidebarThreadStarted: () => false,
        applySidebarThreadStatus: () => false,
        applySidebarThreadTitle: () => false,
        sidebarDeferredReadRefreshIds: new Set(),
        sidebarPriorityRefreshSuppressions: new Map(),
        sidebarReadRefreshSuppressions: new Set(),
      },
      "features/sidebar/thread-deletion.js": { applyThreadDeletion: noop },
    },
  });

  const [
    coreStateMod,
    actionsMod,
    paneRegMod,
    sessionModelMod,
    historyMod,
    historyStateMod,
    sessionReaderMod,
    eventsMod,
    windowedTranscriptMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("core/pane-registry.js"),
    loader.importModule("features/conversation/session-model.js"),
    loader.importModule("features/conversation/history.js"),
    loader.importModule("features/conversation/history-state.js"),
    loader.importModule("features/conversation/session-reader.js"),
    loader.importModule("features/conversation/events.js"),
    loader.importModule("features/conversation/windowed-transcript.js"),
  ]);
  const windowController = windowedTranscriptMod.createWindowedTranscriptController();

  paneState = {
    threadId: id,
    get selectedId() { return this.threadId; },
    set selectedId(v) { this.threadId = v; },
    bindingEpoch: 1,
    get selectionVersion() { return this.bindingEpoch; },
    set selectionVersion(v) { this.bindingEpoch = v; },
    bindingToken: "main-token",
    get selectionToken() { return this.bindingToken; },
    set selectionToken(v) { this.bindingToken = v; },
    creating: false,
    relatedView: null,
    thread: { id },
    turns: initialTurns,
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
    lifecycle: sessionModelMod.createSessionLifecycleState({ ephemeral: false }),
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
  paneState.lifecycle.historyFetch.initialized = true;

  coreStateMod.setConnected(true);
  coreStateMod.setPageLeaving(false);
  coreStateMod.setSession({ device: { id: "device" } });

  actionsMod.registerActions({
    loadSidebar: asyncNoop,
    receiveSharedSettings: noop,
    renderApprovals: noop,
    renderMessages: noop,
    renderQueueArea: noop,
    renderSidebar: noop,
    requireAuthentication: noop,
    resolvePending: noop,
    scheduleMessages: noop,
    selectThread: asyncNoop,
    updateComposer: noop,
  });

  let dataController = null;
  const callbacks = historyMod.createMainSessionPanelCallbacks();
  const pane = {
    id: "main-claude-history",
    mode: "main",
    primaryMain: true,
    disposed: false,
    streamKeyPrefix: "pane:main:",
    state: paneState,
    windowController,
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
      if (patch.cursor !== undefined) windowController.setOlderCursor(patch.cursor ?? null);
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
    scheduleMessages: noop,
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
    windowController,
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
    onMarkVisibleRead: noop,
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

  const oldRead = pane.loadHistory(false);
  await Promise.resolve();
  const params = {
    threadId: id,
    thread: { id, queuedMessages: [] },
    turnIds: ["real"],
    sessionPlan: [],
    turns: [{ id: "real", _nativeUserId: "native-real", _nativeDone: true, items: [{ id: "reply", type: "agentMessage", text: "完成" }] }],
  };
  eventsMod.receive({ method: "claude/history/updated", params });
  assert.equal(paneState.turns.has("compact"), false);
  assert.equal(paneState.turns.has("pending"), true);
  assert.equal(paneState.turns.get("real")._nativeDone, true);
  assert.ok((paneState.turnVersions.get("compact") ?? 0) >= 1, "删除版本保留，防止较早的历史请求复活摘要");
  respond({
    data: [summary, { id: "real", items: [] }],
    nextCursor: null,
    sessionPlan: [{ step: "回退前的旧任务", status: "pending" }],
  });
  await oldRead;
  assert.equal(paneState.turns.has("compact"), false, "已删除摘要不能被通知之前发起的旧读取复活");
  assert.equal(historyStateMod.recentHistoryPage.turns.some(turn => turn.id === "compact"), false);
  assert.deepEqual(Array.from(paneState.sessionPlan), [], "迟到历史不能复活正式快照已经清空的任务");
});


// ---------------------------------------------------------------------------
// Cluster J：Claude / AGY 额度与底栏滚动动效（真实 features/composer/claude-usage.js + metrics.js + ui/badge.js + ui/segmented.js + format.js）
// ---------------------------------------------------------------------------
async function claudeUsageHarness({ animate = false, reducedMotion = false } = {}) {
  const RealDate = globalThis.Date;
  const requests = [], timers = new Map(), nodes = [], visibility = [], notices = [], animations = [];
  let tick = RealDate.parse("2026-11-12T08:00:00Z"), timerId = 0;

  const makeUsageElement = (tag, className = "", text = "") => {
    let animateFn = null;
    const item = new FakeNode(tag, className, text);
    if (animate) {
      animateFn = (frames, options) => {
        let finish, fail;
        const finished = new Promise((resolvePromise, rejectPromise) => { finish = resolvePromise; fail = rejectPromise; });
        const animation = {
          target: item, frames, options, finished, cancelled: false, finish,
          cancel() { this.cancelled = true; fail(new Error("动画取消")); },
        };
        animations.push(animation);
        return animation;
      };
      item.animate = animateFn;
    }
    return item;
  };

  const trigger = makeUsageElement("button");
  let triggerHidden = trigger.hidden;
  Object.defineProperty(trigger, "hidden", {
    get: () => triggerHidden,
    set: value => { triggerHidden = value; visibility.push(value); },
  });

  const h = {
    creating: false,
    selectedId: "claude-session",
    selectedModel: "",
    thread: { id: "claude-session" },
    instance: "claude:wsl:a",
    backend: "claude",
    enabled: true,
    reducedMotion,
    displays: new Map(),
    isClaude: () => h.backend === "claude",
    isAntigravity: () => h.backend === "antigravity",
    trigger,
    timers,
    requests,
    nodes,
    visibility,
    notices,
    animations,
    now: () => tick,
    advance: milliseconds => { tick += milliseconds; },
    usage: (percent = 24) => ({
      source: "claude-native-usage",
      observedAtMs: tick,
      subscriptionType: "max",
      fiveHour: { usedPercentage: percent, resetsAt: new RealDate(tick + 2 * 3600000 + 18 * 60000).toISOString() },
      sevenDay: { usedPercentage: 52, resetsAt: (tick + 3 * 86400000 + 6 * 3600000) / 1000 },
    }),
  };

  class FakeDate extends RealDate {
    constructor(...args) {
      super(...(args.length === 0 ? [tick] : args));
    }
    static now() { return tick; }
  }

  const doc = {
    hidden: false,
    activeElement: null,
    documentElement: { dataset: { inputModality: "pointer" } },
    body: { append: node => nodes.push(node) },
    createElement: tag => makeUsageElement(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  h.doc = doc;

  const loader = createHarnessModuleLoader({
    globals: {
      Date: FakeDate,
      document: doc,
      window: { innerWidth: 1280, innerHeight: 800, visualViewport: null },
      matchMedia: () => ({ matches: h.reducedMotion }),
      setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    },
    mocks: {
      "ui/dom.js": {
        $: sel => (sel === "#claude-usage" ? trigger : null),
        element: makeUsageElement,
      },
      "ui/icons.js": { icon: name => makeUsageElement("span", `ui-icon ${name}`) },
      "ui/popup.js": { closePopup: noop },
      "ui/tooltip.js": { HOVER_POPUP_DELAY_MS: 300, composerTooltips: null, sideTooltipPoint: () => null },
      "core/actions.js": { closeComposerMenus: noop },
      "core/pane-registry.js": {
        getMainConversationPane: () => null,
        getMainPaneRef: ref => (ref === "claudeUsageBtn" ? trigger : null),
        readMainComposerState: () => ({ selectedModel: h.selectedModel, selectedEffort: "" }),
        readMainSessionState: () => ({
          creating: h.creating,
          selectedId: h.selectedId,
          thread: h.thread,
          turns: new Map(),
        }),
      },
      "features/api.js": {
        api(path, payload, _id, signal, options) {
          let resolvePromise, rejectPromise;
          const promise = new Promise((done, fail) => { resolvePromise = done; rejectPromise = fail; });
          requests.push({ path, payload, signal, options, resolve: resolvePromise, reject: rejectPromise });
          return promise;
        },
      },
      "features/composer/options-state.js": { modelDefaults: {} },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/session/capabilities.js": {
        activeBackend: () => h.backend,
        isActiveThread: () => false,
        isAntigravity: () => h.isAntigravity(),
        isClaude: () => h.isClaude(),
        privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
      },
      "features/session/instances.js": {
        activeInstanceId: () => h.instance,
        sessionInstanceEnabled: () => h.enabled,
      },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => h.displays.get(h.selectedId) || null,
      },
    },
  });

  const [coreStateMod, claudeUsageMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/composer/claude-usage.js"),
  ]);

  coreStateMod.setConnected(true);
  coreStateMod.setPageLeaving(false);
  coreStateMod.setSidebar(null);
  coreStateMod.setSession({
    device: { id: "device-a", createdAtMs: 1 },
    capabilities: { claudeSubscriptionUsage: true },
  });

  Object.defineProperty(h, "state", {
    get: () => claudeUsageMod.claudeUsageState,
    enumerable: true,
    configurable: true,
  });
  Object.assign(h, {
    coreStateMod,
    claudeUsageMod,
    mountClaudeUsage: () => claudeUsageMod.mountClaudeUsage(),
    syncClaudeUsage: opts => claudeUsageMod.syncClaudeUsage(opts),
    closeClaudeUsageTip: () => claudeUsageMod.closeClaudeUsageTip(),
    resetClaudeUsage: opts => claudeUsageMod.resetClaudeUsage(opts),
    // 离线态同步只执行真实 renderClaudeUsage() 与 scheduleClaudeUsageUpdate()，不额外发起读取请求。
    rerender: () => {
      const prevConnected = coreStateMod.getConnected();
      coreStateMod.setConnected(false);
      claudeUsageMod.syncClaudeUsage();
      coreStateMod.setConnected(prevConnected);
    },
    dispose: () => {
      try { claudeUsageMod.resetClaudeUsage({ clearCache: true }); } catch {}
      loader.dispose();
    },
  });
  return h;
}


test("额度查询失败收敛为静默保留原记录，不弹全局通知、不在弹窗显示报错并尊重服务端退避时长", async () => {
  const h = await claudeUsageHarness();
  h.mountClaudeUsage();
  h.syncClaudeUsage();
  const initial = h.usage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: initial });
  await flush();
  h.trigger.onclick();
  // 下个刷新周期服务端返回瞬时失败与 retryAfterMs=15000：走真实 syncClaudeUsage -> receiveUsageStatus -> renderClaudeUsage -> scheduleClaudeUsageUpdate。
  h.advance(60005);
  h.syncClaudeUsage();
  h.requests.at(-1).resolve({
    ok: true, backend: "claude", instanceId: h.instance, usage: initial,
    cacheStatus: { error: { kind: "query_failed", message: "目标 CLI 查询超时" }, retryAfterMs: 15000 },
  });
  await flush();
  const state = h.state;
  assert.equal(h.notices.length, 0, "额度异常不得弹出全局错误通知");
  assert.equal(state.value.fiveHour.usedPercentage, 24);
  assert.equal(state.value.observedAtMs, initial.observedAtMs);
  assert.equal(state.retryAfterMs, 15000, "应解析服务端回传的剩余退避时长");
  assert.equal([...h.timers.values()].at(-1).delay, 15005);
  const tipTexts = h.nodes.at(-1).children.map(node => node.textContent || "").join("\n");
  assert.doesNotMatch(tipTexts, /额度信息异常/, "额度弹窗内不得渲染异常提示文案");
  h.advance(15005);
  h.syncClaudeUsage();
  h.requests.at(-1).resolve({
    ok: true, backend: "claude", instanceId: h.instance, usage: h.usage(),
    cacheStatus: { error: null },
  });
  await flush();
  assert.equal(state.failure, null);
  assert.equal(state.retryAfterMs, null);
  assert.equal([...h.timers.values()].at(-1).delay, 60005);
});


test("AGY 额度后台异步刷新按 5 秒复查、失败退避期点击不顺延重试且在途点击补读本地明细", async () => {
  const h = await claudeUsageHarness();
  h.instance = "antigravity:local";
  h.backend = "antigravity";
  h.coreStateMod.session.capabilities.antigravityUsage = true;
  h.thread = { id: "antigravity-session", backend: "antigravity", instanceId: "antigravity:local", model: "gemini-4-neon" };
  h.selectedId = "antigravity-session";
  h.selectedModel = "gemini-4-neon";
  const makeAgyUsage = (used5h, historical = false) => ({
    source: "antigravity-native-usage",
    observedAtMs: h.now(),
    hostLocal: true,
    historical,
    accountEmail: "agy.user@example.com",
    subscriptionType: "Google AI Ultra",
    groups: [
      {
        id: "gemini",
        label: "Gemini",
        observedAtMs: h.now(),
        historical,
        fiveHour: { usedPercentage: used5h, resetsAt: new Date(h.now() + 7200000).toISOString() },
        sevenDay: { usedPercentage: 23, resetsAt: new Date(h.now() + 500000000).toISOString() },
      },
    ],
    fiveHour: { usedPercentage: used5h, resetsAt: new Date(h.now() + 7200000).toISOString() },
    sevenDay: { usedPercentage: 23, resetsAt: new Date(h.now() + 500000000).toISOString() },
  });
  h.mountClaudeUsage();
  h.syncClaudeUsage();
  const initialUsage = makeAgyUsage(87, false);
  h.requests[0].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: initialUsage, refreshing: false, cacheStatus: { state: "fresh", error: null, retryAfterMs: 60000 },
  });
  await flush();

  // 1) 到期后台轮询在途时点开弹窗：先不重复发并发请求；待在途普通轮询返回 refreshing=true 后立即补发一次 includeLocal 读取。
  h.advance(60005);
  h.syncClaudeUsage();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].payload.includeLocal, undefined);
  h.trigger.onclick();
  assert.equal(h.requests.length, 2, "在途期间不重复发起并发请求");
  h.requests[1].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: initialUsage, refreshing: true, cacheStatus: { state: "fresh", refreshing: true, error: null },
  });
  await flush();
  assert.equal(h.requests.length, 3, "弹窗保持打开时应立即补发一次 includeLocal 刷新本地消耗");
  assert.equal(h.requests[2].payload.includeLocal, true);
  assert.equal(h.requests[2].payload.manualRefresh, undefined, "健康态点开不带 manualRefresh");

  // 2) 服务端返回后台超时失败（retryAfterMs=15000）：静默保留原记录、无 Toast、无弹窗报错文案，按 15 秒调度重试。
  h.requests[2].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: { ...initialUsage, historical: true, groups: initialUsage.groups.map(g => ({ ...g, historical: true })) },
    refreshing: false,
    cacheStatus: {
      state: "historical",
      refreshing: false,
      retryAfterMs: 15000,
      error: { kind: "query_failed", message: "AGY 后台 TUI 额度查询超时；未收到完整 /usage 与 statusLine 回执" },
    },
  });
  await flush();
  assert.equal(h.notices.length, 0, "AGY 超时不弹出全局报错通知");
  assert.doesNotMatch(h.nodes.at(-1).children.map(n => n.textContent || "").join("\n"), /额度信息异常/);
  assert.equal([...h.timers.values()].at(-1).delay, 15005, "瞬时失败按服务端 15 秒退避调度");

  // 3) 失败后第 3 秒用户重新点开弹窗：携带 manualRefresh，服务端仍命中退避并回传 retryAfterMs=12000，前端不顺延到 60 秒。
  h.advance(3000);
  h.trigger.onclick(); // 关闭
  h.trigger.onclick(); // 重新打开
  assert.equal(h.requests.length, 4);
  assert.equal(h.requests[3].payload.manualRefresh, true, "失败后手动点开应携带 manualRefresh 以便服务端在最小防抖后重试");
  h.requests[3].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: { ...initialUsage, historical: true, groups: initialUsage.groups.map(g => ({ ...g, historical: true })) },
    refreshing: false,
    cacheStatus: {
      state: "historical",
      refreshing: false,
      retryAfterMs: 12000,
      error: { kind: "query_failed", message: "AGY 后台 TUI 额度查询超时；未收到完整 /usage 与 statusLine 回执" },
    },
  });
  await flush();
  assert.equal(h.notices.length, 0);
  assert.equal([...h.timers.values()].at(-1).delay, 12005, "退避期内手动点击必须按服务端剩余 12 秒调度，不能顺延回 60 秒");

  // 4) 12 秒后自动重试：弹层打开且尚无任何预测时，服务端返回 refreshing=true -> 前端按 1.5 秒快速复查并拿到最新数据；
  //    已有预测或关闭弹层后，refreshing=true 仍按 5 秒常规复查。
  h.advance(12005);
  h.syncClaudeUsage();
  assert.equal(h.requests.length, 5);
  h.requests[4].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: initialUsage, refreshing: true, cacheStatus: { state: "fresh", refreshing: true, error: null },
  });
  await flush();
  assert.equal([...h.timers.values()].at(-1).delay, 1505, "弹层打开且无预测时，后台刷新中应按 1.5 秒快速复查");
  h.advance(1505);
  h.syncClaudeUsage();
  assert.equal(h.requests.length, 6);
  const freshUsage = makeAgyUsage(100, false);
  const forecastNow = h.now();
  freshUsage.groups[0].fiveHour.lastForecast = {
    source: "antigravity-local-journal",
    tokens: 50_000_000,
    costUsd: 120,
    observedAtMs: forecastNow,
  };
  h.requests[5].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: freshUsage, refreshing: true, cacheStatus: { state: "fresh", refreshing: true, error: null },
  });
  await flush();
  assert.equal([...h.timers.values()].at(-1).delay, 5005, "弹层已有预测展示后，后台刷新中恢复 5 秒常规复查");
  h.advance(5005);
  h.syncClaudeUsage();
  assert.equal(h.requests.length, 7);
  h.requests[6].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: freshUsage, refreshing: false, cacheStatus: { state: "fresh", refreshing: false, error: null, retryAfterMs: 58000 },
  });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "0%", "后台刷新完成后应及时更新到最新百分比");
  assert.equal(h.state.failure, null);
  // 关闭弹层且无预测时，refreshing=true 仍保持 5 秒常规复查。
  h.closeClaudeUsageTip();
  h.state.lastForecasts = null;
  h.state.details = null;
  h.advance(58005);
  h.syncClaudeUsage();
  h.requests[7].resolve({
    ok: true, backend: "antigravity", instanceId: "antigravity:local", accountScope: "agy-s1",
    profile: { accountEmail: "agy.user@example.com", subscriptionType: "Google AI Ultra" },
    usage: initialUsage, refreshing: true, cacheStatus: { state: "fresh", refreshing: true, error: null },
  });
  await flush();
  assert.equal([...h.timers.values()].at(-1).delay, 5005, "弹层关闭时 refreshing 保持 5 秒常规复查");
});


test("Claude 额度区分缺失、真实 0%、非法和过期窗口，秒数与 ISO 重置时间一致", async () => {
  const probeUsage = async makeUsage => {
    const h = await claudeUsageHarness();
    try {
      h.mountClaudeUsage();
      h.syncClaudeUsage();
      const val = makeUsage(h);
      h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: val });
      await flush();
      return {
        hidden: h.trigger.hidden,
        bar5h: h.trigger.hidden ? null : usageBarPercent(h.trigger, "5h"),
        aria: h.trigger.attributes["aria-label"] || "",
        openTip: () => {
          h.trigger.onclick();
          return h.nodes.at(-1);
        },
        now: h.now(),
      };
    } finally {
      h.dispose();
    }
  };

  const missing = await probeUsage(() => null);
  assert.equal(missing.hidden, true);

  {
    const h = await claudeUsageHarness();
    try {
      h.mountClaudeUsage();
      h.syncClaudeUsage();
      const zeroUsage = h.usage(0);
      h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: zeroUsage });
      await flush();
      assert.equal(h.trigger.hidden, false);
      assert.equal(usageBarPercent(h.trigger, "5h"), "100%");
      h.trigger.onclick();
      assert.equal(h.nodes[0].children[1].children[2].children.at(-1).textContent, "2h 18m");
      assert.equal(h.nodes[0].children[2].children[2].children.at(-1).textContent, "3d 6h");
      const now = h.now();
      assert.equal(formatQuotaResetCompact(now + (24 + 2) * 3600000, now), "1d 2h");
      assert.equal(formatQuotaResetCompact(now + 24 * 3600000, now), "1d");
      assert.equal(formatQuotaResetCompact(now + 3 * 3600000 + 5 * 60000, now), "3h 5m");
      assert.equal(formatQuotaResetCompact(now + 3 * 3600000, now), "3h");
      assert.equal(formatQuotaResetCompact(now + 25 * 60000, now), "25m");
      assert.equal(formatQuotaResetCompact(now + 1000, now), "1m");
      assert.equal(formatQuotaResetCompact(null, now), "时间未知");
    } finally {
      h.dispose();
    }
  }

  for (const invalid of [-1, 101, NaN, Infinity, true, "24", null]) {
    const res = await probeUsage(h => {
      const value = h.usage();
      value.fiveHour.usedPercentage = invalid;
      return value;
    });
    assert.equal(res.hidden, true, `非法已用比例 ${String(invalid)} 必须拒绝`);
  }
  for (const invalid of ["not-a-date", true, 1]) {
    const res = await probeUsage(h => {
      const value = h.usage();
      value.fiveHour.resetsAt = invalid;
      return value;
    });
    assert.equal(res.hidden, true, `非法重置时间 ${String(invalid)} 必须拒绝`);
  }

  {
    const h = await claudeUsageHarness();
    try {
      h.mountClaudeUsage();
      h.syncClaudeUsage();
      const value = h.usage();
      value.fiveHour.resetsAt = null;
      h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: value });
      await flush();
      assert.equal(h.trigger.hidden, false);
      h.trigger.onclick();
      assert.equal(h.nodes[0].children[1].children[2].children.at(-1).textContent, "时间未知");
    } finally {
      h.dispose();
    }
  }

  {
    const h = await claudeUsageHarness();
    try {
      h.mountClaudeUsage();
      h.syncClaudeUsage();
      const stale = h.usage();
      h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: stale });
      await flush();
      h.advance(72 * 60 * 60 * 1000 + 1);
      h.rerender();
      assert.equal(h.trigger.hidden, false);
      assert.match(h.trigger.attributes["aria-label"], /上次记录/, "超过 72 小时的完整记录只作为历史展示");
    } finally {
      h.dispose();
    }
  }

  const expiredRes = await probeUsage(h => {
    const expired = h.usage();
    expired.fiveHour.resetsAt = "2026-11-12T08:00:00Z";
    return expired;
  });
  assert.equal(expiredRes.hidden, true, "在采集前便已重置的半份快照不能发布");
});


test("Claude 首次无额度时隐藏并主动查询，完整返回才同时显示 5h 和 7d", async () => {
  const h = await claudeUsageHarness();
  h.mountClaudeUsage(); h.syncClaudeUsage();
  assert.equal(h.trigger.hidden, true);
  assert.equal(h.trigger.children.length, 0);
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: h.usage() });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "76%");
  assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
  assert.doesNotMatch(h.trigger.attributes["aria-label"], /当前按满额显示/);
});


test("额度刷新只回 7d 时冻结双窗口；拿到新一对后原子替换，预测缺金额不渲染占位", async () => {
  const h = await claudeUsageHarness();
  h.mountClaudeUsage(); h.syncClaudeUsage();
  const initial = h.usage(40), reply = (index, usage) => h.requests[index].resolve({
    ok: true, backend: "claude", instanceId: h.instance, accountScope: "same-account", usage,
  });
  reply(0, initial); await flush();
  const at = initial.observedAtMs;
  h.advance(2.5 * 3600000); h.syncClaudeUsage();
  const partial = h.usage(70); delete partial.fiveHour; partial.sevenDay.usedPercentage = 80;
  reply(1, partial); await flush();
  assert.deepEqual(["5h", "7d"].map(k => usageBarPercent(h.trigger, k)), ["60%", "48%"]);
  assert.deepEqual(Array.from(h.trigger.children, node => node.children[0]?.textContent), ["5h", "7d"],
    "历史记录态底栏 5h 前不得出现“上次记录”或任何描述词");
  assert.equal(h.state.value.observedAtMs, at);
  assert.match(h.trigger.attributes["aria-label"], /上次记录/);
  h.advance(61000); h.syncClaudeUsage();
  const full = h.usage(50); full.sevenDay.usedPercentage = 80;
  const end = Date.parse(full.fiveHour.resetsAt);
  full.fiveHour.metrics = { source: "claude-wsl-local-journal", observedAtMs: full.observedAtMs, windowStartMs: end - 18000000,
    windowEndMs: end, usedTokens: 100, usedCostUsd: null };
  reply(2, full); await flush();
  assert.deepEqual(["5h", "7d"].map(k => usageBarPercent(h.trigger, k)), ["50%", "20%"]);
  assert.doesNotMatch(h.trigger.attributes["aria-label"], /上次记录/);
  h.trigger.onclick();
  const stats = h.nodes.at(-1).children.find(n => n.tag === "section").children[2].children[0];
  assert.deepEqual(stats.children.map(x => x.children.at(-1).textContent), ["100 Token", "200 Token"]);
  assert.ok(stats.children.every(x => x.children.length === 2), "只有图标和数值，无金额占位、空斜杠");
});


test("Claude 打开会话先显示电脑端保留额度，后台刷新时 5 秒复查，新数据到达后恢复一分钟周期", async () => {
  const h = await claudeUsageHarness();
  const retained = h.usage(40);
  h.advance(2 * 3600000);
  h.mountClaudeUsage(); h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: retained, refreshing: true });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "60%", "打开会话立即显示保留结果，不等待 CLI");
  assert.equal(h.state.value.observedAtMs, retained.observedAtMs, "保留结果沿用原采集时间");
  assert.ok([...h.timers.values()].some(timer => timer.delay === 5005), "电脑端后台刷新期间 5 秒后复查");
  h.advance(4000); h.syncClaudeUsage();
  assert.equal(h.requests.length, 1, "复查间隔内不重复读取");
  h.advance(1000); h.syncClaudeUsage();
  assert.equal(h.requests.length, 2);
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: h.usage(30) });
  await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "70%", "复查拿到新数据后立即替换");
  assert.ok([...h.timers.values()].some(timer => timer.delay === 60005), "新数据到达后恢复一分钟刷新周期");
  h.advance(5000); h.syncClaudeUsage();
  assert.equal(h.requests.length, 2, "未标记刷新时不提前读取");
  h.advance(55000); h.syncClaudeUsage();
  h.requests[2].reject(new Error("临时网络失败")); await flush();
  assert.equal(h.state.refreshing, false, "请求失败不按刷新在途提前复查");
});


test("Claude 额度按授权和实例隔离，切换后拒绝迟到响应，停用或后台页面不读取", async () => {
  const h = await claudeUsageHarness();
  h.syncClaudeUsage();
  for (let index = 0; index < 5; index++) h.syncClaudeUsage();
  assert.equal(h.requests.length, 1, "输入框反复更新不重复读取");
  assert.equal(h.requests[0].path, "/api/read/claudeUsage");
  assert.equal(h.requests[0].payload.instanceId, "claude:wsl:a");
  assert.equal(h.requests[0].options.resourcePriority, "background");
  h.instance = "claude:wsl:b";
  h.syncClaudeUsage();
  assert.equal(h.requests[0].signal.aborted, true);
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:b", usage: h.usage(52) });
  await flush();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:a", usage: h.usage(99) });
  await flush();
  assert.equal(h.state.value.fiveHour.usedPercentage, 52);
  assert.equal(h.trigger.hidden, false);
  assert.equal(h.timers.size, 1);
  h.coreStateMod.session.device.createdAtMs = 2;
  h.syncClaudeUsage();
  assert.equal(h.trigger.hidden, true, "重新授权不展示上一个账号或占位");
  assert.equal(h.requests.length, 3);
  h.doc.hidden = true;
  h.syncClaudeUsage();
  assert.equal(h.requests[2].signal.aborted, true);
  assert.equal(h.timers.size, 0);
  assert.equal(h.state, null);
  h.doc.hidden = false;
  h.backend = "codex";
  h.syncClaudeUsage();
  assert.equal(h.requests.length, 3);
  h.backend = "claude"; h.enabled = false;
  h.syncClaudeUsage();
  assert.equal(h.requests.length, 3);
});


test("Claude 额度详情仅点击开关，悬停和聚焦不展开，跨重置完整记录留在浮层", async () => {
  const h = await claudeUsageHarness();
  h.mountClaudeUsage();
  h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:a", usage: h.usage() });
  await flush();
  assert.match(h.trigger.attributes["aria-label"], /5h 76%.*7d 48%/);
  assert.doesNotMatch(h.trigger.attributes["aria-label"], /剩余/);
  assert.equal(h.trigger.children.length, 2);
  assert.equal(h.trigger.children[0].children[0].textContent, "5h");
  assert.equal(usageBarPercent(h.trigger, "5h"), "76%");
  assert.equal(h.trigger.children[1].children[0].textContent, "7d");
  assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
  h.trigger.onpointerenter?.({ pointerType: "touch" });
  assert.equal(h.nodes.length, 0);
  h.trigger.onpointerenter?.({ pointerType: "mouse" });
  h.doc.documentElement.dataset.inputModality = "keyboard";
  h.trigger.onfocus?.();
  assert.equal(h.nodes.length, 0, "悬停和键盘聚焦均不展开额度详情");
  assert.equal(h.requests.length, 1, "未点击前不读取本地统计");
  h.trigger.onclick();
  assert.equal(h.nodes.length, 1);
  assert.equal(h.trigger.attributes["aria-expanded"], "true");
  assert.equal(h.nodes[0].children[0].children[0].textContent, "账号信息");
  assert.equal(h.nodes[0].children[0].children[1].textContent, "Max");
  const first = h.nodes[0].children[1];
  assert.equal(first.children[0].children[1].textContent, "剩余 76%");
  assert.equal(first.children[1].children[0].style.width, "76%");
  assert.equal(first.children[2].children.length, 1, "没有预测时只保留重置倒计时");
  assert.equal(first.children[2].children.at(-1).textContent, "2h 18m");
  assert.equal(h.nodes[0].children[2].children[2].children.at(-1).textContent, "3d 6h");
  assert.equal(h.requests[1].payload.includeLocal, true, "仅打开弹窗时加载本地统计");
  h.trigger.onpointerleave?.();
  h.nodes[0].onpointerleave?.();
  h.trigger.onblur?.();
  assert.equal(h.state.tip.node, h.nodes[0], "鼠标离开和失焦不关闭已点击展开的弹层");
  h.trigger.onclick();
  assert.equal(h.trigger.attributes["aria-expanded"], "false");
  assert.equal(h.requests[1].signal.aborted, true, "关闭弹窗取消客户端读取");
  assert.equal(h.nodes[0].isConnected, false);
  h.trigger.onclick();
  h.advance(72 * 60 * 60 * 1000 + 1);
  h.rerender();
  assert.equal(h.trigger.hidden, false);
  assert.equal(h.state.tip.node.children[1].tag, "section", "历史态弹窗不再插入“上次记录”内容行");
  assert.doesNotMatch(h.state.tip.node.textContent, /上次记录/);
});


test("Claude 额度弹层同时显示目标 WSL 与 Harness 当前环境时区", async () => {
  const h = await claudeUsageHarness(), value = h.usage();
  value.timeZone = "America/Los_Angeles";
  h.mountClaudeUsage(); h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: value });
  await flush();
  h.trigger.onclick();
  for (const section of h.nodes[0].children.slice(1, 3)) {
    const reset = section.children[2].children.at(-1);
    assert.match(reset.title, /^(?:\d+天)?(?:\d+小时)?\d+分钟\n/);
    assert.match(reset.title, /America\/Los_Angeles/);
    assert.match(reset.title, /\n/);
    assert.doesNotMatch(reset.title, /(?:WSL|当前环境)：/);
    assert.match(reset.title, /\d{4}-\d{2}-\d{2}/, "hover 必须显示完整年月日");
    assert.match(reset.title, /\d{2}:\d{2}/, "5 小时和 7 天窗口都必须显示具体时分");
    assert.match(reset.attributes["aria-label"], /重置时间：/);
  }
  assert.match(h.nodes[0].children[1].children[2].children.at(-1).title, /^2小时18分钟\n/);

  const invalidHarness = await claudeUsageHarness();
  try {
    const invalid = invalidHarness.usage();
    invalid.timeZone = "PST8PDT";
    invalidHarness.mountClaudeUsage(); invalidHarness.syncClaudeUsage();
    invalidHarness.requests[0].resolve({
      ok: true, backend: "claude", instanceId: invalidHarness.instance, usage: invalid,
    });
    await flush();
    invalidHarness.trigger.onclick();
    assert.equal(invalidHarness.nodes[0].children[1].children[2].children.at(-1).title, "目标 WSL 时区未知");
  } finally {
    invalidHarness.dispose();
  }

  // WSL 与当前本机环境同区时，hover 自动去重，只显示一行绝对时间
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (localTz && (localTz === "UTC" || localTz.includes("/"))) {
    const sameTzHarness = await claudeUsageHarness();
    try {
      const sameTz = sameTzHarness.usage();
      sameTz.timeZone = localTz;
      sameTzHarness.mountClaudeUsage(); sameTzHarness.syncClaudeUsage();
      sameTzHarness.requests[0].resolve({
        ok: true, backend: "claude", instanceId: sameTzHarness.instance, usage: sameTz,
      });
      await flush();
      sameTzHarness.trigger.onclick();
      const lines = sameTzHarness.nodes[0].children[1].children[2].children.at(-1).title.split("\n");
      assert.equal(lines.length, 2, "同区时 hover 不应重复显示两行相同绝对时间");
      assert.match(lines[1], new RegExp(localTz.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    } finally {
      sameTzHarness.dispose();
    }
  }

  // Claude 满额未开始（0% 且 resetsAt 为 null）与已到重置时间（resetAt <= now）：
  // 去掉“未开始”和“已到重置时间”，行内固定显示 5h / 7d，hover 直接显示 5小时 / 7天，不附解释或过期时间
  const unstartedHarness = await claudeUsageHarness();
  try {
    const unstarted = unstartedHarness.usage(0);
    unstarted.fiveHour.resetsAt = null;
    unstarted.sevenDay = { usedPercentage: 0, resetsAt: null };
    unstartedHarness.mountClaudeUsage(); unstartedHarness.syncClaudeUsage();
    unstartedHarness.requests[0].resolve({
      ok: true, backend: "claude", instanceId: unstartedHarness.instance, usage: unstarted,
    });
    await flush();
    unstartedHarness.trigger.onclick();
    const unstarted5h = unstartedHarness.nodes[0].children[1].children[2].children.at(-1);
    const unstarted7d = unstartedHarness.nodes[0].children[2].children[2].children.at(-1);
    assert.equal(unstarted5h.textContent, "5h");
    assert.equal(unstarted5h.title, "5小时");
    assert.equal(unstarted5h.attributes["aria-label"], "重置时间：5小时");
    assert.equal(unstarted7d.textContent, "7d");
    assert.equal(unstarted7d.title, "7天");
    assert.equal(unstarted7d.attributes["aria-label"], "重置时间：7天");
  } finally {
    unstartedHarness.dispose();
  }

  // 窗口到期重置后同样回显完整窗口时长（5h / 7d，hover 为 5小时 / 7天），不展示“已到重置时间”或过期时间
  h.advance(3 * 3600000);
  h.rerender();
  const expired5h = h.nodes[0].children[1].children[2].children.at(-1);
  assert.equal(expired5h.textContent, "5h");
  assert.equal(expired5h.title, "5小时");
  assert.equal(expired5h.attributes["aria-label"], "重置时间：5小时");
  h.advance(4 * 86400000);
  h.rerender();
  const expired7d = h.nodes[0].children[2].children[2].children.at(-1);
  assert.equal(expired7d.textContent, "7d");
  assert.equal(expired7d.title, "7天");
  assert.equal(expired7d.attributes["aria-label"], "重置时间：7天");

  // 异常场景（已消耗但上游缺失 resetsAt）：兜底“时间未知”，hover 留空
  const missingHarness = await claudeUsageHarness();
  try {
    const missing = missingHarness.usage(30);
    missing.fiveHour.resetsAt = null;
    missingHarness.mountClaudeUsage(); missingHarness.syncClaudeUsage();
    missingHarness.requests[0].resolve({
      ok: true, backend: "claude", instanceId: missingHarness.instance, usage: missing,
    });
    await flush();
    missingHarness.trigger.onclick();
    const missing5h = missingHarness.nodes[0].children[1].children[2].children.at(-1);
    assert.equal(missing5h.textContent, "时间未知");
    assert.equal(missing5h.title, "");
    assert.equal(missing5h.attributes["aria-label"], undefined);
  } finally {
    missingHarness.dispose();
  }
});


test("Claude 本地详情独立加载，不替换原生百分比，并按窗口校验金额和预估总额度", async () => {
  const h = await claudeUsageHarness();
  h.mountClaudeUsage(); h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: h.usage() });
  await flush();
  assert.equal(h.requests.length, 1, "默认入口不扫描日志");
  h.trigger.onclick();
  const response = h.usage(99), reset = Date.parse(response.fiveHour.resetsAt);
  response.fiveHour.metrics = { source: "claude-wsl-local-journal", observedAtMs: h.now(),
    windowStartMs: reset - 18000000, windowEndMs: reset,
    // 兼容旧后台仍返回时间预测的情况：页面必须忽略它，按原生 24% 反推总额度。
    usedCostUsd: 12.84, usedTokens: 684200, forecastCostUsd: 18.60, forecastTokens: 991100 };
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: response });
  await flush();
  assert.equal(h.state.value.fiveHour.usedPercentage, 24);
  const metric = h.nodes[0].children[1].children[2].children[0].children;
  assert.equal(metric[0].children[1].textContent, "$12.84");
  assert.equal(metric[0].children[3].textContent, "684.2k");
  assert.equal(metric[1].children[1].textContent, "$53.50");
  assert.equal(metric[1].children[3].textContent, "2.9M");
  assert.match(metric[1].title, /预估总额度/);
  assert.match(metric[1].attributes["aria-label"], /预估总额度/);
  assert.equal(h.state.details.value.fiveHour.usedTokens, 684200);
  h.state.details.value.fiveHour.windowEndMs++;
  h.state.lastForecasts = null;
  h.rerender();
  assert.equal(h.nodes[0].children[1].children[2].children.length, 1, "不能复用上一额度窗口的数字");
  h.state.details.value.fiveHour.windowEndMs--;
  h.advance(72 * 60 * 60 * 1000 + 1);
  h.rerender();
  assert.equal(h.nodes[0].children[1].children[2].children[0].children[0].children[3].textContent, "684.2k", "同一历史窗口恢复原始统计");
  for (const invalid of [null, undefined, NaN, Infinity, -1, true, "100", 1e20])
    assert.equal(formatTokenCount(invalid), "—");
  assert.equal(formatTokenCount(7900000), "7.9M");
  assert.equal(formatTokenCount(1240000000), "1.2B");
  assert.equal(formatQuotaResetCompact(h.now() + 25 * 60000, h.now()), "25m");
  h.dispose();

  // $0.00 金额展示：已耗金额 0 配合正数 Token 时精确格式化为 $0.00
  const zeroCostHarness = await claudeUsageHarness();
  try {
    zeroCostHarness.mountClaudeUsage(); zeroCostHarness.syncClaudeUsage();
    const u = zeroCostHarness.usage(24);
    const end = Date.parse(u.fiveHour.resetsAt);
    u.fiveHour.metrics = { source: "claude-wsl-local-journal", observedAtMs: zeroCostHarness.now(),
      windowStartMs: end - 18000000, windowEndMs: end, usedCostUsd: 0, usedTokens: 684200 };
    zeroCostHarness.requests[0].resolve({ ok: true, backend: "claude", instanceId: zeroCostHarness.instance, usage: u });
    await flush();
    zeroCostHarness.trigger.onclick();
    const zeroStats = zeroCostHarness.nodes[0].children[1].children[2].children[0].children;
    assert.equal(zeroStats[0].children[1].textContent, "$0.00");
  } finally {
    zeroCostHarness.dispose();
  }
});


test("Claude 预估总额度按未取整的原生已用比例反推，零值和缺失比例保持未知", async () => {
  const probeForecast = async ({ usedPct, usedCostUsd, usedTokens }) => {
    const h = await claudeUsageHarness();
    try {
      h.mountClaudeUsage();
      h.syncClaudeUsage();
      const val = h.usage(24);
      val.fiveHour.usedPercentage = usedPct;
      const end = Date.parse(val.fiveHour.resetsAt);
      val.fiveHour.metrics = {
        source: "claude-wsl-local-journal",
        observedAtMs: h.now(),
        windowStartMs: end - 18000000,
        windowEndMs: end,
        usedCostUsd,
        usedTokens,
      };
      h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: val });
      await flush();
      if (h.trigger.hidden) return { hidden: true, stats: null, bar5h: null };
      const bar5h = usageBarPercent(h.trigger, "5h");
      h.trigger.onclick();
      const numbers = h.nodes[0].children[1].children[2];
      if (numbers.children.length < 2) return { hidden: false, stats: null, bar5h };
      const forecastChildren = numbers.children[0].children[1].children;
      return {
        hidden: false,
        bar5h,
        cost: forecastChildren[1]?.textContent ?? null,
        tokens: forecastChildren[3]?.textContent ?? null,
        single: forecastChildren.at(-1)?.textContent ?? null,
      };
    } finally {
      h.dispose();
    }
  };

  const r12 = await probeForecast({ usedPct: 12, usedCostUsd: 28.34, usedTokens: 42530000 });
  assert.equal(r12.cost, "$236.17");
  assert.equal(r12.tokens, "354.4M");

  const r124 = await probeForecast({ usedPct: 12.4, usedCostUsd: 28.34, usedTokens: 42530000 });
  assert.equal(r124.bar5h, "88%", "12.4% 原生已用 -> 取整剩余 88%（已用 12%）");
  assert.equal(r124.cost, "$228.55", "预估总额度必须使用未取整的 12.4%");
  assert.equal(r124.tokens, "343M");

  const r100 = await probeForecast({ usedPct: 100, usedCostUsd: 28.34, usedTokens: null });
  assert.equal(r100.single, "$28.34");

  const rZeroUsed = await probeForecast({ usedPct: 12, usedCostUsd: 0, usedTokens: 0 });
  assert.equal(rZeroUsed.stats, null);

  for (const percent of [0, null, undefined, -1, 101, NaN, Infinity, true, "12"]) {
    const res = await probeForecast({ usedPct: percent, usedCostUsd: 28.34, usedTokens: null });
    assert.equal(res.cost ?? null, null, `比例 ${String(percent)} 不得生成预估`);
    assert.equal(res.single ?? null, null);
  }
  for (const used of [null, undefined, -1, NaN, Infinity, true, "28.34"]) {
    const res = await probeForecast({ usedPct: 12, usedCostUsd: used, usedTokens: null });
    assert.equal(res.stats, null, `非法已消耗 ${String(used)} 不得生成预估`);
  }
  const rOverflow = await probeForecast({ usedPct: 0.01, usedCostUsd: Number.MAX_SAFE_INTEGER, usedTokens: null });
  assert.equal(rOverflow.stats, null, "溢出 MAX_SAFE_INTEGER 时保持未知");
});


test("Claude 详情关闭、实例和授权切换时忽略迟到结果，失败只影响本地数字", async () => {
  const h = await claudeUsageHarness();
  h.mountClaudeUsage(); h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: h.usage() });
  await flush();
  h.trigger.onclick(); h.trigger.onclick();
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: h.usage() });
  await flush();
  assert.equal(h.state.details, null, "已关闭的弹窗不接受迟到数字");
  assert.equal(h.trigger.hidden, false);
  h.trigger.onclick();
  h.requests[2].resolve({ ok: false });
  await flush();
  assert.equal(h.state.value.fiveHour.usedPercentage, 24);
  assert.equal(h.state.details, null);
  h.trigger.onclick(); h.trigger.onclick();
  assert.equal(h.requests.length, 3, "详情失败同样缓存一分钟，反复点击不重复扫描");
  h.instance = "claude:wsl:other";
  h.syncClaudeUsage();
  assert.equal(h.state.details, null);
  assert.equal(h.trigger.hidden, true, "新实例没有完整记录时先隐藏");
  assert.equal(h.state.value, null);
});


function claudeUsageWithMetrics(h, value = h.usage(), tokens = 684200) {
  return { ...value, ...Object.fromEntries(["fiveHour", "sevenDay"].map(key => {
    const window = value[key], end = typeof window.resetsAt === "string" ? Date.parse(window.resetsAt)
      : window.resetsAt * (window.resetsAt < 1e12 ? 1000 : 1);
    return [key, { ...window, metrics: { source: "claude-wsl-local-journal", observedAtMs: h.now(),
      windowStartMs: end - (key === "fiveHour" ? 18000000 : 604800000), windowEndMs: end,
      usedCostUsd: 12.84, usedTokens: tokens } }];
  })) };
}


test("Claude 额度弹窗首帧显示普通读取携带的缓存详情，新鲜数据不额外扫描", async () => {
  const h = await claudeUsageHarness();
  h.mountClaudeUsage(); h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: claudeUsageWithMetrics(h) });
  await flush();
  h.trigger.onclick();
  const metric = h.nodes[0].children[1].children[2].children[0].children[0].children;
  assert.equal(metric[1].textContent, "$12.84", "打开时即显示缓存金额，无需等待详情响应");
  assert.equal(metric[3].textContent, "684.2k");
  const forecast = h.nodes[0].children[1].children[2].children[0].children[1].children;
  assert.equal(forecast[1].textContent, "$53.50", "预测也直接使用缓存数字与原生比例计算");
  assert.equal(forecast[3].textContent, "2.9M");
  assert.equal(h.requests.length, 1, "普通读取已携带新鲜详情时不再发起本地扫描");
});


test("Claude 底部按原生剩余比例取整，零和满额仍显示真实值，预测继续采用原生已用比例", async () => {
  for (const [used, remaining] of [[0, 100], [100, 0], [24.5, 76], [99.9, 0], [12.4, 88]]) {
    const h = await claudeUsageHarness();
    try {
      h.syncClaudeUsage();
      h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: h.usage(used) });
      await flush();
      assert.equal(h.trigger.hidden, false);
      // 现行底栏只保留 5h / 7d，不恢复“剩余”前缀或分隔符。
      assert.deepEqual(Array.from(h.trigger.children, node => node.children[0]?.textContent), ["5h", "7d"]);
      assert.equal(usageBarPercent(h.trigger, "5h"), `${remaining}%`);
      assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
      assert.equal(h.state.value.fiveHour.usedPercentage, used);
    } finally {
      h.dispose();
    }
  }
});


test("Claude 切换实例会话在详情未到时直接渲染各自缓存，不经过隐藏和占位也不提前扫描", async () => {
  const h = await claudeUsageHarness();
  h.mountClaudeUsage(); h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: claudeUsageWithMetrics(h) });
  await flush();
  h.selectedId = "claude-b"; h.thread = { id: h.selectedId }; h.instance = "claude:wsl:b";
  h.syncClaudeUsage();
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: h.instance,
    usage: claudeUsageWithMetrics(h, h.usage(52), 900000) });
  await flush();
  for (const [id, instanceId, remaining, tokens] of [
    ["claude-a", "claude:wsl:a", "76%", "684.2k"], ["claude-b", "claude:wsl:b", "48%", "900k"],
  ]) {
    h.selectedId = id; h.thread = null;
    h.displays.set(id, { id, backend: "claude", instanceId });
    h.visibility.length = 0;
    h.syncClaudeUsage();
    assert.equal(h.trigger.hidden, false);
    assert.equal(h.visibility.includes(true), false, "目标有缓存时不能先隐藏控件");
    assert.equal(usageBarPercent(h.trigger, "5h"), remaining);
    h.trigger.onclick();
    const content = h.nodes.at(-1);
    assert.equal(content.children[0].children[0].textContent, "账号信息");
    assert.equal(content.children[1].children[2].children[0].children[0].children[3].textContent, tokens);
    assert.doesNotMatch(content.children[1].children[2].children[0].children[1].attributes["aria-label"], /—/);
    assert.equal(h.requests.length, 2, "会话详情未就绪时只展示目标缓存，不启动额度或日志读取");
    h.trigger.onclick();
  }
  h.displays.clear();
  h.coreStateMod.setSidebar({ projects: [{ threads: [{ id: "claude-a", backend: "claude", instanceId: "claude:wsl:a" }] }] });
  h.selectedId = "claude-a"; h.backend = "codex"; h.instance = "codex:local";
  h.visibility.length = 0; h.syncClaudeUsage();
  assert.equal(usageBarPercent(h.trigger, "5h"), "76%", "侧栏已确认的目标身份也可恢复缓存");
  assert.equal(h.visibility.includes(true), false);
  h.selectedId = "claude-no-identity"; h.syncClaudeUsage();
  assert.equal(h.trigger.hidden, true, "没有明确实例身份时不能借用上一会话或默认实例缓存");
});


test("Claude 缓存展示在连接暂停时保留，旧请求取消后迟到不能覆盖重连结果", async () => {
  const h = await claudeUsageHarness();
  h.syncClaudeUsage();
  const cached = claudeUsageWithMetrics(h);
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: cached }); await flush();
  h.advance(61000); h.syncClaudeUsage();
  h.coreStateMod.setConnected(false); h.visibility.length = 0; h.syncClaudeUsage();
  assert.equal(h.requests[1].signal.aborted, true);
  assert.equal(h.visibility.includes(true), false);
  assert.equal(usageBarPercent(h.trigger, "5h"), "76%");
  h.coreStateMod.setConnected(true); h.syncClaudeUsage();
  assert.equal(h.requests.length, 3, "恢复连接后只补一次后台读取");
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: h.usage(99) }); await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "76%", "已取消的旧请求不能改写缓存");
  h.requests[2].resolve({ ok: true, backend: "claude", instanceId: h.instance,
    usage: { ...cached, observedAtMs: h.now(), fiveHour: { ...cached.fiveHour, usedPercentage: 30 } } }); await flush();
  assert.equal(usageBarPercent(h.trigger, "5h"), "70%");
});


test("Claude 空额度响应保留历史数据和原采集时间，重置后不冒充当前余额", async () => {
  const h = await claudeUsageHarness();
  h.mountClaudeUsage(); h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: claudeUsageWithMetrics(h) }); await flush();
  const observed = h.state.value.observedAtMs;
  h.advance(61000); h.syncClaudeUsage();
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: null }); await flush();
  assert.equal(h.trigger.hidden, false);
  assert.equal(h.state.value.observedAtMs, observed);
  h.trigger.onclick();
  assert.equal(h.nodes.at(-1).children.find(n => n.tag === "section").children[2].children[0].children[0].children[3].textContent, "684.2k");
  h.advance(72 * 60 * 60 * 1000 + 1); h.rerender();
  assert.equal(h.trigger.hidden, false);
  assert.equal(h.state.tip.node.children[1].tag, "section", "历史态弹窗不渲染“上次记录”文案行");
  assert.doesNotMatch(h.state.tip.node.textContent, /上次记录/);
});


test("Claude 使用和预测单项先保留缓存，部分新数据不抹除金额", async () => {
  const h = await claudeUsageHarness();
  const initial = claudeUsageWithMetrics(h), oldAt = h.now();
  h.mountClaudeUsage(); h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: initial }); await flush();
  h.advance(61000); h.syncClaudeUsage();
  const partial = claudeUsageWithMetrics(h, { ...initial, observedAtMs: h.now() }, 700000);
  partial.fiveHour.metrics.usedCostUsd = null;
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: partial }); await flush();
  h.trigger.onclick();
  const stats = h.nodes.at(-1).children[1].children[2].children[0].children;
  assert.equal(stats[0].children[1].textContent, "$12.84");
  assert.equal(stats[0].children[3].textContent, "700k");
  assert.equal(stats[1].children[1].textContent, "$53.50");
  assert.equal(stats[1].children[3].textContent, "2.9M");
  assert.equal(h.state.details.value.fiveHour.costObservedAtMs, oldAt);
  assert.equal(h.state.details.value.fiveHour.tokensObservedAtMs, h.now());
  h.advance(120001);
  h.rerender();
  const afterStats = h.nodes.at(-1).children[1].children[2].children[0].children;
  assert.equal(afterStats[0].children[1].textContent, "$12.84", "72 小时缓存内保留旧金额");
  assert.equal(afterStats[0].children[3].textContent, "700k");
});


test("Claude 刷新在途时跨过重置时间保留完整历史，不恢复假满额", async () => {
  const h = await claudeUsageHarness();
  h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: claudeUsageWithMetrics(h) });
  await flush();
  h.advance(150000); h.syncClaudeUsage();
  assert.equal(h.state.pending, true);
  const resetDelay = 2 * 60 * 60 * 1000 + 18 * 60 * 1000 - 150000 + 5;
  assert.ok([...h.timers.values()].some(timer => timer.delay === resetDelay),
    "后台刷新期间仍须保留窗口重置计时");
  h.advance(72 * 60 * 60 * 1000 - 150000 + 1);
  // pending=true 时调用真实 syncClaudeUsage 仅重渲染，不得在旧请求等待时另起并发查询。
  h.syncClaudeUsage();
  assert.equal(h.trigger.hidden, false);
  assert.deepEqual(Array.from(h.trigger.children, node => node.children[0]?.textContent), ["5h", "7d"],
    "跨重置进入历史态后底栏仍只显示 5h 和 7d，不添加前缀描述词");
  assert.equal(usageBarPercent(h.trigger, "5h"), "76%");
  assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
  assert.match(h.trigger.attributes["aria-label"], /上次记录/);
  assert.equal(h.requests.length, 2, "失效检查不能在旧请求等待时另起并发查询");
});


test("Claude 订阅等级按效果图紧随标题，缺失和非法值不渲染任何占位或额外说明", async () => {
  for (const [type, label] of [["max", "Max"], ["pro", "Pro"], ["team", "Team"], ["enterprise", "Enterprise"],
    ["max_5x", "Max_5x"], [null, null], [undefined, null], ["", null], ["<b>max</b>", null], ["x".repeat(65), null]]) {
    const h = await claudeUsageHarness();
    try {
      const value = h.usage();
      if (type === undefined) delete value.subscriptionType;
      else value.subscriptionType = type;
      h.mountClaudeUsage(); h.syncClaudeUsage();
      h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: value });
      await flush();
      h.trigger.onclick();
      const header = h.nodes[0].children[0];
      assert.equal(header.children[0].textContent, "账号信息");
      assert.equal(header.children.length, label ? 2 : 1);
      if (label) {
        assert.ok(header.children[1].className.includes("claude-usage-subscription"));
        assert.ok(header.children[1].className.includes("ui-badge"));
        assert.equal(header.children[1].textContent, label);
        assert.equal(header.children[1].attributes["aria-label"], `订阅等级：${label}`);
      }
      assert.equal(h.nodes[0].children.length, 3, "只保留标题及两个额度窗口，缺少等级时不添加提示块");
      assert.equal(h.nodes[0].children[1].children[0].children[1].textContent, "剩余 76%");
    } finally {
      h.dispose();
    }
  }
});


test("Claude 额度弹窗顶部显示当前实例的登录邮箱", async () => {
  const h = await claudeUsageHarness();
  try {
    const value = h.usage();
    value.accountEmail = "sarahconnor@meiguoup.com";
    h.mountClaudeUsage(); h.syncClaudeUsage();
    h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: value });
    await flush();
    h.trigger.onclick();
    const header = h.nodes[0].children[0];
    assert.equal(header.children[0].className, "claude-usage-title-text");
    assert.equal(header.children[1].className, "claude-usage-account-toggle");
    assert.ok(header.children[2].className.includes("claude-usage-subscription"));
    assert.ok(header.children[2].className.includes("ui-badge"));
    assert.equal(header.children[0].textContent, "sar***@meiguoup.com");
    assert.equal(header.children[0].title, "sar***@meiguoup.com");
    assert.match(h.trigger.attributes["aria-label"], /登录账号 sar\*\*\*@meiguoup\.com/);
    assert.doesNotMatch(h.trigger.attributes["aria-label"], /sarahconnor/);
    const reveal = header.children[1];
    const sheet = loadHarnessCss();
    assert.ok(sheet.hasDeclaration(".claude-usage-title-text", "flex", "0 1 auto", { media: null }));
    assert.ok(sheet.hasDeclaration(".claude-usage-subscription", "margin-left", "auto", { media: null }));
    assert.equal(reveal.className, "claude-usage-account-toggle");
    assert.equal(reveal.children[0].className, "ui-icon eye");
    assert.equal(reveal.attributes["aria-label"], "显示完整邮箱");
    assert.equal(reveal.attributes["aria-pressed"], "false");
    reveal.onclick();
    assert.equal(header.children[0].textContent, "sarahconnor@meiguoup.com");
    assert.equal(header.children[0].title, "sarahconnor@meiguoup.com");
    assert.equal(reveal.children[0].className, "ui-icon eyeOff");
    assert.equal(reveal.attributes["aria-label"], "隐藏完整邮箱");
    assert.equal(reveal.attributes["aria-pressed"], "true");
    reveal.onclick();
    assert.equal(header.children[0].textContent, "sar***@meiguoup.com");
    h.trigger.onclick(); h.trigger.onclick();
    assert.equal(h.nodes.at(-1).children[0].children[0].textContent, "sar***@meiguoup.com",
      "关闭再打开必须恢复默认脱敏");
  } finally {
    h.dispose();
  }

  const shortHarness = await claudeUsageHarness();
  try {
    const shortVal = shortHarness.usage();
    shortVal.accountEmail = "ab@example.com";
    shortHarness.mountClaudeUsage(); shortHarness.syncClaudeUsage();
    shortHarness.requests[0].resolve({ ok: true, backend: "claude", instanceId: shortHarness.instance, usage: shortVal });
    await flush();
    shortHarness.trigger.onclick();
    assert.equal(shortHarness.nodes.at(-1).children[0].children[0].textContent, "ab***@example.com");
  } finally {
    shortHarness.dispose();
  }

  const invalidHarness = await claudeUsageHarness();
  try {
    const invalid = invalidHarness.usage();
    invalid.accountEmail = "<b>invalid</b>";
    invalidHarness.mountClaudeUsage(); invalidHarness.syncClaudeUsage();
    invalidHarness.requests[0].resolve({ ok: true, backend: "claude", instanceId: invalidHarness.instance, usage: invalid });
    await flush();
    invalidHarness.trigger.onclick();
    assert.equal(invalidHarness.nodes.at(-1).children[0].children[0].textContent, "账号信息",
      "异常邮箱不能直接进入标题");
    assert.equal(invalidHarness.nodes.at(-1).children[0].children.some(child => child.className === "claude-usage-account-toggle"), false);
  } finally {
    invalidHarness.dispose();
  }
});


test("Claude 等级随实例缓存恢复并跟随新响应更新，未返回时不沿用旧等级", async () => {
  const h = await claudeUsageHarness();
  const respond = (index, type) => h.requests[index].resolve({ ok: true, backend: "claude", instanceId: h.instance,
    usage: { ...claudeUsageWithMetrics(h), subscriptionType: type } });
  h.mountClaudeUsage(); h.syncClaudeUsage(); respond(0, "max"); await flush();
  h.resetClaudeUsage(); h.syncClaudeUsage(); h.trigger.onclick();
  assert.equal(h.nodes.at(-1).children[0].children[1].textContent, "Max");
  assert.equal(h.requests.length, 1, "等级随真实额度快照缓存，不另启查询");
  h.advance(61000); h.syncClaudeUsage(); respond(1, "pro"); await flush();
  assert.equal(h.nodes.at(-1).children[0].children[1].textContent, "Pro");
  h.advance(61000); h.syncClaudeUsage(); respond(2, null); await flush();
  assert.equal(h.nodes.at(-1).children[0].children.length, 1, "新结果没有等级就隐藏，不能继续显示旧 Max/Pro");
  assert.equal(h.trigger.hidden, false, "等级缺失不影响有效额度");
  h.instance = "claude:wsl:another"; h.syncClaudeUsage();
  assert.equal(h.state.value, null, "另一实例不能显示旧等级缓存");
});


test("Claude 额度缓存跨同实例会话、前后台和实例往返复用，重新授权立即隔离", async () => {
  const h = await claudeUsageHarness();
  h.mountClaudeUsage(); h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: claudeUsageWithMetrics(h) });
  await flush();
  h.resetClaudeUsage();
  h.selectedId = "another-claude-session"; h.thread.id = h.selectedId;
  h.syncClaudeUsage(); h.trigger.onclick();
  assert.equal(h.state.value.fiveHour.usedPercentage, 24);
  assert.equal(h.requests.length, 1, "切换同实例会话不丢失账号缓存");
  h.doc.hidden = true; h.syncClaudeUsage();
  assert.equal(h.state, null);
  h.doc.hidden = false; h.syncClaudeUsage(); h.trigger.onclick();
  assert.equal(h.state.details.value.fiveHour.usedTokens, 684200);
  assert.equal(h.requests.length, 1, "回到前台先使用缓存，不重复请求");
  h.instance = "claude:wsl:b"; h.syncClaudeUsage();
  assert.equal(h.trigger.hidden, true, "另一实例无历史记录时没有额度占位");
  h.instance = "claude:wsl:a"; h.syncClaudeUsage(); h.trigger.onclick();
  assert.equal(h.requests[1].signal.aborted, true);
  assert.equal(h.state.details.value.fiveHour.usedTokens, 684200);
  assert.equal(h.requests.length, 2, "切回实例立即恢复已缓存详情");
  h.coreStateMod.session.device.createdAtMs = 2; h.syncClaudeUsage();
  assert.equal(h.trigger.hidden, true, "重新授权不能恢复旧账号缓存");
  assert.equal(h.state.details, null, "重新授权不能恢复上一授权的数字");
});


test("Claude 额度刷新期间与失败后保留有效缓存，并按原采集时间失效和退避", async () => {
  const h = await claudeUsageHarness();
  h.mountClaudeUsage(); h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: claudeUsageWithMetrics(h) });
  await flush();
  h.advance(61000); h.trigger.onclick();
  assert.equal(h.requests.length, 2, "缓存到期后后台刷新原生额度");
  assert.equal(h.nodes[0].children[1].children[2].children[0].children[0].children[3].textContent, "684.2k");
  h.requests[1].reject(new Error("临时网络失败")); await flush();
  assert.equal(h.trigger.hidden, false, "网络失败不能清空仍有效的百分比");
  assert.equal(h.state.details.value.fiveHour.usedTokens, 684200);
  assert.equal(h.requests.length, 3, "未过重置时间的活跃窗口允许继续刷新本地消耗统计");
  assert.equal(h.requests[2].payload.includeLocal, true);
  h.requests[2].reject(new Error("本地统计临时失败")); await flush();
  assert.equal(h.state.details.value.fiveHour.usedTokens, 684200, "详情失败不覆盖有效数字");
  h.trigger.onclick(); h.trigger.onclick();
  assert.equal(h.requests.length, 4, "失败后手动展开允许透传 manualRefresh 触发服务端 5 秒防抖重试");
  assert.equal(h.requests[3].payload.manualRefresh, true);
  h.requests[3].reject(new Error("仍处于退避")); await flush();
  h.advance(89000);
  h.state.checkedAt = h.now();
  h.syncClaudeUsage();
  assert.ok([...h.timers.values()].some(timer => timer.delay === 60005),
    "失败后仍按一分钟刷新周期重试");
  h.advance(72 * 60 * 60 * 1000 - 150000 + 1);
  h.rerender();
  assert.equal(h.trigger.hidden, false);
  assert.match(h.trigger.attributes["aria-label"], /上次记录/);
  h.resetClaudeUsage();
  h.rerender();
  assert.match(h.trigger.attributes["aria-label"], /上次记录/, "重入仍是历史值");
});


test("Claude 额度窗口重置、权限拒绝和清理授权均不会复用旧详情", async () => {
  const h = await claudeUsageHarness();
  h.mountClaudeUsage(); h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: claudeUsageWithMetrics(h) });
  await flush();
  h.advance(61000); h.syncClaudeUsage();
  const next = h.usage();
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: next }); await flush();
  assert.equal(h.state.details, null, "新窗口不能显示旧窗口金额或 Token");
  h.trigger.onclick();
  h.requests[2].reject(Object.assign(new Error("已无读取权限"), { code: 403 })); await flush();
  assert.equal(h.trigger.hidden, true, "权限失效不能继续展示缓存");
  h.resetClaudeUsage({ clearCache: true }); h.syncClaudeUsage();
  assert.equal(h.state.value, null);
});


test("Claude 额度迟到的较旧详情不回退新数字，部分缓存不阻止补齐缺失窗口", async () => {
  const h = await claudeUsageHarness();
  const cached = claudeUsageWithMetrics(h), earlier = cached.fiveHour.metrics.observedAtMs;
  delete cached.sevenDay.metrics;
  h.mountClaudeUsage(); h.syncClaudeUsage();
  h.requests[0].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: cached }); await flush();
  h.trigger.onclick();
  assert.equal(h.nodes[0].children[1].children[2].children[0].children[0].children[3].textContent, "684.2k");
  assert.equal(h.requests.length, 2, "部分缓存先展示，未缓存窗口仍可补读");
  // 在较早的详情请求 h.requests[1] 仍在途期间，下一周期常规刷新返回更新的本地统计（700000），
  // 随后迟到的旧详情请求 h.requests[1]（600000，observedAtMs = earlier）必须被真实 rememberClaudeUsageDetails 拒绝回退。
  h.advance(61000);
  h.syncClaudeUsage();
  assert.equal(h.requests.length, 3);
  const newer = claudeUsageWithMetrics(h, { ...cached, observedAtMs: h.now() }, 700000);
  h.requests[2].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: newer }); await flush();
  assert.equal(h.state.details.value.fiveHour.usedTokens, 700000);
  const delayed = claudeUsageWithMetrics(h, cached, 600000);
  delayed.fiveHour.metrics.observedAtMs = earlier;
  delayed.sevenDay.metrics.observedAtMs = earlier;
  h.requests[1].resolve({ ok: true, backend: "claude", instanceId: h.instance, usage: delayed }); await flush();
  assert.equal(h.state.details.value.fiveHour.usedTokens, 700000);
});


test("额度弹层重置时间常驻右对齐，预测严格只有空态和完整两态，重置后先沿用上一周期预估", async () => {
  const sheet = loadHarnessCss();
  assert.ok(
    sheet.hasDeclaration(".claude-usage-metrics", "display", "flex", { media: null })
      && sheet.hasDeclaration(".claude-usage-metrics", "justify-content", "space-between", { media: null }),
    "底部行使用 flex 两端布局，避免单元素时被网格放到第一列",
  );
  assert.ok(
    sheet.hasDeclaration(".claude-usage-reset", "margin", "0 0 0 auto", { media: null }),
    "重置时间始终通过自动左边距固定在右侧，无预测数据时也不左移",
  );

  const h = await claudeUsageHarness();
  h.mountClaudeUsage(); h.syncClaudeUsage();
  // 1) 首次 0% 且本地扫描返回 0/0：无历史预估时保持纯空态，不出现仅已消耗无预测的中间态。
  const zeroInitial = h.usage(0);
  const zeroEnd5 = Date.parse(zeroInitial.fiveHour.resetsAt);
  const zeroEnd7 = zeroInitial.sevenDay.resetsAt * 1000;
  zeroInitial.fiveHour.metrics = { source: "claude-wsl-local-journal", observedAtMs: h.now(),
    windowStartMs: zeroEnd5 - 18000000, windowEndMs: zeroEnd5, usedCostUsd: 0, usedTokens: 0 };
  zeroInitial.sevenDay.metrics = { source: "claude-wsl-local-journal", observedAtMs: h.now(),
    windowStartMs: zeroEnd7 - 604800000, windowEndMs: zeroEnd7, usedCostUsd: 0, usedTokens: 0 };
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-1", usage: zeroInitial });
  await flush();
  h.trigger.onclick();
  assert.equal(h.nodes[0].children[1].children[2].children.length, 1,
    "无历史预估且当前 0% 时不渲染半截已消耗，只保留右侧重置时间");
  assert.equal(h.nodes[0].children[1].children[2].children[0].className, "claude-usage-reset");

  // 2) 首次产生真实正消耗与比例：进入完整有数据态（已消耗 + 预估总额度成对展示）。
  h.advance(61000); h.syncClaudeUsage();
  const cycle1 = claudeUsageWithMetrics(h, h.usage(24), 684200);
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-1", usage: cycle1 });
  await flush();
  const section5h = h.nodes[0].children[1];
  const stats = section5h.children[2].children[0];
  assert.equal(stats.children.length, 2);
  assert.equal(stats.children[0].children[1].textContent, "$12.84");
  assert.equal(stats.children[0].children[3].textContent, "684.2k");
  assert.equal(stats.children[1].children[1].textContent, "$53.50");
  assert.equal(stats.children[1].children[3].textContent, "2.9M");

  // 3) 窗口重置时间刷新到新周期（0%、尚无新周期本地明细）：不清空为空态，先按 $0.00/0 + 上一周期预估总额度展示。
  h.advance(3 * 3600000); h.syncClaudeUsage();
  const cycle2 = h.usage(0);
  const cycle2Req = h.requests.at(-1);
  cycle2Req.resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-1", usage: cycle2 });
  await flush();
  assert.equal(h.state.details, null, "新窗口的实耗明细保持独立清空");
  assert.equal(section5h.children[2].children.length, 2, "重置后保留完整统计与右侧重置时间");
  assert.equal(stats.children[0].children[1].textContent, "$0.00");
  assert.equal(stats.children[0].children[3].textContent, "0");
  assert.equal(stats.children[1].children[1].textContent, "$53.50");
  assert.equal(stats.children[1].children[3].textContent, "2.9M");
  assert.match(stats.children[1].title, /沿用上一周期预估/);

  // 4) 新周期本地扫描返回 0 消耗，不得覆盖上一周期预估。
  const cycle2End = Date.parse(cycle2.fiveHour.resetsAt);
  const cycle2Zero = { ...cycle2, fiveHour: { ...cycle2.fiveHour, metrics: {
    source: "claude-wsl-local-journal", observedAtMs: h.now(),
    windowStartMs: cycle2End - 18000000, windowEndMs: cycle2End, usedCostUsd: 0, usedTokens: 0,
  } } };
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-1", usage: cycle2Zero });
  await flush();
  assert.equal(stats.children[1].children[1].textContent, "$53.50");
  assert.equal(stats.children[1].children[3].textContent, "2.9M");

  // 5) 新周期出现有效比例与真实消耗后，自动重新计算并更新为新周期预估。
  h.advance(61000); h.syncClaudeUsage();
  const cycle2Active = claudeUsageWithMetrics(h, { ...cycle2, observedAtMs: h.now(),
    fiveHour: { usedPercentage: 10, resetsAt: cycle2.fiveHour.resetsAt } }, 310000);
  cycle2Active.fiveHour.metrics.usedCostUsd = 5.8;
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-1", usage: cycle2Active });
  await flush();
  assert.equal(stats.children[0].children[1].textContent, "$5.80");
  assert.equal(stats.children[0].children[3].textContent, "310k");
  assert.equal(stats.children[1].children[1].textContent, "$58.00");
  assert.equal(stats.children[1].children[3].textContent, "3.1M");

  // 6) 订阅等级变化（max -> pro）时清除旧等级预估，不能把 Max 额度沿用到 Pro。
  h.advance(61000); h.syncClaudeUsage();
  const downgraded = { ...h.usage(0), subscriptionType: "pro" };
  h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-1", usage: downgraded });
  await flush();
  assert.equal(h.state.lastForecasts, null);
  assert.equal(h.nodes[0].children[1].children[2].children.length, 1, "换等级且新周期无数据时回到空态");
});


test("额度预测数值更新时原地复用编辑器底部滚动动效，关闭与减少动态效果正确处理", async () => {
  const inSubtree = (node, root) => {
    for (let cur = node; cur; cur = cur.parentNode) if (cur === root) return true;
    return false;
  };
  const h = await claudeUsageHarness({ animate: true });
  try {
    h.mountClaudeUsage(); h.syncClaudeUsage();
    const initial = claudeUsageWithMetrics(h, h.usage(24), 684200);
    h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-roll", usage: initial });
    await flush();
    h.trigger.onclick();
    assert.equal(h.animations.length, 0, "首次打开展示缓存数字不触发滚动动画");
    const tipNode = h.nodes[0];
    const section5h = tipNode.children[1];
    const consumedCostNode = section5h.children[2].children[0].children[0].children[1];
    const forecastCostNode = section5h.children[2].children[0].children[1].children[1];
    const forecastTokenNode = section5h.children[2].children[0].children[1].children[3];
    assert.equal(forecastCostNode.textContent, "$53.50");
    assert.equal(forecastTokenNode.textContent, "2.9M");

    // 同周期数值增加：弹层原地更新节点并向上逐位滚动；底栏 5h 剩余由 76% 降至 70% 同步向下滚动。
    h.advance(61000); h.syncClaudeUsage();
    const grew = claudeUsageWithMetrics(h, { ...initial, observedAtMs: h.now(),
      fiveHour: { ...initial.fiveHour, usedPercentage: 30 } }, 930000);
    grew.fiveHour.metrics.usedCostUsd = 17.4;
    h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-roll", usage: grew });
    await flush();
    assert.equal(tipNode.children[1], section5h, "常规数值刷新必须原地复用 section 节点，不卸载重建");
    assert.equal(section5h.children[2].children[0].children[0].children[1], consumedCostNode);
    assert.equal(section5h.children[2].children[0].children[1].children[1], forecastCostNode);
    assert.equal(section5h.children[2].children[0].children[1].children[3], forecastTokenNode);
    assert.equal(consumedCostNode.textContent, "$17.40");
    assert.equal(forecastCostNode.textContent, "$58.00");
    assert.equal(forecastTokenNode.textContent, "3.1M");
    const upTracks = h.animations.filter(a => a.target.className === "composer-metric-track" && inSubtree(a.target, tipNode));
    assert.ok(upTracks.length > 0, "金额和 Token 同单位增长应触发逐位滚动轨道动画");
    assert.ok(upTracks.every(a => a.frames[0].transform === "translateY(0em)"), "增大时向上滚动");

    // 预测数值下降：触发反向向下滚动。
    const beforeDown = h.animations.length;
    h.advance(61000); h.syncClaudeUsage();
    const shrank = claudeUsageWithMetrics(h, { ...initial, observedAtMs: h.now(),
      fiveHour: { ...initial.fiveHour, usedPercentage: 35 } }, 980000);
    shrank.fiveHour.metrics.usedCostUsd = 18.2;
    h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-roll", usage: shrank });
    await flush();
    assert.equal(forecastCostNode.textContent, "$52.00");
    assert.equal(forecastTokenNode.textContent, "2.8M");
    const downTracks = h.animations.slice(beforeDown).filter(a => a.target.className === "composer-metric-track" && inSubtree(a.target, tipNode));
    assert.ok(downTracks.some(a => a.frames[1].transform === "translateY(0em)" && a.frames[0].transform !== "translateY(0em)"),
      "预测下降时应向下反向滚动");

    // 关闭弹层时仅取消并释放弹层内进行中的滚动动画，不误中断底栏额度动画。
    const tipAnims = h.animations.filter(a => inSubtree(a.target, tipNode));
    const barAnims = h.animations.slice(beforeDown).filter(a => inSubtree(a.target, h.trigger));
    assert.ok(barAnims.length > 0, "底栏剩余百分比下降也应启动滚动动画");
    h.trigger.onclick();
    assert.ok(tipAnims.every(a => a.cancelled), "关闭弹层应释放弹层内所有未完成的数字动画");
    assert.ok(barAnims.every(a => !a.cancelled), "关闭弹层不应取消仍在显示的底栏额度滚动动画");
  } finally {
    h.dispose();
  }

  // 减少动态效果时直接更新文本，不启动动画。
  const reduced = await claudeUsageHarness({ animate: true, reducedMotion: true });
  try {
    reduced.mountClaudeUsage(); reduced.syncClaudeUsage();
    const rInit = claudeUsageWithMetrics(reduced, reduced.usage(24), 684200);
    reduced.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: reduced.instance, usage: rInit });
    await flush();
    reduced.trigger.onclick();
    reduced.advance(61000); reduced.syncClaudeUsage();
    const rNext = claudeUsageWithMetrics(reduced, { ...rInit, observedAtMs: reduced.now(),
      fiveHour: { ...rInit.fiveHour, usedPercentage: 30 } }, 900000);
    rNext.fiveHour.metrics.usedCostUsd = 18;
    reduced.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: reduced.instance, usage: rNext });
    await flush();
    assert.equal(reduced.animations.length, 0);
    assert.equal(reduced.nodes[0].children[1].children[2].children[0].children[1].children[1].textContent, "$60.00");
  } finally {
    reduced.dispose();
  }
});


test("编辑底部额度变化时原地复用逐位数字滚动动效，切换实例/账号/模型分组不误滚且尊重减少动效", async () => {
  const inSubtree = (node, root) => {
    for (let cur = node; cur; cur = cur.parentNode) if (cur === root) return true;
    return false;
  };
  const h = await claudeUsageHarness({ animate: true });
  try {
    h.mountClaudeUsage(); h.syncClaudeUsage();
    h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-1", usage: h.usage(24) });
    await flush();
    assert.equal(usageBarPercent(h.trigger, "5h"), "76%");
    assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
    assert.equal(h.animations.length, 0, "首次显示底栏额度不触发滚动动画");
    const row5h = h.trigger.children[0], row7d = h.trigger.children[1];
    const percent5h = row5h.children[1], number5h = percent5h.children[0];

    // 同实例剩余额度下降（76% -> 70%）：原地复用节点并向下滚动，未变化的 7d 不动画。
    h.advance(61000); h.syncClaudeUsage();
    h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-1", usage: h.usage(30) });
    await flush();
    assert.equal(usageBarPercent(h.trigger, "5h"), "70%");
    assert.equal(usageBarPercent(h.trigger, "7d"), "48%");
    assert.equal(h.trigger.children[0], row5h, "常规数值更新必须原地复用窗口节点避免动画轨道闪断");
    assert.equal(h.trigger.children[1], row7d);
    assert.equal(row5h.children[1], percent5h);
    assert.equal(percent5h.children[0], number5h);
    const downTracks = h.animations.filter(a => a.target.className === "composer-metric-track" && inSubtree(a.target, percent5h));
    assert.ok(downTracks.length > 0, "剩余比例下降应触发逐位滚动");
    assert.ok(downTracks.every(a => a.frames[1].transform === "translateY(0em)" && a.frames[0].transform !== "translateY(0em)"),
      "剩余比例下降时向下滚动");
    assert.equal(h.animations.filter(a => inSubtree(a.target, row7d)).length, 0, "未变化的 7d 不应触发滚动");

    // 窗口重置剩余比例增大（70% -> 100%，2 位升 3 位）：原地向上滚动并取消旧动画。
    const beforeUp = h.animations.length;
    h.advance(61000); h.syncClaudeUsage();
    h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-1", usage: h.usage(0) });
    await flush();
    assert.equal(usageBarPercent(h.trigger, "5h"), "100%");
    assert.equal(h.trigger.children[0], row5h);
    const upTracks = h.animations.slice(beforeUp).filter(a => a.target.className === "composer-metric-track" && inSubtree(a.target, percent5h));
    assert.ok(upTracks.length > 0, "剩余比例上升应触发逐位滚动");
    assert.ok(upTracks.every(a => a.frames[0].transform === "translateY(0em)"), "剩余比例增大时向上滚动");

    // 切换账号时释放旧动画，不从旧账号数值滚到新账号数值。
    const activeBeforeSwitch = h.animations.slice(beforeUp);
    const beforeAccountSwitch = h.animations.length;
    h.advance(61000); h.syncClaudeUsage();
    h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-2", usage: h.usage(65) });
    await flush();
    assert.equal(usageBarPercent(h.trigger, "5h"), "35%");
    assert.ok(activeBeforeSwitch.every(a => a.cancelled), "切换账号应立即取消旧动画");
    assert.equal(h.animations.length, beforeAccountSwitch, "切换账号首帧直接展示，不跨账号误滚动");

    // 切换实例时即使目标实例缓存与当前签名相同，也须释放旧动画并在切入后继续支持后续滚动。
    const beforeInstanceSwitch = h.animations.length;
    h.instance = "claude:wsl:b";
    h.syncClaudeUsage();
    h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-b", usage: h.usage(65) });
    await flush();
    assert.equal(usageBarPercent(h.trigger, "5h"), "35%");
    assert.equal(h.animations.length, beforeInstanceSwitch, "切换实例首帧不误滚动");
    h.advance(61000); h.syncClaudeUsage();
    h.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: h.instance, accountScope: "acc-b", usage: h.usage(70) });
    await flush();
    assert.equal(usageBarPercent(h.trigger, "5h"), "30%");
    assert.ok(h.animations.slice(beforeInstanceSwitch).some(a => a.target.className === "composer-metric-track" && inSubtree(a.target, h.trigger)),
      "切换实例后同实例再次刷新必须正常滚动");
  } finally {
    h.dispose();
  }

  // Antigravity 切换模型分组时不跨分组误滚动，同分组刷新正常滚动。
  const agy = await claudeUsageHarness({ animate: true });
  try {
    agy.backend = "antigravity"; agy.instance = "antigravity:local";
    agy.coreStateMod.session.capabilities.antigravityUsage = true;
    agy.selectedModel = "gemini-2.5-pro";
    const agyUsage = (geminiUsed, thirdPartyUsed) => ({
      source: "antigravity-native-usage", observedAtMs: agy.now(), subscriptionType: "Google AI Pro",
      groups: [
        { id: "gemini", label: "Gemini", observedAtMs: agy.now(),
          fiveHour: { usedPercentage: geminiUsed, resetsAt: agy.now() + 3600000 },
          sevenDay: { usedPercentage: 20, resetsAt: agy.now() + 86400000 } },
        { id: "thirdParty", label: "Claude · GPT", observedAtMs: agy.now(),
          fiveHour: { usedPercentage: thirdPartyUsed, resetsAt: agy.now() + 3600000 },
          sevenDay: { usedPercentage: 40, resetsAt: agy.now() + 86400000 } },
      ],
    });
    agy.mountClaudeUsage(); agy.syncClaudeUsage();
    agy.requests.at(-1).resolve({ ok: true, backend: "antigravity", instanceId: agy.instance, accountScope: "agy-1", usage: agyUsage(10, 60) });
    await flush();
    assert.equal(usageBarPercent(agy.trigger, "5h"), "90%");
    assert.equal(agy.animations.length, 0);
    // 切换模型到 Claude，底栏切到 thirdParty 分组（40%），不得从 Gemini 的 90% 滚到 40%。
    agy.selectedModel = "claude-sonnet-4-6";
    agy.syncClaudeUsage();
    assert.equal(usageBarPercent(agy.trigger, "5h"), "40%");
    assert.equal(agy.animations.length, 0, "AGY 切换模型分组不得跨分组误滚动");
    // 同分组刷新（40% -> 35%）正常滚动。
    agy.advance(61000); agy.syncClaudeUsage();
    agy.requests.at(-1).resolve({ ok: true, backend: "antigravity", instanceId: agy.instance, accountScope: "agy-1", usage: agyUsage(10, 65) });
    await flush();
    assert.equal(usageBarPercent(agy.trigger, "5h"), "35%");
    assert.ok(agy.animations.some(a => a.target.className === "composer-metric-track" && inSubtree(a.target, agy.trigger)),
      "AGY 同模型分组内刷新应触发逐位滚动");
  } finally {
    agy.dispose();
  }

  // 减少动态效果时底栏直接更新不触发动画。
  const reduced = await claudeUsageHarness({ animate: true, reducedMotion: true });
  try {
    reduced.mountClaudeUsage(); reduced.syncClaudeUsage();
    reduced.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: reduced.instance, usage: reduced.usage(24) });
    await flush();
    reduced.advance(61000); reduced.syncClaudeUsage();
    reduced.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: reduced.instance, usage: reduced.usage(30) });
    await flush();
    assert.equal(usageBarPercent(reduced.trigger, "5h"), "70%");
    assert.equal(reduced.animations.length, 0, "减少动态效果时底栏额度不启动动画");
  } finally {
    reduced.dispose();
  }
});


// ---------------------------------------------------------------------------
// Cluster K：上下文容量显示与缓存（真实 features/composer/metrics.js + features/session/thread-display.js + thread-cache.js）
// ---------------------------------------------------------------------------
async function createContextUsageAndCacheHarness({ customTokenUsage = null } = {}) {
  const persisted = [], nodes = [];
  const ring = makeEl("span", "context-usage-ring");
  const trigger = makeEl("button");
  trigger.id = "context-info";
  trigger.append(ring);
  const state = {
    selectedId: "main",
    creating: false,
    thread: null,
  };

  let threadCacheMod = null;
  const loader = createHarnessModuleLoader({
    globals: {
      document: {
        hidden: false,
        activeElement: null,
        documentElement: { dataset: {} },
        body: { append: node => nodes.push(node) },
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      window: { innerWidth: 1280, innerHeight: 800, visualViewport: null },
    },
    mocks: {
      "ui/dom.js": {
        $: (sel, root) => {
          if (root === trigger && sel === ".context-usage-ring") return ring;
          if (sel === "#context-info") return trigger;
          return null;
        },
        element: makeEl,
      },
      "ui/popup.js": { closePopup: noop },
      "ui/tooltip.js": { HOVER_POPUP_DELAY_MS: 300, composerTooltips: null, sideTooltipPoint: () => null },
      "core/actions.js": { closeComposerMenus: noop },
      "core/pane-registry.js": {
        getMainConversationPane: () => null,
        getMainPaneRef: ref => (ref === "contextInfoBtn" ? trigger : null),
        readMainSessionState: () => ({
          selectedId: state.selectedId,
          creating: state.creating,
          thread: state.thread,
          turns: new Map(),
        }),
      },
      "core/stores.js": {
        readCache: {
          put: async (scope, kind, id, value) => {
            persisted.push({ scope, kind, id, value: structuredClone(value) });
          },
          remove: asyncNoop,
        },
      },
      "features/composer/options-state.js": { modelsLoadedAt: 0, modelsScope: "" },
      "features/composer/skill-catalog.js": { catalogUsable: () => true },
      "features/conversation/compaction.js": { compactionLocked: () => false },
      "features/conversation/session-model.js": { evaluateQueueSnapshot: () => ({ decision: "ignore" }) },
      "features/messages/item-presentation.js": { transcriptModelName: m => m || "" },
      "features/queue/sent-display.js": { reconcileSentMessageDisplays: () => false },
      "features/session/capabilities.js": {
        activeBackend: () => "codex",
        conversationBackend: v => v?.backend || "codex",
        isActiveThread: () => false,
        normalizeRelatedView: () => null,
        privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
        validRelatedThreadId: value => typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value),
      },
      "features/session/instances.js": { activeInstanceId: () => "codex:local" },
      "features/session/related-state.js": {
        relatedHistoryKey: "elvesRelatedSession",
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      ...(customTokenUsage ? {
        "features/session/thread-cache.js": {
          currentThreadDisplay: () => ({ tokenUsage: customTokenUsage() }),
        },
      } : {}),
    },
  });

  const imports = [
    loader.importModule("core/state.js"),
    loader.importModule("features/composer/metrics.js"),
  ];
  if (!customTokenUsage) {
    imports.push(
      loader.importModule("features/session/thread-cache.js"),
      loader.importModule("features/session/thread-display.js"),
    );
  }
  const [coreStateMod, metricsMod, loadedThreadCache, threadDisplayMod] = await Promise.all(imports);
  threadCacheMod = loadedThreadCache || null;

  coreStateMod.setConnected(true);
  coreStateMod.setSession({ device: { id: "display-device", createdAtMs: 1 } });
  if (threadCacheMod) {
    threadCacheMod.setReadScope(JSON.stringify(["display-device", 1]));
  }
  metricsMod.mountContextUsage();

  const readUsageText = () => {
    metricsMod.updateContextUsage();
    const aria = trigger.attributes["aria-label"] || "";
    const sep = aria.indexOf("。");
    return {
      value: sep >= 0 ? aria.slice(0, sep) : aria,
      description: sep >= 0 ? aria.slice(sep + 1) : "",
    };
  };

  return {
    state,
    persisted,
    nodes,
    ring,
    trigger,
    metricsMod,
    threadCacheMod,
    threadDisplayMod,
    readUsageText,
    openTip: () => trigger.onclick(),
    updateContextUsage: () => metricsMod.updateContextUsage(),
    rememberThreadDisplay: v => threadDisplayMod.rememberThreadDisplay(v),
    currentThreadDisplay: () => threadCacheMod.currentThreadDisplay(),
    dispose: () => {
      try { metricsMod.closeContextUsageTip(); } catch {}
      loader.dispose();
    },
  };
}


test("上下文容量缺失时显示真实最后请求用量，不伪造百分比", async () => {
  let info = { modelContextWindow: null, last: { totalTokens: 1300 } };
  const h = await createContextUsageAndCacheHarness({ customTokenUsage: () => info });
  try {
    const text = h.readUsageText();
    assert.match(text.value, /1\.3k Token，容量尚未提供/);
    assert.doesNotMatch(text.value, /%/);
    info = { modelContextWindow: 10000, last: { totalTokens: 1300 } };
    assert.match(h.readUsageText().value, /13%/);
    info = null;
    assert.match(h.readUsageText().value, /上下文信息尚未提供/);
  } finally {
    h.dispose();
  }
  const cache = await createContextUsageAndCacheHarness();
  cache.rememberThreadDisplay({ id: "main", tokenUsage: { modelContextWindow: null, last: { totalTokens: 1300 } } });
  assert.equal(cache.persisted.at(-1).value.tokenUsage.last.totalTokens, 1300);
  assert.equal(cache.currentThreadDisplay().tokenUsage.modelContextWindow, null);
});


test("模型容量优先于配置窗口，百分比和重连缓存沿用 Codex 原有规则", async () => {
  const h = await createContextUsageAndCacheHarness();
  const usage = { modelContextWindow: 1000000, usedPercentage: 21.6, model: "claude-opus-5-5",
    modelContextWindowSource: { kind: "native", key: "context_window.context_window_size", model: "claude-opus-5-5" },
    compaction: { windowTokens: 600000, triggerPercent: 90 }, last: { totalTokens: 215496 } };
  h.rememberThreadDisplay({ id: "main", model: "gpt-6.1-sol", tokenUsage: usage });
  const text = h.readUsageText();
  assert.equal(text.value, "215.5k / 22%，1M");
  assert.doesNotMatch(text.value, /600k|36%|配置容量/);
  assert.doesNotMatch(text.description, /原生报告|配置压缩|提前压缩/);
  h.openTip();
  assert.equal(h.nodes[0].children.length, 1, "单行弹层不包含压缩配置说明");
  assert.deepEqual(h.persisted.at(-1).value.tokenUsage.modelContextWindowSource, usage.modelContextWindowSource);
  assert.equal(h.persisted.at(-1).value.tokenUsage.model, usage.model);
  assert.equal(Object.hasOwn(h.persisted.at(-1).value.tokenUsage, "usedPercentage"), false);
  assert.deepEqual(h.persisted.at(-1).value.tokenUsage.compaction, usage.compaction);
  h.rememberThreadDisplay({ id: "main", model: "other-model", tokenUsage: { modelContextWindow: null, model: "other-model", last: { totalTokens: 500 } } });
  assert.match(h.readUsageText().value, /容量尚未提供/);
  assert.equal(h.currentThreadDisplay().tokenUsage.modelContextWindowSource, undefined, "新模型的明确未知值不能复用旧容量来源");
});


test("配置窗口补齐缺失容量，Codex原生475k保持优先，提前压缩比例不改变分母", async () => {
  let info = { modelContextWindow: 600000, modelContextWindowSource: { kind: "configuration" },
    last: { totalTokens: 215496 }, compaction: { windowTokens: 600000, triggerPercent: 90 } };
  const h = await createContextUsageAndCacheHarness({ customTokenUsage: () => info });
  try {
    assert.equal(h.readUsageText().value, "215.5k / 36%，600k");
    h.openTip();
    assert.equal(h.nodes[0].children.length, 1);
    for (const modelWindow of [null, undefined, 0, -1, NaN, Infinity, "1000000"]) {
      info.modelContextWindow = modelWindow;
      info.usedPercentage = 95;
      for (const triggerPercent of [1, 50, 95, 100]) {
        info.compaction.triggerPercent = triggerPercent;
        assert.equal(h.readUsageText().value, "215.5k / 36%，600k");
      }
    }
    for (const invalidWindow of [undefined, 0, -1, NaN, Infinity, "600000"]) {
      info.compaction.windowTokens = invalidWindow;
      assert.match(h.readUsageText().value, /容量尚未提供/);
    }
    info = { modelContextWindow: 475000, last: { totalTokens: 194100 }, compaction: { windowTokens: 900000 } };
    assert.equal(h.readUsageText().value, "194.1k / 41%，475k");
    for (const reported of [NaN, Infinity, -1, 101, "50", 50, 21.6, 95]) {
      info.usedPercentage = reported;
      assert.equal(h.readUsageText().value, "194.1k / 41%，475k");
    }
  } finally {
    h.dispose();
  }
  const cache = await createContextUsageAndCacheHarness();
  cache.rememberThreadDisplay({ id: "main", tokenUsage: {
    modelContextWindow: null, usedPercentage: 95, model: "claude-opus-5-5",
    compaction: { windowTokens: 600000, triggerPercent: 95 }, last: { totalTokens: 215496 },
  } });
  const stored = cache.persisted.at(-1).value.tokenUsage;
  assert.equal(stored.modelContextWindow, 600000);
  assert.equal(Object.hasOwn(stored, "usedPercentage"), false);
  cache.rememberThreadDisplay({ id: "main", tokenUsage: stored });
  assert.equal(cache.readUsageText().value, "215.5k / 36%，600k", "重连后不能恢复旧百分比");
});


test("Claude 与 Codex 共用单行容量弹层，不显示配置、比例或来源说明", async () => {
  let info = { modelContextWindow: null, last: { totalTokens: 215496 },
    compaction: { windowTokens: 600000, triggerPercent: 95 } };
  const h = await createContextUsageAndCacheHarness({ customTokenUsage: () => info });
  h.openTip();
  const node = h.nodes[0];
  assert.equal(node.children.length, 1, "实际弹层只创建一行");
  assert.equal(node.firstElementChild.className, "context-usage-value", "用量使用正文色，不能再次套用 muted");
  assert.equal(node.firstElementChild.textContent, "215.5k / 36%，600k");
  assert.equal(h.ring.textContent, "36%");
  assert.doesNotMatch(h.trigger.attributes["aria-label"], /配置压缩|提前压缩|原生报告|实际触发/);
  info = { modelContextWindow: 475000, last: { totalTokens: 395300 } };
  h.updateContextUsage();
  assert.equal(node.firstElementChild.textContent, "395.3k / 83%，475k");
  assert.equal(h.ring.textContent, "83%");
  info = { modelContextWindow: 1000000, usedPercentage: 21.6, last: { totalTokens: 215496 } };
  h.updateContextUsage();
  assert.equal(h.ring.textContent, "22%");
  assert.equal(node.children.length, 1);
  assert.equal(node.firstElementChild.textContent, "215.5k / 22%，1M");
  info = { modelContextWindow: null, last: { totalTokens: 215496 } };
  h.updateContextUsage();
  assert.equal(h.ring.textContent, "—");
  assert.match(node.firstElementChild.textContent, /容量尚未提供/);
  assert.equal(node.children.length, 1);
});
