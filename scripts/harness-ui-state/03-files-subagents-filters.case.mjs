import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader as rawCreateHarnessModuleLoader } from "../harness-esm-loader.mjs";
import { formatSessionIdForCopy, copySessionId } from "../../assets/harness/session-id-copy.js";
import { localFileReference } from "../../assets/harness/file-reference.js";
import { menuHorizontalLeft } from "../../assets/harness/ui/position.js";

// ---- 公共基础设施（零 VM，纯 Node 22 原生 ESM Loader 夹具底座） ----

const HARNESS_ASSET_ROOT = resolve(import.meta.dirname, "../../assets/harness");
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const noop = () => {};
const asyncNoop = async () => {};
const activeCleanups = [];
const moduleExportInfoCache = new Map();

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
  let resolvePromise, rejectPromise;
  const promise = new Promise((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function flushMicrotasks() {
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

// 通过原生 ESM import() 加载真实模块获取具名导出与运行时类型（走 Node 内核加载器，零源码文本读取）。
async function probeModuleExportInfo(spec) {
  const rel = String(spec || "").replace(/^\/+/, "");
  if (moduleExportInfoCache.has(rel)) return moduleExportInfoCache.get(rel);
  if (!/\.m?js$/i.test(rel)) {
    const empty = new Map();
    moduleExportInfoCache.set(rel, empty);
    return empty;
  }
  const absPath = resolve(HARNESS_ASSET_ROOT, rel);
  if (!existsSync(absPath)) {
    const empty = new Map();
    moduleExportInfoCache.set(rel, empty);
    return empty;
  }
  const run = async () => {
    if (moduleExportInfoCache.has(rel)) return moduleExportInfoCache.get(rel);
    const probeGlobals = createExportProbeGlobals();
    const saved = [];
    for (const [key, value] of Object.entries(probeGlobals)) {
      const existed = Object.prototype.hasOwnProperty.call(globalThis, key);
      const desc = existed ? Object.getOwnPropertyDescriptor(globalThis, key) : undefined;
      saved.push([key, existed, desc]);
      Object.defineProperty(globalThis, key, { value, writable: true, enumerable: true, configurable: true });
    }
    const info = new Map();
    try {
      const mod = await import(pathToFileURL(absPath).href);
      for (const name of Object.keys(mod)) {
        if (name === "default") continue;
        const val = mod[name];
        if (typeof val === "function") info.set(name, "fn");
        else if (val instanceof Map) info.set(name, "map");
        else if (val instanceof Set) info.set(name, "set");
        else if (val instanceof WeakMap) info.set(name, "weakmap");
        else info.set(name, "val");
      }
    } finally {
      for (let i = saved.length - 1; i >= 0; i--) {
        const [key, existed, desc] = saved[i];
        if (existed && desc) Object.defineProperty(globalThis, key, desc);
        else delete globalThis[key];
      }
    }
    moduleExportInfoCache.set(rel, info);
    return info;
  };
  const task = moduleExportProbeQueue.then(run, run);
  moduleExportProbeQueue = task.catch(() => {});
  return task;
}

function prepareBoundaryMocks(mocks = {}) {
  const prepared = {};
  for (const [spec, value] of Object.entries(mocks || {})) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      prepared[spec] = value;
      continue;
    }
    const clone = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc) Object.defineProperty(clone, key, desc);
    }
    prepared[spec] = clone;
  }
  return prepared;
}

function createHarnessModuleLoader({ mocks = {}, globals = {}, assetRoot } = {}) {
  const preparedMocks = prepareBoundaryMocks(mocks);
  const shouldPad = !assetRoot || resolve(assetRoot) === HARNESS_ASSET_ROOT;
  const mockEntries = shouldPad ? Object.entries(preparedMocks) : [];
  const rawLoader = rawCreateHarnessModuleLoader({
    mocks: preparedMocks,
    globals,
    ...(assetRoot ? { assetRoot } : {}),
  });
  let padPromise = null;
  const ensurePadded = () => {
    if (!padPromise) {
      padPromise = (async () => {
        for (const [spec, clone] of mockEntries) {
          if (!clone || typeof clone !== "object" || Array.isArray(clone)) continue;
          const exportInfo = await probeModuleExportInfo(spec);
          for (const [name, kind] of exportInfo.entries()) {
            if (Object.prototype.hasOwnProperty.call(clone, name)) continue;
            if (kind === "fn") clone[name] = noop;
            else if (kind === "map") clone[name] = new Map();
            else if (kind === "set") clone[name] = new Set();
            else if (kind === "weakmap") clone[name] = new WeakMap();
            else clone[name] = undefined;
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

function createBuiltinThemeFetch() {
  return async url => {
    const clean = String(url || "").replace(/^\//, "");
    if (!clean.endsWith(".json")) throw new Error(`只允许加载主题 JSON 资源: ${clean}`);
    const text = readFileSync(resolve(HARNESS_ASSET_ROOT, clean), "utf8");
    return {
      ok: true,
      status: 200,
      async json() { return JSON.parse(text); },
      async text() { return text; },
    };
  };
}

function createEventTarget() {
  const map = new Map();
  return {
    listeners: map,
    addEventListener(type, fn, opts) {
      if (typeof fn !== "function") return;
      const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
      const once = typeof opts === "object" && Boolean(opts?.once);
      const signal = typeof opts === "object" ? opts?.signal : null;
      if (signal?.aborted) return;
      if (!map.has(type)) map.set(type, []);
      const entry = { fn, capture, once };
      map.get(type).push(entry);
      if (signal) {
        signal.addEventListener?.("abort", () => {
          const list = map.get(type);
          if (list) map.set(type, list.filter(item => item !== entry));
        }, { once: true });
      }
    },
    removeEventListener(type, fn, opts) {
      const list = map.get(type);
      if (!list) return;
      const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
      map.set(type, list.filter(item => !(item.fn === fn && item.capture === capture)));
    },
    dispatch(type, event = {}, { captureOnly = false, bubbleOnly = false } = {}) {
      const list = [...(map.get(type) || [])];
      const evt = event && typeof event === "object" ? event : {};
      evt.type ??= type;
      if (evt.defaultPrevented === undefined) evt.defaultPrevented = false;
      if (typeof evt.preventDefault !== "function") evt.preventDefault = function () { this.defaultPrevented = true; };
      if (typeof evt.stopPropagation !== "function") evt.stopPropagation = noop;
      if (typeof evt.stopImmediatePropagation !== "function") evt.stopImmediatePropagation = function () { this._immediateStopped = true; };
      for (const entry of list) {
        if (captureOnly && !entry.capture) continue;
        if (bubbleOnly && entry.capture) continue;
        if (entry.once) {
          const cur = map.get(type);
          if (cur) map.set(type, cur.filter(item => item !== entry));
        }
        entry.fn(evt);
        if (evt._immediateStopped) break;
      }
      return evt;
    },
  };
}

function matchesSimpleSelector(node, rawSelector) {
  const part = String(rawSelector || "").trim();
  if (!part || !node || node.nodeType === 3) return false;
  if (part === "*") return true;
  let rest = part;

  // 处理 :not(...)
  const notRegex = /:not\(([^)]+)\)/g;
  let notMatch;
  while ((notMatch = notRegex.exec(part))) {
    if (matchesSimpleSelector(node, notMatch[1])) return false;
  }
  rest = rest.replace(/:not\([^)]+\)/g, "");

  if (rest.includes(":popover-open")) {
    if (!node._popoverOpen) return false;
    rest = rest.replace(/:popover-open/g, "");
  }
  if (rest.includes(":disabled")) {
    if (!node.disabled) return false;
    rest = rest.replace(/:disabled/g, "");
  }

  // 属性选择器 [k="v"] 或 [k]
  const attrRegex = /\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let attrMatch;
  while ((attrMatch = attrRegex.exec(rest))) {
    const [, attrName, dq, sq, bare] = attrMatch;
    const expected = dq ?? sq ?? bare;
    let hasAttr = node.hasAttribute?.(attrName) ?? false;
    let actual = node.getAttribute?.(attrName) ?? null;
    if (attrName === "hidden" && node.hidden) { hasAttr = true; actual = ""; }
    if (attrName === "inert" && node.inert) { hasAttr = true; actual = ""; }
    if (attrName === "open" && node.open) { hasAttr = true; actual = ""; }
    if (attrName === "disabled" && node.disabled) { hasAttr = true; actual = ""; }
    if (expected === undefined) {
      if (!hasAttr) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  rest = rest.replace(attrRegex, "");

  // ID 选择器 #foo
  const idMatches = rest.match(/#[a-zA-Z0-9_-]+/g) || [];
  for (const idToken of idMatches) {
    if (node.id !== idToken.slice(1)) return false;
  }
  rest = rest.replace(/#[a-zA-Z0-9_-]+/g, "");

  // 类选择器 .foo
  const clsMatches = rest.match(/\.[a-zA-Z0-9_-]+/g) || [];
  const nodeClasses = new Set(String(node.className || "").split(/\s+/).filter(Boolean));
  for (const clsToken of clsMatches) {
    if (!nodeClasses.has(clsToken.slice(1))) return false;
  }
  rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, "");

  // 标签选择器
  const tagToken = rest.trim();
  if (tagToken && node.tag !== tagToken.toLowerCase()) return false;
  return true;
}

function matchesSelector(node, selector) {
  return String(selector || "").split(",").some(item => {
    const tokens = item.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return false;
    if (!matchesSimpleSelector(node, tokens.at(-1))) return false;
    let cur = node.parentElement;
    for (let i = tokens.length - 2; i >= 0; i--) {
      while (cur && !matchesSimpleSelector(cur, tokens[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  });
}

function createDomEnv({
  defaultRect = () => ({ left: 100, top: 100, right: 324, bottom: 420, width: 224, height: 320 }),
  onStyleWrite = null,
  canvasContext = null,
} = {}) {
  const docEvents = createEventTarget();
  const winEvents = createEventTarget();

  class DomNode {
    constructor(tag = "div", className = "", text = "") {
      this.tag = String(tag || "div").toLowerCase();
      this.tagName = this.tag.toUpperCase();
      this.nodeType = this.tag === "#text" ? 3 : 1;
      this._classSet = new Set(String(className || "").split(/\s+/).filter(Boolean));
      this._ownText = text == null ? "" : String(text);
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this._attrs = new Map();
      this.dataset = {};
      this._listeners = createEventTarget();
      this._styleProps = new Map();
      this._captures = new Set();
      this._popoverOpen = false;
      this.replaceCount = 0;
      this.id = "";
      this.type = "";
      this.value = "";
      this.title = "";
      this.placeholder = "";
      this.name = "";
      this.src = "";
      this.alt = "";
      this.scope = "";
      this.colSpan = 1;
      this.rowSpan = 1;
      this.innerHTML = "";
      this.checked = false;
      this.disabled = false;
      this.readOnly = false;
      this.hidden = false;
      this.inert = false;
      this.open = false;
      this.isConnected = true;
      this.tabIndex = 0;
      this.scrollTop = 0;
      this.offsetWidth = 0;
      this.clientWidth = 0;
      this.rect = null;

      const rawStyle = {
        setProperty: (k, v) => {
          this._styleProps.set(k, String(v));
          rawStyle[k] = String(v);
          onStyleWrite?.(this, k, String(v));
        },
        getPropertyValue: k => this._styleProps.get(k) ?? (rawStyle[k] != null ? String(rawStyle[k]) : ""),
        removeProperty: k => { this._styleProps.delete(k); delete rawStyle[k]; },
      };
      this.style = onStyleWrite
        ? new Proxy(rawStyle, {
          set: (target, prop, value) => {
            if (typeof prop === "string" && !["setProperty", "getPropertyValue", "removeProperty"].includes(prop)) {
              onStyleWrite(this, prop, value);
            }
            target[prop] = value;
            return true;
          },
        })
        : rawStyle;

      const self = this;
      this.classList = {
        add(...names) { for (const n of names) if (n) self._classSet.add(n); },
        remove(...names) { for (const n of names) self._classSet.delete(n); },
        toggle(name, force) {
          const on = force === undefined ? !self._classSet.has(name) : Boolean(force);
          if (on) self._classSet.add(name);
          else self._classSet.delete(name);
          return on;
        },
        contains: name => self._classSet.has(name),
      };
    }
    get className() { return [...this._classSet].join(" "); }
    set className(value) {
      this._classSet = new Set(String(value || "").split(/\s+/).filter(Boolean));
    }
    get textContent() {
      return this._ownText + this.children.map(child => child?.textContent ?? "").join("");
    }
    set textContent(value) {
      this._ownText = value == null ? "" : String(value);
      for (const child of this.children) {
        if (child && typeof child === "object") child.parentElement = child.parentNode = null;
      }
      this.children = [];
    }
    get childElementCount() { return this.children.length; }
    get firstElementChild() { return this.children[0] || null; }
    get attributes() { return this._attrs; }
    append(...items) {
      for (const item of items) {
        if (item == null || item === false) continue;
        if (typeof item === "string" || typeof item === "number") {
          this._ownText += String(item);
          continue;
        }
        if (item.parentElement && item.parentElement !== this) {
          const prev = item.parentElement;
          prev.children = prev.children.filter(child => child !== item);
        }
        item.parentElement = this;
        item.parentNode = this;
        item.isConnected = true;
        this.children.push(item);
      }
    }
    prepend(...items) {
      const valid = items.filter(item => item && typeof item === "object");
      for (const item of valid) {
        item.parentElement = this;
        item.parentNode = this;
        item.isConnected = true;
      }
      this.children.unshift(...valid);
    }
    insertBefore(item, ref) {
      if (!item || typeof item !== "object") return item;
      if (item.parentElement) {
        item.parentElement.children = item.parentElement.children.filter(child => child !== item);
      }
      item.parentElement = this;
      item.parentNode = this;
      item.isConnected = true;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, item);
      else this.children.push(item);
      return item;
    }
    removeChild(item) {
      const idx = this.children.indexOf(item);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        item.parentElement = null;
        item.parentNode = null;
      }
      return item;
    }
    replaceChildren(...items) {
      this.replaceCount += 1;
      this._ownText = "";
      for (const child of this.children) {
        if (child && typeof child === "object") child.parentElement = child.parentNode = null;
      }
      this.children = [];
      this.append(...items);
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter(child => child !== this);
      }
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = false;
    }
    before(...items) {
      if (!this.parentElement) return;
      for (const item of items) this.parentElement.insertBefore(item, this);
    }
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some(child => child?.contains?.(target));
    }
    matches(selector) { return matchesSelector(this, selector); }
    closest(selector) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (matchesSelector(cur, selector)) return cur;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.children || []) {
          if (matchesSelector(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    setAttribute(name, value) {
      const str = String(value);
      this._attrs.set(name, str);
      if (name === "id") this.id = str;
      else if (name.startsWith("data-")) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = str;
      }
    }
    getAttribute(name) {
      if (this._attrs.has(name)) return this._attrs.get(name);
      if (name === "id" && this.id) return this.id;
      if (name.startsWith("data-")) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        if (camel in this.dataset) return String(this.dataset[camel]);
      }
      return null;
    }
    hasAttribute(name) { return this.getAttribute(name) !== null; }
    removeAttribute(name) {
      this._attrs.delete(name);
      if (name.startsWith("data-")) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        delete this.dataset[camel];
      }
    }
    addEventListener(type, fn, opts) { this._listeners.addEventListener(type, fn, opts); }
    removeEventListener(type, fn, opts) { this._listeners.removeEventListener(type, fn, opts); }
    dispatchEvent(event) {
      const evt = typeof event === "string"
        ? { type: event, target: this }
        : { target: this, ...event };
      return this._listeners.dispatch(evt.type, evt);
    }
    click(event) {
      if (this.disabled) return;
      const evt = event || { target: this, preventDefault() {}, stopPropagation() {} };
      this.onclick?.(evt);
      this._listeners.dispatch("click", evt);
    }
    focus() {
      document.activeElement = this;
      this.onfocus?.();
    }
    blur() {
      if (document.activeElement === this) document.activeElement = document.body;
      this.onblur?.();
    }
    scrollIntoView() {}
    setSelectionRange() {}
    showPopover() { this._popoverOpen = true; }
    hidePopover() { this._popoverOpen = false; }
    setPointerCapture(id) { this._captures.add(id); }
    hasPointerCapture(id) { return this._captures.has(id); }
    releasePointerCapture(id) { this._captures.delete(id); }
    getContext(kind) {
      if (this.tag === "canvas" && kind === "2d") {
        return typeof canvasContext === "function" ? canvasContext() : canvasContext;
      }
      return null;
    }
    getBoundingClientRect() {
      if (this.rect) {
        const left = this.rect.left ?? 0;
        const top = this.rect.top ?? 0;
        const width = this.rect.width ?? ((this.rect.right ?? left) - left);
        const height = this.rect.height ?? ((this.rect.bottom ?? top) - top);
        return {
          left, top, width, height,
          right: this.rect.right ?? (left + width),
          bottom: this.rect.bottom ?? (top + height),
        };
      }
      return defaultRect(this);
    }
  }

  const documentElement = new DomNode("html");
  const body = new DomNode("body");
  documentElement.append(body);

  const document = {
    documentElement,
    body,
    activeElement: body,
    hidden: false,
    createElement: tag => new DomNode(tag),
    getElementById(id) {
      const walk = node => {
        if (node.id === id) return node;
        for (const child of node.children || []) {
          const hit = walk(child);
          if (hit) return hit;
        }
        return null;
      };
      return walk(body);
    },
    querySelector: sel => documentElement.querySelector(sel),
    querySelectorAll: sel => documentElement.querySelectorAll(sel),
    addEventListener: (type, fn, opts) => docEvents.addEventListener(type, fn, opts),
    removeEventListener: (type, fn, opts) => docEvents.removeEventListener(type, fn, opts),
    dispatch: (type, event, opts) => docEvents.dispatch(type, event, opts),
    dispatchEvent: evt => {
      const type = typeof evt === "string" ? evt : evt?.type;
      if (type) docEvents.dispatch(type, typeof evt === "object" ? evt : {});
      return true;
    },
  };

  const windowObj = {
    innerWidth: 1200,
    innerHeight: 800,
    visualViewport: null,
    document,
    addEventListener: (type, fn, opts) => winEvents.addEventListener(type, fn, opts),
    removeEventListener: (type, fn, opts) => winEvents.removeEventListener(type, fn, opts),
    dispatch: (type, event, opts) => winEvents.dispatch(type, event, opts),
    dispatchEvent: evt => {
      const type = typeof evt === "string" ? evt : evt?.type;
      if (type) winEvents.dispatch(type, typeof evt === "object" ? evt : {});
      return true;
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  };

  const element = (tag, className = "", text = "") => {
    const n = new DomNode(tag, className, text);
    return n;
  };
  const button = (text = "", label = "", onclick = null, className = "") => {
    const n = new DomNode("button", className, text);
    n.type = "button";
    if (label) {
      n.title = label;
      n.setAttribute("aria-label", label);
    }
    if (typeof onclick === "function") n.onclick = onclick;
    return n;
  };

  return { DomNode, document, window: windowObj, body, documentElement, element, button, docEvents, winEvents };
}

function collectNodes(root) {
  return root ? [root, ...(root.children || []).flatMap(collectNodes)] : [];
}

// ---- 夹具 1：真实 assets/harness/session-files.js 富文本/表格预览 ----

async function richFileHarness() {
  const dom = createDomEnv();
  const loader = createHarnessModuleLoader({
    mocks: {
      "channels.js": {},
      "markdown.js": {},
      "attachments.js": { safeInlineImageSource: value => value },
      "ui/button.js": {},
      "ui/input.js": {},
      "ui/icons.js": { icon: name => dom.element("span", `ui-icon ${name}`) },
      "ui/file-icons.js": {},
      "ui/popup.js": { activePopup: null, pendingPopup: null },
      "ui/mobile-screen.js": {},
      "file-preview.js": {},
    },
    globals: {
      document: dom.document,
      window: dom.window,
      getComputedStyle: () => ({ fontFamily: "sans-serif" }),
    },
  });
  const mod = await loader.importModule("session-files.js");
  return {
    mod,
    dom,
    all: collectNodes,
  };
}

// ---- 测试 1–8：表格与文档预览（真实 session-files.js） ----

test("表格文档预览验证结构与总量，拒绝错误行号、越界列和未知内容块", async () => {
  const h = await richFileHarness();
  const value = { kind: "spreadsheet", sheets: [{
    name: "中文表", columnCount: 2, truncated: false,
    rows: [{ number: 1, cells: ["号码", "说明"] }, { number: 1048576, cells: ["00123", "<script>"] }],
  }] };
  assert.equal(h.mod.validRichFilePreview(value), true);
  for (const change of [
    value => value.sheets[0].rows[1].number = 1,
    value => value.sheets[0].rows[1].number = -1,
    value => value.sheets[0].columnCount = 101,
    value => value.sheets[0].rows[1].cells = [1],
    value => value.sheets[0].rows[1].cells = ["x".repeat(16385)],
    value => value.sheets = Array.from({ length: 21 }, () => value.sheets[0]),
  ]) {
    const invalid = structuredClone(value); change(invalid);
    assert.equal(h.mod.validRichFilePreview(invalid), false);
  }
  const document = { kind: "document", sections: [{ title: "第 1 页", blocks: [
    { kind: "heading", text: "标题" }, { kind: "paragraph", text: "正文" },
    { kind: "table", rows: [["单元格"]] },
  ] }] };
  assert.equal(h.mod.validRichFilePreview(document), true);
  document.sections[0].blocks.push({ kind: "html", text: "<script>" });
  assert.equal(h.mod.validRichFilePreview(document), false);
});


test("CSV、TSV、ODS 的空布局数组可预览，缺省列宽与完整列宽兼容，残缺列宽仍拒绝", async () => {
  const h = await richFileHarness();
  // 对齐 SheetBuilder::finish 实际序列化：无原始列宽时返回 []，不能只测省略字段的手写响应。
  const value = { kind: "spreadsheet", sheets: [{
    name: "工作表", columnCount: 3, truncated: false, merges: [], columnWidths: [], styles: [],
    rows: [{ number: 1, cells: ["名称", "号码", "说明"] },
      { number: 2, cells: ["示例", "001234", "换行\n逗号,引号"] }, { number: 3, cells: ["短行"] }],
  }] };
  assert.equal(h.mod.validRichFilePreview(value), true);
  const root = h.mod.renderRichFilePreview(value, { layout: "original" }), nodes = h.all(root);
  assert.equal(nodes.find(node => node.tag === "table").style.width, "calc(360px + var(--sheet-row-number-width,44px))");
  assert.deepEqual(nodes.filter(node => node.tag === "col").map(node => node.style.width),
    ["var(--sheet-row-number-width,44px)", "120px", "120px", "120px"]);
  assert.equal(nodes.some(node => node.tag === "td" && node.textContent === "001234"), true);
  assert.equal(nodes.some(node => node.tag === "td" && node.textContent === "换行\n逗号,引号"), true);
  for (const columnWidths of [undefined, null, [], [1, 32, 480], [54, 120, 180]]) {
    const compatible = structuredClone(value);
    compatible.sheets[0].columnWidths = columnWidths;
    assert.equal(h.mod.validRichFilePreview(compatible), true);
  }
  for (const columnWidths of [[120], [120, 120, 120, 120], [120, 0, 120],
    [120, 481, 120], [120, 120.5, 120], ["120", 120, 120], ""]) {
    const invalid = structuredClone(value);
    invalid.sheets[0].columnWidths = columnWidths;
    assert.equal(h.mod.validRichFilePreview(invalid), false);
  }
});


test("Excel 多表切换和每页100行保留页码，空表与稀疏行号可以阅读", async () => {
  const h = await richFileHarness(), state = {};
  const value = { kind: "spreadsheet", sheets: [
    { name: "数据", columnCount: 2, truncated: false,
      rows: Array.from({ length: 215 }, (_, index) => ({ number: index + 1000, cells: [`row-${index}`, "00123"] })) },
    { name: "空表", columnCount: 0, truncated: false, rows: [] },
  ] };
  let changes = 0;
  const root = h.mod.renderRichFilePreview(value, state, () => changes++);
  const find = predicate => h.all(root).filter(predicate);
  assert.equal(find(node => node.tag === "td").length, 200);
  assert.equal(find(node => node.tag === "th" && node.scope === "row")[0].textContent, "1000");
  find(node => node.tag === "button" && node.getAttribute("aria-label") === "下一页")[0].click();
  assert.equal(state.page, 1);
  assert.equal(find(node => node.tag === "td")[0].textContent, "row-100");
  const restored = h.mod.renderRichFilePreview(value, { ...state });
  assert.equal(h.all(restored).find(node => node.tag === "td").textContent, "row-100");
  find(node => node.getAttribute("role") === "tab" && node.textContent === "空表")[0].click();
  assert.equal(state.sheet, 1);
  assert.equal(state.page, 0);
  assert.equal(find(node => node.tag === "p" && node.textContent === "此表格为空").length, 1);
  assert.equal(changes, 2);
  // 通过渲染 27 列表头验证第 27 列（索引 26）列标计算为 "AA"。
  const wide = h.mod.renderRichFilePreview({
    kind: "spreadsheet",
    sheets: [{ name: "宽表", columnCount: 27, truncated: false, rows: [{ number: 1, cells: ["a"] }] }],
  });
  const colHeaders = h.all(wide).filter(node => node.tag === "th" && node.scope === "col" && node.textContent);
  assert.equal(colHeaders[26].textContent, "AA");
});


test("文档正文和表格中的HTML只作为文字，不创建脚本、图片或外链", async () => {
  const h = await richFileHarness();
  const source = '<img src="https://example.invalid" onerror="alert(1)"><script>bad()</script>';
  const value = { kind: "document", sections: [{ title: "文档", blocks: [
    { kind: "paragraph", text: source }, { kind: "table", rows: [[source, "00123"]] },
  ] }] };
  const root = h.mod.renderRichFilePreview(value), nodes = h.all(root);
  assert.equal(nodes.filter(node => ["img", "script", "iframe", "a"].includes(node.tag)).length, 0);
  assert.equal(nodes.filter(node => node.textContent === source).length, 2);
  assert.equal(nodes.some(node => node.tag === "td" && node.textContent === "00123"), true);
});


test("Excel 合并范围保留横纵跨度、固定列宽和跨页左上角内容，不复制被覆盖的空格", async () => {
  const h = await richFileHarness(), rows = Array.from({ length: 105 }, (_, index) => ({
    number: index + 1, cells: index === 0 ? ["横向标题", "", "第三列"]
      : index === 98 ? ["纵向合并", "", "值"] : ["", "", `row-${index + 1}`],
  }));
  const sheet = { name: "合并表", columnCount: 3, truncated: false,
    columnWidths: [54, 96, 130], rows, merges: [
      { startRow: 1, endRow: 1, startColumn: 0, endColumn: 1 },
      { startRow: 99, endRow: 103, startColumn: 0, endColumn: 1 },
    ] };
  const value = { kind: "spreadsheet", sheets: [sheet] };
  assert.equal(h.mod.validRichFilePreview(value), true);
  const root = h.mod.renderRichFilePreview(value, { layout: "original" });
  let cells = h.all(root).filter(node => node.tag === "td");
  const heading = cells.find(node => node.textContent === "横向标题");
  assert.equal(heading.colSpan, 2); assert.equal(heading.rowSpan, 1);
  assert.equal(cells.filter(node => node.getAttribute("data-row") === "1").length, 2);
  const merged = cells.find(node => node.textContent === "纵向合并");
  assert.equal(merged.rowSpan, 2); assert.equal(merged.colSpan, 2);
  assert.equal(h.all(root).find(node => node.tag === "table").style.width, "calc(280px + var(--sheet-row-number-width,44px))");
  assert.deepEqual(h.all(root).filter(node => node.tag === "col").map(node => node.style.width),
    ["var(--sheet-row-number-width,44px)", "54px", "96px", "130px"]);
  h.all(root).find(node => node.tag === "button" && node.getAttribute("aria-label") === "下一页").click();
  cells = h.all(root).filter(node => node.tag === "td");
  const continued = cells.find(node => node.textContent === "纵向合并");
  assert.equal(continued.rowSpan, 3);
  assert.equal(continued.getAttribute("data-row"), "101");
  assert.equal(cells.filter(node => node.getAttribute("data-row") === "102").length, 1);
  assert.equal(sheet.rows[100].cells[0], "", "分页渲染不能改写原始数据");
  for (const change of [
    sheet => sheet.merges.push({ ...sheet.merges[0] }),
    sheet => sheet.merges[0].endColumn = 3,
    sheet => sheet.merges[0].endRow = 10000,
    sheet => sheet.columnWidths[0] = -1,
    sheet => sheet.rows = sheet.rows.filter(row => row.number !== 100),
  ]) {
    const invalid = structuredClone(value); change(invalid.sheets[0]);
    assert.equal(h.mod.validRichFilePreview(invalid), false);
  }
});


test("Excel 原始背景字号和文字效果按样式索引应用，行数交给文件大小信息行", async () => {
  const h = await richFileHarness(), style = {
    background: "#17365D", color: "#FFFFFF", fontSize: 16,
    bold: true, italic: true, underline: true, strike: false,
    horizontal: "center", vertical: "middle", wrap: true,
  };
  const value = { kind: "spreadsheet", sheets: [{ name: "样式", columnCount: 2, truncated: false,
    rows: [{ number: 1, cells: ["标题", ""], styleIds: [0, 0] }],
    styles: [style], merges: [{ startRow: 1, endRow: 1, startColumn: 0, endColumn: 1 }],
  }] };
  assert.equal(h.mod.validRichFilePreview(value), true);
  let range;
  const root = h.mod.renderRichFilePreview(value, {}, null, { onRange: value => { range = value; } });
  const cell = h.all(root).find(node => node.tag === "td");
  assert.equal(cell.style.backgroundColor, "#17365D");
  assert.equal(cell.style.color, "#FFFFFF");
  assert.match(cell.style.fontSize, /file-reading-font-size/);
  assert.equal(cell.style.fontWeight, "700");
  assert.equal(cell.style.fontStyle, "italic");
  assert.equal(cell.style.textAlign, "center");
  assert.equal(cell.style.verticalAlign, "middle");
  assert.equal(h.all(range).some(node => node.textContent === "1–1 / 1 行"), true);
  assert.equal(h.all(root).some(node => node.textContent === "1–1 / 1 行"), false);
  for (const change of [
    value => value.sheets[0].styles[0].background = "url(https://example.invalid)",
    value => value.sheets[0].styles[0].fontSize = 1000,
    value => value.sheets[0].rows[0].styleIds = [10, 0],
  ]) {
    const invalid = structuredClone(value); change(invalid);
    assert.equal(h.mod.validRichFilePreview(invalid), false);
  }
});


test("原始布局使用文件行高，自动换行允许增高，紧凑布局解除文件固定高度", async () => {
  const h = await richFileHarness(), value = { kind: "spreadsheet", sheets: [{
    name: "尺寸", columnCount: 2, columnWidths: [480, 200], defaultRowHeight: 24, truncated: false,
    rows: [{ number: 1, height: 80, cells: ["短", "一行\n第二行"] }, { number: 2, cells: ["末行", "值"] }],
  }] };
  assert.equal(h.mod.validRichFilePreview(value), true);
  const fixed = h.mod.renderRichFilePreview(value, { layout: "original", wrap: false });
  const fixedCells = h.all(fixed).filter(node => node.className === "session-files-cell-content");
  assert.equal(fixedCells[0].style.height, "79px");
  assert.equal(fixedCells[2].style.height, "23px");
  assert.equal(h.all(fixed).find(node => node.tag === "td").style.whiteSpace, "pre");
  const wrapped = h.mod.renderRichFilePreview(value, { layout: "original", wrap: true });
  assert.equal(h.all(wrapped).find(node => node.className === "session-files-cell-content").style.minHeight, "79px");
  assert.equal(h.all(wrapped).find(node => node.tag === "td").style.whiteSpace, "pre-wrap");
  const compact = h.mod.renderRichFilePreview(value, { layout: "compact", wrap: true });
  assert.equal(h.all(compact).find(node => node.className === "session-files-cell-content").style.height, undefined);
  assert.equal(h.all(compact).find(node => node.className === "session-files-cell-content").style.minHeight, undefined);
  assert.equal(h.all(compact).find(node => node.tag === "table").getAttribute("data-layout"), "compact");
  assert.equal(h.all(compact).filter(node => node.tag === "col")[1].style.width.startsWith("clamp(48px,"), true);
  for (const change of [
    value => value.sheets[0].rows[0].height = 0,
    value => value.sheets[0].rows[0].height = Infinity,
    value => value.sheets[0].rows[0].height = "80",
    value => value.sheets[0].defaultRowHeight = 2049,
    value => value.sheets[0].defaultRowHeight = -1,
  ]) {
    const invalid = structuredClone(value); change(invalid);
    assert.equal(h.mod.validRichFilePreview(invalid), false);
  }
});


test("紧凑列宽测量整张表且有上限，合并标题分摊宽度，翻页不跳变", async () => {
  const h = await richFileHarness(), measure = text => text.length * 10;
  const rows = [{ number: 1, cells: ["合并标题".repeat(10), "", "短"] },
    { number: 2, cells: ["A", "B", "多".repeat(100)] }];
  const widths = h.mod.compactSpreadsheetWidths(rows, 3, [],
    [{ startRow: 1, endRow: 1, startColumn: 0, endColumn: 1 }], measure);
  assert.equal(widths[0], widths[1], "合并标题不能只撑宽 A 列");
  assert.match(widths[0], /^clamp\(48px,calc\(/);
  assert.match(widths[2], /,480px\)$/);
  const value = { kind: "spreadsheet", sheets: [{
    name: "跨页", columnCount: 1, columnWidths: [480], truncated: false,
    rows: Array.from({ length: 105 }, (_, index) => ({ number: index + 1, cells: [index === 104 ? "很长的末页内容".repeat(30) : "短"] })),
  }] }, state = { layout: "compact", wrap: false };
  const root = h.mod.renderRichFilePreview(value, state);
  const firstWidth = h.all(root).find(node => node.tag === "table").style.width;
  h.all(root).find(node => node.getAttribute("aria-label") === "下一页").click();
  assert.equal(h.all(root).find(node => node.tag === "table").style.width, firstWidth);
  assert.equal(state.layout, "compact");
  assert.equal(state.wrap, false);
  assert.equal(state.page, 1);
});

// ---- 夹具 2：真实 assets/harness/features/session/capabilities.js ----

async function capabilitiesHarness({
  session = { readOnly: false, capabilities: {} },
  selectedId = null,
  thread = null,
  creating = false,
  turns = new Map(),
  relatedSessionView = null,
  relatedThreadViews = new Map(),
} = {}) {
  const mainState = { selectedId, thread, creating, turns };
  const relatedState = { relatedSessionView, relatedThreadViews };
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": { $: () => null },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getConversationPanesForThread: () => [],
        getSubscribedConversationPanes: () => [],
      },
      "features/composer/creation-state.js": { creationBackend: "codex" },
      "features/session/related-state.js": {
        get relatedSessionView() { return relatedState.relatedSessionView; },
        get relatedThreadViews() { return relatedState.relatedThreadViews; },
        relatedNavigationOwner: "owner-1",
        syncRelatedMenuCapabilities: noop,
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
    },
  });
  const [stateMod, capsMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/session/capabilities.js"),
  ]);
  stateMod.setNativeConnectionVersion(1);
  stateMod.setSession(session);
  return { stateMod, capsMod, mainState, relatedState, session };
}

// ---- 测试 9–11：子智能体能力、computer-use 与全局 Escape ----

test("服务子智能体按独立能力启用，旧后台保持禁用且子会话始终只读", async () => {
  const session = { readOnly: false, capabilities: {} };
  const h = await capabilitiesHarness({
    session,
    selectedId: "child",
    thread: { id: "child", viewKind: "subagent", readOnly: true },
  });
  assert.equal(h.capsMod.subagentsEnabled(), false);
  session.capabilities.serviceSubagents = true;
  assert.equal(h.capsMod.subagentsEnabled(), true);
  assert.equal(h.capsMod.sideThreadsEnabled(), false);
  session.capabilities.serviceSideThreads = true;
  assert.equal(h.capsMod.sideThreadsEnabled(), true);
  assert.equal(h.capsMod.threadReadOnly(), true);
  assert.equal(h.capsMod.threadReadOnly("main"), false);
  delete session.capabilities.serviceSubagents;
  assert.equal(h.capsMod.subagentsEnabled(), false);
});


test("只把活跃 computer-use 工具识别为 Escape 关闭目标，不误判普通工具", async () => {
  const turns = new Map();
  const h = await capabilitiesHarness({ turns });
  const active = item => ({ id: "tool", status: "inProgress", ...item });
  turns.set("ordinary", { status: "inProgress", items: [
    { id: "shell", type: "commandExecution", status: "inProgress" }
  ] });
  assert.equal(h.capsMod.isComputerUseActive(), false);
  turns.set("browser", { status: "inProgress", items: [
    active({ pluginId: "unified-computer-use@openai-bundled" })
  ] });
  assert.equal(h.capsMod.isComputerUseActive(), true);
  turns.set("completed", { status: "completed", items: [
    { id: "tool", pluginId: "unified-computer-use@openai-bundled", status: "completed" }
  ] });
  assert.equal(h.capsMod.isComputerUseActive(), true, "旧完成轮次不能覆盖仍活跃的 computer-use 轮次");
  turns.delete("browser");
  assert.equal(h.capsMod.isComputerUseActive(), false);
});


test("全局 Escape 只在 computer-use 活跃时发送 turn interrupt", async () => {
  const dom = createDomEnv();
  const stops = [];
  const workspace = dom.element("div", "workspace");
  let computerUse = true;
  let openDialog = null;
  let returned = 0;

  dom.document.querySelector = sel => sel === "dialog[open]" ? openDialog : null;
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/datetime.js": { activeDateTimePicker: null, closeDateTimePicker: noop, isDateTimeOwnedPopup: () => false },
      "ui/dom.js": {
        $: selector => selector === ".workspace[hidden]" ? null
          : selector === ".workspace" ? workspace
          : ["#model-settings", "#skill-menu"].includes(selector) ? { hidden: true }
          : null,
        element: dom.element,
        button: dom.button,
      },
      "ui/icons.js": { icon: name => dom.element("span", `ui-icon ${name}`) },
      "ui/input.js": { createSearchInput: () => ({ wrap: dom.element("input"), input: dom.element("input"), dispose: noop }) },
      "ui/motion.js": { MOTION_EXIT_FALLBACK_MS: 120, canAnimateMotion: () => false, prefersReducedMotion: () => true, waitForMotionEnd: () => ({ cancel: noop }) },
      "ui/notice.js": { notice: noop },
      "core/pane-registry.js": {
        conversationPaneFromNode: () => null,
        getAllRegisteredConversationPanes: () => [],
        getFocusedConversationPane: () => null,
        getMainConversationPane: () => ({
          mode: "main",
          capabilities: { escComputerUseStop: true },
          stopGeneration: () => { stops.push(true); return Promise.resolve(); },
        }),
        setFocusedConversationPane: noop,
        readMainSessionState: () => ({ selectedId: "thread-a", selectionToken: "token" }),
      },
      "features/queue/queue.js": { finishQueueDrag: noop },
      "features/queue/state.js": { queueDrag: null },
      "features/session/related.js": {
        dismissSideCreation: noop,
        handleSideThreadShortcut: () => false,
        handleTransientHistoryPop: noop,
        ownsRelatedOperation: () => false,
        requestSideCreationBack: noop,
        returnToParentSession: async () => { returned++; },
        showSideCreation: noop,
        updateSideCreationStatus: noop,
      },
      "features/session/capabilities.js": {
        isComputerUseActive: () => computerUse,
      },
      "features/shell-state.js": { closeMobileSidebar: noop },
    },
    globals: {
      document: dom.document,
      window: dom.window,
    },
  });

  const [popupMod, relatedStateMod, globalInputMod] = await Promise.all([
    loader.importModule("ui/popup.js"),
    loader.importModule("features/session/related-state.js"),
    loader.importModule("features/global-input.js"),
  ]);
  globalInputMod.installGlobalInputHandlers();

  const pressEscape = (target = null) => {
    const event = {
      key: "Escape", isComposing: false, defaultPrevented: false, target,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      stopImmediatePropagation() { this._immediateStopped = true; },
    };
    dom.document.dispatch("keydown", event, { captureOnly: true });
    if (!event._immediateStopped) {
      dom.document.dispatch("keydown", event, { bubbleOnly: true });
    }
    return event;
  };

  assert.equal(pressEscape().defaultPrevented, true);
  assert.equal(stops.length, 1);
  computerUse = false;
  assert.equal(pressEscape().defaultPrevented, false);
  assert.equal(stops.length, 1);

  const dockTarget = { closest: sel => sel === ".workspace-reader" ? {} : null };
  relatedStateMod.setRelatedSessionView({ kind: "side", threadId: "side-a" });
  assert.equal(pressEscape(dockTarget).defaultPrevented, false, "侧边 Esc 不拦截默认操作，也不关闭或返回");
  assert.equal(returned, 0);
  assert.equal(stops.length, 1);

  const popupTrigger = dom.button("", "菜单");
  const popupNode = dom.element("div", "ui-popup");
  dom.body.append(popupTrigger, popupNode);
  popupMod.setActivePopup({ node: popupNode, trigger: popupTrigger, managesAria: false });
  assert.equal(pressEscape(dockTarget).defaultPrevented, true);
  assert.equal(popupMod.activePopup, null, "侧边菜单仍优先响应 Esc");

  openDialog = { open: true };
  assert.equal(pressEscape(dockTarget).defaultPrevented, false, "弹窗原生 Escape 取消不能被侧边标签阻止");
  assert.equal(returned, 0);

  openDialog = null;
  assert.equal(pressEscape().defaultPrevented, true);
  assert.equal(returned, 1, "手机整页关联会话的返回行为保持");
});

// ---- 测试 12–14：会话菜单权限代次、会话列表右键菜单、独立窗口与文件右键 ----

test("会话菜单分离子智能体读取和侧边写入，并按连接代次退役旧请求", async () => {
  const dom = createDomEnv();
  const trigger = dom.button("", "会话工具");
  dom.body.append(trigger);
  let current = {
    deviceId: "device", cacheScope: "scope", threadId: "parent", connected: true,
    subagentsEnabled: true, sideThreadsEnabled: false, relatedScope: "service:1",
  };
  const loadCalls = [];

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/icons.js": { icon: name => Object.assign(dom.element("span", `ui-icon ${name}`), { iconName: name }) },
      "ui/position.js": { menuHorizontalLeft: () => 0 },
    },
    globals: {
      document: dom.document,
      window: dom.window,
      navigator: { platform: "Win32" },
      matchMedia: () => ({ matches: false }),
      setInterval: () => 1,
      clearInterval: noop,
    },
  });
  const { mountSessionMenu } = await loader.importModule("session-menu.js");
  const api = mountSessionMenu({
    trigger,
    getContext: () => current,
    load: (threadId, signal) => {
      const gate = deferred();
      loadCalls.push({ threadId, signal, gate, scope: current.relatedScope });
      return gate.promise;
    },
    openChanges: noop,
    openFiles: noop,
    openBrowser: noop,
    createSideThread: noop,
  });
  registerCleanup(() => api.dispose());

  // 1) 仅开启 subagentsEnabled，未开启 sideThreadsEnabled：允许读取（canRead=true），侧边写入禁用（canMutate=false）
  const firstOpen = api.open();
  await flushMicrotasks();
  assert.equal(loadCalls.length, 1, "subagentsEnabled 开启时应触发读取");
  assert.equal(api.canCreateSideThread(), false, "sideThreadsEnabled 为 false 时不可写侧边会话");
  const menuLayer = dom.body.children.find(n => n.className.includes("session-related-menu-layer"));
  const findGroupByTitle = title => collectNodes(menuLayer).find(
    n => n.classList.contains("session-related-menu-group") && n.getAttribute("aria-label") === title
  );
  assert.equal(findGroupByTitle("侧边会话")?.getAttribute("aria-disabled"), "true");
  assert.equal(findGroupByTitle("子智能体")?.getAttribute("aria-disabled"), null);
  loadCalls[0].gate.resolve({
    ok: true, threadId: "parent", subagentsComplete: true,
    subagents: [{ id: "old-sa", name: "旧代次子智能体" }], completedSubagentCount: 0, sideThreads: [],
  });
  await firstOpen;
  assert.equal(api.getSubagentsSnapshot("parent")?.data.subagents[0]?.id, "old-sa");

  // 2) 重连升级 relatedScope 且开启 sideThreadsEnabled：旧连接代次缓存退役，新代次触发新读取且可读可写
  current = { ...current, sideThreadsEnabled: true, relatedScope: "service:2" };
  assert.equal(api.getSubagentsSnapshot("parent"), null, "连接代次变化后旧代次快照立即退役不可复用");
  api.updateContext();
  await flushMicrotasks();
  assert.equal(loadCalls.length, 2, "新连接代次应发起新读取");
  loadCalls[1].gate.resolve({
    ok: true, threadId: "parent", subagentsComplete: true, canCreateSideThread: true,
    subagents: [{ id: "new-sa", name: "新代次子智能体" }], completedSubagentCount: 0, sideThreads: [],
  });
  await flushMicrotasks();
  assert.equal(api.canCreateSideThread(), true, "sideThreadsEnabled 开启且已连接时允许侧边写入");
  assert.equal(api.getSubagentsSnapshot("parent")?.data.subagents[0]?.id, "new-sa");
  assert.equal(findGroupByTitle("侧边会话")?.getAttribute("aria-disabled"), null);

  // 3) 切换授权/设备后旧在途请求必须退役中止，且两项能力均关闭后不可读不可写
  current = { ...current, deviceId: "device-2", subagentsEnabled: false, sideThreadsEnabled: false };
  api.updateContext();
  await api.refresh({ background: true });
  assert.equal(loadCalls.length, 2, "两项能力均关闭后不再发起读取请求");
  assert.equal(api.canCreateSideThread(), false);
  assert.equal(api.getSubagentsSnapshot("parent"), null);
});


