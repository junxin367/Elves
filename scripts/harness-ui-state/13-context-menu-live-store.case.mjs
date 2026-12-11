import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader as rawCreateHarnessModuleLoader } from "../harness-esm-loader.mjs";
import { createReadCache, createSidebarPreferenceStore } from "../../assets/harness/recovery-store.js";
import { defaultSharedSettings } from "../../assets/harness/features/settings/shared-state.js";
import { normalizeBackgroundTasks } from "../../assets/harness/background-tasks.js";
import { sessionStatusPresentation } from "../../assets/harness/session-status.js";

const HARNESS_ASSET_ROOT = resolve(import.meta.dirname, "../../assets/harness");
const noop = () => {};
const asyncNoop = async () => {};
const activeCleanups = [];
const moduleExportInfoCache = new Map();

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

function readModuleExportInfo(spec) {
  const rel = String(spec || "").replace(/^\/+/, "");
  if (moduleExportInfoCache.has(rel)) return moduleExportInfoCache.get(rel);
  const info = new Map();
  if (/\.js$/i.test(rel)) {
    try {
      const src = readFileSync(resolve(HARNESS_ASSET_ROOT, rel), "utf8");
      for (const m of src.matchAll(/^export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm)) {
        info.set(m[1], "fn");
      }
      for (const m of src.matchAll(/^export\s+class\s+([A-Za-z_$][\w$]*)/gm)) {
        info.set(m[1], "class");
      }
      for (const m of src.matchAll(/^export\s+(?:const|let|var)\s+\{([^}]+)\}/gm)) {
        for (const item of m[1].split(",")) {
          const clean = item.trim().split(/[\s=:]/).filter(Boolean).at(-1);
          if (clean && /^[A-Za-z_$][\w$]*$/.test(clean) && !info.has(clean)) info.set(clean, "val");
        }
      }
      for (const m of src.matchAll(/^export\s+(?:const|let|var)\s+([^\n;]+)/gm)) {
        const line = m[1];
        let depth = 0;
        let seg = "";
        const commit = chunk => {
          const trimmed = chunk.trim();
          const eqIdx = trimmed.indexOf("=");
          const name = (eqIdx >= 0 ? trimmed.slice(0, eqIdx) : trimmed).trim().split(/\s+/)[0];
          const rhs = eqIdx >= 0 ? trimmed.slice(eqIdx + 1).trim() : "";
          if (!name || !/^[A-Za-z_$][\w$]*$/.test(name) || info.has(name)) return;
          if (/^new\s+Map\b/.test(rhs)) info.set(name, "map");
          else if (/^new\s+Set\b/.test(rhs)) info.set(name, "set");
          else if (/^new\s+WeakMap\b/.test(rhs)) info.set(name, "weakmap");
          else if (/^(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(rhs)) info.set(name, "fn");
          else info.set(name, "val");
        };
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === "(" || ch === "[" || ch === "{") depth++;
          else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
          if (ch === "," && depth === 0) {
            commit(seg);
            seg = "";
          } else {
            seg += ch;
          }
        }
        commit(seg);
      }
      for (const m of src.matchAll(/^export\s+\{([^}]+)\}/gm)) {
        for (const item of m[1].split(",")) {
          const parts = item.trim().split(/\s+as\s+/);
          const exported = (parts[1] || parts[0] || "").trim();
          if (exported && /^[A-Za-z_$][\w$]*$/.test(exported) && !info.has(exported)) info.set(exported, "val");
        }
      }
    } catch {}
  }
  moduleExportInfoCache.set(rel, info);
  return info;
}

function completeBoundaryMocks(mocks = {}) {
  const completed = {};
  for (const [spec, value] of Object.entries(mocks || {})) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      completed[spec] = value;
      continue;
    }
    const clone = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc) Object.defineProperty(clone, key, desc);
    }
    const exportInfo = readModuleExportInfo(spec);
    for (const [name, kind] of exportInfo.entries()) {
      if (Object.prototype.hasOwnProperty.call(clone, name)) continue;
      if (kind === "fn") clone[name] = noop;
      else if (kind === "map") clone[name] = new Map();
      else if (kind === "set") clone[name] = new Set();
      else if (kind === "weakmap") clone[name] = new WeakMap();
      else clone[name] = undefined;
    }
    completed[spec] = clone;
  }
  return completed;
}

function createHarnessModuleLoader({ mocks = {}, globals = {}, assetRoot } = {}) {
  const loader = rawCreateHarnessModuleLoader({
    mocks: completeBoundaryMocks(mocks),
    globals,
    ...(assetRoot ? { assetRoot } : {}),
  });
  registerCleanup(() => loader.dispose());
  return loader;
}

class DomNode {
  constructor(tag = "div", className = "", text = "", ownerDoc = null) {
    this.tag = String(tag || "div").toLowerCase();
    this.tagName = this.tag.toUpperCase();
    this.nodeType = this.tag === "#text" ? 3 : 1;
    this._ownerDoc = ownerDoc;
    this.className = className || "";
    this.ownText = text == null ? "" : String(text);
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.attributes = new Map();
    this.dataset = {};
    this._styleProps = new Map();
    const styleObj = {
      setProperty: (k, v) => { this._styleProps.set(k, String(v)); styleObj[k] = String(v); },
      getPropertyValue: k => this._styleProps.get(k) ?? (styleObj[k] != null ? String(styleObj[k]) : ""),
      removeProperty: k => { this._styleProps.delete(k); delete styleObj[k]; },
    };
    this.style = styleObj;
    this.id = "";
    this.type = "";
    this.value = "";
    this.title = "";
    this.placeholder = "";
    this.name = "";
    this.checked = false;
    this.indeterminate = false;
    this.disabled = false;
    this.readOnly = false;
    this.hidden = false;
    this.inert = false;
    this.open = false;
    this.returnValue = "";
    this.tabIndex = 0;
    this.isConnected = true;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.scrollHeight = 0;
    this.scrollWidth = 0;
    this.clientHeight = 0;
    this.clientWidth = 240;
    this.offsetWidth = 240;
    this.offsetHeight = 0;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.replaceCount = 0;
    this.detachCount = 0;
    this._listeners = [];
    this._onclick = null;
    this._onkeydown = null;
    this._onclose = null;
    this._oncancel = null;
    this._rect = null;
    this.classList = {
      contains: name => this._tokens().includes(name),
      has: name => this._tokens().includes(name),
      add: (...names) => {
        const set = new Set(this._tokens());
        for (const n of names) if (n) set.add(n);
        this.className = [...set].join(" ");
      },
      remove: (...names) => {
        this.className = this._tokens().filter(n => !names.includes(n)).join(" ");
      },
      toggle: (name, force) => {
        const has = this._tokens().includes(name);
        const next = force === undefined ? !has : Boolean(force);
        if (next) this.classList.add(name); else this.classList.remove(name);
        return next;
      },
    };
  }
  _tokens() {
    return String(this.className || "").split(/\s+/).filter(Boolean);
  }
  get textContent() {
    return this.ownText + this.children.map(c => c.textContent ?? "").join("");
  }
  set textContent(v) {
    this.ownText = v == null ? "" : String(v);
    for (const c of [...this.children]) this.removeChild(c);
  }
  get innerHTML() { return this._innerHTML ?? this.textContent; }
  set innerHTML(v) {
    this._innerHTML = String(v ?? "");
    this.ownText = "";
    for (const c of [...this.children]) this.removeChild(c);
  }
  get childNodes() { return this.children; }
  get childElementCount() { return this.children.filter(c => c.nodeType === 1).length; }
  get firstElementChild() { return this.children.find(c => c.nodeType === 1) || null; }
  get lastElementChild() {
    for (let i = this.children.length - 1; i >= 0; i--) if (this.children[i].nodeType === 1) return this.children[i];
    return null;
  }
  get nextElementSibling() {
    const siblings = this.parentElement?.children;
    if (!siblings) return null;
    const idx = siblings.indexOf(this);
    for (let i = idx + 1; i < siblings.length; i++) if (siblings[i].nodeType === 1) return siblings[i];
    return null;
  }
  get previousElementSibling() {
    const siblings = this.parentElement?.children;
    if (!siblings) return null;
    const idx = siblings.indexOf(this);
    for (let i = idx - 1; i >= 0; i--) if (siblings[i].nodeType === 1) return siblings[i];
    return null;
  }
  get onclick() { return this._onclick; }
  set onclick(fn) { this._onclick = typeof fn === "function" ? fn : null; }
  get onkeydown() { return this._onkeydown; }
  set onkeydown(fn) { this._onkeydown = typeof fn === "function" ? fn : null; }
  get onclose() { return this._onclose; }
  set onclose(fn) { this._onclose = typeof fn === "function" ? fn : null; }
  get oncancel() { return this._oncancel; }
  set oncancel(fn) { this._oncancel = typeof fn === "function" ? fn : null; }
  get listeners() {
    const map = new Map();
    for (const entry of this._listeners) {
      if (!map.has(entry.type)) map.set(entry.type, []);
      map.get(entry.type).push(entry.fn);
    }
    return map;
  }
  append(...items) {
    for (const item of items) {
      if (item == null || item === false) continue;
      if (item.nodeType === 11 && Array.isArray(item.children)) {
        this.append(...[...item.children]);
        continue;
      }
      const child = typeof item === "string" || typeof item === "number"
        ? new DomNode("#text", "", String(item), this._ownerDoc)
        : item;
      if (child.parentElement && child.parentElement !== this) child.parentElement.removeChild(child);
      child.parentElement = child.parentNode = this;
      child.isConnected = this.isConnected;
      this.children.push(child);
    }
  }
  prepend(...items) {
    const first = this.children[0] || null;
    for (const item of items) {
      if (item == null || item === false) continue;
      const child = typeof item === "string" || typeof item === "number"
        ? new DomNode("#text", "", String(item), this._ownerDoc)
        : item;
      this.insertBefore(child, first);
    }
  }
  insertBefore(child, ref) {
    if (!child) return child;
    if (child.parentElement) {
      const oldIdx = child.parentElement.children.indexOf(child);
      if (oldIdx >= 0) child.parentElement.children.splice(oldIdx, 1);
    }
    child.parentElement = child.parentNode = this;
    child.isConnected = this.isConnected;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = child.parentNode = null;
      child.detachCount = (child.detachCount || 0) + 1;
    }
    return child;
  }
  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
    else this.isConnected = false;
  }
  before(...items) {
    if (!this.parentElement) return;
    for (const item of items) {
      if (item == null || item === false) continue;
      const child = typeof item === "string" || typeof item === "number"
        ? new DomNode("#text", "", String(item), this._ownerDoc)
        : item;
      this.parentElement.insertBefore(child, this);
    }
  }
  after(...items) {
    if (!this.parentElement) return;
    const next = this.nextElementSibling;
    for (const item of items) {
      if (item == null || item === false) continue;
      const child = typeof item === "string" || typeof item === "number"
        ? new DomNode("#text", "", String(item), this._ownerDoc)
        : item;
      this.parentElement.insertBefore(child, next);
    }
  }
  replaceWith(...items) {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    for (const item of items) {
      if (item == null || item === false) continue;
      const child = typeof item === "string" || typeof item === "number"
        ? new DomNode("#text", "", String(item), this._ownerDoc)
        : item;
      parent.insertBefore(child, this);
    }
    parent.removeChild(this);
  }
  replaceChildren(...items) {
    this.replaceCount += 1;
    for (const c of [...this.children]) this.removeChild(c);
    this.ownText = "";
    this.append(...items);
  }
  setAttribute(name, value) {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === "id") this.id = str;
    else if (name === "class") this.className = str;
    else if (name === "tabindex") this.tabIndex = Number(str);
    else if (name === "hidden") this.hidden = true;
    else if (name === "inert") this.inert = true;
    else if (name === "open") this.open = true;
    else if (name === "disabled") this.disabled = true;
    else if (name === "src") this.src = str;
  }
  getAttribute(name) {
    if (name === "id" && this.id) return this.id;
    if (name === "class" && this.className) return this.className;
    if (name === "hidden" && this.hidden) return "";
    if (name === "inert" && this.inert) return "";
    if (name === "open" && this.open) return "";
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  hasAttribute(name) {
    return this.getAttribute(name) !== null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === "hidden") this.hidden = false;
    else if (name === "inert") this.inert = false;
    else if (name === "open") this.open = false;
    else if (name === "disabled") this.disabled = false;
    else if (name === "src") delete this.src;
  }
  contains(node) {
    if (!node) return false;
    return this === node || this.children.some(c => typeof c.contains === "function" && c.contains(node));
  }
  _matchesSimple(selector) {
    let s = selector.trim();
    if (!s) return false;
    if (s === "*") return true;
    if (s.includes(":not(:disabled)")) {
      if (this.disabled) return false;
      s = s.replace(":not(:disabled)", "");
    }
    const attrMatches = [];
    s = s.replace(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_m, k, v1, v2, v3) => {
      attrMatches.push({ key: k.trim(), value: v1 ?? v2 ?? v3 ?? null });
      return "";
    });
    for (const { key, value } of attrMatches) {
      const actual = this.getAttribute(key);
      if (actual === null) return false;
      if (value !== null && actual !== value) return false;
    }
    const idMatch = s.match(/#([A-Za-z0-9_-]+)/);
    if (idMatch) {
      if (this.id !== idMatch[1]) return false;
      s = s.replace(idMatch[0], "");
    }
    const classes = [];
    s = s.replace(/\.([A-Za-z0-9_-]+)/g, (_m, cls) => {
      classes.push(cls);
      return "";
    });
    for (const cls of classes) {
      if (!this.classList.contains(cls)) return false;
    }
    if (s && s !== "*") {
      if (this.tag !== s.toLowerCase()) return false;
    }
    return true;
  }
  matches(selector) {
    if (this.nodeType !== 1) return false;
    return String(selector || "").split(",").some(part => {
      const trimmed = part.trim();
      if (!trimmed) return false;
      if (trimmed.includes(">")) {
        const segs = trimmed.split(">").map(x => x.trim()).filter(Boolean);
        let cur = this;
        for (let i = segs.length - 1; i >= 0; i--) {
          if (!cur || !cur._matchesSimple(segs[i])) return false;
          cur = cur.parentElement;
        }
        return true;
      }
      const segs = trimmed.split(/\s+/).filter(Boolean);
      if (segs.length === 1) return this._matchesSimple(segs[0]);
      if (!this._matchesSimple(segs.at(-1))) return false;
      let cur = this.parentElement;
      let idx = segs.length - 2;
      while (cur && idx >= 0) {
        if (cur._matchesSimple(segs[idx])) idx -= 1;
        cur = cur.parentElement;
      }
      return idx < 0;
    });
  }
  closest(selector) {
    return this.matches(selector) ? this : (this.parentElement?.closest?.(selector) || null);
  }
  querySelectorAll(selector) {
    const out = [];
    for (const c of this.children) {
      if (c.nodeType === 1 && c.matches(selector)) out.push(c);
      if (typeof c.querySelectorAll === "function") out.push(...c.querySelectorAll(selector));
    }
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  addEventListener(type, fn, opts) {
    if (typeof fn !== "function") return;
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    const once = typeof opts === "object" && !!opts?.once;
    const signal = typeof opts === "object" ? opts?.signal : null;
    if (signal?.aborted) return;
    const entry = { type, fn, capture, once };
    this._listeners.push(entry);
    signal?.addEventListener?.("abort", () => {
      const idx = this._listeners.indexOf(entry);
      if (idx >= 0) this._listeners.splice(idx, 1);
    }, { once: true });
  }
  removeEventListener(type, fn, opts) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    this._listeners = this._listeners.filter(e => !(e.type === type && e.fn === fn && e.capture === capture));
  }
  dispatch(type, init = {}) {
    let stopped = false;
    const event = {
      type,
      target: init.target ?? this,
      currentTarget: this,
      isPrimary: true,
      button: 0,
      pointerId: 1,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { stopped = true; },
      ...init,
    };
    const path = [];
    for (let cur = this; cur; cur = cur.parentElement) path.push(cur);
    for (let i = path.length - 1; i >= 0 && !stopped; i--) {
      const cur = path[i];
      for (const entry of [...(cur._listeners || [])]) {
        if (entry.type === type && entry.capture) {
          if (entry.once) cur._listeners = cur._listeners.filter(x => x !== entry);
          event.currentTarget = cur;
          entry.fn.call(cur, event);
          if (stopped) break;
        }
      }
    }
    for (let i = 0; i < path.length && !stopped; i++) {
      const cur = path[i];
      for (const entry of [...(cur._listeners || [])]) {
        if (entry.type === type && !entry.capture) {
          if (entry.once) cur._listeners = cur._listeners.filter(x => x !== entry);
          event.currentTarget = cur;
          entry.fn.call(cur, event);
          if (stopped) break;
        }
      }
      if (!stopped) {
        if (type === "click" && typeof cur._onclick === "function") cur._onclick.call(cur, event);
        if (type === "keydown" && typeof cur._onkeydown === "function") cur._onkeydown.call(cur, event);
        if (type === "close" && typeof cur._onclose === "function") cur._onclose.call(cur, event);
        if (type === "cancel" && typeof cur._oncancel === "function") cur._oncancel.call(cur, event);
      }
    }
    return event;
  }
  dispatchEvent(event) {
    return this.dispatch(event.type, event);
  }
  click() {
    if (this.disabled) return;
    return this.dispatch("click");
  }
  focus() {
    if (this._ownerDoc) this._ownerDoc.activeElement = this;
  }
  blur() {
    if (this._ownerDoc && this._ownerDoc.activeElement === this) this._ownerDoc.activeElement = this._ownerDoc.body;
  }
  showModal() { this.open = true; }
  close(rv = "") {
    if (!this.open) return;
    this.open = false;
    this.returnValue = rv;
    this.dispatch("close");
  }
  setPointerCapture() {}
  releasePointerCapture() {}
  hasPointerCapture() { return false; }
  scrollIntoView() {}
  getBoundingClientRect() {
    return this._rect || { left: 200, top: 60, right: 228, bottom: 88, width: 28, height: 28 };
  }
}

function createDomEnv({
  controls = new Map(),
  desktop = true,
  mobile = false,
  winWidth = 1280,
  winHeight = 800,
  platform = "Win32",
} = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const doc = {
    hidden: false,
    visibilityState: "visible",
    documentElement: null,
    body: null,
    activeElement: null,
    createElement: tag => new DomNode(tag, "", "", doc),
    createTextNode: text => new DomNode("#text", "", String(text ?? ""), doc),
    createDocumentFragment: () => {
      const frag = new DomNode("#fragment", "", "", doc);
      frag.nodeType = 11;
      return frag;
    },
    getElementById: id => {
      if (!doc.body) return null;
      return [doc.body, ...doc.body.querySelectorAll("*")].find(n => n.id === id) || null;
    },
    querySelector: sel => {
      if (controls.has(sel)) return controls.get(sel);
      return doc.body?.querySelector?.(sel) || null;
    },
    querySelectorAll: sel => doc.body?.querySelectorAll?.(sel) || [],
    addEventListener(type, fn, opts) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push({ fn, capture: typeof opts === "boolean" ? opts : !!opts?.capture });
    },
    removeEventListener(type, fn) {
      if (!docListeners.has(type)) return;
      docListeners.set(type, docListeners.get(type).filter(x => x.fn !== fn));
    },
    dispatch(type, event = {}) {
      for (const entry of [...(docListeners.get(type) || [])]) entry.fn(event);
    },
  };
  doc.documentElement = new DomNode("html", "", "", doc);
  doc.body = new DomNode("body", "", "", doc);
  doc.activeElement = doc.body;

  const win = {
    innerWidth: winWidth,
    innerHeight: winHeight,
    visualViewport: null,
    document: doc,
    location: { origin: "http://127.0.0.1:45223", pathname: "/", search: "", hash: "" },
    history: {
      state: null,
      pushState(state, _title, url) { this.state = state; if (url) win.location.hash = String(url).includes("#") ? "#" + String(url).split("#")[1] : ""; },
      replaceState(state, _title, url) { this.state = state; if (url) win.location.hash = String(url).includes("#") ? "#" + String(url).split("#")[1] : ""; },
    },
    matchMedia: query => {
      const q = String(query || "");
      const matches = q.includes("min-width") ? (desktop && !mobile)
        : q.includes("max-width") ? mobile
        : q.includes("prefers-reduced-motion") ? true
        : false;
      return { matches, addEventListener() {}, removeEventListener() {} };
    },
    getSelection: () => null,
    getComputedStyle: () => ({ objectFit: "contain", transitionDuration: "0s", animationDuration: "0s" }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    addEventListener(type, fn, opts) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push({ fn, capture: typeof opts === "boolean" ? opts : !!opts?.capture });
    },
    removeEventListener(type, fn) {
      if (!winListeners.has(type)) return;
      winListeners.set(type, winListeners.get(type).filter(x => x.fn !== fn));
    },
    dispatch(type, event = {}) {
      for (const entry of [...(winListeners.get(type) || [])]) entry.fn(event);
    },
    dispatchEvent(event) {
      if (event?.type) this.dispatch(event.type, event);
      return true;
    },
  };

  const element = (tag, className = "", text = "") => new DomNode(tag, className, text, doc);
  const button = (text, label, action, className = "") => {
    const node = element("button", className, text);
    node.type = "button";
    if (label) {
      node.title = label;
      node.setAttribute("aria-label", label);
    }
    if (typeof action === "function") node.onclick = action;
    return node;
  };
  const icon = name => {
    const n = element("span", `ui-icon icon-${name}`);
    n.dataset.icon = name;
    return n;
  };

  return {
    document: doc,
    window: win,
    body: doc.body,
    element,
    button,
    icon,
    controls,
    docListeners,
    winListeners,
    navigator: { platform, onLine: true },
  };
}

async function createPopupHarness() {
  const env = createDomEnv({ desktop: true, winWidth: 1280, winHeight: 800 });
  const trigger = env.element("button", "filter-trigger");
  trigger.id = "popup-trigger";
  trigger._rect = { left: 100, top: 100, right: 200, bottom: 132, width: 100, height: 32 };
  env.body.append(trigger);

  const loader = createHarnessModuleLoader({
    globals: {
      document: env.document,
      window: env.window,
      navigator: env.navigator,
      matchMedia: env.window.matchMedia,
      getComputedStyle: env.window.getComputedStyle,
      requestAnimationFrame: env.window.requestAnimationFrame,
      cancelAnimationFrame: env.window.cancelAnimationFrame,
      HTMLElement: DomNode,
      CSS: { escape: v => String(v) },
    },
    mocks: {
      "ui/dom.js": {
        $: sel => env.controls.get(sel) || env.document.querySelector(sel),
        element: env.element,
        button: env.button,
      },
      "ui/icons.js": { icon: env.icon },
      "ui/input.js": {
        createSearchInput: ({ placeholder = "", onInput = noop } = {}) => {
          const root = env.element("div", "ui-search-input");
          const input = env.element("input", "ui-input");
          input.placeholder = placeholder;
          input.addEventListener("input", () => onInput(input.value));
          root.append(input);
          return {
            root,
            input,
            setValue(v) { input.value = String(v ?? ""); },
            clear() { input.value = ""; },
            focus() { input.focus(); },
            dispose: noop,
          };
        },
      },
    },
  });

  const popupMod = await loader.importModule("ui/popup.js");
  registerCleanup(() => {
    try { popupMod.closePopup(false, { immediate: true }); } catch {}
  });
  return {
    env,
    element: env.element,
    document: env.document,
    window: env.window,
    trigger,
    popupMod,
    loader,
  };
}

async function createSidebarHarness({
  useRealDomButton = false,
  customTimers = null,
  onSelectThread = null,
  onLoadSidebar = null,
  onBindRowMenu = null,
} = {}) {
  const disk = createMemoryStorage();
  const env = createDomEnv({ desktop: true });
  const root = env.element("div", "sidebar-content");
  root.id = "sidebar-content";
  const viewToggle = env.element("button");
  viewToggle.id = "sidebar-view-toggle";
  const projectSelect = env.element("select");
  projectSelect.id = "project-select";
  env.controls.set("#sidebar-content", root);
  env.controls.set("#sidebar-view-toggle", viewToggle);
  env.controls.set("#project-select", projectSelect);
  env.body.append(root, viewToggle, projectSelect);

  const mainState = {
    selectedId: "t1",
    creating: false,
    thread: { id: "t1" },
  };
  let sessionTypeVisibleFn = () => true;
  let projectTypeVisibleFn = () => true;
  let enabledInstancesFn = () => ["codex:local"];
  let threadReadOnlyFn = () => false;

  const globals = {
    document: env.document,
    window: env.window,
    location: env.window.location,
    localStorage: disk,
    sessionStorage: createMemoryStorage(),
    navigator: env.navigator,
    matchMedia: env.window.matchMedia,
    requestAnimationFrame: env.window.requestAnimationFrame,
    cancelAnimationFrame: env.window.cancelAnimationFrame,
    EventSource: { CONNECTING: 0, OPEN: 1, CLOSED: 2 },
    HTMLElement: DomNode,
    CSS: { escape: v => String(v) },
    ...(customTimers || {}),
  };

  let stateMod = null;
  const mocks = {
    "platform.js": { isAndroidContainer: () => false, isDesktopClient: () => true },
    "diagnostics.js": { recordDiagnostic: noop },
    "channels.js": { requestRemote: async () => ({}) },
    "workspace-preview.js": { normalizeWorkspacePreview: v => v, openWorkspacePreviewWindow: noop },
    "ui/icons.js": { icon: env.icon },
    "ui/notice.js": { notice: noop },
    "ui/popup.js": {
      activePopup: null,
      closePopup: noop,
      fitPopup: noop,
      openPopup: noop,
      renderPopup: noop,
      togglePopup: noop,
    },
    "ui/select.js": { setSelectOptions: noop },
    "core/pane-registry.js": {
      readMainSessionState: () => mainState,
      getMainConversationPane: () => ({ state: mainState }),
      isWorkspaceVisible: () => true,
    },
    "core/stores.js": {
      sidebarPreferenceStore: createSidebarPreferenceStore({ storage: disk }),
      readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
      recoveryStore: { get: async () => null, put: asyncNoop, remove: asyncNoop },
      transcriptCache: { get: () => null, put: noop, remove: noop },
    },
    "features/api.js": {
      api: async (path, payload) => {
        if (path === "/api/read/sidebar") {
          if (onLoadSidebar) await onLoadSidebar(payload?.cursor ?? null);
          return structuredClone(stateMod?.sidebar || { recent: [], pinnedThreads: [], projects: [] });
        }
        return { ok: true };
      },
    },
    "features/appearance/theme.js": {
      appearance: { projectThreadLimit: 10 },
    },
    "features/composer/creation-state.js": {
      newChatProjectOptions: () => [],
    },
    "features/composer/new-chat.js": { changeCreationProject: noop },
    "features/conversation/selection.js": { startNewChat: noop },
    "features/conversation/event-sync.js": { scheduleSidebarRefresh: noop },
    "features/messages/user-content.js": { markVisibleThreadRead: asyncNoop },
    "features/session/capabilities.js": {
      antigravityThreadId: id => typeof id === "string" && id.startsWith("antigravity-"),
      anyBackendConnected: () => stateMod?.connected === true,
      claudeThreadId: id => typeof id === "string" && id.startsWith("claude-"),
      privateInputScope: value => value?.device ? JSON.stringify([value.device.id, value.device.createdAtMs ?? null]) : null,
      threadReadOnly: (...args) => threadReadOnlyFn(...args),
    },
    "features/session/instances.js": {
      enabledInstanceIds: () => enabledInstancesFn(),
    },
    "features/session/open-in.js": {
      independentThreadWindowAvailable: () => false,
      threadOpenInMenu: () => [],
    },
    "features/session/related.js": {
      syncWorkspaceSidePanelState: noop,
    },
    "features/sidebar/actions.js": {
      bindSidebarRowMenu: (...args) => onBindRowMenu?.(...args),
      changeSidebar: asyncNoop,
      filterDeletedSidebar: noop,
      filterSideThreadSidebar: () => false,
      projectMenuOptions: () => [{ value: "newChat", label: "在此项目新建会话" }],
      restoreSidebarPreferences: noop,
      rowMenu: (id, label, options) => Object.assign(env.element("button", "row-menu-button"), { id, title: label, menuOptions: options }),
      sidebarBusy: false,
      sidebarFilters: { mode: null, chats: null, pinned: null, projects: null, showPinned: false, prioritySort: "default" },
      sidebarPreferenceScope: '["device-a",1]',
      sidebarPreferences: () => ({ mode: "project", chats: "updated_at", pinned: "manual", projects: "manual" }),
      threadMenuOptions: () => [{ value: "rename", label: "重命名" }],
    },
    "features/sidebar/deletion-state.js": {
      threadDeletionChecks: new Set(),
      threadDeletionConflict: () => false,
      threadDeletionKey: id => `dev:${id}`,
      threadDeletions: new Map(),
    },
    "features/sidebar/filters.js": {
      projectTypeVisible: (...args) => projectTypeVisibleFn(...args),
      renderSessionFilter: noop,
      sessionTypeVisible: (...args) => sessionTypeVisibleFn(...args),
    },
    "features/sidebar/read-state.js": {
      syncClientUnreadBadge: noop,
      syncSideThreadUnread: noop,
    },
    "features/sidebar/search-state.js": { search: "" },
    "features/sidebar/selected-thread-reconcile.js": {
      createSelectedThreadReconciler: () => ({ reconcile: noop }),
    },
  };

  if (!useRealDomButton) {
    mocks["ui/dom.js"] = {
      $: sel => env.controls.get(sel) || env.document.querySelector(sel),
      element: env.element,
      button: env.button,
    };
  }

  const loader = createHarnessModuleLoader({ globals, mocks });
  let actionsMod, listStateMod, listMod;
  [stateMod, actionsMod, listStateMod, listMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/sidebar/list-state.js"),
    loader.importModule("features/sidebar/list.js"),
  ]);

  actionsMod.registerActions({
    selectThread: async id => {
      if (onSelectThread) return onSelectThread(id, { mainState, listMod });
      mainState.selectedId = id;
      mainState.thread = { id };
    },
    loadSidebar: async cursor => {
      if (onLoadSidebar) return onLoadSidebar(cursor);
    },
    renderSidebar: () => listMod.renderSidebar(),
  });

  stateMod.setConnected(true);
  stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, readOnly: false });

  return {
    env,
    disk,
    root,
    mainState,
    stateMod,
    actionsMod,
    listStateMod,
    listMod,
    loader,
    setSessionTypeVisible(fn) { sessionTypeVisibleFn = fn; },
    setProjectTypeVisible(fn) { projectTypeVisibleFn = fn; },
    setEnabledInstances(fn) { enabledInstancesFn = fn; },
    setThreadReadOnly(fn) { threadReadOnlyFn = fn; },
  };
}

test("主会话宽度锚定接线契约：shell.js 与 session-tools.js 覆盖标签开关、分隔线拖拽、侧栏切换与窗口缩放", async () => {
  const [shellSource, paneSource, toolsSource, markdownSource] = await Promise.all([
    readHarnessAsset("features/shell.js"),
    readHarnessAsset("features/conversation/conversation-pane.js"),
    readHarnessAsset("session-tools/reader-layout.js"),
    readHarnessAsset("markdown.js"),
  ]);
  assert.match(markdownSource, /export function captureReadingAnchor\(/);
  assert.match(markdownSource, /export function restoreReadingAnchor\(/);
  assert.match(markdownSource, /export function createWidthScrollAnchor\(/);
  assert.match(shellSource, /createSessionPanel\(\{[\s\S]*mode:\s*"main"[\s\S]*messages:\s*\$\("#messages"\)/);
  assert.match(shellSource, /const widthAnchor = mainPane\.widthAnchor;/);
  assert.match(paneSource, /createWidthScrollAnchor\(\{[\s\S]*getRoot:\s*\(\)\s*=>\s*messagesEl/);
  assert.match(paneSource, /consumeProgrammaticScroll:\s*node\s*=>\s*widthAnchor\.consumeProgrammaticScroll\(node\)/);
  assert.match(paneSource, /widthAnchor\.handleResize\(\)/);
  assert.match(shellSource, /preserveHostWidth:\s*change\s*=>\s*widthAnchor\.preserve\(change\)/);
  assert.match(shellSource, /beginHostWidthDrag:\s*\(\)\s*=>\s*widthAnchor\.beginDrag\(\)/);
  assert.match(shellSource, /endHostWidthDrag:\s*token\s*=>\s*widthAnchor\.endDrag\(token\)/);
  assert.match(toolsSource, /function resize\([^\n]*\)\s*\{\s*\/\/[^\n]*\n\s*return preserveHostWidth\(\(\)\s*=>\s*\{/);
  assert.match(toolsSource, /function syncLayout\([^)]*\)\s*\{[\s\S]*?preserveHostWidth\(\(\)\s*=>\s*\{/);
  assert.match(toolsSource, /beginHostWidthDrag\(\)/);
  assert.match(toolsSource, /endHostWidthDrag\([^)]*anchorToken\)/);

  // 实测原生 ESM createWidthScrollAnchor 的令牌化 beginDrag / endDrag 隔离语义
  const env = createDomEnv({ desktop: true });
  const loader = createHarnessModuleLoader({
    globals: {
      document: env.document,
      window: env.window,
      navigator: env.navigator,
      setTimeout: () => 1,
      clearTimeout: noop,
    },
    mocks: {
      "ui/clipboard.js": { copyText: async () => true },
      "ui/icons.js": { icon: env.icon },
      "ui/popup.js": { openPopup: noop, closePopup: noop, activePopup: null },
      "ui/tooltip.js": { composerTooltips: { update: noop } },
      "ui/menu-parts.js": { COMPACT_CONTEXT_MENU_MIN_WIDTH: 112 },
    },
  });
  const { createWidthScrollAnchor } = await loader.importModule("markdown.js");
  const root = { isConnected: true, clientWidth: 600, clientHeight: 400, scrollTop: 120, scrollHeight: 1200 };
  let captured = 0;
  let restored = 0;
  const anchor = createWidthScrollAnchor({
    getRoot: () => root,
    isFollowing: () => false,
    capture: () => ({ seq: ++captured }),
    restore: () => { restored += 1; },
  });
  const tokenA = anchor.beginDrag();
  const tokenB = anchor.beginDrag();
  assert.equal(captured, 1, "并发推栏/拖拽重叠时仅首个持有者捕获基准锚点");
  anchor.preserve(() => { root.clientWidth = 480; });
  assert.equal(restored, 1);
  anchor.endDrag(tokenA);
  anchor.endDrag(tokenB);
  anchor.dispose();
});


test("切会话冗余侧栏重绘收敛：审批、定时摘要、已读与侧边过滤无实质变化时不触发 renderSidebar，真实变化仍触发", async () => {
  const sidebarCalls = [];
  const env = createDomEnv({ desktop: true });
  const approvalsRoot = env.element("div");
  env.controls.set("#approval-area", approvalsRoot);

  let scheduledReply = { ok: true, revision: 0, summary: { count: 0, nextSendAtMs: null }, messages: [] };
  const threadA = { id: "thread-a", requests: [], hasUnreadTurn: false, scheduledMessageSummary: null, scheduledMessageRevision: -1 };
  const threadB = { id: "thread-b", requests: [], hasUnreadTurn: false, scheduledMessageSummary: null, scheduledMessageRevision: -1 };
  const mainState = {
    selectedId: "thread-a",
    creating: false,
    thread: threadA,
    historyInitialized: true,
    historyError: null,
    transcriptChecking: false,
    followMessages: true,
    messageVersion: 1,
    selectionVersion: 1,
  };
  const mainPane = {
    primaryMain: true,
    visible: true,
    disposed: false,
    get threadId() { return mainState.selectedId; },
    state: mainState,
    applyScheduledMessagesSummary(summary, revision, { threadId } = {}) {
      if (mainState.thread?.id === threadId) {
        mainState.thread.scheduledMessageSummary = summary;
        mainState.thread.scheduledMessageRevision = revision;
      }
    },
  };

  const loader = createHarnessModuleLoader({
    globals: {
      document: env.document,
      window: env.window,
      navigator: env.navigator,
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      setTimeout: () => 1,
      clearTimeout: noop,
    },
    mocks: {
      "ui/dom.js": {
        $: sel => env.controls.get(sel) || null,
        element: env.element,
        button: env.button,
      },
      "ui/button.js": { createButton: ({ label, onClick } = {}) => env.button(label || "", label || "", onClick) },
      "ui/dialog.js": { confirmAction: async () => true, createModalDialog: () => ({ open: noop, close: noop, dialog: env.element("dialog") }) },
      "ui/icons.js": { icon: env.icon },
      "ui/input.js": { createActionInput: () => ({ root: env.element("div"), input: env.element("input") }), createTextarea: () => env.element("textarea"), createTextInput: () => env.element("input") },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, renderPopup: noop, togglePopup: noop },
      "core/pane-registry.js": {
        getMainConversationPane: () => mainPane,
        getMainPaneRef: name => (name === "approvalArea" ? approvalsRoot : null),
        getMainPaneAttachments: () => null,
        notifySidePanesApprovalChanged: noop,
        readMainSessionState: () => mainState,
        isWorkspaceVisible: () => true,
      },
      "core/stores.js": {
        recoveryStore: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
      },
      "features/api.js": {
        api: async path => (path === "/api/read/scheduledMessages" ? structuredClone(scheduledReply) : { ok: true }),
        receiptResultState: () => "completed",
      },
      "features/approval-deck.js": {
        applyCompactApprovalDeck: noop,
        collectExistingApprovalCards: () => new Map(),
      },
      "features/approval-requests.js": {
        recoverQuestionReceipts: noop,
        submitAsyncQuestion: asyncNoop,
        submitBlockingRequest: asyncNoop,
      },
      "features/composer/composer-menus.js": { fitApprovalArea: noop },
      "features/composer/send-state.js": { pendingFeedbackReady: () => false },
      "features/messages/media.js": { resolvePendingFileReferencesInRoot: noop, setMarkdown: noop },
      "features/session/capabilities.js": {
        approvalsAllowed: () => true,
        backendConnected: () => true,
        isActiveThread: () => true,
        isAntigravity: () => false,
        isClaude: () => false,
        normalizeRelatedView: view => view,
        privateInputScope: s => s?.device?.id || null,
        threadActionReadOnly: () => false,
        threadReadOnly: () => false,
        validRelatedThreadId: id => typeof id === "string" && id.length > 0,
      },
      "features/sidebar/deletion-state.js": {
        threadDeleted: () => false,
        threadDeletionLocked: () => false,
      },
      "features/sidebar/read-state.js": {
        syncSideThreadUnread: noop,
        syncClientUnreadBadge: noop,
      },
      "features/shell-state.js": {
        sessionMenu: { markSideThreadRead: noop, close: noop, isOpen: () => false },
        sessionTools: null,
      },
      "features/session/side-panel.js": {
        activeWorkspaceSidePanel: () => false,
        syncSideThreadPresence: noop,
      },
      "features/composer/drafts.js": {
        clearDraft: noop,
        rememberDraft: noop,
        snapshotDraft: () => ({}),
      },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => noop,
        captureReceiptOwner: () => ({}),
        reportMutationError: noop,
      },
    },
  });

  const [
    stateMod,
    actionsMod,
    approvalsMod,
    scheduledMod,
    userContentMod,
    relatedMod,
    relatedStateMod,
    sidebarActionsMod,
    sidebarListStateMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/approvals.js"),
    loader.importModule("features/composer/scheduled-message.js"),
    loader.importModule("features/messages/user-content.js"),
    loader.importModule("features/session/related.js"),
    loader.importModule("features/session/related-state.js"),
    loader.importModule("features/sidebar/actions.js"),
    loader.importModule("features/sidebar/list-state.js"),
  ]);

  assert.equal(typeof sidebarActionsMod.filterSideThreadSidebar, "function");
  assert.equal(typeof sidebarListStateMod.markSidebarThreadReadLocally, "function");

  stateMod.setConnected(true);
  stateMod.setNativeConnectionVersion(1);
  stateMod.setSession({ device: { id: "dev-1", createdAtMs: 1 }, readOnly: false, capabilities: { scheduledMessages: true } });
  stateMod.setSidebar({
    recent: [{ id: "thread-a", hasUnreadTurn: false }, { id: "thread-b", hasUnreadTurn: false }],
    pinnedThreads: [],
    projects: [],
    recentPriorityIds: [],
    sideThreadIds: ["side-only"],
  });

  actionsMod.registerActions({
    renderSidebar: () => sidebarCalls.push(mainState.selectedId),
    updateComposer: noop,
    renderQueueArea: noop,
    mutate: async () => ({ ok: true }),
    closeComposerMenus: noop,
    loadSidebar: asyncNoop,
  });

  // 1) renderApprovals：首次无签名初始化触发一次；切到另一个无待审会话时不触发冗余侧栏刷新；有审批请求变化时立即触发。
  approvalsMod.renderApprovals();
  assert.equal(sidebarCalls.length, 1, "首次 renderApprovals 应同步一次侧栏");
  sidebarCalls.length = 0;
  mainState.selectedId = "thread-b";
  mainState.thread = threadB;
  approvalsMod.renderApprovals();
  assert.equal(sidebarCalls.length, 0, "在两个无审批会话间切换不得冗余触发 renderSidebar");
  threadB.requests = [{ id: "req-1", method: "item/commandExecution/requestApproval", params: { command: "ls" } }];
  approvalsMod.renderApprovals();
  assert.equal(sidebarCalls.length, 1, "出现待处理审批请求时应触发 renderSidebar");
  threadB.requests = [];
  sidebarCalls.length = 0;
  approvalsMod.renderApprovals();
  assert.equal(sidebarCalls.length, 1, "审批请求清空时应触发 renderSidebar");

  // 2) reloadScheduledMessages：空摘要与本地 null 等价时不触发 renderSidebar；摘要实际变化时触发，再次同值不触发。
  sidebarCalls.length = 0;
  await scheduledMod.reloadScheduledMessages("thread-b");
  assert.equal(sidebarCalls.length, 0, "空定时摘要 revision 0→0 不得触发冗余 renderSidebar");
  scheduledReply = { ok: true, revision: 1, summary: { count: 1, nextSendAtMs: Date.now() + 60_000 }, messages: [{ id: "sm-1" }] };
  await scheduledMod.reloadScheduledMessages("thread-b");
  assert.equal(sidebarCalls.length, 1, "定时摘要变为 count=1 时应触发 renderSidebar");
  sidebarCalls.length = 0;
  await scheduledMod.reloadScheduledMessages("thread-b");
  assert.equal(sidebarCalls.length, 0, "相同定时摘要重复读取不得触发 renderSidebar");

  // 3) markVisibleThreadRead：已读会话不触发 renderSidebar，真正存在未读标记时才触发。
  sidebarCalls.length = 0;
  await userContentMod.markVisibleThreadRead("thread-b");
  assert.equal(sidebarCalls.length, 0, "切入已读会话不得触发冗余 renderSidebar");
  stateMod.sidebar.recent[1].hasUnreadTurn = true;
  await userContentMod.markVisibleThreadRead("thread-b");
  assert.equal(sidebarCalls.length, 1, "切入未读会话应立即触发 renderSidebar 清除蓝点");

  // 4) adoptRelatedMenu：侧栏中无侧边会话需过滤时不触发 renderSidebar，发现侧边残留时触发。
  sidebarCalls.length = 0;
  relatedMod.adoptRelatedMenu({ threadId: "thread-b", subagents: [], completedSubagents: [], sideThreads: [{ id: "side-1", title: "侧边" }] });
  assert.equal(sidebarCalls.length, 0, "侧栏无待过滤侧边行时不得触发冗余 renderSidebar");
  stateMod.sidebar.recent.push({ id: "side-1", title: "侧边" });
  relatedMod.adoptRelatedMenu({ threadId: "thread-b", subagents: [], completedSubagents: [], sideThreads: [{ id: "side-1", title: "侧边" }] });
  assert.equal(sidebarCalls.length, 1, "侧栏存在应隐藏的侧边行时应触发 renderSidebar");
});


test("侧栏原位节点复用：切换选中会话与后台刷新不重建 .thread-row 与 .row-menu-button，不重复绑定菜单事件", async () => {
  let bindCalls = 0;
  const h = await createSidebarHarness({
    onBindRowMenu: () => { bindCalls += 1; },
  });
  const now = Date.now();
  const t1 = { id: "t1", title: "会话一", backend: "codex", instanceId: "codex:local", projectId: "p1", createdAt: now - 5000, updatedAt: now - 1000 };
  const t2 = { id: "t2", title: "会话二", backend: "codex", instanceId: "codex:local", projectId: "p1", createdAt: now - 4000, updatedAt: now - 2000 };
  const p1 = { id: "p1", name: "项目一", cwd: "E:/repo", pinned: false, threads: [t1, t2] };
  h.stateMod.setSidebar({
    recent: [t1, t2],
    pinnedThreads: [],
    projects: [p1],
    recentPriorityIds: [],
    recentPriorityClearableIds: [],
    preferences: { mode: "project", chats: "updated_at", pinned: "manual", projects: "manual" },
  });

  h.listMod.renderSidebar();
  const row1 = h.root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t1");
  const row2 = h.root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t2");
  const menu1 = row1.querySelector(".row-menu-button");
  const menu2 = row2.querySelector(".row-menu-button");
  const projectHeader = h.root.querySelector(".project-header");
  const initialBinds = bindCalls;
  assert.equal(h.root.replaceCount, 0, "完整 DOM diff 下侧栏根容器不得调用 replaceChildren");
  assert.equal(row1.classList.contains("selected"), true);
  assert.equal(row2.classList.contains("selected"), false);

  // 连续切换选中会话并更新标题/未读态：所有行与“…”更多按钮必须保持原 DOM 节点且从未卸载。
  for (const nextId of ["t2", "t1", "t2"]) {
    h.mainState.selectedId = nextId;
    h.mainState.thread = { id: nextId };
    t1.title = nextId === "t2" ? "会话一（已改名）" : "会话一";
    t1.hasUnreadTurn = nextId === "t2";
    h.listMod.renderSidebar();
  }
  assert.equal(h.root.replaceCount, 0, "切会话与更新期间不得调用 root.replaceChildren");
  assert.equal(h.root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t1"), row1);
  assert.equal(h.root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t2"), row2);
  assert.equal(row1.querySelector(".row-menu-button"), menu1, "t1 的“…”按钮须保持同一 DOM 节点");
  assert.equal(row2.querySelector(".row-menu-button"), menu2, "t2 的“…”按钮须保持同一 DOM 节点");
  assert.equal(h.root.querySelector(".project-header"), projectHeader, "项目头须保持同一 DOM 节点");
  assert.equal(row1.detachCount, 0);
  assert.equal(row2.detachCount, 0);
  assert.equal(menu1.detachCount, 0);
  assert.equal(menu2.detachCount, 0);
  assert.equal(bindCalls, initialBinds, "原位复用行和项目头时不得重复绑定右键/长按事件");
  assert.equal(row1.classList.contains("selected"), false);
  assert.equal(row2.classList.contains("selected"), true);
  assert.equal(row1.querySelector(".thread-label").textContent, "会话一（已改名）");
  assert.equal(row1.querySelector(".thread-state").classList.contains("unread"), true);
});


test("通用弹层 skipUnchanged 与模型按钮签名守卫：无变化刷新原位保留按钮节点并更新回调与 tooltip", async () => {
  const h = await createPopupHarness();
  const invoked = [];
  h.trigger.menuOptions = [
    { value: "one", label: "定时发送", description: "未设置", action: () => invoked.push("v1") },
    { value: "two", label: "压缩", action: () => invoked.push("compact-v1") },
  ];
  h.popupMod.openPopup(h.trigger);
  const popup = h.popupMod.activePopup;
  const firstBtn = popup.list.querySelectorAll("button")[0];
  let listReplaces = 0;
  const origReplace = popup.list.replaceChildren.bind(popup.list);
  popup.list.replaceChildren = (...args) => { listReplaces += 1; return origReplace(...args); };

  // 仅更新动作闭包、文案/状态不变时，skipUnchanged 跳过整表重建并保留按钮节点，点击执行新版回调。
  h.trigger.menuOptions = [
    { value: "one", label: "定时发送", description: "未设置", action: () => invoked.push("v2") },
    { value: "two", label: "压缩", action: () => invoked.push("compact-v2") },
  ];
  h.popupMod.renderPopup({ skipUnchanged: true });
  assert.equal(listReplaces, 0, "选项内容签名未变时 skipUnchanged 不得重建弹层按钮");
  assert.equal(popup.list.querySelectorAll("button")[0], firstBtn, "按钮须保持同一 DOM 节点");
  firstBtn.click();
  assert.deepEqual(invoked, ["v2"], "复用按钮后应执行最新 action 回调而非旧闭包");

  // 重新打开并真正变更说明文字时，skipUnchanged 必须重建反映最新文案。
  h.popupMod.openPopup(h.trigger);
  const popup2 = h.popupMod.activePopup;
  let listReplaces2 = 0;
  const origReplace2 = popup2.list.replaceChildren.bind(popup2.list);
  popup2.list.replaceChildren = (...args) => { listReplaces2 += 1; return origReplace2(...args); };
  h.trigger.menuOptions = [
    { value: "one", label: "定时发送", description: "今天 18:00", action: () => invoked.push("v3") },
    { value: "two", label: "压缩", action: () => invoked.push("compact-v3") },
  ];
  h.popupMod.renderPopup({ skipUnchanged: true });
  assert.equal(listReplaces2, 1, "文案变化后应重建弹层列表");
  const deepText = node => [node.textContent || "", ...(node.children || []).map(deepText)].join(" ");
  assert.match(deepText(popup2.list.querySelectorAll("button")[0]), /今天 18:00/);

  // 核对 session-menu-controller.js / composer-view-model.js 中“＋”弹层后台刷新与 modelBtn 签名守卫及 tooltip 同步契约。
  const [menuControllerSource, sessionComposerSource] = await Promise.all([
    readHarnessAsset("features/composer/session-menu-controller.js"),
    readHarnessAsset("features/composer/composer-view-model.js"),
  ]);
  assert.match(menuControllerSource, /renderPopup\(\{\s*skipUnchanged:\s*true\s*\}\)/);
  assert.match(sessionComposerSource, /modelBtn\.dataset\?\.modelViewSig\s*!==\s*snap\.modelViewSig/);
  assert.match(sessionComposerSource, /composerTooltips\?\.update\?\.\(modelBtn,\s*snap\.modelTitle\)/);
});


test("会话菜单原位 DOM diff：支持完整节点操作时跨断点、子智能体变化与后台任务增删不卸载固定工具与未变任务按钮", async () => {
  const env = createDomEnv({ desktop: true, winWidth: 1280, winHeight: 800 });
  let mobile = false;
  let tickNow = 1_000_000;
  const openedTasks = [];
  let loadReply = { ok: true, threadId: "thread-1", subagentsComplete: true, subagents: [], completedSubagentCount: 0, sideThreads: [] };
  let bgItems = [{ id: "task-a", name: "构建 A", icon: "terminal", elapsedMs: 1000 }];
  const trigger = env.element("button");
  trigger._rect = { left: 800, top: 10, right: 836, bottom: 46, width: 36, height: 36 };

  class FakeDate extends Date {
    static now() { return tickNow; }
  }

  const loader = createHarnessModuleLoader({
    globals: {
      Date: FakeDate,
      document: env.document,
      window: env.window,
      navigator: env.navigator,
      matchMedia: () => ({ matches: mobile, addEventListener() {}, removeEventListener() {} }),
      setInterval: () => 1,
      clearInterval: noop,
      setTimeout: () => 1,
      clearTimeout: noop,
    },
    mocks: {
      "platform.js": { isAndroidContainer: () => false },
      "ui/position.js": { menuHorizontalLeft: () => 0 },
      "ui/icons.js": { icon: name => Object.assign(env.element("span"), { iconName: name }) },
      "format.js": { formatDurationMs: () => "1s" },
      "session-status.js": {
        normalizeSessionStatus: () => null,
        sessionStatusPresentation: () => ({ state: "idle", label: "" }),
      },
      "background-tasks.js": {
        backgroundTaskCount: items => items.length || null,
        normalizeBackgroundTasks: items => items || [],
        updateSessionMenuAria: noop,
      },
    },
  });

  const { mountSessionMenu } = await loader.importModule("session-menu.js");
  const api = mountSessionMenu({
    trigger,
    getContext: () => ({
      deviceId: "dev", cacheScope: "scope", threadId: "thread-1", connected: true,
      subagentsEnabled: true, sideThreadsEnabled: false, relatedScope: "dev:1",
    }),
    getBackgroundTasks: () => ({ scope: "dev:thread-1", connected: true, items: bgItems, summary: "" }),
    load: async () => structuredClone(loadReply),
    openChanges() {}, openFiles() {}, openBrowser() {},
    openTask: item => openedTasks.push(item),
  });
  registerCleanup(() => api.dispose());

  await api.open();
  const menuNode = env.body.children[0].children[0];
  const toolsGroup = menuNode.children[0];
  const changesBtn = toolsGroup.children[0];
  const filesBtn = toolsGroup.children[1];
  const taskABtn = menuNode.querySelector(".session-related-menu-background-list").children[0];
  const replacesAfterOpen = menuNode.replaceCount;

  // 1) 跨断点切到手机端再切回 PC：browser 按钮动态增删，但 changes/files 与 toolsGroup 不卸载。
  mobile = true;
  env.window.dispatch("resize");
  assert.equal(toolsGroup.children.length, 3);
  mobile = false;
  env.window.dispatch("resize");
  assert.equal(toolsGroup.children.length, 2);

  // 2) 子智能体变化触发菜单重绘，且后台任务新增 task-b 并改名 task-a 再移除 task-b。
  loadReply = {
    ok: true, threadId: "thread-1", subagentsComplete: true,
    subagents: [{ id: "sub-1", name: "研究助手", status: "active", elapsedMs: 2000 }],
    completedSubagentCount: 0, sideThreads: [],
  };
  tickNow += 3000;
  await api.refresh({ background: true });
  bgItems = [
    { id: "task-a", name: "构建 A（阶段 2）", icon: "terminal", elapsedMs: 4000 },
    { id: "task-b", name: "测试 B", icon: "terminal", elapsedMs: 500 },
  ];
  api.updateContext();
  bgItems = [{ id: "task-a", name: "构建 A（阶段 3）", icon: "terminal", elapsedMs: 6000 }];
  api.updateContext();

  assert.equal(menuNode.replaceCount, replacesAfterOpen, "所有局部更新均不应触发 menuNode.replaceChildren");
  assert.equal(menuNode.children[0], toolsGroup);
  assert.equal(toolsGroup.children[0], changesBtn);
  assert.equal(toolsGroup.children[1], filesBtn);
  assert.equal(toolsGroup.detachCount, 0);
  assert.equal(changesBtn.detachCount, 0);
  assert.equal(filesBtn.detachCount, 0);
  const bgList = menuNode.querySelector(".session-related-menu-background-list");
  assert.equal(bgList.children.length, 1);
  assert.equal(bgList.children[0], taskABtn, "未结束的后台任务按钮须原位复用");
  assert.equal(taskABtn.detachCount, 0);
  taskABtn.dispatch("click");
  assert.deepEqual(JSON.parse(JSON.stringify(openedTasks)), [{ id: "task-a", name: "构建 A（阶段 3）" }], "复用后台任务按钮应读取最新任务数据");
  api.dispose();
});


test("文件树、变更列表与远程设备列表原位复用防闪烁：目录同内容不重绘、后台轮询不禁用刷新按钮且撤销按钮保持原位", async () => {
  const sessionFilesSrc = await readHarnessAsset("session-files.js");
  // 1) session-files.js：同内容全新 JSON 跳过重建；展开目录原位复用根项兄弟节点。
  {
    const env = createDomEnv({ desktop: true });
    const workspace = env.element("div", "workspace");
    const trigger = env.element("button");
    env.body.append(workspace, trigger);
    const rev1 = "a".repeat(64);
    const rev2 = "b".repeat(64);
    const revSrc = "c".repeat(64);
    let rootRev = rev1;
    const rootFiles = [
      { name: "src", path: "src", kind: "directory" },
      { name: "README.md", path: "README.md", kind: "file", size: 512 },
    ];
    const srcChildren = [{ name: "main.js", path: "src/main.js", kind: "file", size: 256 }];

    const loader = createHarnessModuleLoader({
      globals: {
        document: env.document,
        window: env.window,
        history: env.window.history,
        location: env.window.location,
        navigator: env.navigator,
        matchMedia: env.window.matchMedia,
        requestAnimationFrame: env.window.requestAnimationFrame,
        cancelAnimationFrame: env.window.cancelAnimationFrame,
        setTimeout: () => 1,
        clearTimeout: noop,
        HTMLElement: DomNode,
      },
      mocks: {
        "channels.js": {
          measurementsExcludingOrigin: () => undefined,
          requestReadOverWs: async () => null,
          requestRemote: async () => ({}),
        },
        "markdown.js": {
          bindLocalFileReferences: noop,
          markdown: () => env.element("div"),
          releaseMermaidBlocks: noop,
          renderMermaidBlocks: noop,
          withStableMessageLayout: (_body, change) => change(),
        },
        "attachments.js": { safeInlineImageSource: () => "" },
        "ui/button.js": {
          createButton: ({ label, ariaLabel, className, onClick } = {}) => env.button(label || "", ariaLabel || label || "", onClick, className || ""),
        },
        "ui/input.js": {
          createSearchInput: ({ placeholder = "" } = {}) => {
            const rootEl = env.element("div", "ui-search-input");
            const input = env.element("input");
            const clearButton = env.element("button");
            input.placeholder = placeholder;
            rootEl.append(input, clearButton);
            return { root: rootEl, wrap: rootEl, input, clearButton, clear() { input.value = ""; }, sync: noop, focus() {}, dispose: noop };
          },
        },
        "ui/icons.js": { icon: env.icon },
        "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
        "ui/popup.js": { activePopup: null, cancelPendingPopup: noop, closePopup: noop, pendingPopup: null },
        "file-preview.js": {
          validFileWindow: () => false,
          renderTextWindow: () => env.element("div"),
          virtualSource: () => ({ dispose: noop }),
          validResource: () => false,
          mountFileMedia: () => noop,
          mountPicture: () => noop,
          mountPdf: () => noop,
          validFormat: () => false,
          mountFormat: () => noop,
          validDocx: () => false,
          mountDocx: () => noop,
          formatLabel: () => "",
        },
      },
    });

    const { mountSessionFiles } = await loader.importModule("session-files.js");
    const request = async (_endpoint, init, handler) => {
      const body = JSON.parse(init.body);
      const payload = body.path === "src"
        ? { ok: true, root: "E:/repo", path: "src", revision: revSrc, truncated: false, files: structuredClone(srcChildren) }
        : { ok: true, root: "E:/repo", path: "", revision: rootRev, truncated: false, files: structuredClone(rootFiles) };
      return handler({ ok: true, status: 200, json: async () => payload });
    };
    const filesApi = mountSessionFiles({
      workspace,
      trigger,
      getContext: () => ({ deviceId: "dev", threadId: "t1", connected: true }),
      embedded: { id: "emb-files", onClose: noop, onOpenFile: noop },
      request,
    });
    registerCleanup(() => filesApi.dispose());

    await filesApi.open();
    const list = workspace.querySelector(".session-tools-file-list");
    assert.ok(list, "应渲染文件树列表容器");
    const dirBtn = list.children[0];
    const readmeBtn = list.children[1];
    const replacesAfterOpen = list.replaceCount;
    assert.equal(dirBtn.dataset.path, "src");
    assert.equal(readmeBtn.dataset.path, "README.md");

    // 再次加载全新 revision 但同内容列表：不触发 replaceChildren，按钮完全复用且不卸载。
    rootRev = rev2;
    await filesApi.open();
    assert.equal(list.replaceCount, replacesAfterOpen, "同内容全新 JSON 重读不得触发 list.replaceChildren");
    assert.equal(list.children[0], dirBtn);
    assert.equal(list.children[1], readmeBtn);
    assert.equal(dirBtn.detachCount, 0);
    assert.equal(readmeBtn.detachCount, 0);

    // 展开 src 目录：不触发 replaceChildren，仅在 src 下方插入 src/main.js，README.md 保持原 DOM 节点不卸载。
    dirBtn.click();
    await settle();
    assert.equal(list.replaceCount, replacesAfterOpen, "展开目录原位插入子项不得触发 list.replaceChildren");
    assert.equal(list.children.length, 3);
    assert.equal(list.children[0], dirBtn);
    assert.equal(list.children[1].dataset.path, "src/main.js");
    assert.equal(list.children[2], readmeBtn, "展开其他目录时兄弟文件按钮须保持原节点");
    assert.equal(readmeBtn.detachCount, 0);
    assert.match(sessionFilesSrc, /nextSignature\s*!==\s*listDataSignature/, "openDirectory 按内容签名判变");
    filesApi.dispose();
  }

  // 2) session-tools.js：后台轮询 refreshLive 不禁用刷新按钮，手动刷新才禁用；renderFiles 原位复用未变文件按钮。
  {
    const env = createDomEnv({ desktop: true });
    const workspace = env.element("div", "workspace");
    const trigger = env.element("button");
    env.body.append(workspace, trigger);
    const liveTimers = new Map();
    let timerSeq = 1;
    const busyStates = [];
    const openedChanges = [];
    const rev1 = "1".repeat(64);
    const rev2 = "2".repeat(64);
    let currentRevision = rev1;
    let currentFiles = [{ path: "src/a.js", status: "M", section: "unstaged" }];
    let recordBusyDuringRequest = false;
    let refreshListButton = null;
    let refreshDetailButton = null;

    const loader = createHarnessModuleLoader({
      globals: {
        document: env.document,
        window: env.window,
        history: env.window.history,
        location: env.window.location,
        navigator: env.navigator,
        localStorage: createMemoryStorage(),
        matchMedia: env.window.matchMedia,
        requestAnimationFrame: env.window.requestAnimationFrame,
        cancelAnimationFrame: env.window.cancelAnimationFrame,
        setTimeout: (fn, delay) => { const id = timerSeq++; liveTimers.set(id, { fn, delay }); return id; },
        clearTimeout: id => { liveTimers.delete(id); },
        HTMLElement: DomNode,
      },
      mocks: {
        "channels.js": {
          measurementsExcludingOrigin: () => undefined,
          requestReadOverWs: async () => null,
          requestRemote: async () => ({}),
        },
        "platform.js": { isAndroidContainer: () => false },
        "attachments.js": { safeInlineImageSource: () => "" },
        "ui/button.js": {
          createButton: ({ label, ariaLabel, className, onClick } = {}) => env.button(label || "", ariaLabel || label || "", onClick, className || ""),
        },
        "ui/input.js": {
          createSearchInput: () => {
            const rootEl = env.element("div", "ui-search-input");
            const input = env.element("input");
            const clearButton = env.element("button");
            rootEl.append(input, clearButton);
            return { root: rootEl, wrap: rootEl, input, clearButton, clear() { input.value = ""; }, sync: noop, focus() {}, dispose: noop };
          },
        },
        "ui/icons.js": { icon: env.icon },
        "ui/file-icons.js": { applyWorkspaceFileIcon: noop },
        "ui/datetime.js": { activeDateTimePicker: null },
        "ui/popup.js": { activePopup: null, cancelPendingPopup: noop, closePopup: noop, openPopup: noop, pendingPopup: null },
        "ui/motion.js": { MOTION_ENTER_FALLBACK_MS: 280, MOTION_EXIT_FALLBACK_MS: 205, canAnimateMotion: () => false, waitForMotionEnd: () => ({ cancel: noop }) },
        "session-status.js": { normalizeSessionStatus: () => null, sessionStatusPresentation: () => ({ state: "idle", label: "" }) },
        "background-tasks.js": { backgroundTaskCount: () => null, normalizeBackgroundTasks: () => [] },
        "format.js": { formatDurationMs: () => "1s" },
      },
    });

    const { mountSessionTools } = await loader.importModule("session-tools.js");
    const request = async (endpoint, init, handler) => {
      const payload = JSON.parse(init.body);
      if (endpoint === "/api/workspace/changes") {
        if (recordBusyDuringRequest && refreshListButton && refreshDetailButton) {
          busyStates.push({ listDisabled: refreshListButton.disabled, detailDisabled: refreshDetailButton.disabled });
        }
        return handler({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            root: "E:/repo",
            revision: currentRevision,
            truncated: false,
            watchId: "w-1",
            watchIntervalMs: 5000,
            files: structuredClone(currentFiles),
          }),
        });
      }
      if (endpoint === "/api/workspace/change") {
        openedChanges.push(payload);
        return handler({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            root: "E:/repo",
            revision: currentRevision,
            path: payload.path,
            section: payload.section,
            kind: "text",
            truncated: false,
            diff: "@@ -1 +1 @@\n-old\n+new\n",
          }),
        });
      }
      return handler({ ok: true, status: 200, json: async () => ({ ok: true }) });
    };

    const toolsApi = mountSessionTools({
      workspace,
      trigger,
      getContext: () => ({
        deviceId: "dev",
        cacheScope: "scope",
        threadId: "t1",
        connected: true,
        workspaceChangesLive: true,
      }),
      request,
    });
    registerCleanup(() => toolsApi.dispose());

    toolsApi.open("changes");
    for (const [id, entry] of [...liveTimers]) {
      liveTimers.delete(id);
      entry.fn();
    }
    await settle();
    await settle();
    const refreshButtons = workspace.querySelectorAll(".session-tools-refresh");
    assert.ok(refreshButtons.length >= 2, "变更视图应包含列表和详情刷新按钮");
    [refreshListButton, refreshDetailButton] = refreshButtons;

    const findChangeBtn = path => workspace.querySelectorAll(".session-tools-file").find(b => b.dataset.path === path || b.title?.includes(path) || b.textContent.includes("a.js"));
    const btnA = findChangeBtn("src/a.js");
    assert.ok(btnA, "首次渲染应创建 src/a.js 变更按钮");

    // 后台自动轮询：请求期间两个刷新按钮均不得被禁用，且 revision 更新为 rev2 时未变文件按钮原位复用。
    recordBusyDuringRequest = true;
    currentRevision = rev2;
    currentFiles = [
      { path: "src/a.js", status: "R", section: "unstaged", oldPath: "src/a-old.js" },
      { path: "src/b.js", status: "A", section: "unstaged" },
    ];
    toolsApi.workspaceChanged("w-1");
    for (const [id, entry] of [...liveTimers]) {
      liveTimers.delete(id);
      entry.fn();
    }
    await settle();
    await settle();
    assert.deepEqual(busyStates[0], { listDisabled: false, detailDisabled: false }, "后台轮询不得禁用刷新按钮");
    assert.equal(findChangeBtn("src/a.js"), btnA, "未变化文件的按钮在 revision 更新后须原位复用");
    assert.equal(btnA.detachCount, 0);

    // 用户手动点击刷新：请求期间禁用，结束后恢复。
    refreshListButton.click();
    for (const [id, entry] of [...liveTimers]) {
      liveTimers.delete(id);
      entry.fn();
    }
    await settle();
    await settle();
    assert.deepEqual(busyStates[1], { listDisabled: true, detailDisabled: true }, "手动刷新期间应禁用刷新按钮");
    assert.equal(refreshListButton.disabled, false);
    assert.equal(refreshDetailButton.disabled, false);

    // 点击复用按钮：读取最新 _changeFile 数据（rev2 / oldPath / status）。
    assert.equal(btnA._changeFile?.oldPath, "src/a-old.js", "复用按钮须同步最新 _changeFile 数据");
    assert.equal(btnA._changeFile?.status, "R", "复用按钮须同步最新文件状态");
    btnA.click();
    await settle();
    await settle();
    assert.equal(openedChanges.at(-1)?.path, "src/a.js");
    assert.equal(openedChanges.at(-1)?.section, "unstaged");
    toolsApi.dispose();
  }

  // 3) remote-access.js：设备列表多次轮询原位复用设备行与撤销按钮并同步最新设备对象。
  {
    const env = createDomEnv({ desktop: true });
    const pageRoot = env.element("section");
    env.body.append(pageRoot);
    const intervals = new Map();
    let intervalSeq = 1;
    const setIntervalStub = (fn, delay) => { const id = intervalSeq++; intervals.set(id, { fn, delay }); return id; };
    const clearIntervalStub = id => { intervals.delete(id); };
    env.window.setInterval = setIntervalStub;
    env.window.clearInterval = clearIntervalStub;
    env.window.setTimeout = () => 1;
    env.window.clearTimeout = noop;
    const revoked = [];
    let currentDevices = [
      { id: "d1", name: "手机 A", expiresAtMs: 1000, lastSeenAtMs: 100 },
      { id: "d2", name: "平板 B", expiresAtMs: 1000, lastSeenAtMs: 200 },
    ];

    const loader = createHarnessModuleLoader({
      globals: {
        document: env.document,
        window: env.window,
        history: env.window.history,
        location: env.window.location,
        navigator: env.navigator,
        setInterval: setIntervalStub,
        clearInterval: clearIntervalStub,
        setTimeout: () => 1,
        clearTimeout: noop,
      },
      mocks: {
        "ui/dom.js": { element: env.element, button: env.button },
        "ui/button.js": {
          createButton: ({ label, accessibleLabel, className, disabled, onClick } = {}) => {
            const b = env.button(label || "", accessibleLabel || label || "", onClick, className || "");
            b.disabled = Boolean(disabled);
            return b;
          },
          setButtonLabel: (b, label) => { if (b) b.textContent = label; },
          setButtonLoading: noop,
        },
        "ui/clipboard.js": { copyText: async () => true },
        "ui/dialog.js": { confirmAction: async () => true },
        "ui/icons.js": { icon: env.icon },
        "ui/input.js": {
          createActionInput: () => {
            const rootEl = env.element("div");
            const input = env.element("input");
            const toggleBtn = env.element("button");
            rootEl.append(input, toggleBtn);
            return { root: rootEl, input, setVisible: noop, setDisabled: noop, setValue(v) { input.value = String(v ?? ""); } };
          },
          createTextInput: () => env.element("input"),
        },
        "ui/notice.js": { notice: noop },
        "ui/switch.js": { createSwitch: () => env.element("button"), setSwitchState: noop },
        "format.js": { formatDateTime: ms => `T${ms}`, formatTimeOnly: ms => `T${ms}` },
        "features/api.js": {
          api: async (path, payload) => {
            if (path.endsWith("/credentials")) {
              return { status: "ok", loginLocked: false, key: "", ngrokTokenConfigured: false, frpToken: "" };
            }
            if (path.endsWith("/status")) {
              return {
                status: "ok",
                settings: { enabled: true, primary: "frp", readOnly: false },
                devices: structuredClone(currentDevices),
              };
            }
            if (path.endsWith("/revoke")) {
              revoked.push(payload);
              return { status: "ok", devices: [] };
            }
            return { status: "ok" };
          },
        },
      },
    });

    const { mountRemoteAccessPage } = await loader.importModule("features/remote-access.js");
    const disposeRemote = mountRemoteAccessPage(pageRoot);
    registerCleanup(() => disposeRemote());
    await settle();
    await settle();

    const devicesList = pageRoot.querySelector(".remote-access-devices");
    assert.ok(devicesList, "应渲染已授权设备列表容器");
    const rowD1 = devicesList.children[0];
    const revokeD1 = rowD1.children[2];
    const initialReplaces = devicesList.replaceCount;
    assert.equal(devicesList.children.length, 2);

    // 轮询更新 d1 名称/时间并移除 d2：d1 行与撤销按钮保持同一 DOM 节点、不卸载，点击撤销传最新设备对象。
    currentDevices = [{ id: "d1", name: "手机 A（新）", expiresAtMs: 1000, lastSeenAtMs: 999 }];
    for (const entry of [...intervals.values()]) entry.fn();
    await settle();
    await settle();
    assert.equal(devicesList.replaceCount, initialReplaces, "轮询期间 devicesList 不得整表 replaceChildren");
    assert.equal(devicesList.children.length, 1);
    assert.equal(devicesList.children[0], rowD1);
    assert.equal(rowD1.children[2], revokeD1, "已授权设备的撤销按钮在轮询期间须原位复用");
    assert.equal(rowD1.detachCount, 0);
    assert.equal(revokeD1.detachCount, 0);
    assert.equal(revokeD1.getAttribute("aria-label"), "撤销 手机 A（新） 授权");
    revokeD1.click();
    await settle();
    assert.equal(revoked[0]?.deviceId ?? revoked[0]?.id, "d1");
    disposeRemote();
  }
});


test("只读会话侧栏“…”禁用态对齐与二级子菜单原位同步：仅设备只读或离线禁用，单会话局部只读不连坐全侧栏", async () => {
  // 1) 侧栏 .row-menu-button 的禁用态须与 shell.js 一致：单会话局部只读（如子智能体/缺失/外部占用）保留侧栏行菜单可用，
  // 仅设备级 session.readOnly === true 或离线时禁用，避免与 updateComposer 交替翻转闪烁。
  const h = await createSidebarHarness();
  const now = Date.now();
  const t1 = { id: "t1", title: "会话一", backend: "codex", instanceId: "codex:local", projectId: "p1", updatedAt: now };
  h.stateMod.setSidebar({
    recent: [t1],
    pinnedThreads: [],
    projects: [{ id: "p1", name: "项目一", cwd: "E:/repo", threads: [t1] }],
    recentPriorityIds: [],
    recentPriorityClearableIds: [],
    preferences: { mode: "recent", chats: "updated_at", pinned: "manual", projects: "manual" },
  });
  h.setThreadReadOnly(() => true);
  h.stateMod.setConnected(true);
  h.stateMod.session.readOnly = false;
  h.listMod.renderSidebar();
  const rowMenuBtn = h.root.querySelector(".row-menu-button");
  assert.ok(rowMenuBtn, "存在侧栏行菜单按钮");
  assert.equal(rowMenuBtn.disabled, false, "设备可写且在线时，即便主面板处于局部只读会话也不应连坐禁用全侧栏行菜单");

  h.stateMod.session.readOnly = true;
  h.listMod.renderSidebar();
  assert.equal(h.root.querySelector(".row-menu-button"), null, "设备级只读时隐藏侧栏行菜单");

  h.stateMod.session.readOnly = false;
  h.stateMod.setConnected(false);
  h.listMod.renderSidebar();
  assert.equal(h.root.querySelector(".row-menu-button")?.disabled, true, "全局离线时直接禁用侧栏行菜单");

  // 2) 通用弹层 skipUnchanged：父项未变时保持父按钮与子按钮原位并更新子按钮回调；静态子菜单内容变化时自动刷新子菜单。
  const ph = await createPopupHarness();
  const calls = [];
  ph.trigger.menuOptions = [{
    value: "copy", label: "复制", submenuKey: "copy-key",
    submenu: [{ value: "id", label: "复制会话 ID", action: () => calls.push("sub-v1") }],
  }];
  ph.popupMod.openPopup(ph.trigger);
  const popup = ph.popupMod.activePopup;
  const parentBtn = popup.list.querySelector("button");
  popup.node.onkeydown({ target: parentBtn, key: "ArrowRight", preventDefault() {}, stopPropagation() {} });
  const submenu = popup.submenu;
  const subBtn = submenu.list.querySelector("button");
  let parentReplaces = 0, subReplaces = 0;
  const origParentReplace = popup.list.replaceChildren.bind(popup.list);
  const origSubReplace = submenu.list.replaceChildren.bind(submenu.list);
  popup.list.replaceChildren = (...a) => { parentReplaces += 1; return origParentReplace(...a); };
  submenu.list.replaceChildren = (...a) => { subReplaces += 1; return origSubReplace(...a); };

  // 同文案、换新回调闭包：父子按钮均原位保留不重建，点击子按钮执行新版回调。
  ph.trigger.menuOptions = [{
    value: "copy", label: "复制", submenuKey: "copy-key",
    submenu: [{ value: "id", label: "复制会话 ID", action: () => calls.push("sub-v2") }],
  }];
  ph.popupMod.renderPopup({ skipUnchanged: true });
  assert.equal(parentReplaces, 0, "父项未变时不重建父菜单");
  assert.equal(subReplaces, 0, "静态子菜单内容未变时不重建子菜单");
  assert.equal(popup.list.querySelector("button"), parentBtn);
  assert.equal(submenu.list.querySelector("button"), subBtn);

  // 子菜单文案实际变化时：父菜单仍不重建，但已展开的二级子菜单必须刷新反映最新项。
  ph.trigger.menuOptions = [{
    value: "copy", label: "复制", submenuKey: "copy-key",
    submenu: [
      { value: "id", label: "复制会话 ID（新版）", action: () => calls.push("sub-v3") },
      { value: "cwd", label: "复制工作目录", action: () => calls.push("cwd") },
    ],
  }];
  ph.popupMod.renderPopup({ skipUnchanged: true });
  assert.equal(parentReplaces, 0, "子菜单变化时父项本身仍保持原位不闪烁");
  assert.equal(subReplaces, 1, "静态子菜单内容变化时必须刷新已展开子菜单");
  assert.equal(submenu.list.querySelectorAll("button").length, 2);
  submenu.list.querySelectorAll("button")[0].click();
  assert.deepEqual(calls, ["sub-v3"]);
});


test("流式与后台重读边界防闪烁：定时消息保菜单原位更新、任务清单/子智能体/模型标签无变化不重建、定时任务后台静默原位刷新", async () => {
  // 1) renderScheduledMessages：后台重读返回同内容新数组不关菜单也不重建行/按钮，状态更新时原位复用按钮。
  {
    const env = createDomEnv({ desktop: true });
    const scheduledRoot = env.element("div");
    env.body.append(scheduledRoot);
    const editedPayloads = [];
    let replyMessages = [{ id: "m1", threadId: "t1", status: "scheduled", sendAtMs: 1700000000000, updatedAtMs: 1001, prompt: "早安", canCancel: true, canEdit: true }];

    const mainState = { selectedId: "t1", creating: false, thread: { id: "t1", scheduledMessageRevision: -1 } };
    const loader = createHarnessModuleLoader({
      globals: {
        document: env.document,
        window: env.window,
        history: env.window.history,
        location: env.window.location,
        navigator: env.navigator,
        matchMedia: env.window.matchMedia,
        getComputedStyle: env.window.getComputedStyle,
        requestAnimationFrame: env.window.requestAnimationFrame,
        cancelAnimationFrame: env.window.cancelAnimationFrame,
        setTimeout: () => 1,
        clearTimeout: noop,
        HTMLElement: DomNode,
      },
      mocks: {
        "ui/dom.js": {
          $: sel => (sel === "#scheduled-area" ? scheduledRoot : env.document.querySelector(sel)),
          element: env.element,
          button: env.button,
        },
        "ui/button.js": { createButton: ({ label, onClick } = {}) => env.button(label || "", label || "", onClick) },
        "ui/dialog.js": { createModalDialog: () => ({ open: noop, close: noop, dialog: env.element("dialog") }) },
        "ui/icons.js": { icon: env.icon },
        "ui/input.js": {
          createSearchInput: () => {
            const rootEl = env.element("div", "ui-search-input");
            const input = env.element("input");
            const clearButton = env.element("button");
            rootEl.append(input, clearButton);
            return { root: rootEl, wrap: rootEl, input, clearButton, clear() { input.value = ""; }, sync: noop, focus() {}, dispose: noop };
          },
        },
        "ui/notice.js": { notice: noop },
        "core/pane-registry.js": {
          readMainSessionState: () => mainState,
          getMainPaneRef: name => (name === "scheduledArea" ? scheduledRoot : null),
          getMainPaneAttachments: () => null,
          getMainConversationPane: () => ({ applyScheduledMessagesSummary: noop }),
        },
        "core/stores.js": {
          recoveryStore: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        },
        "features/api.js": {
          api: async (path, payload) => {
            if (path === "/api/read/scheduledMessages") {
              return { ok: true, revision: 1, summary: { count: replyMessages.length, nextSendAtMs: 1700000000000 }, messages: structuredClone(replyMessages) };
            }
            if (path === "/api/read/scheduledMessage") {
              editedPayloads.push(payload);
              return { ok: false, message: "stopped-for-inspection" };
            }
            return { ok: true };
          },
          receiptResultState: () => "completed",
        },
        "features/composer/composer.js": { buildMainComposerGuardSnapshot: () => ({}) },
        "features/composer/drafts.js": { rememberDraft: noop, snapshotDraft: () => ({}) },
        "features/conversation/pending-state.js": { pending: null },
        "features/conversation/receipt-context.js": {
          beginReceiptActivity: () => noop,
          captureReceiptOwner: () => ({}),
          reportMutationError: noop,
        },
        "features/messages/message-edit.js": { editingMessage: null },
        "features/queue/state.js": { editingQueuedMessage: null },
        "features/session/capabilities.js": {
          privateInputScope: () => "dev:t1",
          threadReadOnly: () => false,
        },
      },
    });

    const [stateMod, actionsMod, popupMod, schedMod] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("core/actions.js"),
      loader.importModule("ui/popup.js"),
      loader.importModule("features/composer/scheduled-message.js"),
    ]);
    registerCleanup(() => { try { popupMod.closePopup(false, { immediate: true }); } catch {} });
    stateMod.setConnected(true);
    stateMod.setSession({
      device: { id: "dev-1", createdAtMs: 1 },
      readOnly: false,
      capabilities: { scheduledMessages: true, scheduledMessageWithdrawal: true },
    });
    actionsMod.registerActions({ renderSidebar: noop, updateComposer: noop, closeComposerMenus: noop, mutate: asyncNoop });

    await schedMod.reloadScheduledMessages("t1");
    const row1 = scheduledRoot.children[0];
    const menuBtn1 = row1.children[2];
    popupMod.openPopup(menuBtn1);
    const openedPopup = popupMod.activePopup;
    assert.ok(openedPopup, "定时消息操作菜单应打开");

    // 后台重读返回全新数组但内容等价：不得关闭菜单或销毁节点，且点击编辑读到最新对象。
    replyMessages = [{ id: "m1", threadId: "t1", status: "scheduled", sendAtMs: 1700000000000, updatedAtMs: 2002, prompt: "早安", canCancel: true, canEdit: true }];
    await schedMod.reloadScheduledMessages("t1");
    assert.equal(popupMod.activePopup, openedPopup, "后台重读相同定时消息列表不得关闭已打开的操作菜单");
    assert.equal(scheduledRoot.children[0], row1);
    assert.equal(row1.children[2], menuBtn1);
    assert.equal(row1.detachCount, 0);

    // 文案变化但仍为同一条消息：原位更新行与按钮，不卸载且不关闭菜单并同步菜单禁用态。
    replyMessages = [{ id: "m1", threadId: "t1", status: "running", sendAtMs: 1700000000000, updatedAtMs: 3003, prompt: "早安（已更新）", canCancel: false, canEdit: false }];
    await schedMod.reloadScheduledMessages("t1");
    assert.equal(popupMod.activePopup, openedPopup, "状态更新为执行中时不得关闭已打开菜单");
    assert.equal(scheduledRoot.children[0], row1);
    assert.equal(row1.children[2], menuBtn1);
    assert.equal(menuBtn1.detachCount, 0);
    assert.equal(openedPopup.list.querySelectorAll("button")[1].disabled, true, "状态更新后已打开菜单项应同步刷新禁用态");

    // 切回可编辑状态后验证复用的菜单按钮读取最新消息对象（updatedAtMs: 4004）
    replyMessages = [{ id: "m1", threadId: "t1", status: "scheduled", sendAtMs: 1700000000000, updatedAtMs: 4004, prompt: "早安（已更新）", canCancel: true, canEdit: true }];
    await schedMod.reloadScheduledMessages("t1");
    menuBtn1.menuOptions[0].action();
    await settle();
    assert.equal(editedPayloads.at(-1)?.expectedUpdatedAtMs, 4004, "同内容跳过重建后仍须同步最新消息对象");
  }

  // 2) renderTurnPlan：相同 plan 重复调用（流式输出重渲染）不重复触发 list.replaceChildren()。
  {
    const env = createDomEnv({ desktop: true });
    const loader = createHarnessModuleLoader({
      globals: { document: env.document, window: env.window },
      mocks: {
        "ui/dom.js": { $: () => null, element: env.element, button: env.button },
        "ui/icons.js": { icon: env.icon },
        "core/pane-registry.js": { readMainSessionState: () => ({ selectedId: "t1" }), getMainConversationPane: () => null },
        "features/session/capabilities.js": { isActiveThread: () => false, privateInputScope: () => "dev" },
      },
    });
    const historyStateMod = await loader.importModule("features/conversation/history-state.js");
    const samplePlan = [{ step: "步骤一", status: "inProgress" }, { step: "步骤二", status: "pending" }];
    const planBlock = historyStateMod.renderTurnPlan(samplePlan, "turn-1", "turn-1");
    const planList = planBlock.children[1];
    assert.equal(planList.replaceCount, 1);
    historyStateMod.renderTurnPlan(structuredClone(samplePlan), "turn-1", "turn-1");
    historyStateMod.renderTurnPlan(structuredClone(samplePlan), "turn-1", "turn-1");
    assert.equal(planList.replaceCount, 1, "计划内容未变化时不得重复重建任务列表节点");
    historyStateMod.renderTurnPlan([{ step: "步骤一", status: "completed" }, { step: "步骤二", status: "inProgress" }], "turn-1", "turn-1");
    assert.equal(planList.replaceCount, 2, "计划内容实际更新时应正常刷新");
  }

  // 3) renderSubagentItem 与 syncRelatedModelDisplay：无变化重复调用不触发 replaceChildren()。
  {
    const env = createDomEnv({ desktop: true });
    const modelBadge = env.element("div");
    env.controls.set("#related-session-model", modelBadge);
    const loader = createHarnessModuleLoader({
      globals: { document: env.document, window: env.window },
      mocks: {
        "ui/dom.js": { $: sel => env.controls.get(sel) || null, element: env.element, button: env.button },
        "ui/notice.js": { notice: noop },
        "core/pane-registry.js": { readMainSessionState: () => ({ selectedId: "sub-1", thread: { id: "sub-1" } }) },
        "features/session/capabilities.js": {
          subagentsEnabled: () => true,
          validRelatedThreadId: () => true,
          normalizeRelatedView: v => v,
          privateInputScope: () => "dev",
        },
        "features/session/related-state.js": {
          relatedSessionView: { kind: "subagent", threadId: "sub-1" },
          relatedThreadViews: new Map(),
        },
        "features/session/related.js": { openRelatedThread: asyncNoop },
        "features/session/thread-cache.js": {
          currentThreadDisplay: () => ({ viewKind: "subagent", model: "gpt-5.4", reasoningEffort: "high" }),
        },
        "features/messages/item-presentation.js": { transcriptModelName: m => m },
        "display-labels.js": { formatReasoningEffortLabel: e => ({ high: "高", xhigh: "极高", max: "Max" }[e] || e) },
      },
    });

    const [subagentsMod, threadDisplayMod] = await Promise.all([
      loader.importModule("features/messages/subagents.js"),
      loader.importModule("features/session/thread-display.js"),
    ]);

    const card = subagentsMod.renderSubagentItem({
      id: "sub-1",
      type: "collabAgentToolCall",
      tool: "spawn_agent",
      status: "inProgress",
      receiverThreadIds: ["sub-1"],
      prompt: "分析员",
    }, null, true);
    assert.equal(card.replaceCount, 1);
    subagentsMod.renderSubagentItem({
      id: "sub-1",
      type: "collabAgentToolCall",
      tool: "spawn_agent",
      status: "inProgress",
      receiverThreadIds: ["sub-1"],
      prompt: "分析员",
    }, card, true);
    assert.equal(card.replaceCount, 1, "子智能体名称与状态未变时不重建卡片子节点");

    threadDisplayMod.syncRelatedModelDisplay();
    assert.equal(modelBadge.replaceCount, 1);
    threadDisplayMod.syncRelatedModelDisplay();
    assert.equal(modelBadge.replaceCount, 1, "顶栏关联模型未变化时不重建子节点");
  }

  // 4) 核对 scheduled-tasks.js 后台静默原位复用、session-aux-controller.js pendingArea 签名守卫与 session-tools 子模块缓存清理契约。
  const [scheduledTasksSrc, auxControllerSrc, readerTabsSrc, changesStoreSrc] = await Promise.all([
    readHarnessAsset("features/scheduled-tasks.js"),
    readHarnessAsset("features/composer/session-aux-controller.js"),
    readHarnessAsset("session-tools/reader-tabs.js"),
    readHarnessAsset("session-tools/changes-store.js"),
  ]);
  assert.match(scheduledTasksSrc, /async function refreshTasks\(\{\s*background\s*=\s*false\s*\}\s*=\s*\{\}\)/);
  assert.match(scheduledTasksSrc, /const refreshOnEvent\s*=\s*\(\)\s*=>\s*void refreshTasks\(\{\s*background:\s*true\s*\}\)/);
  assert.match(scheduledTasksSrc, /const taskNodes\s*=\s*new Map\(\)/);
  assert.match(auxControllerSrc, /pendingArea\.dataset\.pendingSignature\s*=\s*sig/);
  assert.match(readerTabsSrc, /renderedSymbolMarkup\s*!==\s*nextSymbolMarkup/);
  assert.match(changesStoreSrc, /p\.repos\?\.clear\(\)/);
});


test("PC 右侧只读子代理标签页显示 36px 极简单行元信息条（AGY/Codex/Claude 统一）且不影响侧边会话与手机整页", async () => {
  const env = createDomEnv({ desktop: true });
  const nodes = new Map([
    [".workspace", env.element("div")],
    ["#open-sidebar", env.element("button")],
    ["#connection-state", env.element("button")],
    ["#open-session-tools", env.element("button")],
    ["#related-session-back", env.element("button")],
    ["#related-session-model", env.element("span")],
    ["#related-session-readonly-badge", env.element("span")],
    ["#composer", env.element("form")],
    ["#thread-ownership", env.element("div")],
    ["#side-thread-expired", env.element("div")],
    ["#pending-area", env.element("div")],
  ]);
  for (const [k, v] of nodes) env.controls.set(k, v);

  let display = null;
  const mainState = { selectedId: "", creating: false, thread: null };
  const loader = createHarnessModuleLoader({
    globals: { document: env.document, window: env.window, navigator: env.navigator },
    mocks: {
      "ui/dom.js": { $: sel => env.controls.get(sel) || null, element: env.element, button: env.button },
      "core/pane-registry.js": { readMainSessionState: () => mainState, getMainConversationPane: () => null },
      "features/session/capabilities.js": {
        normalizeRelatedView: v => v,
        validRelatedThreadId: id => typeof id === "string" && id.length > 0,
        privateInputScope: s => s?.device?.id || null,
        sideThreadExpired: () => false,
        threadOwnedElsewhere: () => false,
      },
      "features/session/side-panel.js": {
        activeWorkspaceSidePanel: () => false,
        syncSideThreadPresence: noop,
      },
      "features/session/thread-cache.js": {
        currentThreadDisplay: () => display,
      },
      "features/messages/item-presentation.js": { transcriptModelName: id => id },
      "display-labels.js": { formatReasoningEffortLabel: e => ({ high: "高", xhigh: "极高", max: "Max" }[e] || e) },
      "features/sidebar/read-state.js": { syncSideThreadUnread: noop },
      "features/shell-state.js": { sessionMenu: null, syncRelatedSidebarLayout: null },
    },
  });

  const [stateMod, relatedStateMod, relatedMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/session/related-state.js"),
    loader.importModule("features/session/related.js"),
  ]);
  stateMod.setSession({ device: { id: "dev-1", createdAtMs: 1 }, readOnly: false });

  // 1) PC 右侧同文档只读子代理面板（AGY / Codex / Claude 统一）：检查 conversation-pane.js 与 style.css 方案 B 结构与样式契约
  const paneSrc = await readHarnessAsset("features/conversation/conversation-pane.js");
  const styleSheet = loadHarnessCss();
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.match(paneSrc, /related-session-readonly-badge[^"]*",\s*"只读子智能体"/);
  assert.match(paneSrc, /conversation-pane-meta/);
  assert.doesNotMatch(stripComments(paneSrc), /thread-state-header|outcomeSlot/, "只读子智能体顶部元信息条按 UI-001 不渲染状态图标");
  assert.ok(styleSheet.hasDeclaration(".conversation-pane-meta", "display", "flex"));
  assert.ok(styleSheet.hasDeclaration(".conversation-pane-meta", "align-items", "center"));
  assert.ok(styleSheet.hasDeclaration(".conversation-pane-meta", "gap", "8px"));
  assert.ok(styleSheet.hasDeclaration(".conversation-pane-meta", "min-height", "36px"));
  assert.equal(styleSheet.findRules(/\.thread-state-header\b/).length, 0, "标题区与元信息条状态图标样式已按 UI-001 移除");
  assert.doesNotMatch(styleSheet.strippedCss, /\.thread-state-header\b/, "标题区与元信息条状态图标样式已按 UI-001 移除");
  assert.equal(styleSheet.findRules(/html\[data-workspace-side-panel=true\]/).length, 0, "旧 iframe data-workspace-side-panel 样式已彻底移除");
  assert.doesNotMatch(styleSheet.strippedCss, /html\[data-workspace-side-panel=true\]/, "旧 iframe data-workspace-side-panel 样式已彻底移除");

  // 2) 主页面/手机整页侧边会话：不加 related-session-readonly，不显示只读标识与顶栏模型
  mainState.selectedId = "side-1";
  mainState.thread = { id: "side-1", viewKind: "side", readOnly: false, parentThreadId: "parent-1", model: "gpt-5.4", reasoningEffort: "high" };
  relatedStateMod.setRelatedSessionView({ threadId: "side-1", kind: "side", parentThreadId: "parent-1" });
  display = mainState.thread;
  relatedMod.syncRelatedSessionLayout();
  assert.equal(nodes.get(".workspace").classList.has("related-session-readonly"), false);
  assert.equal(nodes.get("#related-session-readonly-badge").hidden, true);
  assert.equal(nodes.get("#related-session-model").hidden, true);

  // 3) 手机/Android 整页关联子代理：保留返回按钮与模型，不显示 PC 专用只读标识
  for (const sample of [
    { id: "antigravity-agent-p__c", model: "gemini-4-neon", effort: "xhigh", label: "极高" },
    { id: "codex-sub-1", model: "gpt-5.4", effort: "high", label: "高" },
    { id: "claude-agent-p-1", model: "claude-opus-4-6", effort: "max", label: "Max" },
  ]) {
    mainState.selectedId = sample.id;
    mainState.thread = { id: sample.id, viewKind: "subagent", readOnly: true, parentThreadId: "parent-1", model: sample.model, reasoningEffort: sample.effort };
    relatedStateMod.setRelatedSessionView({ threadId: sample.id, kind: "subagent", parentThreadId: "parent-1" });
    display = mainState.thread;
    relatedMod.syncRelatedSessionLayout();
    assert.equal(nodes.get(".workspace").classList.has("related-session-readonly"), true, sample.id);
    assert.equal(nodes.get("#related-session-readonly-badge").hidden, true);
    assert.equal(nodes.get("#related-session-back").hidden, false);
    assert.equal(nodes.get("#related-session-model").hidden, false);
    assert.equal(nodes.get("#related-session-model").children[0].textContent, sample.model);
    assert.equal(nodes.get("#related-session-model").children[1].textContent, sample.label);
  }
});


test("图片放大预览右键菜单宿主与交互隔离：模态 dialog 内弹层不挂到外部避免 inert，菜单展开时点空白先关菜单且弹窗关闭同步清理弹层", async () => {
  // 1) popup.js 架构防线：触发器位于已打开的模态 dialog 内时，即使外部误传 document.body 作为 host，弹层仍挂载在 dialog 内部。
  const h = await createPopupHarness();
  const dialog = h.element("dialog");
  dialog.open = true;
  const img = h.element("img");
  img.menuOptions = [{ value: "copyImage", label: "复制图片", icon: "copy", action() {} }];
  dialog.append(img);
  h.document.body.append(dialog);
  h.popupMod.openPopup(img, { position: { x: 100, y: 100 }, focus: false, host: h.document.body });
  const popup = h.popupMod.activePopup;
  assert.ok(popup, "弹层应正常打开");
  assert.equal(dialog.contains(popup.node), true, "模态 dialog 内触发的弹层必须挂载在 dialog 子树内，防止被浏览器置为 inert");
  h.popupMod.closePopup(false, { immediate: true });

  // 2) attachments.js bindMediaPreviewDismiss：右键菜单展开期间点击菜单外空白不得误关预览，菜单关闭后再点空白才关闭。
  let closed = 0;
  let popupVisible = true;
  const listeners = new Map();
  const dialogNode = {
    addEventListener: (k, fn) => listeners.set(k, fn),
    removeEventListener() {},
    close() { closed += 1; },
    querySelector: sel => (popupVisible && sel.includes("ui-popup") ? { id: "active-popup" } : null),
  };
  const mediaNode = {
    naturalWidth: 100, naturalHeight: 100,
    getBoundingClientRect: () => ({ left: 100, top: 100, width: 100, height: 100, right: 200, bottom: 200 }),
  };
  const loader = createHarnessModuleLoader({
    globals: {
      document: { getElementById: id => (popupVisible && id === "active-popup" ? { id } : null) },
      getComputedStyle: () => ({ objectFit: "contain" }),
    },
    mocks: {
      "ui/icons.js": { icon: () => new DomNode("span") },
      "ui/media-menu.js": { bindImageContextMenu: noop },
      "ui/image-zoom.js": { enableImagePreviewZoom: () => noop },
      "ui/popup.js": { activePopup: null, closePopup: noop },
      "ui/notice.js": { notice: noop },
      "channels.js": { remoteMediaCandidates: url => [url] },
    },
  });
  const { bindMediaPreviewDismiss } = await loader.importModule("attachments.js");
  const dispose = bindMediaPreviewDismiss(dialogNode, mediaNode, mediaNode);
  const clickOutside = () => {
    const ev = {
      pointerId: 1, isPrimary: true, button: 0, clientX: 10, clientY: 10,
      target: { closest: () => null }, preventDefault() {}, stopPropagation() {},
    };
    listeners.get("pointerdown")(ev);
    listeners.get("pointerup")(ev);
    listeners.get("click")(ev);
  };
  clickOutside();
  assert.equal(closed, 0, "右键菜单展开时点击背景空白只能关闭菜单，不得连带关闭图片预览");
  popupVisible = false;
  // 点在 .ui-popup 容器边距上同样不得关闭预览
  const evPopup = {
    pointerId: 2, isPrimary: true, button: 0, clientX: 10, clientY: 10,
    target: { closest: sel => (sel.includes(".ui-popup") ? {} : null) }, preventDefault() {}, stopPropagation() {},
  };
  listeners.get("pointerdown")(evPopup);
  listeners.get("pointerup")(evPopup);
  listeners.get("click")(evPopup);
  assert.equal(closed, 0, "点击右键菜单容器本身不得关闭图片预览");
  clickOutside();
  assert.equal(closed, 1, "右键菜单关闭后再次点击背景空白应正常关闭图片预览");
  dispose();

  // 3) 关键入口与顶层提示契约核对
  const [mediaStateSrc, mediaSrc, previewSrc, noticeSrc] = await Promise.all([
    readHarnessAsset("features/messages/media-state.js"),
    readHarnessAsset("features/messages/media.js"),
    readHarnessAsset("workspace-preview.js"),
    readHarnessAsset("ui/notice.js"),
  ]);
  assert.doesNotMatch(mediaStateSrc, /bindImageContextMenu\(preview,\s*preview,\s*\{\s*host:\s*document\.body\s*\}\)/,
    "图片预览 dialog 内禁止将右键菜单挂到 document.body");
  assert.match(mediaStateSrc, /bindImageContextMenu\(preview,\s*preview\)/);
  assert.match(mediaStateSrc, /if\s*\(activePopup\s*&&\s*\(activePopup\.trigger\s*===\s*preview\s*\|\|\s*dialog\.contains\(activePopup\.node\)\)\)\s*closePopup\(\)/);
  assert.match(mediaSrc, /if\s*\(desktopUrl\)\s*\{[\s\S]*?bindImageContextMenu\(link,\s*image\)/);
  assert.match(previewSrc, /bindImageContextMenu\(picture,\s*picture\)/);
  assert.match(previewSrc, /event\.key\s*===\s*"Escape"\s*&&\s*activePopup/);
  assert.match(noticeSrc, /document\.querySelector\?\.\("dialog\[open\]"\)[\s\S]*?node\.hidePopover\(\);[\s\S]*?node\.showPopover\(\);/);
});


test("图片复制剪贴板：内联 data: PNG/SVG 绕过 fetch 避免 CSP 阻断并转为 PNG，同源图片走同步 Promise 写入与降级重试", async () => {
  const notices = [], fetches = [], writes = [], loadedImgSrcs = [];
  let createBitmapCalls = 0;
  let failPromiseItem = false;
  class FakeClipboardItem {
    constructor(data) { this.data = data; }
  }
  class FakeImage {
    set src(value) {
      loadedImgSrcs.push(value);
      this.naturalWidth = 24;
      this.naturalHeight = 24;
      queueMicrotask(() => this.onload?.());
    }
  }
  const fakeCanvas = () => ({
    width: 0, height: 0,
    getContext: () => ({ drawImage() {} }),
    toBlob: (cb, type) => cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type })),
  });

  const loader = createHarnessModuleLoader({
    globals: {
      Image: FakeImage,
      ClipboardItem: FakeClipboardItem,
      document: { createElement: tag => (tag === "canvas" ? fakeCanvas() : {}) },
      navigator: {
        clipboard: {
          write: async items => {
            const raw = items[0].data["image/png"];
            if (failPromiseItem && typeof raw?.then === "function") throw new TypeError("Promise unsupported");
            const resolved = await raw;
            writes.push({ wasPromise: typeof raw?.then === "function", type: resolved.type, size: resolved.size });
          },
        },
      },
      fetch: async url => {
        fetches.push(url);
        if (url.startsWith("data:")) throw new TypeError("Refused by CSP connect-src");
        return { ok: true, status: 200, blob: async () => new Blob([new Uint8Array([255, 216, 255])], { type: "image/jpeg" }) };
      },
      createImageBitmap: async () => {
        createBitmapCalls += 1;
        return { width: 32, height: 32, close() {} };
      },
    },
    mocks: {
      "channels.js": { remoteMediaCandidates: url => [url] },
      "skill-path.js": { isCommandSkillPath: () => false },
      "ui/notice.js": { notice: (msg, err) => notices.push({ msg, err: !!err }) },
    },
  });
  const { copyImage } = await loader.importModule("ui/clipboard.js");

  // 1) 内联 data:image/png：直接内存解码，零 fetch 调用，同步传入 Promise 保活用户手势。
  const pngData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
  assert.equal(await copyImage({ originalImageSource: pngData }), true);
  assert.equal(fetches.length, 0, "data: PNG 不得走 fetch 避免被 CSP connect-src 拦截");
  assert.equal(writes[0].wasPromise, true);
  assert.equal(writes[0].type, "image/png");
  assert.equal(notices.at(-1).msg, "图片已复制");

  // 2) 内联 data:image/svg+xml（含非 base64 URL 编码形式）：零 fetch，跳过 createImageBitmap，走 data: Image + canvas 转 PNG。
  const svgEncoded = "data:image/svg+xml,%3Csvg%20xmlns%3D'http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg'%20width%3D'16'%20height%3D'16'%2F%3E";
  assert.equal(await copyImage({ originalImageSource: svgEncoded }), true);
  assert.equal(fetches.length, 0, "data: SVG 不得走 fetch");
  assert.equal(createBitmapCalls, 0, "SVG 不得调用会抛解码错的 createImageBitmap");
  assert.equal(loadedImgSrcs[0], svgEncoded, "SVG 须直接以 data: URL 载入 Image 以满足 img-src CSP");
  assert.equal(writes[1].type, "image/png");

  // 3) 同源 /api/images/... JPEG + 老环境不支持 ClipboardItem Promise：降级为 resolved Blob 写入并成功转 PNG。
  failPromiseItem = true;
  assert.equal(await copyImage({ originalImageSource: "/api/images/aaaaaaaaaaaaaaaaaaaaaaaa" }), true);
  assert.deepEqual(fetches, ["/api/images/aaaaaaaaaaaaaaaaaaaaaaaa"]);
  assert.equal(createBitmapCalls, 1);
  assert.equal(writes[2].wasPromise, false, "不支持 Promise 形式的 ClipboardItem 时应回退为 Blob 写入");
  assert.equal(writes[2].type, "image/png");
  assert.equal(notices.at(-1).msg, "图片已复制");
});


test("文件图片内容区仅静态完整展示且不可滚动，点击后调用现有图片预览弹窗并按标签生命周期收口", async () => {
  const styleCss = loadHarnessCss();
  const [filePreviewSrc, sessionFilesSrc, mediaStateSrc, workspacePreviewSrc] = await Promise.all([
    readHarnessAsset("file-preview.js"),
    readHarnessAsset("session-files.js"),
    readHarnessAsset("features/messages/media-state.js"),
    readHarnessAsset("workspace-preview.js"),
  ]);

  // 1) file-preview.js mountPicture：不绑定页内缩放，未加载完成前点击不弹窗，加载后写入尺寸变量、支持右键复制与点击弹窗，支持仅关弹窗与彻底释放。
  const env = createDomEnv({ desktop: true });
  const contextMenus = [], opened = [];
  let previewCloseCount = 0;
  const body = env.element("div");
  const previewLoader = createHarnessModuleLoader({
    globals: {
      document: env.document,
      window: env.window,
      fetch: async () => ({ status: 200 }),
    },
    mocks: {
      "ui/button.js": { createButton: ({ label, onClick } = {}) => Object.assign(env.element("button", "", label || ""), { onClick }) },
      "ui/icons.js": { icon: env.icon },
      "ui/media-menu.js": { bindImageContextMenu: (trigger, image) => contextMenus.push({ trigger, image }) },
    },
  });
  const { mountPicture } = await previewLoader.importModule("file-preview.js");

  const resource = `/api/workspace/media/${"b".repeat(64)}`;
  const dispose = mountPicture(
    { kind: "picture", path: "docs/demo/wide.png", resource },
    body,
    () => {},
    (trigger, image) => {
      opened.push({ trigger, image });
      return { close() { previewCloseCount += 1; } };
    }
  );
  const stage = body.children[0];
  const viewport = stage.children[0];
  const trigger = viewport.children[0];
  const img = trigger.children[0];
  assert.equal(stage.className, "file-preview-stage");
  assert.equal(viewport.className, "file-image-viewport", "文件图片容器不得再挂 .image-preview-viewport 页内缩放壳");
  assert.equal(viewport.listeners.has("wheel"), false, "文件图片容器不得绑定滚轮缩放监听");
  assert.equal(trigger.tagName, "BUTTON");
  assert.equal(trigger.className, "file-image-trigger");
  assert.equal(trigger.getAttribute("aria-haspopup"), "dialog");
  assert.equal(img.className, "file-image-preview");
  assert.equal(img.originalImageSource, resource);
  assert.equal(viewport.hidden, true, "加载完成前隐藏图片容器");
  assert.equal(contextMenus.length, 1);
  assert.equal(contextMenus[0].trigger, trigger);
  assert.equal(contextMenus[0].image, img);

  // 未加载完成时点击不得打开弹窗
  trigger.dispatch("click");
  assert.equal(opened.length, 0);

  // 图片加载完成后展示并写入尺寸变量，点击打开现有图片预览弹窗
  img.naturalWidth = 2400;
  img.naturalHeight = 1200;
  img.onload();
  assert.equal(viewport.hidden, false);
  assert.equal(img.style.getPropertyValue("--file-image-width"), "2400px");
  assert.equal(img.style.getPropertyValue("--file-image-ratio"), "2");
  trigger.dispatch("click");
  assert.equal(opened.length, 1);
  assert.equal(opened[0].trigger, trigger);
  assert.equal(opened[0].image.originalImageSource, resource);
  assert.equal(opened[0].image.alt, "docs/demo/wide.png");

  // 标签隐藏时仅关闭弹窗，保留已加载图片；彻底释放时再次清理并移除 src
  dispose.closePreview();
  assert.equal(previewCloseCount, 1);
  assert.equal(img.src, resource, "隐藏标签关闭弹窗时不得卸载原文件图片");
  trigger.dispatch("click");
  assert.equal(opened.length, 2);
  dispose();
  assert.equal(previewCloseCount, 2);
  assert.equal(img.src, undefined);

  // 2) ui/image-zoom.js：无显式宽高的 SVG 在绝对定位下 offsetWidth > naturalWidth 时，须按实际布局尺寸缩放以完整显示在视口内。
  const zoomViewport = {
    clientWidth: 1106, clientHeight: 479,
    classList: { toggle() {} },
    addEventListener() {}, removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1106, height: 479 }),
  };
  const svgImage = { naturalWidth: 150, naturalHeight: 150, offsetWidth: 553, offsetHeight: 553, style: {} };
  const zoomLoader = createHarnessModuleLoader({
    globals: {
      ResizeObserver: class { observe() {} disconnect() {} },
    },
  });
  const { enableImagePreviewZoom } = await zoomLoader.importModule("ui/image-zoom.js");
  const disposeZoom = enableImagePreviewZoom(zoomViewport, svgImage);
  const match = svgImage.style.transform.match(/scale\(([^)]+)\)/);
  assert.ok(match, "弹窗缩放应写入 scale 变换");
  assert.ok(Math.abs(Number(match[1]) - (479 / 553)) < 1e-4, "无显式宽高的 SVG 必须按 offsetHeight 完整缩放到视口高度内");
  disposeZoom();

  // 3) 跨文件接线与样式契约核对
  assert.doesNotMatch(filePreviewSrc, /enableImagePreviewZoom/, "file-preview.js 不再启用页内缩放");
  assert.match(sessionFilesSrc, /mountPicture\(value,\s*body,\s*invalidatePreview,\s*openImagePreview\)/);
  assert.match(sessionFilesSrc, /mountPicture\(\{\s*\.\.\.value,\s*resource:\s*source\s*\},\s*body,\s*invalidatePreview,\s*openImagePreview\)/);
  assert.match(sessionFilesSrc, /setVisible\(value\)\s*\{\s*if\s*\(!value\)\s*\{[\s\S]*?releasePreview\?\.closePreview\?\.\(\);[\s\S]*?\}\s*\}/);
  assert.match(mediaStateSrc, /workspaceSource\s*=\s*\/\^\\\/api\\\/workspace\\\/media\\\/\[a-f0-9\]\{64\}\$\/u\.test\(source\)/);
  assert.match(mediaStateSrc, /preview\.src\s*=\s*desktopSource\s*\|\|\s*workspaceSource\s*\?\s*source/);
  assert.match(workspacePreviewSrc, /workspaceSource\s*=\s*\/\^\\\/api\\\/workspace\\\/media\\\/\[a-f0-9\]\{64\}\$\/u\.test\(raw\)/);
  assert.match(workspacePreviewSrc, /enableImagePreviewZoom\(viewport,\s*picture,\s*mediaPreviewContainsPoint\)/);
  assert.ok(styleCss.hasDeclaration(".session-files-content.session-files-media-content", "display", "flex"));
  assert.ok(styleCss.hasDeclaration(".session-files-content.session-files-media-content", "overflow", "hidden"));
  assert.ok(styleCss.hasDeclaration(".file-image-viewport", "overflow", "hidden"));
  assert.ok(styleCss.hasDeclaration(".file-image-viewport", "container-type", "size"));
  assert.ok(
    styleCss.hasAnyDeclaration(".file-image-preview", "max-width", "100cqw")
      && styleCss.hasAnyDeclaration(".file-image-preview", "max-height", "100cqh")
      && styleCss.hasDeclaration(".file-image-preview", "width", /100cqw[\s\S]*100cqh/),
  );
  assert.ok(styleCss.hasDeclaration("#image-preview-dialog", "position", "fixed"));
  assert.ok(styleCss.hasDeclaration("#image-preview-dialog", "inset", "0"));
  assert.ok(styleCss.hasDeclaration("#video-preview-dialog", "position", "fixed"));
  assert.ok(styleCss.hasDeclaration("#video-preview-dialog", "inset", "0"));
});