test("本机会话列表右键菜单固定六项顺序，复制子菜单使用工作路径与统一封装的会话 ID 格式", async () => {
  assert.equal(formatSessionIdForCopy({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    backend: "claude",
    instanceId: "claude:wsl:fixture",
    wslDistribution: "wsl-cc-us",
  }), "wsl-cc-us claude xxxxxxxx");
  assert.equal(formatSessionIdForCopy({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    backend: "claude",
    instanceId: "claude:local",
    wslDistribution: null,
  }), "claude xxxxxxxx");
  assert.equal(formatSessionIdForCopy({
    id: "antigravity-abc123",
    nativeId: "abc123",
    backend: "antigravity",
    instanceId: "antigravity:wsl:fixture",
    wslDistribution: "wsl-cc-us",
  }), "wsl-cc-us antigravity abc123");
  assert.equal(formatSessionIdForCopy({
    id: "antigravity-abc123",
    nativeId: "abc123",
    instanceId: "antigravity:local",
  }), "antigravity abc123");
  assert.equal(formatSessionIdForCopy({
    id: "codex-thread-1",
    instanceId: "codex:local",
    cwd: "\\\\wsl.localhost\\wsl-cc-us\\home\\junes",
  }), "codex codex-thread-1");
  // 大小写混合、首尾空白、nativeId 空白回退、缺省 instanceId 及冲突判定
  assert.equal(formatSessionIdForCopy({
    id: " x ",
    nativeId: "   ",
    instanceId: " CLAUDE:WSL:FIXTURE ",
    wslDistribution: " wsl-cc-us ",
  }), "wsl-cc-us claude x", "instanceId 大小写混合与 nativeId 空白回退应稳定规范化");
  assert.equal(formatSessionIdForCopy({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:local",
    wslDistribution: "wsl-cc-us",
  }), "claude xxxxxxxx", "明确本机 instanceId 不应被残留 wslDistribution 改判为 WSL");
  assert.equal(formatSessionIdForCopy({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    wslDistribution: "wsl-cc-us",
  }), "wsl-cc-us claude xxxxxxxx", "缺省 instanceId 时可按 wslDistribution 与标准 id 前缀解析");
  assert.equal(formatSessionIdForCopy({
    id: "claude-agent-01234567-89ab-4cde-8fab-0123456789ab-sub1",
    nativeId: "sub1",
  }), "claude sub1", "无 backend/instanceId 时可识别标准 Claude 子智能体 id");
  assert.equal(formatSessionIdForCopy({
    id: "antigravity-agent-parent__child",
    nativeId: "child",
  }), "antigravity child", "无 backend/instanceId 时可识别标准 Antigravity 子智能体 id");
  assert.equal(formatSessionIdForCopy({ id: "legacy-codex-id" }), "codex legacy-codex-id");
  // 畸形、矛盾、含空白/控制字符及缺失信息一律拒绝返回空串
  assert.equal(formatSessionIdForCopy({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:wsl:fixture",
  }), "", "已确认 WSL 却缺少发行版名称时不得生成不完整 ID");
  assert.equal(formatSessionIdForCopy({ nativeId: "only-native-id" }), "", "无法确认实例名称时不得生成不完整 ID");
  assert.equal(formatSessionIdForCopy({ id: "   ", nativeId: "  " }), "", "空白会话 ID 应返回空串");
  assert.equal(formatSessionIdForCopy({ id: "x", instanceId: ":wsl:fixture", wslDistribution: "wsl-cc-us" }), "",
    "冒号首位的畸形 instanceId 不得回退为 codex");
  assert.equal(formatSessionIdForCopy({ id: "x", instanceId: "claude" }), "",
    "缺少冒号的畸形 instanceId 应拒绝");
  assert.equal(formatSessionIdForCopy({ id: "x", instanceId: "claude:" }), "",
    "缺少作用域段的畸形 instanceId 应拒绝");
  assert.equal(formatSessionIdForCopy({ id: "x", instanceId: "claude:wsl", wslDistribution: "wsl-cc-us" }), "",
    "缺少标识段的残缺 WSL instanceId 不得误判为本机会话");
  assert.equal(formatSessionIdForCopy({ id: "x", instanceId: "claude:wsl:", wslDistribution: "wsl-cc-us" }), "",
    "尾随空段的残缺 WSL instanceId 应拒绝");
  assert.equal(formatSessionIdForCopy({
    id: "antigravity-abc123",
    nativeId: "abc123",
    instanceId: "antigravity:wsl:wsl-cc-us:junes",
    wslDistribution: "wsl-cc-us",
  }), "wsl-cc-us antigravity abc123", "多段 WSL instanceId 应正常识别为 WSL 会话");
  assert.equal(formatSessionIdForCopy({ id: "x", backend: "codex", instanceId: "claude:local" }), "",
    "backend 与 instanceId 前缀矛盾时应拒绝");
  assert.equal(formatSessionIdForCopy({ id: "claude-123" }), "",
    "非标 claude- 前缀且缺少 backend/instanceId 时不得误归为 codex");
  assert.equal(formatSessionIdForCopy({
    id: "x", backend: "claude", instanceId: "claude:wsl:fixture", wslDistribution: "wsl\ncc",
  }), "", "含换行/控制字符的发行版名称应拒绝");
  assert.equal(formatSessionIdForCopy({ id: "x", backend: "claude wsl" }), "", "含空格的 backend 应拒绝");
  assert.equal(formatSessionIdForCopy({ id: "x", nativeId: "bad id", backend: "claude" }), "", "含空格的 nativeId 应拒绝");

  const written = [];
  assert.equal(await copySessionId({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:wsl:fixture",
    wslDistribution: "wsl-cc-us",
  }, { writeText: async (text, opts) => { written.push({ text, opts }); return 1; } }), true);
  assert.deepEqual(written, [{ text: "wsl-cc-us claude xxxxxxxx", opts: undefined }]);
  assert.equal(await copySessionId({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:local",
  }, { silent: true, writeText: async (text, opts) => { written.push({ text, opts }); } }), true);
  assert.deepEqual(written.at(-1), { text: "claude xxxxxxxx", opts: { silent: true } });
  assert.equal(await copySessionId({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:local",
  }, { writeText: async () => false }), false);
  assert.equal(await copySessionId({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:local",
  }, { writeText: async () => { throw new Error("clipboard denied"); } }), false);
  assert.equal(await copySessionId({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:local",
  }, { writeText: null }), false);
  assert.equal(await copySessionId({
    id: "wsl-id",
    instanceId: "claude:wsl:fixture",
  }, { writeText: async text => { written.push({ text }); return true; } }), false);
  assert.equal(written.length, 2, "无效或不完整会话 ID 不应触发剪贴板写入");

  // 原生 ESM 装配边界：未提供有效 copyText 时 options=null 安全返回 false，接入后生效且与局部命名互不干扰
  let dynamicWriter = null;
  const lateCopied = [];
  const copyBoundaryLoader = createHarnessModuleLoader({
    mocks: {
      "ui/clipboard.js": {
        copyText: (value, opts) => (dynamicWriter ? dynamicWriter(value, opts) : false),
      },
    },
  });
  const isolatedCopyMod = await copyBoundaryLoader.importModule("session-id-copy.js");
  assert.equal(await isolatedCopyMod.copySessionId({ id: "t-1", instanceId: "codex:local" }, null), false);
  dynamicWriter = value => { lateCopied.push(value); return true; };
  assert.equal(await isolatedCopyMod.copySessionId({ id: "t-1", instanceId: "codex:local" }, null), true);
  assert.deepEqual(lateCopied, ["codex t-1"]);

  // 加载真实 features/sidebar/list.js 验证 threadMenuOptions 六项固定顺序与禁用态
  const copied = [];
  const listLoader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {},
      "ui/clipboard.js": { copyText: value => { copied.push(value); return true; } },
      "ui/icons.js": {},
      "ui/notice.js": {},
      "ui/popup.js": {},
      "ui/select.js": {},
      "core/actions.js": {},
      "core/pane-registry.js": { readMainSessionState: () => ({}) },
      "core/util.js": {},
      "features/api.js": {},
      "features/appearance/theme.js": { appearance: {} },
      "features/composer/creation-state.js": {},
      "features/composer/drafts.js": {},
      "features/composer/new-chat.js": {},
      "features/conversation/selection-state.js": {},
      "features/conversation/selection.js": {},
      "features/messages/user-content.js": {},
      "features/session/capabilities.js": {},
      "features/session/connection-state.js": {},
      "features/session/instances.js": {},
      "features/session/open-in.js": {},
      "features/session/related-state.js": {},
      "features/session/thread-cache.js": {},
      "features/settings/shared-state.js": {},
      "features/shell-state.js": {},
      "features/sidebar/actions.js": {},
      "features/sidebar/deletion-state.js": {},
      "features/sidebar/filters.js": {},
      "features/sidebar/list-state.js": {},
      "features/sidebar/thread-deletion.js": {},
      "session-status.js": {},
      "background-tasks.js": {},
      "recovery-store.js": {},
      "platform.js": {},
    },
  });
  const { threadMenuOptions } = await listLoader.importModule("features/sidebar/list.js");
  const callbacks = {
    openWindow() {}, togglePinned() {}, rename() {}, deleteThread() {},
  };
  const options = threadMenuOptions({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "native-session-id", instanceId: "claude:wsl:fixture", wslDistribution: "claude-us",
    cliCommand: "wsl.exe --distribution claude-us --user junes claude attach 1234",
    cwd: "E:\\workspace\\Elves",
  }, { ...callbacks, independentWindow: true, openIn: { submenu: [], disabled: false } });
  assert.deepEqual(Array.from(options, option => option.label), [
    "重命名", "置顶", "独立窗口打开", "复制", "打开方式", "删除会话"
  ]);
  assert.equal(options[2].disabled, false);
  assert.equal(options[4].disabled, false);
  assert.deepEqual(Array.from(options[3].submenu, option => option.label), ["复制工作路径", "复制会话 ID"]);
  await options[3].submenu[0].action();
  await options[3].submenu[1].action();
  assert.deepEqual(copied, [
    "E:\\workspace\\Elves",
    "claude-us claude native-session-id",
  ]);
  const local = threadMenuOptions({ id: "local-id", instanceId: "codex:local",
    cwd: "\\\\wsl.localhost\\claude-us\\home\\junes" }, {
      ...callbacks, pinned: true, independentWindow: true, openIn: { disabled: true } });
  assert.equal(local[1].label, "取消置顶");
  assert.equal(local[2].disabled, false);
  assert.equal(local[4].disabled, true);
  await local[3].submenu[1].action();
  assert.equal(copied.at(-1), "codex local-id", "WSL 目录不能将本机会话改成 WSL 实例");
  const localClaude = threadMenuOptions({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "local-claude-id",
    backend: "claude",
    instanceId: "claude:local",
  }, callbacks);
  await localClaude[2].submenu[1].action();
  assert.equal(copied.at(-1), "claude local-claude-id", "本机 Claude 会话应按 实例名称 会话 ID 格式复制");
  const missing = threadMenuOptions({ id: "wsl-id", instanceId: "claude:wsl:fixture" }, callbacks);
  assert.ok(missing.find(option => option.value === "copy").submenu.every(option => option.disabled),
    "缺少路径或 WSL 名称时保留禁用项");
  const pending = threadMenuOptions({ id: "local-id" }, { ...callbacks, deletion: { state: "confirming" },
    independentWindow: true, openIn: { submenu: [], disabled: false } });
  assert.ok([0, 1, 2, 4, 5].every(index => pending[index].disabled));
  assert.equal(options.some(option => option.label === "复制会话命令" || option.label === "打开会话"), false);
});


test("独立窗口只限可信本机，远程旧链接、文件右键和旧菜单回调都不能打开窗口", async () => {
  const item = { id: "thread-a", cwd: "E:/repo" }, file = {
    kind: "change", path: "src/main.rs", repository: "nested", section: "staged",
    root: "E:/repo", repositoryRoot: "E:/repo/nested"
  };
  for (const fixture of [
    { label: "本机", local: true, bridge: true },
    { label: "远程 PC" },
    { label: "远程手机", width: 390 },
    { label: "PWA" },
    { label: "Android 宽屏", android: true },
    { label: "远程即使有桥也不可打开", bridge: true },
    { label: "没有原生桥的本机入口", local: true },
  ]) {
    const opened = [], previews = [], popups = [], notices = [], copied = [], browsers = [], openedItems = [], nativeOpens = [];
    const owner = { threadId: item.id, deviceId: "device-a", cacheScope: "device-a" };
    const trigger = { isConnected: true, setAttribute() {}, getAttribute() { return null; } };
    const dom = createDomEnv();
    const sessionObj = { transport: fixture.local ? "desktop" : "remote", device: { id: owner.deviceId } };

    const loader = createHarnessModuleLoader({
      mocks: {
        "ui/button.js": {},
        "ui/clipboard.js": { copyText: value => copied.push(value) },
        "ui/dialog.js": {},
        "ui/dom.js": { $: () => null, button: dom.button, element: dom.element },
        "ui/icons.js": { icon: name => name },
        "ui/input.js": {},
        "ui/notice.js": { notice: message => notices.push(message) },
        "ui/popup.js": { closePopup: noop, openPopup: noop, togglePopup: noop },
        "core/actions.js": {},
        "core/pane-registry.js": {
          readMainSessionState: () => ({ thread: item, selectedId: item.id }),
          canMainPaneTakeFocus: () => false,
          getMainPaneRef: () => null,
          syncAllSidePanePresences: noop,
        },
        "core/util.js": { randomId: () => "id-1" },
        "features/api.js": { api: asyncNoop },
        "features/composer/drafts.js": { recoveryGeneration: 1 },
        "features/composer/prompt-editor.js": {},
        "features/session/capabilities.js": {
          anyBackendConnected: () => true,
          backendConnected: () => true,
          normalizeRelatedView: v => v,
          privateInputScope: value => value?.device?.id,
          threadReadOnly: () => false,
          validRelatedThreadId: id => id === item.id,
        },
        "features/session/open-in.js": {
          applicationIcon: name => name,
          fileOpenInMenu: fixture.local && fixture.bridge ? (path, { getItem }) => ({
            disabled: !getItem(),
            submenu: [],
            openTarget: target => { if (getItem()) nativeOpens.push([path, target.target]); },
            revealFile: () => { if (getItem()) nativeOpens.push([path, "fileManager"]); },
          }) : () => null,
        },
        "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
        "features/session/related-state.js": { relatedThreadViews: new Map() },
        "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
        "features/settings/shared-state.js": { sharedSettingsState: {}, subscribeSharedSettings: () => noop },
        "features/session/thread-cache.js": {},
        "features/session/file-browser.js": {},
        "features/local-files-extra": {},
        "file-reference.js": { localFileReference },
        "channels.js": {},
      },
      globals: {
        document: dom.document,
        window: Object.assign(dom.window, {
          open: (...args) => popups.push(args),
          __ELVES_CLIENT__: fixture.bridge ? { open: id => opened.push(id), openPreview: target => previews.push(target) } : null,
          __TAURI__: fixture.bridge ? { core: { invoke() {} } } : null,
          ElvesAndroid: fixture.android ? { postMessage() {} } : null,
        }),
        location: { search: "?sessionWindow=1", hash: "#thread=thread-a" },
        __ELVES_CLIENT__: fixture.bridge ? { open: id => opened.push(id), openPreview: target => previews.push(target) } : null,
        __TAURI__: fixture.bridge ? { core: { invoke() {} } } : null,
        ElvesAndroid: fixture.android ? { postMessage() {} } : null,
        matchMedia: () => ({ matches: (fixture.width || 1440) >= 761 }),
        localStorage: storage(),
        getComputedStyle: () => ({ getPropertyValue: () => "" }),
        MutationObserver: class { observe() {} disconnect() {} },
      },
    });

    // 为 features/sidebar/actions.js 加载真实的 features/local-files.js 中的路径解析与菜单构建函数，同时拦截浏览器打开与能力探测
    const localFilesMod = await loader.importModule("features/local-files.js");
    // 注意：openWorkspaceFileContextMenu 直接使用 actions.js 中导入的 local-files.js，为了拦截 openLocalFileInBrowser 与 openPopupWithFileCapabilities，
    // 我们用第二套 loader 仅保留 local-files.js 的纯菜单构建/路径解析逻辑，真实测试 platform.js + workspace-preview.js + side-panel.js + actions.js。
    loader.dispose();

    const fullLoader = createHarnessModuleLoader({
      mocks: {
        "ui/button.js": {},
        "ui/clipboard.js": { copyText: value => copied.push(value) },
        "ui/dialog.js": {},
        "ui/dom.js": { $: () => null, button: dom.button, element: dom.element },
        "ui/icons.js": { icon: name => name },
        "ui/input.js": {},
        "ui/notice.js": { notice: message => notices.push(message) },
        "ui/popup.js": { closePopup: noop, openPopup: noop, togglePopup: noop },
        "core/actions.js": {},
        "core/pane-registry.js": {
          readMainSessionState: () => ({ thread: item, selectedId: item.id }),
          canMainPaneTakeFocus: () => false,
          getMainPaneRef: () => null,
          syncAllSidePanePresences: noop,
        },
        "core/util.js": { randomId: () => "id-1" },
        "features/api.js": { api: asyncNoop },
        "features/composer/drafts.js": { recoveryGeneration: 1 },
        "features/composer/prompt-editor.js": {},
        "features/session/capabilities.js": {
          anyBackendConnected: () => true,
          backendConnected: () => true,
          normalizeRelatedView: v => v,
          privateInputScope: value => value?.device?.id,
          threadReadOnly: () => false,
          validRelatedThreadId: id => id === item.id,
        },
        "features/session/open-in.js": {
          applicationIcon: name => name,
          fileOpenInMenu: fixture.local && fixture.bridge ? (path, { getItem }) => ({
            disabled: !getItem(),
            submenu: [],
            openTarget: target => { if (getItem()) nativeOpens.push([path, target.target]); },
            revealFile: () => { if (getItem()) nativeOpens.push([path, "fileManager"]); },
          }) : () => null,
        },
        "features/local-files.js": {
          resolveFileCopyPaths: localFilesMod.resolveFileCopyPaths,
          buildFileContextMenuOptions: localFilesMod.buildFileContextMenuOptions,
          openLocalFileInBrowser: (...args) => browsers.push(args),
          openPopupWithFileCapabilities: ({ trigger: t, buildOptions }) => {
            t.menuOptions = buildOptions(null);
          },
          prefetchFileMenuCapabilities: () => null,
        },
        "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
        "features/session/related-state.js": { relatedThreadViews: new Map() },
        "features/sidebar/deletion-state.js": { threadDeleted: () => false, threadDeletionLocked: () => false },
        "features/settings/shared-state.js": { sharedSettingsState: {}, subscribeSharedSettings: () => noop },
      },
      globals: {
        document: dom.document,
        window: Object.assign(dom.window, {
          open: (...args) => popups.push(args),
          __ELVES_CLIENT__: fixture.bridge ? { open: id => opened.push(id), openPreview: target => previews.push(target) } : null,
          __TAURI__: fixture.bridge ? { core: { invoke() {} } } : null,
          ElvesAndroid: fixture.android ? { postMessage() {} } : null,
        }),
        location: { search: "?sessionWindow=1", hash: "#thread=thread-a" },
        __ELVES_CLIENT__: fixture.bridge ? { open: id => opened.push(id), openPreview: target => previews.push(target) } : null,
        __TAURI__: fixture.bridge ? { core: { invoke() {} } } : null,
        ElvesAndroid: fixture.android ? { postMessage() {} } : null,
        matchMedia: () => ({ matches: (fixture.width || 1440) >= 761 }),
        localStorage: storage(),
        getComputedStyle: () => ({ getPropertyValue: () => "" }),
        MutationObserver: class { observe() {} disconnect() {} },
      },
    });

    const [stateMod, previewMod, sidePanelMod, actionsMod] = await Promise.all([
      fullLoader.importModule("core/state.js"),
      fullLoader.importModule("workspace-preview.js"),
      fullLoader.importModule("features/session/side-panel.js"),
      fullLoader.importModule("features/sidebar/actions.js"),
    ]);
    stateMod.setSession(sessionObj);
    stateMod.setSidebar({ recent: [item], pinnedThreads: [], projects: [] });

    sidePanelMod.applyWorkspaceWindowMode();
    const supported = fixture.local && fixture.bridge;
    // 同时确认本机授权和原生桥后才解释布局参数；远程地址中的会话定位不变。
    assert.equal(dom.document.documentElement.dataset.sessionWindow, supported ? "true" : undefined, fixture.label);
    assert.equal(globalThis.location.hash, "#thread=thread-a");
    assert.equal(actionsMod.independentThreadWindowAvailable(), !!supported, fixture.label);
    actionsMod.openIndependentThreadWindow(item);
    let stopped = 0;
    actionsMod.openWorkspaceFileContextMenu({
      currentTarget: trigger,
      preventDefault: () => ++stopped,
      stopPropagation: () => ++stopped,
    }, { ...file, open: () => openedItems.push("opened") }, owner);
    // 全端文件/变更右键均弹出同款菜单并阻止默认系统菜单。
    assert.equal(stopped, 2, fixture.label);
    assert.equal(trigger.popupClassName, "workspace-file-context-popup local-file-reference-popup thread-row-popup", fixture.label);
    assert.equal(trigger.popupWidth, 112, fixture.label);
    assert.equal(trigger.popupAutoWidth, true, fixture.label);
    assert.match(trigger.popupLabel, /nested\/src\/main\.rs 文件操作/, fixture.label);
    const labels = Array.from(trigger.menuOptions, option => option.label);
    const byValue = value => trigger.menuOptions.find(option => option.value === value);
    if (supported) {
      assert.deepEqual(opened, [item.id]);
      // 代码变更（.rs）按 UI-005 隐藏「浏览器打开」，保留其余六项。
      assert.deepEqual(labels, [
        "打开文件", "独立窗口打开", "在 File Explorer 打开", "打开方式", "复制路径", "复制相对路径"
      ], fixture.label);
      byValue("openFile").action();
      byValue("openPreviewWindow").action();
      byValue("revealFile").action();
      byValue("copyPath").action();
      byValue("copyRelativePath").action();
      assert.deepEqual(openedItems, ["opened"], fixture.label);
      assert.deepEqual(JSON.parse(JSON.stringify(previews)), [{
        kind: "change", path: "src/main.rs", repository: "nested", section: "staged", threadId: item.id
      }]);
      assert.deepEqual(nativeOpens, [["E:/repo/nested/src/main.rs", "fileManager"]], fixture.label);
      assert.deepEqual(copied, ["E:/repo/nested/src/main.rs", "nested/src/main.rs"], fixture.label);
      // HTML 变更显示全部七项（含「浏览器打开」）。
      actionsMod.openWorkspaceFileContextMenu({
        currentTarget: trigger,
        preventDefault: () => ++stopped,
        stopPropagation: () => ++stopped,
      }, { ...file, path: "pages/demo.html", open: () => openedItems.push("opened-html") }, owner);
      assert.deepEqual(Array.from(trigger.menuOptions, option => option.label), [
        "打开文件", "独立窗口打开", "浏览器打开", "在 File Explorer 打开", "打开方式", "复制路径", "复制相对路径"
      ], fixture.label);
      trigger.menuOptions.find(option => option.value === "openBrowser").action();
      assert.deepEqual(browsers, [[fixture.android ? "nested/pages/demo.html" : "E:/repo/nested/pages/demo.html", item.id, null]], fixture.label);
      sessionObj.transport = "remote";
      byValue("openPreviewWindow").action();
      assert.equal(previews.length, 1, "旧回调不能用变化后的授权打开独立窗口");
    } else {
      assert.deepEqual(labels, ["打开文件", "复制路径", "复制相对路径"], fixture.label);
      assert.equal(byValue("openPreviewWindow"), undefined, "远程及手机端不显示独立窗口打开");
      assert.equal(byValue("openBrowser"), undefined, "代码变更隐藏浏览器打开");
      byValue("openFile").action();
      byValue("copyPath").action();
      byValue("copyRelativePath").action();
      assert.deepEqual(openedItems, ["opened"], fixture.label);
      assert.deepEqual(copied, ["E:/repo/nested/src/main.rs", "nested/src/main.rs"], fixture.label);
      // HTML 变更在远程及 Android 端显示「浏览器打开」。
      actionsMod.openWorkspaceFileContextMenu({
        currentTarget: trigger,
        preventDefault: () => ++stopped,
        stopPropagation: () => ++stopped,
      }, { ...file, path: "pages/demo.html", open: () => openedItems.push("opened-html") }, owner);
      assert.deepEqual(Array.from(trigger.menuOptions, option => option.label), [
        "打开文件", "浏览器打开", "复制路径", "复制相对路径"
      ], fixture.label);
      trigger.menuOptions.find(option => option.value === "openBrowser").action();
      assert.deepEqual(browsers, [[fixture.android ? "nested/pages/demo.html" : "E:/repo/nested/pages/demo.html", item.id, null]], fixture.label);
      assert.deepEqual(opened, [], fixture.label);
    }
    const previewCount = previews.length;
    previewMod.openWorkspacePreviewWindow(
      { kind: "change", path: "src/main.rs", repository: "nested", section: "staged", threadId: item.id },
      sessionObj,
    );
    assert.equal(previews.length, previewCount, fixture.label);
    assert.deepEqual(popups, [], fixture.label);
    assert.deepEqual(notices, [], fixture.label);
    dom.document.documentElement.dataset.workspaceSidePanelVisible = "true";
    sidePanelMod.applyWorkspaceWindowMode();
    assert.equal(dom.document.documentElement.dataset.workspaceSidePanelVisible, "true");
    fullLoader.dispose();
  }
});