test("方案 B 统一右键与复制菜单：快捷键提示、正文选区/输入框接管、二级自适应子菜单与全站收口契约", async () => {
  const styleCss = loadHarnessCss();
  const [
    popupSrc, mediaMenuSrc, actionsSrc,
    sessionToolsSrc, markdownSrc, listSrc, queueSrc, scheduledSrc,
    sessionMenuSrc, appSrc, previewSrc, desktopRs,
  ] = await Promise.all([
    readHarnessAsset("ui/popup.js"),
    readHarnessAsset("ui/media-menu.js"),
    readHarnessAsset("features/sidebar/actions.js"),
    readHarnessAsset("session-tools/reader-tabs.js"),
    readHarnessAsset("markdown.js"),
    readHarnessAsset("features/sidebar/list.js"),
    readHarnessAsset("features/queue/queue.js"),
    readHarnessAsset("features/composer/scheduled-message.js"),
    readHarnessAsset("session-menu.js"),
    readHarnessAsset("app.js"),
    readHarnessAsset("workspace-preview.js"),
    readFile(resolve(HARNESS_ASSET_ROOT, "../../apps/elves/src-tauri/src/desktop.rs"), "utf8"),
  ]);

  // 1) createMenuItem 支持方案 B 右侧快捷键提示与 COMPACT_CONTEXT_MENU_MIN_WIDTH = 112
  {
    const env = createDomEnv({ desktop: true });
    const partsLoader = createHarnessModuleLoader({
      globals: { document: env.document, window: env.window },
      mocks: {
        "ui/dom.js": { element: env.element, button: env.button },
        "ui/icons.js": { icon: env.icon },
        "ui/input.js": { createSearchInput: () => ({ root: env.element("div"), input: env.element("input"), dispose: noop }) },
      },
    });
    const { COMPACT_CONTEXT_MENU_MIN_WIDTH, createMenuItem } = await partsLoader.importModule("ui/menu-parts.js");
    assert.equal(COMPACT_CONTEXT_MENU_MIN_WIDTH, 112);
    const copyItem = createMenuItem({
      label: "复制", icon: "copy", shortcut: "Ctrl+C", ariaKeyShortcuts: "Control+C",
      className: "popup-option", labelClassName: "popup-option-label",
    });
    assert.equal(copyItem.getAttribute("aria-keyshortcuts"), "Control+C");
    const shortcutNode = copyItem.children.find(child => child.classList.contains("menu-shortcut"));
    assert.ok(shortcutNode, "方案 B 菜单项须渲染右侧 .menu-shortcut 提示");
    assert.equal(shortcutNode.textContent, "Ctrl+C");
    assert.equal(shortcutNode.getAttribute("aria-hidden"), "true");
  }

  // 2) ui/text-context-menu.js：正文选区、空白处、业务优先、触屏保留、普通输入与 #prompt 富文本行为
  {
    const env = createDomEnv({ desktop: true, winWidth: 1200, winHeight: 800 });
    let openedPopup = null;
    const copiedTexts = [], notices = [];
    let clipboardCopyResult = true;
    let clipboardReadResult = { ok: true, text: "line1\r\nline2" };
    let androidFlag = false;
    let desktopFlag = true;
    let selectionState = null;
    let platformName = "Win32";
    const listeners = new Map();
    const fakeRoot = {
      addEventListener(name, handler) { listeners.set(name, handler); },
      removeEventListener(name) { listeners.delete(name); },
    };
    env.document.createRange = () => ({
      selected: null,
      selectNodeContents(node) { this.selected = node; },
    });
    env.window.getSelection = () => selectionState;
    const FakeEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };
    const FakeInputEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };

    const textLoader = createHarnessModuleLoader({
      globals: {
        document: env.document,
        window: env.window,
        navigator: { get platform() { return platformName; } },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        getComputedStyle: env.window.getComputedStyle,
        requestAnimationFrame: env.window.requestAnimationFrame,
        cancelAnimationFrame: env.window.cancelAnimationFrame,
        HTMLElement: DomNode,
        Event: FakeEvent,
        InputEvent: FakeInputEvent,
      },
      mocks: {
        "platform.js": { isAndroidContainer: () => androidFlag, isDesktopClient: () => desktopFlag },
        "ui/dom.js": { $: sel => env.document.querySelector(sel), element: env.element, button: env.button },
        "ui/icons.js": { icon: env.icon },
        "ui/input.js": { createSearchInput: () => ({ root: env.element("div"), wrap: env.element("div"), input: env.element("input"), dispose: noop }) },
        "ui/clipboard.js": {
          copyText: async (text, opts) => {
            copiedTexts.push({ text, silent: !!opts?.silent });
            return clipboardCopyResult;
          },
          copyRichContent: async () => true,
          readClipboardText: async () => clipboardReadResult,
          serializeRichSkillSelection: () => null,
        },
        "ui/notice.js": { notice: (msg, err) => notices.push({ msg, err: !!err }) },
      },
    });
    const [popupMod, textMenuMod] = await Promise.all([
      textLoader.importModule("ui/popup.js"),
      textLoader.importModule("ui/text-context-menu.js"),
    ]);
    const disposeTextMenu = textMenuMod.installTextContextMenu({ root: fakeRoot, isDesktopClient: () => desktopFlag });
    registerCleanup(() => {
      disposeTextMenu();
      try { popupMod.closePopup(false, { immediate: true }); } catch {}
    });

    const dispatchContext = event => {
      const prevActive = popupMod.activePopup;
      const ev = {
        defaultPrevented: false, clientX: 120, clientY: 80, pointerType: "mouse",
        preventDefault() { this.defaultPrevented = true; }, ...event,
      };
      listeners.get("contextmenu")(ev);
      const cur = popupMod.activePopup;
      openedPopup = cur && cur !== prevActive ? { anchor: cur.trigger, popup: cur } : null;
      return ev;
    };

    // 2a) 正文选区命中坐标弹出方案 B 单项「复制 Ctrl+C」，未命中选区的空白处关闭旧弹层且不弹新菜单
    const paragraph = {
      nodeType: 1, tagName: "P", isConnected: true, hidden: false,
      closest: () => null, getBoundingClientRect: () => ({ left: 100, top: 60, right: 400, bottom: 100, width: 300, height: 40 }),
    };
    selectionState = {
      isCollapsed: false, rangeCount: 1,
      toString: () => "Elves 选中正文",
      getRangeAt: () => ({
        getClientRects: () => [{ left: 100, top: 70, right: 220, bottom: 92, width: 120, height: 22 }],
      }),
    };
    const evSelected = dispatchContext({ target: paragraph, clientX: 150, clientY: 82 });
    assert.equal(evSelected.defaultPrevented, true);
    assert.ok(openedPopup, "选区内右键应弹出 HTML 复制菜单");
    assert.equal(openedPopup.anchor.popupClassName, "text-context-popup thread-row-popup");
    assert.equal(openedPopup.anchor.popupWidth, 112);
    assert.equal(openedPopup.anchor.popupAutoWidth, true);
    assert.equal(openedPopup.popup.managesAria, false);
    assert.equal(openedPopup.popup.preserveSelection, true);
    assert.equal(openedPopup.anchor.contains(), false, "右键菜单锚点不吞掉外部点击检测");
    assert.deepEqual(
      JSON.parse(JSON.stringify(openedPopup.anchor.menuOptions.map(o => [o.label, o.icon, o.shortcut]))),
      [["复制", "copy", "Ctrl+C"]]
    );
    await openedPopup.anchor.menuOptions[0].action();
    assert.equal(copiedTexts.at(-1).text, "Elves 选中正文");

    // 未命中选区空白处：不弹菜单、关闭已有弹层、桌面端屏蔽原生菜单
    assert.ok(popupMod.activePopup, "此前弹层应处于打开状态");
    const evBlank = dispatchContext({ target: paragraph, clientX: 500, clientY: 300 });
    assert.equal(openedPopup, null, "选区外空白处右键不应弹出复制菜单");
    assert.equal(popupMod.activePopup, null, "点空白处右键应关闭先前打开的弹层");
    assert.equal(evBlank.defaultPrevented, true, "桌面端空白处右键须屏蔽原生菜单");

    // 2b) 业务已消费的 contextmenu、已打开弹层内部、以及触屏/Android 均不被接管
    dispatchContext({ target: paragraph, clientX: 150, clientY: 82, defaultPrevented: true });
    assert.equal(openedPopup, null, "已有业务自定义右键（defaultPrevented=true）不得被全局文本菜单覆盖");
    const insidePopupNode = { nodeType: 1, tagName: "BUTTON", closest: sel => (sel.includes(".ui-popup") ? {} : null) };
    dispatchContext({ target: insidePopupNode, clientX: 150, clientY: 82 });
    assert.equal(openedPopup, null, "已打开菜单内部右键不得嵌套弹出新菜单");
    androidFlag = true;
    const evAndroid = dispatchContext({ target: paragraph, clientX: 150, clientY: 82 });
    assert.equal(openedPopup, null);
    assert.equal(evAndroid.defaultPrevented, false, "Android 容器保留系统原生选字菜单");
    androidFlag = false;
    const evTouch = dispatchContext({ target: paragraph, clientX: 150, clientY: 82, pointerType: "touch" });
    assert.equal(openedPopup, null);
    assert.equal(evTouch.defaultPrevented, false, "触屏长按保留系统原生选字菜单");

    // 2c) 普通 <input> 右键：剪切/复制/粘贴/全选、单行去换行、剪切复制失败不删词、密码框禁切/复、macOS 显示 ⌘
    const inputEvents = [];
    const textInput = {
      nodeType: 1, tagName: "INPUT", type: "text", value: "hello world",
      selectionStart: 0, selectionEnd: 5, readOnly: false, disabled: false, isConnected: true, hidden: false,
      closest(sel) { return sel.includes("input") ? this : null; },
      getBoundingClientRect: () => ({ left: 20, top: 20, right: 220, bottom: 56, width: 200, height: 36 }),
      focus() {},
      setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
      setRangeText(rep, s, e, mode) {
        this.value = this.value.slice(0, s) + rep + this.value.slice(e);
        const pos = mode === "start" ? s : s + rep.length;
        this.selectionStart = this.selectionEnd = pos;
      },
      select() { this.selectionStart = 0; this.selectionEnd = this.value.length; },
      dispatchEvent(ev) { inputEvents.push(ev); },
    };
    platformName = "MacIntel";
    dispatchContext({ target: textInput, clientX: 60, clientY: 40 });
    assert.deepEqual(
      JSON.parse(JSON.stringify(openedPopup.anchor.menuOptions.map(o => [o.label, o.icon, o.shortcut, !!o.disabled, !!o.separatorBefore]))),
      [
        ["剪切", "eraser", "⌘X", false, false],
        ["复制", "copy", "⌘C", false, false],
        ["粘贴", "document", "⌘V", false, false],
        ["全选", "allSessions", "⌘A", false, true],
      ]
    );
    // 复制失败时剪切不得清空用户输入
    clipboardCopyResult = false;
    await openedPopup.anchor.menuOptions[0].action();
    assert.equal(textInput.value, "hello world", "剪贴板写入失败时剪切必须保留原文本");
    // 复制成功时剪切删除选区并派发 input 事件
    clipboardCopyResult = true;
    await openedPopup.anchor.menuOptions[0].action();
    assert.equal(textInput.value, " world");
    assert.equal(inputEvents.at(-1).inputType, "deleteByCut");
    // 单行输入框粘贴自动移除换行符
    dispatchContext({ target: textInput, clientX: 60, clientY: 40 });
    await openedPopup.anchor.menuOptions[2].action();
    assert.equal(textInput.value, "line1line2 world", "单行 input 粘贴应去除换行符");
    assert.equal(inputEvents.at(-1).inputType, "insertFromPaste");
    // 全选
    openedPopup.anchor.menuOptions[3].action();
    assert.equal(textInput.selectionStart, 0);
    assert.equal(textInput.selectionEnd, textInput.value.length);
    // 密码输入框禁止剪切和复制
    textInput.type = "password";
    platformName = "Win32";
    dispatchContext({ target: textInput, clientX: 60, clientY: 40 });
    assert.equal(openedPopup.anchor.menuOptions[0].disabled, true, "密码框禁止剪切");
    assert.equal(openedPopup.anchor.menuOptions[1].disabled, true, "密码框禁止复制");
    assert.equal(openedPopup.anchor.menuOptions[2].disabled, false, "密码框允许粘贴");
    // 剪贴板读取被浏览器拒绝时给出明确快捷键提示
    clipboardReadResult = { ok: false, text: "" };
    await openedPopup.anchor.menuOptions[2].action();
    assert.match(notices.at(-1).msg, /Ctrl\+V/);

    // 2d) 聊天富文本输入框 #prompt：点击内联 Skill 仍命中编辑框、支持自定义粘贴钩子、不污染 aria-controls="skill-menu"
    const promptAttrs = new Map([["contenteditable", "true"], ["aria-controls", "skill-menu"], ["aria-expanded", "false"]]);
    const promptEvents = [];
    const promptNode = {
      nodeType: 1, tagName: "DIV", isConnected: true, hidden: false, disabled: false,
      value: "abc", selectionStart: 1, selectionEnd: 2,
      getAttribute: k => promptAttrs.get(k) ?? null,
      setAttribute: (k, v) => promptAttrs.set(k, String(v)),
      removeAttribute: k => promptAttrs.delete(k),
      contains: () => true,
      closest(sel) { return sel.includes("contenteditable") ? this : null; },
      getBoundingClientRect: () => ({ left: 20, top: 500, right: 620, bottom: 580, width: 600, height: 80 }),
      focus() {},
      setRangeText(rep, s, e) { this.value = this.value.slice(0, s) + rep + this.value.slice(e); },
      dispatchEvent(ev) { promptEvents.push(ev); },
      handleContextMenuPaste: async () => ({ handled: true, text: "X\r\nY" }),
    };
    const inlineSkill = { nodeType: 1, tagName: "SPAN", closest: sel => (sel.includes("contenteditable") ? promptNode : null) };
    selectionState = { isCollapsed: true, rangeCount: 0, removeAllRanges() {}, addRange() {} };
    dispatchContext({ target: inlineSkill, clientX: 80, clientY: 520 });
    await openedPopup.anchor.menuOptions[2].action();
    assert.equal(promptNode.value, "aX\nYc", "#prompt 自定义粘贴钩子应按多行规范化换行并替换原选区");
    assert.equal(promptEvents.at(-1).inputType, "insertFromPaste");
    assert.equal(promptEvents.at(-1)._elvesCanonicalUpdated, true, "#prompt 经 setRangeText 替换后应显式标记规范文本已更新");
    // #prompt 右键剪切：走 setRangeText 同步更新规范文本，并附带 _elvesCanonicalUpdated 标记
    promptNode.selectionStart = 1;
    promptNode.selectionEnd = 4;
    clipboardCopyResult = true;
    dispatchContext({ target: inlineSkill, clientX: 80, clientY: 520 });
    await openedPopup.anchor.menuOptions[0].action();
    assert.equal(promptNode.value, "ac", "#prompt 右键剪切应删除选中文本");
    assert.equal(promptEvents.at(-1).inputType, "deleteByCut");
    assert.equal(promptEvents.at(-1)._elvesCanonicalUpdated, true, "#prompt 右键剪切经 setRangeText 替换后应标记规范文本已更新");
    assert.equal(promptAttrs.get("aria-controls"), "skill-menu", "右键菜单不得覆盖 #prompt 原有 aria-controls");
    disposeTextMenu();
  }

  // 3) 自适应二级子菜单（fitPopupSubmenu submenuAutoWidth）与全站右键收口契约核对
  {
    const ph = await createPopupHarness();
    ph.trigger.menuOptions = [{
      value: "copy", label: "复制", submenuKey: "copy-auto",
      submenuWidth: 112, submenuAutoWidth: true,
      submenu: [{ value: "id", label: "复制会话 ID", action: noop }],
    }];
    ph.popupMod.openPopup(ph.trigger);
    const popup = ph.popupMod.activePopup;
    popup.node._rect = { left: 100, right: 324, top: 100, bottom: 420, width: 224, height: 320 };
    const parentBtn = popup.list.querySelector("button");
    parentBtn._rect = { left: 100, right: 324, top: 200, bottom: 232, width: 224, height: 32 };
    popup.node.onkeydown({ target: parentBtn, key: "ArrowRight", preventDefault() {}, stopPropagation() {} });
    const subNode = popup.submenu.node;
    subNode._rect = { left: 0, right: 144, top: 0, bottom: 72, width: 144, height: 72 };
    ph.popupMod.fitPopup();
    assert.equal(subNode.style.width, "max-content");
    assert.equal(subNode.style.minWidth, "112px");
    assert.equal(subNode.style.left, "327px", "自适应复制子菜单优先向右贴父菜单 3px 展开");
  }

  assert.match(mediaMenuSrc, /popupWidth\s*=\s*COMPACT_CONTEXT_MENU_MIN_WIDTH/, "图片右键收口至 112px 紧凑下限");
  assert.match(actionsSrc, /trigger\.popupWidth\s*=\s*112/, "文件树右键收口至 112px 紧凑下限");
  assert.match(sessionToolsSrc, /tab\.popupWidth\s*=\s*112/, "标签页右键收口至 112px 紧凑下限");
  assert.match(markdownSrc, /link\.popupWidth\s*=\s*112/, "正文文件引用右键收口至 112px 紧凑下限");
  assert.match(listSrc, /submenuWidth:\s*112,\s*submenuAutoWidth:\s*true/, "侧栏复制二级子菜单开启 112px 自适应");
  assert.match(listSrc, /projectMenu\.popupWidth\s*=\s*112/, "侧栏项目菜单补齐 112px 下限");
  assert.match(queueSrc, /menu\.popupClassName\s*=\s*"queued-message-popup thread-row-popup"/, "排队消息菜单补齐 .thread-row-popup");
  assert.match(queueSrc, /value:\s*"remove",\s*icon:\s*"trash",\s*danger:\s*true/, "排队消息删除项补齐危险语义");
  assert.match(scheduledSrc, /menu\.popupClassName\s*=\s*"queued-message-popup thread-row-popup"/, "定时消息菜单补齐 .thread-row-popup");
  assert.match(scheduledSrc, /value:\s*"remove",\s*icon:\s*"trash",\s*danger:\s*true/, "定时消息删除项补齐危险语义");
  assert.match(sessionMenuSrc, /ui-menu session-related-menu session-related-menu-context thread-row-popup/, "侧边会话右键并入公共 .ui-menu.thread-row-popup 视觉");
  assert.match(sessionMenuSrc, /actionMenu\.style\.width\s*=\s*"max-content"/, "侧边会话右键改为紧凑自适应宽度");
  assert.match(appSrc, /installTextContextMenu\(\{\s*getQuoteAction:\s*resolveContextMenuQuoteAction\s*\}\)/, "主工作区与侧边 iframe 挂载统一文本右键菜单并注入引用动作解析");
  assert.match(previewSrc, /installTextContextMenu\(\)/, "独立文件预览窗挂载统一文本右键菜单");
  assert.doesNotMatch(desktopRs, /retain_context_menu_copy/, "桌面端 WebView2 彻底屏蔽原生系统右键菜单，不再放行原生 copy");
  assert.match(desktopRs, /COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ[\s\S]*?allows_service_url/, "桌面端仅对受信任本机来源用户主动操作放行剪贴板读取");
  assert.ok(
    styleCss.hasDeclaration(".menu-shortcut", "font-size", "var(--menu-description-font-size)"),
    "公共样式包含方案 B 快捷键提示规则",
  );
  assert.match(popupSrc, /option\.shortcut \|\| ""/, "弹层签名包含快捷键字段防止原位复用漏更新");
});


test("6 项新增公共组件（Switch/Checkbox/Textarea/Modal/Badge/Segmented/StateBlock）行为契约", async () => {
  const env = createDomEnv({ desktop: true });
  const loader = createHarnessModuleLoader({
    globals: {
      document: env.document,
      window: env.window,
      navigator: env.navigator,
      matchMedia: env.window.matchMedia,
      getComputedStyle: env.window.getComputedStyle,
      requestAnimationFrame: env.window.requestAnimationFrame,
      cancelAnimationFrame: env.window.cancelAnimationFrame,
      HTMLElement: DomNode,
    },
    mocks: {
      "ui/dom.js": { $: () => null, element: env.element, button: env.button },
      "ui/icons.js": { icon: name => env.element("span", `ui-icon ${name}`) },
      "ui/popup.js": { activePopup: null, closePopup: noop, closeAppMenus: noop },
    },
  });

  const [switchMod, checkboxMod, inputMod, dialogMod, badgeMod, segmentedMod, stateBlockMod] = await Promise.all([
    loader.importModule("ui/switch.js"),
    loader.importModule("ui/checkbox.js"),
    loader.importModule("ui/input.js"),
    loader.importModule("ui/dialog.js"),
    loader.importModule("ui/badge.js"),
    loader.importModule("ui/segmented.js"),
    loader.importModule("ui/state-block.js"),
  ]);

  // 1. Switch（纯控件、三态原生默认、加载态）与 Checkbox（纯控件、半选）
  const sw = switchMod.createSwitch({ indeterminate: true, ariaLabel: "允许工具，使用原生默认" });
  assert.equal(sw.className, "ui-switch");
  assert.equal(sw.getAttribute("role"), "checkbox");
  assert.equal(sw.getAttribute("aria-checked"), "mixed");
  switchMod.setSwitchState(sw, { checked: true, busy: true });
  assert.equal(sw.getAttribute("role"), "switch");
  assert.equal(sw.getAttribute("aria-checked"), "true");
  assert.equal(sw.getAttribute("aria-busy"), "true");

  const cb = checkboxMod.createCheckbox({ indeterminate: true, ariaLabel: "全选成员" });
  assert.equal(cb.className, "ui-checkbox");
  assert.equal(cb.indeterminate, true);
  assert.equal(cb.checked, false);

  // 2. Textarea（默认/等宽变体、空字符串显式赋值与错误态）
  const ta = inputMod.createTextarea({ mono: true, value: "", ariaInvalid: true, placeholder: "输入提示词" });
  assert.ok(ta.className.includes("ui-textarea") && ta.className.includes("ui-textarea--mono"));
  assert.equal(ta.value, "");
  assert.equal(ta.getAttribute("aria-invalid"), "true");

  // 3. Container Modal + 完整遮罩指针序列防拖选误关
  let modalClosed = 0;
  const triggerBtn = env.element("button", "trigger");
  env.document.activeElement = triggerBtn;
  const modal = dialogMod.createModalDialog({
    id: "test-modal",
    title: "测试弹窗",
    closeOnBackdrop: true,
    onClose: () => { modalClosed += 1; },
  });
  modal.dialog._rect = { left: 100, right: 500, top: 100, bottom: 400, width: 400, height: 300 };
  modal.open();
  assert.equal(modal.dialog.open, true);
  assert.equal(env.body.classList.contains("modal-open"), true);
  // 内容区按下拖到遮罩松手不得误关
  modal.dialog.dispatch("pointerdown", { target: modal.dialog, clientX: 200, clientY: 200 });
  modal.dialog.dispatch("pointerup", { target: modal.dialog, clientX: 20, clientY: 20 });
  assert.equal(modal.dialog.open, true, "弹窗内拖选文本滑出边界松手不得误关");
  // 遮罩按下但滑入内容再滑出松手也不得误关
  modal.dialog.dispatch("pointerdown", { target: modal.dialog, clientX: 20, clientY: 20 });
  modal.dialog.dispatch("pointermove", { target: modal.dialog, clientX: 200, clientY: 200 });
  modal.dialog.dispatch("pointerup", { target: modal.dialog, clientX: 20, clientY: 20 });
  assert.equal(modal.dialog.open, true, "遮罩按压中途滑入弹窗内容区不得关闭");
  // 完整按压并抬起都在遮罩上才关闭并恢复焦点
  modal.dialog.dispatch("pointerdown", { target: modal.dialog, clientX: 20, clientY: 20 });
  modal.dialog.dispatch("pointerup", { target: modal.dialog, clientX: 25, clientY: 25 });
  assert.equal(modal.dialog.open, false);
  assert.equal(modalClosed, 1);
  assert.equal(env.document.activeElement, triggerBtn, "关闭后应自动回焦触发按钮");

  // 4. Badge 与 Segmented（含方向键 / End / Home 键盘切换）
  const badge = badgeMod.createBadge({ label: "当前生效", variant: "primary", size: "sm", dot: true });
  assert.ok(badge.className.includes("ui-badge--primary") && badge.className.includes("ui-badge--sm"));
  assert.equal(badge.children[0].className, "ui-badge-dot");

  const segChanges = [];
  const seg = segmentedMod.createSegmented({
    value: "a",
    size: "sm",
    ariaLabel: "模式切换",
    options: [{ value: "a", label: "A" }, { value: "b", label: "B" }, { value: "c", label: "C" }],
    onChange: v => segChanges.push(v),
  });
  assert.equal(seg.root.getAttribute("role"), "tablist");
  assert.equal(seg.items[0].getAttribute("aria-selected"), "true");
  seg.root.dispatch("keydown", { key: "ArrowRight", target: seg.items[0] });
  assert.deepEqual(segChanges, ["b"]);
  assert.equal(seg.items[1].getAttribute("aria-selected"), "true");
  seg.root.dispatch("keydown", { key: "End", target: seg.items[1] });
  assert.deepEqual(segChanges, ["b", "c"]);
  seg.root.dispatch("keydown", { key: "Home", target: seg.items[2] });
  assert.deepEqual(segChanges, ["b", "c", "a"]);

  // 5. State Block（D+E 融合双密度：default / compact / error / loading）
  const errBlock = stateBlockMod.createStateBlock({
    kind: "error",
    density: "compact",
    title: "无法读取设置",
    description: "连接已中断",
    actions: [{ label: "重试", variant: "primary", onClick() {} }],
  });
  assert.ok(errBlock.root.className.includes("ui-state-block--error") && errBlock.root.className.includes("ui-state-block--compact"));
  assert.equal(errBlock.root.getAttribute("role"), "alert");
  assert.equal(errBlock.descNode.textContent, "连接已中断");
  stateBlockMod.updateStateBlock(errBlock, { kind: "loading", density: "default", description: "正在读取…" });
  assert.ok(errBlock.root.className.includes("ui-state-block--loading") && !errBlock.root.className.includes("ui-state-block--compact"));
  assert.equal(errBlock.iconWrap.children[0].className, "ui-spinner");
});