// ---- 测试 15–21：Claude/服务子代理补读、服务菜单渲染、Android 模式与轮询防闪烁 ----

test("Claude 原生子代理身份走本类型路由，读取能力独立于侧边会话且详情保持只读", async () => {
  const parent = "claude-00000000-0000-4000-8000-000000000001";
  const child = "claude-agent-00000000-0000-4000-8000-000000000001-agent_fixture";
  const h = await capabilitiesHarness({
    session: { capabilities: { serviceSubagents: true } },
    selectedId: child,
    thread: { id: child, backend: "claude", viewKind: "subagent", readOnly: true, capabilities: {} },
  });
  assert.equal(h.capsMod.claudeThreadId(child), true);
  assert.equal(h.capsMod.conversationBackend({ id: child }), "claude");
  assert.equal(h.capsMod.claudeThreadId("claude-agent-invalid-parent-agent_fixture"), false);
  assert.equal(h.capsMod.subagentsEnabled(), false, "Codex 的能力不能替代 Claude 自己的能力声明");
  h.mainState.thread.capabilities.subagents = true;
  assert.equal(h.capsMod.subagentsEnabled(), true);
  assert.equal(h.capsMod.sideThreadsEnabled(), false);
  assert.equal(h.capsMod.threadReadOnly(), true);
  h.mainState.thread = { id: parent, backend: "claude", capabilities: { subagents: true } };
  h.mainState.selectedId = parent;
  assert.equal(h.capsMod.threadReadOnly(), false);
  assert.equal(h.capsMod.subagentsEnabled(), true);
});


async function relatedCheckHarness({ selectedId, thread = null, relatedSessionView }) {
  const timers = [], reads = [];
  const mainState = { selectedId, selectionVersion: 1, thread };
  const dom = createDomEnv();
  const loader = createHarnessModuleLoader({
    mocks: {
      "core/actions.js": { reloadThread: async () => { reads.push(mainState.selectedId); } },
      "core/pane-registry.js": { readMainSessionState: () => mainState },
      "features/session/capabilities.js": {
        privateInputScope: () => "scope",
        subagentsEnabled: () => true,
        sideThreadsEnabled: () => true,
        normalizeRelatedView: value => value,
      },
      "features/api.js": {},
      "features/shell-state.js": {},
      "features/sidebar/list-state.js": {},
      "features/session/side-panel.js": {},
      "features/conversation/selection.js": {},
      "features/conversation/selection-state.js": {},
      "features/conversation/session-model.js": {},
      "features/composer/prompt-editor.js": {},
      "ui/dom.js": { $: () => null, element: dom.element, button: dom.button },
      "ui/icons.js": {},
      "ui/notice.js": {},
      "ui/popup.js": {},
      "ui/dialog.js": {},
      "ui/motion.js": {},
      "platform.js": {},
      "core/util.js": {},
      "core/overlay-coordinator.js": {},
      "markdown.js": {},
    },
    globals: {
      document: dom.document,
      window: dom.window,
      clearTimeout: noop,
      setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    },
  });
  const [stateMod, relatedStateMod, relatedMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/session/related-state.js"),
    loader.importModule("features/session/related.js"),
  ]);
  stateMod.setNativeConnectionVersion(1);
  stateMod.setSession({});
  stateMod.setConnected(true);
  relatedStateMod.setRelatedSessionView(relatedSessionView);
  return {
    timers, reads, mainState, doc: dom.document,
    setRelatedView: v => relatedStateMod.setRelatedSessionView(v),
    scheduleRelatedSessionCheck: relatedMod.scheduleRelatedSessionCheck,
  };
}


test("Claude 子代理每两秒只读补齐，离开后旧请求不继续刷新", async () => {
  const child = "claude-agent-00000000-0000-4000-8000-000000000001-agent_fixture";
  const h = await relatedCheckHarness({
    selectedId: child,
    thread: { backend: "claude" },
    relatedSessionView: { kind: "subagent", threadId: child },
  });
  h.scheduleRelatedSessionCheck();
  assert.equal(h.timers[0].delay, 2000);
  await h.timers[0].callback();
  assert.deepEqual(h.reads, [child]);
  h.mainState.selectedId = "parent";
  h.mainState.selectionVersion++;
  h.setRelatedView(null);
  await h.timers[1].callback();
  assert.deepEqual(h.reads, [child]);
});


test("服务子智能体刷新失败保留旧列表并明确标记未同步", async () => {
  const dom = createDomEnv();
  const trigger = dom.button("", "会话工具");
  dom.body.append(trigger);
  let tickNow = 1_000_000;
  let loadCalls = 0;
  let failLoad = false;

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/icons.js": { icon: name => dom.element("span", `ui-icon ${name}`) },
      "ui/position.js": { menuHorizontalLeft: () => 0 },
    },
    globals: {
      Date: class extends Date { static now() { return tickNow; } },
      document: dom.document,
      window: dom.window,
      navigator: { platform: "Win32" },
      matchMedia: () => ({ matches: false }),
      setInterval: () => 1,
      clearInterval: noop,
    },
  });
  const { mountSessionMenu } = await loader.importModule("session-menu.js");
  const api = mountSessionMenu({
    trigger,
    getContext: () => ({
      deviceId: "dev-1", cacheScope: "scope-1", threadId: "parent", connected: true,
      subagentsEnabled: true, sideThreadsEnabled: false, relatedScope: "service:1",
    }),
    load: async () => {
      loadCalls += 1;
      if (failLoad) throw new Error("引擎暂时不可用");
      return {
        ok: true, threadId: "parent", subagentsComplete: true,
        subagents: [{ id: "child", status: "active" }],
        completedSubagents: [], completedSubagentCount: 0, sideThreads: [],
      };
    },
    onError: () => assert.fail("后台刷新不弹出重复通知"),
    openChanges: noop,
    openFiles: noop,
    openBrowser: noop,
  });
  registerCleanup(() => api.dispose());

  // 首次打开加载成功，写入初始缓存快照
  await api.open();
  assert.equal(loadCalls, 1);
  assert.equal(api.getSubagentsSnapshot("parent")?.data.subagents[0]?.id, "child");

  // 超过 2s 复用窗口后后台刷新抛错：须保留旧子智能体列表并显式标记未同步与错误原因，且不弹重复通知
  tickNow += 3000;
  failLoad = true;
  await api.refresh({ background: true });
  assert.equal(loadCalls, 2);
  const snapshot = api.getSubagentsSnapshot("parent");
  assert.equal(snapshot.data.subagents[0].id, "child");
  assert.equal(snapshot.data.subagentsComplete, false);
  assert.equal(snapshot.data.subagentsStale, true);
  assert.equal(snapshot.data.subagentsError, "引擎暂时不可用");

  // 失败后 entry 仍保持 dirty 且 request 已清理：即使立刻在 2s 内重试后台刷新也应重新触发 load
  failLoad = false;
  await api.refresh({ background: true });
  assert.equal(loadCalls, 3, "刷新失败后应标记 dirty 并清理在途 request 以便下次立即重读");
  assert.equal(api.getSubagentsSnapshot("parent")?.data.subagentsStale, undefined);
});


test("服务子智能体补读只在当前可见只读页运行，返回主会话后旧定时器不再读取", async () => {
  const h = await relatedCheckHarness({
    selectedId: "child",
    relatedSessionView: { kind: "subagent", threadId: "child" },
  });
  h.scheduleRelatedSessionCheck();
  assert.equal(h.timers[0].delay, 2000);
  await h.timers[0].callback();
  assert.deepEqual(h.reads, ["child"]);
  h.mainState.selectedId = "main";
  h.mainState.selectionVersion++;
  await h.timers[1].callback();
  assert.deepEqual(h.reads, ["child"]);
  h.mainState.selectedId = "child";
  h.doc.hidden = true;
  h.scheduleRelatedSessionCheck();
  assert.equal(h.timers.length, 2);
});


test("服务菜单实际展示子智能体并继续禁用侧边会话，旧侧边缓存不渲染", async () => {
  const dom = createDomEnv();
  const trigger = dom.button("", "会话工具");
  dom.body.append(trigger);
  let tickNow = 1_000_000;
  let ctxState = {
    deviceId: "dev", cacheScope: "scope", threadId: "parent", connected: true,
    subagentsEnabled: true, sideThreadsEnabled: false, sideThreadView: false, relatedScope: "service:1",
  };
  let loadReply = {
    ok: true, threadId: "parent", subagentsComplete: true, canCreateSideThread: false,
    subagents: [{ id: "child", name: "工作中的子智能体", status: "active" }],
    completedSubagentCount: 1,
    completedSubagents: [{ id: "done", name: "已结束子智能体", outcome: "failed" }],
    sideThreads: [{ id: "old-side", title: "旧侧边缓存" }],
  };
  let openSubagentsCalls = 0;

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/icons.js": {
        icon: name => Object.assign(dom.element("span", `ui-icon ${name}`), { iconName: name }),
      },
      "ui/position.js": { menuHorizontalLeft: () => 0 },
    },
    globals: {
      Date: class extends Date { static now() { return tickNow; } },
      document: dom.document,
      window: dom.window,
      navigator: { platform: "Win32" },
      matchMedia: () => ({ matches: true }),
      setInterval: () => 1,
      clearInterval: noop,
    },
  });
  const { mountSessionMenu } = await loader.importModule("session-menu.js");
  const api = mountSessionMenu({
    trigger,
    getContext: () => ({ ...ctxState }),
    load: async () => structuredClone(loadReply),
    openChanges: noop,
    openFiles: noop,
    openBrowser: noop,
    openSubagent: noop,
    openSubagents: () => { openSubagentsCalls += 1; },
    createSideThread: noop,
    openSideThread: noop,
    closeSideThread: noop,
    renderSubagentIcon: item => Object.assign(dom.element("span", "agent-badge"), { subagentIconFor: item.name }),
  });
  registerCleanup(() => api.dispose());

  await api.open();
  const menuLayer = dom.body.children.find(n => n.className.includes("session-related-menu-layer"));
  const menuButtons = () => collectNodes(menuLayer).filter(n => n.tag === "button");
  const buttonName = btn => btn.querySelector(".session-related-menu-name")?.textContent ?? btn.textContent;
  const findGroup = title => collectNodes(menuLayer).find(
    n => n.classList.contains("session-related-menu-group") && n.getAttribute("aria-label") === title
  );

  const runningSubagentBtn = menuButtons().find(btn => buttonName(btn) === "工作中的子智能体" && !btn.disabled);
  assert.ok(runningSubagentBtn);
  assert.equal(runningSubagentBtn.children[0]?.subagentIconFor, "工作中的子智能体", "运行中子智能体行前应渲染对应图标");
  assert.equal(runningSubagentBtn.children[0]?.classList.contains("session-related-menu-agent-icon"), true);
  assert.equal(menuButtons().some(btn => buttonName(btn) === "已结束子智能体"), false, "已完成子智能体不再在会话菜单原地展开");
  const completedBtn = collectNodes(findGroup("子智能体")).find(n => n.dataset?.menuKey === "open-subagents-list");
  assert.ok(completedBtn, "应存在“1 完成”入口按钮");
  assert.equal(completedBtn.hasAttribute("aria-expanded"), false, "“1 完成”改为打开标签页，不再携带 aria-expanded");
  assert.equal(completedBtn.children.length, 2, "“1 完成”行仅含左侧图标组与右侧数量文字，不加右箭头");
  completedBtn.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(openSubagentsCalls, 1, "点击“1 完成”应触发打开子智能体列表回调");
  // keepMenu: true 在手机/非 pinned 模式下调用 suspend 而不销毁打开态；恢复以继续后续渲染断言
  assert.equal(api.isOpen() || api.isSuspended(), true);
  if (api.isSuspended()) api.resume({ focus: false });

  // 侧边会话整页中应禁用“1 完成”入口，避免嵌套遮挡与身份错配
  ctxState.sideThreadView = true;
  api.close(false, true);
  await api.open();
  const sideCompletedBtn = collectNodes(findGroup("子智能体")).find(n => n.dataset?.menuKey === "open-subagents-list");
  assert.equal(sideCompletedBtn.disabled, true, "侧边会话整页中应禁用子智能体列表入口");
  sideCompletedBtn.onclick?.({ preventDefault() {}, stopPropagation() {} });
  assert.equal(openSubagentsCalls, 1);

  ctxState.sideThreadView = false;
  api.close(false, true);
  await api.open();
  assert.equal(menuButtons().some(btn => buttonName(btn) === "旧侧边缓存"), false);
  assert.equal(findGroup("侧边会话").getAttribute("aria-disabled"), "true");
  assert.equal(findGroup("子智能体").hasAttribute("aria-disabled"), false);
  const createSideBtnBefore = collectNodes(findGroup("侧边会话")).find(n => n.tag === "button");
  assert.equal(createSideBtnBefore.disabled, true);

  // 开启 sideThreadsEnabled 并提供新侧边会话后应正常渲染且解除禁用
  ctxState.sideThreadsEnabled = true;
  loadReply = {
    ...loadReply,
    canCreateSideThread: true,
    sideThreads: [{ id: "service-side", title: "服务侧边会话" }],
  };
  tickNow += 3000;
  api.updateContext();
  await api.refresh({ background: true });
  assert.ok(menuButtons().some(btn => buttonName(btn) === "服务侧边会话" && !btn.disabled));
  const createSideBtnAfter = collectNodes(findGroup("侧边会话")).find(n => n.tag === "button");
  assert.equal(createSideBtnAfter.disabled, false);

  // 验证 9 种侧边会话状态图标与样式类
  const scheduled = { count: 1, nextSendAtMs: tickNow + 60_000 };
  const rows = [
    { id: "occupied", externalWriter: true, running: true, requests: [{ method: "item/tool/requestUserInput" }] },
    { id: "approval", requests: [{ method: "item/commandExecution/requestApproval" }], running: true },
    { id: "reply", requests: [{ method: "item/tool/requestUserInput" }] },
    { id: "active", running: true, hasUnreadTurn: true },
    { id: "error", lastTurnOutcome: { kind: "rateLimit" }, hasUnreadTurn: true },
    { id: "unread", hasUnreadTurn: true, scheduledMessageSummary: scheduled },
    { id: "scheduled", scheduledMessageSummary: scheduled },
    { id: "background", backgroundTaskItems: [{ id: "native-task", status: "running" }], scheduledMessageSummary: scheduled },
    { id: "idle" },
  ];
  loadReply = { ...loadReply, sideThreads: rows.map(item => ({ ...item, title: item.id })) };
  tickNow += 3000;
  await api.refresh({ background: true });
  const sideBtns = collectNodes(findGroup("侧边会话")).filter(n => n.tag === "button" && n.classList.contains("session-related-menu-thread"));
  for (const item of rows) {
    const btn = sideBtns.find(node => buttonName(node) === item.id);
    assert.ok(btn, `侧边菜单缺少 ${item.id}`);
    const mark = btn.children.find(child => child.classList.contains("session-related-menu-state"));
    if (item.id === "idle") assert.equal(mark, undefined);
    else assert.equal(mark.classList.contains(item.id), true, `侧边菜单的 ${item.id} 状态`);
  }
  const statusMark = id => sideBtns.find(btn => buttonName(btn) === id).children.find(child => child.classList.contains("session-related-menu-state"));
  assert.equal(statusMark("approval").iconName, "textCheck");
  assert.equal(statusMark("reply").iconName, "chatMore");
  assert.equal(statusMark("occupied").iconName, "sessionLock");
  assert.equal(statusMark("background").iconName, "terminal");
  assert.equal(statusMark("scheduled").iconName, "clock");
});


test("会话菜单在 Android 横屏/平板宽屏容器下与 session-tools 保持移动端模式一致", async () => {
  const runDesktop = async ({ narrow = false, androidFn = false, androidBridge = false } = {}) => {
    const dom = createDomEnv();
    const trigger = dom.button("", "会话工具");
    dom.body.append(trigger);
    const loader = createHarnessModuleLoader({
      mocks: {
        ...(androidFn ? { "platform.js": { isAndroidContainer: () => true } } : {}),
        "ui/icons.js": { icon: name => dom.element("span", `ui-icon ${name}`) },
        "ui/position.js": { menuHorizontalLeft: () => 0 },
      },
      globals: {
        document: dom.document,
        window: dom.window,
        navigator: { platform: "Win32" },
        matchMedia: () => ({ matches: narrow }),
        ElvesAndroid: androidBridge ? { postMessage() {} } : undefined,
        setInterval: () => 1,
        clearInterval: noop,
      },
    });
    const { mountSessionMenu } = await loader.importModule("session-menu.js");
    const api = mountSessionMenu({
      trigger,
      getContext: () => ({
        deviceId: "dev", cacheScope: "scope", threadId: "t-1", connected: true,
        subagentsEnabled: false, sideThreadsEnabled: false,
      }),
      load: async () => ({ ok: true, threadId: "t-1", subagents: [], completedSubagentCount: 0, sideThreads: [] }),
      openChanges: noop,
      openFiles: noop,
      openBrowser: noop,
    });
    await api.open();
    const menuLayer = dom.body.children.find(n => n.className.includes("session-related-menu-layer"));
    // 移动端模式渲染移动端专属「浏览器」入口，桌面模式不渲染该入口
    const hasBrowserEntry = collectNodes(menuLayer).some(n => n.tag === "button" && n.textContent === "浏览器");
    api.dispose();
    loader.dispose();
    return !hasBrowserEntry;
  };
  assert.equal(await runDesktop({ narrow: false }), true, "PC 宽屏应识别为桌面模式");
  assert.equal(await runDesktop({ narrow: true }), false, "窄屏应识别为移动模式");
  assert.equal(await runDesktop({ narrow: false, androidFn: true }), false, "Android 横屏/平板（isAndroidContainer）须识别为移动模式");
  assert.equal(await runDesktop({ narrow: false, androidBridge: true }), false, "Android 宽屏容器桥（ElvesAndroid.postMessage）须识别为移动模式");
});


test("会话菜单轮询与无变化刷新原位保留按钮节点，避免 hover 高亮每秒闪烁", async () => {
  const dom = createDomEnv({
    defaultRect: () => ({ left: 800, top: 10, right: 836, bottom: 46, width: 36, height: 36 }),
  });
  const intervals = [];
  let mobile = false, connected = true, subagentsEnabled = false, sideThreadsEnabled = false, relatedScope = "dev:1";
  let loadReply = { ok: true, threadId: "thread-1", subagentsComplete: false, subagents: [], completedSubagentCount: 0, sideThreads: [] };
  let tickNow = 1_000_000;
  const trigger = dom.button("", "会话工具");
  dom.body.append(trigger);

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/icons.js": { icon: () => dom.element("span") },
      "ui/position.js": { menuHorizontalLeft: () => 0 },
      "format.js": { formatDurationMs: () => "0s" },
      "session-status.js": { normalizeSessionStatus: () => null, sessionStatusPresentation: () => ({ state: "idle", label: "" }) },
      "background-tasks.js": { backgroundTaskCount: () => null, normalizeBackgroundTasks: () => [], updateSessionMenuAria: noop },
    },
    globals: {
      Date: class extends Date { static now() { return tickNow; } },
      document: dom.document,
      window: Object.assign(dom.window, { innerWidth: 1280, innerHeight: 800 }),
      navigator: { platform: "Win32" },
      matchMedia: () => ({ matches: mobile }),
      setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
      clearInterval: noop,
    },
  });
  const { mountSessionMenu } = await loader.importModule("session-menu.js");
  const api = mountSessionMenu({
    trigger,
    getContext: () => ({
      deviceId: "dev", cacheScope: "scope", threadId: "thread-1", connected,
      subagentsEnabled, sideThreadsEnabled, relatedScope,
    }),
    load: async () => structuredClone(loadReply),
    openChanges: noop,
    openFiles: noop,
    openBrowser: noop,
  });
  registerCleanup(() => api.dispose());

  // 1) Antigravity / 双禁用态：打开后只渲染一次，多次 1s 定时器轮询与未跨断点 resize 不得销毁重建按钮节点。
  await api.open();
  const menuLayer = dom.body.children.find(n => n.className.includes("session-related-menu-layer"));
  const menuNode = menuLayer.children[0];
  let menuRenderCount = 0;
  const origInsertBefore = menuNode.insertBefore.bind(menuNode);
  const origRemoveChild = menuNode.removeChild.bind(menuNode);
  const origReplaceChildren = menuNode.replaceChildren.bind(menuNode);
  menuNode.insertBefore = (...args) => { menuRenderCount += 1; return origInsertBefore(...args); };
  menuNode.removeChild = (...args) => { menuRenderCount += 1; return origRemoveChild(...args); };
  menuNode.replaceChildren = (...args) => { menuRenderCount += 1; return origReplaceChildren(...args); };

  const changesButton = menuNode.children[0].children[0];
  const sigAfterOpen = menuNode.dataset.renderSignature;
  const rendersAfterOpen = menuRenderCount;
  for (let i = 0; i < 5; i++) intervals[0].fn();
  dom.window.dispatch("resize");
  assert.equal(menuRenderCount, rendersAfterOpen, "无变化轮询与普通 resize 不得重建菜单 DOM");
  assert.equal(menuNode.dataset.renderSignature, sigAfterOpen);
  assert.equal(menuNode.children[0].children[0], changesButton, "变更按钮须保持原 DOM 节点，避免 hover 闪烁");
  // 跨过 760px 断点切到手机端时，必须正常重绘以展示“浏览器”入口。
  mobile = true;
  dom.window.dispatch("resize");
  assert.notEqual(menuNode.dataset.renderSignature, sigAfterOpen, "跨断点切换后应重绘工具项");
  assert.equal(collectNodes(menuNode).some(n => n.tag === "button" && n.textContent === "浏览器"), true, "切到手机端后应渲染浏览器入口");
  mobile = false;
  dom.window.dispatch("resize");
  assert.equal(collectNodes(menuNode).some(n => n.tag === "button" && n.textContent === "浏览器"), false);
  // 2) 启用子智能体且带有未完整状态条（.session-related-menu-status）：相同快照 2s 轮询同样不得反复重建 DOM。
  subagentsEnabled = true;
  api.updateContext();
  await flushMicrotasks();
  const statusChangesBtn = menuNode.children[0].children[0];
  const rendersWithStatus = menuRenderCount;
  const sigWithStatus = menuNode.dataset.renderSignature;
  assert.ok(menuNode.querySelector(".session-related-menu-status"), "未完整快照应显示状态条");
  tickNow += 3000;
  await api.refresh({ background: true });
  assert.equal(menuRenderCount, rendersWithStatus, "存在状态条但快照内容未变时不得重建菜单 DOM");
  assert.equal(menuNode.dataset.renderSignature, sigWithStatus);
  assert.equal(menuNode.children[0].children[0], statusChangesBtn);
  // 3) 快照真正变化（状态条消失）或连接离线时，必须立即重绘反映最新状态。
  loadReply = { ok: true, threadId: "thread-1", subagentsComplete: true, subagents: [], completedSubagentCount: 0, sideThreads: [] };
  tickNow += 3000;
  await api.refresh({ background: true });
  assert.notEqual(menuNode.dataset.renderSignature, sigWithStatus, "快照变化后应正常重绘清除状态条");
  assert.equal(menuNode.querySelector(".session-related-menu-status"), null, "快照完整后应清除状态条");
  connected = false;
  await api.refresh({ background: true });
  const rendersOffline = menuRenderCount;
  const sigOffline = menuNode.dataset.renderSignature;
  await api.refresh({ background: true });
  assert.equal(menuRenderCount, rendersOffline, "持续离线期间重复刷新不得反复重建 DOM");
  assert.equal(menuNode.dataset.renderSignature, sigOffline);
  // 4) 重连切换 relatedScope 后，getSubagentsSnapshot 不得命中 LRU 头部旧作用域缓存，应命中当前作用域最新快照
  connected = true;
  loadReply = { ok: true, threadId: "thread-1", subagentsComplete: true, subagents: [{ id: "old-sa", name: "Old" }], completedSubagentCount: 0, sideThreads: [] };
  tickNow += 3000;
  await api.refresh({ background: true });
  assert.equal(api.getSubagentsSnapshot("thread-1")?.data.subagents[0]?.id, "old-sa");
  relatedScope = "dev:2";
  assert.equal(api.getSubagentsSnapshot("thread-1"), null, "重连切换 relatedScope 后不得返回旧作用域缓存");
  loadReply = { ok: true, threadId: "thread-1", subagentsComplete: true, subagents: [{ id: "new-sa", name: "New", elapsedMs: 5000 }], completedSubagentCount: 0, sideThreads: [] };
  api.updateContext();
  await flushMicrotasks();
  const snapBeforePartialFail = api.getSubagentsSnapshot("thread-1");
  assert.equal(snapBeforePartialFail?.data.subagents[0]?.id, "new-sa", "重连后应返回新作用域最新快照");
  // 5) 部分读取失败返回 subagentsError 且空数组时，保留上次条目的同时必须保留原 loadedAtMs，防止计时倒退
  tickNow += 15000;
  loadReply = {
    ok: true, threadId: "thread-1", subagentsComplete: false, subagentsError: "部分查询失败",
    subagents: [], completedSubagents: [], completedSubagentCount: 0, sideThreads: []
  };
  await api.refresh({ background: true });
  const snapAfterPartialFail = api.getSubagentsSnapshot("thread-1");
  assert.equal(snapAfterPartialFail?.data.subagents[0]?.id, "new-sa");
  assert.equal(snapAfterPartialFail?.data.subagentsStale, true);
  assert.equal(snapAfterPartialFail?.loadedAtMs, snapBeforePartialFail?.loadedAtMs, "部分失败合并旧数据时必须保留原 loadedAtMs 防止计时回退");
  api.dispose();
});

// ---- 测试 22：手机侧栏遮罩（真实 features/shell.js） ----

test("手机侧栏遮罩100ms后接受独立点击，早期触摸和跨区域手势仍不会误关", async () => {
  const dom = createDomEnv();
  const nodes = new Map();
  const ensureNode = selector => {
    if (nodes.has(selector)) return nodes.get(selector);
    const n = dom.element("div");
    if (selector.startsWith("#")) n.id = selector.slice(1);
    else if (selector.startsWith(".")) n.className = selector.slice(1);
    nodes.set(selector, n);
    return n;
  };
  for (const selector of [
    ".workspace", "#session-sidebar", ".sidebar-backdrop", ".conversation", "#open-sidebar",
    "#sidebar-search", "#sidebar-search-control", "#sidebar-search-toggle", "#sidebar-type-filter",
    "#new-chat", "#sidebar-content", "#app", "#main-navigation", "#messages",
  ]) {
    ensureNode(selector);
  }
  const SENTINEL = Symbol("after-backdrop-bound");
  let now = 1000;
  let sidebarCleanup = null;

  const loader = createHarnessModuleLoader({
    mocks: {
      "platform.js": { isAndroidContainer: () => false },
      "session-menu.js": { mountSessionMenu: () => ({ dispose: noop, close: noop, updateContext: noop }) },
      "session-tools.js": { mountSessionTools: () => ({ dispose: noop, hasMobileOverlay: () => false }) },
      "ui/button.js": {},
      "ui/dom.js": {
        $: selector => ensureNode(selector),
        button: dom.button,
        element: dom.element,
      },
      "ui/icons.js": {
        icon: name => dom.element("span", `ui-icon ${name}`),
        syncProductLogos: noop,
      },
      "ui/input.js": {
        applySearchInput: () => { throw SENTINEL; },
      },
      "ui/motion.js": {
        MOTION_ENTER_FALLBACK_MS: 280,
        MOTION_EXIT_FALLBACK_MS: 205,
        canAnimateMotion: () => false,
        waitForMotionEnd: () => ({ cancel: noop }),
      },
      "ui/notice.js": {},
      "ui/popup.js": { activePopup: null, closePopup: noop, fitPopup: noop, openPopup: noop, togglePopup: noop },
      "ui/tooltip.js": {},
      "core/actions.js": { closeComposerMenus: noop, renderSidebar: noop },
      "core/pane-registry.js": {
        getMainPaneRef: () => null,
        readMainSessionState: () => ({}),
        registerMainConversationPane: noop,
      },
      "features/appearance/apply.js": {},
      "features/appearance/theme.js": { appearance: { theme: "dark" } },
      "features/approval-state.js": {},
      "features/composer/claude-usage.js": {},
      "features/composer/composer.js": {},
      "features/composer/metrics.js": {},
      "features/composer/prompt-editor.js": {},
      "features/conversation/conversation-pane.js": {
        createSessionPanel: () => ({
          setVisible: noop,
          updateComposer: noop,
          composerScroll: null,
          widthAnchor: { preserve: fn => fn?.(), beginDrag: noop, endDrag: noop },
          taskPlanScroll: null,
          state: { thread: null },
          refs: { messages: ensureNode("#messages") },
        }),
      },
      "features/composer/session-composer.js": { createSessionComposer: () => ({}) },
      "features/conversation/main-pane-callbacks.js": { createMainSessionPanelCallbacks: () => ({}) },
      "features/conversation/selection.js": {},
      "features/messages/message-edit.js": {},
      "features/messages/questions.js": {},
      "features/messages/renderer.js": { welcomeNode: () => dom.element("div"), syncMessagesEmptyState: noop },
      "features/navigation.js": {},
      "features/session/capabilities.js": { anyBackendConnected: () => true },
      "features/session/open-in.js": {},
      "features/session/related-state.js": { relatedSessionView: null, setSyncRelatedSidebarLayout: noop },
      "features/session/related.js": {},
      "features/session/thread-display.js": {},
      "features/shell-state.js": {
        desktopSidebarOpen: true,
        setCloseMobileSidebar: noop,
        setComposerScroll: noop,
        setMessagesWidthAnchor: noop,
        setSidebarLayoutCleanup: fn => { sidebarCleanup = fn; },
        setTaskPlanScroll: noop,
      },
      "features/sidebar/actions.js": {},
      "features/sidebar/filters.js": {},
      "features/sidebar/list-state.js": {},
      "features/sidebar/search-auto-close.js": {},
      "features/workspace-layout.js": {},
      "features/session/connection.js": {},
    },
    globals: {
      document: dom.document,
      window: dom.window,
      performance: { now: () => now },
      matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }),
    },
  });
  const [stateMod, shellMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/shell.js"),
  ]);
  stateMod.setSession({ readOnly: false, capabilities: {} });
  stateMod.setConnected(true);
  registerCleanup(() => sidebarCleanup?.());

  try {
    shellMod.shell();
  } catch (err) {
    if (err !== SENTINEL) throw err;
  }

  const workspace = nodes.get(".workspace");
  const backdrop = nodes.get(".sidebar-backdrop");
  const event = (timeStamp, target = backdrop) => ({
    timeStamp, target, pointerId: 1, button: 0, isPrimary: true,
    preventDefault() {}, stopPropagation() {},
  });
  const open = () => nodes.get("#open-sidebar").onclick();
  const click = (down, up = down) => {
    backdrop.onpointerdown(down); backdrop.onpointerup(up); backdrop.onclick(up);
  };
  open();
  click(event(1099), event(1101));
  assert.equal(workspace.classList.contains("sidebar-open"), true, "保护期内开始的触摸不能因晚松手而关闭");
  click(event(1100));
  assert.equal(workspace.classList.contains("sidebar-open"), false, "100ms时独立点击即可关闭，不需等待300ms");
  now = 2000; open();
  backdrop.onclick(event(2200));
  assert.equal(workspace.classList.contains("sidebar-open"), true, "没有独立按下和松开记录时不能关闭");
  click(event(2200), event(2201, nodes.get("#session-sidebar")));
  assert.equal(workspace.classList.contains("sidebar-open"), true);
  backdrop.onpointerdown(event(2200)); backdrop.onpointercancel();
  backdrop.onpointerup(event(2201)); backdrop.onclick(event(2201));
  assert.equal(workspace.classList.contains("sidebar-open"), true);
  click(event(2202));
  assert.equal(workspace.classList.contains("sidebar-open"), false);
});