test("Antigravity 原生目标按 ACP 探测开放、拦截非法控制子命令且目标条严格只读", async () => {
  // 1. 动态能力探测（antigravityCommandSupported：严格按当前会话/项目工作区隔离，不读写同实例跨项目共享的 modelDefaults）
  {
    const env = createDomEnv({ desktop: true });
    const catalogs = new Map([
      ["context:antigravity:antigravity:local:thread:antigravity-1", { backend: "antigravity", nativeCapabilities: { goal: true } }],
      ["context:antigravity:antigravity:local:project:proj-a", { backend: "antigravity", nativeCapabilities: { goal: true } }],
      ["context:antigravity:antigravity:local:project:proj-b", { backend: "antigravity", nativeCapabilities: { goal: false } }],
    ]);
    const mainState = {
      creating: false,
      selectedId: "antigravity-1",
      thread: { id: "antigravity-1", backend: "antigravity", instanceId: "antigravity:local", capabilities: { goalComposer: false } },
    };

    const capLoader = createHarnessModuleLoader({
      globals: { document: env.document, window: env.window },
      mocks: {
        "ui/dom.js": { $: () => null, element: env.element, button: env.button },
        "core/pane-registry.js": { readMainSessionState: () => mainState },
        "features/composer/model-catalog.js": { modelContextKey: () => "antigravity:local" },
        "features/composer/skill-catalog.js": {
          skillCatalogs: catalogs,
          skillScopeKey: scope => `context:${scope}`,
        },
        "features/session/instances.js": {
          activeInstanceId: () => "antigravity:local",
          sessionInstances: [{ id: "antigravity:local", backend: "antigravity", label: "Antigravity · 本机", ready: true, legacyDefault: true }],
        },
        "features/session/capabilities.js": {
          antigravityThreadId: id => String(id || "").startsWith("antigravity-"),
          backendCapability: () => false,
          claudeThreadId: id => String(id || "").startsWith("claude-"),
          threadReadOnly: () => false,
        },
        "features/session/related.js": { relatedViewForThread: () => null },
      },
    });

    const [optionsStateMod, creationStateMod, actionCapMod] = await Promise.all([
      capLoader.importModule("features/composer/options-state.js"),
      capLoader.importModule("features/composer/creation-state.js"),
      capLoader.importModule("features/session/action-capabilities.js"),
    ]);
    creationStateMod.assignCreationBackend("antigravity");
    creationStateMod.setCreationInstanceId("antigravity:local");
    creationStateMod.setCreationProject("");
    optionsStateMod.setModelsScope("antigravity:local");
    optionsStateMod.setModelDefaults({ nativeCapabilities: { goal: true } });

    assert.equal(actionCapMod.antigravityCommandSupported("goal"), true, "会话未明确探测时沿用当前会话作用域 skillCatalogs 能力");
    mainState.thread.nativeCapabilities = { goal: false };
    assert.equal(actionCapMod.antigravityCommandSupported("goal"), false, "当前会话工作区已确认不支持时，不得被目录能力覆盖");
    mainState.thread.nativeCapabilities = { goal: null };
    assert.equal(actionCapMod.antigravityCommandSupported("goal"), true, "当前会话能力为 null（尚未探测）时允许回退当前会话工作区目录");
    catalogs.set("context:antigravity:antigravity:local:thread:antigravity-1", { backend: "antigravity", nativeCapabilities: { goal: false } });
    assert.equal(actionCapMod.antigravityCommandSupported("goal"), false, "工作区目录明确不支持时不得借共享 modelDefaults 或旧能力开放");
    catalogs.delete("context:antigravity:antigravity:local:thread:antigravity-1");
    mainState.thread.capabilities.goalComposer = true;
    assert.equal(actionCapMod.antigravityCommandSupported("goal"), true, "无工作区目录记录时可回退当前会话 capabilities");

    // 新建会话按项目工作区隔离：项目 A 开启，切到项目 B（或未探测项目 C）绝不从 modelDefaults 泄漏
    mainState.creating = true;
    mainState.selectedId = "";
    creationStateMod.setCreationProject("proj-a");
    assert.equal(actionCapMod.antigravityCommandSupported("goal"), true, "新建会话命中项目 A 的工作区目录时开放");
    creationStateMod.setCreationProject("proj-b");
    assert.equal(actionCapMod.antigravityCommandSupported("goal"), false, "切到项目 B 不得被项目 A 或共享 modelDefaults 污染");
    creationStateMod.setCreationProject("proj-unprobed");
    assert.equal(actionCapMod.antigravityCommandSupported("goal"), false, "未探测项目即使 modelDefaults.nativeCapabilities.goal=true 也必须保持关闭");
    assert.ok(optionsStateMod.modelCatalogCacheVersion >= 8, "AGY 动态能力变更后须递增 modelCatalogCacheVersion 清理旧硬编码缓存");
  }

  // 2. 非法 /goal 控制子命令防呆与 goalPrefix / goalComposerReason 护栏
  {
    const env = createDomEnv({ desktop: true });
    const mainState = {
      creating: false,
      selectedId: "antigravity-1",
      thread: { id: "antigravity-1", backend: "antigravity", instanceId: "antigravity:local", status: { type: "idle" }, goal: null, capabilities: { goalComposer: true } },
    };
    let activeThreadFlag = false;

    const composerLoader = createHarnessModuleLoader({
      globals: { document: env.document, window: env.window },
      mocks: {
        "ui/dom.js": { $: () => null, element: env.element, button: env.button },
        "ui/notice.js": { notice: noop },
        "core/pane-registry.js": {
          readMainSessionState: () => mainState,
          getMainPaneComposer: () => null,
          isWorkspaceVisible: () => true,
        },
        "core/stores.js": { recoveryStore: { get: async () => null, put: asyncNoop, remove: asyncNoop } },
        "features/conversation/compaction.js": { compactionLocked: () => false },
        "features/conversation/pending-state.js": { pending: null, validSkillSelection: () => true },
        "features/conversation/receipt-context.js": { goalReceiptStorageKey: () => "" },
        "features/messages/message-edit.js": { editingMessage: null },
        "features/queue/state.js": { editingQueuedMessage: null },
        "features/session/action-capabilities.js": {
          antigravityCommandSupported: () => true,
          claudeCommandSupported: () => false,
        },
        "features/session/capabilities.js": {
          backendConnected: () => true,
          isActiveThread: () => activeThreadFlag,
          isAntigravity: () => true,
          isClaude: () => false,
          temporarySideThread: () => false,
          threadReadOnly: () => false,
          threadReadOnlyMessage: () => "",
        },
        "features/sidebar/deletion-state.js": {
          threadDeleted: () => false,
          threadDeletionLocked: () => false,
        },
      },
    });

    const [stateMod, rulesMod, goalStateMod, goalComposerMod] = await Promise.all([
      composerLoader.importModule("core/state.js"),
      composerLoader.importModule("features/composer/composer-rules.js"),
      composerLoader.importModule("features/goal/state.js"),
      composerLoader.importModule("features/goal/composer.js"),
    ]);
    stateMod.setConnected(true);
    stateMod.setSession({ device: { id: "dev-1", createdAtMs: 1 }, readOnly: false, capabilities: { goalComposer: true } });

    const typedGoalPrefix = (text, skills = []) => rulesMod.resolveTypedGoalPrefix(text, {
      backend: "antigravity",
      backendGoalReady: true,
      selectedSkills: skills,
      unsupportedGoalControl: goalStateMod.antigravityUnsupportedGoalControl,
    });
    for (const blocked of ["/goal", "/goal clear", "/goal PAUSE", "/goal resume", "/goal edit"]) {
      assert.ok(goalStateMod.antigravityUnsupportedGoalControl(blocked), `应拦截 ${blocked}`);
      assert.equal(typedGoalPrefix(blocked), null, `${blocked} 不应被当作有效目标前缀`);
    }
    for (const blockedArg of ["clear", "pause", "resume", "edit", "/goal", "/goal clear", "/goal pause"]) {
      assert.ok(goalStateMod.antigravityUnsupportedGoalControl(blockedArg, { goalMode: true }), `目标模式下应拦截 ${blockedArg}`);
    }
    assert.equal(goalStateMod.antigravityUnsupportedGoalControl("/goal 修好所有单测"), "");
    assert.deepEqual({ start: typedGoalPrefix("/goal 修好所有单测").start, end: typedGoalPrefix("/goal 修好所有单测").end }, { start: 0, end: 6 });
    assert.deepEqual({ start: typedGoalPrefix("  /goal 修好所有单测").start, end: typedGoalPrefix("  /goal 修好所有单测").end }, { start: 0, end: 8 }, "前导空白 /goal 与后端解析保持一致");
    assert.equal(goalStateMod.antigravityUnsupportedGoalControl("/goals 列出目标"), "", "不得误伤 /goals 技能");
    assert.equal(goalStateMod.antigravityUnsupportedGoalControl("/gooal 测试"), "", "仅匹配精确 /goal，不误把 /gooal 当控制命令");
    assert.equal(typedGoalPrefix("/gooal 测试"), null, "Antigravity 不把 /gooal 识别为目标前缀，与后端保持一致");
    assert.ok(goalStateMod.antigravityUnsupportedGoalControl("/goal clear", { hasAttachments: true }), "带附件同样拦截 /goal clear，避免文本块穿透到 agy");
    assert.equal(goalStateMod.antigravityUnsupportedGoalControl("/goal 按图修好样式", { hasAttachments: true }), "", "带附件发送合法目标正文应正常放行");

    activeThreadFlag = true;
    assert.match(goalComposerMod.goalComposerReason(), /等待 Antigravity 结束当前执行/);
    activeThreadFlag = false;
    mainState.thread.goal = { objective: "进行中目标", status: "active", source: "antigravity" };
    assert.match(goalComposerMod.goalComposerReason(), /当前轮次正在执行原生目标/);
  }

  // 3. AGY 单轮运行态目标条严格只读（隐藏编辑/暂停/删除按钮，不启动编辑或状态更新）
  {
    const env = createDomEnv({ desktop: true });
    const goalRoot = env.element("div");
    const apiCalls = [];
    const agyGoal = { objective: "修好所有单测", status: "active", createdAt: 100, updatedAt: 100, source: "antigravity" };
    const agyThread = {
      id: "antigravity-1",
      backend: "antigravity",
      goal: agyGoal,
      capabilities: { goalComposer: true, goalPause: false, goalResume: false, goalClear: false, goalEdit: false },
    };
    const mainState = { selectedId: "antigravity-1", creating: false, thread: agyThread };

    const goalLoader = createHarnessModuleLoader({
      globals: { document: env.document, window: env.window, setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
      mocks: {
        "ui/dom.js": { $: () => null, element: env.element, button: env.button },
        "ui/button.js": { createButton: ({ label, onClick } = {}) => env.button(label || "", label || "", onClick) },
        "ui/dialog.js": { confirmAction: async () => true, createModalDialog: () => ({ open: noop, close: noop, dialog: env.element("dialog") }) },
        "ui/icons.js": { icon: env.icon },
        "ui/input.js": { createTextarea: () => env.element("textarea") },
        "ui/notice.js": { notice: noop },
        "core/pane-registry.js": {
          readMainSessionState: () => mainState,
          getMainConversationPane: () => ({ state: mainState, threadId: "antigravity-1", visible: true, disposed: false }),
          getMainPaneRef: () => goalRoot,
          isWorkspaceVisible: () => true,
        },
        "features/api.js": {
          api: async (path, payload) => { apiCalls.push({ path, payload }); return { ok: true }; },
          operationErrorState: () => "failed",
          receiptResultState: () => "completed",
        },
        "features/composer/send-state.js": { pendingFeedbackReady: () => false },
        "features/session/capabilities.js": {
          backendConnected: () => true,
          isAntigravity: () => true,
          isClaude: () => false,
          threadReadOnly: () => false,
        },
        "features/session/thread-cache.js": { currentThreadDisplay: () => agyThread },
        "features/conversation/receipt-context.js": { receiptNotice: noop },
      },
    });
    const [stateMod, goalStatusMod] = await Promise.all([
      goalLoader.importModule("core/state.js"),
      goalLoader.importModule("features/goal/status.js"),
    ]);
    stateMod.setConnected(true);
    stateMod.setSession({ device: { id: "dev-1", createdAtMs: 1 }, readOnly: false });

    const ctrl = goalStatusMod.createGoalStatusController({
      root: goalRoot,
      capabilities: { fullGoalControls: true },
      getThreadId: () => "antigravity-1",
      activeThread: () => agyThread,
      activeBackend: () => "antigravity",
      isGoalSupported: () => true,
    });
    registerCleanup(() => ctrl.dispose());
    ctrl.render();

    const controls = goalRoot.querySelector(".goal-controls");
    assert.ok(controls, "应渲染目标控制条容器");
    assert.equal(controls.hidden, true, "AGY 只读目标必须隐藏全部编辑/暂停/删除按钮");
    // 即使强行触发暂停/删除按钮回调，changeGoalState 也必须立即拦截不派发 updateGoal
    for (const btn of controls.querySelectorAll(".goal-action-button")) {
      btn.disabled = false;
      btn.click();
    }
    await settle();
    assert.equal(apiCalls.length, 0, "AGY 只读目标不得派发 updateGoal");
  }

  const [statusSource, sendCtrlSource, liveIngestSource, readerSource] = await Promise.all([
    readHarnessAsset("features/goal/status.js"),
    readHarnessAsset("features/composer/session-send-controller.js"),
    readHarnessAsset("features/conversation/live-ingest.js"),
    readHarnessAsset("features/conversation/session-reader.js"),
  ]);
  assert.match(statusSource, /const agyReadOnly = goal\?\.source === "antigravity"/);
  assert.match(statusSource, /controls\.hidden = threadReadOnly\(\) \|\| !canEdit && !canToggle && !canDelete/);
  assert.match(statusSource, /当前轮次由 Antigravity 原生 \/goal 执行/);
  // 用户要求（2026-12-09）：排队消息取回后直接转为普通草稿，发送时统一经 session-send-controller.js 校验 Antigravity 非法 /goal 子命令。
  assert.match(sendCtrlSource, /antigravityUnsupportedGoalControl\(/, "普通发送与取回排队草稿发送均须校验 Antigravity 非法 /goal 子命令");
  assert.match(liveIngestSource, /method === "thread\/settings\/updated"[\s\S]*?params\.nativeCapabilities/, "前端须经 live-ingest 响应服务端实时推送的 nativeCapabilities 能力变更");
  assert.match(readerSource, /method === "thread\/settings\/updated"/, "SessionReader 须在 thread/settings/updated 后刷新面板输入区能力");
});


test("侧栏后台任务实时同步与三实例持久化异常/等待状态映射一致", async () => {
  const h = await createSidebarHarness();
  const mkRow = extra => ({
    id: "codex-bg-1",
    title: "后台命令",
    cwd: "C:/repo",
    status: { type: "idle" },
    hasUnreadTurn: false,
    updatedAt: Date.now(),
    ...extra,
  });
  h.stateMod.setSidebar({
    recent: [mkRow()],
    pinnedThreads: [],
    projects: [{ id: "p1", name: "repo", cwd: "C:/repo", threads: [mkRow()] }],
    recentPriorityIds: [],
    recentPriorityClearableIds: [],
    preferences: { mode: "recent", chats: "updated_at", pinned: "manual", projects: "manual" },
  });

  // 1) 独立克隆对象跨最近/项目列表同步；undefined -> [] 不触发多余重绘，elapsedMs 推进不重绘，1->2/撤旧摘要准确重绘。
  h.listMod.renderSidebar();
  assert.equal(h.root.querySelector(".thread-state"), null);
  assert.equal(
    h.listStateMod.applySidebarThreadBackgroundTasks("codex-bg-1", []),
    false,
    "未预热会话首次 undefined -> [] 不得触发多余全侧栏重绘",
  );
  assert.equal(
    h.listStateMod.applySidebarThreadBackgroundTasks("codex-bg-1", normalizeBackgroundTasks([{ id: "B", status: "running", elapsedMs: 1000 }])),
    true,
  );
  h.listMod.renderSidebar();
  let bgIcon = h.root.querySelector(".thread-state");
  assert.equal(bgIcon?.dataset.icon, "terminal");
  assert.match(bgIcon?.title || "", /后台任务运行中 · 1 项/);
  assert.equal(
    h.listStateMod.applySidebarThreadBackgroundTasks("codex-bg-1", normalizeBackgroundTasks([{ id: "B", status: "running", elapsedMs: 4000 }])),
    false,
    "仅 elapsedMs 变化不应触发侧栏重绘",
  );
  assert.equal(
    h.listStateMod.applySidebarThreadBackgroundTasks("codex-bg-1", normalizeBackgroundTasks([
      { id: "B", status: "running", elapsedMs: 4000 },
      { id: "C", status: "running", elapsedMs: 500 },
    ])),
    true,
    "后台任务从 1 项增至 2 项须触发侧栏刷新",
  );
  h.listMod.renderSidebar();
  bgIcon = h.root.querySelector(".thread-state");
  assert.match(bgIcon?.title || "", /后台任务运行中 · 2 项/);
  assert.equal(h.listStateMod.applySidebarThreadBackgroundTasks("codex-bg-1", []), true);
  h.listMod.renderSidebar();
  assert.equal(h.root.querySelector(".thread-state"), null);

  // 旧字符串摘要被空明细撤下须返回 true。
  h.stateMod.sidebar.recent = [mkRow({ backgroundTasks: "1 shell" })];
  h.stateMod.sidebar.projects[0].threads = [mkRow({ backgroundTasks: "1 shell" })];
  assert.equal(h.listStateMod.applySidebarThreadBackgroundTasks("codex-bg-1", []), true);

  // 2) PC 侧栏 error 行悬停 title.title 同步展示“触发流量限制”/“执行失败”，已读后仍保留红三角。
  h.setSessionTypeVisible(() => true);
  const failedRow = {
    id: "claude-1",
    backend: "claude",
    title: "限流会话",
    cwd: "C:/repo",
    status: { type: "idle" },
    hasUnreadTurn: false,
    lastTurnOutcome: { turnId: "t1", status: "failed", kind: "rateLimit" },
    priority: { active: false, attentionState: "error", error: true },
    updatedAt: Date.now(),
  };
  h.stateMod.sidebar.recent = [failedRow];
  h.stateMod.sidebar.projects[0].threads = [{ ...failedRow }];
  h.listMod.renderSidebar();
  const errLink = h.root.querySelector(".thread-link");
  const errState = h.root.querySelector(".thread-state");
  assert.equal(errState?.dataset.icon, "warning");
  assert.match(errLink?.title || "", /触发流量限制/, "PC 鼠标悬停红三角行须能看见限流/失败文案");

  // 3) normalizeTurnOutcome 与后端 service_history::latest_turn_outcome 口径一致。
  assert.equal(
    h.listStateMod.normalizeTurnOutcome({ id: "t1", status: "failed", error: { upstreamStatusCode: "429" } }).kind,
    "rateLimit",
  );
  assert.equal(
    h.listStateMod.normalizeTurnOutcome({ id: "t2", status: "failed", error: { nativeMessage: "RESOURCE_EXHAUSTED" } }).kind,
    "rateLimit",
  );
  assert.equal(
    h.listStateMod.normalizeTurnOutcome({ id: "t3", status: "failed", error: { statusCode: 429, message: "insufficient_quota" } }).kind,
    "failed",
    "计费余额不足不误判为流量限制",
  );
  assert.equal(
    h.listStateMod.normalizeTurnOutcome({ id: "t4", status: "failed", error: { statusCode: 429, statusCodeSource: "localFallback", message: "boom" } }).kind,
    "failed",
  );
  const interrupted = h.listStateMod.normalizeTurnOutcome({
    id: "t5",
    status: "interrupted",
    error: { message: "服务曾重启，请核对上下文后继续；未自动重发消息" },
  });
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.kind, "interrupted");

  // 4) Antigravity 仅凭 status.activeFlags 时准确区分问答回复与未知等待，不再硬编码猜成审批。
  const agyReply = sessionStatusPresentation({
    id: "antigravity-2",
    status: { type: "waiting", activeFlags: ["waitingOnUserInput"] },
    requests: [],
    priority: { attentionState: "waiting" },
  });
  assert.equal(agyReply.state, "reply");
  assert.equal(agyReply.icon, "chatMore");
  const agyUnknown = sessionStatusPresentation({
    id: "antigravity-3",
    status: { type: "waiting", activeFlags: [] },
    requests: [],
    priority: { attentionState: "waiting" },
  });
  assert.equal(agyUnknown.state, "waiting");
  assert.equal(agyUnknown.icon, "chatMore");

  // 5) 源码契约核对（UI-001）：会话标题区与只读子智能体顶部元信息条已彻底去除状态图标，
  //    同时 live-ingest / history / session-model 仍保留 lastTurnOutcome 同步（供侧栏与侧边标签展示红三角）与 backgroundTaskItems 快照保护。
  const [shellSource, threadDisplaySource, paneSource, selectionSource, liveIngestSource, historySource, modelSource] = await Promise.all([
    readHarnessAsset("features/shell.js"),
    readHarnessAsset("features/session/thread-display.js"),
    readHarnessAsset("features/conversation/conversation-pane.js"),
    readHarnessAsset("features/conversation/selection.js"),
    readHarnessAsset("features/conversation/live-ingest.js"),
    readHarnessAsset("features/conversation/history.js"),
    readHarnessAsset("features/conversation/session-model.js"),
  ]);
  assert.doesNotMatch(shellSource, /id="thread-state"|thread-state-header/);
  assert.doesNotMatch(threadDisplaySource, /renderOutcomeMarker/);
  assert.doesNotMatch(paneSource, /thread-state-header|outcomeSlot/);
  assert.doesNotMatch(selectionSource, /renderOutcomeMarker/);
  assert.doesNotMatch(historySource, /renderOutcomeMarker/);
  assert.match(liveIngestSource, /lastTurnOutcome:\s*null/);
  assert.match(modelSource, /!Object\.hasOwn\(latest, "backgroundTaskItems"\)/);
});


test("三端排队判定口径统一：Claude 共享直发附带 queuedMessages 不误判排队，真正入队仍返回 true", async () => {
  const env = createDomEnv({ desktop: true });
  let rendered = 0, scheduled = 0, appliedSnapshots = 0, reloadedQueue = 0;
  const mainState = { selectedId: "claude-1", queueVersion: 1, thread: { id: "claude-1" }, turns: new Map() };
  const mainPane = {
    primaryMain: true,
    threadId: "claude-1",
    state: mainState,
    applyQueueSnapshot: () => { appliedSnapshots += 1; return { applied: true, needsReload: false }; },
    reloadQueue: async () => { reloadedQueue += 1; },
    scheduleMessages: noop,
  };
  const loader = createHarnessModuleLoader({
    globals: { document: env.document, window: env.window },
    mocks: {
      "attachments.js": { renderQueuedMessageAttachments: () => null },
      "diagnostics.js": { recordDiagnostic: noop },
      "platform.js": { performAndroidHapticFeedback: noop },
      "ui/dom.js": { $: () => null, element: env.element, button: env.button },
      "ui/icons.js": { icon: env.icon },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, togglePopup: noop },
      "core/pane-registry.js": {
        readMainSessionState: () => mainState,
        getMainConversationPane: () => mainPane,
        getConversationPanesForThread: () => [mainPane],
        getSubscribedConversationPanes: () => [mainPane],
      },
      "features/conversation/event-sync.js": { scheduleReload: () => { scheduled += 1; } },
      "features/conversation/live-store.js": { getLiveThreadStore: () => null },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => noop,
        captureReceiptOwner: () => ({}),
        receiptActivityForThread: () => null,
        receiptNotice: noop,
      },
      "features/conversation/receipt-registry.js": { receiptForPayload: () => null },
      "features/conversation/session-model.js": {
        isVersionedQueueSnapshot: result => typeof result?.queueEpoch === "string",
      },
      "features/queue/sent-display.js": {
        confirmSendDisplay: (_payload, result) => result?.deliveryState === "accepted",
        reconcileSentMessageDisplays: noop,
        sentMessageDisplayFor: () => null,
      },
    },
  });

  const [actionsMod, queueMod] = await Promise.all([
    loader.importModule("core/actions.js"),
    loader.importModule("features/queue/queue.js"),
  ]);
  actionsMod.registerActions({
    renderMessages: () => { rendered += 1; },
  });

  const claudeDirect = queueMod.applyQueuedSendResult("claude-1", {
    ok: true, threadId: "claude-1", deliveryState: "accepted",
    queuedMessages: [], queueEpoch: "ep-1", queueRevision: 3, clientUserMessageId: "c-1",
  }, 1, { threadId: "claude-1", clientUserMessageId: "c-1", prompt: "hi" }, mainPane);
  assert.equal(claudeDirect, false, "Claude 共享直发附带空队列快照不得误判为排队");
  assert.equal(rendered, 1);
  assert.equal(scheduled, 0, "直发分支不应额外埋设 450ms scheduleReload 撞车");
  assert.equal(appliedSnapshots, 1, "直发回包中的最新队列快照仍须同步");
  assert.equal(reloadedQueue, 0);

  assert.equal(queueMod.isQueuedSendResult({ ok: true, threadId: "claude-1", deliveryState: "queued", queuedMessages: [{ id: "q1" }] }), true);
  assert.equal(queueMod.isQueuedSendResult({ ok: true, threadId: "codex-1", deliveryState: "accepted", turnId: "t1" }), false);
  assert.equal(queueMod.isQueuedSendResult({ ok: true, threadId: "codex-1", deliveryState: "queued", queuedMessages: [{ id: "q1" }] }), true);
  assert.equal(queueMod.isQueuedSendResult({ ok: true, threadId: "antigravity-1", deliveryState: "accepted", turnId: "agy-t1" }), false);
  assert.equal(queueMod.isQueuedSendResult({ ok: true, threadId: "antigravity-1", queued: true, queuedMessages: [{ id: "q1" }] }), true);
  assert.equal(queueMod.isQueuedSendResult({ ok: true, threadId: "main", deliveryState: "accepted", queueSyncPending: true, queuedMessages: [] }), true);
  const queueSrc = await readHarnessAsset("features/queue/queue.js");
  assert.ok(queueSrc.includes("function isQueuedSendResult"));
});


test("同步中判定与提前释放：AGY/三端已有思考或回复、或直发已可见时立即释放同步中，不压住停止入口", async () => {
  const loader = createHarnessModuleLoader({
    mocks: {
      "ui/dialog.js": { confirmAction: async () => false },
      "features/api.js": { api: async () => ({}) },
    },
  });
  const { sendSyncSatisfied } = await loader.importModule("features/composer/send-state.js");

  // 1) 新建会话尚未切入或目标会话未加载且尚无回复：继续显示“同步中…”
  assert.equal(sendSyncSatisfied({ threadId: "antigravity-1", turnId: "agy-t1" }, {
    creating: true, selectedId: null, thread: null, turns: new Map(), active: false,
  }), false);
  assert.equal(sendSyncSatisfied({ threadId: "antigravity-1", turnId: "agy-t1" }, {
    creating: false, selectedId: "antigravity-1", thread: null, turns: new Map(), active: false,
  }), false);

  // 2) AGY 已有“思考中”（reasoning）或回复（agentMessage）到达：即便 thread 尚未读完，也立即满足同步
  const thinkingTurns = new Map([["agy-t1", {
    id: "agy-t1", status: "inProgress",
    items: [{ id: "u1", type: "userMessage", clientId: "c1" }, { id: "r1", type: "reasoning", summary: ["思考中"] }],
  }]]);
  assert.equal(sendSyncSatisfied({ threadId: "antigravity-1", turnId: "agy-t1", clientUserMessageId: "c1" }, {
    creating: false, selectedId: "antigravity-1", thread: null, turns: thinkingTurns, active: true,
  }), true, "AGY 已进入思考中且已处于执行态（可显示停止按钮）时不得继续停留同步中");
  assert.equal(sendSyncSatisfied({ threadId: "antigravity-1", turnId: "agy-t1", clientUserMessageId: "c1" }, {
    creating: false, selectedId: "antigravity-1", thread: null, turns: thinkingTurns, active: false,
  }), false, "新建会话 thread 尚未加载且非执行态时不得提前释放为无响应的假发送按钮");

  // 2b) 指定明确 turnId 尚未到达时，不能误匹配尚未收敛的旧 inProgress 轮次
  const staleRunningTurns = new Map([["agy-prev-running", {
    id: "agy-prev-running", status: "inProgress",
    items: [{ id: "u-prev", type: "userMessage", clientId: "old" }, { id: "r-prev", type: "reasoning", summary: ["旧轮次思考"] }],
  }]]);
  assert.equal(sendSyncSatisfied({ threadId: "antigravity-1", turnId: "agy-new-turn", clientUserMessageId: "new-c" }, {
    creating: false, selectedId: "antigravity-1", thread: { id: "antigravity-1" }, turns: staleRunningTurns, active: false,
  }), false, "明确指定 turnId 时不得误匹配其他旧 inProgress 轮次");

  // 3) 旧的已完成历史轮次不能误判为本次发送已同步
  const oldTurns = new Map([["agy-t0", {
    id: "agy-t0", status: "completed",
    items: [{ id: "u0", type: "userMessage", clientId: "old" }, { id: "a0", type: "agentMessage", text: "旧回复" }],
  }]]);
  assert.equal(sendSyncSatisfied({ threadId: "antigravity-1", turnId: "agy-t1", clientUserMessageId: "c1" }, {
    creating: false, selectedId: "antigravity-1", thread: { id: "antigravity-1" }, turns: oldTurns, active: false,
  }), false);

  // 4) 目标会话已加载且处于执行中（需立即开放停止入口）或本次直发已确认入正文：立即满足同步
  assert.equal(sendSyncSatisfied({ threadId: "codex-1", turnId: "t2" }, {
    creating: false, selectedId: "codex-1", thread: { id: "codex-1" }, turns: new Map(), active: true,
  }), true);
  assert.equal(sendSyncSatisfied({ threadId: "claude-1", sendDisplay: { confirmed: true } }, {
    creating: false, selectedId: "claude-1", thread: { id: "claude-1" }, turns: new Map(), active: false,
  }), true);
});


test("新建会话迁移活动归属、已有会话直发立即释放且同步失败不污染成功埋点", async () => {
  const buildHarness = async ({ withSendDisplay = true, queueSendRecovery = true } = {}) => {
    const env = createDomEnv({ desktop: true });
    const prompt = env.element("textarea");
    prompt.id = "prompt";
    prompt.value = "你好，测试发送";
    const projectSelect = env.element("select");
    projectSelect.id = "project-select";
    projectSelect.value = "proj-1";
    const permissionsBtn = env.element("button");
    const queueArea = env.element("div");

    const actions = [];
    const reads = [];
    const notices = [];
    const timingEvents = [];
    const diagnostics = [];
    const reloadDeferred = deferred();
    const createSelectDeferred = deferred();
    let nextId = 0;
    let activeNow = false;

    const mainState = {
      selectedId: null,
      creating: true,
      thread: null,
      turns: new Map(),
      bindingEpoch: 1,
      selectionVersion: 1,
      queueVersion: 1,
      historyInitialized: true,
    };

    let stateMod, actionsMod, draftsMod, creationStateMod, pendingMod, sendStateMod, sendCtrlMod, sentDisplayMod, queueMod, receiptContextMod;

    const mainPane = {
      id: "main",
      primaryMain: true,
      mode: "main",
      disposed: false,
      state: mainState,
      get threadId() { return mainState.selectedId || ""; },
      get bindingEpoch() { return mainState.bindingEpoch; },
      capabilities: {
        writable: true,
        composer: true,
        allowCreating: true,
        fixedThread: false,
        queuedEdit: true,
      },
      isActiveThread: () => activeNow,
      reloadThread: () => { reads.push("thread"); return reloadDeferred.promise; },
      reloadQueue: asyncNoop,
      scheduleMessages: noop,
      handleReceiptChanged: noop,
      composer: {
        setSelectedFileMentions: noop,
        setSelectedInlineQuotes: noop,
        clearQuotes: noop,
      },
      applyQueueSnapshot: () => ({ applied: true, needsReload: false }),
    };

    const activeBackend = () => (mainState.creating
      ? creationStateMod.creationBackend
      : (mainState.selectedId?.startsWith("claude") ? "claude" : "antigravity"));
    const activeInstanceId = () => (mainState.creating
      ? creationStateMod.creationInstanceId
      : `${activeBackend()}:local`);

    const loader = createHarnessModuleLoader({
      globals: {
        document: env.document,
        window: env.window,
        navigator: env.navigator,
        localStorage: createMemoryStorage(),
        sessionStorage: createMemoryStorage(),
        setTimeout: () => 1,
        clearTimeout: noop,
      },
      mocks: {
        "diagnostics.js": { recordDiagnostic: (name, fields) => diagnostics.push({ name, fields }) },
        "attachments.js": { renderQueuedMessageAttachments: () => null },
        "platform.js": { performAndroidHapticFeedback: noop },
        "ui/dom.js": {
          $: sel => {
            if (sel === "#prompt") return prompt;
            if (sel === "#project-select") return projectSelect;
            if (sel === "#permission-button") return permissionsBtn;
            if (sel === "#queued-area") return queueArea;
            return null;
          },
          element: env.element,
          button: env.button,
        },
        "ui/dialog.js": { confirmAction: async () => true },
        "ui/notice.js": {
          notice: msg => notices.push(msg),
          syncNoticeOwner: noop,
        },
        "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, renderPopup: noop, togglePopup: noop },
        "ui/icons.js": { icon: env.icon },
        "ui/tooltip.js": { composerTooltips: { update: noop } },
        "core/util.js": { randomId: () => `send-${++nextId}` },
        "core/stores.js": {
          readCache: { get: async () => null, put: asyncNoop, remove: asyncNoop },
          recoveryStore: { activate: asyncNoop, put: asyncNoop, remove: asyncNoop, clear: asyncNoop, list: async () => [], listMany: async () => [[], [], [], [], []] },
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
            const d = deferred();
            actions.push({ path, payload, requestId, ...d });
            return d.promise;
          },
          operationErrorState: err => err?.operationState || (err?.outcomeUnknown ? "unknown" : "failed"),
          receiptResultState: r => r?.state || "unknown",
        },
        "features/composer/prompt-editor.js": {
          composerPrompt: text => text,
          focusPromptEditor: noop,
          promptPlainText: el => el?.value || "",
          resizeEditorInput: noop,
          sameSkills: () => true,
          serializeComposerPromptParts: text => ({
            prompt: text,
            skills: [],
            fileMentions: [],
            fileMentionsWithRanges: [],
            inlineQuotes: [],
            inlineQuotesWithRanges: [],
          }),
          syncSelectedSkillsFromPrompt: noop,
          writePromptContent: (el, val) => { if (el) el.value = String(val ?? ""); },
        },
        "features/composer/selected-skills.js": { renderSelectedSkills: noop },
        "features/composer/metrics.js": { tokenCount: () => 0, resetComposerMetrics: noop },
        "features/composer/send-timing.js": {
          beginSendTiming: () => ({
            now: () => 10,
            setContext: patch => timingEvents.push({ type: "context", ...patch }),
            markStage: (name, ms) => timingEvents.push({ type: "stage", name, ms }),
            markAccepted: () => timingEvents.push({ type: "accepted" }),
            markVisible: () => timingEvents.push({ type: "visible" }),
            flush: () => timingEvents.push({ type: "flush" }),
          }),
          observeSendTimingQueue: noop,
        },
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
        "features/composer/new-chat-settings.js": {
          codexCreationDefaultsKey: () => "",
          loadCodexCreationDefaults: async () => null,
          newAntigravityPermissionMode: () => "",
          newChatPreferenceScope: () => "",
          newClaudePermissionMode: () => "",
          newCodexPermissionMode: () => "",
          rememberedNewChatModel: () => null,
          rememberedNewChatSettings: () => ({}),
          selectCreatedThread: async newId => {
            mainState.selectedId = newId;
            mainState.creating = false;
            mainState.thread = null;
            receiptContextMod.syncReceiptActivity();
            await createSelectDeferred.promise;
          },
        },
        "features/composer/permissions.js": { loadInstancePermissionCatalog: async () => null },
        "features/session/capabilities.js": {
          activeBackend: () => activeBackend(),
          antigravityThreadId: id => typeof id === "string" && id.startsWith("antigravity-"),
          backendCapability: () => true,
          backendConnected: () => true,
          claudeThreadId: id => typeof id === "string" && id.startsWith("claude-"),
          conversationBackend: t => t?.backend || activeBackend(),
          isActiveThread: () => activeNow,
          isAntigravity: () => activeBackend() === "antigravity",
          isClaude: () => activeBackend() === "claude",
          normalizeRelatedView: v => v,
          privateInputScope: s => (s?.device ? JSON.stringify([s.device.id, s.device.createdAtMs ?? null]) : null),
          threadReadOnly: () => false,
          validRelatedThreadId: id => typeof id === "string" && id.length > 0,
        },
        "features/session/instances.js": {
          activeInstanceId: () => activeInstanceId(),
          conversationInstanceId: () => activeInstanceId(),
          sessionInstanceEnabled: () => true,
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
        "features/conversation/event-sync.js": { scheduleReload: noop },
        "features/conversation/live-store.js": { clearLiveThreadStores: noop, getLiveThreadStore: () => null },
        "features/conversation/session-model.js": {
          isVersionedQueueSnapshot: r => typeof r?.queueEpoch === "string",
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
        "features/goal/composer.js": { antigravityUnsupportedGoalControl: () => "", goalComposerReason: () => "" },
        "features/goal/composer-submission.js": { applyGoalComposerReceipt: asyncNoop, updateGoalComposerPending: noop },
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
        ...(withSendDisplay ? {} : {
          "features/queue/sent-display.js": {
            rememberSendDisplay: () => null,
            confirmSendDisplay: () => false,
            finishSendDisplay: noop,
            reconcileSentMessageDisplays: noop,
            sentMessageDisplayFor: () => null,
            withSentMessageDisplays: () => [],
          },
        }),
      },
    });

    [
      stateMod, actionsMod, draftsMod, creationStateMod, pendingMod, sendStateMod,
      sendCtrlMod, sentDisplayMod, queueMod, receiptContextMod,
    ] = await Promise.all([
      loader.importModule("core/state.js"),
      loader.importModule("core/actions.js"),
      loader.importModule("features/composer/drafts.js"),
      loader.importModule("features/composer/creation-state.js"),
      loader.importModule("features/conversation/pending.js"),
      loader.importModule("features/composer/send-state.js"),
      loader.importModule("features/composer/session-send-controller.js"),
      withSendDisplay ? loader.importModule("features/queue/sent-display.js") : Promise.resolve(null),
      loader.importModule("features/queue/queue.js"),
      loader.importModule("features/conversation/receipt-context.js"),
    ]);

    stateMod.setSession({
      device: { id: "device-a", createdAtMs: 1 },
      readOnly: false,
      serviceConnected: true,
      runtime: { mode: "queue" },
      capabilities: { queueSendRecovery, compactionQueueSend: true },
    });
    stateMod.setConnected(true);
    stateMod.setTransportConnected(true);
    stateMod.setNativeConnectionVersion(1);
    creationStateMod.assignCreationBackend("antigravity");
    creationStateMod.setCreationInstanceId("antigravity:local");
    creationStateMod.setCreationProject("proj-1");
    draftsMod.setRecoveryScope('["device-a",1]');

    actionsMod.registerActions({
      mutate: (...args) => pendingMod.mutate(...args),
      applyQueuedSendResult: (...args) => queueMod.applyQueuedSendResult(...args),
      loadSidebar: async () => { reads.push("sidebar"); },
      reloadThread: () => mainPane.reloadThread(),
      resolvePending: asyncNoop,
      selectThread: asyncNoop,
      scheduleMessages: noop,
      renderMessages: noop,
      renderQueueArea: noop,
      renderSidebar: noop,
      updateComposer: noop,
      closeComposerMenus: noop,
      saveSharedSettings: asyncNoop,
    });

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
      capabilities: mainPane.capabilities,
      getThreadId: () => mainState.selectedId,
      isCreating: () => mainState.creating,
      getOwnerScope: () => '["device-a",1]',
      getDraftKey: () => (mainState.creating ? draftsMod.NEW_DRAFT_KEY : mainState.selectedId),
      dom: {
        prompt,
        optimizeBtn: env.element("button"),
        fastBtn: env.element("button"),
        ownershipRetryBtn: env.element("button"),
        ownershipReleaseBtn: env.element("button"),
        permissionsBtn,
        projectSelect,
      },
      state: sendState,
      attachments: {
        isLoading: () => false,
        snapshot: () => [],
        imagesPayload: () => [],
        localInputsPayload: () => [],
        stagedImageConversionNote: () => "",
        clear: noop,
        restore: noop,
      },
      isDisposed: () => false,
      isScopeValid: () => true,
      isReadOnly: () => false,
      activeThread: () => mainState.thread,
      activePaneBackend: () => activeBackend(),
      activePaneInstanceId: () => activeInstanceId(),
      effectiveModelId: () => "",
      effectiveEffort: () => "",
      canTakeFocus: () => true,
      updateComposer: noop,
      renderPendingArea: noop,
      loadScheduledMessages: asyncNoop,
    });
    registerCleanup(() => sendController.dispose());

    return {
      actions, reads, notices, timingEvents, diagnostics, reloadDeferred, createSelectDeferred,
      mainState, stateMod, sendStateMod, receiptContextMod, sendController, sentDisplayMod,
      setActiveNow: v => { activeNow = v; },
    };
  };

  // A) 新建 AGY 会话：迁移归属到新 threadId，新会话显示同步中，切回空白新建页不串状态，思考到达立即释放
  {
    const ctx = await buildHarness();
    ctx.mainState.creating = true;
    ctx.mainState.selectedId = null;
    ctx.mainState.thread = null;
    const sendPromise = ctx.sendController.sendMessage();
    await settle();
    assert.equal(ctx.actions.length, 1, `应发起 create 请求，实际 notices=${JSON.stringify(ctx.notices)}`);
    assert.equal(ctx.sendStateMod.sending?.phase, "sending");
    ctx.actions[0].resolve({
      requestId: ctx.actions[0].requestId,
      state: "completed",
      result: { ok: true, threadId: "antigravity-new", turnId: "agy-t1", deliveryState: "accepted" },
    });
    await settle();
    assert.equal(ctx.mainState.selectedId, "antigravity-new");
    assert.equal(ctx.sendStateMod.sending?.phase, "syncing", "新建切入目标会话后应保持同步中而非瞬间失效");
    assert.equal(ctx.stateMod.busy, true);

    // 切回同一项目空白新建页：旧活动已迁移到 antigravity-new，不得串回新建页
    ctx.mainState.creating = true;
    ctx.mainState.selectedId = null;
    ctx.receiptContextMod.syncReceiptActivity();
    assert.equal(ctx.sendStateMod.sending, null, "同步活动已迁移，空白新建页不应误显示同步中");

    // 切回目标会话并收到思考中条目：立即释放同步中，不等慢 history
    ctx.mainState.creating = false;
    ctx.mainState.selectedId = "antigravity-new";
    ctx.receiptContextMod.syncReceiptActivity();
    assert.equal(ctx.sendStateMod.sending?.phase, "syncing");
    ctx.mainState.turns.set("agy-t1", { id: "agy-t1", status: "inProgress", items: [{ id: "r1", type: "reasoning", summary: ["思考中"] }] });
    if (ctx.sendStateMod.sendSyncSatisfied(ctx.sendStateMod.sending, {
      creating: ctx.mainState.creating,
      selectedId: ctx.mainState.selectedId,
      thread: ctx.mainState.thread,
      turns: ctx.mainState.turns,
      active: true,
    })) {
      ctx.sendStateMod.sending.release();
    }
    assert.equal(ctx.sendStateMod.sending, null, "收到思考中条目后应立即释放同步中");
    assert.equal(ctx.stateMod.busy, false);
    ctx.createSelectDeferred.resolve();
    await sendPromise;
  }

  // B) AGY 已有会话直发 & Claude 共享会话直发：不锁死等待慢 reloadThread，且 outcome 均为 completed
  for (const [threadId, extra] of [
    ["antigravity-old", { turnId: "agy-t2", deliveryState: "accepted" }],
    ["claude-old", { deliveryState: "accepted", queuedMessages: [], queueEpoch: "ep", queueRevision: 2 }],
  ]) {
    const ctx = await buildHarness({ queueSendRecovery: true });
    ctx.mainState.creating = false;
    ctx.mainState.selectedId = threadId;
    ctx.mainState.thread = { id: threadId };
    const sendPromise = ctx.sendController.sendMessage();
    await settle();
    ctx.actions[0].resolve({
      requestId: ctx.actions[0].requestId,
      state: "completed",
      result: { ok: true, threadId, clientUserMessageId: ctx.actions[0].payload.clientUserMessageId, ...extra },
    });
    await sendPromise;
    assert.equal(ctx.sendStateMod.sending, null, `${threadId} 直发已确认可见时应立即释放按钮，不等慢 reloadThread`);
    assert.equal(ctx.stateMod.busy, false);
    assert.ok(ctx.reads.includes("thread"), `${threadId} 仍须触发后台 reloadThread 补齐状态`);
    const outcomes = ctx.timingEvents.filter(e => e.type === "context" && e.outcome).map(e => e.outcome);
    assert.deepEqual(outcomes, ["completed"], `${threadId} 直发埋点结果必须为 completed`);
    ctx.reloadDeferred.resolve();
  }

  // C) 同步阶段 reloadThread 失败时，不得把已成功的 outcome 覆写为 failed
  {
    const ctx = await buildHarness({ withSendDisplay: false, queueSendRecovery: false });
    ctx.mainState.creating = false;
    ctx.mainState.selectedId = "antigravity-legacy";
    ctx.mainState.thread = { id: "antigravity-legacy" };
    const sendPromise = ctx.sendController.sendMessage();
    await settle();
    ctx.actions[0].resolve({
      requestId: ctx.actions[0].requestId,
      state: "completed",
      result: { ok: true, threadId: "antigravity-legacy" },
    });
    await settle();
    assert.equal(ctx.sendStateMod.sending?.phase, "syncing");
    ctx.reloadDeferred.reject(new Error("后台重读超时"));
    await sendPromise;
    assert.equal(ctx.sendStateMod.sending, null);
    const outcomes = ctx.timingEvents.filter(e => e.type === "context" && e.outcome).map(e => e.outcome);
    assert.deepEqual(outcomes, ["completed"], "同步刷新失败不得覆写发送成功 outcome");
    assert.ok(ctx.diagnostics.some(entry => entry.name === "remote.send.reload" && entry.fields?.phase === "failure"));
  }

  // D) 源码契约：主会话面板事件回调（history.js:createMainSessionPanelCallbacks）收到流式回复/思考条目在 syncing 阶段立即刷新输入区
  const historySource = await readHarnessAsset("features/conversation/history.js");
  assert.match(historySource, /if \(sending\?\.phase === "syncing"\) updateComposer\(\);/);
});


test("侧栏点击防丢与去重：复用按钮真实 DOM 事件仅触发一次、按压期延后后台重绘并释放补绘、整行消除右侧死区", async () => {
  const selectedCalls = [];
  const loadCalls = [];
  const timers = new Map();
  let nextTimerId = 1;
  const h = await createSidebarHarness({
    useRealDomButton: true,
    customTimers: {
      setTimeout: (fn, delay) => { const id = nextTimerId++; timers.set(id, { fn, delay }); return id; },
      clearTimeout: id => { timers.delete(id); },
    },
    onSelectThread: async (id, { mainState, listMod }) => {
      selectedCalls.push(id);
      mainState.selectedId = id;
      mainState.thread = { id };
      listMod.renderSidebar();
    },
    onLoadSidebar: async cursor => { loadCalls.push(cursor); },
  });

  const now = Date.now();
  const t1 = { id: "t1", title: "会话一", backend: "codex", instanceId: "codex:local", projectId: "p1", createdAt: now - 5000, updatedAt: now - 1000 };
  const t2 = { id: "t2", title: "会话二", backend: "codex", instanceId: "codex:local", projectId: "p1", createdAt: now - 4000, updatedAt: now - 2000 };
  const t3 = { id: "t3", title: "会话三", backend: "codex", instanceId: "codex:local", projectId: "p1", createdAt: now - 3000, updatedAt: now - 3000 };
  const p1 = { id: "p1", name: "项目一", cwd: "E:/repo", pinned: false, threads: [t1, t2, t3] };
  h.stateMod.setSidebar({
    recent: [t1, t2, t3],
    pinnedThreads: [],
    projects: [p1],
    nextCursor: "cursor-2",
    recentPriorityIds: [],
    recentPriorityClearableIds: [],
    preferences: { mode: "project", chats: "updated_at", pinned: "manual", projects: "manual" },
  });

  // 1) 经过多次重绘（触发节点复用）后，真实 EventTarget 语义下每个复用按钮点击均只执行一次。
  h.listMod.renderSidebar();
  h.listMod.renderSidebar();
  const t2Link = h.root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t2").querySelector(".thread-link");
  t2Link.click();
  assert.deepEqual(selectedCalls, ["t2"], "复用后的会话行点击必须仅触发一次 selectThread");

  const sectionToggle = h.root.querySelector(".section-toggle");
  assert.equal(sectionToggle.getAttribute("aria-expanded"), "true");
  sectionToggle.click();
  assert.equal(sectionToggle.getAttribute("aria-expanded"), "false", "复用后的分组折叠按钮单击必须成功收起而非双触发抵消");
  sectionToggle.click();
  assert.equal(sectionToggle.getAttribute("aria-expanded"), "true", "再次单击必须展开分组");

  const projectToggle = h.root.querySelector(".project-title");
  assert.equal(projectToggle.getAttribute("aria-expanded"), "true");
  projectToggle.click();
  assert.equal(projectToggle.getAttribute("aria-expanded"), "false", "复用后的项目折叠按钮单击必须成功收起而非双触发抵消");
  projectToggle.click();
  assert.equal(projectToggle.getAttribute("aria-expanded"), "true");

  const loadMore = h.root.querySelector(".load-more");
  loadMore.click();
  assert.deepEqual(loadCalls, ["cursor-2"], "复用后的加载更多按钮单击必须仅触发一次 loadSidebar");

  // 2) 指针按压行期间后台 renderSidebar() 不得改写 DOM 顺序；click 命中后立即解锁并完成切换。
  selectedCalls.length = 0;
  const t3Link = h.root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t3").querySelector(".thread-link");
  t3Link.dispatch("pointerdown", { pointerId: 7, button: 0 });
  // 模拟按压瞬间后台刷新把 t3 标题改名并把 t3 挪到最前
  t3.title = "会话三（后台更新）";
  p1.threads = [t3, t1, t2];
  h.listMod.renderSidebar();
  assert.deepEqual(
    h.root.querySelectorAll(".thread-row").map(n => n.dataset.threadId),
    ["t1", "t2", "t3"],
    "按压期间后台 renderSidebar() 必须延后，不得在 mouseup 前移动行导致浏览器吞掉 click",
  );
  h.env.window.dispatch("pointerup", { pointerId: 7 });
  // pointerup 当帧尚未进入下一次宏任务，DOM 仍稳定以保护同步 click 派发
  assert.deepEqual(h.root.querySelectorAll(".thread-row").map(n => n.dataset.threadId), ["t1", "t2", "t3"]);
  t3Link.click();
  assert.deepEqual(selectedCalls, ["t3"], "click 须稳定命中原节点并切换会话");
  assert.deepEqual(
    h.root.querySelectorAll(".thread-row").map(n => n.dataset.threadId),
    ["t3", "t1", "t2"],
    "click 解锁后触发的 renderSidebar 须同步呈现最新后台顺序",
  );
  assert.equal(t3Link.querySelector(".thread-label").textContent, "会话三（后台更新）");

  // 3) 按压后拖出释放（未产生 click）时，下一宏任务补绘须自动落盘后台更新。
  t1.title = "会话一（拖出释放后补绘）";
  p1.threads = [t1, t3, t2];
  t3Link.dispatch("pointerdown", { pointerId: 8, button: 0 });
  h.listMod.renderSidebar();
  assert.deepEqual(h.root.querySelectorAll(".thread-row").map(n => n.dataset.threadId), ["t3", "t1", "t2"]);
  h.env.window.dispatch("pointerup", { pointerId: 8 });
  for (const [id, entry] of [...timers]) {
    if (entry.delay === 0) { timers.delete(id); entry.fn(); }
  }
  assert.deepEqual(
    h.root.querySelectorAll(".thread-row").map(n => n.dataset.threadId),
    ["t1", "t3", "t2"],
    "无 click 的 pointerup 释放后须在下一宏任务补绘延后的后台侧栏更新",
  );

  // 4) 右键（button === 2）按压不得阻塞侧栏重绘。
  t2.title = "会话二（右键不阻塞）";
  t3Link.dispatch("pointerdown", { pointerId: 9, button: 2 });
  h.listMod.renderSidebar();
  assert.equal(
    h.root.querySelectorAll(".thread-row").find(n => n.dataset.threadId === "t2").querySelector(".thread-label").textContent,
    "会话二（右键不阻塞）",
  );

  // 5) CSS 契约：.thread-link 横跨整行两列并按右侧列宽预留内边距，消除右侧 34px/42px 点击死区。
  const css = loadHarnessCss();
  assert.ok(css.hasDeclaration(".thread-row", "--thread-row-action-width", "34px", { media: null }));
  assert.ok(css.hasDeclaration(".thread-row", "display", "grid", { media: null }));
  assert.ok(css.hasDeclaration(".thread-row", "grid-template-columns", /^minmax\(0,\s*1fr\) var\(--thread-row-action-width\)$/, { media: null }));
  assert.ok(css.hasDeclaration(".thread-row > .thread-link", "grid-area", /^1\s*\/\s*1\s*\/\s*2\s*\/\s*-1$/, { media: null }));
  assert.ok(css.hasDeclaration(".thread-row > .thread-link", "align-self", "stretch", { media: null }));
  assert.ok(css.hasDeclaration(".thread-row > .thread-link", "position", "relative", { media: null }));
  assert.ok(css.hasDeclaration(".thread-row > .thread-link", "z-index", "0", { media: null }));
  assert.ok(css.hasDeclaration(".thread-row > .thread-state", "z-index", "1", { media: null }));
  assert.ok(css.hasDeclaration(".thread-row > .thread-state", "pointer-events", "none", { media: null }));
  assert.ok(css.hasDeclaration(".thread-row > .row-menu-button", "z-index", "2", { media: null }));
  assert.ok(css.hasDeclaration(".thread-link", "min-height", "32px", { media: null }));
  assert.ok(css.hasDeclaration(".thread-link", "padding", /^4px calc\(var\(--thread-row-action-width,\s*34px\) \+ 8px\) 4px 8px$/, { media: null }));
  assert.ok(css.hasDeclaration(".thread-row-recent > .thread-link", "min-height", "48px", { media: null }));
  assert.ok(css.hasDeclaration(".thread-row-recent > .thread-link", "padding", /^6px calc\(var\(--thread-row-action-width,\s*34px\) \+ 8px\) 6px 8px$/, { media: null }));
  assert.ok(css.hasDeclaration(
    ".thread-row",
    "--thread-row-action-width",
    "42px",
    { media: "(hover: none), (pointer: coarse), (max-width: 760px)" },
  ));
});