// ---- 夹具 3：真实 assets/harness/features/appearance/theme.js + theme-files.js ----

async function appearanceThemeHarness({ disk = storage(), loadBuiltins = true } = {}) {
  const loader = createHarnessModuleLoader({
    mocks: {
      "diagnostics.js": { recordDiagnostic: noop },
      "platform.js": { isAndroidContainer: () => false },
    },
    globals: {
      localStorage: disk,
      matchMedia: () => ({ matches: false }),
    },
  });
  const themeMod = await loader.importModule("features/appearance/theme.js");
  if (loadBuiltins) {
    const loaded = await themeMod.loadBuiltinThemes({ fetchImpl: createBuiltinThemeFetch() });
    assert.equal(loaded.ok, true);
  }
  return { disk, themeMod };
}

// ---- 测试 23–30：外观设置、恢复默认、取色器 HSV/HEX、字体 Select 与主题模式 ----

test("文件阅读字号默认13，旧配置和新设置都限制在6至32且独立于全局字号", async () => {
  const disk = storage();
  const { themeMod } = await appearanceThemeHarness({ disk });
  for (const [saved, expected] of [[undefined, 13], [null, 13], [6, 6], [12, 12], [13, 13], [14, 14], [16, 16], [32, 32], [40, 32], [5, 6], ["8", 13]]) {
    disk.setItem("elves-web-appearance", JSON.stringify({ fontSize: 20, fileReadingFontSize: saved }));
    const next = themeMod.readAppearance();
    themeMod.setAppearance(next);
    assert.equal(themeMod.currentFileReadingFontSize(), expected);
    assert.equal(next.fontSize, 20);
  }
  assert.equal(themeMod.defaultAppearance().fileReadingFontSize, 13);
});


test("新会话设置默认仅 Codex、正文950和界面14代码12文件阅读13px字体，兼容旧颜色及隔离主题", async () => {
  const disk = storage();
  const { themeMod } = await appearanceThemeHarness({ disk });
  const defaults = themeMod.readAppearance();
  assert.deepEqual(JSON.parse(JSON.stringify(defaults.sessionTypes)), { codex: true, claude: false, antigravity: false });
  assert.equal(defaults.conversationWidth, 950);
  assert.equal(defaults.fontSize, 14); assert.equal(defaults.codeFontSize, 12);
  assert.equal(defaults.fileReadingFontSize, 13);
  assert.equal(defaults.uiFont, ""); assert.equal(defaults.codeFont, "");
  assert.equal(defaults.themePreset, "elver");
  assert.deepEqual(JSON.parse(JSON.stringify(defaults.colors)), {
    light: { background: "#ffffff", foreground: "#1a1c1f", accent: "#0078d4", button: "#16a34a", contrast: 45 },
    dark: { background: "#222222", foreground: "#d4d4d4", accent: "#0078d4", button: "#16a34a", contrast: 60 }
  });
  assert.equal(defaults.backgroundOpacity, 5);
  disk.setItem("elves-web-appearance", JSON.stringify({ fontSize: 17, codeFontSize: 18, fileReadingFontSize: 15, conversationWidth: 100000,
    uiFont: "Consolas;url(invalid)", colors: { dark: { background: "#232323" } } }));
  const migrated = themeMod.readAppearance();
  assert.equal(migrated.fontSize, 17); assert.equal(migrated.conversationWidth, 950);
  assert.equal(migrated.codeFontSize, 18); assert.equal(migrated.fileReadingFontSize, 15);
  assert.equal(migrated.uiFont, "");
  assert.equal(migrated.colors.dark.background, "#232323");
  assert.equal(migrated.palettes["vscode-plus"].dark.background, "#1f1f1f");
  migrated.palettes["vscode-plus"].dark.background = "#123456";
  assert.equal(migrated.palettes.chatgpt.dark.background, "#232323");
  disk.setItem("elves-web-appearance", JSON.stringify({ theme: "dark", themePreset: "vscode-plus",
    palettes: { elver: { light: { button: "#123456", contrast: 0 } },
      "vscode-plus": { dark: { button: "#abcdef", contrast: 100 } } }, backgroundOpacity: 1 }));
  const configured = themeMod.readAppearance();
  assert.equal(configured.themePreset, "vscode-plus");
  assert.equal(configured.colors.dark.button, "#abcdef"); assert.equal(configured.colors.dark.contrast, 100);
  assert.equal(configured.palettes.elver.light.button, "#123456"); assert.equal(configured.palettes.elver.light.contrast, 0);
  assert.equal(configured.palettes.elver.dark.button, "#16a34a"); assert.equal(configured.palettes.elver.dark.contrast, 60);
  assert.equal(configured.backgroundOpacity, 1);
});

// ---- 夹具 4：真实 assets/harness/features/appearance/dialog.js（mountSettingsPage） ----

async function mountAppearanceDialogHarness({
  appearanceOverrides = {},
  canvasContext = null,
  recordCalls = false,
} = {}) {
  const confirmation = deferred(), deletion = deferred(), calls = [];
  const dom = createDomEnv({ canvasContext });
  const nodes = new Map();
  const selectOptionsById = new Map();
  const screen = dom.element("section", "settings-screen");
  dom.body.append(screen);

  const ensureSelectorNode = selector => {
    if (nodes.has(selector)) return nodes.get(selector);
    const id = selector.startsWith("#") ? selector.slice(1) : "";
    const tag = selector.includes("input") || selector.includes("font") || selector.includes("opacity") || selector.includes("limit") || selector.includes("contrast")
      ? "input" : "div";
    const el = dom.element(tag);
    if (id) el.id = id;
    if (selector.endsWith("-entry")) el.append(dom.element("span", "appearance-nav-icon"));
    if ([
      "#appearance-font", "#appearance-code-font-size", "#appearance-file-reading-font",
      "#appearance-background-opacity", "#appearance-live-thread-limit", "#appearance-conversation-width",
    ].includes(selector)) {
      const field = dom.element("div", "appearance-field");
      const copy = dom.element("span", "appearance-field-copy");
      field.append(copy, el);
    }
    nodes.set(selector, el);
    return el;
  };

  const basePalette = {
    light: { background: "#ffffff", foreground: "#1a1c1f", accent: "#0078d4", button: "#16a34a", contrast: 45 },
    dark: { background: "#222222", foreground: "#d4d4d4", accent: "#0078d4", button: "#16a34a", contrast: 60 },
  };
  let appearanceState = {
    theme: "dark",
    themeMode: "manual",
    themePreset: "custom",
    fontSize: 18,
    codeFontSize: 12,
    fileReadingFontSize: 13,
    backgroundOpacity: 5,
    backgroundFit: "cover",
    conversationWidth: 950,
    projectThreadLimit: 5,
    liveThreadCacheLimit: 8,
    uiFont: "",
    codeFont: "",
    uiFontWeight: 400,
    codeFontWeight: 400,
    sessionTypes: { codex: true, claude: false, antigravity: false },
    sessionInstances: null,
    sessionFilter: "all",
    colors: structuredClone(basePalette),
    palettes: { custom: structuredClone(basePalette) },
    ...appearanceOverrides,
  };
  const original = appearanceState;
  let remoteBackgroundState = { dataUrl: "data:image/png;base64,fixture", name: "custom.png" };
  const background = remoteBackgroundState;
  let remoteBackgroundBusyState = false;
  let remoteBackgroundErrorState = "";
  let remoteBackgroundOperationState = 3;
  const defaults = {
    theme: "dark",
    themeMode: "manual",
    fontSize: 14,
    codeFontSize: 12,
    fileReadingFontSize: 13,
    themePreset: "chatgpt",
    colors: structuredClone(basePalette),
    palettes: { chatgpt: structuredClone(basePalette) },
  };
  const projectVisibleThreadCounts = new Map([["project-a", 20]]);
  const sessionObj = { device: { id: "appearance-device", createdAtMs: 1 } };
  const disk = storage();
  const fakeIndexedDB = {
    open() {
      const req = {};
      queueMicrotask(() => {
        req.result = {
          createObjectStore: noop,
          close: noop,
          transaction() {
            const tx = {};
            const store = {
              delete() {
                if (recordCalls) calls.push(["deleteBackground"]);
                const delReq = {};
                deletion.promise.then(
                  () => {
                    delReq.result = undefined;
                    delReq.onsuccess?.();
                    tx.oncomplete?.();
                  },
                  err => {
                    delReq.error = err;
                    delReq.onerror?.();
                  },
                );
                return delReq;
              },
              get() {
                const getReq = {};
                queueMicrotask(() => { getReq.result = null; getReq.onsuccess?.(); tx.oncomplete?.(); });
                return getReq;
              },
              put() {
                const putReq = {};
                queueMicrotask(() => { putReq.result = undefined; putReq.onsuccess?.(); tx.oncomplete?.(); });
                return putReq;
              },
            };
            return Object.assign(tx, { objectStore: () => store });
          },
        };
        req.onsuccess?.();
      });
      return req;
    },
  };

  let activePopupRef = null;
  let syncCallRecorded = false;
  const loader = createHarnessModuleLoader({
    mocks: {
      "diagnostics.js": { exportAndroidDiagnostics: asyncNoop, sendAndroidDiagnostics: asyncNoop, recordDiagnostic: noop },
      "permissions.js": { mountInstancePermissions: () => ({ show: noop, hide: noop, refreshInstance: noop, dispose: noop }) },
      "platform.js": {
        getAndroidAppInfo: () => null,
        getAndroidNotificationSettings: async () => null,
        isAndroidContainer: () => false,
        openAndroidNotificationSystemSettings: noop,
        requestAndroidNotificationPermission: asyncNoop,
        subscribeAndroidNotificationSettings: () => noop,
      },
      "pwa.js": { getPwaCacheState: () => ({ status: "idle" }), retryPwaCache: asyncNoop },
      "ui/button.js": {
        createButton: ({ label = "", onClick, className = "" } = {}) => {
          const b = dom.element("button", className, label);
          b.onclick = onClick || null;
          return b;
        },
      },
      "ui/dialog.js": {
        confirmAction: (...values) => {
          if (recordCalls) calls.push(["confirm", ...values]);
          return confirmation.promise;
        },
      },
      "ui/dom.js": {
        $: (selector, root) => {
          const hit = root?.querySelector?.(selector);
          if (hit) return hit;
          return ensureSelectorNode(selector);
        },
        button: dom.button,
        element: dom.element,
      },
      "ui/icons.js": { icon: name => dom.element("span", `ui-icon icon-${name}`) },
      "ui/input.js": {
        applyUnitInput: noop,
        createTextInput: ({ id = "", className = "" } = {}) => {
          const input = dom.element("input", className);
          if (id) { input.id = id; nodes.set(`#${id}`, input); }
          return input;
        },
      },
      "ui/motion.js": { MOTION_EXIT_FALLBACK_MS: 165, prefersReducedMotion: () => true, waitForMotionEnd: (_n, _m, cb) => cb?.() },
      "ui/notice.js": { notice: message => { if (recordCalls) calls.push(["notice", message]); } },
      "ui/popup.js": {
        get activePopup() { return activePopupRef; },
        closePopup: () => { activePopupRef = null; },
        fitPopup: noop,
        setActivePopup: v => { activePopupRef = v; },
      },
      "ui/select.js": {
        selectControl: (id, _label, options) => {
          const el = ensureSelectorNode(`#${id}`);
          selectOptionsById.set(id, options);
          el.selectOptions = options;
          return el;
        },
        setSelectOptions: (el, options) => {
          if (el?.id) selectOptionsById.set(el.id, options);
          if (el) el.selectOptions = options;
        },
        setSelectValue: noop,
      },
      "ui/segmented.js": { createSegmented: () => ({ root: dom.element("div"), items: [], setValue: noop, setDisabled: noop }) },
      "ui/switch.js": { createSwitch: () => ({ root: dom.element("label"), input: dom.element("input") }), setSwitchState: noop },
      "ui/tooltip.js": { dismissPinnedRichTooltip: noop },
      "core/actions.js": {
        closeComposerMenus: noop,
        loadSidebar: async (cursor, options) => { if (recordCalls) calls.push(["loadSidebar", cursor, options.fresh]); },
        renderSidebar: () => { if (recordCalls) calls.push(["renderSidebar"]); },
        saveSharedSettings: asyncNoop,
        updateComposer: () => { if (recordCalls) calls.push(["updateComposer"]); },
      },
      "core/pane-registry.js": { readMainSessionState: () => ({ creating: true }) },
      "features/api.js": { api: asyncNoop },
      "features/appearance/apply.js": {
        applyAppearance: persist => { if (recordCalls) calls.push(["apply", persist]); },
        applyAppearanceThemeFile: noop,
        exportActiveAppearanceTheme: () => ({}),
        mountAutomaticThemeLightSetting: () => Object.assign(() => {}, { lightReading: noop }),
        setAppearanceThemeMode: noop,
        setAutomaticThemeLightLux: noop,
      },
      "features/conversation/live-store.js": { pruneLiveThreadStores: noop },
      "features/composer/composer-rules.js": {
        formatSendShortcutLabels: () => ({ enter: "Enter", modEnter: "Ctrl+Enter" }),
        isMacShortcutPlatform: () => false,
        normalizeSendShortcut: v => v || "enter",
        normalizeSessionSendMode: v => v || "queue",
      },
      "features/composer/options-state.js": { rememberInstancePermissionCatalog: noop },
      "features/session/capabilities.js": {
        privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
      },
      "features/session/instance-catalog.js": { renderSessionInstances: noop },
      "features/session/instances.js": { availableSessionInstances: () => [], installedSessionInstances: () => [] },
      "features/settings/remote-settings.js": { mountRemoteSettings: () => ({ show: noop, hide: noop, dispose: noop }) },
      "features/settings/conversation-naming.js": { mountConversationNaming: () => ({ show: noop, hide: noop, dispose: noop }) },
      "features/settings/mcp-settings.js": { mountMcpSettings: () => ({ show: noop, hide: noop, dispose: noop }) },
      "features/settings/skills-settings.js": { mountSkillsSettings: () => ({ show: noop, hide: noop, dispose: noop }) },
      "features/settings/instance-settings-cache.js": {
        settingsEnvironments: async () => [],
        settingsPageCache: () => ({ read: () => null, write: noop, clear: noop }),
      },
      "features/settings/instance-settings.js": {
        instanceSettingPages: [{ id: "types", label: "会话实例", description: "" }],
        mountInstanceSettingsPage: () => ({ show: noop, hide: noop, dispose: noop }),
        mountShortcuts: () => ({ show: noop, hide: noop, dispose: noop }),
        readRememberedSettingsInstance: () => "",
        settingsNavigation: [],
      },
      "features/shell-state.js": {
        sessionMenu: { close: () => { if (recordCalls) calls.push(["closeMenu"]); } },
      },
      "features/sidebar/list-state.js": { projectVisibleThreadCounts },
      "features/settings/shared-state.js": {
        sharedSettingsState: { settings: { sendShortcut: "enter", sessionSendMode: "queue" } },
        sharedSettingsWritable: () => true,
        subscribeSharedSettings: () => noop,
      },
    },
    globals: {
      document: dom.document,
      window: dom.window,
      localStorage: disk,
      indexedDB: fakeIndexedDB,
      matchMedia: dom.window.matchMedia,
      MutationObserver: class { observe() {} disconnect() {} },
    },
  });

  const [stateMod, themeMod, dialogMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/appearance/theme.js"),
    loader.importModule("features/appearance/dialog.js"),
  ]);
  await themeMod.loadBuiltinThemes({ fetchImpl: createBuiltinThemeFetch() });
  themeMod.setAppearance(original);
  themeMod.setRemoteBackground(background);
  themeMod.setRemoteBackgroundBusy(false);
  themeMod.setRemoteBackgroundError("");
  themeMod.setRemoteBackgroundOperation(3);
  stateMod.setSession(sessionObj);
  stateMod.setConnected(false);

  const dispose = dialogMod.mountSettingsPage(screen, { onBack: noop, onBeforeBack: noop });
  calls.length = 0;
  // 包装真实注册的 syncAppearanceThemeControls 以观测恢复完成后的控件同步
  const rawSync = themeMod.syncAppearanceThemeControls;
  themeMod.setSyncAppearanceThemeControls(Object.assign((...args) => {
    syncCallRecorded = true;
    if (recordCalls) calls.push(["syncControls"]);
    return rawSync?.(...args);
  }, { lightReading: rawSync?.lightReading || noop }));
  registerCleanup(() => dispose?.());

  return {
    dom,
    screen,
    nodes,
    selectOptionsById,
    resetButton: nodes.get("#appearance-reset"),
    original,
    background,
    defaults: themeMod.defaultAppearance("dark"),
    calls,
    confirmation,
    deletion,
    session: sessionObj,
    projectVisibleThreadCounts,
    themeMod,
    get appearance() { return themeMod.appearance; },
    set appearance(v) { themeMod.setAppearance(v); },
    get remoteBackground() { return themeMod.remoteBackground; },
    get remoteBackgroundBusy() { return themeMod.remoteBackgroundBusy; },
    set remoteBackgroundBusy(v) { themeMod.setRemoteBackgroundBusy(v); },
    get remoteBackgroundError() { return themeMod.remoteBackgroundError; },
    get remoteBackgroundOperation() { return themeMod.remoteBackgroundOperation; },
    get activePopup() { return activePopupRef; },
    get syncCallRecorded() { return syncCallRecorded; },
    flush: flushMicrotasks,
  };
}


test("外观恢复默认先说明范围并等待二次确认，取消不修改设置或背景", async () => {
  const h = await mountAppearanceDialogHarness({ recordCalls: true });
  const operation = h.resetButton.onclick();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][0], "confirm");
  assert.equal(h.calls[0][1], "恢复默认外观");
  assert.match(h.calls[0][2], /当前客户端.*配色.*字体.*字号.*背景图片/);
  assert.doesNotMatch(h.calls[0][2], /会话宽度|项目会话数|会话筛选|实例开关/);
  assert.equal(h.calls[0][3], "恢复默认外观");
  assert.equal(h.remoteBackgroundBusy, false, "等待确认不启动背景删除");
  assert.equal(h.appearance, h.original);
  assert.equal(h.remoteBackground, h.background);
  h.confirmation.resolve(false); await operation;
  assert.equal(h.calls.length, 1);
  assert.equal(h.remoteBackgroundOperation, 3);
  assert.equal(h.appearance, h.original);
  assert.equal(h.remoteBackground, h.background);
  assert.equal(h.projectVisibleThreadCounts.get("project-a"), 20);
});


test("外观恢复默认仅在确认后删除背景并保存默认设置，完成后保留设置窗口", async () => {
  const h = await mountAppearanceDialogHarness({ recordCalls: true });
  const operation = h.resetButton.onclick();
  h.confirmation.resolve(true); await h.flush();
  assert.equal(h.remoteBackgroundBusy, true);
  assert.equal(h.remoteBackgroundOperation, 4);
  assert.deepEqual(h.calls.map(call => call[0]), ["confirm", "deleteBackground"]);
  assert.equal(h.appearance, h.original, "背景删除完成前不提前覆盖原设置");
  h.deletion.resolve(); await operation;
  assert.equal(h.appearance.theme, "dark");
  assert.equal(h.appearance.fontSize, h.defaults.fontSize);
  assert.equal(h.appearance.themePreset, h.defaults.themePreset);
  assert.deepEqual(JSON.parse(JSON.stringify(h.remoteBackground)), { dataUrl: "", name: "" });
  assert.equal(h.projectVisibleThreadCounts.size, 0);
  assert.deepEqual(h.calls.slice(2), [
    ["apply", true], ["renderSidebar"],
    ["updateComposer"], ["closeMenu"], ["loadSidebar", null, true], ["syncControls"],
  ]);
  assert.equal(h.remoteBackgroundBusy, false);
  assert.equal(h.screen.hidden, false);
});


test("外观恢复默认在关闭设置、更换授权或背景操作进行中时不执行，删除失败保留原设置", async () => {
  for (const change of ["closed", "removed", "device", "reauthorize", "busy"]) {
    const h = await mountAppearanceDialogHarness({ recordCalls: true });
    const operation = h.resetButton.onclick();
    if (change === "closed") h.screen.hidden = true;
    else if (change === "removed") h.screen.isConnected = false;
    else if (change === "device") h.session.device.id = "another-device";
    else if (change === "reauthorize") h.session.device.createdAtMs = 2;
    else h.remoteBackgroundBusy = true;
    h.confirmation.resolve(true); await operation;
    assert.equal(h.calls.length, 1, change);
    assert.equal(h.appearance, h.original);
    assert.equal(h.remoteBackground, h.background);
    assert.equal(h.remoteBackgroundOperation, 3);
  }
  const busy = await mountAppearanceDialogHarness({ recordCalls: true });
  busy.remoteBackgroundBusy = true;
  await busy.resetButton.onclick();
  assert.equal(busy.calls.length, 0, "已有背景操作时不弹出多余确认");
  const failed = await mountAppearanceDialogHarness({ recordCalls: true });
  const operation = failed.resetButton.onclick();
  failed.confirmation.resolve(true); await failed.flush();
  failed.deletion.reject(new Error("无法删除背景图片")); await operation;
  assert.equal(failed.appearance, failed.original);
  assert.equal(failed.remoteBackground, failed.background);
  assert.equal(failed.remoteBackgroundBusy, false);
  assert.equal(failed.remoteBackgroundError, "无法删除背景图片");
  assert.equal(failed.calls.some(call => call[0] === "apply"), false);
});


test("连续取色的 HSV 与 HEX 往返保留原色，灰阶和色相边界保持有效", async () => {
  const h = await mountAppearanceDialogHarness();
  const colorsContainer = h.nodes.get("#appearance-colors");
  const swatchBtn = collectNodes(colorsContainer).find(
    node => node.tag === "button" && node.getAttribute("aria-label")?.includes("颜色")
  );
  assert.ok(swatchBtn, "应渲染配色色块触发按钮");
  swatchBtn.onclick();
  const picker = h.activePopup?.node;
  assert.ok(picker, "点击色块应打开连续取色器浮层");
  const plane = picker.querySelector(".appearance-color-plane");
  const cursor = picker.querySelector(".appearance-color-cursor");
  const hue = picker.querySelector(".appearance-color-hue");
  const hex = picker.querySelector(".color-hex");
  assert.ok(plane && cursor && hue && hex);

  // 通过取色器真实 HEX 输入 -> appearanceHexToHsv -> appearanceHsvToHex 闭环验证全部色值往返与 HSV 合法区间
  for (const color of ["#000000", "#ffffff", "#808080", "#ff0000", "#00ff00", "#0000ff", "#007acc", "#a561df", "#fe0010"]) {
    hex.value = color;
    hex.oninput();
    assert.equal(hex.getAttribute("aria-invalid"), "false", color);
    const hVal = Number(plane.style.getPropertyValue("--color-hue"));
    const sVal = parseFloat(cursor.style.left) / 100;
    const vVal = 1 - parseFloat(cursor.style.top) / 100;
    assert.ok(hVal >= 0 && hVal < 360 && sVal >= 0 && sVal <= 1 && vVal >= 0 && vVal <= 1, color);
    assert.equal(cursor.style.background, color, color);
  }
  // 非法色值拒绝并标记 aria-invalid，不覆盖当前有效颜色
  const validBeforeInvalid = cursor.style.background;
  for (const bad of ["#bad", "not-a-color"]) {
    hex.value = bad;
    hex.oninput();
    assert.equal(hex.getAttribute("aria-invalid"), "true", bad);
    assert.equal(cursor.style.background, validBeforeInvalid, bad);
  }
  // 色相边界 h=360, s=1, v=1 对应 #ff0000
  hex.value = "#00ff00";
  hex.oninput();
  hue.value = "360";
  hue.oninput();
  assert.equal(cursor.style.background, "#ff0000");
});


test("字体 Select 提供系统选项及设备可用字体，并保留已保存的自定义字体", async () => {
  const metrics = {
    font: "",
    measureText() {
      return { width: /Segoe UI|Consolas/.test(this.font) ? 120 : 100 };
    },
  };
  const hCustom = await mountAppearanceDialogHarness({
    appearanceOverrides: { uiFont: "Custom Font", codeFont: "bad;font" },
    canvasContext: metrics,
  });
  const uiOpts = hCustom.selectOptionsById.get("appearance-ui-font");
  const codeOpts = hCustom.selectOptionsById.get("appearance-code-font");
  assert.deepEqual(Array.from(uiOpts, option => option.value),
    ["", "Consolas", "Custom Font", "Segoe UI"]);
  assert.equal(uiOpts[0].label, "系统");
  assert.equal(codeOpts.some(option => option.value === "bad;font"), false);
});


async function themeDiagnosticsHarness({ android = true, systemDark = false } = {}) {
  let hour = 21;
  const disk = storage({ "elves-has-remote-background-v1": "0" });
  const dom = createDomEnv();
  const RealDate = Date;
  class FakeDate extends RealDate {
    getHours() { return hour; }
    getTimezoneOffset() { return -480; }
  }
  const pendingTimers = new Set();
  const loader = createHarnessModuleLoader({
    mocks: {
      "platform.js": {
        isAndroidContainer: () => android,
        getAndroidAppInfo: async () => ({ diagnosticsVersion: 1, requestRoutingVersion: 2 }),
        subscribeAndroidAmbientLight: () => noop,
        syncAndroidSystemBars: noop,
      },
      "ui/dom.js": { $: () => null, element: dom.element },
      "ui/icons.js": { syncProductLogos: noop },
      "ui/notice.js": { notice: noop },
      "features/composer/composer-menus.js": { refitComposerMenus: noop },
      "features/composer/prompt-editor.js": {},
      "features/messages/media-state.js": {},
      "features/settings/shared-state.js": { saveSharedSettings: asyncNoop },
    },
    globals: {
      Date: FakeDate,
      document: dom.document,
      window: dom.window,
      localStorage: disk,
      setTimeout: (fn, ms) => {
        const id = realSetTimeout(() => { pendingTimers.delete(id); fn(); }, ms);
        pendingTimers.add(id);
        return id;
      },
      clearTimeout: id => { pendingTimers.delete(id); realClearTimeout(id); },
      setInterval: () => 1,
      clearInterval: noop,
      matchMedia: query => ({
        matches: /\(prefers-color-scheme:\s*dark\)/.test(query) ? systemDark : false,
        addEventListener: noop,
        removeEventListener: noop,
      }),
    },
  });
  registerCleanup(() => {
    for (const id of pendingTimers) realClearTimeout(id);
    pendingTimers.clear();
  });
  const [themeMod, applyMod] = await Promise.all([
    loader.importModule("features/appearance/theme.js"),
    loader.importModule("features/appearance/apply.js"),
  ]);
  await themeMod.loadBuiltinThemes({ fetchImpl: createBuiltinThemeFetch() });
  return {
    themeMod,
    applyMod,
    get appearance() { return themeMod.appearance; },
    hour(next) { hour = next; },
  };
}


test("浅色与深色预览选择沿用 manual 存储，自动选择仍由自动主题决定", async () => {
  const h = await themeDiagnosticsHarness();
  h.applyMod.setAppearanceThemeMode("manual", { theme: "dark" });
  assert.equal(h.appearance.themeMode, "manual");
  assert.equal(h.appearance.theme, "dark");
  h.applyMod.setAppearanceThemeMode("manual", { theme: "light" });
  assert.equal(h.appearance.theme, "light");
  h.hour(21);
  h.applyMod.setAppearanceThemeMode("auto");
  assert.equal(h.appearance.themeMode, "auto");
  assert.equal(h.appearance.theme, "dark");
});

// ---- 夹具 5：真实 assets/harness/features/sidebar/filters.js + session/instances.js ----

async function sidebarFiltersHarness({
  instances = [
    { id: "codex:local", backend: "codex", label: "Codex · 本机", ready: true, legacyDefault: true },
    { id: "claude:wsl:test", backend: "claude", label: "Claude · WSL · test", ready: true, legacyDefault: true },
  ],
  appearance = { sessionFilter: "all", sessionTypes: { codex: true, claude: false, antigravity: false }, sessionInstances: null },
  disk = null,
} = {}) {
  const dom = createDomEnv();
  const trigger = dom.button("", "筛选会话");
  trigger.id = "sidebar-type-filter";
  dom.body.append(trigger);

  const mocks = {
    "diagnostics.js": { recordDiagnostic: noop },
    "platform.js": { isAndroidContainer: () => false },
    "ui/dom.js": { $: sel => sel === "#sidebar-type-filter" ? trigger : null },
    "ui/icons.js": { icon: name => dom.element("span", `ui-icon ${name}`) },
    "ui/notice.js": { notice: noop },
    "ui/popup.js": { activePopup: null, renderPopup: noop },
    "core/actions.js": { renderSidebar: noop, saveSharedSettings: asyncNoop },
    "features/sidebar/list-state.js": { projectVisibleThreadCounts: new Map(), setRecentLimit: noop },
    "features/session/capabilities.js": {
      claudeThreadId: id => typeof id === "string" && /^claude-(?:[0-9a-f-]{36}|agent-[0-9a-f-]{36}-[A-Za-z0-9_-]{1,64})$/i.test(id),
      antigravityThreadId: id => typeof id === "string" && /^antigravity-[A-Za-z0-9_-]{1,100}$/i.test(id),
      conversationBackend(item) {
        if (item?.backend === "claude" || item?.backend === "antigravity" || item?.backend === "codex") return item.backend;
        if (typeof item?.instanceId === "string" && item.instanceId.startsWith("claude:")) return "claude";
        if (typeof item?.instanceId === "string" && item.instanceId.startsWith("antigravity:")) return "antigravity";
        if (typeof item?.id === "string" && /^claude-(?:[0-9a-f-]{36}|agent-[0-9a-f-]{36}-[A-Za-z0-9_-]{1,64})$/i.test(item.id)) return "claude";
        return "codex";
      },
    },
  };
  const loader = createHarnessModuleLoader({
    mocks,
    globals: {
      document: dom.document,
      window: dom.window,
      localStorage: disk || storage(),
      matchMedia: () => ({ matches: false }),
    },
  });
  const [themeMod, instancesMod, filtersMod] = await Promise.all([
    loader.importModule("features/appearance/theme.js"),
    loader.importModule("features/session/instances.js"),
    loader.importModule("features/sidebar/filters.js"),
  ]);
  if (instances.length) instancesMod.setSessionInstances(instances);
  if (appearance) themeMod.setAppearance(appearance);
  return { trigger, themeMod, instancesMod, filtersMod };
}

// ---- 测试 31–35：会话筛选与侧栏刷新保留右键菜单锚点 ----

test("会话类型筛选与启用开关取交集，原生 Claude ID 也按同一规则过滤", async () => {
  const { filtersMod } = await sidebarFiltersHarness();
  const codex = { id: "codex-thread" }, claude = { id: "claude-12345678-1234-1234-1234-123456789abc" };
  for (const [enabled, filter, expected] of [
    [{ codex: true, claude: false }, "all", [true, false]],
    [{ codex: true, claude: true }, "all", [true, true]],
    [{ codex: true, claude: true }, "codex", [true, false]],
    [{ codex: true, claude: true }, "claude", [false, true]],
    [{ codex: true, claude: false }, "claude", [false, false]],
  ]) {
    const preferences = { sessionTypes: enabled, sessionFilter: filter };
    assert.deepEqual([filtersMod.sessionTypeVisible(codex, preferences), filtersMod.sessionTypeVisible(claude, preferences)], expected);
  }
});