test("常规设置「会话缓存数」：默认 4 个、1～20 钳位、仅本端持久化且恢复默认外观不重置", async () => {
  const disk = createMemoryStorage();
  const env = createDomEnv({ desktop: true });
  const loader = createHarnessModuleLoader({
    globals: {
      document: env.document,
      window: env.window,
      localStorage: disk,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
    mocks: {
      "diagnostics.js": { recordDiagnostic: noop },
      "platform.js": { isAndroidContainer: () => false },
      "features/settings/shared-state.js": {
        defaultSharedSettings,
        sharedSettingsState: { settings: { messageMaxWidth: 950, projectThreadLimit: 8 }, messageMaxWidth: 950, projectThreadLimit: 8 },
      },
      "features/shell-state.js": { syncAppearanceThemeControls: noop },
      "ui/icons.js": { syncProductLogos: noop },
    },
  });
  const themeApi = await loader.importModule("features/appearance/theme.js");
  assert.equal(themeApi.liveThreadCacheDefault, 4);
  assert.equal(themeApi.liveThreadCacheMin, 1);
  assert.equal(themeApi.liveThreadCacheMax, 20);
  assert.equal(themeApi.defaultAppearance().liveThreadCacheLimit, 4);
  assert.equal(themeApi.readAppearance().liveThreadCacheLimit, 4, "无本地记录时默认保留 4 个会话");

  disk.setItem("elves-web-appearance", JSON.stringify({ liveThreadCacheLimit: 0 }));
  assert.equal(themeApi.readAppearance().liveThreadCacheLimit, 1, "下限钳位到 1");
  disk.setItem("elves-web-appearance", JSON.stringify({ liveThreadCacheLimit: 99 }));
  assert.equal(themeApi.readAppearance().liveThreadCacheLimit, 20, "上限钳位到 20");
  disk.setItem("elves-web-appearance", JSON.stringify({ liveThreadCacheLimit: "abc" }));
  assert.equal(themeApi.readAppearance().liveThreadCacheLimit, 4, "非法值回退默认 4");
  disk.setItem("elves-web-appearance", JSON.stringify({ liveThreadCacheLimit: 8 }));
  const parsed = themeApi.readAppearance();
  assert.equal(parsed.liveThreadCacheLimit, 8);
  assert.equal(themeApi.localAppearance(parsed).liveThreadCacheLimit, 8, "应写入本端持久化外观对象");

  // 校验常规设置 DOM 与事件契约：位于常规页“会话显示”分组、带单位“个”、恢复默认外观不重置且调整立即修剪状态池
  const dialogJs = await readHarnessAsset("features/appearance/dialog.js");
  assert.match(dialogJs, /id="appearance-live-thread-limit"/);
  assert.match(dialogJs, /<span>会话缓存数<\/span>/);
  assert.match(dialogJs, /aria-label="会话缓存数"/);
  assert.match(dialogJs, /内存中保留最近打开的空闲会话，切回直接显示并后台同步；执行中始终保留。/);
  assert.match(dialogJs, /pruneLiveThreadStores\(privateInputScope\(session\), readMainSessionState\(\)\.selectedId\)/);
  assert.match(dialogJs, /["']liveThreadCacheLimit["']/, "恢复默认外观保留列表应包含常规设置中的会话缓存数");
});


test("多会话实时状态池（live-store + live-ingest）：后台三端事件纯数据同步、执行中永不淘汰、精确空闲 LRU、事件隔离与抗盲区指纹", async () => {
  const seenEnrichMaps = [];
  const appearanceObj = { liveThreadCacheLimit: 4 };
  const loader = createHarnessModuleLoader({
    mocks: {
      "features/appearance/theme.js": {
        appearance: appearanceObj,
        liveThreadCacheDefault: 4,
        liveThreadCacheMin: 1,
        liveThreadCacheMax: 20,
      },
      "core/pane-registry.js": { isProtectedLiveThread: () => false },
      "features/approval-state.js": { blockingRequestState: () => ({}) },
      "features/conversation/history-state.js": {
        completedItem: item => !!item && (["completed", "failed", "interrupted", "declined", "cancelled", "canceled"].includes(item.status) || item.remoteItemCompleted === true),
        normalizeDisplayedTurnItems: items => (Array.isArray(items) ? items : []),
        normalizeDisplayedUserMessage: item => item,
        storedTranscriptEventTypes: new Set(["modelChanged", "modelRerouted", "contextCompaction", "goalCompleted"]),
      },
      "features/conversation/transcript-events.js": {
        enrichTurnTranscriptEvents: (turn, eventsMap) => { seenEnrichMaps.push(eventsMap); return turn; },
        mergeItemProjection: (prev, next) => ({ ...(prev || {}), ...(next || {}) }),
        mergeTranscriptEventEntry: (targetMap, entry) => {
          if (!targetMap || typeof entry?.turnId !== "string" || typeof entry?.item?.id !== "string") return false;
          if (!["contextCompaction", "modelChanged"].includes(entry.item.type)) return false;
          targetMap.set(`${entry.turnId}:${entry.item.id}`, { turnId: entry.turnId, item: entry.item, beforeItemId: entry.beforeItemId ?? null });
          return true;
        },
      },
      "features/queue/sent-display.js": { reconcileConfirmedInputOrder: noop },
    },
  });

  const [liveStore, liveIngest] = await Promise.all([
    loader.importModule("features/conversation/live-store.js"),
    loader.importModule("features/conversation/live-ingest.js"),
  ]);

  const scope = "device-1:100";
  const disposed = [];
  const makeView = id => ({
    items: new Map([[`${id}:item`, { node: { messageActionBinding: { dispose() { disposed.push(id); } } } }]]),
    groups: new Map(),
    activities: new Map(),
  });

  // 1) 存入 4 个空闲 + 2 个执行中（总计 6 个）：执行中会话永不淘汰，空闲会话刚好达到上限 4
  for (const id of ["idle-1", "idle-2", "idle-3", "idle-4"]) {
    liveStore.putLiveThreadStore(scope, id, {
      thread: { id, title: id, status: { type: "idle" } },
      turns: [{ id: `t-${id}`, status: "completed", items: [{ id: `m-${id}`, type: "agentMessage", status: "completed", text: "ok" }] }],
      view: makeView(id),
      active: false,
      knownTurnCount: 1,
    }, { protectedThreadId: id });
  }
  for (const id of ["agy-run-1", "codex-run-2"]) {
    liveStore.putLiveThreadStore(scope, id, {
      thread: { id, title: id, status: { type: "active" } },
      turns: [{ id: `t-${id}`, status: "inProgress", items: [{ id: `u-${id}`, type: "userMessage", status: "completed", content: [{ type: "text", text: "run" }] }] }],
      view: makeView(id),
      active: true,
      knownTurnCount: 1,
    }, { protectedThreadId: id });
  }
  assert.equal(liveStore.liveThreadStoreCount(scope), 6, "4 空闲 + 2 执行中应全部保留");
  assert.deepEqual(disposed, []);

  // 2) 再存入第 5 个空闲会话（且 protectedThreadId = idle-5 在池中）：必须精确保留 4 个空闲（而非 5 个），淘汰最旧的 idle-1
  liveStore.putLiveThreadStore(scope, "idle-5", {
    thread: { id: "idle-5", title: "idle-5", status: { type: "idle" } },
    turns: [{ id: "t-idle-5", status: "completed", items: [] }],
    view: makeView("idle-5"),
    active: false,
    knownTurnCount: 1,
  }, { protectedThreadId: "idle-5" });
  assert.equal(liveStore.getLiveThreadStore(scope, "idle-1"), null, "最旧空闲会话应被精确 LRU 淘汰");
  assert.deepEqual(disposed, ["idle-1"], "淘汰时必须释放旧视图的 messageActionBinding");
  assert.ok(liveStore.getLiveThreadStore(scope, "agy-run-1"), "后台执行中的 AGY 会话绝不能被淘汰");
  assert.ok(liveStore.getLiveThreadStore(scope, "codex-run-2"), "后台执行中的 Codex 会话绝不能被淘汰");

  // 3) 调低常规设置上限为 2 并以池内 idle-5 作为 protectedThreadId 修剪：空闲总数精确缩至 2（idle-4, idle-5）
  appearanceObj.liveThreadCacheLimit = 2;
  liveStore.pruneLiveThreadStores(scope, "idle-5");
  assert.equal(liveStore.getLiveThreadStore(scope, "idle-2"), null);
  assert.equal(liveStore.getLiveThreadStore(scope, "idle-3"), null);
  assert.ok(liveStore.getLiveThreadStore(scope, "idle-4"));
  assert.ok(liveStore.getLiveThreadStore(scope, "idle-5"));
  assert.ok(liveStore.getLiveThreadStore(scope, "agy-run-1"));
  assert.ok(liveStore.getLiveThreadStore(scope, "codex-run-2"));

  // 4) 后台 AGY 会话接收事件必须使用自身 store.transcriptEvents（绝不读前台全局），先 item/started 后 delta 保持 live
  seenEnrichMaps.length = 0;
  assert.equal(Boolean(liveIngest.ingestBackgroundThreadEvent(scope, { method: "item/started" }, {
    threadId: "agy-run-1", turnId: "t-agy-run-1",
    item: { id: "r-1", type: "reasoning", status: "inProgress", summary: [] },
  }, { selectedId: "idle-5" })), true);
  liveIngest.ingestBackgroundThreadEvent(scope, { method: "item/reasoning/summaryTextDelta" }, {
    threadId: "agy-run-1", turnId: "t-agy-run-1", itemId: "r-1", summaryIndex: 0, delta: "正在深度分析...",
  }, { selectedId: "idle-5" });
  liveIngest.ingestBackgroundThreadEvent(scope, { method: "item/started" }, {
    threadId: "agy-run-1", turnId: "t-agy-run-1",
    item: { id: "a-1", type: "agentMessage", status: "inProgress", text: "" },
  }, { selectedId: "idle-5" });
  liveIngest.ingestBackgroundThreadEvent(scope, { method: "item/agentMessage/delta" }, {
    threadId: "agy-run-1", turnId: "t-agy-run-1", itemId: "a-1", delta: "最新回复内容",
  }, { selectedId: "idle-5" });
  const runningStore = liveStore.getLiveThreadStore(scope, "agy-run-1");
  assert.equal(seenEnrichMaps.at(-1), runningStore.transcriptEvents, "后台事件投影必须传入该会话独立的 store.transcriptEvents");
  assert.equal(runningStore.syncState, "live");
  assert.equal(runningStore.touchedItems.has("t-agy-run-1:a-1"), true, "后台修改的条目应记录到 touchedItems 供恢复版本保护");

  // 5) 抗盲区指纹核对：流式 UTF-16 长度增长、并发非末条完成、自动压缩、子代理终态变化、Codex 分页 truncatable
  assert.equal(liveStore.liveThreadMatchesFingerprint(runningStore, {
    historyFingerprint: {
      turnCount: 1, latestTurnId: "t-agy-run-1", latestTurnStatus: "inProgress",
      latestItemCount: 3, latestItemId: "a-1", latestItemStatus: "inProgress",
      incompleteItemCount: 2, latestItemContentLen: "最新回复内容".length, checkpointCount: 0, truncatable: false,
    },
  }), true, "完全一致时指纹应命中");
  assert.equal(liveStore.liveThreadMatchesFingerprint(runningStore, {
    historyFingerprint: {
      turnCount: 1, latestTurnId: "t-agy-run-1", latestTurnStatus: "inProgress",
      latestItemCount: 3, latestItemId: "a-1", latestItemStatus: "inProgress",
      incompleteItemCount: 2, latestItemContentLen: "最新回复内容（还有更多）".length, checkpointCount: 0, truncatable: false,
    },
  }), false, "同条 inProgress 流式文本更长时必须判失配触发静默补拉");
  assert.equal(liveStore.liveThreadMatchesFingerprint(runningStore, {
    historyFingerprint: {
      turnCount: 1, latestTurnId: "t-agy-run-1", latestTurnStatus: "inProgress",
      latestItemCount: 3, latestItemId: "a-1", latestItemStatus: "inProgress",
      incompleteItemCount: 1, latestItemContentLen: "最新回复内容".length, checkpointCount: 0, truncatable: false,
    },
  }), false, "非末条并发条目已完成（incompleteItemCount 减少）时必须判失配");
  assert.equal(liveStore.liveThreadMatchesFingerprint(runningStore, {
    historyFingerprint: {
      turnCount: 1, latestTurnId: "t-agy-run-1", latestTurnStatus: "inProgress",
      latestItemCount: 3, latestItemId: "a-1", latestItemStatus: "inProgress",
      incompleteItemCount: 2, latestItemContentLen: "最新回复内容".length, checkpointCount: 1, truncatable: false,
    },
  }), false, "服务端出现新增自动压缩检查点时必须判失配");
  assert.equal(liveStore.liveThreadMatchesFingerprint(runningStore, {
    historyFingerprint: {
      turnCount: null, latestTurnId: "t-agy-run-1", latestTurnStatus: "inProgress",
      latestItemCount: 80, latestItemId: "a-1", latestItemStatus: "inProgress",
      incompleteItemCount: 2, latestItemContentLen: "最新回复内容".length, checkpointCount: 0, truncatable: true,
    },
  }), true, "Codex 超 40 项分页轮次（truncatable=true）不得因总数差误判假阴性");

  // 6) 漏收 item/started 直接收到 delta 必须标 stale；turn/completed 完成后保持 live 并自动 touch 居最新位
  liveIngest.ingestBackgroundThreadEvent(scope, { method: "item/agentMessage/delta" }, {
    threadId: "codex-run-2", turnId: "t-codex-run-2", itemId: "missing-start-item", delta: "后半段",
  }, { selectedId: "idle-5" });
  assert.equal(liveStore.getLiveThreadStore(scope, "codex-run-2").syncState, "stale", "后台漏收 item/started 的残缺 delta 必须标记 stale");

  liveIngest.ingestBackgroundThreadEvent(scope, { method: "turn/completed" }, {
    threadId: "agy-run-1", turnId: "t-agy-run-1",
    turn: { id: "t-agy-run-1", status: "completed", items: [{ id: "a-1", type: "agentMessage", status: "completed", text: "最新回复内容" }] },
  }, { selectedId: "idle-5" });
  const agyDone = liveStore.getLiveThreadStore(scope, "agy-run-1");
  assert.ok(agyDone, "刚在后台完成任务的会话应置为最新 LRU 位而不被立刻淘汰");
  assert.equal(agyDone.syncState, "live", "正常收到完整事件的后台 turn/completed 保持 live，由切回指纹决定是否需补拉");
  assert.equal(liveStore.getLiveThreadStore(scope, "idle-4"), null, "旧空闲会话应让位给刚完成任务的后台会话");

  // 7) 后台事件缺口验证：asyncQuestions 与 blocking requests 互不抹除，Claude preview 单调防倒退，plan 防乱序
  liveIngest.ingestBackgroundThreadEvent(scope, { method: "remote/asyncQuestionsChanged" }, {
    threadId: "codex-run-2", requests: [{ id: "aq-1", method: "remote/requestUserInputAsync" }],
  }, { selectedId: "idle-5" });
  liveIngest.ingestBackgroundThreadEvent(scope, { method: "remote/requestsChanged" }, {
    threadId: "codex-run-2", requests: [{ id: "bk-1", method: "item/fileChange/requestApproval" }], requestsEpoch: "e1", requestsRevision: 2,
  }, { selectedId: "idle-5" });
  assert.deepEqual(
    Array.from(liveStore.getLiveThreadStore(scope, "codex-run-2").thread.requests, r => r.id),
    ["bk-1", "aq-1"],
    "remote/requestsChanged 不得抹掉共存的异步提问",
  );

  const claudeId = "claude-00000000-0000-4000-8000-000000000009";
  liveStore.putLiveThreadStore(scope, claudeId, {
    thread: { id: claudeId, title: "Claude", status: { type: "active" } },
    turns: [{ id: "ct-1", status: "inProgress", _nativeUserId: "u1", _process: "p1", _nativePreviewBasis: "a".repeat(64), items: [] }],
    active: true,
    knownTurnCount: 1,
  }, { protectedThreadId: "idle-5" });
  liveIngest.ingestBackgroundThreadEvent(scope, { method: "claude/history/updated" }, {
    threadId: claudeId, preview: true,
    thread: { id: claudeId, status: { type: "active" } },
    turns: [{
      id: "ct-1", status: "inProgress", _nativeUserId: "u1", _process: "p1", _nativePreviewBasis: "a".repeat(64),
      items: [{ id: "native-live-u1", type: "agentMessage", _nativePreview: true, text: "Claude 流式预览更长内容" }],
    }],
  }, { selectedId: "idle-5" });
  liveIngest.ingestBackgroundThreadEvent(scope, { method: "claude/history/updated" }, {
    threadId: claudeId, preview: true,
    thread: { id: claudeId, status: { type: "active" } },
    turns: [{
      id: "ct-1", status: "inProgress", _nativeUserId: "u1", _process: "p1", _nativePreviewBasis: "a".repeat(64),
      items: [{ id: "native-live-u1", type: "agentMessage", _nativePreview: true, text: "Claude 流式" }],
    }],
  }, { selectedId: "idle-5" });
  assert.equal(liveStore.getLiveThreadStore(scope, claudeId).turns.get("ct-1").items[0].text, "Claude 流式预览更长内容", "乱序短预览不得覆盖较长实时预览");

  // 8) 定稿条目对象引用复用
  const oldDone = { id: "m1", type: "agentMessage", status: "completed", text: "unchanged" };
  const oldLive = { id: "m2", type: "agentMessage", status: "inProgress", text: "streaming" };
  const prevMap = new Map([["m1", oldDone], ["m2", oldLive]]);
  const incomingDone = { id: "m1", type: "agentMessage", status: "completed", text: "unchanged" };
  const incomingLive = { id: "m2", type: "agentMessage", status: "inProgress", text: "streaming" };
  const preserved = liveStore.preserveUnchangedHistoryItems(prevMap, [incomingDone, incomingLive]);
  assert.equal(preserved[0], oldDone, "内容未变的定稿条目应复用原对象引用，避免重建旧 DOM/Markdown");
  assert.equal(preserved[1], incomingLive, "进行中的流式条目不强制复旧引用");
});

async function createLiveSelectionHarness({
  readCacheGetImpl = null,
  onReplaceTranscriptEvents = null,
  onApi = null,
  onHistoryFetch = null,
} = {}) {
  const env = createDomEnv({ desktop: true });
  const messagesEl = env.element("div", "messages");
  messagesEl.id = "messages";
  let placeholderCount = 0;
  const origReplaceChildren = messagesEl.replaceChildren.bind(messagesEl);
  messagesEl.replaceChildren = (...items) => {
    if (items.some(item => item?.classList?.contains?.("empty-conversation"))) placeholderCount += 1;
    return origReplaceChildren(...items);
  };
  const messagesShell = env.element("div", "messages-shell");
  messagesShell.append(messagesEl);
  const convEl = env.element("section", "conversation");
  convEl.append(messagesShell);
  const titleEl = env.element("h2");
  titleEl.id = "thread-title";
  const pathEl = env.element("span");
  pathEl.id = "thread-path";
  env.controls.set("#messages", messagesEl);
  env.controls.set(".messages-shell", messagesShell);
  env.controls.set(".conversation", convEl);
  env.controls.set("#thread-title", titleEl);
  env.controls.set("#thread-path", pathEl);
  env.body.append(convEl, titleEl, pathEl);

  const cacheCalls = [];
  const historyCalls = [];
  const threadCalls = [];
  const checkingAtHistoryLoad = [];
  let nextThreadResponse = null;

  const transcriptCacheMap = new Map();
  const transcriptCacheStub = {
    _map: transcriptCacheMap,
    put(_dev, id, snap) { transcriptCacheMap.set(id, snap); },
    get(_dev, id) { return transcriptCacheMap.get(id) || null; },
    takeView() { return null; },
    remove(_dev, id) { transcriptCacheMap.delete(id); },
  };

  let stateMod, actionsMod, connStateMod, sessionModelMod, liveStoreMod, historyViewMod, historyMod, selectionMod, sessionReaderMod, paneMod;
  let pane = null;

  const loader = createHarnessModuleLoader({
    globals: {
      document: env.document,
      window: env.window,
      history: env.window.history,
      location: env.window.location,
      navigator: env.navigator,
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      EventSource: { CONNECTING: 0, OPEN: 1, CLOSED: 2 },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: noop,
      setTimeout: () => 1,
      clearTimeout: noop,
      HTMLElement: DomNode,
    },
    mocks: {
      "diagnostics.js": { recordDiagnostic: noop },
      "markdown.js": {
        clearScrollShrinkBuffer: noop,
        createWidthScrollAnchor: () => ({
          preserve: fn => fn(),
          beginDrag: () => Symbol("drag"),
          endDrag: noop,
          invalidate: noop,
          onUserScroll: noop,
          handleResize: () => false,
          consumeProgrammaticScroll: () => false,
          noteProgrammaticScroll: noop,
          scheduleRefresh: noop,
          dispose: noop,
        }),
        decayScrollShrinkBufferOnUserScroll: noop,
        getScrollShrinkBufferPx: () => 0,
        stripGoalSentinelForDisplay: text => String(text ?? ""),
        warmMarkdownRenderer: asyncNoop,
        withStableMessageLayout: (_el, fn) => fn(),
      },
      "ui/dom.js": { $: sel => env.controls.get(sel) || env.document.querySelector(sel), element: env.element, button: env.button },
      "ui/icons.js": { icon: env.icon },
      "ui/notice.js": { notice: noop },
      "ui/popup.js": { activePopup: null, closePopup: noop },
      "ui/tooltip.js": { composerTooltips: { update: noop, bind: noop, dispose: noop } },
      "ui/state-block.js": { createStateBlock: () => ({ root: env.element("div") }) },
      "core/overlay-coordinator.js": { getOpenOverlaySnapshot: () => ({}) },
      "core/stores.js": {
        readCache: {
          get: async (owner, kind, id) => {
            cacheCalls.push([kind, id]);
            if (readCacheGetImpl) return readCacheGetImpl(owner, kind, id);
            if (kind === "transcript") {
              return {
                turns: [{ id: "old-idb-turn", status: "completed", items: [{ id: "old-item", type: "agentMessage", status: "completed", text: "旧两轮内容" }] }],
                transcriptEvents: [],
                historyCursor: null,
                followMessages: true,
              };
            }
            return null;
          },
          put: asyncNoop,
          remove: asyncNoop,
        },
        recoveryStore: { get: async () => null, put: asyncNoop, remove: asyncNoop },
        transcriptCache: transcriptCacheStub,
      },
      "features/appearance/theme.js": {
        appearance: { liveThreadCacheLimit: 4 },
        liveThreadCacheDefault: 4,
        liveThreadCacheMin: 1,
        liveThreadCacheMax: 20,
      },
      "features/api.js": {
        api: async (path, payload, _reqId, signal) => {
          if (onApi) {
            const custom = await onApi(path, payload, signal);
            if (custom !== undefined) return custom;
          }
          if (path === "/api/read/thread") {
            threadCalls.push(payload.threadId);
            return typeof nextThreadResponse === "function"
              ? nextThreadResponse(payload.threadId)
              : { thread: { id: payload.threadId, title: payload.threadId } };
          }
          if (path === "/api/read/history") {
            historyCalls.push(payload.threadId);
            checkingAtHistoryLoad.push(pane.state.transcriptChecking);
            if (onHistoryFetch) return onHistoryFetch(payload, signal);
            return { turns: [], nextCursor: null };
          }
          return {};
        },
        promoteReadPriority: noop,
      },
      "features/approval-requests.js": { mergeBlockingRequestsRead: noop },
      "features/approval-state.js": {
        blockingRequestState: () => ({ generation: 0 }),
        replaceAsyncQuestions: noop,
        replaceBlockingRequests: noop,
      },
      "features/composer/drafts.js": { rememberDraft: noop, restoreDraft: noop },
      "features/composer/new-chat.js": { resetComposerOptions: noop },
      "features/composer/options.js": { resetComposerOptions: noop, reconcileRemoteFastPreference: v => v },
      "features/composer/prompt-editor.js": { requestPromptEndFocus: noop, syncRequestedPromptEndFocus: noop },
      "features/composer/scheduled-message.js": { reloadScheduledMessages: asyncNoop },
      "features/composer/send-state.js": { clearPendingFeedbackTimer: noop, sendSyncSatisfied: () => false },
      "features/composer/skill-catalog.js": { skillScopeKey: s => s },
      "features/conversation/compaction.js": { compactionLocked: () => false, reconcileCompaction: noop },
      "features/conversation/event-sync.js": { resetNotifiedPassiveState: noop },
      "features/conversation/receipt-context.js": {
        beginReceiptActivity: () => noop,
        syncReceiptNotices: noop,
        syncReceiptSelection: noop,
      },
      "features/conversation/stream-pacer.js": {
        clearStreamPacer: noop,
        flushStreamPacer: noop,
        registerStreamPacerListener: noop,
        seedStreamPacerFromTurns: noop,
        unregisterStreamPacerListener: noop,
      },
      "features/conversation/transcript-events.js": {
        compactionAfterTurn: () => null,
        enrichTurnTranscriptEvents: t => t,
        mergeItemProjection: (prev, next) => ({ ...(prev || {}), ...(next || {}) }),
        mergeLiveText: (snap, liveText) => ((liveText || "").length >= (snap || "").length ? liveText : snap),
        mergeRemoteImageProjection: (_p, _s, item) => item,
        replaceTranscriptEvents: (evs, ...rest) => { onReplaceTranscriptEvents?.(evs, ...rest); },
        transcriptEventTypes: new Set(["modelChanged", "modelRerouted", "contextCompaction", "goalCompleted"]),
      },
      "features/goal/state.js": { syncGoalLiveTimer: noop },
      "features/local-files.js": { localFileReferenceActions: () => ({}) },
      "features/messages/activity-state.js": {
        activityPresentation: () => ({ live: false }),
        claudeTurnAwaitingStart: () => false,
        finalMessageIndex: () => -1,
        registerActivityMap: noop,
        stopActivityTimer: noop,
        syncActivityTimer: noop,
        unregisterActivityMap: noop,
      },
      "features/messages/activity.js": {
        renderActivity: () => { const n = env.element("div", "activity"); n.dataset.activityKey = "act"; return n; },
      },
      "features/messages/media-state.js": { abortMessageImageRefreshes: noop, markdownRenderVersion: 0 },
      "features/messages/media.js": { resolvePendingFileReferencesInRoot: noop },
      "features/messages/message-edit.js": {
        cancelMessageEdit: noop,
        registerTranscriptPersistCanceler: noop,
        syncEditableMessageMetadata: noop,
      },
      "features/messages/user-content.js": {
        markVisibleThreadRead: asyncNoop,
        textContent: item => (typeof item?.text === "string" ? item.text : ""),
        messageCopyText: item => (typeof item?.text === "string" ? item.text : ""),
      },
      "features/queue/queue.js": { applyQueueRead: noop, finishQueueDrag: noop },
      "features/queue/sent-display.js": {
        reconcileConfirmedInputOrder: noop,
        reconcileSentMessageDisplays: () => false,
        sentMessageDisplayFor: () => null,
        settleSentMessageDisplays: noop,
        withSentMessageDisplays: () => [...(pane?.state?.turns?.values?.() || [])],
      },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        setEditingQueuedMessage: noop,
        setPendingSteer: noop,
      },
      "features/quotes/render.js": { closeQuotePreviewPopover: noop },
      "features/quotes/toolbar.js": { dismissQuoteSelectionOverlays: noop },
      "features/session/capabilities.js": {
        antigravityThreadId: id => typeof id === "string" && id.startsWith("antigravity-"),
        backendAvailable: () => true,
        backendConnected: () => stateMod?.connected === true,
        claudeThreadId: id => typeof id === "string" && id.startsWith("claude-"),
        conversationBackend: t => (t?.id?.startsWith("claude-") ? "claude" : t?.id?.startsWith("antigravity-") ? "antigravity" : "codex"),
        isActiveThread: () => false,
        normalizeRelatedView: v => v || null,
        privateInputScope: s => (s?.device ? JSON.stringify([s.device.id, s.device.createdAtMs ?? null]) : null),
        threadLocation: t => t?.cwd || "",
        threadReadOnly: () => false,
        validRelatedThreadId: id => typeof id === "string" && id.length > 0,
      },
      "features/session/connection.js": { setConnection: noop, syncConnectionForActiveBackend: noop },
      "features/session/related.js": {
        animateRelatedSessionExit: asyncNoop,
        canSelectRelatedView: () => true,
        finishRelatedSessionExit: noop,
        relatedViewForThread: () => null,
        syncRelatedSessionLayout: noop,
        syncThreadHash: noop,
      },
      "features/session/related-state.js": {
        relatedMenuTimer: null,
        relatedSelectionVersion: 0,
        relatedSessionView: null,
        relatedThreadViews: new Map(),
        setRelatedBackPending: noop,
        setRelatedMenuTimer: noop,
        setRelatedSelectionVersion: noop,
        setRelatedSessionView: noop,
      },
      "features/session/side-panel.js": {
        releasePaneSidePresence: noop,
        requestSideComposerFocus: noop,
        syncPaneSidePresence: noop,
        syncRequestedSideInput: noop,
      },
      "features/session/thread-cache.js": {
        cacheDisplayData: noop,
        cachedReadingPosition: (_snap, view) => ({ followMessages: false, scrollTop: view.scrollTop, anchor: null }),
        currentThreadDisplay: () => pane?.state?.thread || null,
        discardPersistentThreadDisplay: noop,
        optionalCachedRead: task => task,
        persistentThreadDisplayAllowed: () => true,
        readScope: '["device-a",1]',
        readingPosition: () => ({ followMessages: true, scrollTop: 0, anchor: null }),
        rememberReadingPosition: noop,
        threadEphemeralState: () => false,
      },
      "features/session/thread-display.js": { rememberThreadDisplay: noop },
      "features/shell-state.js": {
        composerScroll: null,
        messagesWidthAnchor: null,
        sessionMenu: null,
        sessionTools: null,
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      "features/sidebar/list.js": { renderSidebar: noop },
      "features/sidebar/mobile-drawer.js": { closeMobileSidebar: noop },
      "features/sidebar/read-state.js": { syncSideThreadUnread: noop },
    },
  });

  [
    stateMod, actionsMod, connStateMod, sessionModelMod, liveStoreMod,
    historyViewMod, historyMod, selectionMod, sessionReaderMod, paneMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/session/connection-state.js"),
    loader.importModule("features/conversation/session-model.js"),
    loader.importModule("features/conversation/live-store.js"),
    loader.importModule("features/conversation/history-view.js"),
    loader.importModule("features/conversation/history.js"),
    loader.importModule("features/conversation/selection.js"),
    loader.importModule("features/conversation/session-reader.js"),
    loader.importModule("features/conversation/conversation-pane.js"),
  ]);

  stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, readOnly: false });
  stateMod.setConnected(true);
  connStateMod.setStream({ readyState: 1 });
  connStateMod.setStreamRetry(null);
  connStateMod.setStreamBackoff(1000);

  actionsMod.registerActions({
    renderApprovals: noop,
    renderItem: item => env.element("div", "item", item?.text || ""),
    renderMessages: noop,
    renderSidebar: noop,
    updateComposer: noop,
    renderQueueArea: noop,
    scheduleMessages: noop,
    reloadThread: asyncNoop,
    selectThread: (...args) => selectionMod.selectThread(...args),
  });

  pane = paneMod.createSessionPanel({
    container: convEl,
    mode: "main",
    threadId: "",
    registerAsMain: true,
    attachElements: {
      root: convEl,
      messagesShell,
      messages: messagesEl,
    },
    callbacks: {
      onThreadReadCommitted: latest => {
        if (latest?.transcriptEvents !== undefined) {
          onReplaceTranscriptEvents?.(latest.transcriptEvents);
        }
      },
    },
  });
  pane.setVisible(true);
  registerCleanup(() => pane.dispose());

  return {
    env,
    pane,
    stateMod,
    connStateMod,
    sessionModelMod,
    liveStoreMod,
    historyViewMod,
    historyMod,
    selectionMod,
    sessionReaderMod,
    transcriptCache: transcriptCacheStub,
    cacheCalls,
    historyCalls,
    threadCalls,
    checkingAtHistoryLoad,
    getPlaceholderCount: () => placeholderCount,
    resetPlaceholderCount: () => { placeholderCount = 0; },
    setNextThreadResponse: fn => { nextThreadResponse = fn; },
    scope: '["device-a",1]',
  };
}


test("切会话零加载与首读防三段闪烁：冷启动 SSE 握手中不闪旧快照、真实指纹联调与失配补拉开启 transcriptChecking", async () => {
  const h = await createLiveSelectionHarness();

  // 场景 1：冷启动在线（刚 openStream，SSE 处于 CONNECTING 态、connected 仍为 false）——必须跳过 IndexedDB transcript，绝不闪旧两轮
  h.stateMod.setConnected(false);
  h.connStateMod.setStream({ readyState: 0 });
  h.setNextThreadResponse(id => ({ thread: { id, title: "冷启动首读会话" } }));
  await h.selectionMod.selectThread("cold-start-online");
  assert.equal(h.getPlaceholderCount(), 1, "冷启动首次在线阅读应直接显示加载占位");
  assert.equal(h.cacheCalls.some(([kind]) => kind === "transcript"), false, "冷启动 SSE CONNECTING 在线态不得从 IndexedDB 读取旧正文");
  assert.deepEqual(h.historyCalls, ["cold-start-online"]);
  assert.deepEqual(h.threadCalls, ["cold-start-online"]);

  // 场景 1b：校验 restoreReadViews 源码不再预灌 transcript 到 transcriptCache
  const threadDisplayJs = await readHarnessAsset("features/session/thread-display.js");
  assert.doesNotMatch(threadDisplayJs, /readCache\.get\(scope,\s*"transcript"/, "restoreReadViews 不得在线预读 transcript 造成重启首读闪烁");

  // 场景 2：真正离线（connected=false 且 stream 已 CLOSED/null）——保留 IndexedDB 正文回退
  h.cacheCalls.length = 0;
  h.historyCalls.length = 0;
  h.threadCalls.length = 0;
  h.resetPlaceholderCount();
  h.stateMod.setConnected(false);
  h.connStateMod.setStream({ readyState: 2 });
  await h.selectionMod.selectThread("first-offline");
  assert.equal(h.cacheCalls.some(([kind, id]) => kind === "transcript" && id === "first-offline"), true, "离线首读应保留 IndexedDB 正文回退");

  // 场景 3：命中 live 状态池且真实指纹完全一致——零占位、零 /api/read/history、仅静默 /api/read/thread
  h.cacheCalls.length = 0;
  h.historyCalls.length = 0;
  h.threadCalls.length = 0;
  h.checkingAtHistoryLoad.length = 0;
  h.resetPlaceholderCount();
  h.stateMod.setConnected(true);
  h.connStateMod.setStream({ readyState: 1 });
  const liveTurn = { id: "turn-latest", status: "inProgress", items: [{ id: "item-thinking", type: "reasoning", status: "inProgress", summary: ["思考中"] }] };
  h.liveStoreMod.putLiveThreadStore(h.scope, "agy-live", {
    thread: { id: "agy-live", title: "AGY 执行中", status: { type: "active" } },
    turns: [liveTurn],
    active: true,
    knownTurnCount: 1,
    syncState: "live",
  });
  h.setNextThreadResponse(id => ({
    thread: {
      id, title: "AGY 执行中", status: { type: "active" },
      historyFingerprint: {
        turnCount: 1, latestTurnId: "turn-latest", latestTurnStatus: "inProgress",
        latestItemCount: 1, latestItemId: "item-thinking", latestItemStatus: "inProgress",
        incompleteItemCount: 1, latestItemContentLen: "思考中".length, checkpointCount: 0, truncatable: false,
      },
    },
  }));
  await h.selectionMod.selectThread("agy-live");
  assert.equal(h.getPlaceholderCount(), 0, "命中 live 状态池切会话不得闪烁加载中占位");
  assert.deepEqual(h.threadCalls, ["agy-live"], "仍应静默发起 /api/read/thread 核对状态与指纹");
  assert.deepEqual(h.historyCalls, [], "真实指纹一致时应彻底免发 /api/read/history");
  assert.deepEqual(JSON.parse(JSON.stringify(h.pane.state.turns.get("turn-latest"))), liveTurn);
  assert.notEqual(h.pane.state.turns.get("turn-latest"), liveTurn, "M1 单源隔离：主面板与 liveStore 绝不共享 turn 引用");
  assert.notEqual(h.pane.state.turns.get("turn-latest").items, liveTurn.items, "M1 单源隔离：主面板与 liveStore 绝不共享 turn.items 引用");
  assert.equal(h.pane.state.transcriptChecking, false, "live 会话切回后不锁分页状态");

  // 场景 4：命中 live 状态池但真实指纹失配——不闪加载中、触发静默补拉且补拉前已置 transcriptChecking = true 防止跨页历史断层
  h.historyCalls.length = 0;
  h.threadCalls.length = 0;
  h.checkingAtHistoryLoad.length = 0;
  h.resetPlaceholderCount();
  h.setNextThreadResponse(id => ({
    thread: {
      id, title: "AGY 执行中", status: { type: "idle" },
      historyFingerprint: {
        turnCount: 8, latestTurnId: "turn-8", latestTurnStatus: "completed",
        latestItemCount: 2, latestItemId: "item-new-reply", latestItemStatus: "completed",
        incompleteItemCount: 0, latestItemContentLen: 10, checkpointCount: 0, truncatable: false,
      },
    },
  }));
  h.pane.rebind({ threadId: "other", creating: false });
  await h.selectionMod.selectThread("agy-live");
  assert.equal(h.getPlaceholderCount(), 0, "指纹失配仍保持当前内容不闪加载中");
  assert.deepEqual(h.historyCalls, ["agy-live"], "指纹失配时自动静默补拉历史");
  assert.deepEqual(h.checkingAtHistoryLoad, [true], "指纹失配发起补拉前必须置 transcriptChecking = true 以防跨页断层与游标冻结");

  // 场景 5：stale 状态池（断线重连后）——保持现有内容不回退加载中，同时并发补拉历史
  h.historyCalls.length = 0;
  h.threadCalls.length = 0;
  h.checkingAtHistoryLoad.length = 0;
  h.resetPlaceholderCount();
  h.liveStoreMod.markLiveThreadStale(h.scope, "agy-live");
  h.pane.rebind({ threadId: "other", creating: false });
  await h.selectionMod.selectThread("agy-live");
  assert.equal(h.getPlaceholderCount(), 0, "stale 会话切回仍先展示原画面不清空回加载中");
  assert.deepEqual(h.historyCalls, ["agy-live"], "stale 会话切回立即触发后台补拉历史");
  assert.deepEqual(h.checkingAtHistoryLoad, [true]);
});


test("readCache.get 走 readonly 事务不阻塞于不相关慢 put()，且严格保障 Read-Your-Own-Writes 与条件过期清理", async () => {
  // 1) 验证 createReadCache.get 走 readonly 事务 + 删后不复活 + 写后立即可读 + 过期清理不误删新写入
  const stores = { records: new Map(), meta: new Map() };
  const modes = [];
  let holdPutFinish = null;
  let fakeNow = 1_000_000;
  const fakeDb = {
    objectStoreNames: { contains: () => true },
    transaction(_names, mode) {
      modes.push(mode);
      let pendingReqs = 0, settled = false;
      const gate = mode === "readwrite" && holdPutFinish ? (() => { const g = holdPutFinish; holdPutFinish = null; return g; })() : null;
      const tryComplete = () => {
        if (settled || pendingReqs > 0) return;
        const finish = () => {
          if (settled || pendingReqs > 0) return;
          settled = true;
          tx.oncomplete?.();
        };
        if (gate) gate.then(() => queueMicrotask(finish));
        else queueMicrotask(finish);
      };
      const tx = {
        oncomplete: null, onerror: null, onabort: null,
        abort() { if (settled) return; settled = true; queueMicrotask(() => tx.onabort?.()); },
        objectStore(name) {
          const map = stores[name];
          return {
            get(key) {
              const req = { result: map.get(key), onsuccess: null };
              pendingReqs++;
              queueMicrotask(() => {
                req.onsuccess?.();
                pendingReqs--;
                tryComplete();
              });
              return req;
            },
            put(value, key) {
              map.set(key, value);
              return {};
            },
            delete(key) { map.delete(key); return {}; },
            clear() { map.clear(); return {}; },
          };
        },
      };
      queueMicrotask(tryComplete);
      return tx;
    },
  };
  const fakeIdb = {
    open() {
      const req = { result: fakeDb, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };
  const cache = createReadCache({ indexedDB: fakeIdb, now: () => fakeNow });
  await cache.activate("scope-a");
  await cache.put("scope-a", "thread", "t-1", { id: "t-1", title: "缓存标题" });

  // 挂起不相关 key 的 put()，验证并发 get("t-1") 走 readonly 事务立即可读
  const putGate = deferred();
  holdPutFinish = putGate.promise;
  const slowPut = cache.put("scope-a", "transcript", "t-big", { turns: [{ id: "1" }] });
  const got = await cache.get("scope-a", "thread", "t-1");
  assert.deepEqual(got, { id: "t-1", title: "缓存标题" }, "get() 必须在慢 put() 尚未提交时立即完成读取");
  assert.equal(modes.at(-1), "readonly", "get() 必须使用 readonly 事务");
  // 同 key 挂起中的 put() 应立即可读（Read-Your-Own-Writes）
  assert.deepEqual(await cache.get("scope-a", "transcript", "t-big"), { turns: [{ id: "1" }] }, "在途 put() 的同 key 读取必须立即返回最新写入");
  // 删后立刻读不得复活旧缓存（例如 remote/threadReverted 紧跟 selectThread）
  const pendingDelete = cache.remove("scope-a", "thread", "t-1");
  assert.equal(await cache.get("scope-a", "thread", "t-1"), null, "在途 remove() 期间同 key 读取必须返回 null，禁止复活旧缓存");
  putGate.resolve();
  await slowPut;
  await pendingDelete;

  // 过期记录触发的后台清理不得误删并发新写入的新鲜数据
  await cache.put("scope-a", "thread", "t-exp", { id: "t-exp", v: 1 }, { maxAge: 100 });
  fakeNow += 200;
  const expiredRead = await cache.get("scope-a", "thread", "t-exp");
  assert.equal(expiredRead, null);
  await cache.put("scope-a", "thread", "t-exp", { id: "t-exp", v: 2 }, { maxAge: 10_000 });
  assert.deepEqual(await cache.get("scope-a", "thread", "t-exp"), { id: "t-exp", v: 2 }, "条件清理不得误删并发新写入的新鲜数据");

  // 2) 校验 session-reader.js（单源读取管线）中 AGY/Claude 首屏最新页默认携带 limit: 4
  const readerJs = await readHarnessAsset("features/conversation/session-reader.js");
  assert.match(readerJs, /antigravityThreadId\(threadId\)[\s\S]*?claudeThreadId\(threadId\)[\s\S]*?limit:\s*4/);
});


test("第二轮全量审计回归：Claude sessionPlan 与版本保护、跨授权 readCache 隔离、状态池裁剪与切会话边界", async () => {
  // 1) P0-2 + P2-3：readCache 跨授权写入/删除/失效立即拒绝且绝不污染新授权；过期 pendingWrites 判 null；孤儿索引自动清理
  {
    const stores = { records: new Map(), meta: new Map() };
    let fakeNow = 10_000;
    const fakeDb = {
      objectStoreNames: { contains: () => true },
      transaction(_names, _mode) {
        let pendingReqs = 0, settled = false;
        const tryComplete = () => {
          if (settled || pendingReqs > 0) return;
          settled = true;
          queueMicrotask(() => tx.oncomplete?.());
        };
        const tx = {
          oncomplete: null, onerror: null, onabort: null,
          abort() { if (settled) return; settled = true; queueMicrotask(() => tx.onabort?.()); },
          objectStore(name) {
            const map = stores[name];
            return {
              get(key) {
                const req = { result: map.get(key), onsuccess: null };
                pendingReqs++;
                queueMicrotask(() => { req.onsuccess?.(); pendingReqs--; tryComplete(); });
                return req;
              },
              put(value, key) { map.set(key, value); return {}; },
              delete(key) { map.delete(key); return {}; },
              clear() { map.clear(); return {}; },
            };
          },
        };
        queueMicrotask(tryComplete);
        return tx;
      },
    };
    const fakeIdb = {
      open() {
        const req = { result: fakeDb, onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };
    const cache = createReadCache({ indexedDB: fakeIdb, now: () => fakeNow });
    await cache.activate("scope-a");
    await cache.activate("scope-b");
    await cache.put("scope-b", "thread", "t-1", { id: "t-1", owner: "b" });
    // 旧授权 scope-a 的迟到 put / remove / invalidate 必须立即拒绝且绝不能污染或抹掉 scope-b
    await assert.rejects(() => cache.put("scope-a", "thread", "t-1", { id: "t-1", owner: "a" }));
    await assert.rejects(() => cache.remove("scope-a", "thread", "t-1"));
    await assert.rejects(() => cache.invalidate("scope-a", "thread"));
    assert.deepEqual(await cache.get("scope-b", "thread", "t-1"), { id: "t-1", owner: "b" }, "旧授权写入/删除/失效绝不能影响新授权读取");

    // 过期 pendingWrites 命中时返回 null，且落盘后绝不得按新时钟续命复活
    const pendingPut = cache.put("scope-b", "thread", "t-short", { id: "t-short" }, { maxAge: 50 });
    fakeNow += 100;
    assert.equal(await cache.get("scope-b", "thread", "t-short"), null, "在途 pendingWrites 过期后必须返回 null");
    assert.equal(await pendingPut, false, "排队期间已过期的 put 事务不得写入复活");
    assert.equal(await cache.get("scope-b", "thread", "t-short"), null, "过期 put 事务提交后再次读取仍必须为 null");

    // 孤儿索引条目（meta.index 存在但 records 缺失非字符串）应返回 null 并清理孤儿索引
    await cache.put("scope-b", "thread", "t-orphan", { id: "t-orphan" }, { maxAge: 60_000 });
    const orphanKey = JSON.stringify(["thread", "t-orphan"]);
    stores.records.delete(orphanKey);
    assert.equal(await cache.get("scope-b", "thread", "t-orphan"), null);
    await new Promise(resolvePromise => setTimeout(resolvePromise, 15));
    assert.equal(
      (stores.meta.get("index") || []).some(e => e.key === orphanKey),
      false,
      "孤儿索引条目必须在读取发现非字符串后异步清理出 meta.index",
    );
  }

  // 2) P0-5 + P1-5 + P1-6：live-store 完成态同构、字节序子代理映射、localTruncated 保护、长会话保留新轮、live-ingest 空 turn/started 保持 live + 迟到防重激活 + compaction 先置 completed + partialItems
  {
    const loader = createHarnessModuleLoader({
      mocks: {
        "features/appearance/theme.js": {
          appearance: { liveThreadCacheLimit: 4 },
          liveThreadCacheDefault: 4,
          liveThreadCacheMin: 1,
          liveThreadCacheMax: 20,
        },
        "core/pane-registry.js": { isProtectedLiveThread: () => false },
        "features/approval-state.js": { blockingRequestState: () => ({}) },
        "features/conversation/history-state.js": {
          completedItem: item => !!item && (["completed", "failed", "interrupted", "declined", "cancelled", "canceled"].includes(item.status) || item.remoteItemCompleted === true),
          normalizeDisplayedTurnItems: items => (Array.isArray(items) ? items : []),
          normalizeDisplayedUserMessage: item => item,
          storedTranscriptEventTypes: new Set(["modelChanged", "modelRerouted", "contextCompaction", "goalCompleted"]),
        },
        "features/conversation/transcript-events.js": {
          enrichTurnTranscriptEvents: turn => turn,
          mergeItemProjection: (prev, next) => ({ ...(prev || {}), ...(next || {}) }),
          mergeTranscriptEventEntry: (targetMap, entry) => {
            if (!targetMap || typeof entry?.turnId !== "string" || typeof entry?.item?.id !== "string") return false;
            if (!["contextCompaction", "modelChanged", "modelRerouted"].includes(entry.item.type)) return false;
            targetMap.set(`${entry.turnId}:${entry.item.id}`, { turnId: entry.turnId, item: entry.item, beforeItemId: entry.beforeItemId ?? null });
            return true;
          },
        },
        "features/queue/sent-display.js": { reconcileConfirmedInputOrder: noop },
      },
    });
    const [liveStore, liveIngest] = await Promise.all([
      loader.importModule("features/conversation/live-store.js"),
      loader.importModule("features/conversation/live-ingest.js"),
    ]);

    // P0-5: isFingerprintItemCompleted 与后端完全同构
    assert.equal(liveStore.isFingerprintItemCompleted({ type: "collabAgentToolCall", status: "inProgress", completedAtMs: 1234 }, true), false, "AGY 进行中子代理卡片即使含 completedAtMs 也必须判未完成");
    assert.equal(liveStore.isFingerprintItemCompleted({ type: "claudeLocalCommand", completedAtMs: 2000 }, false), true, "Claude 已带 completedAtMs 的本地命令判已完成");
    assert.equal(liveStore.isFingerprintItemCompleted({ type: "userMessage" }, true), true, "终态轮次缺失 status 的 userMessage 判已完成");
    assert.equal(liveStore.isFingerprintItemCompleted({ type: "userMessage" }, false), false, "进行中轮次缺失 status 的 userMessage 判未完成");

    // P0-5: subagentStates 码点序（'B' < 'a'）、modelChanged 过滤与 localTruncated 保护
    const fpStore = {
      hydrated: true, syncState: "live", knownTurnCount: 1,
      turns: new Map([["t1", {
        id: "t1", status: "completed",
        items: [
          { id: "u1", type: "userMessage" },
          { id: "mc1", type: "modelChanged", model: "gpt-5" },
          { id: "sub1", type: "subAgentActivity", status: "completed", agents_states: { "a-id": "active", "B-id": { status: "completed" } } },
          { id: "a1", type: "agentMessage", text: "ok" },
        ],
      }]]),
    };
    assert.equal(liveStore.liveThreadMatchesFingerprint(fpStore, {
      historyFingerprint: {
        turnCount: 1, latestTurnId: "t1", latestTurnStatus: "completed",
        latestItemCount: 3, incompleteItemCount: 0, checkpointCount: 0, truncatable: false,
        latestItemId: "a1", latestItemStatus: null, latestItemContentLen: 2,
        subagentStates: [{ id: "sub1", status: "completed", agents: [["B-id", "completed"], ["a-id", "active"]] }],
      },
    }), true, "modelChanged 过滤 + 码点排序 + 终态缺失 status 条目应与后端指纹完全一致");
    assert.equal(liveStore.liveThreadMatchesFingerprint(fpStore, {
      historyFingerprint: {
        turnCount: 1, latestTurnId: "t1", latestTurnStatus: "completed",
        latestItemCount: 50, incompleteItemCount: 0, checkpointCount: 3, truncatable: true,
        latestItemId: "a1", latestItemStatus: null, latestItemContentLen: 2,
        subagentStates: [{ id: "older-sub-outside-window", status: "completed", agents: [] }],
      },
    }), true, "truncatable=true 时被截断的更早 checkpointCount 与窗外子代理卡片不得误报失配");

    // P1-5: 超过 MAX_PARKED_TURNS(24) 时裁剪旧页但完整保留 recentWindowTurns 之后的新增实时轮次 T26/T27
    const turns27 = Array.from({ length: 27 }, (_, i) => ({ id: `turn-${i + 1}`, status: "completed", items: [] }));
    const windowStartTurns = turns27.slice(20, 25); // turn-21..turn-25
    const parked = liveStore.putLiveThreadStore("s1", "long-thread", {
      thread: { id: "long-thread", status: { type: "idle" } },
      turns: turns27,
      recentWindowTurns: windowStartTurns,
      recentWindowCursor: "cursor-20",
      knownTurnCount: 27,
    });
    assert.deepEqual(
      Array.from(parked.turns.keys()),
      ["turn-21", "turn-22", "turn-23", "turn-24", "turn-25", "turn-26", "turn-27"],
      "离开超长会话裁剪旧页时必须完整保留 recentWindowTurns 之后的新增实时轮次 turn-26/turn-27",
    );

    // P1-6: 空 turn/started 保持 live；迟到 turn/started 不重激活终态轮；contextCompaction 先设 completed 再入 transcriptEvents；missing-start 记 partialItems；支持 nativeError 兜底
    const bgStore = liveStore.putLiveThreadStore("s1", "codex-bg", {
      thread: { id: "codex-bg", status: { type: "idle" } },
      turns: [{ id: "t-done", status: "completed", items: [] }],
      active: false, knownTurnCount: 1, syncState: "live",
    });
    liveIngest.ingestBackgroundThreadEvent("s1", { method: "turn/started" }, {
      threadId: "codex-bg", turn: { id: "t-done", items: [] },
    }, { selectedId: "other" });
    assert.equal(bgStore.turns.get("t-done").status, "completed", "迟到 turn/started 不得把已终态轮次重激活为 inProgress");
    liveIngest.ingestBackgroundThreadEvent("s1", { method: "turn/started" }, {
      threadId: "codex-bg", turn: { id: "t-2", items: [] },
    }, { selectedId: "other" });
    assert.equal(bgStore.syncState, "live", "Codex 空 items 的 turn/started 不得无条件标 stale");
    liveIngest.ingestBackgroundThreadEvent("s1", { method: "item/completed" }, {
      threadId: "codex-bg", turnId: "t-2", item: { id: "cmp-2", type: "contextCompaction" },
    }, { selectedId: "other" });
    assert.equal(bgStore.transcriptEvents.get("t-2:cmp-2")?.item?.completed, true, "contextCompaction 写入 store.transcriptEvents 前必须已标记 completed=true");
    liveIngest.ingestBackgroundThreadEvent("s1", { method: "item/agentMessage/delta" }, {
      threadId: "codex-bg", turnId: "t-2", itemId: "orphan-delta", delta: "半截",
    }, { selectedId: "other" });
    assert.equal(bgStore.partialItems.has("t-2:orphan-delta"), true, "漏收 item/started 必须记录到 store.partialItems");
    liveIngest.ingestBackgroundThreadEvent("s1", { method: "error" }, {}, {
      selectedId: "other",
      nativeError: { threadId: "codex-bg", turnId: "t-2", terminal: true, turnError: { message: "boom" } },
    });
    assert.equal(bgStore.turns.get("t-2").status, "failed", "nativeError 兜底 threadId/turnId 必须生效");

    // 第三轮 P2-A：未入 turns 但已记录在 lastTurnOutcome 的终态轮收到迟到 turn/started，不得递增 knownTurnCount 或写幽灵 inProgress 空轮
    const ghostStore = liveStore.putLiveThreadStore("s1", "ghost-guard", {
      thread: { id: "ghost-guard", status: { type: "idle" }, lastTurnOutcome: { turnId: "t-old-done", status: "completed" } },
      turns: [{ id: "t-current", status: "completed", items: [] }],
      active: false, knownTurnCount: 2, syncState: "live",
    });
    liveIngest.ingestBackgroundThreadEvent("s1", { method: "turn/started" }, {
      threadId: "ghost-guard", turn: { id: "t-old-done", items: [] },
    }, { selectedId: "other" });
    assert.equal(ghostStore.turns.has("t-old-done"), false, "已由 lastTurnOutcome 终结的迟到 turn/started 不得写入幽灵 inProgress 轮");
    assert.equal(ghostStore.knownTurnCount, 2, "已忽略的迟到 turn/started 不得递增 knownTurnCount");

    // 第三轮 P1-B：Codex（messageEditHistory: true）后台 turn/completed 且 userMessage 缺 messageMetadata 时按需标 stale；AGY 保持 live
    const codexEditStore = liveStore.putLiveThreadStore("s1", "codex-edit-meta", {
      thread: { id: "codex-edit-meta", status: { type: "active" }, capabilities: { messageEditHistory: true } },
      turns: [{ id: "t-c1", status: "inProgress", items: [{ id: "u-c1", type: "userMessage", status: "completed" }] }],
      active: true, knownTurnCount: 1, syncState: "live",
    });
    liveIngest.ingestBackgroundThreadEvent("s1", { method: "turn/completed" }, {
      threadId: "codex-edit-meta", turnId: "t-c1",
      turn: { id: "t-c1", status: "completed", items: [{ id: "a-c1", type: "agentMessage", status: "completed", text: "ok" }] },
    }, { selectedId: "other" });
    assert.equal(codexEditStore.syncState, "stale", "Codex 后台完成且缺 messageMetadata 时须按需标 stale 静默补齐编辑元数据");
  }

  // 3) P0-1：restoreTranscript 先恢复 Claude sessionPlan 再写 turnFieldVersions；mergeHistoryTurn 保护 liveTouched 定稿/流式条目与终态轮次
  {
    const h = await createLiveSelectionHarness();
    const claudeId = "claude-00000000-0000-4000-8000-000000000055";
    const entry = h.liveStoreMod.putLiveThreadStore(h.scope, claudeId, {
      thread: { id: claudeId, title: "Claude Plan", status: { type: "idle" } },
      turns: [{ id: "t-plan", status: "completed", items: [{ id: "m-1", type: "agentMessage", status: "completed", text: "最终答复" }] }],
      sessionPlan: [{ step: "步骤一", status: "completed" }],
      partialItems: ["t-plan:m-partial"],
      active: false, knownTurnCount: 1, syncState: "stale",
    });
    entry.touchedFields.add("$session:plan");
    entry.touchedTurns.add("t-plan");
    entry.touchedItems.add("t-plan:m-1");

    h.pane.rebind({ threadId: claudeId, creating: false });
    h.pane.bumpMessageVersion(5);
    h.historyViewMod.restoreTranscript(claudeId);
    assert.deepEqual(Array.from(h.pane.state.sessionPlan || []), [{ step: "步骤一", status: "completed" }], "Claude sessionPlan 必须在 touchedFields 登记前恢复，绝不能被清空");
    assert.equal(h.pane.state.partialItems.has("t-plan:m-partial"), true, "liveStore.partialItems 必须同步恢复到前台 partialItems");
    // 紧接着发起静默校准 readVersion === messageVersion，滞后的服务端 inProgress 快照不得降级已定稿的 liveTouched 条目与轮次
    const merged = h.historyMod.mergeHistoryTurn({
      id: "t-plan", status: "inProgress",
      items: [{ id: "m-1", type: "agentMessage", status: "inProgress", text: "半截" }],
    }, h.pane.state.messageVersion, { cached: true, state: h.pane.state });
    assert.equal(merged.status, "completed", "滞后 inProgress 快照不得降级已终态的 liveTouched 轮次");
    assert.equal(merged.items[0].status, "completed", "cached 校验下滞后 inProgress 快照不得回滚 liveTouched 已定稿条目");
    assert.equal(merged.items[0].text, "最终答复");
  }

  // 4) P1-3 + P1-4 + P1-7 + P2-1 + P2-2 + P2-4：错误退避允许离线回退+合并阅读位置；上翻不污染 addedTurns；失配中止旧翻页；undefined transcriptEvents 不清空；stale 不洗白；resetMessages 清 refreshTimer；conversationId/queued:false 对齐
  {
    const replacedEventsCalls = [];
    let olderAborted = false;
    let olderHistoryGate = null;
    const h = await createLiveSelectionHarness({
      readCacheGetImpl: async (_owner, kind) => {
        if (kind === "transcript") return { turns: [{ id: "t-off", status: "completed", items: [] }], transcriptEvents: [], historyCursor: null, followMessages: true, scrollTop: 0 };
        if (kind === "view") return { threadId: "backoff-offline", followMessages: false, scrollTop: 420, anchor: null };
        return null;
      },
      onReplaceTranscriptEvents: evs => { replacedEventsCalls.push(evs); },
      onHistoryFetch: (payload, signal) => {
        if (payload.cursor && olderHistoryGate) {
          return new Promise((resolvePromise, rejectPromise) => {
            const onAbort = () => {
              olderAborted = true;
              rejectPromise(new DOMException("Aborted", "AbortError"));
            };
            if (signal?.aborted) { onAbort(); return; }
            signal?.addEventListener?.("abort", onAbort, { once: true });
            olderHistoryGate.promise.then(resolvePromise, rejectPromise);
          });
        }
        return { turns: [], nextCursor: null };
      },
    });

    // P1-3: 错误重连退避期（stream.readyState === CONNECTING 但 streamRetry != null）允许读取 IndexedDB 并合并 view:last 滚动位置
    h.stateMod.setConnected(false);
    h.connStateMod.setStream({ readyState: 0 });
    h.connStateMod.setStreamRetry(123);
    h.connStateMod.setStreamBackoff(2000);
    await h.selectionMod.selectThread("backoff-offline");
    assert.equal(h.cacheCalls.some(([k, id]) => k === "transcript" && id === "backoff-offline"), true, "错误退避期必须允许离线回退读取 transcript");
    assert.equal(h.cacheCalls.some(([k, id]) => k === "view" && id === "last"), true, "离线回退必须同时读取 view:last 合并阅读位置");
    assert.equal(h.transcriptCache.get("device-a", "backoff-offline").scrollTop, 420);

    // P1-7 + P2-1: 上翻加载更早轮次不污染 addedTurns，且 thread.transcriptEvents === undefined 不覆盖清空已恢复事件
    h.stateMod.setConnected(true);
    h.connStateMod.setStream({ readyState: 1 });
    h.connStateMod.setStreamRetry(null);
    h.connStateMod.setStreamBackoff(1000);
    h.historyCalls.length = 0;
    replacedEventsCalls.length = 0;
    h.liveStoreMod.putLiveThreadStore(h.scope, "agy-scroll-test", {
      thread: { id: "agy-scroll-test", title: "AGY", status: { type: "idle" } },
      turns: [{ id: "t-2", status: "completed", items: [{ id: "m-2", type: "agentMessage", status: "completed", text: "hi" }] }],
      transcriptEvents: [{ turnId: "t-2", item: { id: "ev-1", type: "contextCompaction", completed: true } }],
      historyCursor: "1", knownTurnCount: 2, active: false, syncState: "live",
    });
    h.setNextThreadResponse(id => {
      // 模拟用户在 /api/read/thread 返回前已上翻加载了更早一轮 t-1 到 turns 前端
      h.pane.state.turns = new Map([["t-1", { id: "t-1", status: "completed", items: [] }], ...h.pane.state.turns.entries()]);
      return {
        thread: {
          id, title: "AGY", status: { type: "idle" },
          historyFingerprint: {
            turnCount: 2, latestTurnId: "t-2", latestTurnStatus: "completed",
            latestItemCount: 1, incompleteItemCount: 0, checkpointCount: 0, truncatable: false,
            latestItemId: "m-2", latestItemStatus: "completed", latestItemContentLen: 2,
          },
        },
      };
    });
    await h.selectionMod.selectThread("agy-scroll-test");
    assert.equal(h.historyCalls.length, 0, "上翻插入前置旧轮次不得被误计入 addedTurns 引发指纹假失配");
    assert.equal(replacedEventsCalls.length, 1, "thread.transcriptEvents 为 undefined 时仅 restoreTranscript 调用一次，不得再调用 replaceTranscriptEvents(undefined) 清空");

    // P1-7: 指纹失配且 historyLoadingOlder 在途时必须先 abort 旧翻页控制器
    h.historyCalls.length = 0;
    olderAborted = false;
    olderHistoryGate = deferred();
    h.pane.rebind({ threadId: "other", creating: false });
    h.setNextThreadResponse(async id => {
      // 在 /api/read/thread 返回前发起真实的上翻旧页加载（historyLoadingOlder = true）
      void h.pane.loadHistory(true).catch(() => {});
      await settle();
      return {
        thread: {
          id, title: "AGY", status: { type: "idle" },
          historyFingerprint: {
            turnCount: 3, latestTurnId: "t-3", latestTurnStatus: "completed",
            latestItemCount: 1, incompleteItemCount: 0, checkpointCount: 0, truncatable: false,
            latestItemId: "m-3", latestItemStatus: "completed", latestItemContentLen: 2,
          },
        },
      };
    });
    await h.selectionMod.selectThread("agy-scroll-test");
    assert.equal(olderAborted, true, "指纹失配时必须先中止在途 historyLoadingOlder 请求");
    assert.ok(h.historyCalls.filter(id => id === "agy-scroll-test").length >= 2);
    olderHistoryGate.resolve({ turns: [], nextCursor: null });

    // P1-4 + P2-2: 运行时实测 transcript.js 的 resetMessages 清理 refreshTimer，且 rememberTranscript 不洗白 stale，仅 markFresh 恢复 live
    let clearedTimerToken = null;
    const readStateObj = { historyInFlight: false, historyLatestPending: false, threadInFlight: false };
    const trMainState = {
      selectedId: "t-stale-check",
      thread: { id: "t-stale-check", title: "T", status: { type: "idle" } },
      turns: new Map([["t1", { id: "t1", status: "completed", items: [] }]]),
      historyCursor: null,
      historyInitialized: true,
      sessionPlan: null,
      transcriptEvents: new Map(),
      renderedItems: new Map(),
      renderedTurns: new Map(),
      renderedActivities: new Map(),
      transcriptChecking: false,
      partialItems: new Set(),
      latestHistoryReadFailed: false,
    };
    const trMainPane = {
      state: trMainState,
      getInFlightReadState: () => readStateObj,
      resetTranscriptState: noop,
      resetNotifiedSnapshots: noop,
    };
    const trLoader = createHarnessModuleLoader({
      globals: {
        document: h.env.document,
        window: h.env.window,
        clearTimeout: t => { clearedTimerToken = t; },
        cancelAnimationFrame: noop,
      },
      mocks: {
        "core/pane-registry.js": {
          getMainConversationPane: () => trMainPane,
          readMainComposerState: () => ({ selectedModel: "", selectedEffort: "" }),
          readMainSessionState: () => trMainState,
          isProtectedLiveThread: () => false,
        },
        "core/stores.js": { transcriptCache: { put: () => null } },
        "features/appearance/theme.js": {
          appearance: { liveThreadCacheLimit: 4 },
          liveThreadCacheDefault: 4, liveThreadCacheMin: 1, liveThreadCacheMax: 20,
        },
        "features/composer/send-state.js": { clearPendingFeedbackTimer: noop },
        "features/conversation/event-sync.js": { resetNotifiedPassiveState: noop },
        "features/conversation/history-state.js": {
          completedItem: item => !!item && ["completed", "failed", "interrupted"].includes(item.status),
          currentClaudeHistoryOrder: () => null,
          historyLoadFrame: null,
          messageFrame: null,
          recentHistoryPage: null,
          setHistoryLoadFrame: noop,
          setMessageFrame: noop,
          setRecentHistoryPage: noop,
          storedTranscriptEventTypes: new Set(["contextCompaction", "modelChanged"]),
        },
        "features/conversation/stream-pacer.js": { clearStreamPacer: noop },
        "features/conversation/selection-state.js": {
          selectionController: null,
          setRelatedReturnTranscript: noop,
          setSelectionController: noop,
        },
        "features/messages/activity-state.js": { stopActivityTimer: noop },
        "features/messages/media-state.js": { abortMessageImageRefreshes: noop },
        "features/messages/message-edit.js": { registerTranscriptPersistCanceler: noop },
        "features/queue/queue.js": { finishQueueDrag: noop },
        "features/queue/sent-display.js": { withSentMessageDisplays: () => [...trMainState.turns.values()] },
        "features/session/capabilities.js": {
          isActiveThread: () => false,
          normalizeRelatedView: () => null,
          privateInputScope: s => s.scope,
        },
        "features/session/related-state.js": { relatedSessionView: null },
        "features/session/thread-cache.js": {
          cacheDisplayData: noop,
          readingPosition: () => ({ followMessages: true, scrollTop: 0, anchor: null }),
          rememberReadingPosition: noop,
          threadEphemeralState: () => false,
        },
        "features/session/thread-display.js": { rememberThreadDisplay: noop },
        "features/shell-state.js": { composerScroll: { expand: noop } },
        "features/sidebar/deletion-state.js": { threadDeleted: () => false },
      },
    });
    const [trStateMod, trConnStateMod, trLiveStore, trApi] = await Promise.all([
      trLoader.importModule("core/state.js"),
      trLoader.importModule("features/session/connection-state.js"),
      trLoader.importModule("features/conversation/live-store.js"),
      trLoader.importModule("features/conversation/transcript.js"),
    ]);
    trStateMod.setConnected(true);
    trStateMod.setSession({ device: { id: "dev-1" }, scope: "s-tr" });
    trConnStateMod.setRefreshTimer(98765);

    trApi.resetMessages();
    assert.equal(clearedTimerToken, 98765, "resetMessages 必须清理遗留 refreshTimer");
    assert.equal(trConnStateMod.refreshTimer, null);

    // 标脏后不带 markFresh 调用 rememberTranscript 必须保留 stale，不得洗白为 live
    trLiveStore.putLiveThreadStore("s-tr", "t-stale-check", {
      thread: trMainState.thread, turns: [...trMainState.turns.values()], syncState: "stale", hydrated: true,
    });
    trApi.rememberTranscript({ retainView: true });
    assert.equal(trLiveStore.getLiveThreadStore("s-tr", "t-stale-check").syncState, "stale", "离开会话未经过 markFresh 认证时绝不能洗白 stale");
    // 明确 markFresh: true 且无其他挂起条件时恢复为 live
    trApi.rememberTranscript({ markFresh: true });
    assert.equal(trLiveStore.getLiveThreadStore("s-tr", "t-stale-check").syncState, "live", "最新页历史加载完成传 markFresh: true 后应恢复 live");
    // 第三轮 P1-A：健康 live 会话上翻旧页（markFresh: false, finishingHistoryRead: true）收尾时 historyRequest 仍未清零，绝不得误标 stale
    readStateObj.historyInFlight = true;
    readStateObj.historyLatestPending = false;
    trApi.rememberTranscript({ markFresh: false, finishingHistoryRead: true });
    assert.equal(trLiveStore.getLiveThreadStore("s-tr", "t-stale-check").syncState, "live", "上翻旧页正常收尾不得把健康 live 会话误毒化为 stale");
    // 若原先已是 stale，仅上翻旧页收尾仍须保持 stale
    trLiveStore.markLiveThreadStale("s-tr", "t-stale-check");
    trApi.rememberTranscript({ markFresh: false, finishingHistoryRead: true });
    assert.equal(trLiveStore.getLiveThreadStore("s-tr", "t-stale-check").syncState, "stale", "已有 stale 态在上翻旧页收尾后仍须保留 stale");
    readStateObj.historyInFlight = false;
    trApi.rememberTranscript({ markFresh: true, finishingHistoryRead: true });
    assert.equal(trLiveStore.getLiveThreadStore("s-tr", "t-stale-check").syncState, "live");
    // 断线或有在途 threadRequest 时离开必须标 stale
    readStateObj.threadInFlight = true;
    trApi.rememberTranscript({ retainView: true });
    assert.equal(trLiveStore.getLiveThreadStore("s-tr", "t-stale-check").syncState, "stale", "在途 threadRequest 期间离开必须标 stale");
    readStateObj.threadInFlight = false;
    trApi.rememberTranscript({ markFresh: true });
    trStateMod.setConnected(false);
    trApi.rememberTranscript({ retainView: true });
    assert.equal(trLiveStore.getLiveThreadStore("s-tr", "t-stale-check").syncState, "stale", "断线期间离开必须标 stale");

    // P2-4: confirmSendDisplay 兼容 conversationId 与 { ok: true, queued: false, queuedMessages: [] }
    const sentLoader = createHarnessModuleLoader({
      globals: { document: h.env.document, window: h.env.window },
      mocks: {
        "core/pane-registry.js": {
          dispatchToSubscribedPanes: noop,
          readMainSessionState: () => ({ selectedId: "t-conv", turns: new Map() }),
        },
        "local-inputs.js": { stagedImageUrl: img => img.url },
        "features/queue/state.js": {
          queueMessageDisplayPrompt: m => m.prompt || "",
          queueMessageIdentity: m => m.id,
          queueMessageQuotes: () => [],
          queueMessageText: m => m.text || "",
        },
        "features/quotes/model.js": { normalizeQuoteInput: v => v },
        "features/session/capabilities.js": { privateInputScope: s => s.scope },
      },
    });
    const [sentStateMod, sentApi] = await Promise.all([
      sentLoader.importModule("core/state.js"),
      sentLoader.importModule("features/queue/sent-display.js"),
    ]);
    sentStateMod.setSession({ device: { id: "d1" }, scope: "s1" });
    assert.equal(
      sentApi.confirmSendDisplay(
        { threadId: "t-conv", clientUserMessageId: "c-1", prompt: "hello" },
        { ok: true, conversationId: "t-conv", queued: false, queuedMessages: [] }
      ),
      true,
      "confirmSendDisplay 必须兼容 conversationId 与 queued:false 的直发回执",
    );
    assert.equal(
      sentApi.confirmSendDisplay(
        { threadId: "t-conv", clientUserMessageId: "c-2", prompt: "mismatch" },
        { ok: true, conversationId: "t-other", queued: false, queuedMessages: [] }
      ),
      false,
      "conversationId 不匹配时必须拒绝确认",
    );
  }
});