test("项目筛选保留 Codex App 空项目和置顶项目，关闭实例及 Claude 筛选仍按各自范围显示", async () => {
  const { filtersMod } = await sidebarFiltersHarness();
  const empty = { id: "app-empty", backend: "codex", instanceId: "codex:local", threads: [] };
  const pinned = { ...empty, id: "app-pinned", pinned: true };
  const shared = { ...empty, id: "shared", threads: [
    { id: "claude-thread", backend: "claude", instanceId: "claude:wsl:test" }
  ] };
  for (const filter of ["all", ["codex:local"], ["codex:local", "claude:wsl:test"]]) {
    const preferences = { sessionTypes: { codex: true, claude: true }, sessionFilter: filter };
    assert.equal(filtersMod.projectTypeVisible(empty, preferences), true);
    assert.equal(filtersMod.projectTypeVisible(pinned, preferences), true);
  }
  const claudeOnly = { sessionTypes: { codex: true, claude: true }, sessionFilter: ["claude:wsl:test"] };
  assert.equal(filtersMod.projectTypeVisible(empty, claudeOnly), false);
  assert.equal(filtersMod.projectTypeVisible(shared, claudeOnly), true);
  const codexDisabled = { sessionTypes: { codex: false, claude: true }, sessionFilter: "all" };
  assert.equal(filtersMod.projectTypeVisible(pinned, codexDisabled), false);
  assert.equal(filtersMod.projectTypeVisible(shared, codexDisabled), true);

  // 运行时验证真实 features/sidebar/list.js 在项目视图下按 projectTypeVisible 保留空 Codex 项目、按 Claude 筛选隐藏空 Codex 项目
  const listDom = createDomEnv();
  const sidebarContent = listDom.element("div", "sidebar-content");
  sidebarContent.id = "sidebar-content";
  const viewToggle = listDom.button("", "切换视图");
  viewToggle.id = "sidebar-view-toggle";
  listDom.body.append(sidebarContent, viewToggle);
  let activeFilter = ["codex:local"];
  const listLoader = createHarnessModuleLoader({
    globals: {
      document: listDom.document,
      window: listDom.window,
      localStorage: storage(),
      sessionStorage: storage(),
    },
    mocks: {
      "ui/dom.js": {
        $: sel => listDom.document.querySelector(sel),
        element: (tag, cls, text) => listDom.element(tag, cls, text),
        button: (text, label, action, cls) => listDom.button(text, label, action, cls),
      },
      "ui/icons.js": { icon: name => listDom.element("span", `ui-icon icon-${name}`) },
      "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, togglePopup: noop, renderPopup: noop, fitPopup: noop },
      "ui/select.js": { setSelectOptions: noop },
      "core/pane-registry.js": { readMainSessionState: () => ({ selectedId: null, creating: false, thread: null }) },
      "core/actions.js": { reloadThread: asyncNoop, mutate: asyncNoop, selectThread: asyncNoop },
      "features/session/capabilities.js": { anyBackendConnected: () => true, isActiveThread: () => false, privateInputScope: () => "scope" },
      "features/session/instances.js": {
        availableSessionInstances: () => [
          { id: "codex:local", backend: "codex", label: "Codex", legacyDefault: true },
          { id: "claude:wsl:test", backend: "claude", label: "Claude · test", legacyDefault: true },
        ],
        conversationInstanceId: item => item?.instanceId || "codex:local",
        sessionInstanceEnabled: () => true,
      },
      "features/appearance/theme.js": {
        appearance: {
          get sessionFilter() { return activeFilter; },
          sessionInstances: { "codex:local": true, "claude:wsl:test": true },
          sessionTypes: { codex: true, claude: true },
        },
      },
      "features/composer/creation-state.js": { newChatProjectOptions: () => [] },
      "features/composer/drafts.js": { threadHasUnsentDraft: () => false },
      "features/composer/new-chat.js": { changeCreationProject: noop },
      "features/conversation/selection-state.js": { selectionController: null },
      "features/conversation/selection.js": { startNewChat: noop },
      "features/messages/user-content.js": { markVisibleThreadRead: noop },
      "features/session/open-in.js": { projectOpenInExplorer: () => null, threadOpenInMenu: () => null },
      "features/session/related-state.js": { relatedSessionView: null, relatedThreadViews: new Map() },
      "features/session/thread-cache.js": { rememberThreadDisplayList: noop },
      "features/settings/shared-state.js": { sharedSettingsState: { settings: {} }, sharedSettingsWritable: () => true },
      "features/shell-state.js": { sessionMenu: null },
      "features/sidebar/actions.js": {
        bindSidebarRowMenu: noop,
        changeSidebar: noop,
        independentThreadWindowAvailable: () => false,
        openIndependentThreadWindow: noop,
        renameSidebarThread: noop,
        restoreSidebarPreferences: noop,
        rowMenu: (id, label, options) => {
          const btn = listDom.button("…", label, noop, "row-menu-button");
          btn.id = id;
          btn.menuOptions = options;
          return btn;
        },
        sidebarBusy: false,
        sidebarFilters: { mode: "project", chats: "updated", projects: "updated", pinned: "updated", showPinned: false, prioritySort: "default" },
        sidebarPreferences: { view: "projects", projects: "updated", collapsed: [] },
      },
      "features/sidebar/deletion-state.js": {
        filterDeletedSidebar: noop,
        threadDeletionLocked: () => false,
        threadDeletionRecord: () => null,
      },
      "features/sidebar/list-state.js": {
        collapsedSidebarSections: new Set(),
        projectVisibleThreadCounts: new Map(),
        recentLimit: 100,
        search: "",
        setRecentLimit: noop,
        setSidebarRequest: noop,
        setSidebarVersion: noop,
        sidebarRequest: null,
        sidebarVersion: 1,
      },
      "features/sidebar/thread-deletion.js": { deleteThread: asyncNoop },
      "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
      "session-status.js": { sessionStatusPresentation: () => ({ state: "idle", label: "" }), sidebarAttentionState: () => "idle" },
      "background-tasks.js": { backgroundTaskCount: () => 0 },
    },
  });
  const [listStateMod, listMod] = await Promise.all([
    listLoader.importModule("core/state.js"),
    listLoader.importModule("features/sidebar/list.js"),
  ]);
  listStateMod.setConnected(true);
  listStateMod.setSession({ device: { id: "dev-proj" }, readOnly: false });
  listStateMod.setSidebar({
    recent: [],
    pinnedThreads: [],
    preferences: { mode: "project", chats: "updated", projects: "updated", pinned: "updated" },
    projects: [
      { ...empty, name: "Codex 空项目" },
      { ...pinned, name: "Codex 置顶空项目" },
      { ...shared, name: "混合项目" },
    ],
  });
  listMod.renderSidebar();
  const codexLabels = listDom.document.querySelectorAll(".project-label").map(n => n.textContent);
  assert.deepEqual(codexLabels, ["Codex 置顶空项目", "Codex 空项目", "混合项目"], "筛选 Codex 时空 Codex 项目和置顶空项目必须保持渲染");
  activeFilter = ["claude:wsl:test"];
  listMod.renderSidebar();
  const claudeLabels = listDom.document.querySelectorAll(".project-label").map(n => n.textContent);
  assert.deepEqual(claudeLabels, ["混合项目"], "仅筛选 Claude 时空 Codex 项目应隐藏，仅保留含 Claude 会话的项目");
});


test("会话实例筛选分别显示同类型 WSL 选项，精确匹配实例并遵循各自启用开关", async () => {
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex", legacyDefault: true },
    { id: "claude:wsl:a", backend: "claude", label: "Claude · Ubuntu", distribution: "Ubuntu", legacyDefault: true },
    { id: "claude:wsl:b", backend: "claude", label: "Claude · Debian", distribution: "Debian" },
  ];
  const appearance = {
    sessionFilter: "claude:wsl:b",
    sessionInstances: { "codex:local": true, "claude:wsl:a": true, "claude:wsl:b": true },
  };
  const { trigger, filtersMod } = await sidebarFiltersHarness({ instances, appearance });
  const rows = [
    { id: "codex", instanceId: "codex:local" },
    { id: "a", backend: "claude", instanceId: "claude:wsl:a" },
    { id: "b", backend: "claude", instanceId: "claude:wsl:b" },
    { id: "legacy-b", backend: "claude", wslDistribution: "Debian" },
  ];
  filtersMod.renderSessionFilter();
  assert.deepEqual(Array.from(trigger.menuOptions, option => [option.value, option.label]), [
    ["all", "全部会话"], ["codex:local", "Codex"],
    ["claude:wsl:a", "Claude · Ubuntu"], ["claude:wsl:b", "Claude · Debian"],
  ]);
  assert.deepEqual(rows.map(row => filtersMod.sessionTypeVisible(row)), [false, false, true, true]);
  appearance.sessionInstances["claude:wsl:b"] = false;
  assert.deepEqual(rows.map(row => filtersMod.sessionTypeVisible(row)), [false, false, false, false]);
  filtersMod.renderSessionFilter();
  assert.equal(trigger.menuOptions.some(option => option.value === "claude:wsl:b"), false,
    "未开启的实例直接隐藏，不能只置灰");
  appearance.sessionFilter = ["codex:local", "claude:wsl:a"];
  assert.deepEqual(rows.map(row => filtersMod.sessionTypeVisible(row)), [true, true, false, false]);
  appearance.sessionFilter = "all";
  assert.deepEqual(rows.map(row => filtersMod.sessionTypeVisible(row)), [true, true, false, false]);
  assert.equal(rows.length, 4, "筛选不能改写原列表快照");
});


test("实例筛选可持久保存，旧类型选择迁到启用的默认实例且不扩大到其他类型", async () => {
  const disk = storage();
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex", legacyDefault: true },
    { id: "claude:wsl:a", backend: "claude", label: "Claude · Ubuntu", legacyDefault: true },
    { id: "claude:wsl:b", backend: "claude", label: "Claude · Debian" },
  ];
  const { themeMod, filtersMod } = await sidebarFiltersHarness({ instances, disk });
  disk.setItem("elves-web-appearance", JSON.stringify({
    sessionFilter: "claude:wsl:b",
    sessionInstances: { "codex:local": true, "claude:wsl:a": true, "claude:wsl:b": true },
  }));
  const preferences = { ...themeMod.readAppearance(), ...themeMod.legacySharedAppearance() };
  assert.deepEqual(Array.from(preferences.sessionFilter), ["claude:wsl:b"]);
  preferences.sessionFilter = "claude";
  assert.deepEqual(Array.from(filtersMod.sessionFilterValue(preferences)), ["claude:wsl:a"]);
  preferences.sessionInstances["claude:wsl:a"] = false;
  assert.deepEqual(Array.from(filtersMod.sessionFilterValue(preferences)), ["claude:wsl:b"]);
  preferences.sessionInstances["claude:wsl:b"] = false;
  assert.deepEqual(Array.from(filtersMod.sessionFilterValue(preferences)), ["claude:wsl:a"]);
  assert.equal(filtersMod.sessionTypeVisible({ instanceId: "codex:local" }, preferences), false);
});


test("侧栏刷新保留同一个右键菜单并按新行位置修正锚点", async () => {
  const dom = createDomEnv();
  const sidebarRoot = dom.element("div", "sidebar-content");
  sidebarRoot.id = "sidebar-content";
  sidebarRoot.rect = { left: 0, top: 0, right: 400, bottom: 800, width: 400, height: 800 };
  dom.body.append(sidebarRoot);

  let triggerRect = { left: 200, top: 400, width: 24, height: 24 };
  const threadItem = { id: "thread-1", title: "会话一", instanceId: "codex:local", updatedAt: 1000 };
  const sidebarData = {
    recent: [threadItem], pinnedThreads: [], projects: [],
    preferences: { mode: "recent", chats: "all", projects: "all", pinned: "all" },
  };
  const sidebarPrefs = { mode: "recent", chats: "all", projects: "all", pinned: "all", showPinned: false, prioritySort: "default" };
  const viewToggle = dom.button("", "切换视图");
  viewToggle.id = "sidebar-view-toggle";

  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dom.js": {
        $: sel => sel === "#sidebar-content" ? sidebarRoot
          : sel === "#sidebar-view-toggle" ? viewToggle : null,
        button: dom.button,
        element: dom.element,
      },
      "ui/clipboard.js": { copyText: noop },
      "ui/icons.js": { icon: name => dom.element("span", `ui-icon ${name}`) },
      "ui/input.js": {
        createSearchInput: () => {
          const input = dom.element("input", "menu-search");
          return { wrap: input, input, dispose: noop };
        },
      },
      "ui/motion.js": {
        MOTION_EXIT_FALLBACK_MS: 120,
        canAnimateMotion: () => false,
        prefersReducedMotion: () => true,
        waitForMotionEnd: () => ({ cancel: noop }),
      },
      "ui/notice.js": { notice: noop },
      "ui/select.js": { setSelectOptions: noop },
      "core/actions.js": { mutate: asyncNoop, reloadThread: asyncNoop, selectThread: asyncNoop },
      "core/pane-registry.js": {
        getMainConversationPane: () => null,
        getMainPaneRef: () => null,
        readMainSessionState: () => ({ selectedId: null, thread: null }),
      },
      "core/util.js": { randomId: () => "req-1" },
      "features/api.js": { api: asyncNoop, promoteReadPriority: () => noop },
      "features/appearance/theme.js": { appearance: { projectThreadLimit: 5, sessionFilter: "all" } },
      "features/composer/creation-state.js": { newChatProjectOptions: () => [] },
      "features/composer/drafts.js": { threadHasUnsentDraft: () => false },
      "features/composer/new-chat.js": { changeCreationProject: noop },
      "features/conversation/selection-state.js": { selectionController: null },
      "features/conversation/selection.js": { startNewChat: noop },
      "features/messages/user-content.js": { markVisibleThreadRead: noop },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false,
        anyBackendConnected: () => true,
        claudeThreadId: () => false,
        isActiveThread: () => false,
        privateInputScope: () => "scope-1",
      },
      "features/session/connection-state.js": {
        foregroundReadGeneration: 1,
        initialAuthenticationRequired: false,
        recordRuntimeDiagnostic: noop,
      },
      "features/session/instances.js": {
        conversationInstanceId: () => "codex:local",
        sessionInstanceEnabled: () => true,
      },
      "features/session/open-in.js": {
        projectOpenInExplorer: () => null,
        threadOpenInMenu: () => null,
      },
      "features/session/related-state.js": {
        relatedSessionView: null,
        relatedThreadViews: new Map(),
      },
      "features/session/thread-cache.js": {
        rememberThreadDisplay: noop,
        rememberThreadDisplayList: noop,
      },
      "features/settings/shared-state.js": {
        sharedSettingsState: { settings: {} },
        sharedSettingsWritable: () => true,
      },
      "features/shell-state.js": { sessionMenu: null },
      "features/sidebar/actions.js": {
        bindSidebarRowMenu: noop,
        changeSidebar: noop,
        independentThreadWindowAvailable: () => false,
        openIndependentThreadWindow: noop,
        renameSidebarThread: noop,
        restoreSidebarPreferences: noop,
        rowMenu: (id, label, options) => {
          const b = dom.button("", label, null, "row-menu-button");
          b.id = id;
          b.menuOptions = typeof options === "function" ? options() : options;
          const ownRect = { ...triggerRect };
          b.getBoundingClientRect = () => ({
            ...ownRect,
            right: ownRect.left + ownRect.width,
            bottom: ownRect.top + ownRect.height,
          });
          return b;
        },
        sidebarBusy: false,
        sidebarFilters: sidebarPrefs,
        sidebarPreferences: sidebarPrefs,
      },
      "features/sidebar/deletion-state.js": {
        filterDeletedSidebar: noop,
        threadDeletionLocked: () => false,
        threadDeletionRecord: () => null,
      },
      "features/sidebar/filters.js": {
        projectTypeVisible: () => true,
        renderSessionFilter: noop,
        sessionTypeVisible: () => true,
      },
      "features/sidebar/list-state.js": {
        projectVisibleThreadCounts: new Map(),
        recentLimit: 100,
        search: "",
        setRecentLimit: noop,
        setSidebarRequest: noop,
        setSidebarVersion: noop,
        sidebarRecentDateGroups: items => (items.length ? [{ key: "today", label: "今天", items }] : []),
        sidebarRequest: null,
        sidebarVersion: 1,
      },
      "features/sidebar/thread-deletion.js": { deleteThread: asyncNoop },
      "session-status.js": {
        sessionStatusPresentation: () => ({ state: "idle", label: "" }),
        sidebarAttentionState: () => "idle",
      },
      "background-tasks.js": { backgroundTaskCount: () => 0 },
      "platform.js": { desktopClient: () => false },
    },
    globals: {
      document: dom.document,
      window: dom.window,
    },
  });

  const [stateMod, popupMod, listMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("ui/popup.js"),
    loader.importModule("features/sidebar/list.js"),
  ]);
  stateMod.setSession({ readOnly: false, device: { id: "dev-1" } });
  stateMod.setConnected(true);
  stateMod.setSidebar(sidebarData);

  // 1) 首次渲染侧栏，取出真实行菜单按钮并用真实 openPopup 在 (260, 425) 打开右键弹层
  listMod.renderSidebar();
  const oldTrigger = sidebarRoot.querySelector(".row-menu-button");
  assert.ok(oldTrigger && oldTrigger.id, "侧栏行应渲染带稳定 id 的行菜单按钮");
  popupMod.openPopup(oldTrigger, { position: { x: 260, y: 425 } });
  const popup = popupMod.activePopup;
  assert.ok(popup, "应打开真实右键弹层");
  let showPopoverCalls = 0;
  const origShowPopover = popup.node.showPopover.bind(popup.node);
  popup.node.showPopover = () => { showPopoverCalls += 1; return origShowPopover(); };
  const replacesBeforeRefresh = popup.list.replaceCount;

  // 2) 清空 DOM 复用缓存模拟行节点重绘并移动到新坐标 (220, 460)，再次调用真实 renderSidebar()
  //    captureSidebarPopup 按行内偏移 (60, 25) 记录，restoreSidebarPopup 换绑新触发器并把锚点修正为 (280, 485)
  delete sidebarRoot._sidebarDomCache;
  triggerRect = { left: 220, top: 460, width: 24, height: 24 };
  listMod.renderSidebar();
  const newTrigger = dom.document.getElementById(oldTrigger.id);
  assert.ok(newTrigger && newTrigger !== oldTrigger);
  assert.equal(popupMod.activePopup, popup, "侧栏刷新不能销毁并重新创建弹层");
  assert.equal(popup.trigger, newTrigger);
  assert.deepEqual([popup.position.x, popup.position.y], [280, 485], "按新行位置恢复同一右键锚点");
  assert.equal(popup.list.replaceCount, replacesBeforeRefresh + 1, "只更新当前弹层内容");
  assert.equal(showPopoverCalls, 0, "不能再次执行打开动画和 showPopover");
  assert.equal(newTrigger.getAttribute("aria-expanded"), "true");
  assert.equal(newTrigger.getAttribute("aria-controls"), "active-popup");

  // 3) 原会话行从侧栏消失时关闭旧菜单，不能重绑到其他会话
  sidebarData.recent = [];
  listMod.renderSidebar();
  assert.equal(popupMod.activePopup, null, "原会话行消失时关闭旧菜单，不能重绑到其他会话");
  assert.equal(showPopoverCalls, 0);
});


// ---- 夹具 6：真实 ui/popup.js + ui/menu-parts.js + features/sidebar/filters.js + session/instance-catalog.js + global-input.js ----

async function sessionFilterPopupHarness({
  enabled = ["codex:local", "claude:wsl:a", "claude:wsl:b"],
  filter = "all",
} = {}) {
  const dom = createDomEnv({
    defaultRect: () => ({ left: 100, top: 100, right: 324, bottom: 420, width: 224, height: 320 }),
  });
  const saved = [];
  const nodes = new Map();
  const trigger = dom.element("button");
  trigger.id = "sidebar-type-filter";
  dom.body.append(trigger);
  nodes.set("#sidebar-type-filter", trigger);

  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex", ready: true, legacyDefault: true },
    { id: "claude:wsl:a", backend: "claude", label: "Claude · A", ready: true, legacyDefault: true },
    { id: "claude:wsl:b", backend: "claude", label: "Claude · B", ready: true },
    { id: "claude:wsl:off", backend: "claude", label: "Claude · 未开启", ready: true },
  ];
  const appearanceObj = {
    sessionFilter: filter,
    sessionInstances: Object.fromEntries(instances.map(instance => [instance.id, enabled.includes(instance.id)])),
  };
  let catalogResult = {
    instances,
    types: [{ id: "codex", label: "Codex" }, { id: "claude", label: "Claude" }],
  };
  let renderSidebarImpl = () => {};

  const loader = createHarnessModuleLoader({
    mocks: {
      "diagnostics.js": { recordDiagnostic: noop },
      "platform.js": { isAndroidContainer: () => false },
      "ui/dom.js": {
        $: sel => nodes.get(sel) || dom.document.querySelector(sel),
        element: dom.element,
        button: dom.button,
      },
      "ui/icons.js": { icon: name => dom.element("span", "ui-icon", name) },
      "ui/notice.js": { notice: noop },
      "ui/datetime.js": { activeDateTimePicker: null, closeDateTimePicker: noop, isDateTimeOwnedPopup: () => false },
      "ui/motion.js": {
        MOTION_EXIT_FALLBACK_MS: 120,
        canAnimateMotion: () => false,
        prefersReducedMotion: () => true,
        waitForMotionEnd: (_n, _o) => ({ cancel: noop }),
      },
      "ui/input.js": {
        createSearchInput: () => {
          const input = dom.element("input", "menu-search");
          return { wrap: input, input, dispose: noop };
        },
      },
      "ui/select.js": { setSelectOptions: noop },
      "ui/clipboard.js": { copyText: noop },
      "core/actions.js": {
        renderSidebar: () => renderSidebarImpl(),
        saveSharedSettings: patch => {
          if (patch.sessionInstances) {
            appearanceObj.sessionInstances = { ...appearanceObj.sessionInstances, ...patch.sessionInstances };
          }
          if (patch.sessionFilter !== undefined) {
            appearanceObj.sessionFilter = patch.sessionFilter;
          }
          saved.push(JSON.parse(JSON.stringify(patch)));
          renderSidebarImpl();
          return Promise.resolve();
        },
        loadSidebar: asyncNoop,
        updateComposer: noop,
        closeComposerMenus: noop,
        mutate: asyncNoop,
        reloadThread: asyncNoop,
        selectThread: asyncNoop,
      },
      "core/pane-registry.js": {
        conversationPaneFromNode: () => null,
        getAllRegisteredConversationPanes: () => [],
        getFocusedConversationPane: () => null,
        getMainConversationPane: () => null,
        getMainPaneRef: () => null,
        readMainSessionState: () => ({ creating: false, selectedId: null, thread: null }),
        setFocusedConversationPane: noop,
      },
      "core/util.js": { randomId: () => "id-1" },
      "features/api.js": {
        api: async path => {
          if (path === "/api/settings/environments") return structuredClone(catalogResult);
          return {};
        },
        promoteReadPriority: () => noop,
      },
      "features/appearance/theme.js": { appearance: appearanceObj },
      "features/composer/creation-state.js": {
        assignCreationBackend: noop,
        creationInstanceId: "codex:local",
        newChatProjectOptions: () => [],
        setCreationInstanceId: noop,
      },
      "features/composer/drafts.js": { threadHasUnsentDraft: () => false },
      "features/composer/new-chat.js": { changeCreationProject: noop, setCreationBackend: noop },
      "features/conversation/selection-state.js": { selectionController: null },
      "features/conversation/selection.js": { startNewChat: noop },
      "features/messages/user-content.js": { markVisibleThreadRead: noop },
      "features/queue/queue.js": { finishQueueDrag: noop },
      "features/queue/state.js": { queueDrag: null },
      "features/session/capabilities.js": {
        antigravityThreadId: () => false,
        anyBackendConnected: () => true,
        claudeThreadId: id => typeof id === "string" && /^claude-/i.test(id),
        conversationBackend: item => item?.backend || (String(item?.instanceId || "").startsWith("claude:") ? "claude" : "codex"),
        isActiveThread: () => false,
        isComputerUseActive: () => false,
        privateInputScope: () => "scope-1",
      },
      "features/session/connection-state.js": {
        foregroundReadGeneration: 1,
        initialAuthenticationRequired: false,
        recordRuntimeDiagnostic: noop,
      },
      "features/session/open-in.js": { projectOpenInExplorer: () => null, threadOpenInMenu: () => null },
      "features/session/related-state.js": {
        relatedNavigationOwner: "o",
        relatedSessionView: null,
        relatedThreadOperations: new Map(),
        relatedThreadViews: new Map(),
        sideCreationHistoryKey: "k",
        sideCreationView: null,
      },
      "features/session/related.js": {
        dismissSideCreation: noop,
        handleSideThreadShortcut: () => false,
        handleTransientHistoryPop: noop,
        ownsRelatedOperation: () => false,
        requestSideCreationBack: noop,
        returnToParentSession: asyncNoop,
        showSideCreation: noop,
        updateSideCreationStatus: noop,
      },
      "features/session/thread-cache.js": {
        rememberThreadDisplay: noop,
        rememberThreadDisplayList: noop,
        warmCachedModelCatalogs: noop,
      },
      "features/settings/shared-state.js": {
        sharedSettingsState: { epoch: 1, settings: { sessionInstances: appearanceObj.sessionInstances } },
        sharedSettingsWritable: () => true,
      },
      "features/shell-state.js": { closeMobileSidebar: noop, sessionMenu: null },
      "features/sidebar/actions.js": {
        bindSidebarRowMenu: noop,
        changeSidebar: noop,
        independentThreadWindowAvailable: () => false,
        openIndependentThreadWindow: noop,
        renameSidebarThread: noop,
        restoreSidebarPreferences: noop,
        sidebarBusy: false,
        sidebarPreferences: {},
      },
      "features/sidebar/deletion-state.js": {
        filterDeletedSidebar: noop,
        threadDeletionLocked: () => false,
        threadDeletionRecord: () => null,
      },
      "features/sidebar/list-state.js": {
        projectVisibleThreadCounts: new Map(),
        recentLimit: 100,
        search: "",
        setRecentLimit: noop,
        setSidebarRequest: noop,
        setSidebarVersion: noop,
        sidebarRecentDateGroups: items => (items.length ? [{ key: "today", label: "今天", items }] : []),
        sidebarRequest: null,
        sidebarVersion: 1,
      },
      "features/sidebar/thread-deletion.js": { deleteThread: asyncNoop },
      "session-status.js": {
        sessionStatusPresentation: () => ({ state: "idle", label: "" }),
        sidebarAttentionState: () => "idle",
      },
      "background-tasks.js": { backgroundTaskCount: () => 0 },
    },
    globals: {
      document: dom.document,
      window: dom.window,
    },
  });

  const [stateMod, popupMod, instancesMod, filtersMod, catalogMod, globalInputMod, listMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("ui/popup.js"),
    loader.importModule("features/session/instances.js"),
    loader.importModule("features/sidebar/filters.js"),
    loader.importModule("features/session/instance-catalog.js"),
    loader.importModule("features/global-input.js"),
    loader.importModule("features/sidebar/list.js"),
  ]);
  stateMod.setNativeConnectionVersion(1);
  stateMod.setSession({ device: { id: "dev-1" } });
  instancesMod.setSessionTypes([{ id: "codex", label: "Codex" }, { id: "claude", label: "Claude" }]);
  instancesMod.setSessionInstances(instances);
  renderSidebarImpl = () => filtersMod.renderSessionFilter();

  trigger.onclick = () => {
    filtersMod.renderSessionFilter();
    popupMod.togglePopup(trigger);
  };
  globalInputMod.installGlobalInputHandlers();

  const options = () => popupMod.activePopup?.list.querySelectorAll("button") || [];
  const find = value => options().find(node => node.dataset.value === value);

  return {
    dom,
    trigger,
    instances,
    saved,
    nodes,
    appearance: appearanceObj,
    popupMod,
    filtersMod,
    catalogMod,
    listMod,
    element: dom.element,
    options,
    find,
    get activePopup() { return popupMod.activePopup; },
    open: () => trigger.onclick(),
    click(value) {
      const node = find(value);
      assert.ok(node, `菜单缺少 ${value}`);
      node.focus();
      node.click();
    },
    checked: () => options().filter(node => node.getAttribute("aria-checked") === "true").map(node => node.dataset.value),
    outside: () => dom.document.dispatch("pointerdown", { target: dom.element("button") }),
    focusOutside: () => dom.document.dispatch("focusin", { target: dom.element("input") }),
    async applySessionCatalog(result) {
      catalogResult = result;
      await catalogMod.loadSessionInstances(true);
    },
    renderSidebar: () => renderSidebarImpl(),
  };
}

// ---- 夹具 7：真实 assets/harness/features/session/open-in.js ----

async function openInHarness({
  session = { transport: "desktop", device: { id: "dev-1" }, capabilities: { workspaceOpenIn: true } },
  sidebar = { recent: [], pinnedThreads: [], projects: [] },
  mainState = { creating: false, selectedId: null, thread: null },
  api = async () => ({ ok: true, root: "E:\\项目", targets: [] }),
  validateRemoteReceipt = response => response,
  confirmAction = async () => true,
  notice = noop,
  reloadThread = asyncNoop,
  randomId = () => "request-1",
  localDisk = storage(),
  sessionDisk = storage(),
  tauriBridge = true,
  windowWidth = 1200,
  windowHeight = 800,
  timers = null,
  withRealPopup = false,
  withSidebarList = false,
  withLocalFiles = false,
  fileBrowser = {},
} = {}) {
  const dom = createDomEnv();
  dom.window.innerWidth = windowWidth;
  dom.window.innerHeight = windowHeight;
  if (tauriBridge) dom.window.__TAURI__ = { core: { invoke: noop } };
  else delete dom.window.__TAURI__;

  const mocks = {
    "ui/dom.js": { element: dom.element, button: dom.button, $: () => null },
    "ui/icons.js": { icon: name => dom.element("span", `ui-icon ${name}`) },
    "ui/notice.js": { notice },
    "ui/dialog.js": { confirmAction },
    "ui/clipboard.js": { copyText: fileBrowser.copyText || noop },
    "ui/select.js": { setSelectOptions: noop },
    "ui/motion.js": {
      MOTION_EXIT_FALLBACK_MS: 120,
      canAnimateMotion: () => false,
      prefersReducedMotion: () => true,
      waitForMotionEnd: () => ({ cancel: noop }),
    },
    "ui/input.js": {
      createSearchInput: () => {
        const input = dom.element("input", "menu-search");
        return { wrap: input, input, dispose: noop };
      },
    },
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      getMainConversationPane: () => null,
      getMainPaneRef: () => null,
    },
    "core/util.js": { randomId },
    "channels.js": { validateRemoteReceipt },
    "core/actions.js": { reloadThread, mutate: asyncNoop, selectThread: asyncNoop },
    "features/api.js": { api: (...args) => apiImpl(...args), promoteReadPriority: () => noop },
    "features/session/capabilities.js": {
      privateInputScope: value => value?.device?.id ?? (session ? "scope" : null),
      threadReadOnlyApartFromOwnership: () => false,
      antigravityThreadId: () => false,
      anyBackendConnected: () => true,
      claudeThreadId: () => false,
      isActiveThread: () => false,
    },
    "features/session/related-state.js": {
      relatedSessionView: null,
      relatedThreadViews: new Map(),
    },
    "features/session/thread-cache.js": {
      currentThreadDisplay: () => null,
      rememberThreadDisplay: noop,
      rememberThreadDisplayList: noop,
    },
    "features/session/connection-state.js": {
      foregroundReadGeneration: 1,
      initialAuthenticationRequired: false,
      recordRuntimeDiagnostic: noop,
    },
    "features/session/instances.js": {
      conversationInstanceId: () => "codex:local",
      sessionInstanceEnabled: () => true,
    },
    "features/appearance/theme.js": { appearance: {} },
    "features/composer/creation-state.js": { newChatProjectOptions: () => [] },
    "features/composer/drafts.js": { threadHasUnsentDraft: () => false },
    "features/composer/new-chat.js": { changeCreationProject: noop },
    "features/conversation/selection-state.js": { selectionController: null },
    "features/conversation/selection.js": { startNewChat: noop },
    "features/messages/user-content.js": { markVisibleThreadRead: noop },
    "features/settings/shared-state.js": { sharedSettingsState: { settings: {} }, sharedSettingsWritable: () => true },
    "features/shell-state.js": { sessionMenu: null },
    "features/sidebar/actions.js": {
      bindSidebarRowMenu: noop,
      changeSidebar: noop,
      independentThreadWindowAvailable: () => false,
      openIndependentThreadWindow: noop,
      renameSidebarThread: noop,
      restoreSidebarPreferences: noop,
      sidebarBusy: false,
      sidebarPreferences: {},
    },
    "features/sidebar/deletion-state.js": {
      filterDeletedSidebar: noop,
      threadDeletionLocked: () => false,
      threadDeletionRecord: () => null,
    },
    "features/sidebar/filters.js": {
      projectTypeVisible: () => true,
      renderSessionFilter: noop,
      sessionTypeVisible: () => true,
    },
    "features/sidebar/list-state.js": {
      projectVisibleThreadCounts: new Map(),
      recentLimit: 100,
      search: "",
      setRecentLimit: noop,
      setSidebarRequest: noop,
      setSidebarVersion: noop,
      sidebarRequest: null,
      sidebarVersion: 1,
    },
    "features/sidebar/thread-deletion.js": { deleteThread: asyncNoop },
    "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
    "session-status.js": { sessionStatusPresentation: () => ({ state: "idle", label: "" }), sidebarAttentionState: () => "idle" },
    "background-tasks.js": { backgroundTaskCount: () => 0 },
    "platform.js": { isAndroidContainer: () => Boolean(fileBrowser.android), desktopClient: () => false },
  };
  if (!withRealPopup) {
    mocks["ui/popup.js"] = {
      activePopup: null,
      closePopup: noop,
      openPopup: noop,
      renderPopup: noop,
      fitPopup: noop,
      togglePopup: noop,
    };
  }
  let apiImpl = api;

  const globals = {
    document: dom.document,
    window: dom.window,
    localStorage: localDisk,
    sessionStorage: sessionDisk,
    navigator: { standalone: Boolean(fileBrowser.standalone) },
    ...(timers ? {
      setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
      clearTimeout: noop,
    } : {}),
  };

  const loader = createHarnessModuleLoader({ mocks, globals });
  const imports = [
    loader.importModule("core/state.js"),
    loader.importModule("features/session/open-in.js"),
  ];
  if (withRealPopup) imports.push(loader.importModule("ui/popup.js"));
  if (withSidebarList) imports.push(loader.importModule("features/sidebar/list.js"));
  if (withLocalFiles) imports.push(loader.importModule("features/local-files.js"));

  const mods = await Promise.all(imports);
  let idx = 0;
  const stateMod = mods[idx++];
  const openInMod = mods[idx++];
  const popupMod = withRealPopup ? mods[idx++] : null;
  const listMod = withSidebarList ? mods[idx++] : null;
  const localFilesMod = withLocalFiles ? mods[idx++] : null;

  stateMod.setNativeConnectionVersion(1);
  stateMod.setPageLeaving(false);
  stateMod.setSession(session);
  stateMod.setSidebar(sidebar);

  return {
    dom,
    stateMod,
    openInMod,
    popupMod,
    listMod,
    localFilesMod,
    mainState,
    localDisk,
    sessionDisk,
    setApi(fn) { apiImpl = fn; },
    dispose() { loader.dispose(); },
  };
}

// ---- 测试 36–50：二级菜单、异步预加载、缓存与实例多选筛选 ----

test("二级菜单支持键盘进入返回，父菜单刷新保留子弹层且旧父项不能再触发", async () => {
  const h = await sessionFilterPopupHarness(), copied = [];
  h.trigger.menuOptions = [{ value: "copy", label: "复制", submenuKey: "same",
    submenu: [{ value: "id", label: "复制会话 ID", action: () => copied.push("id") }] }];
  h.popupMod.openPopup(h.trigger);
  const popup = h.activePopup, source = popup.list.querySelector("button");
  const key = (target, value) => ({ target, key: value, preventDefault() {}, stopPropagation() {} });
  popup.node.onkeydown(key(source, "ArrowRight"));
  const submenu = popup.submenu, child = submenu.list.querySelector("button");
  assert.equal(h.dom.document.activeElement, child);
  assert.equal(popup.node.contains(child), true, "子菜单仍属于同一菜单，点击不会被全局外部点击处理抢先关闭");
  h.popupMod.renderPopup();
  assert.equal(popup.submenu, submenu);
  assert.equal(submenu.list.querySelector("button"), child, "刷新不重建子菜单或丢失焦点");
  assert.notEqual(submenu.source, source);
  source.click();
  assert.equal(popup.submenu, submenu, "旧父项点击无效");
  submenu.node.onkeydown(key(child, "Escape"));
  assert.equal(popup.submenu, null);
  assert.equal(h.activePopup, popup);
  assert.equal(h.dom.document.activeElement, popup.list.querySelector("button"));
  popup.list.querySelector("button").click();
  popup.submenu.list.querySelector("button").click();
  assert.deepEqual(copied, ["id"]);
  assert.equal(h.activePopup, null);
});


test("空子菜单使用公共说明内容且保留键盘返回入口", async () => {
  const h = await sessionFilterPopupHarness();
  h.trigger.menuOptions = [{ value: "empty", label: "空目录", submenu: [] }];
  h.popupMod.openPopup(h.trigger);
  h.click("empty");
  const popup = h.activePopup, submenu = popup.submenu;
  assert.equal(submenu.list.querySelectorAll("button").length, 0);
  assert.equal(submenu.list.children[0].textContent, "暂无可用选项");
  assert.ok(submenu.list.children[0].className.split(" ").includes("menu-description"));
  submenu.node.onkeydown({ key: "ArrowLeft", preventDefault() {}, stopPropagation() {} });
  assert.equal(popup.submenu, null);
  assert.equal(h.dom.document.activeElement.dataset.value, "empty");
});


test("异步子菜单关闭后取消读取，迟到应用列表不能污染新菜单", async () => {
  const h = await sessionFilterPopupHarness();
  let finish, signal;
  h.trigger.menuOptions = [{ value: "openIn", label: "打开方式", submenuKey: "old",
    submenu: input => { signal = input.signal; return new Promise(resolve => { finish = resolve; }); } }];
  h.popupMod.openPopup(h.trigger);
  h.activePopup.list.querySelector("button").click();
  assert.equal(h.activePopup.submenu.node.getAttribute("aria-busy"), "true");
  h.popupMod.closePopup();
  assert.equal(signal.aborted, true);
  h.trigger.menuOptions = [{ value: "rename", label: "重命名", action() {} }];
  h.popupMod.openPopup(h.trigger);
  const current = h.activePopup;
  finish([{ value: "vscode", label: "VS Code", action() {} }]);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(h.activePopup, current);
  assert.equal(current.submenu, undefined);
  assert.deepEqual(current.list.querySelectorAll("button").map(node => node.dataset.value), ["rename"]);
});


test("异步子菜单读取失败原地重试，父项失效后释放子菜单", async () => {
  const h = await sessionFilterPopupHarness();
  let reads = 0;
  h.trigger.menuOptions = [{ value: "openIn", label: "打开方式", submenuKey: "same",
    submenu: async () => {
      if (++reads === 1) throw new Error("读取失败");
      return [{ value: "powershell", label: "PowerShell", action() {} }];
    } }];
  h.popupMod.openPopup(h.trigger);
  h.activePopup.list.querySelector("button").click();
  await flushMicrotasks();
  const popup = h.activePopup, submenu = popup.submenu;
  assert.equal(submenu.list.querySelector("button").title, "重新加载打开方式");
  submenu.list.querySelector("button").click();
  await flushMicrotasks();
  assert.equal(popup.submenu, submenu);
  assert.equal(submenu.list.querySelector("button").dataset.value, "powershell");
  h.trigger.menuOptions[0].disabled = true;
  h.popupMod.renderPopup();
  assert.equal(popup.submenu, null);
});


test("文件不存在时打开方式只显示简短删除提示，不提供重新加载按钮", async () => {
  const h = await sessionFilterPopupHarness();
  h.trigger.menuOptions = [{ value: "openIn", label: "打开方式", submenuKey: "missing",
    submenu: async () => { throw new Error("文件不存在或已被删除"); } }];
  h.popupMod.openPopup(h.trigger);
  h.activePopup.list.querySelector("button").click();
  await flushMicrotasks();
  const submenu = h.activePopup.submenu;
  const option = submenu.list.querySelector("button");
  assert.equal(option.children[0].children[0].textContent, "文件不存在或已删除");
  assert.equal(option.disabled, true);
  assert.equal(option.title, "文件不存在或已删除");
});


test("打开方式二级菜单在父菜单打开时提前预加载，就绪后点击直接同步显示且不重复请求", async () => {
  const h = await sessionFilterPopupHarness();
  let reads = 0, resolveFirst, firstSignal;
  h.trigger.menuOptions = [
    { value: "rename", label: "重命名", action() {} },
    { value: "openIn", label: "打开方式", submenuKey: "thread-1",
      submenu: ({ signal }) => {
        reads += 1;
        firstSignal = signal;
        return new Promise(resolve => { resolveFirst = resolve; });
      } }
  ];
  // 1) 父菜单打开瞬间即开始预加载，无需等待点击“打开方式”
  h.popupMod.openPopup(h.trigger);
  assert.equal(reads, 1, "父菜单展开时必须立即触发异步子菜单预加载");
  assert.equal(firstSignal.aborted, false);
  // 2) 预加载完成后点击“打开方式”，须在同一同步帧内直接渲染真实列表，无“正在加载打开方式…”占位
  resolveFirst([
    { value: "vscode", label: "VS Code", action() {} },
    { value: "powershell", label: "PowerShell", action() {} }
  ]);
  await flushMicrotasks();
  h.click("openIn");
  const submenu = h.activePopup.submenu;
  assert.equal(submenu.node.getAttribute("aria-busy"), null, "预加载已就绪时不应进入 aria-busy 加载态");
  assert.deepEqual(
    submenu.list.querySelectorAll("button").map(node => node.dataset.value),
    ["vscode", "powershell"],
    "点击打开方式须同步直接呈现完整应用列表，而非先显示加载占位"
  );
  assert.equal(reads, 1, "点击已预加载子菜单不得重复请求");
  // 3) 仅收起二级子菜单再重新展开同一父菜单下的“打开方式”，仍直接复用预加载结果
  submenu.node.onkeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(h.activePopup.submenu, null);
  assert.equal(firstSignal.aborted, false, "仅收起子菜单不应中止父菜单预加载");
  h.click("openIn");
  assert.deepEqual(
    h.activePopup.submenu.list.querySelectorAll("button").map(node => node.dataset.value),
    ["vscode", "powershell"]
  );
  assert.equal(reads, 1);
  // 4) 父菜单在预加载尚未完成时直接关闭，必须自动中止在途预加载
  h.popupMod.closePopup();
  let pendingSignal;
  h.trigger.menuOptions = [{ value: "openIn", label: "打开方式", submenuKey: "thread-2",
    submenu: ({ signal }) => { pendingSignal = signal; return new Promise(() => {}); } }];
  h.popupMod.openPopup(h.trigger);
  assert.equal(pendingSignal.aborted, false);
  h.popupMod.closePopup();
  assert.equal(pendingSignal.aborted, true, "关闭父菜单必须取消未完成的子菜单预加载");
});


test("打开方式预加载在途时通过同身份短缓存零闪现渲染，预加载返回后静默核对且失败清空缓存", async () => {
  const h = await sessionFilterPopupHarness();
  let resolveFresh, rejectFresh;
  const cachedItems = [{ value: "vscode", label: "VS Code", action() {} }];
  h.trigger.menuOptions = [{
    value: "openIn", label: "打开方式", submenuKey: "cached-1",
    peekSubmenu: () => cachedItems,
    submenu: () => new Promise((resolve, reject) => { resolveFresh = resolve; rejectFresh = reject; })
  }];
  h.popupMod.openPopup(h.trigger);
  // 预加载尚在途中就立刻点击“打开方式”，须直接展示缓存项而非“正在加载打开方式…”
  h.click("openIn");
  const submenu = h.activePopup.submenu;
  assert.equal(submenu.node.getAttribute("aria-busy"), null);
  assert.deepEqual(submenu.list.querySelectorAll("button").map(node => node.dataset.value), ["vscode"]);
  const cachedBtn = submenu.list.querySelector("button");
  // 预加载返回相同列表时原位保留按钮节点（skipUnchanged），不闪烁重建
  resolveFresh([{ value: "vscode", label: "VS Code", action() {} }]);
  await flushMicrotasks();
  assert.equal(submenu.list.querySelector("button"), cachedBtn, "预加载结果与缓存一致时应原位保留按钮节点");
  h.popupMod.closePopup();

  // 若预加载返回文件已删除，必须覆盖先展示的缓存并显示删除提示
  h.trigger.menuOptions = [{
    value: "openIn", label: "打开方式", submenuKey: "cached-deleted",
    peekSubmenu: () => cachedItems,
    submenu: () => new Promise((_, reject) => { rejectFresh = reject; })
  }];
  h.popupMod.openPopup(h.trigger);
  h.click("openIn");
  assert.deepEqual(h.activePopup.submenu.list.querySelectorAll("button").map(node => node.dataset.value), ["vscode"]);
  rejectFresh(new Error("文件不存在或已被删除"));
  await flushMicrotasks();
  const errBtn = h.activePopup.submenu.list.querySelector("button");
  assert.equal(errBtn.title, "文件不存在或已删除");
  assert.equal(errBtn.disabled, true);
});


test("open-in 右键菜单共享同身份 30 秒短缓存供 peekSubmenu 即时返回，切换授权或失败后自动失效", async () => {
  const item = { id: "right-clicked", cwd: "E:\\项目", instanceId: "codex:local" };
  let failNext = false;
  const sessionObj = { transport: "desktop", device: { id: "dev-1" }, capabilities: { workspaceOpenIn: true } };
  const h = await openInHarness({
    session: sessionObj,
    sidebar: { recent: [item], pinnedThreads: [], projects: [] },
    api: async () => {
      if (failNext) throw new Error("文件不存在或已被删除");
      return {
        ok: true, root: item.cwd,
        targets: [
          { target: "vscode", label: "VS Code", available: true },
          { target: "powershell", label: "PowerShell", available: true },
        ],
      };
    },
  });
  const firstMenu = h.openInMod.threadOpenInMenu(item);
  assert.equal(firstMenu.preloadSubmenu, true);
  assert.equal(firstMenu.peekSubmenu(), null, "首次未拉取前 peekSubmenu 为空");
  await firstMenu.submenu({});
  const secondMenu = h.openInMod.threadOpenInMenu(item);
  assert.deepEqual(Array.from(secondMenu.peekSubmenu(), entry => entry.value), ["vscode", "powershell"]);
  // 授权范围变更后不得跨授权复用旧缓存
  sessionObj.device.id = "dev-2";
  assert.equal(secondMenu.peekSubmenu(), null, "授权变化后原菜单 peekSubmenu 必须返回空");
  assert.equal(h.openInMod.threadOpenInMenu(item).peekSubmenu(), null, "新授权不得命中旧授权缓存");
  // 拉取失败后必须清理缓存，避免残留已失效项
  await h.openInMod.threadOpenInMenu(item).submenu({});
  assert.equal(h.openInMod.threadOpenInMenu(item).peekSubmenu().length, 2);
  failNext = true;
  await assert.rejects(h.openInMod.threadOpenInMenu(item).submenu({}), /文件不存在或已被删除/);
  assert.equal(h.openInMod.threadOpenInMenu(item).peekSubmenu(), null, "拉取失败后必须清除旧缓存");
});


test("二级菜单按实际视口向右或向左避让，窄屏重叠保留八像素边距且不显示返回按钮", async () => {
  const h = await sessionFilterPopupHarness();
  h.trigger.menuOptions = [{ value: "copy", label: "复制", submenuWidth: 200,
    submenu: [{ value: "id", label: "复制会话 ID", action() {} }] }];
  h.popupMod.openPopup(h.trigger);
  h.activePopup.list.querySelector("button").click();
  const popup = h.activePopup, submenu = popup.submenu;
  assert.equal(submenu.node.dataset.direction, "right");
  assert.equal(submenu.node.style.left, "327px");
  assert.equal(submenu.back, undefined);
  assert.equal(submenu.node.querySelector(".popup-submenu-back"), null);
  popup.node.rect = { left: 960, right: 1184, top: 100, bottom: 420, width: 224, height: 320 };
  submenu.source.rect = { left: 965, right: 1179, top: 230, bottom: 266 };
  h.popupMod.fitPopup();
  assert.equal(submenu.node.dataset.direction, "left");
  assert.equal(submenu.node.style.left, "757px");
  assert.equal(submenu.node.querySelector(".popup-submenu-back"), null);
  h.dom.window.visualViewport = { offsetLeft: 50, offsetTop: 30, width: 360, height: 700 };
  popup.node.rect = { left: 100, right: 324, top: 100, bottom: 710 };
  submenu.source.rect = { left: 105, right: 319, top: 660, bottom: 696 };
  h.popupMod.fitPopup();
  assert.equal(submenu.node.dataset.direction, "overlap");
  assert.equal(submenu.node.querySelector(".popup-submenu-back"), null, "窄屏重叠展开子菜单不得额外渲染返回按钮");
  assert.ok(Number.parseFloat(submenu.node.style.left) >= 58);
  assert.ok(Number.parseFloat(submenu.node.style.left) + 200 <= 402);
  assert.ok(Number.parseFloat(submenu.node.style.top) >= 38);
  assert.ok(Number.parseFloat(submenu.node.style.top) + 320 <= 722);
  // 点击露出的父菜单空白区域仅关闭子菜单，保留父菜单
  popup.node.onclick({ target: popup.list });
  assert.equal(popup.submenu, null, "点击父菜单非按钮区域应收起子菜单");
  assert.equal(h.activePopup, popup, "收起子菜单后保留父菜单");
  // 触屏再次点击已展开子菜单的同一父项应收起子菜单（含旧版 WebView 经 pointerdown 捕获触控类型），桌面鼠标顺手点击仍保持展开
  const parentBtn = popup.list.querySelector("button");
  popup.node.onpointerdown({ pointerType: "touch", target: parentBtn });
  parentBtn.onclick({ detail: 1 });
  assert.ok(popup.submenu);
  popup.node.onpointerdown({ pointerType: "mouse", target: parentBtn });
  parentBtn.onclick({ pointerType: "mouse", detail: 1 });
  assert.ok(popup.submenu, "桌面鼠标点击已展开父项保持子菜单展开");
  popup.node.onpointerdown({ pointerType: "touch", target: parentBtn });
  parentBtn.onclick({ detail: 1 });
  assert.equal(popup.submenu, null, "触屏再次点击已展开父项应收起子菜单");
  parentBtn.click();
  popup.submenu.source.rect = { left: 105, right: 319, top: 0, bottom: 36 };
  h.popupMod.fitPopup();
  assert.equal(popup.submenu, null, "父项滚出菜单后关闭子菜单");
});


test("实例多选菜单连续选择并显示勾选，全部会话同步清除其它项且迟到旧节点不覆盖", async () => {
  const h = await sessionFilterPopupHarness();
  h.open();
  assert.deepEqual(h.options().map(node => node.dataset.value),
    ["all", "codex:local", "claude:wsl:a", "claude:wsl:b"]);
  assert.ok(h.options().every(node => node.getAttribute("role") === "menuitemcheckbox"));
  assert.deepEqual(h.checked(), ["all"]);
  const popup = h.activePopup.node;
  const originalOption = h.find("codex:local");
  h.renderSidebar();
  assert.equal(h.find("codex:local"), originalOption, "普通会话刷新不能替换正被点击的菜单项");
  h.click("codex:local"); h.click("claude:wsl:a");
  assert.equal(h.activePopup.node, popup);
  assert.deepEqual(h.checked(), ["codex:local", "claude:wsl:a"]);
  assert.match(h.trigger.getAttribute("aria-label"), /已选 2 个会话实例/);
  const stale = h.find("claude:wsl:b"), writes = h.saved.length;
  h.click("all");
  assert.equal(h.appearance.sessionFilter, "all");
  assert.deepEqual(h.checked(), ["all"]);
  stale.onclick();
  assert.equal(h.saved.length, writes + 1, "重绘前节点的迟到点击必须忽略");
  assert.deepEqual(h.checked(), ["all"]);
  h.click("claude:wsl:b");
  assert.deepEqual(h.checked(), ["claude:wsl:b"], "从全部切换具体实例时不能恢复之前的多选");
  h.click("claude:wsl:b");
  assert.deepEqual(h.checked(), ["all"], "取消最后一个实例后恢复全部");
  h.outside();
  assert.equal(h.activePopup, null);
});


test("优先事项菜单连续切换置顶并统一显示✓，不关闭或改动实际会话置顶", async () => {
  const h = await sessionFilterPopupHarness();
  let selected = false;
  const update = () => {
    h.trigger.menuOptions = h.listMod.recentPriorityMenuOptions(selected, () => {
      selected = !selected; update(); h.popupMod.renderPopup();
    });
  };
  update(); h.popupMod.openPopup(h.trigger);
  const popup = h.activePopup, before = popup.list.querySelector("button");
  assert.equal(before.dataset.value, "pinned");
  assert.equal(before.getAttribute("role"), "menuitemcheckbox");
  assert.equal(before.getAttribute("aria-checked"), "false");
  before.click();
  const checked = popup.list.querySelector("button");
  assert.equal(h.activePopup, popup);
  assert.equal(checked.getAttribute("aria-checked"), "true");
  assert.equal(checked.children.find(node => node.className.split(" ").includes("choice-check")).textContent, "✓");
  before.click();
  assert.equal(selected, true, "重绘前选项的迟到点击不重复切换");
  checked.click();
  assert.equal(selected, false);
  assert.equal(popup.list.querySelector("button").getAttribute("aria-checked"), "false");
  assert.equal(popup.list.querySelector("button").children.find(node => node.className.split(" ").includes("choice-check")).textContent, "");
});


test("只有一个已开启实例时点击关闭菜单，多个实例时留到点击或聚焦外部再关闭", async () => {
  for (const enabled of [[], ["claude:wsl:a"], ["codex:local", "claude:wsl:a"]]) {
    for (const choice of ["all", enabled[0]].filter(Boolean)) {
      const h = await sessionFilterPopupHarness({ enabled });
      h.open(); h.click(choice);
      assert.equal(!!h.activePopup, enabled.length > 1);
      if (h.activePopup) { h.focusOutside(); assert.equal(h.activePopup, null); }
    }
  }
});


test("实例开关变化保留其余多选，菜单立即隐藏关闭的实例并更新选择后的收起规则", async () => {
  const h = await sessionFilterPopupHarness({ filter: ["claude:wsl:a", "claude:wsl:b"] });
  const root = h.element("div");
  h.nodes.set("#appearance-session-instances", root);
  h.catalogMod.renderSessionInstances();
  h.open();
  const staleDisabledBtn = h.find("claude:wsl:a");
  assert.ok(staleDisabledBtn);
  const controls = root.querySelectorAll("input");
  const disable = async id => {
    const control = controls.find(node => node.dataset.instanceId === id);
    assert.ok(control);
    control.checked = false;
    control.onchange();
    await flushMicrotasks();
  };
  await disable("claude:wsl:a");
  assert.deepEqual(h.checked(), ["claude:wsl:b"]);
  assert.equal(h.find("claude:wsl:a"), undefined);
  // 模拟关闭前菜单项的迟到点击：已关闭的实例不能被重新选中
  const filterBeforeLate = JSON.stringify(h.appearance.sessionFilter);
  staleDisabledBtn.onclick();
  assert.equal(JSON.stringify(h.appearance.sessionFilter), filterBeforeLate, "已关闭的旧目标不能被迟到事件重新选中");
  await disable("claude:wsl:b");
  assert.deepEqual(h.options().map(node => node.dataset.value), ["all", "codex:local"]);
  assert.deepEqual(h.checked(), ["all"]);
  h.click("codex:local");
  assert.equal(h.activePopup, null);
});


test("实例目录的迟到读取使用当前多选状态，不能在选择全部后恢复旧筛选", async () => {
  const h = await sessionFilterPopupHarness();
  h.open(); h.click("codex:local"); h.click("claude:wsl:a");
  const result = { instances: h.instances, types: [{ id: "codex", label: "Codex" }, { id: "claude", label: "Claude" }] };
  h.click("all");
  await h.applySessionCatalog(result);
  h.filtersMod.renderSessionFilter();
  assert.deepEqual(h.checked(), ["all"]);
  h.click("claude:wsl:b");
  await h.applySessionCatalog(result);
  h.filtersMod.renderSessionFilter();
  assert.deepEqual(h.checked(), ["claude:wsl:b"]);
  assert.equal(h.filtersMod.sessionTypeVisible({ instanceId: "codex:local" }), false);
  assert.equal(h.filtersMod.sessionTypeVisible({ instanceId: "claude:wsl:b" }), true);
});


test("多选筛选持久恢复时去重，混入全部项时以全部为准，损坏项不能进入筛选", async () => {
  const disk = storage();
  const { themeMod } = await appearanceThemeHarness({ disk, loadBuiltins: false });
  for (const [saved, expected] of [
    [["codex:local", "claude:wsl:test", "codex:local"], ["codex:local", "claude:wsl:test"]],
    [["codex:local", "all", "claude:wsl:test"], "all"],
    [[{}, null, 1, "../other", "claude:wsl:test"], ["claude:wsl:test"]],
    [[], "all"],
  ]) {
    disk.setItem("elves-web-appearance", JSON.stringify({ sessionFilter: saved }));
    const filter = themeMod.legacySharedAppearance().sessionFilter || "all";
    assert.deepEqual(Array.isArray(filter) ? Array.from(filter) : filter, expected);
  }
});

// ---- 测试 51–53：会话菜单展开保持、外点关闭矩阵与手机端完整流程（真实 session-menu.js） ----

test("手机和 PC 会话菜单的普通操作保持展开，图标切换及生命周期清理可关闭", async () => {
  for (const desktop of [true, false]) {
    const dom = createDomEnv();
    const trigger = dom.button("", "会话工具");
    dom.body.append(trigger);
    const loader = createHarnessModuleLoader({
      mocks: {
        "platform.js": { isAndroidContainer: () => false },
        "ui/icons.js": { icon: name => dom.element("span", `ui-icon ${name}`) },
        "ui/position.js": { menuHorizontalLeft: () => 0 },
      },
      globals: {
        document: dom.document,
        window: dom.window,
        navigator: { platform: "Win32" },
        matchMedia: () => ({ matches: !desktop }),
        setInterval: () => 1,
        clearInterval: noop,
      },
    });
    const { mountSessionMenu } = await loader.importModule("session-menu.js");
    const api = mountSessionMenu({
      trigger,
      getContext: () => ({
        deviceId: "dev", cacheScope: "scope", threadId: "t-1", connected: true,
        subagentsEnabled: false, sideThreadsEnabled: false,
      }),
      load: async () => ({ ok: true, threadId: "t-1", subagents: [], completedSubagentCount: 0, sideThreads: [] }),
      openChanges: noop, openFiles: noop, openBrowser: noop,
    });
    await api.open();
    api.close(true);
    assert.equal(api.isOpen(), true, "普通关闭入口不得让菜单功能点击或返回自动隐藏菜单");
    await api.toggle();
    assert.equal(api.isOpen(), false, "再次点击图标必须关闭");
    await api.toggle();
    assert.equal(api.isOpen(), true, "点击图标重新打开");
    api.close(false, true);
    assert.equal(api.isOpen(), false, "授权变化或销毁必须清理菜单");
    api.dispose();
    loader.dispose();
  }
});


test("PC 保持点击与滚动正文不关会话菜单，手机端点击、滑动或滚动主会话菜单外关闭且不影响子页进入与返回", async () => {
  async function createOutsideHarness({
    desktop = false, coarse = false, android = false, elvesClient = false,
    covered = false, sideThreadView = false, relatedView = false, conversationInert = false,
    toolScreenOpen = false, dialogOpen = false,
  } = {}) {
    let now = 1000;
    const dom = createDomEnv();
    const workspace = dom.element("div", relatedView ? "workspace related-session-view" : "workspace");
    const conversation = dom.element("main", "conversation");
    conversation.inert = conversationInert;
    const header = dom.element("header", "conversation-header");
    const trigger = dom.button("", "会话工具");
    let triggerFocusCount = 0;
    trigger.focus = () => { triggerFocusCount += 1; dom.document.activeElement = trigger; };
    const backBtn = dom.button("", "返回");
    backBtn.id = "related-session-back";
    const messages = dom.element("div", "messages");
    const textNode = dom.element("#text");
    messages.append(textNode);
    header.append(trigger, backBtn);
    conversation.append(header, messages);
    const toolScreen = dom.element("section", "session-tools-screen");
    toolScreen.hidden = !toolScreenOpen;
    const toolBack = dom.button("", "工具返回");
    toolScreen.append(toolBack);
    const sidebarOutside = dom.element("aside", "sidebar");
    workspace.append(sidebarOutside, conversation, toolScreen);
    if (dialogOpen) {
      const dlg = dom.element("dialog");
      dlg.open = true;
      workspace.append(dlg);
    }
    dom.body.append(workspace);

    const RealDate = Date;
    const loader = createHarnessModuleLoader({
      mocks: {
        "platform.js": { isAndroidContainer: () => android },
        "ui/icons.js": { icon: name => dom.element("span", `ui-icon ${name}`) },
        "ui/position.js": { menuHorizontalLeft: () => 0 },
      },
      globals: {
        Date: class extends RealDate { static now() { return now; } },
        document: dom.document,
        window: dom.window,
        navigator: { platform: "Win32" },
        __ELVES_CLIENT__: elvesClient ? { open() {} } : undefined,
        matchMedia: query => ({ matches: query.includes("pointer: coarse") ? coarse : !desktop }),
        setInterval: () => 1,
        clearInterval: noop,
      },
    });
    const { mountSessionMenu } = await loader.importModule("session-menu.js");
    const api = mountSessionMenu({
      trigger,
      getContext: () => ({
        deviceId: "dev", cacheScope: "scope", threadId: "main-thread", connected: true,
        subagentsEnabled: false, sideThreadsEnabled: false, sideThreadView,
      }),
      load: async () => ({ ok: true, threadId: "main-thread", subagents: [], completedSubagentCount: 0, sideThreads: [] }),
      openChanges: noop, openFiles: noop, openBrowser: noop,
    });
    await api.open();
    if (covered) api.setCovered(true);
    triggerFocusCount = 0;
    const menuLayer = dom.body.children.find(n => n.className.includes("session-related-menu-layer"));
    const menuNode = menuLayer.children[0];

    const fire = (type, event) => dom.window.dispatch(type, event);
    return {
      nodes: { bodyNode: messages, textNode, backNode: backBtn, menuNode, triggerNode: trigger, toolScreenNode: toolBack, outsideConversationNode: sidebarOutside },
      fire,
      advance(ms) { now += ms; },
      get closed() { return !api.isOpen(); },
      get restoredFocus() { return triggerFocusCount > 0; },
      dispose() { api.dispose(); loader.dispose(); },
    };
  }

  // 1) PC 宽屏和缩窄后的 Windows 独立客户端点击主会话正文均保持不关闭。
  for (const scenario of [{ desktop: true }, { desktop: false, elvesClient: true }]) {
    const h = await createOutsideHarness(scenario);
    h.fire("pointerdown", { target: h.nodes.bodyNode, pointerId: 1, button: 0, clientX: 50, clientY: 120 });
    h.fire("pointerup", { target: h.nodes.bodyNode, pointerId: 1, button: 0, clientX: 50, clientY: 120 });
    h.fire("click", { target: h.nodes.bodyNode });
    assert.equal(h.closed, false, `PC/独立客户端不得关闭: ${JSON.stringify(scenario)}`);
    h.dispose();
  }

  // 2) 手机端三种形态（<=760px、粗指针横屏、Android 容器）轻点主会话菜单外（含文本节点）应关闭且不抢回焦点。
  for (const scenario of [
    { desktop: false },
    { desktop: true, coarse: true },
    { desktop: true, android: true },
  ]) {
    for (const targetKey of ["bodyNode", "textNode"]) {
      const tap = await createOutsideHarness(scenario);
      const target = tap.nodes[targetKey];
      tap.fire("pointerdown", { target, pointerId: 1, button: 0, clientX: 80, clientY: 180 });
      tap.fire("pointerup", { target, pointerId: 1, button: 0, clientX: 82, clientY: 181 });
      assert.equal(tap.closed, true, `触控轻点应关闭: ${JSON.stringify({ scenario, target: targetKey })}`);
      assert.equal(tap.restoredFocus, false, "不得将焦点抢回菜单入口");
      tap.dispose();

      const clickOnly = await createOutsideHarness(scenario);
      clickOnly.fire("click", { target: clickOnly.nodes[targetKey] });
      assert.equal(clickOnly.closed, true, `直接 click 也应关闭: ${JSON.stringify({ scenario, target: targetKey })}`);
      assert.equal(clickOnly.restoredFocus, false);
      clickOnly.dispose();
    }
  }

  // 3) 手机端点击菜单内部、入口图标、关联页返回按钮、工具子页或主会话外区域，以及子页/弹窗覆盖期间，均不得误关。
  for (const [label, opts, targetKey] of [
    ["菜单内部", {}, "menuNode"],
    ["菜单入口图标", {}, "triggerNode"],
    ["关联会话返回按钮", {}, "backNode"],
    ["全屏工具页内容/返回按钮", {}, "toolScreenNode"],
    ["主会话区域之外（如侧栏）", {}, "outsideConversationNode"],
    ["关联会话覆盖期间", { covered: true }, "bodyNode"],
    ["related-session-view 期间", { relatedView: true }, "bodyNode"],
    ["侧边会话视图期间", { sideThreadView: true }, "bodyNode"],
    ["主会话 inert（侧栏/子页动画期间）", { conversationInert: true }, "bodyNode"],
    ["全屏工具子页显示期间", { toolScreenOpen: true }, "bodyNode"],
    ["模态 dialog 打开期间", { dialogOpen: true }, "bodyNode"],
  ]) {
    const h = await createOutsideHarness({ desktop: false, ...opts });
    const target = h.nodes[targetKey];
    h.fire("pointerdown", { target, pointerId: 1, button: 0, clientX: 40, clientY: 100 });
    h.fire("pointerup", { target, pointerId: 1, button: 0, clientX: 40, clientY: 100 });
    h.fire("click", { target });
    assert.equal(h.closed, false, `场景不应误关会话菜单: ${label}`);
    h.dispose();
  }

  // 4) 手机端滑屏拖动、触控滚动（含 pointercancel 后紧随 scroll 与 touchmove）及滚轮滚动主会话均应关闭会话菜单；
  //    但流式自动滚动、菜单内滚动、PC 端滚动、长按、右键、双指缩放仍不得误关。
  {
    const drag = await createOutsideHarness({ desktop: false });
    drag.fire("pointerdown", { target: drag.nodes.bodyNode, pointerId: 1, button: 0, clientX: 40, clientY: 100 });
    drag.fire("pointermove", { target: drag.nodes.bodyNode, pointerId: 1, clientX: 40, clientY: 140 });
    assert.equal(drag.closed, true, "手机端上下滑动主会话区应关闭会话菜单");
    assert.equal(drag.restoredFocus, false, "滑动关闭不得抢回菜单焦点");
    drag.dispose();

    const touchSwipe = await createOutsideHarness({ desktop: true, android: true });
    touchSwipe.fire("touchstart", { target: touchSwipe.nodes.bodyNode, touches: [{ clientX: 40, clientY: 180 }] });
    touchSwipe.fire("touchmove", { target: touchSwipe.nodes.bodyNode, touches: [{ clientX: 40, clientY: 120 }] });
    assert.equal(touchSwipe.closed, true, "Android 触控滑屏主会话区应关闭会话菜单");
    touchSwipe.dispose();

    const nativeScroll = await createOutsideHarness({ desktop: true, android: true });
    nativeScroll.fire("pointerdown", { target: nativeScroll.nodes.bodyNode, pointerId: 1, button: 0, clientX: 40, clientY: 200 });
    nativeScroll.fire("pointercancel", { target: nativeScroll.nodes.bodyNode, pointerId: 1, clientX: 40, clientY: 204 });
    nativeScroll.fire("scroll", { target: nativeScroll.nodes.bodyNode });
    assert.equal(nativeScroll.closed, true, "原生触控滚动接管（pointercancel + scroll）应关闭会话菜单");
    nativeScroll.dispose();

    const wheelScroll = await createOutsideHarness({ desktop: false });
    wheelScroll.fire("wheel", { target: wheelScroll.nodes.bodyNode });
    assert.equal(wheelScroll.closed, true, "窄屏网页滚轮滚动主会话应关闭会话菜单");
    wheelScroll.dispose();

    const autoScroll = await createOutsideHarness({ desktop: false });
    autoScroll.fire("scroll", { target: autoScroll.nodes.bodyNode });
    assert.equal(autoScroll.closed, false, "流式输出触发的非用户主动 scroll 不得误关会话菜单");
    autoScroll.dispose();

    const menuScroll = await createOutsideHarness({ desktop: false });
    menuScroll.fire("pointerdown", { target: menuScroll.nodes.menuNode, pointerId: 1, button: 0, clientX: 200, clientY: 120 });
    menuScroll.fire("pointermove", { target: menuScroll.nodes.menuNode, pointerId: 1, clientX: 200, clientY: 170 });
    menuScroll.fire("scroll", { target: menuScroll.nodes.menuNode });
    menuScroll.fire("wheel", { target: menuScroll.nodes.menuNode });
    assert.equal(menuScroll.closed, false, "菜单内部滑动/滚动不得关闭会话菜单");
    menuScroll.dispose();

    for (const scenario of [{ desktop: true }, { desktop: false, elvesClient: true }]) {
      const pcDrag = await createOutsideHarness(scenario);
      pcDrag.fire("pointerdown", { target: pcDrag.nodes.bodyNode, pointerId: 1, button: 0, clientX: 40, clientY: 100 });
      pcDrag.fire("pointermove", { target: pcDrag.nodes.bodyNode, pointerId: 1, clientX: 40, clientY: 160 });
      pcDrag.fire("wheel", { target: pcDrag.nodes.bodyNode });
      assert.equal(pcDrag.closed, false, `PC/独立客户端滑动或滚动不得关闭: ${JSON.stringify(scenario)}`);
      pcDrag.dispose();
    }

    const longPress = await createOutsideHarness({ desktop: false });
    longPress.fire("pointerdown", { target: longPress.nodes.bodyNode, pointerId: 1, button: 0, clientX: 40, clientY: 100 });
    longPress.advance(550);
    longPress.fire("pointerup", { target: longPress.nodes.bodyNode, pointerId: 1, clientX: 40, clientY: 100 });
    longPress.fire("click", { target: longPress.nodes.bodyNode });
    assert.equal(longPress.closed, false, "长按主会话内容不得误关会话菜单");
    longPress.dispose();

    const rightClick = await createOutsideHarness({ desktop: false });
    rightClick.fire("pointerdown", { target: rightClick.nodes.bodyNode, pointerId: 1, button: 2, clientX: 40, clientY: 100 });
    rightClick.fire("contextmenu", { target: rightClick.nodes.bodyNode });
    rightClick.fire("pointerup", { target: rightClick.nodes.bodyNode, pointerId: 1, button: 2, clientX: 40, clientY: 100 });
    rightClick.fire("click", { target: rightClick.nodes.bodyNode });
    assert.equal(rightClick.closed, false, "右键/上下文菜单不得误关会话菜单");
    rightClick.dispose();

    const pinch = await createOutsideHarness({ desktop: false });
    pinch.fire("pointerdown", { target: pinch.nodes.bodyNode, pointerId: 1, isPrimary: true, button: 0, clientX: 40, clientY: 100 });
    pinch.fire("pointerdown", { target: pinch.nodes.bodyNode, pointerId: 2, isPrimary: false, button: 0, clientX: 120, clientY: 100 });
    pinch.fire("pointermove", { target: pinch.nodes.bodyNode, pointerId: 1, clientX: 20, clientY: 100 });
    pinch.fire("pointerup", { target: pinch.nodes.bodyNode, pointerId: 1, isPrimary: true, button: 0, clientX: 20, clientY: 100 });
    pinch.fire("click", { target: pinch.nodes.bodyNode });
    assert.equal(pinch.closed, false, "双指手势不得误关会话菜单");
    pinch.dispose();
  }
});


test("手机端完整流程：从会话菜单进入变更或关联子页返回仍保持展开，回到主会话后点菜单外可关闭", async () => {
  let relatedView = false, changesOpened = 0, sideOpened = 0;
  const dom = createDomEnv({
    defaultRect: () => ({ left: 0, top: 0, right: 390, bottom: 600, width: 390, height: 600 }),
  });
  const workspace = dom.element("div", "workspace");
  const conversation = dom.element("main", "conversation");
  const header = dom.element("header", "conversation-header");
  const trigger = dom.button("", "会话工具");
  trigger.id = "open-session-tools";
  trigger.rect = { left: 340, top: 10, right: 372, bottom: 42, width: 32, height: 32 };
  const relatedBack = dom.button("", "返回");
  relatedBack.id = "related-session-back";
  const messages = dom.element("div");
  messages.id = "messages";
  header.append(trigger, relatedBack);
  conversation.append(header, messages);
  const toolsScreen = dom.element("section", "session-tools-screen");
  toolsScreen.hidden = true;
  const toolsBack = dom.button("", "工具返回", null, "session-tools-back");
  toolsScreen.append(toolsBack);
  workspace.append(conversation, toolsScreen);
  dom.body.append(workspace);

  const loader = createHarnessModuleLoader({
    mocks: {
      "platform.js": { isAndroidContainer: () => false },
      "ui/icons.js": { icon: () => dom.element("span") },
      "ui/position.js": { menuHorizontalLeft: () => 0 },
      "format.js": { formatDurationMs: () => "0s" },
      "session-status.js": { normalizeSessionStatus: () => null, sessionStatusPresentation: () => ({ state: "idle", label: "" }) },
      "background-tasks.js": { backgroundTaskCount: () => null, normalizeBackgroundTasks: () => [], updateSessionMenuAria: noop },
    },
    globals: {
      document: dom.document,
      window: Object.assign(dom.window, { innerWidth: 390, innerHeight: 844 }),
      navigator: { platform: "Linux armv8l" },
      matchMedia: query => ({ matches: query.includes("760px") }),
      setInterval: () => 1,
      clearInterval: noop,
    },
  });
  const { mountSessionMenu } = await loader.importModule("session-menu.js");
  const menuApi = mountSessionMenu({
    trigger,
    getContext: () => ({
      deviceId: "dev", cacheScope: "scope", threadId: "main-thread", connected: true,
      subagentsEnabled: true, sideThreadsEnabled: true, sideThreadView: relatedView,
    }),
    load: async () => ({
      ok: true, threadId: "main-thread", subagents: [], completedSubagents: [], completedSubagentCount: 0,
      sideThreads: [{ id: "side-1", title: "侧边 1" }],
    }),
    openChanges: () => {
      changesOpened++;
      menuApi.close(); // 模拟 sessionTools beforeOpen 普通关闭入口
      toolsScreen.hidden = false; conversation.inert = true;
    },
    openFiles: noop, openBrowser: noop,
    openSideThread: () => {
      sideOpened++;
      relatedView = true;
      workspace.classList.add("related-session-view");
      menuApi.setCovered(true);
    },
  });
  registerCleanup(() => menuApi.dispose());
  const fireWindow = (type, event) => dom.window.dispatch(type, event);

  // 1) 打开菜单 → 点菜单中“变更”进入子页 → 在子页点“返回” → 返回主会话后菜单仍保持展开。
  await menuApi.open();
  assert.equal(menuApi.isOpen(), true);
  const menuLayer = dom.body.children.find(n => n.className.includes("session-related-menu-layer"));
  const menuNode = menuLayer.children[0];
  const changesButton = menuNode.children[0].children[0];
  fireWindow("pointerdown", { target: changesButton, pointerId: 1, button: 0, clientX: 200, clientY: 120 });
  fireWindow("pointerup", { target: changesButton, pointerId: 1, button: 0, clientX: 200, clientY: 120 });
  fireWindow("click", { target: changesButton });
  changesButton.click();
  assert.equal(changesOpened, 1);
  assert.equal(menuApi.isOpen(), true, "从菜单进入变更子页后菜单仍应保持展开");
  // 点击变更子页的“返回”按钮退回主会话
  fireWindow("pointerdown", { target: toolsBack, pointerId: 2, button: 0, clientX: 350, clientY: 20 });
  fireWindow("pointerup", { target: toolsBack, pointerId: 2, button: 0, clientX: 350, clientY: 20 });
  fireWindow("click", { target: toolsBack });
  toolsScreen.hidden = true; conversation.inert = false;
  assert.equal(menuApi.isOpen(), true, "从变更子页返回主会话后原有菜单必须保持展开");

  // 2) 从菜单进入侧边会话关联整页 → 在关联整页点正文和“返回” → 返回主会话后菜单仍保持展开。
  const sideButton = menuNode.children.at(-1).children.at(-1);
  fireWindow("pointerdown", { target: sideButton, pointerId: 3, button: 0, clientX: 200, clientY: 220 });
  fireWindow("pointerup", { target: sideButton, pointerId: 3, button: 0, clientX: 200, clientY: 220 });
  fireWindow("click", { target: sideButton });
  sideButton.click();
  assert.equal(sideOpened, 1);
  assert.equal(menuApi.isOpen(), true);
  // 关联整页内点正文与返回按钮（节点位于 .conversation 内，但菜单被覆盖）
  for (const target of [messages, relatedBack]) {
    fireWindow("pointerdown", { target, pointerId: 4, button: 0, clientX: 120, clientY: 300 });
    fireWindow("pointerup", { target, pointerId: 4, button: 0, clientX: 120, clientY: 300 });
    fireWindow("click", { target });
  }
  relatedView = false;
  workspace.classList.remove("related-session-view");
  menuApi.setCovered(false);
  assert.equal(menuApi.isOpen(), true, "从关联会话整页返回主会话后原菜单必须继续保持展开");

  // 3) 回到主会话后点击主会话区域菜单外空白 → 关闭会话菜单。
  fireWindow("pointerdown", { target: messages, pointerId: 5, button: 0, clientX: 80, clientY: 400 });
  fireWindow("pointerup", { target: messages, pointerId: 5, button: 0, clientX: 80, clientY: 400 });
  fireWindow("click", { target: messages });
  assert.equal(menuApi.isOpen(), false, "回到主会话后点击主会话区域菜单以外位置应关闭会话菜单");

  // 4) 再次点击图标重新打开，再点击图标正常关闭（不得出现先关后开）。
  await menuApi.open();
  assert.equal(menuApi.isOpen(), true);
  fireWindow("pointerdown", { target: trigger, pointerId: 6, button: 0, clientX: 355, clientY: 24 });
  fireWindow("pointerup", { target: trigger, pointerId: 6, button: 0, clientX: 355, clientY: 24 });
  fireWindow("click", { target: trigger });
  assert.equal(menuApi.isOpen(), true, "外点监听不得抢先关闭 trigger 点击");
  trigger.click();
  assert.equal(menuApi.isOpen(), false, "点击 trigger 应正常切换关闭菜单");
  menuApi.dispose();
});

// ---- 测试 54–69：Open in 全链路行为、图标、占用锁定、远程隔离与定位 ----

test("Open in 前端接受独立服务的全部目标，统一实例入口按 WSL/本机归属严格隔离", async () => {
  const server = await readFile(new URL("../../crates/elves-harness/src/open_in.rs", import.meta.url), "utf8");
  const table = server.slice(server.indexOf("const TARGET_SPECS:"), server.indexOf("\n];", server.indexOf("const TARGET_SPECS:")));
  const targets = [...table.matchAll(/id:\s*"([^"]+)",\s*label:\s*"([^"]+)"/g)]
    .map(([, target, label]) => ({ target, label, available: true }));
  assert.ok(targets.length >= 14);
  const commonIds = targets
    .map(t => t.target)
    .filter(id => !["wsl", "codexCli", "claudeCli", "antigravityCli"].includes(id));

  let payloadTargets = targets;
  const loadAccepted = async item => {
    const h = await openInHarness({
      sidebar: { recent: [item], pinnedThreads: [], projects: [] },
      api: async () => ({ ok: true, root: "E:\\项目", targets: payloadTargets }),
    });
    const choices = await h.openInMod.threadOpenInMenu(item).submenu({});
    h.dispose();
    return choices.map(c => c.value);
  };

  // WSL 实例同时接受纯 WSL 入口与对应实例 CLI 入口（不接受其他实例 CLI 入口）
  for (const [backend, cliTarget] of [["claude", "claudeCli"], ["antigravity", "antigravityCli"]]) {
    const item = { id: `wsl-${backend}`, backend, instanceId: `${backend}:wsl:ubuntu`, wslDistribution: "Ubuntu", cwd: "E:\\项目" };
    assert.deepEqual(await loadAccepted(item), [...commonIds, "wsl", cliTarget], `WSL ${cliTarget} 应同时开放 wsl 与 ${cliTarget}`);
  }

  // 本机三类实例各自仅接受对应 CLI 项，且拒绝 wsl 与其他实例 CLI 项
  for (const [backend, cliTarget] of [["codex", "codexCli"], ["claude", "claudeCli"], ["antigravity", "antigravityCli"]]) {
    const item = { id: `local-${backend}`, backend, instanceId: `${backend}:local`, cwd: "E:\\项目" };
    assert.deepEqual(await loadAccepted(item), [...commonIds, cliTarget], `本机 ${cliTarget} 只能接收对应 CLI 项`);
  }

  payloadTargets = [...targets, { target: "defaultApp", label: "Default app", available: true }];
  assert.equal(
    (await loadAccepted({ id: "wsl-claude", backend: "claude", instanceId: "claude:wsl:u", wslDistribution: "Ubuntu", cwd: "E:\\项目" }))
      .includes("defaultApp"),
    false,
    "工作区和会话行不得接收正文专属项",
  );
  assert.equal(
    (await loadAccepted({ id: "local-codex", backend: "codex", instanceId: "codex:local", cwd: "E:\\项目" }))
      .includes("wsl"),
    false,
    "本机实例不能被旧后台的 WSL 项误启用",
  );
});


test("Open in 所有程序优先使用原生 PNG，无图标时保留对应备用标识", async () => {
  const iconPng = "data:image/png;base64,iVBORw0KGgo=";
  const wslItem = { id: "t-wsl", backend: "claude", instanceId: "claude:wsl:u", wslDistribution: "Ubuntu", cwd: "E:\\项目" };
  let replyTargets = [
    { target: "gitBash", label: "Git Bash", available: true, icon: iconPng },
    { target: "wsl", label: "WSL", available: true, icon: iconPng },
    { target: "vscode", label: "VS Code", available: true, icon: "https://example.com/icon.png" },
  ];
  const h = await openInHarness({
    sidebar: { recent: [wslItem], pinnedThreads: [], projects: [] },
    api: async (_path, payload) => ({
      ok: true, root: "E:\\项目",
      ...(payload?.path ? { path: payload.path } : {}),
      targets: replyTargets,
    }),
  });
  const { applicationIcon, threadOpenInMenu, fileOpenInMenu } = h.openInMod;

  const choices = await threadOpenInMenu(wslItem).submenu({});
  assert.equal(choices[0].iconKey, iconPng);
  assert.equal(choices[1].iconKey, iconPng);
  assert.equal(choices[2].iconKey, "", "非 PNG 数据不能进入图片地址");

  for (const target of ["vscode", "visualStudio", "sublimeText", "intellij", "rider", "fileManager",
    "githubDesktop", "cmder", "powershell", "defaultApp"]) {
    const img = applicationIcon({ target, icon: iconPng }).children[0];
    assert.equal(img.src, iconPng, target);
    assert.equal(img.tag, "img", target);
  }
  const sublime = applicationIcon({ target: "sublimeText", icon: iconPng });
  sublime.children[0].dispatchEvent("error");
  assert.equal(sublime.textContent, "S");

  replyTargets = [{ target: "defaultApp", label: "Default app", available: true, icon: iconPng }];
  const fileChoices = await fileOpenInMenu("file.md", { getItem: () => wslItem }).submenu({});
  assert.equal(fileChoices[0].renderIcon().children[0].src, iconPng);
  assert.equal(applicationIcon({ target: "sublimeText", icon: "file:///icon.png" }).textContent, "S");

  // Git Bash 使用安装程序图标，加载失败回退终端图标
  const gitNode = choices[0].renderIcon(), gitImg = gitNode.children[0];
  assert.equal(gitImg.tag, "img");
  assert.equal(gitImg.src, iconPng);
  gitImg.dispatchEvent("error");
  assert.equal(gitNode.children.at(-1).className, "ui-icon terminal", "Git Bash 图片失败保留原终端图标");

  // 纯 WSL 系统入口优先使用 wsl.exe 原生企鹅 PNG，加载失败回退矢量企鹅图标
  const wslNode = choices[1].renderIcon(), wslImg = wslNode.children[0];
  assert.equal(wslImg.tag, "img");
  assert.equal(wslImg.src, iconPng);
  wslImg.dispatchEvent("error");
  assert.equal(wslNode.children.at(-1).className, "ui-icon wsl", "WSL 图片失败回退企鹅图标");
  assert.equal(applicationIcon({ target: "wsl" }).children[0].className, "ui-icon wsl");

  // 只有本机可提取的 CLI 报原生图标；原图缺失或加载失败时才使用对应实例标识。
  for (const [targetId, brand] of [["codexCli", "codex"], ["claudeCli", "claude"], ["antigravityCli", "antigravity"]]) {
    const cliNode = applicationIcon({ target: targetId, icon: iconPng });
    assert.equal(cliNode.children[0].src, iconPng);
    cliNode.children[0].dispatchEvent("error");
    assert.equal(cliNode.children[0].className, `ui-icon ${brand}`);
    assert.equal(applicationIcon({ target: targetId }).children[0].className, `ui-icon ${brand}`);
  }
});


test("仅实例 CLI 会话项接收服务端会话占用状态，纯 WSL 系统入口与普通编辑器不带该字段", async () => {
  // 通过真实 threadOpenInMenu -> normalizeTargets -> performWorkspaceOpenIn -> sessionOpenDecision 端到端校验占用状态过滤规则
  const probeOccupancyEffect = async (item, targetSpec) => {
    const notices = [], confirms = [], openCalls = [];
    const h = await openInHarness({
      sidebar: { recent: [item], pinnedThreads: [], projects: [] },
      notice: (message, error) => notices.push({ message, error }),
      confirmAction: async (...args) => { confirms.push(args); return false; },
      api: async (path, payload) => {
        if (path.endsWith("targets")) return { ok: true, root: "E:\\项目", targets: [targetSpec] };
        openCalls.push(payload);
        return { state: "completed", result: { target: payload.target, root: "E:\\项目", foreground: true } };
      },
    });
    const menu = h.openInMod.threadOpenInMenu(item);
    const choices = await menu.submenu({});
    assert.equal(choices.length, 1);
    await choices[0].action();
    h.dispose();
    return { notices, confirms, openCalls };
  };

  const fixtures = [
    { item: { id: "c1", backend: "codex", instanceId: "codex:local", cwd: "E:\\项目" }, target: "codexCli", label: "Codex CLI" },
    { item: { id: "c2", backend: "claude", instanceId: "claude:wsl:u", wslDistribution: "Ubuntu", cwd: "E:\\项目" }, target: "claudeCli", label: "Claude CLI" },
    { item: { id: "c3", backend: "antigravity", instanceId: "antigravity:wsl:u", wslDistribution: "Ubuntu", cwd: "E:\\项目" }, target: "antigravityCli", label: "Antigravity CLI" },
  ];
  for (const { item, target, label } of fixtures) {
    const freeRes = await probeOccupancyEffect(item, { target, label, available: true, occupancy: "free" });
    assert.equal(freeRes.openCalls.length, 1);
    const idleRes = await probeOccupancyEffect(item, { target, label, available: true, occupancy: "harnessIdle" });
    assert.equal(idleRes.confirms.length, 1);
    assert.equal(idleRes.openCalls.length, 0);
    const busyRes = await probeOccupancyEffect(item, { target, label, available: true, occupancy: "harnessBusy" });
    assert.match(busyRes.notices[0]?.message || "", /无法关闭占用/);
    assert.equal(busyRes.openCalls.length, 0);
    const extRes = await probeOccupancyEffect(item, { target, label, available: true, occupancy: "external" });
    assert.match(extRes.notices[0]?.message || "", /已在另一个应用中打开/);
    assert.equal(extRes.openCalls.length, 0);
  }

  const wslClaude = fixtures[1].item;
  const bogusRes = await probeOccupancyEffect(wslClaude, { target: "claudeCli", label: "Claude CLI", available: true, occupancy: "伪造" });
  assert.equal(bogusRes.openCalls.length, 1, "未知状态不能进入点击逻辑");
  assert.equal(bogusRes.notices.length, 0);
  assert.equal(bogusRes.confirms.length, 0);

  const wslRes = await probeOccupancyEffect(wslClaude, { target: "wsl", label: "WSL", available: true, occupancy: "external" });
  assert.equal(wslRes.openCalls.length, 1, "纯 WSL 系统入口不参与 CLI 会话占用锁定");
  assert.equal(wslRes.notices.length, 0);

  const editorRes = await probeOccupancyEffect(wslClaude, { target: "vscode", label: "VS Code", available: true, occupancy: "external" });
  assert.equal(editorRes.openCalls.length, 1, "普通编辑器不带会话占用状态");
  assert.equal(editorRes.notices.length, 0);
});


test("在实例 CLI 打开：别的应用持有直接提示，Elves 空闲持有先确认再关闭，执行中不能关闭；纯 WSL 入口直接打开", async () => {
  const calls = [], notices = [], confirms = [], reloads = [], timers = [];
  let answer = true;
  let currentTargets = [];
  const item = { id: "thread-1", backend: "claude", instanceId: "claude:wsl:u", wslDistribution: "Ubuntu", cwd: "E:\\项目" };
  const h = await openInHarness({
    sidebar: { recent: [item], pinnedThreads: [], projects: [] },
    mainState: { creating: false, selectedId: "thread-1", thread: item },
    notice: (message, error) => notices.push([message, !!error]),
    confirmAction: async (...args) => { confirms.push(args); return answer; },
    reloadThread: async () => { reloads.push("thread-1"); },
    timers,
    api: async (path, body, requestId) => {
      if (path.endsWith("targets")) return { ok: true, root: "E:\\项目", targets: currentTargets };
      calls.push({ path, body, requestId });
      return { state: "completed", result: { target: body.target, root: "E:\\项目", foreground: true } };
    },
  });
  const menu = h.openInMod.threadOpenInMenu(item);
  const open = async targetSpec => {
    currentTargets = [{ available: true, ...targetSpec }];
    await menu.openTarget(targetSpec);
  };
  const target = occupancy => ({ target: "claudeCli", label: "Claude CLI", ...(occupancy ? { occupancy } : {}) });

  await open(target("external"));
  assert.match(notices.at(-1)[0], /已在另一个应用中打开/);
  assert.equal(notices.at(-1)[1], true);
  await open(target("harnessBusy"));
  assert.match(notices.at(-1)[0], /无法关闭占用/);
  assert.equal(calls.length, 0, "被其他应用持有或正在执行时不向服务端发起打开请求");
  assert.equal(confirms.length, 0, "这两种情况不弹确认框");

  answer = false;
  await open(target("harnessIdle"));
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0][0], "在 Claude CLI 中打开");
  assert.match(confirms[0][1], /关闭 Elves 对它的占用/);
  assert.equal(confirms[0][2], "关闭占用并打开");
  assert.equal(calls.length, 0, "取消后不关闭占用，也不打开终端");

  answer = true;
  await open(target("harnessIdle"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.releaseHarness, true, "只有用户确认后才请求服务端关闭 Elves 的占用");
  assert.equal(calls[0].body.target, "claudeCli");
  const rechecks = timers.filter(timer => timer.delay !== 45000);
  assert.deepEqual(rechecks.map(timer => timer.delay), [2500, 7000], "打开后稍后重新读取会话，及时显示占用提示");
  for (const timer of rechecks) timer.callback();
  await Promise.resolve();
  assert.deepEqual(reloads, ["thread-1", "thread-1"]);

  // 纯 WSL 系统入口不弹窗、不拦截、不带 releaseHarness
  const confirmsBeforeWsl = confirms.length;
  await open({ target: "wsl", label: "WSL" });
  assert.equal(calls.at(-1).body.target, "wsl");
  assert.equal(calls.at(-1).body.releaseHarness, undefined);
  assert.equal(confirms.length, confirmsBeforeWsl);

  const before = confirms.length;
  await open(target("free"));
  await open(target(null));
  await open({ target: "vscode", label: "VS Code" });
  assert.equal(confirms.length, before, "没有占用或其他应用不弹确认框");
  assert.ok(calls.slice(1).every(call => call.body.releaseHarness === undefined), "无占用时不请求关闭");
});


test("远程 PC、手机、PWA 和 Android 移除宿主机应用入口，伪造原生桥或缺少本机身份也不开放", async () => {
  for (const fixture of [
    { label: "PC 网页", width: 1440 },
    { label: "手机网页", width: 390 },
    { label: "PWA", width: 390, standalone: true },
    { label: "Android", width: 390, android: true },
    { label: "伪造原生客户端", width: 1440, native: true },
    { label: "缺少本机身份", width: 1440, native: true, transport: null },
    { label: "本机缺少能力", width: 1440, native: true, transport: "desktop", capability: false },
  ]) {
    const opened = [], copied = [], browsers = [], requests = [];
    const item = { id: "main", cwd: "E:/repo", instanceId: "codex:local" };
    const dom = createDomEnv();
    dom.window.innerWidth = fixture.width;
    if (fixture.native) {
      dom.window.__TAURI__ = { core: { invoke() { requests.push("native"); } } };
    }
    const sessionObj = {
      transport: fixture.transport === null ? undefined : fixture.transport || "remote",
      device: { id: "device" },
      capabilities: { workspaceOpenIn: fixture.capability !== false },
    };

    const loader = createHarnessModuleLoader({
      mocks: {
        "platform.js": { isAndroidContainer: () => Boolean(fixture.android), desktopClient: () => false },
        "ui/dom.js": { element: dom.element, button: dom.button, $: () => null },
        "ui/icons.js": { icon: name => dom.element("span", `ui-icon ${name}`) },
        "ui/notice.js": { notice: noop },
        "ui/dialog.js": { confirmAction: async () => false },
        "ui/clipboard.js": { copyText: path => copied.push(path) },
        "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, renderPopup: noop, fitPopup: noop, togglePopup: noop },
        "ui/select.js": { setSelectOptions: noop },
        "core/pane-registry.js": {
          readMainSessionState: () => ({ creating: false, selectedId: item.id, thread: item }),
          getMainConversationPane: () => null,
          getMainPaneRef: () => null,
        },
        "core/util.js": { randomId: () => "req-1" },
        "channels.js": { validateRemoteReceipt: v => v },
        "core/actions.js": { reloadThread: asyncNoop, mutate: asyncNoop, selectThread: asyncNoop },
        "features/api.js": { api: (...args) => { requests.push(args); return Promise.resolve({}); }, promoteReadPriority: () => noop },
        "features/session/capabilities.js": {
          privateInputScope: value => value?.device?.id,
          threadReadOnlyApartFromOwnership: () => false,
          antigravityThreadId: () => false,
          anyBackendConnected: () => true,
          claudeThreadId: () => false,
          isActiveThread: () => false,
        },
        "features/session/related-state.js": { relatedSessionView: null, relatedThreadViews: new Map() },
        "features/session/thread-cache.js": { currentThreadDisplay: () => null, rememberThreadDisplay: noop, rememberThreadDisplayList: noop },
        "features/session/connection-state.js": { foregroundReadGeneration: 1, initialAuthenticationRequired: false, recordRuntimeDiagnostic: noop },
        "features/session/instances.js": { conversationInstanceId: () => "codex:local", sessionInstanceEnabled: () => true },
        "features/appearance/theme.js": { appearance: {} },
        "features/composer/creation-state.js": { newChatProjectOptions: () => [] },
        "features/composer/drafts.js": { threadHasUnsentDraft: () => false },
        "features/composer/new-chat.js": { changeCreationProject: noop },
        "features/conversation/selection-state.js": { selectionController: null },
        "features/conversation/selection.js": { startNewChat: noop },
        "features/messages/user-content.js": { markVisibleThreadRead: noop },
        "features/settings/shared-state.js": { sharedSettingsState: { settings: {} }, sharedSettingsWritable: () => true },
        "features/shell-state.js": { sessionMenu: null },
        "features/sidebar/actions.js": {
          bindSidebarRowMenu: noop, changeSidebar: noop, independentThreadWindowAvailable: () => false,
          openIndependentThreadWindow: noop, renameSidebarThread: noop, restoreSidebarPreferences: noop,
          sidebarBusy: false, sidebarPreferences: {},
        },
        "features/sidebar/deletion-state.js": { filterDeletedSidebar: noop, threadDeletionLocked: () => false, threadDeletionRecord: () => null },
        "features/sidebar/filters.js": { projectTypeVisible: () => true, renderSessionFilter: noop, sessionTypeVisible: () => true },
        "features/sidebar/list-state.js": {
          projectVisibleThreadCounts: new Map(), recentLimit: 100, search: "",
          setRecentLimit: noop, setSidebarRequest: noop, setSidebarVersion: noop, sidebarRequest: null, sidebarVersion: 1,
        },
        "features/sidebar/thread-deletion.js": { deleteThread: asyncNoop },
        "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
        "session-status.js": { sessionStatusPresentation: () => ({ state: "idle", label: "" }), sidebarAttentionState: () => "idle" },
        "background-tasks.js": { backgroundTaskCount: () => 0 },
      },
      globals: {
        document: dom.document,
        window: Object.assign(dom.window, { open: (...args) => { browsers.push(args); return {}; } }),
        innerWidth: fixture.width,
        navigator: { standalone: fixture.standalone },
      },
    });

    const [stateMod, openInMod, listMod, localFilesMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("features/session/open-in.js"),
      loader.importModule("features/sidebar/list.js"),
      loader.importModule("features/local-files.js"),
    ]);
    stateMod.setNativeConnectionVersion(1);
    stateMod.setPageLeaving(false);
    stateMod.setSession(sessionObj);
    stateMod.setSidebar({ recent: [item], pinnedThreads: [], projects: [] });

    assert.equal(openInMod.clientOpenInContext(), null, fixture.label);
    const openIn = openInMod.threadOpenInMenu(item);
    assert.equal(openIn, null, fixture.label);
    assert.equal(openInMod.fileOpenInMenu("src/app.ts", { getItem: () => item }), null, fixture.label);
    const projectExplorer = openInMod.projectOpenInExplorer({ id: "project-1", cwd: "E:/repo" });
    assert.equal(projectExplorer, null, fixture.label);
    assert.deepEqual(Array.from(listMod.projectMenuOptions({ id: "project-1", cwd: "E:/repo" }, { openInExplorer: projectExplorer }), option => option.value),
      ["newChat", "pin"], fixture.label);
    assert.deepEqual(Array.from(listMod.threadMenuOptions(item, { openIn }), option => option.value),
      ["rename", "pin", "copy", "deleteThread"], fixture.label);

    const actions = localFilesMod.localFileReferenceActions({ openFile: (...args) => opened.push(args) });
    const files = actions.getMenuOptions("src/app.ts", 12);
    assert.deepEqual(Array.from(files, option => option.value),
      ["openFile", "copyPath", "copyRelativePath"], fixture.label);
    files.forEach(option => option.action());
    const htmlFiles = actions.getMenuOptions("docs/index.html", null);
    assert.deepEqual(Array.from(htmlFiles, option => option.value),
      ["openFile", "openBrowser", "copyPath", "copyRelativePath"], fixture.label);
    assert.deepEqual(opened, [["E:/repo/src/app.ts", 12]], fixture.label);
    assert.deepEqual(copied, ["E:/repo/src/app.ts", "src/app.ts"], fixture.label);
    assert.equal(requests.length, 0, fixture.label);
    loader.dispose();
  }
});


test("项目右键菜单在本机桌面端提供“在资源管理器中打开”，仅传 projectId 且不覆盖首选应用", async () => {
  const requests = [], notices = [];
  const localDisk = storage({ 'elves-open-in-v1:["device-a","E:\\\\repo"]': "vscode" });
  const sessionDisk = storage();
  const project = { id: "project-1", name: "cpa-apikey-manager", cwd: "E:\\repo", pinned: false, threads: [] };
  const sidebar = { projects: [project], recent: [], pinnedThreads: [] };
  const session = {
    transport: "desktop", readOnly: false, device: { id: "device-a" },
    capabilities: { workspaceOpenIn: true }, openInExplorerIcon: "data:image/png;base64,iVBORw0KGgo=",
  };
  const h = await openInHarness({
    session,
    sidebar,
    localDisk,
    sessionDisk,
    randomId: () => "req-project-explorer-1",
    validateRemoteReceipt: (response, requestId) => ({ state: "completed", requestId, result: response }),
    notice: (message, error) => notices.push({ message, error }),
    api: async (path, payload, requestId) => {
      requests.push({ path, payload, requestId });
      return { ok: true, target: payload.target, root: "E:\\repo", foreground: true };
    },
    withSidebarList: true,
  });

  const explorer = h.openInMod.projectOpenInExplorer(project);
  assert.ok(explorer && explorer.disabled === false);
  const options = h.listMod.projectMenuOptions(project, { openInExplorer: explorer, startChat() {}, togglePinned() {} });
  assert.deepEqual(Array.from(options, option => [option.value, option.label]), [
    ["newChat", "在此项目新建会话"],
    ["pin", "置顶项目"],
    ["openInExplorer", "在资源管理器中打开"],
  ]);
  const renderedIcon = options[2].renderIcon();
  assert.equal(renderedIcon.children[0].src, session.openInExplorerIcon, "无需先展开顶部菜单即可显示 Explorer 原图");
  await explorer.open();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, "/api/workspace/open-in");
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].payload)), { projectId: "project-1", target: "fileManager" });
  assert.equal(requests[0].requestId, "req-project-explorer-1");
  assert.equal(localDisk.getItem('elves-open-in-v1:["device-a","E:\\\\repo"]'), "vscode",
    "项目右键打开资源管理器不得改写顶部 Open in 记住的首选 IDE");
  assert.equal(notices.length, 0);

  // 缺少 cwd 时保持禁用；项目移除后旧点击不再派发。
  const noCwd = h.openInMod.projectOpenInExplorer({ id: "project-empty", name: "empty", cwd: "" });
  assert.equal(noCwd.disabled, true);
  sidebar.projects = [];
  await explorer.open();
  assert.equal(requests.length, 1, "项目消失后不得继续派发旧操作");

  // 侧栏项目行必须将 .project-header 绑定到 bindSidebarRowMenu(header, projectMenu)，
  // 且 actions.js 的 bindSidebarRowMenu 长按打开后须经 .closest(".thread-row,.project-header") 拦截后续点击。
  const rowDom = createDomEnv();
  const rowSidebarContent = rowDom.element("div", "sidebar-content");
  rowSidebarContent.id = "sidebar-content";
  const rowViewToggle = rowDom.button("", "切换视图");
  rowViewToggle.id = "sidebar-view-toggle";
  rowDom.body.append(rowSidebarContent, rowViewToggle);
  const boundProjectMenus = [];
  const projectRowLoader = createHarnessModuleLoader({
    globals: {
      document: rowDom.document,
      window: rowDom.window,
      localStorage: storage(),
      sessionStorage: storage(),
    },
    mocks: {
      "ui/dom.js": {
        $: sel => rowDom.document.querySelector(sel),
        element: (tag, cls, text) => rowDom.element(tag, cls, text),
        button: (text, label, action, cls) => rowDom.button(text, label, action, cls),
      },
      "ui/icons.js": { icon: name => rowDom.element("span", `ui-icon icon-${name}`) },
      "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, togglePopup: noop, renderPopup: noop, fitPopup: noop },
      "ui/select.js": { setSelectOptions: noop },
      "core/pane-registry.js": { readMainSessionState: () => ({ selectedId: null, creating: false, thread: null }) },
      "core/actions.js": { reloadThread: asyncNoop, mutate: asyncNoop, selectThread: asyncNoop },
      "features/session/capabilities.js": { anyBackendConnected: () => true, isActiveThread: () => false, privateInputScope: () => "scope" },
      "features/session/instances.js": { conversationInstanceId: () => "codex:local", sessionInstanceEnabled: () => true },
      "features/appearance/theme.js": { appearance: {} },
      "features/composer/creation-state.js": { newChatProjectOptions: () => [] },
      "features/composer/drafts.js": { threadHasUnsentDraft: () => false },
      "features/composer/new-chat.js": { changeCreationProject: noop },
      "features/conversation/selection-state.js": { selectionController: null },
      "features/conversation/selection.js": { startNewChat: noop },
      "features/messages/user-content.js": { markVisibleThreadRead: noop },
      "features/session/open-in.js": { projectOpenInExplorer: () => explorer, threadOpenInMenu: () => null },
      "features/session/related-state.js": { relatedSessionView: null, relatedThreadViews: new Map() },
      "features/session/thread-cache.js": { rememberThreadDisplayList: noop },
      "features/settings/shared-state.js": { sharedSettingsState: { settings: {} }, sharedSettingsWritable: () => true },
      "features/shell-state.js": { sessionMenu: null },
      "features/sidebar/actions.js": {
        bindSidebarRowMenu: (header, menu) => boundProjectMenus.push({ header, menu }),
        changeSidebar: noop,
        independentThreadWindowAvailable: () => false,
        openIndependentThreadWindow: noop,
        renameSidebarThread: noop,
        restoreSidebarPreferences: noop,
        rowMenu: (id, label, options) => {
          const btn = rowDom.button("…", label, noop, "row-menu-button");
          btn.id = id;
          btn.menuOptions = options;
          return btn;
        },
        sidebarBusy: false,
        sidebarFilters: { mode: "project", chats: "updated", projects: "updated", pinned: "updated", showPinned: false, prioritySort: "default" },
        sidebarPreferences: { view: "projects", projects: "updated", collapsed: [] },
      },
      "features/sidebar/deletion-state.js": { filterDeletedSidebar: noop, threadDeletionLocked: () => false, threadDeletionRecord: () => null },
      "features/sidebar/filters.js": { projectTypeVisible: () => true, renderSessionFilter: noop, sessionTypeVisible: () => true },
      "features/sidebar/list-state.js": {
        collapsedSidebarSections: new Set(),
        projectVisibleThreadCounts: new Map(),
        recentLimit: 100,
        search: "",
        setRecentLimit: noop,
        setSidebarRequest: noop,
        setSidebarVersion: noop,
        sidebarRequest: null,
        sidebarVersion: 1,
      },
      "features/sidebar/thread-deletion.js": { deleteThread: asyncNoop },
      "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
      "session-status.js": { sessionStatusPresentation: () => ({ state: "idle", label: "" }), sidebarAttentionState: () => "idle" },
      "background-tasks.js": { backgroundTaskCount: () => 0 },
    },
  });
  const [prStateMod, prListMod] = await Promise.all([
    projectRowLoader.importModule("core/state.js"),
    projectRowLoader.importModule("features/sidebar/list.js"),
  ]);
  prStateMod.setConnected(true);
  prStateMod.setSession({ device: { id: "device-a" }, readOnly: false });
  prStateMod.setSidebar({
    recent: [],
    pinnedThreads: [],
    preferences: { mode: "project", chats: "updated", projects: "updated", pinned: "updated" },
    projects: [{ id: "project-1", name: "repo", cwd: "E:\\repo", threads: [] }],
  });
  prListMod.renderSidebar();
  assert.equal(boundProjectMenus.length, 1, "项目头必须绑定 bindSidebarRowMenu(header, projectMenu)");
  assert.equal(boundProjectMenus[0].header.classList.contains("project-header"), true);
  assert.equal(boundProjectMenus[0].menu.classList.contains("row-menu-button"), true);

  // 验证真实 actions.js 的 bindSidebarRowMenu 在 .project-header 触屏长按后能拦截重新渲染出来的同类 .project-header 节点上的点击
  const lpDom = createDomEnv();
  const lpTimers = [];
  const lpOpened = [];
  const lpLoader = createHarnessModuleLoader({
    globals: {
      document: lpDom.document,
      window: lpDom.window,
      setTimeout: fn => { lpTimers.push(fn); return lpTimers.length; },
      clearTimeout: noop,
    },
    mocks: {
      "ui/popup.js": { openPopup: (menu, opts) => lpOpened.push({ menu, opts }), closePopup: noop },
      "ui/notice.js": { notice: noop },
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/dom.js": { $: () => null, element: (t, c, x) => lpDom.element(t, c, x), button: (x, l, a, c) => lpDom.button(x, l, a, c) },
      "ui/input.js": { createTextInput: () => ({ wrap: lpDom.element("div"), input: lpDom.element("input") }) },
    },
  });
  const actionsMod = await lpLoader.importModule("features/sidebar/actions.js");
  const origHeader = lpDom.element("div", "project-header");
  const origTitle = lpDom.element("span", "project-label", "repo");
  const origMenuBtn = lpDom.button("…", "项目菜单", noop, "row-menu-button");
  origMenuBtn.id = "project-menu-1";
  origMenuBtn.isConnected = true;
  origHeader.append(origTitle, origMenuBtn);
  lpDom.body.append(origHeader);
  actionsMod.bindSidebarRowMenu(origHeader, origMenuBtn);
  origHeader.dispatchEvent({
    type: "pointerdown",
    button: 0,
    isPrimary: true,
    pointerType: "touch",
    pointerId: 7,
    clientX: 20,
    clientY: 20,
    target: origTitle,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(lpTimers.length, 1);
  lpTimers[0]();
  assert.equal(lpOpened.length, 1, "项目头长按应打开项目菜单");
  // 模拟重绘后点击落在拥有同一 rowId 的新 .project-header 节点内部，验证 .closest('.thread-row,.project-header') 拦截后续 click
  const rerenderedHeader = lpDom.element("div", "project-header");
  const rerenderedTitle = lpDom.element("span", "project-label", "repo");
  const rerenderedMenuBtn = lpDom.button("…", "项目菜单", noop, "row-menu-button");
  rerenderedMenuBtn.id = "project-menu-1";
  rerenderedHeader.append(rerenderedTitle, rerenderedMenuBtn);
  let clickPrevented = 0;
  let clickStopped = 0;
  lpDom.window.dispatchEvent({
    type: "click",
    target: rerenderedTitle,
    preventDefault() { clickPrevented += 1; },
    stopImmediatePropagation() { clickStopped += 1; },
  });
  assert.equal(clickPrevented, 1, "长按项目头弹出菜单后须通过 .closest('.thread-row,.project-header') 吞掉后续 click");
  assert.equal(clickStopped, 1);
});


test("Open in 按执行实例显示 WSL，Windows 挂载目录保留 WSL 身份且更换用户使旧请求失效", async () => {
  const thread = {
    id: "main", instanceId: "claude:wsl:fixture", wslDistribution: "claude-test",
    wslUser: "junes", cwd: "E:\\code",
  };
  const h = await openInHarness({
    session: { transport: "desktop", device: { id: "scope" }, capabilities: { workspaceOpenIn: true } },
    mainState: { creating: false, selectedId: "main", thread },
    tauriBridge: true,
  });
  const first = h.openInMod.clientOpenInContext();
  assert.equal(first.wslInstance, true);
  thread.wslUser = "other";
  assert.notEqual(h.openInMod.clientOpenInContext().key, first.key);
  thread.instanceId = "codex:local";
  thread.cwd = "\\\\wsl.localhost\\claude-test\\home\\junes";
  assert.equal(h.openInMod.clientOpenInContext().wslInstance, false, "WSL 目录不能让本机实例获得入口");
});


test("Open in 前台未确认时不弹出提示，静默保留成功回执与首选应用且不重复启动", async () => {
  for (const warning of ["已打开，但未能确认窗口已切到前台", ""]) {
    const requests = [], notices = [];
    const disk = storage(), preferences = storage();
    const item = { id: "main", cwd: "E:\\项目", instanceId: "codex:local" };
    const h = await openInHarness({
      session: { transport: "desktop", device: { id: "scope" }, capabilities: { workspaceOpenIn: true } },
      mainState: { creating: false, selectedId: "main", thread: item },
      sidebar: { recent: [item], pinnedThreads: [], projects: [] },
      localDisk: preferences,
      sessionDisk: disk,
      randomId: () => "request-one",
      notice: message => notices.push(message),
      api: async (path, payload, requestId) => {
        if (path.endsWith("targets")) {
          return { ok: true, root: "E:\\项目", targets: [{ target: "powershell", label: "PowerShell", available: true }] };
        }
        requests.push([path, payload, requestId]);
        return {
          state: "completed",
          result: { target: "powershell", root: "E:\\项目", foreground: !warning, ...(warning ? { warning } : {}) },
        };
      },
    });
    const host = h.dom.element("div");
    const anchor = h.dom.element("span");
    host.append(anchor);
    h.dom.body.append(host);
    const mounted = h.openInMod.mountWorkspaceOpenIn({ anchor });
    await flushMicrotasks();
    const group = host.children.find(n => n.className.includes("workspace-open-in"));
    const primary = group.querySelector(".workspace-open-in-primary");
    primary.onclick();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(requests.length, 1);
    assert.match(primary.children[0].className, /workspace-open-in-powershell/);
    assert.equal(disk.records.size, 0, "已完成的请求不能保留成待重试");
    assert.deepEqual([...preferences.records.values()], ["powershell"]);
    assert.deepEqual(notices, [], "启动成功但前台未确认（含兼容旧服务端 warning）时不得弹出提示");
    assert.equal(primary.getAttribute("aria-busy"), "false");
    mounted.dispose();
    h.dispose();
  }
});


test("会话右键打开方式按该行读取并启动，切换当前聊天不借用其他会话", async () => {
  const requests = [], copied = storage(), preferences = storage();
  const item = {
    id: "right-clicked", instanceId: "claude:wsl:fixture",
    wslDistribution: "claude-us", wslUser: "junes", cwd: "E:\\项目",
  };
  const h = await openInHarness({
    session: { transport: "desktop", device: { id: "device", createdAtMs: 1 }, capabilities: { workspaceOpenIn: true } },
    sidebar: { recent: [item], pinnedThreads: [], projects: [] },
    mainState: { creating: false, selectedId: "another-session", thread: null },
    sessionDisk: copied,
    localDisk: preferences,
    randomId: () => "fixture-request",
    api: async (path, payload, idempotency) => {
      requests.push({ path, payload: JSON.parse(JSON.stringify(payload)), idempotency });
      return path.endsWith("targets")
        ? { ok: true, root: item.cwd, targets: [
          { target: "powershell", label: "PowerShell", available: true },
          { target: "wsl", label: "WSL", available: true },
        ] }
        : { state: "completed", result: { target: payload.target, root: item.cwd } };
    },
  });
  const menu = h.openInMod.threadOpenInMenu(item);
  const targets = await menu.submenu({ signal: new AbortController().signal });
  assert.deepEqual(Array.from(targets, target => target.value), ["powershell", "wsl"]);
  await targets[0].action();
  assert.equal(requests.length, 3, "展开、点击前复核和原生启动分别只请求一次");
  assert.ok(requests.every(request => request.payload.threadId === item.id));
  assert.equal(requests[2].payload.target, "powershell");
  assert.equal(requests[2].idempotency, "fixture-request");
  assert.equal(h.mainState.selectedId, "another-session");
  assert.equal(copied.records.size, 0, "成功后清除待确认请求");
});


test("会话右键打开方式在异步准备后复核授权、入口身份、能力和删除状态，不派发过期点击", async () => {
  for (const change of ["authorization", "transport", "capability", "deletion", "instance"]) {
    const item = { id: "right-clicked", cwd: "E:\\项目", instanceId: "codex:local" };
    let available = true, writes = 0;
    const sessionObj = { transport: "desktop", device: { id: "device" }, capabilities: { workspaceOpenIn: true } };
    const h = await openInHarness({
      session: sessionObj,
      sidebar: { recent: [item], pinnedThreads: [], projects: [] },
      api: async path => {
        if (!path.endsWith("targets")) { ++writes; return { state: "completed", result: { target: "powershell", root: item.cwd } }; }
        return { ok: true, root: item.cwd, targets: [{ target: "powershell", label: "PowerShell", available: true }] };
      },
    });
    const targets = await h.openInMod.threadOpenInMenu(item, { isAvailable: () => available }).submenu({});
    h.setApi(async path => {
      if (!path.endsWith("targets")) { ++writes; return { state: "completed", result: { target: "powershell", root: item.cwd } }; }
      if (change === "authorization") sessionObj.device.id = "other-device";
      else if (change === "transport") sessionObj.transport = "remote";
      else if (change === "capability") sessionObj.capabilities.workspaceOpenIn = false;
      else if (change === "deletion") available = false;
      else item.instanceId = "claude:wsl:other";
      return { ok: true, root: item.cwd, targets: [{ target: "powershell", label: "PowerShell", available: true }] };
    });
    await targets[0].action();
    assert.equal(writes, 0, change);
    h.dispose();
  }
});


test("正文文件打开方式在 VS Code 后显示 Default app，携带所点路径且不改写首选程序", async () => {
  const requests = [], disk = storage(), preferences = storage({ "existing-workspace-preference": "vscode" });
  const item = { id: "main", cwd: "E:\\repo\\packages\\client", instanceId: "codex:local" };
  const h = await openInHarness({
    session: { transport: "desktop", device: { id: "device" }, capabilities: { workspaceOpenIn: true } },
    sessionDisk: disk,
    localDisk: preferences,
    randomId: () => "file-request",
    api: async (path, payload, requestId) => {
      requests.push({ path, payload: JSON.parse(JSON.stringify(payload)), requestId });
      return path.endsWith("targets")
        ? { ok: true, root: item.cwd, path: payload.path, targets: [
          { target: "vscode", label: "VS Code", available: true },
          { target: "defaultApp", label: "Default app", available: true },
          { target: "fileManager", label: "File Explorer", available: true },
        ] }
        : { state: "completed", result: { target: payload.target, root: item.cwd, path: payload.path } };
    },
  });
  const menu = h.openInMod.fileOpenInMenu("src/app.ts", { getItem: () => item });
  const targets = await menu.submenu({});
  assert.deepEqual(Array.from(targets, target => target.value), ["vscode", "defaultApp", "fileManager"]);
  assert.equal(targets[1].label, "Default app");
  assert.match(targets[1].renderIcon().innerHTML, /<rect[^>]+rx="5"/);
  await targets[1].action();
  assert.equal(requests.length, 3);
  assert.ok(requests.every(request => request.payload.threadId === item.id && request.payload.path === "src/app.ts"));
  assert.equal(requests[2].payload.target, "defaultApp");
  assert.equal(preferences.records.size, 1);
  assert.equal(disk.records.size, 0);
  h.setApi(async () => ({ ok: true, root: item.cwd, path: "other/file.ts", targets: [] }));
  await assert.rejects(menu.submenu({}), /所选文件不一致/);
});


test("正文不同文件的打开回执分别保留，结果未知不自动重发或打开工作区兜底", async () => {
  const disk = storage(), writes = [], notices = [];
  const item = { id: "main", cwd: "E:\\repo", instanceId: "codex:local" };
  let sequence = 0;
  const h = await openInHarness({
    session: { transport: "desktop", device: { id: "device" }, capabilities: { workspaceOpenIn: true } },
    sessionDisk: disk,
    randomId: () => `file-request-${++sequence}`,
    notice: value => notices.push(value),
    api: async (path, payload, requestId) => {
      if (path.endsWith("targets")) {
        return { ok: true, root: item.cwd, path: payload.path, targets: [{ target: "fileManager", label: "File Explorer", available: true }] };
      }
      writes.push([payload.path, requestId]);
      return { state: "accepted" };
    },
  });
  for (const path of ["src/first.ts", "./README.md"]) {
    await h.openInMod.fileOpenInMenu(path, { getItem: () => item }).openTarget({ target: "fileManager" });
  }
  assert.deepEqual(writes, [["src/first.ts", "file-request-1"], ["./README.md", "file-request-2"]]);
  assert.equal(disk.records.size, 2);
  assert.ok(notices.every(value => value.includes("未能确认应用启动结果")));
});


async function workspaceOpenInPositionHarness() {
  let anchorBox = { left: 577, top: 20, width: 46, height: 28 };
  const rectangle = box => ({ ...box, right: box.left + box.width, bottom: box.top + box.height });
  const item = { id: "main", cwd: "E:\\repo", instanceId: "codex:local" };
  const h = await openInHarness({
    session: { transport: "desktop", device: { id: "scope" }, capabilities: { workspaceOpenIn: true } },
    mainState: { creating: false, selectedId: "main", thread: item },
    sidebar: { recent: [item], pinnedThreads: [], projects: [] },
    withRealPopup: true,
    api: async () => ({ ok: true, root: "E:\\repo", targets: [{ target: "vscode", label: "VS Code", available: true }] }),
  });

  const host = h.dom.element("div");
  const anchor = h.dom.element("span");
  host.append(anchor);
  h.dom.body.append(host);
  const mounted = h.openInMod.mountWorkspaceOpenIn({ anchor });
  registerCleanup(() => mounted.dispose());

  const group = host.children.find(n => n.className.includes("workspace-open-in"));
  const arrow = group.querySelector(".workspace-open-in-arrow");
  group.getBoundingClientRect = () => rectangle(anchorBox);
  arrow.getBoundingClientRect = () => rectangle({ left: anchorBox.left + 31, top: anchorBox.top + 1, width: 14, height: 26 });

  // 通过点击箭头使用真实的 showMenu -> openPopup -> fitMenu 展开菜单
  arrow.onclick();
  await flushMicrotasks();
  const popup = h.popupMod.activePopup.node;
  popup.getBoundingClientRect = () => ({ width: parseFloat(popup.style.width) || 178, height: 100 });

  return {
    h,
    popup,
    group,
    arrow,
    window: h.dom.window,
    popupMod: h.popupMod,
    makeOrdinaryTrigger() {
      const btn = h.dom.element("button", "ordinary");
      btn.isConnected = true;
      btn.popupWidth = 178;
      btn.getBoundingClientRect = () => rectangle(anchorBox);
      return btn;
    },
    move(box) { anchorBox = { ...anchorBox, ...box }; },
    fitMenu() { arrow.popupFit(); },
    fitPopup() { h.popupMod.fitPopup(); },
  };
}


test("Open in 固定向左，首次打开、列表刷新与全局重定位沿用同一按钮组锚点", async () => {
  const h = await workspaceOpenInPositionHarness();
  const { popup } = h;
  for (const [left, expectedLeft] of [[577, 445], [756, 624], [757, 625], [758, 626],
    [1000, 868], [20, 8], [1150, 1014]]) {
    h.move({ left });
    h.fitMenu();
    assert.equal(popup.style.left, `${expectedLeft}px`);
    h.fitPopup(); h.fitPopup();
    assert.equal(popup.style.left, `${expectedLeft}px`, "通用重定位不得改回 65% 分界或改用箭头边缘");
    assert.equal(popup.style.width, "178px");
    assert.equal(popup.style.top, "54px", "保持按钮组下方 6px 间隔");
  }
});


test("Open in 保留偏移视口的 8px 边缘留白、上下避让和失效入口清理", async () => {
  const h = await workspaceOpenInPositionHarness();
  const { popup } = h;
  h.window.visualViewport = { offsetLeft: 100, offsetTop: 40, width: 700, height: 400 };
  for (const [left, top, expectedLeft, expectedTop] of [
    [531, 50, 399, 84], [532, 50, 400, 84], [104, 50, 108, 84],
    [740, 50, 608, 84], [531, 400, 399, 294],
  ]) {
    h.move({ left, top }); h.fitPopup();
    assert.equal(popup.style.left, `${expectedLeft}px`);
    assert.equal(popup.style.top, `${expectedTop}px`);
    assert.equal(popup.style.width, "178px");
  }
  h.arrow.disabled = true; h.fitPopup();
  assert.equal(h.popupMod.activePopup, null, "入口失效时仍清理菜单");
});


test("未注册专用定位的普通菜单继续使用 65% 分界和原有垂直间隔", async () => {
  const h = await workspaceOpenInPositionHarness();
  const { popup } = h;
  h.popupMod.activePopup.trigger = h.makeOrdinaryTrigger();
  for (const [left, expectedLeft] of [[577, 577], [756, 756], [757, 625], [758, 626]]) {
    h.move({ left }); h.fitPopup();
    assert.equal(popup.style.left, `${expectedLeft}px`);
    assert.equal(popup.style.top, "52px", "普通菜单继续保持 4px 垂直间隔");
  }
});


test("顶部 Open in 下拉菜单图标走公共 renderIcon 附加 menu-icon 按 1em 缩放，顶部主按钮保留 14px", async () => {
  const sheet = loadHarnessCss();
  assert.ok(
    sheet.hasDeclaration(".workspace-open-in-primary > .workspace-open-in-app-icon", "width", "14px", { media: null })
      && sheet.hasDeclaration(".workspace-open-in-primary > .workspace-open-in-app-icon", "height", "14px", { media: null })
      && sheet.hasDeclaration(".workspace-open-in-primary > .workspace-open-in-app-icon", "font-size", "14px", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".workspace-open-in-app-icon", "width", "1em", { media: null })
      && sheet.hasDeclaration(".workspace-open-in-app-icon", "height", "1em", { media: null }),
  );
  assert.equal(
    sheet.getDeclarationEntries(".workspace-open-in-app-icon").some(entry => /\b18px\b/.test(entry.value)),
    false,
  );
  assert.ok(sheet.hasDeclaration(".workspace-open-in-sublimeText", "font-size", "1em", { media: null }));
  assert.equal(
    sheet.getDeclarationEntries(".workspace-open-in-sublimeText").some(entry => /\b19px\b/.test(entry.value)),
    false,
  );

  const iconPng = "data:image/png;base64,iVBORw0KGgo=";
  const item = { id: "t1", cwd: "E:\\repo", instanceId: "codex:local" };
  const h = await openInHarness({
    session: { transport: "desktop", device: { id: "scope" }, capabilities: { workspaceOpenIn: true } },
    mainState: { creating: false, selectedId: "t1", thread: item },
    sidebar: { recent: [item], pinnedThreads: [], projects: [] },
    withRealPopup: true,
    api: async () => ({
      ok: true, root: "E:\\repo",
      targets: [
        { target: "vscode", label: "VS Code", available: true, icon: iconPng },
        { target: "sublimeText", label: "Sublime Text", available: true },
      ],
    }),
  });
  const host = h.dom.element("div");
  const anchor = h.dom.element("span");
  host.append(anchor);
  h.dom.body.append(host);
  const mounted = h.openInMod.mountWorkspaceOpenIn({ anchor });
  registerCleanup(() => mounted.dispose());
  await flushMicrotasks();

  const group = host.children.find(n => n.className.includes("workspace-open-in"));
  const arrow = group.querySelector(".workspace-open-in-arrow");
  arrow.onclick();
  await flushMicrotasks();
  const options = arrow.menuOptions;
  assert.equal(options.length, 2);
  assert.equal(options[0].iconKey, iconPng);
  assert.equal(options[1].iconKey, "");
  assert.equal(typeof options[0].renderIcon, "function");

  const itemNode = h.popupMod.activePopup.list.querySelector("button");
  const renderedIcons = itemNode.children.filter(c => c.classList?.contains?.("workspace-open-in-app-icon"));
  assert.equal(renderedIcons.length, 1, "顶部 Open in 菜单项只能通过公共 renderIcon 渲染单个图标，不得额外手工 prepend");
  const renderedIcon = itemNode.children[0];
  assert.equal(renderedIcon.classList.contains("workspace-open-in-app-icon"), true);
  assert.equal(renderedIcon.classList.contains("menu-icon"), true, "公共 createMenuItem 须自动附加 menu-icon 以命中 1em 规范");
  assert.equal(renderedIcon.children[0]?.src, iconPng);
});

// ---- 夹具 8：真实 assets/harness/session-menu.js 定位与跟踪（测试 70–72） ----

async function sessionMenuPositionHarness({ width = 1200, height = 800, related = false } = {}) {
  let anchor = { left: width - 62, top: 20, width: 32, height: 32 }, frameId = 0;
  let conversation = { left: width > 760 && !related ? 280 : 0, top: 0, height };
  conversation.width = width - conversation.left;
  let header = { ...conversation, height: 64 };
  const frames = new Map(), writes = [];
  const rectangle = box => ({ ...box, right: box.left + box.width, bottom: box.top + box.height });

  let menuNode = null;
  const dom = createDomEnv({
    onStyleWrite(node, name, value) {
      if (node === menuNode || node.classList?.contains?.("session-related-menu")) writes.push([name, value]);
    },
  });
  dom.window.innerWidth = width;
  dom.window.innerHeight = height;
  dom.window.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
  dom.window.cancelAnimationFrame = id => { frames.delete(id); };

  const workspace = dom.element("div", related ? "workspace related-session-view" : "workspace");
  const convNode = dom.element("main", "conversation");
  convNode.getBoundingClientRect = () => rectangle(conversation);
  const headerNode = dom.element("header", "conversation-header");
  headerNode.getBoundingClientRect = () => rectangle(header);
  const trigger = dom.button("", "会话工具");
  trigger.getBoundingClientRect = () => rectangle(anchor);
  headerNode.append(trigger);
  convNode.append(headerNode);
  workspace.append(convNode);
  dom.body.append(workspace);

  const loader = createHarnessModuleLoader({
    mocks: {
      "platform.js": { isAndroidContainer: () => false },
      "ui/icons.js": { icon: name => dom.element("span", `ui-icon ${name}`) },
      "ui/position.js": { menuHorizontalLeft },
    },
    globals: {
      document: dom.document,
      window: dom.window,
      navigator: { platform: "Win32" },
      matchMedia: () => ({ matches: width <= 760 }),
      setInterval: () => 1,
      clearInterval: noop,
    },
  });
  const { mountSessionMenu } = await loader.importModule("session-menu.js");
  const api = mountSessionMenu({
    trigger,
    getContext: () => ({
      deviceId: "dev", cacheScope: "scope", threadId: "parent", connected: true,
      subagentsEnabled: false, sideThreadsEnabled: false,
    }),
    load: async () => ({ ok: true, threadId: "parent", subagents: [], completedSubagentCount: 0, sideThreads: [] }),
    openChanges: noop, openFiles: noop, openBrowser: noop,
  });
  registerCleanup(() => api.dispose());

  await api.open();
  const layer = dom.body.children.find(n => n.className.includes("session-related-menu-layer"));
  menuNode = layer.children[0];

  return {
    api,
    menu: menuNode,
    layer,
    window: dom.window,
    document: dom.document,
    frames,
    writes,
    move(box) { anchor = { ...anchor, ...box }; },
    moveConversation(box) { conversation = { ...conversation, ...box }; },
    moveHeader(box) { header = { ...header, ...box }; },
    frame() {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback();
    },
    visibility(hidden) {
      dom.document.hidden = hidden;
      dom.document.dispatch("visibilitychange");
    },
    dispose() { api.dispose(); loader.dispose(); },
  };
}

// ---- 测试 70–72：会话菜单 12px 间距定位、视口边界与挂起/后台跟踪 ----

test("会话菜单始终距主会话标题栏和右边缘各 12px，分栏和标题变化无 resize 也更新", async () => {
  for (const related of [false, true]) {
    const h = await sessionMenuPositionHarness({ related }), { api, menu, frames, writes } = h;
    api.reposition();
    assert.equal(menu.style.left, "888px");
    assert.equal(menu.style.top, "76px");
    assert.equal(frames.size, 1, "重复启动不能累积跟踪任务");
    const initialWrites = writes.length;
    h.frame();
    assert.equal(writes.length, initialWrites, "布局不变时只读锚点，不反复写样式");
    for (const [left, top] of [[1000, 24], [500, 28], [584, 28], [763, 28], [850, 28], [1138, 20]]) {
      h.move({ left, top }); h.frame();
      assert.equal(menu.style.left, "888px", "按钮和标签开关的相对位置不能改变区域内间距");
      assert.equal(menu.style.top, "76px");
      assert.equal(frames.size, 1, "没有 resize 或 scroll 事件也持续跟随");
    }
    h.move({ left: 650 });
    for (const [left, width, expectedLeft] of [[280, 440, 408], [0, 720, 408],
      [280, 680, 648], [0, 1200, 888]]) {
      h.moveConversation({ left, width }); h.frame();
      assert.equal(menu.style.left, `${expectedLeft}px`, "只改变主会话边界、按钮不动时也必须跟随");
      assert.equal(menu.style.top, "76px");
    }
    h.moveHeader({ height: 80 }); h.frame();
    assert.equal(menu.style.top, "92px");
    h.moveHeader({ top: 10 }); h.frame();
    assert.equal(menu.style.top, "102px", "标题栏移动与高度变化均保持底部 12px");
    api.close(false, true);
    assert.equal(frames.size, 0);
    h.dispose();
  }
});


test("会话菜单保持 PC 短窗口宽度、手机比例及可视视口边界", async () => {
  const desktop = await sessionMenuPositionHarness({ height: 500 });
  desktop.api.reposition();
  assert.equal(desktop.menu.style.width, "300px");
  desktop.dispose();

  const phone = await sessionMenuPositionHarness({ width: 390, height: 844 });
  phone.api.reposition();
  assert.equal(phone.menu.style.width, "253.5px");
  assert.equal(phone.menu.style.left, "124.5px");
  phone.move({ left: 230 }); phone.api.reposition();
  assert.equal(phone.menu.style.left, "124.5px", "手机按钮移动不改变距会话右侧 12px 的规则");
  assert.equal(phone.menu.style.width, "253.5px", "区域定位不改变手机默认菜单宽度");
  phone.dispose();

  const h = await sessionMenuPositionHarness(), { api, menu } = h;
  api.reposition();
  h.window.visualViewport = { offsetLeft: 100, offsetTop: 40, width: 700, height: 400 };
  h.move({ left: 780, top: 50 }); h.frame();
  assert.equal(menu.style.left, "488px", "可见主会话右侧保留 12px");
  assert.equal(menu.style.top, "76px");
  assert.equal(menu.style.maxHeight, "320px");
  h.move({ left: 538, top: 50 }); h.frame();
  assert.equal(menu.style.left, "488px", "带偏移视口仍使用可见主会话边界");
  h.move({ left: 539, top: 50 }); h.frame();
  assert.equal(menu.style.left, "488px", "跨过 65% 分界不改变位置");
  h.move({ left: 104, top: 400 }); h.frame();
  assert.equal(menu.style.left, "488px");
  assert.equal(menu.style.top, "76px", "按钮下移不能覆盖主会话顶部定位");
  h.moveConversation({ left: 650, width: 550 }); h.frame();
  assert.equal(menu.style.width, "126px", "区域变窄时缩小菜单，左右各保留 12px");
  assert.equal(menu.style.left, "662px");
  h.moveHeader({ height: 430 }); h.frame();
  assert.equal(menu.style.top, "442px");
  assert.equal(menu.style.maxHeight, "0px", "底边空间不足时不溢出视口");
  api.close(false, true);
  h.dispose();
});


test("会话菜单挂起、后台和强制关闭会取消跟踪，恢复后重新对齐", async () => {
  const h = await sessionMenuPositionHarness(), { api, menu, layer, frames } = h;
  api.reposition();
  api.close();
  assert.equal(frames.size, 1, "PC 普通关闭仍保留菜单及跟踪");
  api.suspend();
  assert.equal(frames.size, 0);
  h.move({ left: 900 }); h.moveConversation({ width: 700 });
  api.resume(); h.frame();
  assert.equal(menu.style.left, "668px");
  assert.equal(frames.size, 1);
  h.visibility(true);
  assert.equal(api.isOpen(), true, "PC 菜单在后台保留打开状态");
  assert.equal(frames.size, 0);
  h.move({ left: 800 }); h.moveConversation({ width: 600 });
  h.visibility(false);
  assert.equal(menu.style.left, "568px");
  assert.equal(frames.size, 1);
  api.close(false, true);
  assert.equal(frames.size, 0);
  assert.equal(layer.hidden, true);
});
