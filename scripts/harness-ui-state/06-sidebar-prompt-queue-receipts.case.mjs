import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "../harness-esm-loader.mjs";
import { createSidebarPreferenceStore } from "../../assets/harness/recovery-store.js";
import { sessionStatusPresentation } from "../../assets/harness/session-status.js";

const activeCleanups = [];

function registerCleanup(fn) {
  activeCleanups.push(fn);
  return fn;
}

afterEach(async () => {
  while (activeCleanups.length) {
    const fn = activeCleanups.pop();
    try {
      await fn();
    } catch {}
  }
});

// ---- 通用 ESM 测试辅助工具 ----

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: name => (String(name).toLowerCase() === "content-type" ? "application/json" : null),
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function createMemoryStorage(initial = {}) {
  const records = new Map(Object.entries(initial));
  return {
    records,
    get length() {
      return records.size;
    },
    key(index) {
      return [...records.keys()][index] ?? null;
    },
    getItem(key) {
      return records.has(key) ? records.get(key) : null;
    },
    setItem(key, value) {
      records.set(key, String(value));
    },
    removeItem(key) {
      records.delete(key);
    },
    clear() {
      records.clear();
    },
  };
}

class FakeDomNode {
  constructor(tag = "div", className = "", text = "", ownerDoc = null) {
    this.tagName = String(tag).toUpperCase();
    this.tag = String(tag).toLowerCase();
    this.localName = this.tag;
    this.className = className || "";
    this.ownText = text == null ? "" : String(text);
    this._innerHTML = "";
    this.children = [];
    this.childNodes = this.children;
    this.attributes = new Map();
    this.dataset = {};
    this.style = {
      _props: new Map(),
      setProperty(k, v) { this._props.set(k, String(v)); },
      removeProperty(k) { this._props.delete(k); },
      getPropertyValue(k) { return this._props.get(k) || ""; },
    };
    this.listeners = new Map();
    this.disabled = false;
    this.hidden = false;
    this.inert = false;
    this.isConnected = true;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.scrollHeight = 100;
    this.clientHeight = 100;
    this.parentElement = null;
    this.parentNode = null;
    this.ownerDocument = ownerDoc;
    this.id = "";
    this.title = "";
    this.type = "";
    this.value = "";
    this.tabIndex = 0;
    this.classList = {
      contains: name => String(this.className || "").split(/\s+/).filter(Boolean).includes(name),
      add: (...names) => {
        const set = new Set(String(this.className || "").split(/\s+/).filter(Boolean));
        for (const n of names) if (n) set.add(n);
        this.className = [...set].join(" ");
      },
      remove: (...names) => {
        const drop = new Set(names);
        this.className = String(this.className || "").split(/\s+/).filter(n => n && !drop.has(n)).join(" ");
      },
      toggle: (name, force) => {
        const has = this.classList.contains(name);
        const next = force === undefined ? !has : Boolean(force);
        if (next) this.classList.add(name);
        else this.classList.remove(name);
        return next;
      },
    };
  }
  get firstChild() { return this.children[0] ?? null; }
  get lastChild() { return this.children.at(-1) ?? null; }
  get firstElementChild() { return this.children[0] ?? null; }
  get textContent() {
    return this.ownText + this.children.map(child => (typeof child === "string" ? child : child?.textContent ?? "")).join("");
  }
  set textContent(value) {
    this.ownText = value == null ? "" : String(value);
    for (const child of this.children) {
      if (child && typeof child === "object") {
        child.parentElement = null;
        child.parentNode = null;
      }
    }
    this.children.length = 0;
  }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(value) {
    this._innerHTML = value == null ? "" : String(value);
    if (!this._innerHTML) {
      for (const child of this.children) {
        if (child && typeof child === "object") {
          child.parentElement = null;
          child.parentNode = null;
        }
      }
      this.children.length = 0;
      this.ownText = "";
    }
  }
  _attach(child) {
    if (child == null) return null;
    if (typeof child === "string" || typeof child === "number") {
      const textNode = new FakeDomNode("#text", "", String(child), this.ownerDocument);
      textNode.parentElement = this;
      textNode.parentNode = this;
      return textNode;
    }
    if (child.tag === "#fragment") {
      const items = [...child.children];
      child.children.length = 0;
      return items.map(item => this._attach(item)).filter(Boolean);
    }
    if (child.parentElement && child.parentElement !== this) {
      child.remove?.();
    }
    child.parentElement = this;
    child.parentNode = this;
    child.isConnected = this.isConnected;
    return child;
  }
  append(...nodes) {
    for (const raw of nodes) {
      const attached = this._attach(raw);
      if (Array.isArray(attached)) this.children.push(...attached);
      else if (attached) this.children.push(attached);
    }
  }
  prepend(...nodes) {
    const list = [];
    for (const raw of nodes) {
      const attached = this._attach(raw);
      if (Array.isArray(attached)) list.push(...attached);
      else if (attached) list.push(attached);
    }
    this.children.unshift(...list);
  }
  appendChild(child) {
    this.append(child);
    return child;
  }
  insertBefore(newNode, refNode) {
    const attached = this._attach(newNode);
    const items = Array.isArray(attached) ? attached : attached ? [attached] : [];
    const idx = refNode ? this.children.indexOf(refNode) : -1;
    if (idx < 0) this.children.push(...items);
    else this.children.splice(idx, 0, ...items);
    return newNode;
  }
  before(...nodes) {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx < 0) return;
    const items = [];
    for (const raw of nodes) {
      const attached = this.parentElement._attach(raw);
      if (Array.isArray(attached)) items.push(...attached);
      else if (attached) items.push(attached);
    }
    this.parentElement.children.splice(idx, 0, ...items);
  }
  after(...nodes) {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx < 0) return;
    const items = [];
    for (const raw of nodes) {
      const attached = this.parentElement._attach(raw);
      if (Array.isArray(attached)) items.push(...attached);
      else if (attached) items.push(attached);
    }
    this.parentElement.children.splice(idx + 1, 0, ...items);
  }
  replaceWith(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    const idx = parent.children.indexOf(this);
    if (idx < 0) return;
    this.parentElement = null;
    this.parentNode = null;
    this.isConnected = false;
    const items = [];
    for (const raw of nodes) {
      const attached = parent._attach(raw);
      if (Array.isArray(attached)) items.push(...attached);
      else if (attached) items.push(attached);
    }
    parent.children.splice(idx, 1, ...items);
  }
  remove() {
    const parent = this.parentElement;
    if (!parent) return;
    const idx = parent.children.indexOf(this);
    if (idx >= 0) parent.children.splice(idx, 1);
    this.parentElement = null;
    this.parentNode = null;
    this.isConnected = false;
  }
  replaceChildren(...nodes) {
    for (const child of this.children) {
      if (child && typeof child === "object") {
        child.parentElement = null;
        child.parentNode = null;
      }
    }
    this.children.length = 0;
    this.ownText = "";
    this.append(...nodes);
  }
  setAttribute(name, value) {
    const key = String(name);
    const str = String(value);
    this.attributes.set(key, str);
    if (key === "id") this.id = str;
    if (key === "class") this.className = str;
    if (key === "title") this.title = str;
    if (key.startsWith("data-")) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = str;
    }
  }
  getAttribute(name) {
    const key = String(name);
    if (this.attributes.has(key)) return this.attributes.get(key);
    if (key === "id" && this.id) return this.id;
    if (key === "src" && this.src != null) return String(this.src);
    if (key === "href" && this.href != null) return String(this.href);
    if (key.startsWith("data-")) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      if (this.dataset[camel] !== undefined) return String(this.dataset[camel]);
    }
    return null;
  }
  removeAttribute(name) {
    this.attributes.delete(String(name));
  }
  hasAttribute(name) {
    return this.attributes.has(String(name));
  }
  contains(node) {
    if (this === node) return true;
    for (const child of this.children) {
      if (child?.contains?.(node)) return true;
    }
    return false;
  }
  matches(selector) {
    const sel = String(selector || "").trim();
    if (!sel) return false;
    if (sel.includes(",")) return sel.split(",").some(part => this.matches(part.trim()));
    if (sel.includes(" ")) {
      const parts = sel.split(/\s+/).filter(Boolean);
      const last = parts.pop();
      if (!this.matches(last)) return false;
      let ancestor = this.parentElement;
      while (parts.length && ancestor) {
        if (ancestor.matches(parts.at(-1))) parts.pop();
        ancestor = ancestor.parentElement;
      }
      return parts.length === 0;
    }
    if (sel === "*") return true;
    let rest = sel;
    const attrMatches = [];
    rest = rest.replace(/\[([^\]=]+)(?:=(["']?)(.*?)\2)?\]/g, (_, name, _q, val) => {
      attrMatches.push([name.trim(), val]);
      return "";
    });
    for (const [name, expected] of attrMatches) {
      const actual = this.getAttribute(name);
      if (expected === undefined) {
        if (actual == null) return false;
      } else if (actual !== expected) {
        return false;
      }
    }
    const idMatch = rest.match(/#([A-Za-z0-9_-]+)/);
    if (idMatch) {
      if (this.id !== idMatch[1]) return false;
      rest = rest.replace(idMatch[0], "");
    }
    const classes = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
      classes.push(cls);
      return "";
    });
    for (const cls of classes) {
      if (!this.classList.contains(cls)) return false;
    }
    const tag = rest.trim().toLowerCase();
    if (tag && this.tag !== tag) return false;
    return true;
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
    evt.stopPropagation ??= () => {};
    evt.stopImmediatePropagation ??= () => {};
    const handlers = [...(this.listeners.get(evt.type) || [])];
    for (const fn of handlers) fn.call(this, evt);
    if (evt.type === "click" && typeof this.onclick === "function") this.onclick(evt);
    return !evt.defaultPrevented;
  }
  click() {
    this.dispatchEvent({ type: "click", button: 0 });
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  scrollIntoView() {}
  getBoundingClientRect() {
    return { left: 240, top: 80, right: 268, bottom: 108, width: 28, height: 28 };
  }
  decode() {
    return Promise.resolve();
  }
}

function createMockDocument(extraNodes = {}) {
  const doc = {
    hidden: false,
    visibilityState: "visible",
    listeners: new Map(),
    documentElement: null,
    head: null,
    body: null,
    activeElement: null,
    extraById: new Map(),
    createElement(tag) {
      return new FakeDomNode(tag, "", "", doc);
    },
    createTextNode(text) {
      return new FakeDomNode("#text", "", text, doc);
    },
    createDocumentFragment() {
      return new FakeDomNode("#fragment", "", "", doc);
    },
    getElementById(id) {
      if (doc.extraById.has(id)) return doc.extraById.get(id);
      const fromBody = [doc.body, ...doc.body.querySelectorAll("*")].find(n => n.id === id);
      if (fromBody) return fromBody;
      return [doc.head, ...doc.head.querySelectorAll("*")].find(n => n.id === id) || null;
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
      if (!doc.listeners.has(type)) doc.listeners.set(type, new Set());
      doc.listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      doc.listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const handlers = [...(doc.listeners.get(event?.type) || [])];
      for (const fn of handlers) fn(event);
      return true;
    },
  };
  doc.documentElement = new FakeDomNode("html", "", "", doc);
  doc.documentElement.dataset.theme = "light";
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
    document: doc,
    location: new URL("http://127.0.0.1:45222/"),
    innerWidth: 1280,
    innerHeight: 800,
    history: {
      state: {},
      pushState(state) { this.state = state || {}; },
      replaceState(state) { this.state = state || {}; },
      back() {},
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const handlers = [...(listeners.get(event?.type) || [])];
      for (const fn of handlers) fn(event);
      return true;
    },
    requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
}

function createDomModuleMock(doc, overrides = {}) {
  const map = new Map(Object.entries(overrides));
  const element = (tag, className = "", text = "") => new FakeDomNode(tag, className, text, doc);
  const button = (label, title, action, className = "") => {
    const node = element("button", className, label || "");
    node.type = "button";
    if (title) {
      node.title = title;
      node.setAttribute("aria-label", title);
    }
    node.label = label;
    node.aria = title;
    node.action = action;
    node.onclick = action;
    return node;
  };
  const $ = selector => {
    if (map.has(selector)) return map.get(selector);
    return doc.querySelector(selector);
  };
  return { $, element, button };
}

function createIconNode(name, doc = null) {
  const node = new FakeDomNode("span", "ui-icon", "", doc);
  node.dataset.icon = name;
  node.setAttribute("aria-hidden", "true");
  return node;
}

function createIconsMock(doc = null) {
  return {
    icon: name => createIconNode(name, doc),
    ICONS: new Proxy({}, { get: () => "<path />" }),
    buttonIcon: name => createIconNode(name, doc),
    productLogoSrc: () => "",
    syncProductLogos: () => {},
    productLogo: () => createIconNode("logo", doc),
    promptOptimizationIcon: () => createIconNode("sparkle", doc),
    syncSessionActiveAnimations: () => {},
    installSessionActiveAnimationSync: () => {},
  };
}

function createButtonMock(doc) {
  const createButton = ({ label, accessibleLabel, className = "", onClick } = {}) => {
    const b = doc.createElement("button");
    b.className = className;
    b.textContent = label || "";
    b.label = label;
    b.aria = accessibleLabel;
    b.action = onClick;
    b.onclick = onClick;
    if (accessibleLabel) b.setAttribute("aria-label", accessibleLabel);
    return b;
  };
  return {
    BUTTON_HEIGHTS: Object.freeze({ sm: 32, md: 36, lg: 40 }),
    BUTTON_MIN_WIDTHS: Object.freeze({ sm: 48, md: 54, lg: 60 }),
    BUTTON_SIZES: Object.freeze(["sm", "md", "lg"]),
    BUTTON_VARIANTS: Object.freeze(["secondary", "primary", "text", "danger", "danger-soft", "accent"]),
    applyButton: node => node,
    createButton,
    setButtonLabel: (node, label) => { if (node) node.textContent = label; },
    setButtonLoading: () => {},
  };
}

function createTooltipMock() {
  return {
    HOVER_POPUP_DELAY_MS: 300,
    composerTooltips: { setHooks: () => {}, update: () => {}, isOpen: () => false },
    setComposerTooltips: v => v,
    installComposerTooltips: () => ({ setHooks: () => {}, update: () => {}, isOpen: () => false }),
    sideTooltipPoint: () => ({ x: 0, y: 0 }),
    dismissPinnedRichTooltip: () => {},
    installRichHoverTooltip: () => () => {},
    createTooltipController: () => ({ setHooks: () => {}, update: () => {}, isOpen: () => false }),
  };
}

function createAttachmentsMock(overrides = {}) {
  return {
    LONG_PASTE_TEXT_THRESHOLD: 16 * 1024,
    videoPreviewMarkup: () => "",
    fitMediaPreview: () => {},
    mediaPreviewContainsPoint: () => false,
    bindMediaPreviewDismiss: () => {},
    closeActiveMediaPreviews: () => {},
    setVideoPreviewObserver: () => {},
    openVideoPreview: () => {},
    bindMessageVideos: () => {},
    retryOriginalImage: () => false,
    loadAttachmentThumbnail: () => {},
    safeInlineImageSource: () => null,
    composerLocalInputsSupported: () => false,
    attachmentsFromRemoteImages: () => [],
    attachmentsFromQueuedMessage: async () => [],
    renderQueuedMessageAttachments: () => null,
    renderMessageFileAttachment: () => null,
    createComposerAttachmentsController: () => ({}),
    ...overrides,
  };
}

function createInstancesMock(overrides = {}) {
  return {
    sessionInstances: [],
    sessionInstanceRequest: null,
    setSessionInstances: v => v,
    setSessionInstanceRequest: v => v,
    sessionTypes: [],
    setSessionTypes: v => v,
    availableSessionInstances: () => [],
    installedSessionInstances: list => list || [],
    conversationInstanceId: () => "",
    activeInstanceId: () => "",
    threadInstanceConfirmed: () => true,
    sessionInstanceEnabled: () => true,
    enabledInstanceIds: () => [],
    migrateSessionInstances: () => {},
    reportClaudeRecapDefaults: () => {},
    newChatBackendOptions: () => [],
    threadLocation: () => "",
    creationLocationText: () => "",
    resetSessionInstances: () => {},
    ...overrides,
  };
}

function createPlatformMock() {
  return {
    desktopWindowBridge: () => null,
    isAndroidContainer: () => false,
    getAndroidAppInfo: async () => ({}),
    getAndroidNotificationSettings: async () => null,
    setAndroidNotificationSettings: async () => {},
    performAndroidHapticFeedback: () => {},
    installAndroidClickHapticFeedback: () => {},
    postPlatformMessage: () => {},
    syncAndroidSystemBars: () => {},
    subscribeAndroidAmbientLight: () => () => {},
    openAndroidBrowser: () => {},
    requestAndroidNotificationPermission: async () => "denied",
    openAndroidNotificationSystemSettings: () => {},
    subscribeAndroidNotificationSettings: () => () => {},
    openExternalUrl: () => {},
  };
}

function createApiMock(apiFn = async () => ({}), extra = {}) {
  return {
    api: apiFn,
    promoteReadPriority: () => {},
    operationErrorState: error => {
      const code = error?.code;
      if (error?.notSubmitted === true || code === 400 || code === 403 || code === 409 || code === 422) return "failed";
      return "unknown";
    },
    receiptResultState: value => {
      if (!value || typeof value !== "object") return "unknown";
      if (value.state === "completed") return "completed";
      if (value.state === "failed") return "failed";
      return "unknown";
    },
    ...extra,
  };
}

function createDatetimeMock() {
  return {
    DATETIME_HEIGHTS: Object.freeze({ sm: 32, md: 36, lg: 40 }),
    DATETIME_SIZES: Object.freeze(["sm", "md", "lg"]),
    DATETIME_MODES: Object.freeze(["datetime", "date", "date-range"]),
    DATETIME_TRIGGER_MODES: Object.freeze(["icon", "trigger"]),
    activeDateTimePicker: null,
    isDateTimeOwnedPopup: () => false,
    setDateTimeValue: () => {},
    setDateTimeRange: () => {},
    setDateTimeBounds: () => {},
    setDateTimeInvalid: () => {},
    setDateTimePresets: () => {},
    closeDateTimePicker: () => {},
    fitDateTimePicker: () => {},
    openDateTimePicker: () => {},
    createDateTimePicker: () => ({}),
  };
}

function createChannelsMock(overrides = {}) {
  return {
    WORKSPACE_READ_ENDPOINTS: Object.freeze([]),
    WORKSPACE_READ_ENDPOINT_BY_PATH: new Map(),
    prepareRemoteTunnelAccess: () => {},
    clearRemoteChannels: () => {},
    remoteChannelRoutes: () => [],
    setRemoteChannelMeasurements: () => {},
    remoteMediaCandidates: path => [path],
    remoteMediaUrl: path => path,
    validateRemoteReceipt: () => true,
    requestRemote: async () => ({}),
    sendRemoteMessage: async () => ({}),
    raceRemoteRead: async () => ({}),
    activateRemoteChannels: () => {},
    observeChannelConfiguration: () => () => {},
    applyChannelConfiguration: () => {},
    handleRemoteChannelEvent: () => false,
    ChannelEventMerger: class ChannelEventMerger {},
    decodeWsBinaryJsonFrame: async () => null,
    measurementsExcludingOrigin: () => [],
    setReadOverWsBridge: () => {},
    requestReadOverWs: async () => null,
    createChannelEventStream: () => null,
    ...overrides,
  };
}

function createDiagnosticsMock() {
  return {
    diagnosticLocation: value => ({ origin: value }),
    newDiagnosticRequestId: () => "diag-req",
    recordDiagnostic: () => {},
    setDiagnosticSink: () => {},
    traceDiagnosticRequest: () => ({ response() {}, finish() {} }),
    exportAndroidDiagnostics: async () => {},
    sendAndroidDiagnostics: async () => {},
    receiveDiagnosticRequest: () => {},
    configureAndroidDiagnostics: () => {},
  };
}

function createInputMock(doc) {
  return {
    INPUT_HEIGHTS: Object.freeze({ sm: 32, md: 36, lg: 40 }),
    INPUT_WIDTHS: Object.freeze([80, 100, 120, 160, 200, 240]),
    INPUT_SIZES: Object.freeze(["sm", "md", "lg"]),
    applyUnitInput: () => {},
    createUnitInput: () => ({ wrap: doc.createElement("div"), input: doc.createElement("input"), dispose: () => {} }),
    applyTextInput: () => {},
    createTextInput: () => ({ wrap: doc.createElement("div"), input: doc.createElement("input"), dispose: () => {} }),
    applyActionInput: () => {},
    createActionInput: () => ({ wrap: doc.createElement("div"), input: doc.createElement("input"), dispose: () => {} }),
    applySearchInput: () => {},
    createSearchInput: ({ inputClassName = "" } = {}) => {
      const wrap = doc.createElement("div");
      const input = doc.createElement("input");
      input.className = inputClassName;
      wrap.append(input);
      return { wrap, input, sync: () => {}, dispose: () => {} };
    },
    applyTextarea: () => {},
    createTextarea: () => ({ wrap: doc.createElement("div"), input: doc.createElement("textarea"), dispose: () => {} }),
  };
}

function createPopupMock(overrides = {}) {
  return {
    activePopup: null,
    setActivePopup: () => null,
    pendingPopup: null,
    hasPendingPopup: () => false,
    cancelPendingPopup: () => false,
    openDeferredPopup: () => {},
    closeAppMenus: () => {},
    registerAppMenuCloser: () => {},
    registerSelectCommitter: () => {},
    closePopup: () => {},
    isKeyboardContextMenuEvent: () => false,
    contextMenuPointerPosition: () => null,
    resolveContextMenuPopupOptions: () => ({}),
    togglePopup: () => {},
    openPopup: () => {},
    renderPopup: () => {},
    fitPopup: () => {},
    bindImageContextMenu: () => {},
    ...overrides,
  };
}

function createNoticeMock(fn = () => {}) {
  return {
    notice: fn,
    syncNoticeOwner: () => {},
  };
}

function createDialogMock(doc, confirmImpl = async () => true) {
  return {
    bindDialogBackdropClose: () => {},
    createModalDialog: () => ({ dialog: doc.createElement("dialog"), body: doc.createElement("div"), foot: doc.createElement("div") }),
    confirmAction: (...args) => confirmImpl(...args),
    openSettingsPrompt: async () => null,
  };
}

function createOpenInMock(doc) {
  return {
    clientOpenInContext: () => null,
    applicationIcon: () => createIconNode("folder", doc),
    mountWorkspaceOpenIn: () => ({ update: () => {}, dispose: () => {} }),
    threadOpenInMenu: () => null,
    fileOpenInMenu: () => null,
    projectOpenInExplorer: () => null,
    openWorkspaceFileReference: () => {},
  };
}

function createMarkdownMock(overrides = {}) {
  return {
    isMarkdownRendererReady: () => true,
    warmMarkdownRenderer: () => {},
    waitForMarkdownRenderer: async () => true,
    markdown: text => String(text ?? ""),
    markdownBlocks: () => [],
    stripGoalSentinelForDisplay: text => String(text ?? ""),
    stabilizeStreamingMarkdown: text => String(text ?? ""),
    renderMermaidBlocks: () => {},
    releaseMermaidBlocks: () => {},
    captureReadingAnchor: () => null,
    restoreReadingAnchor: () => {},
    getScrollShrinkBufferPx: () => 0,
    clearScrollShrinkBuffer: () => {},
    noteScrollShrinkBaseline: () => null,
    settleScrollAfterContentChange: () => {},
    decayScrollShrinkBufferOnUserScroll: () => {},
    withStableMessageLayout: (_root, change) => change?.(),
    createWidthScrollAnchor: () => ({ noteProgrammaticScroll: () => {}, dispose: () => {} }),
    prepareMessageImage: () => {},
    settleMessageImage: () => {},
    bindLocalFileReferences: () => {},
    settlePendingFileReference: () => {},
    ...overrides,
  };
}

function createStoresMock(recoveryStoreOverride = null) {
  const noopStore = () => ({
    activate: async () => {},
    get: async () => null,
    put: async () => {},
    remove: async () => {},
    clear: async () => {},
    list: async () => [],
  });
  return {
    recoveryStore: recoveryStoreOverride || noopStore(),
    transcriptCache: noopStore(),
    readCache: noopStore(),
  };
}

function createPromptEditorMock(overrides = {}) {
  return {
    effortLabels: {},
    clampInlinePos: pos => pos,
    createFileMentionChipElement: () => null,
    createInlineQuoteChipElement: () => null,
    destroyProseMirrorPrompt: () => {},
    getPromptPmView: () => null,
    insertPmFileMentionAtCaret: () => null,
    insertPmFileMentionAtRange: () => null,
    insertPmGoalAtSlash: () => null,
    insertPmInlineQuoteAtCaret: () => null,
    insertPmInlineQuoteAtRange: () => null,
    insertPmSkillAtSlash: () => null,
    mountProseMirrorPrompt: () => null,
    pastePmCodexSkills: () => false,
    pastePmInlineMentions: () => false,
    pmFileMentionNodeKey: () => "",
    pmInlineQuoteNodeKey: () => "",
    removePmInlineQuoteById: () => false,
    resolvePmDocRange: () => null,
    syncPmSkillMentions: () => {},
    skillIdentity: s => `${s?.name || ""}\0${s?.path || ""}`,
    sameSkills: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    skillNodeKey: () => "",
    skillVisibleName: s => s?.name || "",
    promptDomText: node => node?.value || "",
    promptPlainText: node => node?.value || "",
    syncPromptTrailingBreak: () => {},
    promptBoundaryOffset: () => 0,
    resolvePromptSelectionRange: () => null,
    promptSelection: () => ({ start: 0, end: 0 }),
    promptTokensBeforeBoundary: () => 0,
    setPromptSelection: () => {},
    focusPromptEnd: () => true,
    requestPromptEndFocus: () => {},
    syncRequestedPromptEndFocus: () => {},
    skillToken: () => null,
    promptTokenPlacements: () => [],
    promptSkillPlacements: () => [],
    promptFileMentionPlacements: () => [],
    promptSlashSegmentStart: () => 0,
    promptSlashSnapshot: node => ({ value: node?.value || "", selection: { start: 0, end: 0 }, collapsed: true, minStart: 0 }),
    writePromptContent: (node, text) => { if (node) node.value = text; },
    ensureScheduledPromptSpacing: () => {},
    syncSelectedSkillsFromPrompt: () => [],
    replacePromptRange: () => {},
    composerPrompt: () => "",
    serializeComposerPromptParts: () => ({ prompt: "", skills: [], fileMentions: [], inlineQuotes: [] }),
    invalidateEditorHeightCache: () => {},
    resizeEditorInput: () => {},
    resizeComposerInput: () => {},
    serializePromptSelectionForClipboard: () => null,
    focusPromptEditor: () => true,
    blurPromptForApproval: () => {},
    ...overrides,
  };
}

function createCapabilitiesMock(overrides = {}) {
  return {
    claudeThreadId: id => typeof id === "string" && id.startsWith("claude-"),
    antigravityThreadId: id => typeof id === "string" && id.startsWith("agy-"),
    activeBackend: () => "codex",
    isClaude: () => false,
    isAntigravity: () => false,
    isCodex: () => true,
    claudeNativeQueue: () => false,
    queueCapability: () => true,
    backendAvailableFor: () => true,
    backendAvailable: () => true,
    isTransportConnected: () => true,
    backendConnected: () => true,
    anyBackendConnected: () => true,
    approvalsAllowed: () => true,
    backendCapability: () => false,
    conversationBackend: () => "codex",
    privateInputScope: s => (s?.device?.id ? JSON.stringify([s.device.id, s.device.createdAtMs ?? 1]) : null),
    validRelatedThreadId: id => typeof id === "string" && Boolean(id),
    normalizeRelatedView: v => v || null,
    subagentsEnabled: () => false,
    sideThreadsEnabled: () => false,
    panePollingEnabled: () => false,
    serviceSideThread: () => false,
    temporarySideThread: () => false,
    threadForkAllowed: () => false,
    threadForkHistoryAllowed: () => false,
    syncAntigravityForkCapability: () => {},
    syncAntigravitySideCapability: () => {},
    syncAntigravityGoalCapability: () => {},
    threadOwnedElsewhere: () => false,
    threadReadOnly: () => false,
    threadReadOnlyApartFromOwnership: () => false,
    threadActionReadOnly: () => false,
    threadReadOnlyMessage: () => "",
    isActiveThread: () => false,
    isComputerUseActive: () => false,
    setForegroundReadsRetired: () => {},
    ...overrides,
  };
}

function createDeletionStateMock({ deleted = () => false, locked = () => false } = {}) {
  const threadDeletions = new Map();
  const threadDeletionChecks = new Set();
  const threadDeletionPollTimers = new Map();
  return {
    threadDeletions,
    threadDeletionChecks,
    threadDeletionPollTimers,
    threadDeletionStorageKey: "elves-thread-deletions",
    restoreThreadDeletions: () => {},
    threadDeletionKey: (id, deviceId) => `${deviceId || ""}:${id || ""}`,
    threadDeletionLocked: id => locked(id),
    threadDeleted: id => deleted(id),
    setThreadDeletion: () => {},
    filterDeletedSidebar: () => {},
    clearThreadDeletionPoll: () => {},
    clearAllThreadDeletionPolls: () => {},
    clearThreadDeletion: () => {},
    markThreadDeleted: () => {},
  };
}

function createDraftsMock(overrides = {}) {
  return {
    drafts: new Map(),
    skillDrafts: new Map(),
    fileMentionDrafts: new Map(),
    inlineQuoteDrafts: new Map(),
    attachmentDrafts: new Map(),
    quoteDrafts: new Map(),
    goalDrafts: new Map(),
    scheduledAtDrafts: new Map(),
    scheduledMessageDrafts: new Map(),
    queueAnchorDrafts: new Map(),
    draftWrites: new Map(),
    failedInputRecoveries: new Map(),
    submittedDrafts: new WeakMap(),
    recoveryScope: null,
    recoveryGeneration: 0,
    draftStorageError: "",
    setRecoveryGeneration: v => v,
    setRecoveryScope: v => v,
    NEW_DRAFT_KEY: "$new",
    isNewDraftKey: key => typeof key === "string" && key.startsWith("$new"),
    newDraftKey: () => "$new",
    normalizeQueueInsertBeforeIds: v => v || [],
    sameQueueInsertBeforeIds: () => true,
    validFileMentionSelection: () => true,
    validInlineQuoteSelection: () => true,
    draftKey: () => "",
    draftKeyBackend: () => "codex",
    storedDraft: () => ({ text: "", skills: [], attachments: [], quotes: [], fileMentions: [], goalMode: null, scheduledAtMs: null }),
    storeDraft: () => {},
    deleteDraft: () => {},
    rememberDraft: () => {},
    updateStoredDraft: () => {},
    composerDraftKey: () => "",
    snapshotDraft: () => ({ text: "", skills: [], attachments: [], quotes: [], fileMentions: [], goalMode: null, scheduledAtMs: null }),
    inputDraftEmpty: () => true,
    threadHasUnsentDraft: () => false,
    persistInputDraft: () => {},
    restoreSmallInputRecoveries: () => {},
    smallInputStorageRecord: v => v,
    persistSmallInputRecoveries: () => {},
    ordinaryInputRecord: record => Boolean(record && ["send", "editMessage", "startThread"].includes(record.action)),
    persistDrafts: () => {},
    persistDraftImages: async () => {},
    persistQueuedEditDraft: async () => {},
    persistQueuedEdits: () => {},
    rememberQueuedMessageEdit: () => {},
    matchingDraft: () => false,
    ...overrides,
  };
}

function createDraftRestoreMock(overrides = {}) {
  return {
    clearPrivateInputs: () => {},
    restorePrivateInputs: async () => {},
    recoverFailedInput: async () => {},
    restoreDraft: () => {},
    restoreQueuedMessageEdit: () => false,
    clearSubmittedDraft: () => {},
    ...overrides,
  };
}

function createEventSyncMock(overrides = {}) {
  return {
    pendingPassiveReadThreadId: null,
    pendingOpenReadVersion: null,
    setPendingPassiveReadThreadId: v => v,
    setPendingOpenReadVersion: v => v,
    resetNotifiedPassiveState: () => {},
    scheduleReload: () => {},
    scheduleSidebarRefresh: () => {},
    ...overrides,
  };
}

function createThreadDeletionMock(overrides = {}) {
  return {
    applyThreadDeletion: () => {},
    threadDeletionConflict: () => false,
    deleteSidebarThread: async () => {},
    checkThreadDeletion: async () => {},
    ...overrides,
  };
}

function createScheduledMessageMock(overrides = {}) {
  return {
    scheduledMessagesSupported: () => false,
    evaluateMainScheduleGuard: () => ({ disabled: false }),
    getScheduledMessageDialog: () => null,
    openScheduledMessagePicker: () => {},
    openScheduledMessageEditor: async () => {},
    applyScheduledMessageWithdrawal: async () => false,
    submitScheduledMessage: async () => {},
    cancelScheduledMessage: async () => {},
    retireScheduledMessageRead: () => {},
    reloadScheduledMessages: async () => {},
    renderScheduledMessages: () => {},
    resetScheduledMessages: () => {},
    ...overrides,
  };
}

function createMessageEditMock(overrides = {}) {
  return {
    editingMessage: null,
    setEditingMessage: () => {},
    registerTranscriptPersistCanceler: () => {},
    registerMessageEditRecovery: () => {},
    abortIdleMessageEdit: () => {},
    noteLocalMessageEditStarted: () => {},
    noteLocalEditReverted: () => {},
    noteLocalMessageEditFailed: () => {},
    clearCompletedLocalEditReverts: () => {},
    settleLocalEditRevertAfterApply: () => {},
    consumeLocalEditRevertEcho: () => false,
    markMessageEditApplied: () => {},
    isMessageEditApplied: () => false,
    isLocalMessageEditInFlight: () => false,
    prepareHistoryPageEditHandoff: () => null,
    applyAcceptedMessageEdit: () => {},
    beginMessageEdit: () => {},
    cancelMessageEdit: () => {},
    applyMessageEditProgress: () => {},
    updateMessageEditor: () => {},
    messageEditor: () => null,
    applyAgyOnboardingFailure: () => {},
    queuedEditSubmittingAction: () => null,
    ...overrides,
  };
}

function createGoalStatusMock(overrides = {}) {
  return {
    resumePendingGoalEditReceipts: () => {},
    stopGoalLiveTimer: () => {},
    createGoalStatusController: () => ({
      render: () => {},
      stopLiveTimer: () => {},
      onRebind: () => {},
      dispose: () => {},
    }),
    ...overrides,
  };
}

function createTranscriptMock(overrides = {}) {
  return {
    resetMessages: () => {},
    flushPendingTranscriptPersists: () => {},
    cancelPendingTranscriptPersist: () => {},
    rememberTranscript: () => {},
    ...overrides,
  };
}

function createQueuedEditMock(overrides = {}) {
  return {
    buildDraftFromQueuedPayload: v => v,
    mergeOrdinaryDrafts: (a, b) => ({ ...a, ...b }),
    applyWithdrawnQueuedMessageDraft: () => {},
    restoreUnfinishedQueuedMessageEdit: () => false,
    beginQueuedMessageEdit: async () => {},
    finishQueuedMessageEdit: () => {},
    completeQueuedEditAction: () => {},
    submitQueuedMessageEdit: async () => {},
    undoQueuedMessageEdit: async () => {},
    maybeEditLastQueuedMessageFromKeydown: () => false,
    getPaneEditingQueuedMessage: () => null,
    persistQueuedEdits: () => {},
    persistQueuedEditDraft: async () => {},
    renderQueuedEditRecoveryControls: () => {},
    resetQueuedEditState: () => {},
    ...overrides,
  };
}

function createPaneRegistryMock(stateRef, extra = {}) {
  const mainPane = extra.mainPane || {
    id: "main",
    primaryMain: true,
    visible: true,
    disposed: false,
    bindingEpoch: 1,
    streamKeyPrefix: "",
    refs: extra.refs || {},
    state: stateRef,
    isActiveThread: () => (extra.isActiveThread ? extra.isActiveThread() : false),
    reloadThread: () => (extra.reloadThread ? extra.reloadThread() : Promise.resolve()),
    reloadQueue: () => (extra.reloadQueue ? extra.reloadQueue() : Promise.resolve()),
    scheduleMessages: () => extra.scheduleMessages?.(),
    renderMessages: () => extra.renderMessages?.(),
    abortReads: reason => extra.abortReads?.(reason),
    setFollowMessages: value => { stateRef.followMessages = value; },
    setHistoryScrollTop: value => { stateRef.historyScrollTop = value; },
    syncHistoryButtons: () => {},
    updateScrollControl: () => {},
    bumpMessageVersion: () => ++stateRef.messageVersion,
  };
  const getMain = () => (extra.getMainPane ? extra.getMainPane() : mainPane);
  const getSubscribed = (threadId, opts = {}) => {
    if (extra.getSubscribedPanes) return extra.getSubscribedPanes(threadId, opts);
    const currentMain = getMain();
    if (opts?.includeMain !== false && currentMain && !currentMain.disposed && threadId && stateRef.selectedId === threadId) {
      return [currentMain];
    }
    return [];
  };
  return {
    mainPane,
    mock: {
      getPaneDispatchErrors: () => [],
      clearPaneDispatchErrors: () => {},
      reportPaneHandlerError: () => {},
      registerMainConversationPane: () => {},
      unregisterMainConversationPane: () => {},
      getMainConversationPane: () => getMain(),
      getMainPaneRef: name => (extra.refs?.[name] ?? null),
      getMainPaneAttachments: () => null,
      getMainPaneComposer: () => extra.composer ?? null,
      readMainComposerState: () => ({}),
      readMainSessionState: () => stateRef,
      registerConversationPane: () => () => {},
      unregisterConversationPane: () => {},
      getSideConversationPanes: () => [],
      getConversationPanesForThread: threadId => getSubscribed(threadId, { includeMain: true }),
      getSubscribedConversationPanes: (threadId, opts) => getSubscribed(threadId, opts),
      dispatchToSubscribedPanes: (threadId, handler, opts) => {
        if (extra.dispatchToSubscribedPanes) return extra.dispatchToSubscribedPanes(threadId, handler, opts);
        const targets = getSubscribed(threadId, opts);
        for (const target of targets) handler?.(target);
        return targets;
      },
      isProtectedLiveThread: () => false,
      getProtectedLiveThreadIds: () => new Set(),
      setFocusedConversationPane: () => {},
      getFocusedConversationPane: () => getMain(),
      getLastActiveWritablePane: () => getMain(),
      canPaneTakeFocus: () => true,
      canMainPaneTakeFocus: () => true,
      conversationPaneFromNode: () => null,
      closeAllPaneMenus: () => {},
      closeAllSidePaneMenus: () => {},
      refitAllPaneMenus: () => {},
      refitAllSidePaneMenus: () => {},
      notifySidePanesMarkdownRefresh: () => {},
      isWorkspaceVisible: () => true,
      notifyAllPanesWorkspaceVisibility: () => {},
      notifyAllPanesModelsUpdated: () => {},
      notifySidePanesModelsUpdated: () => {},
      notifyAllPanesSkillsUpdated: () => {},
      notifySidePanesSkillsUpdated: () => {},
      cancelPaneOptimizationsForThread: () => {},
      notifySidePanesReceiptChanged: () => {},
      notifySidePanesApprovalChanged: () => {},
      notifySidePanesCompactionChanged: () => {},
      notifySidePanesThemeOrLayoutChanged: () => {},
      syncAllSidePanePresences: () => {},
      notifySidePanesConnectionChanged: () => {},
      notifySidePanesVisibilityChanged: () => {},
      getAllRegisteredConversationPanes: () => [getMain()],
      clearAllPaneAttachments: () => {},
      abortAllPaneReads: reason => { getMain()?.abortReads?.(reason); },
      disposeAllConversationPanes: () => {},
      listConversationPanes: () => [getMain()],
    },
  };
}

// ---- 1. 传输层 api() HTTP 错误测试（Test #1） ----

async function createTransportClient(fetchResponse) {
  const calls = [];
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  const loader = createHarnessModuleLoader({
    globals: {
      location: new URL("http://127.0.0.1:54321/"),
      document: doc,
      window: win,
      navigator: { onLine: true },
      fetch: async (url, options) => {
        const call = { path: new URL(url).pathname, options };
        calls.push(call);
        return fetchResponse(call, calls.length);
      },
    },
    mocks: {
      "platform.js": createPlatformMock(),
      "diagnostics.js": createDiagnosticsMock(),
      "pwa.js": { beginPwaForegroundWork: () => () => {} },
      "features/session/capabilities.js": createCapabilitiesMock(),
      "features/session/connection-state.js": {
        currentChannelMeasurements: () => [],
        markMessageChannelUnavailable: () => {},
      },
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
    },
  });
  registerCleanup(() => loader.dispose());
  const [actionsReg, apiMod] = await Promise.all([
    loader.importModule("core/actions.js"),
    loader.importModule("features/api.js"),
  ]);
  actionsReg.registerActions({ requireAuthentication: () => {} });
  return { apiMod, calls };
}

test("动作HTTP错误保留明确未提交证据和原文，网关错误不能被当作明确拒绝", async () => {
  for (const result of [
    { ok: false, message: "  额度限制原文\n时间和换行保留  ", notSent: true },
    { ok: false, message: "  额度限制原文\n时间和换行保留  ", notSent: true, outcomeUnknown: true },
    { ok: false, message: "  额度限制原文\n时间和换行保留  " },
  ]) {
    const h = await createTransportClient(() => jsonResponse(result, 503));
    await assert.rejects(
      h.apiMod.api("/api/action/send", { threadId: "owned", prompt: "测试" }, "once"),
      error => error.message === result.message
        && (error.notSubmitted === true) === (result.notSent === true && result.outcomeUnknown !== true),
    );
    assert.equal(h.calls.length, 1);
  }
});

// ---- 2. 侧栏偏好共享设置测试（Tests #2–#7） ----

async function createSidebarPrefClient(disk, extra = {}) {
  const doc = createMockDocument();
  const sidebarContent = doc.createElement("div");
  sidebarContent.id = "sidebar-content";
  doc.body.append(sidebarContent);
  const win = createMockWindow(doc);
  const rendered = [];
  const notices = [];
  const store = createSidebarPreferenceStore({ storage: disk });
  let bridgeCalls = 0;

  const readServerSidebar = () => {
    try {
      return JSON.parse(disk.getItem("__shared_sidebar_settings__") || "{}") || {};
    } catch {
      return {};
    }
  };
  const writeServerSidebar = next => {
    disk.setItem("__shared_sidebar_settings__", JSON.stringify(next));
  };

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      location: win.location,
      localStorage: disk,
      sessionStorage: createMemoryStorage(),
    },
    mocks: {
      "platform.js": createPlatformMock(),
      "workspace-preview.js": { normalizeWorkspacePreview: v => v, openWorkspacePreviewWindow: () => {} },
      "ui/button.js": createButtonMock(doc),
      "ui/dialog.js": createDialogMock(doc),
      "ui/dom.js": createDomModuleMock(doc, { "#sidebar-content": sidebarContent }),
      "ui/icons.js": createIconsMock(doc),
      "ui/input.js": createInputMock(doc),
      "ui/notice.js": createNoticeMock(message => notices.push(message)),
      "ui/popup.js": createPopupMock(),
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
      "features/sidebar/thread-deletion.js": createThreadDeletionMock(),
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsReg, sharedStateMod, capMod, sidebarActions] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/settings/shared-state.js"),
    loader.importModule("features/session/capabilities.js"),
    loader.importModule("features/sidebar/actions.js"),
  ]);

  const initialSession = extra.session || { device: { id: "device-a", createdAtMs: 1 }, readOnly: false };
  stateMod.setSession(initialSession);
  stateMod.setConnected(extra.connected ?? true);
  stateMod.setSidebar(extra.sidebar || { preferences: { mode: "list" } });

  const syncSharedFromDisk = () => {
    const scope = capMod.privateInputScope(stateMod.session);
    sharedStateMod.sharedSettingsState.scope = scope;
    sharedStateMod.sharedSettingsState.ready = true;
    sharedStateMod.sharedSettingsState.settings = {
      ...sharedStateMod.defaultSharedSettings(),
      sidebar: {
        ...sharedStateMod.defaultSharedSettings().sidebar,
        ...readServerSidebar(),
      },
    };
  };
  syncSharedFromDisk();

  actionsReg.registerActions({
    mutate: () => {
      bridgeCalls++;
      throw new Error("CDP 与 CLI 均不可用");
    },
    renderSidebar: () => {
      rendered.push(sidebarActions.sidebarFilters.mode);
    },
    saveSharedSettings: patch => {
      const currentSession = stateMod.session;
      if (!currentSession || currentSession.readOnly) {
        return Promise.reject(new Error("当前授权为只读，不能修改共享设置"));
      }
      if (!stateMod.getConnected()) {
        return Promise.reject(new Error("当前处于离线状态，无法保存共享设置"));
      }
      if (extra.sharedSaveError) {
        return Promise.reject(new Error(extra.sharedSaveError));
      }
      if (patch?.sidebar) {
        const next = { ...readServerSidebar(), ...patch.sidebar };
        try {
          writeServerSidebar(next);
        } catch (err) {
          return Promise.reject(err);
        }
        syncSharedFromDisk();
        sharedStateMod.notifySharedSettings({ sidebar: patch.sidebar });
      }
      return Promise.resolve({ settings: sharedStateMod.sharedSettingsState.settings });
    },
  });
  sidebarActions.installSidebarPreferenceSync();

  const handle = {
    rendered,
    notices,
    sidebarPreferenceStore: store,
    sharedSettingsState: sharedStateMod.sharedSettingsState,
    get bridgeCalls() { return bridgeCalls; },
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get connected() { return stateMod.getConnected(); },
    set connected(v) { stateMod.setConnected(v); },
    get sidebar() { return stateMod.getSidebar(); },
    set sidebar(v) { stateMod.setSidebar(v); },
    get sidebarFilters() { return sidebarActions.sidebarFilters; },
    changeSidebarView(mode) {
      return sidebarActions.changeSidebar({ target: "grouping", grouping: mode });
    },
    setRecentPinnedVisible(value) {
      return sidebarActions.setRecentPinnedVisible(value);
    },
    restoreSidebarPreferences() {
      syncSharedFromDisk();
      sidebarActions.setSidebarPreferenceScope(null);
      sidebarActions.restoreSidebarPreferences();
    },
  };
  return handle;
}

test("侧栏视图通过共享设置保存并刷新恢复，不调用会话引擎", async () => {
  const disk = createMemoryStorage();
  const current = await createSidebarPrefClient(disk);
  current.changeSidebarView("project");
  assert.equal(current.sidebarFilters.mode, "project");
  assert.equal(current.bridgeCalls, 0);
  const reopened = await createSidebarPrefClient(disk);
  reopened.restoreSidebarPreferences();
  assert.equal(reopened.sidebarFilters.mode, "project");
  assert.equal(reopened.bridgeCalls, 0);
});

test("只读授权不能改写所有客户端共用的侧栏视图", async () => {
  const current = await createSidebarPrefClient(createMemoryStorage());
  current.session.readOnly = true;
  await current.changeSidebarView("project");
  await current.changeSidebarView("list");
  assert.equal(current.sidebarFilters.mode, null);
  assert.equal(current.bridgeCalls, 0);
  assert.equal(current.notices.length, 2);
});

test("快速切换以最后一次共享选择为准，不再依赖本地存储", async () => {
  const current = await createSidebarPrefClient(createMemoryStorage());
  for (const mode of ["project", "list", "project"]) current.changeSidebarView(mode);
  current.sidebar.preferences.mode = "list";
  current.restoreSidebarPreferences();
  assert.equal(current.sidebarFilters.mode, "project");
  assert.equal(current.sharedSettingsState.settings.sidebar.mode, "project");
  assert.equal(current.sidebarPreferenceStore.read('["device-a",1]').mode, undefined);
  assert.equal(current.bridgeCalls, 0);
});

test("共享设置保存失败保留已确认值并明确提示，不只在本页生效", async () => {
  const disk = createMemoryStorage();
  disk.setItem = () => { throw Object.assign(new Error("quota"), { name: "QuotaExceededError" }); };
  const current = await createSidebarPrefClient(disk, { sharedSaveError: "共享设置保存失败" });
  await current.changeSidebarView("project");
  assert.equal(current.sidebarFilters.mode, null);
  assert.equal(current.notices.length, 1);
  assert.match(current.notices[0], /共享设置保存失败/);
  assert.equal(current.bridgeCalls, 0);
});

test("同一 Harness的不同设备授权共用侧栏偏好", async () => {
  const current = await createSidebarPrefClient(createMemoryStorage());
  current.changeSidebarView("project");
  current.session = { device: { id: "device-b", createdAtMs: 1 } };
  current.restoreSidebarPreferences();
  assert.equal(current.sidebarFilters.mode, "project");
  current.changeSidebarView("list");
  current.session = { device: { id: "device-a", createdAtMs: 1 } };
  current.restoreSidebarPreferences();
  assert.equal(current.sidebarFilters.mode, "list");
});

test("最近置顶分组开关在可写时共享，只读与离线不产生本地覆盖", async () => {
  const disk = createMemoryStorage();
  const current = await createSidebarPrefClient(disk);
  current.restoreSidebarPreferences();
  assert.equal(current.sidebarFilters.showPinned, false);
  await current.setRecentPinnedVisible(true);
  assert.equal(current.sidebarFilters.showPinned, true);
  const reopened = await createSidebarPrefClient(disk);
  reopened.restoreSidebarPreferences();
  assert.equal(reopened.sidebarFilters.showPinned, true);
  reopened.session = { device: { id: "device-b", createdAtMs: 1 } };
  reopened.restoreSidebarPreferences();
  assert.equal(reopened.sidebarFilters.showPinned, true);
  reopened.session.readOnly = true;
  await reopened.setRecentPinnedVisible(false);
  assert.equal(reopened.sidebarFilters.showPinned, true);
  reopened.session.readOnly = false;
  reopened.connected = false;
  await reopened.setRecentPinnedVisible(false);
  assert.equal(reopened.sidebarFilters.showPinned, true);
  assert.equal(current.bridgeCalls + reopened.bridgeCalls, 0);
  assert.equal(current.notices.length, 0);
});

// ---- 3. 侧栏最近会话 / 优先事项 / 右键菜单 / 事件回声测试（Tests #8–#27） ----

async function createRecentSidebarHarness({ disk = createMemoryStorage(), showPinned = false, withEvents = false } = {}) {
  const doc = createMockDocument();
  const root = doc.createElement("div");
  root.className = "sidebar-content";
  root.id = "sidebar-content";
  const viewToggle = doc.createElement("button");
  viewToggle.id = "sidebar-view-toggle";
  const projectSelect = doc.createElement("select");
  projectSelect.id = "project-select";
  doc.body.append(root, viewToggle, projectSelect);
  const win = createMockWindow(doc);

  const selected = [];
  const renders = [];
  const notices = [];
  let enabledSet = null;
  let mutateImpl = async () => ({ ok: true });
  let loadSidebarImpl = null;
  let noticeImpl = (message, error) => notices.push({ message, error });
  let randomIdImpl = () => "req-default";
  let scheduleSidebarRefreshImpl = () => {};

  const mainState = {
    creating: false,
    selectedId: "running",
    selectionVersion: 1,
    thread: null,
    turns: new Map(),
    followMessages: true,
    historyScrollTop: 0,
    messageVersion: 0,
  };
  const paneReg = createPaneRegistryMock(mainState, { refs: { projectSelect } });

  const now = Date.now();
  const makeItem = (id, title, extra = {}) => ({
    id, title, backend: "codex", instanceId: "codex:local", cwd: "/work/project",
    createdAt: now - 60_000, updatedAt: now - 1_000, ...extra,
  });
  const running = makeItem("running", "执行中的会话", { priority: { attentionState: "active", active: true } });
  const pinned = makeItem("pinned", "置顶文件任务", { pinned: true });
  const unread = makeItem("pinned-unread", "置顶未读会话", {
    pinned: true, hasUnreadTurn: true, priority: { attentionState: "unread", active: false },
  });
  const regular = makeItem("regular", "普通会话");

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      location: win.location,
      localStorage: disk,
      sessionStorage: createMemoryStorage(),
      navigator: { onLine: true },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      EventSource: { OPEN: 1, CLOSED: 2 },
      CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
      HTMLElement: FakeDomNode,
      CSS: { escape: v => String(v) },
    },
    mocks: {
      "platform.js": createPlatformMock(),
      "diagnostics.js": createDiagnosticsMock(),
      "channels.js": createChannelsMock(),
      "workspace-preview.js": { normalizeWorkspacePreview: v => v, openWorkspacePreviewWindow: () => {} },
      "ui/button.js": createButtonMock(doc),
      "ui/dialog.js": createDialogMock(doc),
      "ui/dom.js": createDomModuleMock(doc, {
        "#sidebar-content": root,
        "#sidebar-view-toggle": viewToggle,
        "#project-select": projectSelect,
      }),
      "ui/icons.js": createIconsMock(doc),
      "ui/input.js": createInputMock(doc),
      "ui/notice.js": createNoticeMock((...args) => noticeImpl(...args)),
      "core/pane-registry.js": paneReg.mock,
      "core/util.js": { randomId: () => randomIdImpl() },
      "features/api.js": createApiMock(async (path, payload) => {
        if (path === "/api/read/sidebar") {
          if (typeof loadSidebarImpl === "function") {
            await loadSidebarImpl(payload?.cursor ?? null, { fresh: true });
          }
          return structuredClone(stateMod.getSidebar());
        }
        return { ok: true };
      }),
      "features/composer/new-chat.js": { changeCreationProject: () => {} },
      "features/conversation/selection.js": { startNewChat: () => {} },
      "features/conversation/event-sync.js": createEventSyncMock({
        scheduleSidebarRefresh: () => scheduleSidebarRefreshImpl(),
      }),
      "features/session/instances.js": createInstancesMock(),
      "features/session/open-in.js": createOpenInMock(doc),
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
      "features/sidebar/filters.js": {
        projectTypeVisible: () => true,
        renderSessionFilter: () => {},
        sessionTypeVisible: item => !enabledSet || enabledSet.has(item.instanceId),
      },
      "features/sidebar/selected-thread-reconcile.js": {
        createSelectedThreadReconciler: () => ({ reconcile: () => {} }),
      },
      "features/sidebar/thread-deletion.js": createThreadDeletionMock(),
      "features/conversation/pending.js": { resolvePending: async () => {} },
      "features/settings/shared.js": { receiveSharedSettings: () => {} },
      "features/composer/skills.js": { refreshSkillCatalog: async () => {} },
      "session-id-copy.js": { copySessionId: () => {}, formatSessionIdForCopy: id => id },
    },
  });
  registerCleanup(() => loader.dispose());

  const imports = [
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/settings/shared-state.js"),
    loader.importModule("features/session/capabilities.js"),
    loader.importModule("features/session/thread-cache.js"),
    loader.importModule("features/sidebar/list-state.js"),
    loader.importModule("features/sidebar/actions.js"),
    loader.importModule("features/sidebar/list.js"),
    loader.importModule("ui/popup.js"),
  ];
  if (withEvents) imports.push(loader.importModule("features/conversation/events.js"));
  const [stateMod, actionsReg, sharedStateMod, capMod, cacheMod, listStateMod, sidebarActions, listMod, popupMod, eventsMod] = await Promise.all(imports);
  registerCleanup(() => {
    listMod.stopClientUnreadBadgePolling();
    popupMod.closePopup(false, { immediate: true });
  });

  stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, readOnly: false, serviceConnected: true });
  stateMod.setConnected(true);
  stateMod.setSidebar({
    preferences: { mode: "list" },
    recent: [running, pinned, unread, regular],
    pinnedThreads: [pinned, unread],
    projects: [{
      id: "project-a", name: "项目 A", path: "/work/project",
      threads: [running, pinned, unread, regular],
    }],
    recentPriorityIds: [running.id, unread.id],
    recentPriorityClearableIds: [],
    unreadSideThreads: [],
  });

  const syncShared = (patch = {}) => {
    const scope = capMod.privateInputScope(stateMod.session);
    sharedStateMod.sharedSettingsState.scope = scope;
    sharedStateMod.sharedSettingsState.ready = true;
    Object.assign(sharedStateMod.sharedSettingsState.settings.sidebar, patch);
  };
  syncShared({ showPinned });
  sidebarActions.setSidebarPreferenceScope(null);
  sidebarActions.restoreSidebarPreferences();
  sidebarActions.installSidebarPreferenceSync();

  const renderSidebarWithSync = () => {
    syncShared();
    const hadPopup = popupMod.activePopup;
    const prevList = hadPopup?.list;
    const origReplace = prevList?.replaceChildren;
    if (prevList && origReplace && !prevList._trackedRender) {
      prevList._trackedRender = true;
      prevList.replaceChildren = (...args) => {
        renders.push(popupMod.activePopup?.trigger?.id || "");
        return origReplace.apply(prevList, args);
      };
    }
    listMod.renderSidebar();
  };

  actionsReg.registerActions({
    mutate: (...args) => mutateImpl(...args),
    loadSidebar: (...args) => listMod.loadSidebar(...args),
    selectThread: id => selected.push(id),
    reloadThread: async () => {},
    renderSidebar: () => renderSidebarWithSync(),
    saveSharedSettings: patch => {
      if (stateMod.session?.readOnly || !stateMod.getConnected()) {
        return Promise.reject(new Error("当前不可修改共享设置"));
      }
      if (patch?.sidebar) {
        syncShared(patch.sidebar);
        sharedStateMod.notifySharedSettings({ sidebar: patch.sidebar });
      }
      return Promise.resolve({ settings: sharedStateMod.sharedSettingsState.settings });
    },
  });

  const sections = () => root.children.filter(node => node.classList.contains("section-label"))
    .map(heading => ({
      heading,
      label: heading.querySelector(".section-label-text")?.textContent || "",
      body: doc.getElementById(heading.querySelector(".section-toggle")?.getAttribute("aria-controls")),
    }));
  const section = label => sections().find(s => s.label === label);
  const ids = sec => sec?.body.querySelectorAll(".thread-row").map(node => node.dataset.threadId) || [];
  const node = id => doc.getElementById(id);

  renderSidebarWithSync();

  const ctx = {
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get connected() { return stateMod.getConnected(); },
    set connected(v) { stateMod.setConnected(v); },
    get sidebar() { return stateMod.getSidebar(); },
    set sidebar(v) { stateMod.setSidebar(v); },
    get selectedId() { return mainState.selectedId; },
    set selectedId(v) { mainState.selectedId = v; },
    get thread() { return mainState.thread; },
    set thread(v) { mainState.thread = v; },
    get sidebarFilters() { return sidebarActions.sidebarFilters; },
    get sidebarVersion() { return listStateMod.sidebarVersion; },
    set sidebarVersion(v) { listStateMod.setSidebarVersion(v); },
    get sidebarRequest() { return listStateMod.sidebarRequest; },
    set sidebarRequest(v) { listStateMod.setSidebarRequest(v); },
    get sidebarPriorityRefreshSuppressions() { return listStateMod.sidebarPriorityRefreshSuppressions; },
    get search() { return listStateMod.search; },
    set search(v) { listStateMod.setSearch(v); },
    get enabled() { return enabledSet; },
    set enabled(v) { enabledSet = v; },
    get activePopup() { return popupMod.activePopup; },
    set mutate(fn) { mutateImpl = fn; },
    set loadSidebar(fn) { loadSidebarImpl = fn; },
    set notice(fn) { noticeImpl = fn; },
    set randomId(fn) { randomIdImpl = fn; },
    set scheduleSidebarRefresh(fn) { scheduleSidebarRefreshImpl = fn; },
    renderSidebar: () => renderSidebarWithSync(),
    changeSidebarView: mode => sidebarActions.changeSidebar({ target: "grouping", grouping: mode }),
    applySidebarThreadOwnership: (...args) => listStateMod.applySidebarThreadOwnership(...args),
    applySidebarThreadOutcome: (...args) => listStateMod.applySidebarThreadOutcome(...args),
    applySidebarThreadStarted: (...args) => listStateMod.applySidebarThreadStarted(...args),
    applySidebarThreadReadState: (...args) => listStateMod.applySidebarThreadReadState(...args),
    markSidebarThreadReadLocally: (...args) => listStateMod.markSidebarThreadReadLocally(...args),
    sidebarSnapshot: (...args) => cacheMod.sidebarSnapshot(...args),
    threadMenuOptions: (...args) => listMod.threadMenuOptions(...args),
    receive: event => eventsMod?.receive(event),
  };

  return {
    context: ctx, root, running, pinned, unread, regular, selected, renders, notices,
    sections, section, ids, node,
  };
}

// 选中会话的行状态以侧栏条目为准：thread.priority 只是上一次读取会话详情时的快照（Codex 会话详情带它，Claude 没有）。
function selectedRowStates(h, id) {
  return h.root.querySelectorAll(".thread-row").filter(node => node.dataset.threadId === id)
    .map(row => row.querySelector(".thread-state")?.className.split(/\s+/).find(name => ["active", "unread", "waiting", "error"].includes(name)) || "none");
}

test("当前主会话的回复用三点气泡、审批用文本加勾，处理后恢复图标且不切换会话", async () => {
  const h = await createRecentSidebarHarness();
  h.context.selectedId = h.regular.id;
  h.context.thread = { ...h.regular, requests: [{ id: "question", method: "remote/requestUserInputAsync" }] };
  h.context.renderSidebar();
  const row = () => h.root.querySelectorAll(".thread-row").find(node => node.dataset.threadId === h.regular.id);
  assert.equal(row().querySelector(".thread-state").classList.contains("waiting"), true);
  assert.equal(row().querySelector(".thread-state").classList.contains("unread"), false);
  assert.equal(row().querySelector(".thread-state").dataset.icon, "chatMore");
  assert.equal(row().querySelector(".thread-state").title, "等待你的回复");
  assert.equal(row().querySelector(".thread-state").getAttribute("aria-hidden"), null);
  assert.match(row().querySelector(".thread-link").title, /等待你的回复$/);
  for (const [requests, label, icon] of [
    [[{ method: "item/commandExecution/requestApproval" }], "等待你的审批", "textCheck"],
    [[{ method: "item/tool/requestUserInput" }, { method: "item/fileChange/requestApproval" }], "等待你的回复或审批", "textCheck"],
    [[{ method: "mcpServer/elicitation/request" }], "等待你的回复或审批", "chatMore"],
  ]) {
    h.context.thread.requests = requests;
    h.context.renderSidebar();
    const state = row().querySelector(".thread-state");
    assert.equal(state.dataset.icon, icon);
    assert.equal(state.title, label);
    assert.equal(state.getAttribute("aria-label"), label);
  }
  h.context.thread.requests = [];
  h.context.renderSidebar();
  assert.equal(row().querySelector(".thread-state"), null);
  assert.equal(h.context.selectedId, h.regular.id);
  assert.deepEqual(h.selected, []);
});

test("主列表占用锁优先于审批和未读，详情确认释放后所有重复行恢复且旧目录失效", async () => {
  const h = await createRecentSidebarHarness();
  h.context.sidebarVersion = 10;
  h.context.selectedId = h.unread.id;
  h.context.thread = { id: h.unread.id, requests: [{ method: "item/tool/requestUserInput" }] };
  assert.equal(h.context.applySidebarThreadOwnership({ id: h.unread.id, externalWriter: true }), true);
  h.context.renderSidebar();
  const rows = () => h.root.querySelectorAll(".thread-row").filter(node => node.dataset.threadId === h.unread.id);
  for (const row of rows()) {
    assert.equal(row.querySelector(".thread-state").dataset.icon, "sessionLock");
    assert.match(row.querySelector(".thread-link").title, /当前仅可查看/);
  }
  assert.equal(h.context.sidebarVersion, 11);
  assert.equal(h.context.applySidebarThreadOwnership({ id: h.unread.id, externalWriter: null }), false);
  assert.equal(h.unread.externalWriter, true, "未知不能充当确认释放");
  assert.equal(h.context.applySidebarThreadOwnership({ id: h.unread.id, externalWriter: false }), true);
  h.context.renderSidebar();
  assert.equal(h.context.sidebarVersion, 12);
  for (const row of rows()) assert.equal(row.querySelector(".thread-state").dataset.icon, "chatMore");
  h.context.thread.requests = [];
  h.context.renderSidebar();
  for (const row of rows()) assert.equal(row.querySelector(".thread-state").classList.contains("unread"), true);
  assert.equal(h.unread.hasUnreadTurn, true);
  assert.deepEqual(h.selected, []);
});

test("从其他会话点进未读会话：已读回执成功后选中会话的蓝点立即消失，不被会话详情里旧的 priority 留住", async () => {
  const h = await createRecentSidebarHarness();
  const target = h.unread;
  h.context.selectedId = target.id;
  h.context.thread = {
    id: target.id, hasUnreadTurn: true, requests: [],
    priority: { attentionState: "unread", active: false, eligible: true },
  };
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, target.id).filter(state => state !== "unread"), [], "提交已读前仍显示蓝点");
  assert.ok(selectedRowStates(h, target.id).length > 0);
  h.context.markSidebarThreadReadLocally(target.id);
  h.context.thread.hasUnreadTurn = false;
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, target.id).filter(state => state !== "none"), [],
    "已读回执成功后，选中会话不能再显示蓝点；以前要切换到别的会话才会消失");
  h.context.selectedId = h.regular.id;
  h.context.thread = { id: h.regular.id, requests: [] };
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, target.id).filter(state => state !== "none"), []);
});

test("当前会话执行时留在原会话：完成后不残留旧的执行圈，已读确认后也不残留蓝点", async () => {
  const h = await createRecentSidebarHarness();
  const id = h.running.id;
  h.context.selectedId = id;
  h.context.thread = {
    id, requests: [], status: { type: "active" },
    priority: { attentionState: "active", active: true, eligible: true },
  };
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, id).filter(state => state !== "active"), [], "执行中显示执行圈");
  h.context.applySidebarThreadReadState(id, { firstUnread: { type: "turn", turnId: "turn-1" }, revision: "r1" });
  h.context.applySidebarThreadOutcome(id, { id: "turn-1", status: "completed" }, { unread: false });
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, id).filter(state => state === "active"), [],
    "完成后选中会话不能还停在执行圈，不能等会话详情重新读取才恢复");
  h.context.markSidebarThreadReadLocally(id);
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, id).filter(state => state !== "none"), [], "已读确认后没有蓝点也没有执行圈");
});

test("选中会话读取详情后收到新一轮开始事件，行上立即显示执行圈，不等待下一次读取", async () => {
  const h = await createRecentSidebarHarness();
  const id = h.regular.id;
  h.context.selectedId = id;
  h.context.thread = { id, requests: [], priority: { attentionState: "idle", active: false, eligible: true } };
  h.context.renderSidebar();
  assert.deepEqual(selectedRowStates(h, id), ["none", "none"].slice(0, selectedRowStates(h, id).length));
  h.context.applySidebarThreadStarted(id, { id: "turn-2", status: { type: "active" } });
  h.context.renderSidebar();
  assert.ok(selectedRowStates(h, id).length > 0);
  assert.deepEqual(selectedRowStates(h, id).filter(state => state !== "active"), []);
});

test("异常会话使用 warning 图标并保持危险红色，不被通用 muted 规则覆盖", async () => {
  const h = await createRecentSidebarHarness();
  h.regular.lastTurnOutcome = { status: "failed", kind: "failed" };
  h.context.renderSidebar();
  const row = h.root.querySelectorAll(".thread-row").find(node => node.dataset.threadId === h.regular.id);
  const state = row.querySelector(".thread-state");
  assert.equal(state.classList.contains("error"), true);
  assert.equal(state.dataset.icon, "warning");
  assert.equal(state.title, "执行失败");
  const sheet = loadHarnessCss();
  const mutedRules = sheet.findRules(".thread-row > .ui-icon", { media: null });
  const errorRules = sheet
    .findRules(".thread-row > .thread-state.error", { media: null })
    .filter(rule => rule.declarations.some(decl => decl.prop === "color" && decl.value === "var(--danger)"));
  assert.ok(mutedRules.length > 0 && errorRules.length > 0);
  assert.ok(errorRules.at(-1).order > mutedRules.at(-1).order, "错误色覆盖必须位于通用 muted 规则之后");
});

test("完成会话的侧栏状态互斥，不同时显示执行圈和未读蓝点", async () => {
  const h = await createRecentSidebarHarness();
  h.unread.priority = { attentionState: "unread", active: true };
  h.unread.hasUnreadTurn = true;
  h.context.renderSidebar();
  const row = h.root.querySelectorAll(".thread-row").find(node => node.dataset.threadId === h.unread.id);
  const state = row.querySelector(".thread-state");
  assert.equal(row.querySelector(".thread-state").classList.contains("active"), true, "执行态优先于旧未读快照");
  assert.equal(state.classList.contains("unread"), false, "同一节点不得叠加 active 和 unread");
  assert.equal(state.dataset.icon, "sessionActive", "执行态统一使用方案 B 星轨彗星图标");
  assert.equal(state.title, "正在运行");
});

test("执行中状态统一采用方案 B 星轨彗星图标、主题状态色与三处入口样式契约", async () => {
  assert.deepEqual(sessionStatusPresentation({ running: true }), {
    state: "active",
    label: "正在运行",
    icon: "sessionActive",
  });
  // 真实执行 ui/icons.js、session-menu.js 与 composer-view-model.js 校验三处运行态图标渲染
  {
    const doc = createMockDocument();
    const win = createMockWindow(doc);
    await withHarnessMocks(
      {
        "ui/dom.js": createDomModuleMock(doc),
        "ui/popup.js": createPopupMock(),
        "ui/motion.js": { ...(await import("../../assets/harness/ui/motion.js")), canAnimateMotion: () => false, waitForMotionEnd: () => null },
      },
      async loader => {
        const iconsMod = await loader.importModule("ui/icons.js");
        const activeIcon = iconsMod.icon("sessionActive");
        assert.match(activeIcon.innerHTML, /session-active-track[\s\S]*session-active-rotor[\s\S]*pathLength="100"[\s\S]*session-active-halo/);

        const { mountSessionMenu } = await loader.importModule("session-menu.js");
        const trigger = doc.createElement("button");
        trigger.getBoundingClientRect = () => ({ left: 20, top: 20, right: 60, bottom: 52, width: 40, height: 32 });
        doc.body.append(trigger);
        const menu = mountSessionMenu({
          trigger,
          getContext: () => ({
            deviceId: "d1", cacheScope: "scope-1", authorization: "auth-1",
            threadId: "t-main", available: true, connected: true,
            subagentsEnabled: false, sideThreadsEnabled: true, sideThreadView: false, relatedScope: "s1",
          }),
          load: async () => ({
            ok: true,
            threadId: "t-main",
            subagents: [],
            completedSubagents: [],
            completedSubagentCount: 0,
            sideThreads: [{ id: "side-1", title: "侧边运行中", running: true }],
          }),
          onData: () => {},
          openChanges: () => {}, openBrowser: () => {}, openFiles: () => {},
          openSubagent: () => {}, openSubagents: () => {},
          createSideThread: () => {}, openSideThread: () => {},
          renameSideThread: () => {}, closeSideThread: () => {},
          beforeOpen: () => {}, onError: () => {},
        });
        try {
          trigger.click();
          await settle(3);
          const mark = doc.body.querySelector(".session-related-menu-state.active");
          assert.ok(mark, "侧边运行中会话行应渲染 .session-related-menu-state.active");
          assert.equal(mark.classList.contains("spinner"), false, "侧边运行中状态不再使用旧 .spinner");
          assert.equal(mark.classList.contains("session-related-menu-running"), true);
          assert.match(mark.innerHTML, /session-active-rotor/);
        } finally {
          menu.dispose();
        }
      },
      { globals: { document: doc, window: win, matchMedia: win.matchMedia, requestAnimationFrame: cb => { cb(); return 1; }, cancelAnimationFrame: () => {} } }
    );
  }
  // 真实执行 composer-view-model.js 验证 sendLoading 时渲染 sessionActive 并附加 .send-sending-icon
  {
    const doc = createMockDocument();
    const win = createMockWindow(doc);
    const sendBtn = doc.createElement("button");
    const sendStatus = doc.createElement("span");
    const form = doc.createElement("form");
    const prompt = doc.createElement("div");
    const modelBtn = doc.createElement("button");
    const addBtn = doc.createElement("button");
    const optimizeBtn = doc.createElement("button");
    const contextInfoBtn = doc.createElement("button");
    const fastBtn = doc.createElement("button");
    const expiredBanner = doc.createElement("div");
    const ownershipBanner = doc.createElement("div");
    const ownershipRetryBtn = doc.createElement("button");
    const ownershipReleaseBtn = doc.createElement("button");
    const composerAnchor = doc.createElement("div");
    const composerArea = doc.createElement("div");
    doc.body.append(composerArea);
    await withHarnessMocks(
      {
        "ui/dom.js": createDomModuleMock(doc),
        "ui/popup.js": createPopupMock(),
        "ui/notice.js": createNoticeMock(),
        "core/pane-registry.js": createPaneRegistryMock({}).mock,
        "features/composer/prompt-editor.js": createPromptEditorMock({ promptPlainText: () => "hi" }),
        "features/session/capabilities.js": createCapabilitiesMock(),
        "features/session/instances.js": createInstancesMock(),
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(n => [n, async () => {}])));
        const stateMod = await loader.importModule("core/state.js");
        stateMod.setSession({ device: { id: "d1", createdAtMs: 1 }, readOnly: false, capabilities: {} });
        stateMod.setConnected(true);
        const vmMod = await loader.importModule("features/composer/composer-view-model.js");
        const state = {
          sending: true,
          sendingSubmission: { state: "sending", phase: "submitting" },
          stopping: false,
          compactingSubmit: false,
          selectedSkills: [],
          selectedFileMentions: [],
          selectedQuotes: [],
          quotedReferences: [],
          selectedGoal: false,
          selectedScheduledAt: null,
        };
        const noopProxy = (base = {}) => new Proxy(base, { get: (t, p) => (p in t ? t[p] : () => {}) });
        prompt.value = "hi";
        const updater = vmMod.createComposerViewUpdater({
          pane: {
            id: "main", mode: "main", visible: true, primaryMain: true,
            state: { thread: { id: "t1" }, turns: new Map() },
            isActiveThread: () => false,
            syncTabState() {},
            updateScrollControl() {},
            callbacks: {},
          },
          state,
          refs: {
            composerArea, composerAnchor, form, prompt, sendBtn, sendStatus, modelBtn, addBtn,
            optimizeBtn, contextInfoBtn, fastBtn, permissionsBtn: null, projectSelect: null,
            clearProjectBtn: null, backendSelect: null, branchBadge: null, expiredBanner,
            ownershipBanner, ownershipRetryBtn, ownershipReleaseBtn,
            queuedArea: doc.createElement("div"), scheduledArea: doc.createElement("div"),
            goalArea: doc.createElement("div"), pendingArea: doc.createElement("div"),
            approvalArea: doc.createElement("div"), metricsNode: doc.createElement("div"),
            claudeUsageBtn: null, quotesBar: doc.createElement("div"),
            attachmentNote: doc.createElement("span"),
            skillMenu: Object.assign(doc.createElement("div"), { hidden: true }),
            fileMentionMenu: Object.assign(doc.createElement("div"), { hidden: true }),
            modelMenu: Object.assign(doc.createElement("div"), { hidden: true }),
          },
          elements: {
            expiredTitle: doc.createElement("strong"),
            expiredDesc: doc.createElement("span"),
            draftLineBadge: doc.createElement("span"),
            attachmentNote: doc.createElement("span"),
            permissionsLabel: doc.createElement("span"),
          },
          capabilities: { writable: true, fixedThread: false },
          attachments: noopProxy({
            hasPending: () => false, hasFailed: () => false, hasItems: () => false, hasImages: () => false,
            hasLocalFiles: () => false, canAutoInline: () => false, inlineStagedImages: async () => {},
            hasPendingUploads: () => false, localInputsPayload: () => [], imagesPayload: () => [],
            isConvertingStagedImages: () => false, stagedImageConversionNote: () => "",
            canInlineStagedImages: () => false, snapshot: () => [], count: () => 0, isLoading: () => false,
          }),
          menuController: noopProxy(),
          auxController: noopProxy(),
          sendController: noopProxy({
            activeSubmission: () => ({ state: "sending", phase: "submitting" }),
            isSendingNow: () => state.sending,
            isStoppingNow: () => false,
            isCompactingNow: () => false,
            isFastWriting: () => false,
            ownershipOp: () => null,
            activeQuoteConflict: () => "",
          }),
          getThreadId: () => "t1",
          activeThread: () => ({ id: "t1", status: { type: "idle" } }),
          isCreating: () => false,
          isReadOnly: () => false,
          isPromptReadOnly: () => false,
          isPaneConnected: () => true,
          isDisposed: () => false,
          activePaneBackend: () => "codex",
          activePaneInstanceId: () => "codex:local",
          activeEditingQueued: () => null,
          getOwnerScope: () => "d1",
          getDraftKey: () => "t1",
          effectiveModelId: () => "gpt-5",
          effectiveEffort: () => "",
          currentSessionSendMode: () => "queue",
          currentSendShortcutMode: () => "enter",
          isTouchOnly: () => false,
          syncQuotesBar() {},
          syncApprovalDockState() {},
          tryTransferFocus() {},
          syncComposerHeight() {},
        });
        updater.updateSessionComposer();
        assert.equal(sendBtn.dataset.loading, "true");
        const sendingIcon = sendBtn.querySelector(".send-sending-icon");
        assert.ok(sendingIcon, "sendLoading=true 时按钮图标须附加 .send-sending-icon");
        assert.match(sendingIcon.innerHTML, /session-active-rotor/, "sendLoading=true 时须使用 sessionActive 星轨图标");

        state.sending = false;
        state.sendingSubmission = null;
        updater.updateSessionComposer();
        assert.equal(sendBtn.dataset.loading, "false");
        assert.equal(sendBtn.querySelector(".send-sending-icon"), null, "非发送中态不应保留 .send-sending-icon");
      },
      { globals: { document: doc, window: win, matchMedia: win.matchMedia } }
    );
  }
  const sheet = loadHarnessCss();
  const activeStatusProperty = sheet.getProperties("--session-status-active")[0];
  assert.ok(activeStatusProperty);
  assert.equal(activeStatusProperty.declarations.get("syntax"), '"<color>"');
  assert.equal(activeStatusProperty.declarations.get("inherits"), "true");
  assert.equal(activeStatusProperty.declarations.get("initial-value"), "#0078d4");
  const themeTransitionProps = (sheet.getDeclarationValue("html.theme-transition", "transition-property", { media: null }) || "")
    .split(",")
    .map(item => item.trim());
  for (const token of ["--session-status-active", "--session-status-scheduled", "--session-status-background"]) {
    assert.ok(themeTransitionProps.includes(token), `html.theme-transition 应包含 ${token}`);
  }
  const mutedRules = sheet.findRules(".thread-row > .ui-icon", { media: null });
  const activeRules = sheet
    .findRules(".thread-row > .thread-state.active", { media: null })
    .filter(rule => rule.declarations.some(decl => decl.prop === "color" && decl.value === "var(--session-status-active)"));
  assert.ok(mutedRules.length > 0 && activeRules.length > 0);
  assert.ok(activeRules.at(-1).order > mutedRules.at(-1).order, "执行中星轨彗星主色覆盖必须位于通用 muted 规则之后");
  assert.ok(sheet.hasDeclaration(".workspace-reader-tab-icon.active", "color", "var(--session-status-active)", { media: null }));
  assert.ok(
    sheet.hasDeclaration(".workspace-reader-tab-icon.spinner", "display", "inline-flex", { media: null })
      && sheet.hasDeclaration(".workspace-reader-tab-icon.spinner", "width", "14px", { media: null })
      && sheet.hasDeclaration(".workspace-reader-tab-icon.spinner", "height", "14px", { media: null })
      && sheet.hasDeclaration(".workspace-reader-tab-icon.spinner", "border", "0", { media: null })
      && sheet.hasDeclaration(".workspace-reader-tab-icon.spinner", "border-radius", "0", { media: null })
      && sheet.hasDeclaration(".workspace-reader-tab-icon.spinner", "animation", "none", { media: null }),
  );
  assert.equal(sheet.hasAnyDeclaration(".workspace-reader-tab-icon.spinner > svg", "display", "none"), false);
  assert.ok(sheet.hasDeclaration(".session-related-menu-state.active", "color", "var(--session-status-active)", { media: null }));
  for (const selector of [
    ".thread-state.active .session-active-rotor",
    ".workspace-reader-tab-icon.active .session-active-rotor",
  ]) {
    assert.ok(
      sheet.hasDeclaration(selector, "animation", "session-active-orbit 1.4s linear infinite", {
        media: "(prefers-reduced-motion: reduce)",
        important: true,
      }),
    );
  }
  assert.ok(
    sheet.hasDeclaration(".send-button > .send-sending-icon", "width", "16px", { media: null })
      && sheet.hasDeclaration(".send-button > .send-sending-icon", "height", "16px", { media: null })
      && sheet.hasDeclaration(".send-button > .send-sending-icon", "color", "var(--primary-text)", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".send-button > .send-sending-icon .session-active-track", "stroke", "var(--primary-text)", { media: null })
      && sheet.hasDeclaration(".send-button > .send-sending-icon .session-active-track", "stroke-opacity", /^(?:0)?\.24$/, { media: null }),
  );
});

test("会话内容过程图标升级（星轨进行中、方案 A 无框终态微符、运行态微动效与回底流体三点）契约", async () => {
  const sheet = loadHarnessCss();
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  await withHarnessMocks(
    {
      "ui/dom.js": createDomModuleMock(doc),
      "ui/notice.js": createNoticeMock(),
      "ui/popup.js": createPopupMock(),
      "ui/clipboard.js": { ...(await import("../../assets/harness/ui/clipboard.js")), copyText: async () => true },
      "attachments.js": createAttachmentsMock(),
      "channels.js": createChannelsMock(),
      "platform.js": createPlatformMock(),
      "core/pane-registry.js": createPaneRegistryMock({}).mock,
      "core/stores.js": createStoresMock(),
      "features/api.js": createApiMock(),
    },
    async loader => {
      const stateMod = await loader.importModule("core/state.js");
      stateMod.setSession({ device: { id: "d1" }, capabilities: {} });
      stateMod.setConnected(true);
      const actionsMod = await loader.importModule("core/actions.js");
      actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(n => [n, async () => {}])));

      const [iconsMod, itemsMod, toolInfoMod, mediaMod, actStateMod, itemPresMod] = await Promise.all([
        loader.importModule("ui/icons.js"),
        loader.importModule("features/messages/items.js"),
        loader.importModule("features/messages/tool-info.js"),
        loader.importModule("features/messages/media.js"),
        loader.importModule("features/messages/activity-state.js"),
        loader.importModule("features/messages/item-presentation.js"),
      ]);

      // 1) ui/icons.js 真实渲染并验证 6 个新过程图标及微动效 SVG 类名
      for (const name of ["toolModules", "skillCard", "toolDone", "toolFailed", "toolInterrupted", "toolUnknown"]) {
        assert.match(iconsMod.icon(name).innerHTML, /<(?:path|circle|g|rect)\b/, `ui/icons.js 必须注册 ${name}`);
      }
      assert.match(iconsMod.icon("thinking").innerHTML, /thinking-bulb-core[\s\S]*thinking-bulb-spark/);
      assert.match(iconsMod.icon("skillCard").innerHTML, /skill-card-glow[\s\S]*skill-card-star/);
      assert.match(iconsMod.icon("compaction").innerHTML, /compaction-arrow-top[\s\S]*compaction-mid-bar[\s\S]*compaction-arrow-bottom/);
      assert.match(iconsMod.icon("terminal").innerHTML, /terminal-cursor/);
      assert.match(iconsMod.icon("globe").innerHTML, /globe-meridian/);
      assert.match(iconsMod.icon("search").innerHTML, /search-lens-glint/);

      // 2) item-presentation.js: Skill 使用 skillCard，通用工具使用 toolModules
      assert.equal(itemPresMod.claudeToolPresentation({ tool: "Skill", arguments: { skill: "demo" } }).icon, "skillCard");
      assert.equal(itemPresMod.genericToolPresentation({ type: "dynamicToolCall", tool: "customTool" }).icon, "toolModules");

      // 3) activity-state.js: 工具活动组摘要图标为 toolModules
      const toolSummary = actStateMod.workGroupSummary([{ type: "mcpToolCall", server: "gh", tool: "list", status: "completed" }]);
      assert.equal(toolSummary.icon, "toolModules");

      // 4) tool-info.js: renderSkillReadItem 使用 skillCard 图标
      const skillNode = toolInfoMod.renderSkillReadItem(
        { id: "sk-1", type: "commandExecution", status: "completed" },
        null,
        { name: "demo-skill", path: "/skills/demo/SKILL.md" }
      );
      assert.match(skillNode.querySelector(".ui-icon")?.innerHTML || "", /skill-card-star/, "renderSkillReadItem 须使用 skillCard 图标");

      // 5) media.js: renderImageViewGroup 进行中附加 .is-active 与 sessionActive 星轨，终态切回静态图标
      const imgRunning = mediaMod.renderImageViewGroup([{ id: "iv-1", status: "inProgress", path: "a.png" }], null);
      const runningVis = imgRunning.querySelector(".image-view-icon");
      assert.equal(runningVis?.className, "image-view-icon is-active");
      assert.match(runningVis?.innerHTML || "", /session-active-rotor/);
      const imgDone = mediaMod.renderImageViewGroup([{ id: "iv-1", status: "completed", path: "a.png" }], imgRunning);
      assert.equal(imgDone.querySelector(".image-view-icon")?.className, "image-view-icon");

      // 6) items.js: renderItem 对 reasoning 的 5 种状态分别输出 sessionActive / toolFailed / toolInterrupted / toolUnknown / toolDone
      for (const [status, active, expectedClass, expectedIcon] of [
        ["inProgress", true, "is-active", "sessionActive"],
        ["failed", false, "is-failed", "toolFailed"],
        ["interrupted", false, "is-interrupted", "toolInterrupted"],
        ["unknown", false, "is-unknown", "toolUnknown"],
        ["completed", false, "is-done", "toolDone"],
      ]) {
        const rendered = itemsMod.renderItem(
          { id: `r-${status}`, type: "reasoning", status, summary: ["思考中"] },
          null, true, active, `k-${status}`
        );
        const stateIconNode = rendered.querySelector(".tool-state");
        assert.ok(stateIconNode?.classList.contains(expectedClass), `status=${status} 须带 .${expectedClass}`);
        assert.equal(stateIconNode.innerHTML, iconsMod.icon(expectedIcon).innerHTML, `status=${status} 须使用 ${expectedIcon} 图标`);
      }
    },
    {
      globals: {
        document: doc, window: win, location: win.location, matchMedia: win.matchMedia,
        localStorage: createMemoryStorage(), sessionStorage: createMemoryStorage(),
      },
    }
  );

  assert.ok(
    sheet.hasDeclaration(".scroll-working-dots", "display", "flex", { media: null })
      && sheet.hasDeclaration(".scroll-working-dots", "align-items", "center", { media: null })
      && sheet.hasDeclaration(".scroll-working-dots", "gap", "3.5px", { media: null })
      && sheet.hasDeclaration(".scroll-working-dots", "color", /^var\(--text-secondary,\s*var\(--muted\)\)$/, { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".scroll-working-dots > span", "width", "3.5px", { media: null })
      && sheet.hasDeclaration(".scroll-working-dots > span", "height", "3.5px", { media: null })
      && sheet.hasDeclaration(".scroll-working-dots > span", "border-radius", "50%", { media: null })
      && sheet.hasDeclaration(".scroll-working-dots > span", "background", "currentColor", { media: null })
      && sheet.hasDeclaration(
        ".scroll-working-dots > span",
        "animation",
        /^scroll-working-dot 1\.32s cubic-bezier\((?:0)?\.36,\s*(?:0)?\.07,\s*(?:0)?\.19,\s*(?:0)?\.97\) infinite$/,
        { media: null },
      ),
  );
  assert.ok(sheet.hasDeclaration(".tool-state.is-active", "color", "var(--session-status-active)", { media: null }));
  assert.ok(sheet.hasDeclaration(".tool-state.is-failed", "color", /^var\(--danger-text,\s*var\(--danger\)\)$/, { media: null }));
  for (const selector of [".thinking-bulb-core", ".thinking-bulb-spark", ".search-lens-glint", ".skill-card-glow"]) {
    assert.ok(sheet.hasDeclaration(selector, "opacity", "0", { media: null }));
  }
  const skillGlowSel = ":is(.command-group.running, .tool-item.running, .skill-read-item.running) .skill-card-glow";
  const skillStarSel = ":is(.command-group.running, .tool-item.running, .skill-read-item.running) .skill-card-star";
  assert.ok(sheet.hasDeclaration(skillGlowSel, "animation", "skill-card-glow 1.75s ease-in-out infinite", { media: null }));
  assert.ok(sheet.hasDeclaration(skillStarSel, "animation", "skill-card-star 1.75s ease-in-out infinite", { media: null }));
  assert.ok(
    sheet.hasDeclaration(skillGlowSel, "animation", "none", { media: "(prefers-reduced-motion: reduce)" })
      && sheet.hasDeclaration(skillGlowSel, "opacity", /^(?:0)?\.28$/, { media: "(prefers-reduced-motion: reduce)" }),
  );
  assert.ok(sheet.hasDeclaration(".context-compaction[role=status] .compaction-arrow-top", "animation", /^compaction-converge-top\b/, { media: null }));
  assert.ok(sheet.hasDeclaration(".subagent-item.running > .subagent-icon > svg", "animation", "thread-spin 6s linear infinite", { media: null }));
  assert.equal(sheet.findRules(".subagent-item.running > .subagent-icon::after").length, 0);
  assert.equal(sheet.getKeyframes(/subagent-live-ping/).length, 0);
  assert.equal(sheet.hasAnyDeclaration(null, "animation", /subagent-live-ping/), false);
  assert.equal(sheet.hasAnyDeclaration(null, "animation-name", /subagent-live-ping/), false);
});

test("技能读取行（renderSkillReadItem）读取中与终态共用 skillCard 且流式刷新复用图标节点", async () => {
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  await withHarnessMocks(
    {
      "ui/dom.js": createDomModuleMock(doc),
    },
    async loader => {
      const [toolInfoMod, itemPresMod] = await Promise.all([
        loader.importModule("features/messages/tool-info.js"),
        loader.importModule("features/messages/item-presentation.js"),
      ]);

      assert.deepEqual(
        { ...itemPresMod.claudeToolPresentation({ tool: "Skill", arguments: { skill: "fai-ops" } }) },
        { icon: "skillCard", description: "使用技能 · fai-ops" },
      );

      const runningNode = toolInfoMod.renderSkillReadItem({ status: "inProgress" }, null, { name: "fai-ops" });
      assert.equal(runningNode.classList.contains("running"), true);
      const iconEl = runningNode.firstChild;
      assert.equal(iconEl.dataset.icon, "skillCard");
      assert.match(iconEl.innerHTML, /skill-card-glow/);
      assert.match(iconEl.innerHTML, /skill-card-star/);
      assert.equal(runningNode.lastChild.textContent, "正在读取 fai-ops 技能");

      const stillRunningNode = toolInfoMod.renderSkillReadItem({ status: "running" }, runningNode, { name: "fai-ops" });
      assert.equal(stillRunningNode, runningNode);
      assert.equal(stillRunningNode.firstChild, iconEl, "流式刷新须复用同一图标节点以防重置 J1 呼吸动画");

      const doneNode = toolInfoMod.renderSkillReadItem({ status: "completed", exitCode: 0 }, runningNode, { name: "fai-ops" });
      assert.equal(doneNode.classList.contains("running"), false);
      assert.equal(doneNode.firstChild, iconEl, "读取完成后继续沿用同一 skillCard 节点自然回归静态");
      assert.equal(doneNode.lastChild.textContent, "已读取 fai-ops 技能");
    },
    { globals: { document: doc, window: win, location: win.location } },
  );
});

test("主壳与工作区在 overflow:clip 下必须锁定单行网格高度与 min-height:0，防止撑破视口顶出输入框与设置按钮", () => {
  const sheet = loadHarnessCss();
  assert.ok(
    sheet.hasDeclaration(".remote-shell", "display", "grid", { media: null })
      && sheet.hasDeclaration(".remote-shell", "grid-template-rows", /^minmax\(0,\s*1fr\)$/, { media: null })
      && sheet.hasDeclaration(".remote-shell", "height", "100dvh", { media: null }),
    ".remote-shell 必须声明 grid-template-rows:minmax(0,1fr) 约束主导航与工作区行高",
  );
  assert.ok(
    sheet.hasDeclaration(".remote-shell > .workspace", "height", "100%", { media: null })
      && sheet.hasDeclaration(".remote-shell > .workspace", "min-height", "0", { media: null }),
    ".remote-shell>.workspace 必须声明 min-height:0 防止 overflow:clip 退化为内容最小高度",
  );
  const workspaceOverflows = sheet.getDeclarationValues(".workspace", "overflow", { media: null });
  const hiddenIndex = workspaceOverflows.indexOf("hidden");
  const clipIndex = workspaceOverflows.lastIndexOf("clip");
  assert.ok(
    sheet.hasDeclaration(".workspace", "display", "grid", { media: null })
      && sheet.hasDeclaration(".workspace", "grid-template-rows", /^minmax\(0,\s*1fr\)$/, { media: null })
      && sheet.hasDeclaration(".workspace", "height", "100dvh", { media: null })
      && sheet.hasDeclaration(".workspace", "min-height", "0", { media: null })
      && hiddenIndex >= 0
      && clipIndex > hiddenIndex,
    ".workspace 在启用 overflow:clip 时必须同时锁定 grid-template-rows:minmax(0,1fr) 与 min-height:0",
  );
});

test("会话列表定时时钟位于未读之后，保留更高状态并随摘要清除", async () => {
  const h = await createRecentSidebarHarness();
  const item = h.regular;
  item.scheduledMessageSummary = { count: 2, nextSendAtMs: Date.now() + 60_000 };
  const state = () => {
    h.context.renderSidebar();
    return h.root.querySelectorAll(".thread-row")
      .find(row => row.dataset.threadId === item.id).querySelector(".thread-state");
  };
  assert.equal(state().dataset.icon, "clock");
  assert.equal(state().classList.contains("scheduled"), true);
  assert.equal(state().classList.contains("unread"), false);
  assert.match(state().title, /^待定时发送 2 条，最近：/);
  assert.equal(h.ids(h.section("优先事项")).includes(item.id), false, "定时不会自动提升到优先事项");
  item.hasUnreadTurn = true;
  assert.equal(state().classList.contains("unread"), true, "未读覆盖定时");
  item.lastTurnOutcome = { status: "failed" };
  assert.equal(state().classList.contains("error"), true);
  item.priority = { attentionState: "active", active: true };
  assert.equal(state().classList.contains("active"), true);
  item.requests = [{ method: "item/tool/requestUserInput" }];
  assert.equal(state().dataset.icon, "chatMore");
  item.requests = [];
  item.priority = { attentionState: "idle", active: false };
  item.lastTurnOutcome = null;
  item.hasUnreadTurn = false;
  item.scheduledMessageSummary = { count: 1, nextSendAtMs: Date.now() + 60_000 };
  assert.match(state().title, /^待定时发送 · /);
  h.context.sidebar.recentPriorityIds.push(item.id);
  h.context.sidebar.recentPriorityClearableIds = [item.id];
  state();
  assert.ok(h.node("clear-recent-priority"), "时钟不阻止清除服务已确认空闲且已读的会话");
  for (const summary of [null, { count: 0, nextSendAtMs: null }, { count: 1, nextSendAtMs: null }]) {
    item.scheduledMessageSummary = summary;
    assert.equal(state(), null, "取消、取回、到期或缺少可靠摘要时不残留时钟");
  }
  item.scheduledAtMs = Date.now() + 60_000;
  assert.equal(state(), null, "未提交的草稿时间不能作为定时状态");
});

test("任意会话的定时变化均刷新列表，只有当前会话补读定时消息正文", async () => {
  let refreshes = 0;
  const reloads = [];
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  const mainState = { selectedId: "current", followMessages: true, turns: new Map() };
  const subscribedPane = {
    threadId: "current",
    handleBusEvent: packet => {
      if (packet.kind === "scheduledMessages") reloads.push(packet.params?.threadId);
    },
  };
  const paneReg = createPaneRegistryMock(mainState, {
    dispatchToSubscribedPanes: (threadId, handler) => {
      if (threadId === subscribedPane.threadId) handler(subscribedPane);
    },
  });
  await withHarnessMocks(
    {
      "channels.js": createChannelsMock(),
      "core/pane-registry.js": paneReg.mock,
      "features/conversation/event-sync.js": createEventSyncMock({
        scheduleSidebarRefresh: () => { refreshes++; },
      }),
      "features/settings/shared.js": { receiveSharedSettings: () => {} },
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
      "features/sidebar/list.js": { loadSidebar: async () => {} },
      "features/sidebar/thread-deletion.js": createThreadDeletionMock(),
      "features/conversation/pending.js": { resolvePending: async () => {} },
      "features/composer/skills.js": { refreshSkillCatalog: async () => {} },
    },
    async loader => {
      const eventsMod = await loader.importModule("features/conversation/events.js");
      for (const reason of ["created", "updated", "withdrawn", "canceled", "sending", "triggered", "failed"]) {
        eventsMod.receive({ method: "remote/scheduledMessagesChanged", params: { threadId: "other", reason } });
      }
      assert.equal(refreshes, 7);
      assert.deepEqual(reloads, []);
      eventsMod.receive({ method: "remote/scheduledMessagesChanged", params: { threadId: "current", reason: "created" } });
      assert.equal(refreshes, 8);
      assert.deepEqual(reloads, ["current"]);
    },
    { globals: { document: doc, window: win, location: win.location } },
  );
});

test("完成事件先清除旧运行态，迟到的同轮 started 不得复活会话", async () => {
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  await withHarnessMocks(
    {
      "core/pane-registry.js": createPaneRegistryMock({ selectedId: null, turns: new Map() }).mock,
      "ui/dom.js": createDomModuleMock(doc),
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
    },
    async loader => {
      const [stateMod, listStateMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("features/sidebar/list-state.js"),
      ]);
      const item = {
        id: "thread", status: { type: "active" }, hasUnreadTurn: false,
        priority: { active: true, attentionState: "active" },
      };
      stateMod.setSidebar({ recent: [item], pinnedThreads: [], projects: [] });

      assert.equal(
        listStateMod.applySidebarThreadOutcome("thread", { id: "turn", status: "completed" }, { unread: true }),
        true,
      );
      assert.equal(item.priority.active, false);
      assert.equal(item.priority.attentionState, "unread");
      assert.equal(listStateMod.sidebarAttentionState(item), "unread");
      assert.equal(
        listStateMod.applySidebarThreadStarted("thread", { id: "turn", status: { type: "active" } }),
        false,
      );
      assert.equal(item.priority.active, false);
      assert.equal(item.lastTurnOutcome.status, "completed");
      assert.equal(
        listStateMod.applySidebarThreadReadState("thread", { firstUnread: null, revision: "read" }),
        true,
      );
      assert.equal(item.hasUnreadTurn, false);
      assert.equal(listStateMod.sidebarAttentionState(item), "idle");
    },
    { globals: { document: doc, window: win, location: win.location } },
  );
});

test("最近会话更名优先事项，双滑杆固定为最后一个操作，清除已读位于其左侧", async () => {
  const h = await createRecentSidebarHarness();
  assert.equal(h.sections()[0].label, "优先事项");
  assert.equal(h.sections().some(section => section.label === "优先级"), false);
  assert.equal(h.node("recent-priority-options").children[0].dataset.icon, "slidersHorizontal");
  h.context.sidebar.recent[0].priority = { attentionState: "idle", active: false };
  h.context.sidebar.recentPriorityClearableIds = ["running"];
  h.context.mutate = async (action, payload) => {
    assert.equal(action, "clearRecentPriority");
    assert.deepEqual(Array.from(payload.threadIds), ["running"]);
    return { ok: true, removed: 1 };
  };
  h.context.loadSidebar = async (_cursor, options) => {
    assert.equal(options.fresh, true);
    h.context.sidebar.recentPriorityIds = ["pinned-unread"];
    h.context.sidebar.recentPriorityClearableIds = [];
  };
  h.context.renderSidebar();
  assert.deepEqual(
    h.section("优先事项").heading.querySelector(".priority-section-actions").children.map(node => node.id),
    ["clear-recent-priority", "recent-priority-options"],
  );
  await h.node("clear-recent-priority").onclick();
  assert.equal(h.node("clear-recent-priority"), null);
  assert.equal(
    h.section("优先事项").heading.querySelector(".priority-section-actions").children.at(-1).id,
    "recent-priority-options",
  );
  assert.equal(h.context.selectedId, "running");
  assert.deepEqual(h.selected, []);
  const sheet = loadHarnessCss();
  assert.ok(
    sheet.hasDeclaration(".priority-section-actions", "flex", "0 0 auto", { media: null })
      && sheet.hasDeclaration(".priority-section-actions", "margin-left", "auto", { media: null }),
  );
});

test("另一端冷启动保留已读优先事项，同步清除后不因本地已读恢复或旧目录重新加入", async () => {
  const desktop = await createRecentSidebarHarness();
  const mobile = await createRecentSidebarHarness();
  desktop.running.priority = { attentionState: "idle", active: false };
  desktop.running.hasUnreadTurn = false;
  const server = structuredClone(desktop.context.sidebar);
  server.recentPriorityClearableIds = [desktop.running.id];
  const apply = (client, snapshot) => {
    client.context.sidebar = structuredClone(snapshot);
    client.context.renderSidebar();
  };
  apply(desktop, server);
  mobile.context.session.device.id = "mobile";
  apply(mobile, mobile.context.sidebarSnapshot(server));
  assert.deepEqual(mobile.ids(mobile.section("优先事项")), ["running", "pinned-unread"]);
  assert.equal(mobile.node("clear-recent-priority"), null, "展示缓存不能触发共享写操作");
  apply(mobile, server);
  mobile.context.session.readOnly = true;
  mobile.context.renderSidebar();
  assert.equal(mobile.node("clear-recent-priority").disabled, true);
  let sent = 0;
  mobile.context.mutate = async () => ++sent;
  await mobile.node("clear-recent-priority").onclick();
  assert.equal(sent, 0);

  let finish;
  desktop.context.mutate = () => new Promise(resolve => { finish = resolve; });
  desktop.context.loadSidebar = async () => apply(desktop, server);
  const pending = desktop.node("clear-recent-priority").onclick();
  assert.equal(desktop.node("clear-recent-priority").disabled, true);
  assert.ok(desktop.ids(desktop.section("优先事项")).includes("running"), "确认前不乐观移除");
  server.recentPriorityIds = ["pinned-unread"];
  server.recentPriorityClearableIds = [];
  finish({ ok: true, removed: 1 });
  await pending;
  apply(mobile, server);
  assert.deepEqual(mobile.ids(mobile.section("优先事项")), ["pinned-unread"]);
  assert.deepEqual(desktop.ids(desktop.section("优先事项")), ["pinned-unread"]);
  assert.ok(mobile.ids(mobile.section("今天")).includes("running"));
  assert.deepEqual(desktop.selected, []);
});

test("置顶选项开启后在优先事项下方列出会话，日期分组去重且刷新保持同一菜单", async () => {
  const h = await createRecentSidebarHarness();
  assert.equal(h.section("置顶"), undefined);
  h.node("recent-priority-options").onclick();
  const popup = h.context.activePopup;
  await h.node("recent-priority-options").menuOptions[0].action();
  assert.deepEqual(h.sections().slice(0, 2).map(section => section.label), ["优先事项", "置顶"]);
  assert.deepEqual(h.ids(h.section("置顶")), ["pinned", "pinned-unread"]);
  assert.ok(h.ids(h.section("优先事项")).includes("pinned-unread"), "保留未读置顶会话的原有优先显示");
  assert.equal(h.ids(h.section("今天")).includes("pinned"), false);
  assert.equal(h.node("recent-priority-options").menuOptions[0].selected, true);
  assert.equal(h.context.activePopup, popup);
  assert.equal(popup.trigger, h.node("recent-priority-options"));
  assert.equal(h.renders.length, 1);
  assert.equal(h.context.sidebarFilters.showPinned, true);
  await h.node("recent-priority-options").menuOptions[0].action();
  assert.equal(h.section("置顶"), undefined);
  assert.ok(h.ids(h.section("今天")).includes("pinned"));
  assert.equal(h.context.sidebar.pinnedThreads.length, 2, "显隐不修改真实置顶会话");
  assert.deepEqual(h.selected, []);
});

test("最近置顶分组遵循实例与搜索筛选，取消置顶后同步移回日期分组", async () => {
  const h = await createRecentSidebarHarness({ showPinned: true });
  h.unread.instanceId = "claude:wsl:test";
  h.unread.backend = "claude";
  h.context.enabled = new Set(["codex:local"]);
  h.context.renderSidebar();
  assert.deepEqual(h.ids(h.section("置顶")), ["pinned"]);
  h.context.search = "普通";
  h.context.renderSidebar();
  assert.deepEqual(h.ids(h.section("置顶")), []);
  assert.ok(h.ids(h.section("今天")).includes("regular"));
  h.context.search = "";
  h.context.sidebar.pinnedThreads = [h.unread];
  h.pinned.pinned = false;
  h.context.renderSidebar();
  assert.deepEqual(h.ids(h.section("置顶")), []);
  assert.ok(h.ids(h.section("今天")).includes("pinned"));
});

test("空优先事项仍可开启置顶分组，折叠和切换项目视图不遗失显示偏好", async () => {
  const h = await createRecentSidebarHarness();
  h.context.sidebar.recent = [h.pinned, h.regular];
  h.context.sidebar.pinnedThreads = [h.pinned];
  h.context.sidebar.recentPriorityIds = [];
  h.context.renderSidebar();
  assert.equal(h.ids(h.section("优先事项")).length, 0);
  await h.node("recent-priority-options").menuOptions[0].action();
  h.section("置顶").heading.querySelector(".section-toggle").onclick();
  assert.equal(h.section("置顶").body.hidden, true);
  await h.context.changeSidebarView("project");
  assert.equal(h.node("recent-priority-options"), null);
  assert.equal(h.context.sidebarFilters.showPinned, true);
  await h.context.changeSidebarView("list");
  assert.equal(h.section("置顶").body.hidden, true, "返回最近视图仍保留原折叠");
  const stale = h.node("recent-priority-options").menuOptions[0];
  h.context.session.device.id = "device-b";
  h.context.renderSidebar();
  stale.action();
  assert.equal(h.context.sidebarFilters.showPinned, true, "旧菜单不能改写同一服务已经共享的偏好");
});

test("最近会话优先事项分组右键菜单在删除上方提供带分割线的“移出分组”，仅空闲且已读会话可移出", async () => {
  const iconDoc = createMockDocument();
  await withHarnessMocks(
    { "ui/dom.js": createDomModuleMock(iconDoc) },
    async loader => {
      const { icon } = await loader.importModule("ui/icons.js");
      assert.match(icon("removeFromGroup").innerHTML, /<path\b/, "移出分组须在 icons.js 登记独立线框图标");
    },
    { globals: { document: iconDoc } }
  );

  // 1. threadMenuOptions 顺序与分割线契约（本机与远程均在删除会话上方、上下带分割线）
  const h = await createRecentSidebarHarness({ showPinned: true });
  const callbacks = { openWindow() {}, togglePinned() {}, rename() {}, deleteThread() {} };
  const desktopPriority = h.context.threadMenuOptions({ id: "t-1", cwd: "E:\\repo" }, {
    ...callbacks, independentWindow: true, openIn: { submenu: [], disabled: false },
    removeFromPriority: { disabled: false, disabledReason: "", action() {} },
  });
  assert.deepEqual(Array.from(desktopPriority, o => o.label), [
    "重命名", "置顶", "独立窗口打开", "复制", "打开方式", "移出分组", "删除会话",
  ]);
  const desktopRemove = desktopPriority.find(o => o.value === "removeFromPriority");
  const desktopDelete = desktopPriority.find(o => o.value === "deleteThread");
  assert.equal(desktopRemove.icon, "removeFromGroup");
  assert.equal(desktopRemove.separatorBefore, true, "移出分组上方须有分割线");
  assert.equal(desktopDelete.separatorBefore, true, "移出分组下方（删除会话上方）须有分割线");
  assert.equal(desktopRemove.disabled, false);

  const remotePriority = h.context.threadMenuOptions({ id: "t-1" }, {
    ...callbacks,
    removeFromPriority: { disabled: true, disabledReason: "仅空闲且已读的会话可移出分组", action() {} },
  });
  assert.deepEqual(Array.from(remotePriority, o => o.label), [
    "重命名", "置顶", "复制", "移出分组", "删除会话",
  ]);
  assert.equal(remotePriority[3].separatorBefore, true);
  assert.equal(remotePriority[4].separatorBefore, true);
  assert.equal(remotePriority[3].disabled, true);
  assert.equal(remotePriority[3].accessibleLabel, "移出分组：仅空闲且已读的会话可移出分组");

  const deletingPriority = h.context.threadMenuOptions({ id: "t-1" }, {
    ...callbacks, deletion: { state: "confirming" },
    removeFromPriority: { disabled: false, disabledReason: "", action() {} },
  });
  assert.equal(
    deletingPriority.find(o => o.value === "removeFromPriority").disabled,
    true,
    "删除确认/删除中时须禁用移出分组",
  );

  // 2. renderSidebar 集成：仅优先事项分组显示移出分组，置顶/日期/项目分组不显示；仅空闲且已读可点，且单条移出不影响其他空闲项
  const idleSecond = {
    id: "idle-second", title: "另一条空闲会话", projectId: "project-a",
    updatedAt: Date.now(), createdAt: Date.now() - 1000,
    hasUnreadTurn: false, status: { type: "idle" },
    priority: { attentionState: "idle", active: false },
  };
  h.running.priority = { attentionState: "idle", active: false };
  h.running.hasUnreadTurn = false;
  h.running.status = { type: "idle" };
  h.context.sidebar.recent.push(idleSecond);
  h.context.sidebar.recentPriorityIds = ["running", "idle-second", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["running", "idle-second"];
  const notices = [];
  const mutations = [];
  h.context.notice = (message, error) => notices.push({ message, error });
  h.context.renderSidebar();

  const rowMenuOptions = (sectionLabel, threadId) => {
    const row = h.section(sectionLabel).body.querySelectorAll(".thread-row")
      .find(node => node.dataset.threadId === threadId);
    assert.ok(row, `${sectionLabel} 缺少会话行 ${threadId}`);
    return row.querySelector(".row-menu-button").menuOptions;
  };
  const runningMenu = rowMenuOptions("优先事项", "running");
  const unreadPriorityMenu = rowMenuOptions("优先事项", "pinned-unread");
  const pinnedSectionMenu = rowMenuOptions("置顶", "pinned-unread");
  const datedMenu = rowMenuOptions("今天", "regular");

  const runningRemove = runningMenu.find(o => o.value === "removeFromPriority");
  assert.ok(runningRemove && runningRemove.separatorBefore === true && runningRemove.disabled === false,
    "优先事项内空闲且已读会话可点击移出分组");
  assert.equal(runningMenu[runningMenu.indexOf(runningRemove) + 1].value, "deleteThread");

  const unreadRemove = unreadPriorityMenu.find(o => o.value === "removeFromPriority");
  assert.ok(unreadRemove && unreadRemove.disabled === true,
    "优先事项内未读会话须置灰禁用移出分组");
  assert.equal(unreadRemove.accessibleLabel, "移出分组：仅空闲且已读的会话可移出分组");

  assert.equal(pinnedSectionMenu.some(o => o.value === "removeFromPriority"), false,
    "置顶分组内的同一会话不显示移出分组");
  assert.equal(datedMenu.some(o => o.value === "removeFromPriority"), false,
    "日期分组内不显示移出分组");

  let resolveMutate;
  h.context.mutate = (action, payload) => {
    mutations.push({ action, payload });
    return new Promise(resolve => { resolveMutate = resolve; });
  };
  h.context.loadSidebar = async (_cursor, options) => {
    assert.equal(options.fresh, true);
    h.context.sidebar.recentPriorityIds = ["idle-second", "pinned-unread"];
    h.context.sidebar.recentPriorityClearableIds = ["idle-second"];
  };
  const pending = runningRemove.action();
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].action, "clearRecentPriority");
  assert.deepEqual(Array.from(mutations[0].payload.threadIds), ["running"],
    "单条移出分组只能提交当前右键会话 ID，不得顺带清掉同组其他空闲会话");
  assert.equal(rowMenuOptions("优先事项", "idle-second").find(o => o.value === "removeFromPriority").disabled, true,
    "移出请求在途时禁用同范围的移出分组入口");
  resolveMutate({ ok: true, removed: 1 });
  await pending;
  assert.deepEqual(h.ids(h.section("优先事项")), ["idle-second", "pinned-unread"]);
  assert.ok(h.ids(h.section("今天")).includes("running"), "移出后回归日期分组");
  assert.equal(h.context.selectedId, "running", "移出分组不得切换当前会话");
  assert.deepEqual(h.selected, []);

  h.context.mutate = async () => ({ ok: true, removed: 0 });
  h.context.loadSidebar = async () => {};
  await rowMenuOptions("优先事项", "idle-second").find(o => o.value === "removeFromPriority").action();
  assert.equal(notices.at(-1)?.message, "该会话当前非空闲或存在未读，未移出分组。");

  await h.context.changeSidebarView("project");
  assert.equal(rowMenuOptions("置顶", "pinned-unread").some(o => o.value === "removeFromPriority"), false,
    "项目视图不显示移出分组");
});

test("优先事项移出与清除拿到服务端权威名单后直接渲染，跳过阻塞式二次侧栏刷新并去重自身广播回声", async () => {
  const h = await createRecentSidebarHarness({ withEvents: true });
  const idleSecond = {
    id: "idle-second", title: "另一条空闲会话", projectId: "project-a",
    updatedAt: Date.now(), createdAt: Date.now() - 1000,
    hasUnreadTurn: false, status: { type: "idle" },
    priority: { attentionState: "idle", active: false },
  };
  h.running.priority = { attentionState: "idle", active: false };
  h.running.hasUnreadTurn = false;
  h.running.status = { type: "idle" };
  h.context.sidebar.recent.push(idleSecond);
  h.context.sidebar.recentPriorityIds = ["running", "idle-second", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["running", "idle-second"];
  h.context.sidebarVersion = 10;
  let reqSeq = 0;
  h.context.randomId = () => `priority-req-${++reqSeq}`;
  const loads = [];
  h.context.loadSidebar = async (_cursor, options) => {
    loads.push(options);
  };
  let refreshCalls = 0;
  h.context.scheduleSidebarRefresh = () => { refreshCalls++; };
  h.context.renderSidebar();

  const rowMenuOptions = (sectionLabel, threadId) => {
    const row = h.section(sectionLabel).body.querySelectorAll(".thread-row")
      .find(node => node.dataset.threadId === threadId);
    assert.ok(row, `${sectionLabel} 缺少会话行 ${threadId}`);
    return row.querySelector(".row-menu-button").menuOptions;
  };

  // 1) 单条移出：发起 mutate 前即预登记 originRequestId，即便 WS 广播早于 HTTP 回执到达也能精准抑制，且不触发阻塞式 loadSidebar
  let resolveFirstMutate;
  let seenReceiptId = null;
  h.context.mutate = (_action, _payload, options) => {
    seenReceiptId = options?.receiptId;
    return new Promise(resolve => { resolveFirstMutate = resolve; });
  };
  const firstPending = rowMenuOptions("优先事项", "running").find(o => o.value === "removeFromPriority").action();
  assert.equal(seenReceiptId, "priority-req-1");
  assert.equal(h.context.sidebarPriorityRefreshSuppressions.has("req:priority-req-1"), true,
    "发起请求前必须预先登记 req:<receiptId>，防止 WS 广播抢跑 HTTP 回执");

  const callsBeforeOwnEcho = refreshCalls;
  h.context.receive({
    method: "remote/sidebarChanged",
    params: { reason: "priority", priorityRevision: 42, originDeviceId: h.context.session.device.id, originRequestId: "priority-req-1" },
  });
  assert.equal(refreshCalls, callsBeforeOwnEcho, "早于 HTTP 响应到达的同请求 WS 回声广播必须被抑制");

  h.context.receive({
    method: "remote/sidebarChanged",
    params: { reason: "priority", priorityRevision: 42, originDeviceId: h.context.session.device.id, originRequestId: "other-tab-req" },
  });
  assert.equal(refreshCalls, callsBeforeOwnEcho + 1, "同设备另一标签页的 priority 变更不得被误抑制");

  resolveFirstMutate({
    ok: true,
    removed: 1,
    removedIds: ["running"],
    recentPriorityIds: ["idle-second", "pinned-unread"],
    priorityRevision: 42,
  });
  await firstPending;
  assert.equal(loads.length, 0, "全部按预期移出且已收到服务端权威名单时不应再发二次全量 loadSidebar");
  assert.deepEqual(h.ids(h.section("优先事项")), ["idle-second", "pinned-unread"]);
  assert.deepEqual(h.context.sidebar.recentPriorityClearableIds, ["idle-second"]);
  assert.equal(h.context.sidebar.priorityRevision, 42);
  assert.equal(h.context.sidebarVersion, 11, "应用权威名单须递增 sidebarVersion 屏蔽更早发出的在途旧侧栏");

  // 2) 验证其他设备广播不被抑制
  h.context.sidebarPriorityRefreshSuppressions.set("req:priority-req-other", Date.now() + 10_000);
  const callsBeforeOtherDevice = refreshCalls;
  h.context.receive({
    method: "remote/sidebarChanged",
    params: { reason: "priority", priorityRevision: 43, originDeviceId: "other-device", originRequestId: "priority-req-other" },
  });
  assert.equal(refreshCalls, callsBeforeOtherDevice + 1, "其他设备触发的 priority 变更不得被抑制");

  // 3) 防倒退：WS 快车道侧栏已推进到 priorityRevision=45 时，较慢 HTTP 回执（priorityRevision=43）不得覆写最新名单
  h.context.sidebar.priorityRevision = 45;
  h.context.sidebar.recentPriorityIds = ["idle-second", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["idle-second"];
  h.context.renderSidebar();
  h.context.mutate = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-second"],
    recentPriorityIds: ["stale-rev-43-only"],
    priorityRevision: 43,
  });
  await rowMenuOptions("优先事项", "idle-second").find(o => o.value === "removeFromPriority").action();
  assert.deepEqual(h.context.sidebar.recentPriorityIds, ["idle-second", "pinned-unread"],
    "更低 priorityRevision 的回执不得倒退覆盖已同步的更新侧栏名单");
  assert.equal(loads.length, 0);

  // 4) 批量清除仅部分移出（如服务端发现另一条刚变未读）：立即移除已清项，并后台非阻塞补拉最新行状态
  const thirdIdle = {
    id: "idle-third", title: "第三条空闲会话", projectId: "project-a",
    updatedAt: Date.now() - 500, createdAt: Date.now() - 1500,
    hasUnreadTurn: false, status: { type: "idle" },
    priority: { attentionState: "idle", active: false },
  };
  h.context.sidebar.recent.push(thirdIdle);
  h.context.sidebar.priorityRevision = 45;
  h.context.sidebar.recentPriorityIds = ["idle-second", "idle-third", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["idle-second", "idle-third"];
  h.context.renderSidebar();
  let releaseBackgroundLoad;
  h.context.loadSidebar = async (_cursor, options) => {
    loads.push(options);
    await new Promise(resolve => { releaseBackgroundLoad = resolve; });
  };
  h.context.mutate = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-second"],
    recentPriorityIds: ["idle-third", "pinned-unread"],
    priorityRevision: 46,
  });
  await h.node("clear-recent-priority").onclick();
  assert.deepEqual(h.ids(h.section("优先事项")), ["idle-third", "pinned-unread"],
    "部分移出时已确认移出的项应立即从界面移除，不阻塞等待后台刷新完成");
  assert.equal(loads.length, 1, "部分移出须在后台非阻塞触发一次 fresh loadSidebar 同步保留项最新状态");
  assert.equal(loads[0]?.fresh, true);
  releaseBackgroundLoad?.();

  // 5) 在途旧 sidebarRequest 被 clearRecentPriority 递增 sidebarVersion 作废时，主动 abort 并转后台补拉
  let aborted = false;
  const oldSidebarRequest = {
    deviceId: h.context.session.device.id,
    version: h.context.sidebarVersion,
    controller: { abort() { aborted = true; } },
  };
  h.context.sidebarRequest = oldSidebarRequest;
  h.context.sidebar.priorityRevision = 46;
  h.context.sidebar.recentPriorityIds = ["idle-third", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["idle-third"];
  h.context.renderSidebar();
  h.context.loadSidebar = async (_cursor, options) => { loads.push(options); };
  h.context.mutate = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-third"],
    recentPriorityIds: ["pinned-unread"],
    priorityRevision: 47,
  });
  await rowMenuOptions("优先事项", "idle-third").find(o => o.value === "removeFromPriority").action();
  assert.equal(aborted, true, "递增 sidebarVersion 时必须中止旧在途 sidebarRequest");
  assert.notEqual(h.context.sidebarRequest, oldSidebarRequest, "旧在途 sidebarRequest 必须被立即清空并由后台补拉接管");
  assert.equal(loads.length, 2, "中止旧在途侧栏请求后必须在后台补发 fresh loadSidebar，不丢非优先事项更新");
  await settle(2);
  assert.equal(h.context.sidebarRequest, null);

  // 6) 服务重启导致 priorityEpoch 切换且 priorityRevision 归零（1 <= 500）时不得被 staleByRev 误丢弃；
  // 且 sidebarSnapshot 必须剥离 priorityRevision / priorityEpoch / recentPriorityClearableComplete。
  const stripped = h.context.sidebarSnapshot({
    ...h.context.sidebar,
    priorityRevision: 500,
    priorityEpoch: "epoch-old",
    recentPriorityClearableComplete: true,
  });
  assert.equal("priorityRevision" in stripped, false, "冷启动缓存不得持久化进程内 priorityRevision");
  assert.equal("priorityEpoch" in stripped, false, "冷启动缓存不得持久化进程内 priorityEpoch");
  assert.equal("recentPriorityClearableComplete" in stripped, false);

  h.context.sidebar.priorityEpoch = "epoch-old";
  h.context.sidebar.priorityRevision = 500;
  h.context.sidebar.recentPriorityIds = ["idle-second", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["idle-second"];
  h.context.renderSidebar();
  h.context.mutate = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-second"],
    recentPriorityIds: ["pinned-unread"],
    priorityRevision: 1,
    priorityEpoch: "epoch-restarted",
  });
  await rowMenuOptions("优先事项", "idle-second").find(o => o.value === "removeFromPriority").action();
  assert.deepEqual(h.ids(h.section("优先事项")), ["pinned-unread"],
    "跨服务重启（priorityEpoch 变化）即使 priorityRevision 归零也必须立即应用新权威名单");
  assert.equal(h.context.sidebar.priorityEpoch, "epoch-restarted");
  assert.equal(h.context.sidebar.priorityRevision, 1);
  assert.equal(loads.length, 3, "跨服务重启后应在后台补拉一次全量侧栏");

  // 7) 并发在途 loadSidebar 抢先落入同 priorityRevision 但 recentPriorityClearableComplete=false 时，
  // clearRecentPriority 的 staleByRev 分支必须触发后台补拉恢复清除按钮与移出分组入口。
  h.context.sidebar.priorityEpoch = "epoch-restarted";
  h.context.sidebar.priorityRevision = 50;
  h.context.sidebar.recentPriorityClearableComplete = false;
  h.context.sidebar.recentPriorityIds = ["idle-second", "pinned-unread"];
  h.context.sidebar.recentPriorityClearableIds = ["idle-second"];
  h.context.renderSidebar();
  h.context.mutate = async () => ({
    ok: true,
    removed: 1,
    removedIds: ["idle-second"],
    recentPriorityIds: ["pinned-unread"],
    priorityRevision: 50,
    priorityEpoch: "epoch-restarted",
  });
  await rowMenuOptions("优先事项", "idle-second").find(o => o.value === "removeFromPriority").action();
  assert.equal(loads.length, 4, "staleByRev 且 recentPriorityClearableComplete=false 时必须触发后台补拉");
});

// ---- 4. 消息图片重试与版本保护测试（Tests #28–#32） ----

async function createMessageImageRefreshHarness() {
  const source = "C:\\work\\image-1.png";
  const otherSource = "C:\\work\\image-2.png";
  const oldUrl = `/api/images/${"a".repeat(32)}`;
  const newUrl = `/api/images/${"b".repeat(32)}`;
  const calls = [];
  const loaded = [];
  let renders = 0;
  let remembered = 0;

  const item = {
    id: "item-1",
    type: "agentMessage",
    text: "已经完整流式接收的正文内容",
    remoteItemCompleted: true,
    remoteImages: [{ source, url: oldUrl }, { source: otherSource, url: oldUrl }],
  };
  const turn = {
    id: "old-turn",
    status: "completed",
    itemsNextCursor: "keep-existing-cursor",
    items: [item],
  };

  const doc = createMockDocument();
  const messagesRoot = doc.createElement("div");
  messagesRoot.id = "messages";
  doc.body.append(messagesRoot);
  const win = createMockWindow(doc);

  const mainState = {
    selectedId: "thread-images",
    selectionVersion: 1,
    thread: { id: "thread-images" },
    turns: new Map([[turn.id, turn]]),
    renderedItems: new Map(),
    itemVersions: new Map(),
    turnVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
    followMessages: true,
    historyScrollTop: 0,
    messageVersion: 0,
  };
  const paneReg = createPaneRegistryMock(mainState, { refs: { messages: messagesRoot } });

  const h = {
    source,
    otherSource,
    oldUrl,
    newUrl,
    turn,
    item,
    calls,
    loaded,
    get renders() { return renders; },
    get remembered() { return remembered; },
    page: (images = [{ source, url: newUrl }, { source: otherSource, url: newUrl }]) => ({
      ok: true,
      scope: "items",
      threadId: "thread-images",
      turnId: turn.id,
      data: [{ id: item.id, type: item.type, text: "分页中的旧正文不得改写现有内容", remoteImages: images }],
      itemsNextCursor: null,
    }),
    respond: null,
  };
  h.respond = async () => h.page();

  const loader = createHarnessModuleLoader({
    globals: { document: doc, window: win, location: win.location },
    mocks: {
      "attachments.js": createAttachmentsMock({
        loadAttachmentThumbnail: (img, src) => { img.src = src; loaded.push(src); },
      }),
      "channels.js": createChannelsMock(),
      "markdown.js": createMarkdownMock(),
      "platform.js": createPlatformMock(),
      "ui/dom.js": createDomModuleMock(doc, { "#messages": messagesRoot }),
      "ui/icons.js": createIconsMock(doc),
      "ui/notice.js": createNoticeMock(),
      "ui/popup.js": createPopupMock(),
      "core/pane-registry.js": paneReg.mock,
      "features/api.js": createApiMock(async (path, payload) => {
        calls.push({ path, payload: JSON.parse(JSON.stringify(payload)) });
        return h.respond(payload);
      }),
      "features/composer/skills.js": { ensureAntigravityCommandCatalog: () => {} },
      "features/conversation/pending-state.js": {
        pending: null,
        validSkillSelection: () => true,
        validQueuedImageSources: () => true,
        setPending: () => null,
        pendingSendRequest: null,
        setPendingSendRequest: () => null,
        reportMutationError: () => {},
        acceptedSendItem: () => null,
        confirmPendingSend: async () => null,
        sendNotDelivered: async () => false,
      },
      "features/messages/preview.js": { openImagePreview: () => {} },
      "features/session/open-in.js": createOpenInMock(doc),
      "features/conversation/transcript.js": createTranscriptMock({
        rememberTranscript: () => { remembered++; },
      }),
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsReg, capMod, mediaStateMod, mediaMod, historyMod, transcriptEventsMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/session/capabilities.js"),
    loader.importModule("features/messages/media-state.js"),
    loader.importModule("features/messages/media.js"),
    loader.importModule("features/conversation/history.js"),
    loader.importModule("features/conversation/transcript-events.js"),
  ]);

  stateMod.setSession({ device: { id: "image-device", createdAtMs: 1 } });
  actionsReg.registerActions({
    renderMessages: () => { renders++; },
  });

  // 辅助：通过真实 messageImage -> img.onerror -> placeholder.onclick 触发模块内 refreshMessageImageAsset
  const mountRetryPlaceholder = ({ targetTurnId = turn.id, targetItem = item, asset, label = "图片附件", inlineSource = null }) => {
    const turnEl = doc.createElement("div");
    turnEl.className = "turn";
    turnEl.dataset.turnId = targetTurnId;
    const msgEl = doc.createElement("div");
    msgEl.className = "message";
    msgEl.dataset.key = `${targetTurnId}:${targetItem.id}`;
    mainState.renderedItems.set(msgEl.dataset.key, { item: targetItem });
    const link = mediaMod.messageImage(asset, label, inlineSource);
    assert.ok(link, "messageImage 应返回有效图片链接节点");
    msgEl.append(link);
    turnEl.append(msgEl);
    messagesRoot.append(turnEl);
    const img = link.querySelector(".message-image");
    assert.ok(img && typeof img.onerror === "function", "bindMessageImages 应绑定 onerror");
    img.onerror();
    const placeholder = msgEl.querySelector(".image-load-retry");
    assert.ok(placeholder && typeof placeholder.onclick === "function", "onerror 应替换为可重试占位按钮");
    return { turnEl, msgEl, placeholder };
  };

  h.mountRetryPlaceholder = mountRetryPlaceholder;
  h.context = {
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get selectedId() { return mainState.selectedId; },
    set selectedId(v) { mainState.selectedId = v; },
    get selectionVersion() { return mainState.selectionVersion; },
    set selectionVersion(v) { mainState.selectionVersion = v; },
    get turns() { return mainState.turns; },
    set turns(v) { mainState.turns = v; },
    get renderedItems() { return mainState.renderedItems; },
    get messageImageRefreshes() { return mediaStateMod.messageImageRefreshes; },
    get messageImageReadSequence() { return mediaStateMod.messageImageReadSequence; },
    setMessageImageReadSequence: v => mediaStateMod.setMessageImageReadSequence(v),
    itemMediaReadVersion: v => mediaStateMod.itemMediaReadVersion(v),
    assetMediaReadVersion: v => mediaStateMod.assetMediaReadVersion(v),
    messageImageOwner: (...args) => mediaStateMod.messageImageOwner(...args),
    privateInputScope: v => capMod.privateInputScope(v),
    messageImage: (...args) => mediaMod.messageImage(...args),
    mergeHistoryTurn: (...args) => historyMod.mergeHistoryTurn(...args),
    mergeItemProjection: (...args) => transcriptEventsMod.mergeItemProjection(...args),
  };

  return h;
}

test("完成正文继续保护内容，新历史可恢复同源图片且旧缓存和迟到历史不能退回媒体 URL", async () => {
  const h = await createMessageImageRefreshHarness();
  const c = h.context;
  const history = {
    id: h.turn.id,
    status: "completed",
    items: [{
      id: h.item.id,
      type: h.item.type,
      text: "较早的不完整正文",
      completed: true,
      remoteImages: [{ source: h.source, url: h.newUrl }],
    }],
  };
  const restored = c.mergeHistoryTurn(history, 0, { mediaReadVersion: 2 });
  assert.equal(restored.items[0].text, h.item.text);
  assert.equal(restored.items[0].remoteItemCompleted, true);
  assert.equal(restored.items[0].remoteImages[0].url, h.newUrl);
  c.turns.set(h.turn.id, restored);
  const stale = {
    ...history,
    items: [{ ...history.items[0], text: h.item.text, remoteImages: [{ source: h.source, url: h.oldUrl }] }],
  };
  for (const options of [{ mediaReadVersion: 1 }, { cached: true }, {}]) {
    const current = c.turns.get(h.turn.id);
    c.turns.set(h.turn.id, { ...current, items: current.items.map(item => ({ ...item })) });
    const next = c.mergeHistoryTurn(stale, 0, options);
    assert.equal(next.items[0].remoteImages[0].url, h.newUrl);
    c.turns.set(h.turn.id, next);
  }
  const event = c.mergeItemProjection(c.turns.get(h.turn.id).items[0], stale.items[0]);
  assert.equal(event.remoteImages[0].url, h.newUrl, "迟到单条投影同样不能撤回已刷新图片");
});

test("旧轮图片重试按真实轮次和消息重读，同轮多图与重复进入复用读取且只更新媒体映射", async () => {
  const h = await createMessageImageRefreshHarness();
  const c = h.context;
  let respond;
  h.respond = () => new Promise(resolve => { respond = resolve; });

  const first = h.mountRetryPlaceholder({ asset: { source: h.source, url: h.oldUrl } });
  const repeatedMount = h.mountRetryPlaceholder({ asset: { source: h.source, url: h.oldUrl } });
  const second = h.mountRetryPlaceholder({ asset: { source: h.otherSource, url: h.oldUrl } });

  const owner = c.messageImageOwner(first.placeholder, h.oldUrl);
  assert.equal(owner.itemId, h.item.id);

  // 同轮多图与重复进入同时触发真实重试按钮，应合并到同一次 /api/read/history
  const one = first.placeholder.onclick();
  const repeated = repeatedMount.placeholder.onclick();
  const two = second.placeholder.onclick();
  await Promise.resolve();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].path, "/api/read/history");
  assert.equal(h.calls[0].payload.threadId, "thread-images");
  assert.equal(h.calls[0].payload.turnId, "old-turn");
  assert.equal(h.calls[0].payload.itemCursor, null);
  assert.equal(Object.hasOwn(h.calls[0].payload, "source"), false, "不能发送任意文件路径");
  respond(h.page());
  await Promise.all([one, repeated, two]);

  for (const mounted of [first, repeatedMount, second]) {
    const rebuilt = mounted.msgEl.querySelector(".message-image-link");
    assert.ok(rebuilt, "重试成功后应将失败占位替换为真实图片节点");
    assert.equal(rebuilt.messageImageSource, h.newUrl);
  }
  const current = c.turns.get(h.turn.id);
  assert.equal(current.items[0].text, h.item.text);
  assert.equal(current.items[0].remoteItemCompleted, true);
  assert.equal(current.items[0].remoteImages.every(asset => asset.url === h.newUrl), true);
  assert.equal(current.status, h.turn.status);
  assert.equal(current.itemsNextCursor, h.turn.itemsNextCursor);
  assert.equal(current.items.length, 1);
  assert.equal(h.renders, 1);
  assert.equal(h.remembered, 1);
  assert.equal(c.messageImageRefreshes.size, 0);
});

test("图片重试沿本轮分页找到原图，重复游标和没有新增条目时停止并保留已有内容", async () => {
  const h = await createMessageImageRefreshHarness();
  h.respond = async payload => (payload.itemCursor == null
    ? { ...h.page([]), data: [{ id: "later-item" }], itemsNextCursor: "older-images" }
    : h.page());
  const mounted = h.mountRetryPlaceholder({ asset: { source: h.source, url: h.oldUrl } });
  await mounted.placeholder.onclick();
  assert.equal(mounted.msgEl.querySelector(".message-image-link")?.messageImageSource, h.newUrl);
  assert.deepEqual(h.calls.map(call => call.payload.itemCursor), [null, "older-images"]);

  for (const mode of ["repeated-cursor", "repeated-items", "page-limit"]) {
    const missing = await createMessageImageRefreshHarness();
    const before = JSON.stringify([...missing.context.turns]);
    missing.respond = async () => ({
      ...missing.page([]),
      data: [{ id: mode === "repeated-items" ? "same-item" : `unrelated-${missing.calls.length}` }],
      itemsNextCursor: mode === "repeated-cursor" ? "same-cursor" : `cursor-${missing.calls.length}`,
    });
    const m = missing.mountRetryPlaceholder({ asset: { source: missing.source, url: missing.oldUrl } });
    await m.placeholder.onclick();
    assert.equal(m.msgEl.querySelector(".image-load-retry"), m.placeholder, "未找到原图时保持失败占位");
    assert.equal(missing.calls.length, mode === "page-limit" ? 12 : 2);
    assert.equal(JSON.stringify([...missing.context.turns]), before);
    assert.equal(missing.renders, 0);
    assert.equal(missing.remembered, 0);
  }
});

test("图片重读期间切换会话、重新进入或授权变化后丢弃迟到结果", async () => {
  for (const change of [
    c => { c.selectedId = "another-thread"; },
    c => { ++c.selectionVersion; },
    c => { c.session = { device: { id: "image-device", createdAtMs: 2 } }; },
    c => { c.session = null; },
  ]) {
    const h = await createMessageImageRefreshHarness();
    const c = h.context;
    let respond;
    h.respond = () => new Promise(resolve => { respond = resolve; });
    const before = JSON.stringify([...c.turns]);
    const mounted = h.mountRetryPlaceholder({ asset: { source: h.source, url: h.oldUrl } });
    const pending = mounted.placeholder.onclick();
    await Promise.resolve();
    change(c);
    respond(h.page());
    await pending;
    assert.equal(mounted.msgEl.querySelector(".image-load-retry"), mounted.placeholder, "失效后不能替换占位");
    assert.equal(JSON.stringify([...c.turns]), before);
    assert.equal(h.renders, 0);
    assert.equal(h.remembered, 0);
  }
});

test("内联图片重启后按相同 SHA-256 URL 重新注册时，推进读取序号可自动替换重试占位且不反复触发 404", async () => {
  const sameUrl = `/api/images/${"2".repeat(64)}`;
  const inlineSource = `inline:${"2".repeat(64)}`;
  const h = await createMessageImageRefreshHarness();
  const c = h.context;
  const cachedAsset = { source: inlineSource, url: sameUrl, mime: "image/png" };
  const cachedItem = {
    id: "agy-turn-32-user",
    type: "userMessage",
    content: [{ type: "text", text: "这个是什么问题" }, { type: "image", url: inlineSource }],
    remoteImages: [cachedAsset],
  };
  const cachedTurn = { id: "agy-turn-32", status: "interrupted", items: [cachedItem] };
  c.turns = new Map([[cachedTurn.id, cachedTurn]]);

  // 1) 缓存恢复阶段 mediaVersion=0，首轮 404 后形成失败占位按钮。
  assert.equal(c.itemMediaReadVersion(cachedItem), 0);
  assert.equal(c.assetMediaReadVersion(cachedAsset), 0);
  const failedPlaceholder = {
    classList: { contains: name => name === "image-load-retry" },
    messageImageSource: sameUrl,
    messageImageLabel: "图片附件",
    messageImageMediaVersion: 0,
  };
  assert.equal(
    c.messageImage(cachedAsset, "图片附件", inlineSource, failedPlaceholder),
    failedPlaceholder,
    "未收到新历史读取时保留失败占位，避免重绘时反复 404",
  );

  // 2) /api/read/history 返回相同 SHA-256 URL（mediaReadVersion=1），必须打破短路并重建 <img>。
  const snapshotTurn = {
    id: cachedTurn.id,
    status: "interrupted",
    items: [{
      id: cachedItem.id,
      type: "userMessage",
      content: [{ type: "text", text: "这个是什么问题" }, { type: "image", url: inlineSource }],
      remoteImages: [{ source: inlineSource, url: sameUrl, mime: "image/png" }],
    }],
  };
  const v1 = c.setMessageImageReadSequence(c.messageImageReadSequence + 1);
  const merged = c.mergeHistoryTurn(snapshotTurn, 0, { cached: true, mediaReadVersion: v1 });
  const mergedItem = merged.items[0];
  const mergedAsset = mergedItem.remoteImages[0];
  assert.equal(c.itemMediaReadVersion(mergedItem), 1);
  assert.equal(c.assetMediaReadVersion(mergedAsset), 1);

  const loadedBefore = h.loaded.length;
  const rebuilt = c.messageImage(mergedAsset, "图片附件", inlineSource, failedPlaceholder);
  assert.notEqual(rebuilt, failedPlaceholder, "服务端重新注册后必须放弃旧的失败占位按钮");
  assert.equal(rebuilt.messageImageSource, sameUrl);
  assert.equal(rebuilt.children[0].messageImageMediaVersion, 1);
  assert.equal(h.loaded.length - loadedBefore, 1);

  // 3) 正常已加载的图片链接在后续版本推进时仍应复用，不闪烁重建；且点击重试返回同 URL 内联图时也必须触发重绘刷新失败占位。
  c.turns.set(cachedTurn.id, merged);
  h.respond = async () => ({
    ok: true,
    scope: "items",
    threadId: c.selectedId,
    turnId: cachedTurn.id,
    data: [{ id: cachedItem.id, type: "userMessage", remoteImages: [{ source: inlineSource, url: sameUrl, mime: "image/png" }] }],
    itemsNextCursor: null,
  });
  const mounted = h.mountRetryPlaceholder({
    targetTurnId: cachedTurn.id,
    targetItem: mergedItem,
    asset: mergedAsset,
    label: "图片附件",
    inlineSource,
  });
  await mounted.placeholder.onclick();
  const retriedAsset = c.turns.get(cachedTurn.id).items[0].remoteImages[0];
  assert.equal(retriedAsset.url, sameUrl);
  assert.equal(h.renders, 1, "点击重试返回同 URL 内联图时也必须触发重绘刷新失败占位");
  assert.equal(h.remembered, 1);
  assert.equal(
    c.messageImage(retriedAsset, "图片附件", inlineSource, rebuilt),
    rebuilt,
    "正常图片链接在版本号递增后仍复用原节点",
  );

  // 4) 若在新版本下该图仍失败，同版本重绘继续复用新占位而不反复请求。
  const failedAtV2 = {
    classList: { contains: name => name === "image-load-retry" },
    messageImageSource: sameUrl,
    messageImageLabel: "图片附件",
    messageImageMediaVersion: c.assetMediaReadVersion(retriedAsset),
  };
  assert.equal(c.messageImage(retriedAsset, "图片附件", inlineSource, failedAtV2), failedAtV2);
});

// ---- 5. 输入区 + 菜单、AGY/Claude 能力探测与独立提示词优化测试（Tests #33–#39） ----

async function createIndependentPromptOptimizationHarness(initialBackend = "claude") {
  const doc = createMockDocument();
  const prompt = doc.createElement("textarea");
  prompt.id = "prompt";
  prompt.value = "请整理这段需求";
  prompt.disabled = false;
  const control = doc.createElement("button");
  control.id = "prompt-optimize";
  control.hidden = true;
  const add = doc.createElement("button");
  add.id = "composer-add";
  const form = doc.createElement("form");
  const modelBtn = doc.createElement("button");
  const modelMenu = doc.createElement("div"); modelMenu.hidden = true;
  const skillMenu = doc.createElement("div"); skillMenu.hidden = true;
  const fileMentionMenu = doc.createElement("div"); fileMentionMenu.hidden = true;
  const fastBtn = doc.createElement("button");
  const ownershipRetryBtn = doc.createElement("button");
  const ownershipReleaseBtn = doc.createElement("button");
  const permissionsBtn = doc.createElement("button");
  const modeSelect = doc.createElement("select");
  const effortSelect = doc.createElement("select");
  doc.body.append(form, prompt, control, add, modelBtn, modelMenu, skillMenu, fileMentionMenu);
  const win = createMockWindow(doc);

  const calls = [];
  const notices = [];
  const attachmentsList = [{ id: "fixture-image", src: "data:image/png;base64,AQID" }];
  const draftMap = new Map();
  const queuedEditPersistCalls = [];
  let sequence = 0;

  const h = {
    control,
    prompt,
    add,
    calls,
    notices,
    attachments: attachmentsList,
    draftMap,
    queuedEditPersistCalls,
    respond: async () => ({ state: "completed", result: { state: "completed", text: "优化后的需求", totalTokens: 12 } }),
  };

  let backend = initialBackend;
  let scope = "thread-1";
  let selectedId = "thread-1";
  let creating = false;
  let thread = { id: "thread-1", backend: initialBackend, capabilities: { compact: true } };
  let threadExplicit = false;
  let selectionVersion = 1;
  let readOnlyFlag = false;
  let deletingFlag = false;
  let pendingVal = null;
  let selectedSkills = [{ name: "fixture-skill", path: "/fixtures/skill" }];
  let selectedGoal = null;
  let selectedScheduledAt = null;
  let editingMessageVal = null;
  let testFocusHook = null;

  let localInputsSupportedFn = () => false;
  let canAddLocalInputsFn = () => false;
  let chooseLocalInputsFn = () => {};
  let canAddImagesFn = () => true;
  let chooseImagesFn = () => {};
  let scheduledSupportedFn = () => false;
  let openScheduledPickerFn = () => {};
  let scheduledTimeLabelFn = () => "今天 23:00";
  let isAntigravityFn = () => backend === "antigravity";
  let antigravityCmdSupportedFn = () => false;
  let claudeCmdSupportedFn = () => false;
  let claudeCompactVisibleFn = () => false;
  let compactAvailableFn = () => !creating;
  let compactContextFn = () => {};
  let threadReadOnlyOverride = null;

  const turns = new Map([["t1", {
    id: "t1",
    items: [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "先前需求" }] },
      { id: "a1", type: "agentMessage", text: "已有解释" },
    ],
  }]]);

  const cloneDraft = value => (value ? {
    text: value.text || "",
    skills: (value.skills || []).map(skill => ({ ...skill })),
    attachments: (value.attachments || []).map(item => ({ ...item })),
    quotes: (value.quotes || []).map(item => ({ ...item })),
    fileMentions: (value.fileMentions || []).map(item => ({ ...item })),
    goalMode: value.goalMode ?? null,
    scheduledAtMs: value.scheduledAtMs ?? null,
  } : { text: "", skills: [], attachments: [], quotes: [], fileMentions: [], goalMode: null, scheduledAtMs: null });

  const pane = {
    id: "main",
    primaryMain: true,
    visible: true,
    capabilities: { allowCreating: true, queuedEdit: true, allowEdit: true, fullGoalControls: true },
    get bindingEpoch() { return selectionVersion; },
    get state() { return { turns, thread, selectedId, creating }; },
    isActiveThread: () => false,
    reloadThread: async () => {},
    scheduleMessages: () => {},
  };

  const mainStateProxy = {
    get creating() { return creating; },
    get selectedId() { return selectedId; },
    get thread() { return thread; },
    get turns() { return turns; },
    get selectionVersion() { return selectionVersion; },
  };
  const paneReg = createPaneRegistryMock(mainStateProxy, { mainPane: pane });

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      location: win.location,
      matchMedia: () => ({ matches: false }),
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
    },
    mocks: {
      "attachments.js": createAttachmentsMock({
        composerLocalInputsSupported: () => localInputsSupportedFn(),
      }),
      "platform.js": createPlatformMock(),
      "diagnostics.js": createDiagnosticsMock(),
      "ui/dom.js": createDomModuleMock(doc, {
        "#prompt": prompt,
        "#prompt-optimize": control,
        "#composer-add": add,
      }),
      "ui/icons.js": createIconsMock(doc),
      "ui/notice.js": createNoticeMock((message, error = false) => notices.push({ message, error })),
      "ui/popup.js": createPopupMock(),
      "ui/overlay-manager.js": { registerOverlay: () => () => {} },
      "core/pane-registry.js": paneReg.mock,
      "core/util.js": { randomId: () => `opt-${++sequence}` },
      "features/api.js": createApiMock(async (path, payload, id) => {
        calls.push({ path, payload: JSON.parse(JSON.stringify(payload)), id });
        if (path === "/api/action/cancelPromptOptimize") return { state: "completed", result: { state: "cancelled" } };
        assert.equal(path, "/api/action/optimizePrompt", "独立优化不能请求会话、模型目录或原生 CLI");
        return h.respond(payload, id);
      }),
      "features/composer/prompt-editor.js": createPromptEditorMock({
        composerPrompt: () => prompt.value,
        focusPromptEditor: () => { testFocusHook?.(); return true; },
        promptPlainText: node => node?.value || "",
        syncSelectedSkillsFromPrompt: () => selectedSkills,
        writePromptContent: (node, text, skills) => {
          node.value = text;
          if (Array.isArray(skills)) selectedSkills = skills.map(s => ({ ...s }));
        },
      }),
      "features/composer/drafts.js": {
        drafts: draftMap,
        skillDrafts: new Map(),
        fileMentionDrafts: new Map(),
        inlineQuoteDrafts: new Map(),
        attachmentDrafts: new Map(),
        quoteDrafts: new Map(),
        goalDrafts: new Map(),
        scheduledAtDrafts: new Map(),
        scheduledMessageDrafts: new Map(),
        queueAnchorDrafts: new Map(),
        draftWrites: new Map(),
        failedInputRecoveries: new Map(),
        submittedDrafts: new WeakMap(),
        recoveryScope: null,
        recoveryGeneration: 0,
        draftStorageError: "",
        setRecoveryGeneration: v => v,
        setRecoveryScope: v => v,
        NEW_DRAFT_KEY: "$new",
        isNewDraftKey: key => typeof key === "string" && key.startsWith("$new"),
        newDraftKey: () => "$new",
        normalizeQueueInsertBeforeIds: v => v || [],
        sameQueueInsertBeforeIds: () => true,
        validFileMentionSelection: () => true,
        validInlineQuoteSelection: () => true,
        draftKey: () => scope,
        draftKeyBackend: () => backend,
        storedDraft: key => cloneDraft(draftMap.get(key)),
        storeDraft: (key, val) => draftMap.set(key, cloneDraft(val)),
        deleteDraft: key => draftMap.delete(key),
        rememberDraft: () => {
          draftMap.set(scope, cloneDraft({
            text: prompt.value, skills: selectedSkills, attachments: attachmentsList,
            goalMode: selectedGoal, scheduledAtMs: selectedScheduledAt,
          }));
        },
        updateStoredDraft: (key, updater) => {
          const prev = cloneDraft(draftMap.get(key));
          const next = typeof updater === "function" ? updater(prev) : updater;
          draftMap.set(key, cloneDraft(next));
        },
        composerDraftKey: () => scope,
        snapshotDraft: () => cloneDraft({ text: prompt.value, skills: selectedSkills, attachments: attachmentsList }),
        inputDraftEmpty: d => !d?.text && !d?.skills?.length && !d?.attachments?.length,
        threadHasUnsentDraft: () => false,
        persistInputDraft: () => {},
        restoreSmallInputRecoveries: () => {},
        smallInputStorageRecord: v => v,
        persistSmallInputRecoveries: () => {},
        ordinaryInputRecord: () => false,
        persistDrafts: () => {},
        persistDraftImages: async () => {},
        persistQueuedEditDraft: async edit => { queuedEditPersistCalls.push(`idb:${edit?.editId || ""}`); },
        persistQueuedEdits: () => { queuedEditPersistCalls.push("session"); },
        rememberQueuedMessageEdit: () => {},
        matchingDraft: () => false,
      },
      "features/composer/draft-restore.js": createDraftRestoreMock(),
      "features/composer/options.js": {
        applyModelSelection: () => {},
        applyEffortSelection: () => {},
        effortOptionsForModel: () => [],
        modelLabel: () => "",
        selectedModelRecord: () => null,
      },
      "features/composer/scheduled-message.js": createScheduledMessageMock(),
      "features/composer/scheduled-state.js": {
        scheduledTimeLabel: (...args) => scheduledTimeLabelFn(...args),
      },
      "features/composer/skills.js": {
        activeSkillCatalogContext: () => null,
        ensureAntigravityCommandCatalog: () => {},
        loadSkillChoices: async () => {},
        syncPaneSkills: () => {},
        isSkillTargetWritable: () => true,
        resolveSkillCatalogTarget: () => null,
      },
      "features/composer/slash-commands.js": { readSlashQuery: () => null },
      "features/messages/message-edit.js": createMessageEditMock({
        setEditingMessage: v => { editingMessageVal = v; },
      }),
      "features/queue/queued-edit.js": createQueuedEditMock({
        getPaneEditingQueuedMessage: () => queueStateMod?.editingQueuedMessage || null,
        persistQueuedEdits: () => { queuedEditPersistCalls.push("session"); },
        persistQueuedEditDraft: async edit => { queuedEditPersistCalls.push(`idb:${edit?.editId || ""}`); },
      }),
      "features/session/action-capabilities.js": {
        antigravityCommandSupported: name => antigravityCmdSupportedFn(name),
        claudeCommandSupported: name => claudeCmdSupportedFn(name),
        claudeCompactMenuVisible: () => claudeCompactVisibleFn(),
        compactCommandAvailable: () => compactAvailableFn(),
        forkCommandAvailable: () => false,
        sideCommandAvailable: () => false,
      },
      "features/session/capabilities.js": createCapabilitiesMock({
        isAntigravity: () => isAntigravityFn(),
        isClaude: () => backend === "claude",
        isCodex: () => backend === "codex",
        privateInputScope: s => (s?.device?.id ? `scope:${s.device.id}` : null),
        threadReadOnly: () => (threadReadOnlyOverride ? threadReadOnlyOverride() : readOnlyFlag),
      }),
      "features/session/instances.js": createInstancesMock(),
      "features/session/fast-mode.js": {
        computeFastState: () => ({ visible: false, active: false, writing: false }),
        toggleFastMode: async () => {},
      },
      "features/settings/dialog.js": { openSettingsDialog: () => {} },
      "features/sidebar/deletion-state.js": createDeletionStateMock({ locked: () => deletingFlag }),
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, sharedStateMod, queueStateMod, optStateMod, pendingStateMod, sendCtrlMod, menuCtrlMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("features/settings/shared-state.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/composer/prompt-optimization-state.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/composer/session-send-controller.js"),
    loader.importModule("features/composer/session-menu-controller.js"),
  ]);
  sharedStateMod.sharedSettingsState.ready = true;
  sharedStateMod.sharedSettingsState.settings.promptOptimization = {
    ...sharedStateMod.sharedSettingsState.settings.promptOptimization,
    includeRecentContext: true,
    style: "concise",
    prompts: {},
  };

  stateMod.setSession({
    device: { id: "device-a", createdAtMs: 1 },
    readOnly: false,
    capabilities: { promptOptimization: true },
  });
  stateMod.setConnected(false); // 独立提示词优化不依赖原生连接
  stateMod.setBusy(false);
  stateMod.setStopping(false);

  const composerState = {
    get selectedSkills() { return selectedSkills; },
    set selectedSkills(v) { selectedSkills = v; },
    get selectedGoal() { return selectedGoal; },
    set selectedGoal(v) { selectedGoal = v; },
    get selectedScheduledAt() { return selectedScheduledAt; },
    set selectedScheduledAt(v) { selectedScheduledAt = v; },
    get sending() { return stateMod.getBusy() === true; },
    set sending(v) { stateMod.setBusy(Boolean(v)); },
    get stopping() { return stateMod.getStopping() === true; },
    set stopping(v) { stateMod.setStopping(Boolean(v)); },
    compactingSubmit: false,
  };

  const attachmentsBridge = {
    list: () => attachmentsList,
    canAddLocalInputs: () => canAddLocalInputsFn(),
    chooseLocalInputs: () => chooseLocalInputsFn(),
    canAddImages: () => canAddImagesFn(),
    chooseImages: () => chooseImagesFn(),
    isLoading: () => false,
    snapshot: () => attachmentsList.map(a => ({ ...a })),
    setAttachments: list => {
      attachmentsList.splice(0, attachmentsList.length, ...(Array.isArray(list) ? list.map(a => ({ ...a })) : []));
    },
    clear: () => { attachmentsList.length = 0; },
    stagedImageConversionNote: () => "",
  };

  const domRefs = {
    form, prompt, optimizeBtn: control, addBtn: add, fastBtn,
    ownershipRetryBtn, ownershipReleaseBtn, permissionsBtn,
    projectSelect: null, modelBtn, modelMenu, skillMenu, fileMentionMenu,
    modeSelect, effortSelect,
  };

  let menuController = null;
  let sendController = null;

  const syncComposer = () => {
    const prevCap = stateMod.session?.capabilities?.scheduledMessages;
    if (scheduledSupportedFn() && stateMod.session?.capabilities) {
      stateMod.session.capabilities.scheduledMessages = true;
    }
    try {
      menuController?.syncAddMenuOptions();
    } finally {
      if (stateMod.session?.capabilities && prevCap === undefined) {
        delete stateMod.session.capabilities.scheduledMessages;
      }
    }
    sendController?.updateOptimizationButton();
  };

  sendController = sendCtrlMod.createSessionSendController({
    pane,
    capabilities: pane.capabilities,
    getThreadId: () => selectedId,
    isCreating: () => creating,
    getOwnerScope: () => (stateMod.session?.device?.id ? `scope:${stateMod.session.device.id}` : null),
    getDraftKey: () => scope,
    dom: domRefs,
    state: composerState,
    attachments: attachmentsBridge,
    isDisposed: () => false,
    isScopeValid: () => true,
    isReadOnly: () => (threadReadOnlyOverride ? threadReadOnlyOverride() : readOnlyFlag),
    activeThread: () => thread,
    activePaneBackend: () => (isAntigravityFn() ? "antigravity" : backend),
    activePaneInstanceId: () => "",
    effectiveModelId: () => "",
    effectiveEffort: () => "",
    canTakeFocus: () => pane.visible,
    updateComposer: syncComposer,
    renderPendingArea: () => {},
    loadScheduledMessages: async () => {},
  });

  const lifecycleAbort = new AbortController();
  menuController = menuCtrlMod.createSessionMenuController({
    pane,
    capabilities: pane.capabilities,
    lifecycleAbort,
    getThreadId: () => selectedId,
    isCreating: () => creating,
    getOwnerScope: () => (stateMod.session?.device?.id ? `scope:${stateMod.session.device.id}` : null),
    getDraftKey: () => scope,
    dom: domRefs,
    state: composerState,
    attachments: attachmentsBridge,
    isDisposed: () => false,
    isScopeValid: () => true,
    isReadOnly: () => (threadReadOnlyOverride ? threadReadOnlyOverride() : readOnlyFlag),
    activeThread: () => thread,
    activePaneBackend: () => (isAntigravityFn() ? "antigravity" : backend),
    activePaneInstanceId: () => "",
    goalComposerReason: () => "",
    hasPendingReceipt: () => Boolean(pendingVal),
    effectiveModelId: () => "",
    effectiveEffort: () => "",
    canTakeFocus: () => pane.visible,
    rememberDraft: () => {
      draftMap.set(scope, cloneDraft({
        text: prompt.value, skills: selectedSkills, attachments: attachmentsList,
        goalMode: selectedGoal, scheduledAtMs: selectedScheduledAt,
      }));
    },
    updateComposer: syncComposer,
    openSchedulePicker: () => openScheduledPickerFn(),
    getScheduleDialog: () => null,
    fitApprovalArea: () => {},
    triggerCompaction: () => compactContextFn(),
    activateOptimization: () => sendController.activateOptimization(),
    sendController,
  });

  registerCleanup(() => {
    lifecycleAbort.abort();
    sendController.dispose();
    menuController.dispose();
  });

  syncComposer();

  h.context = {
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get connected() { return stateMod.getConnected(); },
    set connected(v) { stateMod.setConnected(v); },
    get busy() { return stateMod.getBusy(); },
    set busy(v) { stateMod.setBusy(v); },
    get stopping() { return stateMod.getStopping(); },
    set stopping(v) { stateMod.setStopping(v); },
    get readOnly() { return readOnlyFlag; },
    set readOnly(v) { readOnlyFlag = v; },
    get pending() { return pendingVal; },
    set pending(v) {
      pendingVal = v;
      if (!v) {
        pendingStateMod.setPending(null);
      } else if (v.payload || v.invalid) {
        pendingStateMod.setPending(v);
      } else {
        pendingStateMod.setPending({
          ...v,
          payload: creating ? { backend, projectId: "" } : { threadId: selectedId },
          deviceId: stateMod.session?.device?.id,
        });
      }
    },
    get scope() { return scope; },
    set scope(v) {
      scope = v;
      if (!creating && typeof v === "string" && !v.startsWith("$new") && !v.startsWith("new:")) {
        selectedId = v;
        if (!threadExplicit && thread) thread = { ...thread, id: v };
      }
    },
    get selectedId() { return selectedId; },
    set selectedId(v) {
      selectedId = v;
      if (!threadExplicit && thread && v) thread = { ...thread, id: v };
    },
    get creating() { return creating; },
    set creating(v) { creating = v; },
    get thread() { return thread; },
    set thread(v) {
      threadExplicit = true;
      thread = v;
    },
    get selectionVersion() { return selectionVersion; },
    set selectionVersion(v) { selectionVersion = v; },
    get selectedSkills() { return selectedSkills; },
    set selectedSkills(v) { selectedSkills = v; },
    get selectedGoal() { return selectedGoal; },
    set selectedGoal(v) { selectedGoal = v; },
    get editingMessage() { return editingMessageVal; },
    set editingMessage(v) { editingMessageVal = v; },
    get editingQueuedMessage() { return queueStateMod.editingQueuedMessage; },
    set editingQueuedMessage(v) { queueStateMod.setEditingQueuedMessage(v); },
    get queuedEdits() { return queueStateMod.queuedEdits; },
    get promptOptimizations() { return optStateMod.promptOptimizations; },
    get promptOptimizationHosts() { return optStateMod.promptOptimizationHosts; },
    get testPane() { return pane; },
    set testFocusHook(fn) { testFocusHook = fn; },
    set composerLocalInputsSupported(fn) { localInputsSupportedFn = fn; },
    set composerCanAddLocalInputs(fn) { canAddLocalInputsFn = fn; },
    set chooseComposerLocalInputs(fn) { chooseLocalInputsFn = fn; },
    set scheduledMessagesSupported(fn) { scheduledSupportedFn = fn; },
    set openScheduledMessagePicker(fn) { openScheduledPickerFn = fn; },
    set scheduledTimeLabel(fn) { scheduledTimeLabelFn = fn; },
    set isAntigravity(fn) { isAntigravityFn = fn; },
    set antigravityCommandSupported(fn) { antigravityCmdSupportedFn = fn; },
    set claudeCommandSupported(fn) { claudeCmdSupportedFn = fn; },
    set claudeCompactMenuVisible(fn) { claudeCompactVisibleFn = fn; },
    set compactCommandAvailable(fn) { compactAvailableFn = fn; },
    set compactContext(fn) { compactContextFn = fn; },
    set threadReadOnly(fn) { threadReadOnlyOverride = fn; },
    updateComposer: syncComposer,
    activatePromptOptimization: () => sendController.activateOptimization(),
    rememberDraft: () => {
      draftMap.set(scope, cloneDraft({
        text: prompt.value, skills: selectedSkills, attachments: attachmentsList,
        goalMode: selectedGoal, scheduledAtMs: selectedScheduledAt,
      }));
    },
    simulateRebind: (opts = { expectDraftRestore: true }) => sendController.onRebind(opts),
    simulateRestoreDraft: (overrideKey = null) => {
      const key = overrideKey || scope;
      const saved = cloneDraft(draftMap.get(key));
      prompt.value = saved.text || "";
      selectedSkills = (saved.skills || []).map(skill => ({ ...skill }));
      // 通过真实 restoreDraft 清除 awaitingDraftRestore 标记并恢复对应草稿
      sendController.restoreDraft();
    },
    cancelPromptOptimizationsForThread: id => optStateMod.cancelPromptOptimizationsForThread(id),
    clearPromptOptimizations: opts => optStateMod.clearPromptOptimizations(opts),
  };

  return h;
}

test("输入区菜单按定时发送、压缩、目标、文件和文件夹、图片排序，附件入口直接调用选择窗口", async () => {
  const h = await createIndependentPromptOptimizationHarness("codex");
  const c = h.context;
  const selected = [];
  c.session.capabilities.localFileInput = true;
  c.composerLocalInputsSupported = () => true;
  c.composerCanAddLocalInputs = () => true;
  c.chooseComposerLocalInputs = (...args) => selected.push(args);
  c.updateComposer();
  assert.deepEqual(Array.from(h.add.menuOptions, option => option.label), ["压缩", "目标", "文件和文件夹", "图片"]);
  const files = h.add.menuOptions.find(option => option.value === "files");
  assert.equal(files.disabled, false);
  assert.equal(files.submenu, undefined);
  files.action();
  assert.deepEqual(selected, [[]]);
  c.session.capabilities.localFileInput = false;
  c.updateComposer();
  assert.equal(h.add.menuOptions.find(option => option.value === "files").disabled, true, "旧服务不能把附件静默丢弃");
  c.composerLocalInputsSupported = () => false;
  c.updateComposer();
  assert.deepEqual(Array.from(h.add.menuOptions, option => option.label), ["压缩", "目标", "图片"]);

  Object.assign(c, {
    scheduledMessagesSupported: () => true,
    creating: false,
    selectedGoal: null,
    editingMessage: null,
    editingQueuedMessage: null,
    selectedId: "thread-a",
    connected: true,
    threadReadOnly: () => false,
    openScheduledMessagePicker() {},
    scheduledTimeLabel: () => "今天 23:00",
  });
  c.updateComposer();
  assert.deepEqual(Array.from(h.add.menuOptions, option => option.label), ["定时发送", "压缩", "目标", "图片"]);
  assert.equal(h.add.menuOptions[0].disabled, false);
  c.selectedGoal = "goal";
  c.updateComposer();
  assert.equal(h.add.menuOptions[0].disabled, true, "目标模式不支持定时发送");
});

test("Antigravity 左侧 + 菜单按会话压缩能力显示“压缩”，与 / 菜单保持一致并在子智能体/旧服务隐藏", async () => {
  const h = await createIndependentPromptOptimizationHarness("antigravity");
  const c = h.context;
  const compacted = [];
  Object.assign(c, {
    isAntigravity: () => true,
    antigravityCommandSupported: name => name === "goal",
    scheduledMessagesSupported: () => true,
    creating: false,
    selectedGoal: null,
    editingMessage: null,
    editingQueuedMessage: null,
    selectedId: "antigravity-thread-1",
    connected: true,
    threadReadOnly: () => false,
    openScheduledMessagePicker() {},
    scheduledTimeLabel: () => "今天 23:00",
    composerLocalInputsSupported: () => true,
    composerCanAddLocalInputs: () => true,
    chooseComposerLocalInputs() {},
    compactCommandAvailable: () => !c.creating && c.thread?.capabilities?.compact !== false,
    compactContext: () => compacted.push(c.selectedId),
    thread: { id: "antigravity-thread-1", backend: "antigravity", capabilities: { compact: true } },
  });
  c.session.capabilities.localFileInput = true;
  c.updateComposer();
  assert.deepEqual(Array.from(h.add.menuOptions, option => option.label), ["定时发送", "压缩", "目标", "文件和文件夹", "图片"]);
  const compact = h.add.menuOptions.find(option => option.value === "compact");
  assert.equal(compact.disabled, false);
  compact.action();
  assert.deepEqual(compacted, ["antigravity-thread-1"]);

  c.thread = { id: "antigravity-agent-1__child", backend: "antigravity", viewKind: "subagent", capabilities: { compact: false } };
  c.updateComposer();
  assert.equal(h.add.menuOptions.some(option => option.value === "compact"), false);

  c.creating = true;
  c.selectedId = null;
  c.thread = null;
  c.updateComposer();
  const creatingCompact = h.add.menuOptions.find(option => option.value === "compact");
  assert.ok(creatingCompact);
  assert.equal(creatingCompact.disabled, true);
});

test("新建会话时 Claude 与 Codex/AGY 在 + 与 / 菜单均稳定展示禁用态“压缩”，仅目录明确 compact:false 时隐藏", async () => {
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  const mainState = { creating: true, selectedId: null, thread: null };
  let modelDefaults = { nativeCapabilities: null };
  await withHarnessMocks(
    {
      "core/pane-registry.js": createPaneRegistryMock(mainState).mock,
      "features/composer/model-catalog.js": {
        modelForId: () => null,
        modelIdentityMatches: () => false,
        modelContext: () => ({}),
        modelContextKey: () => "claude:wsl:test",
        syncBackendModels: () => {},
        readModelCatalogForInstance: () => null,
        claudePendingSetting: () => null,
        rememberRemoteFastPreference: () => {},
        reconcileRemoteFastPreference: () => {},
      },
    },
    async loader => {
      const [optStateMod, capMod] = await Promise.all([
        loader.importModule("features/composer/options-state.js"),
        loader.importModule("features/session/action-capabilities.js"),
      ]);
      optStateMod.setModelsScope("claude:wsl:test");
      optStateMod.setModelDefaults({ nativeCapabilities: null });
      assert.equal(capMod.claudeCompactMenuVisible(), true);
      optStateMod.setModelDefaults({ nativeCapabilities: { compact: true, goal: true } });
      assert.equal(capMod.claudeCompactMenuVisible(), true);
      optStateMod.setModelDefaults({ nativeCapabilities: { compact: false, goal: true } });
      assert.equal(capMod.claudeCompactMenuVisible(), false, "实例目录明确不支持压缩时应隐藏");

      mainState.creating = false;
      mainState.selectedId = "claude-1";
      mainState.thread = { id: "claude-1", backend: "claude", capabilities: { queue: false, compact: true } };
      optStateMod.setModelDefaults({ nativeCapabilities: { compact: true, goal: true } });
      assert.equal(capMod.claudeCompactMenuVisible(), false);
      mainState.thread.capabilities.queue = true;
      assert.equal(capMod.claudeCompactMenuVisible(), true);
    },
    { globals: { document: doc, window: win, location: win.location } },
  );

  const h = await createIndependentPromptOptimizationHarness("claude");
  const c = h.context;
  Object.assign(c, {
    creating: true,
    selectedId: null,
    thread: null,
    claudeCommandSupported: () => false,
    claudeCompactMenuVisible: () => true,
    compactCommandAvailable: () => false,
  });
  c.updateComposer();
  const compact = h.add.menuOptions.find(option => option.value === "compact");
  assert.ok(compact, "Claude 新建页 + 菜单应稳定展示压缩占位");
  assert.equal(compact.disabled, true);
});

test("AGY 进入新建/未探测历史会话或打开 + 菜单时主动探测命令目录，避免须先输入 / 才显示目标", async () => {
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  const loaded = [];
  const mainState = { creating: true, selectedId: null, thread: null, selectionVersion: 1 };
  let skillCatalogMod = null;

  await withHarnessMocks(
    {
      "core/pane-registry.js": createPaneRegistryMock(mainState).mock,
      "features/api.js": createApiMock(async (_path, payload) => {
        loaded.push(payload);
        return {
          ok: true,
          backend: "antigravity",
          instanceId: payload?.instanceId || "antigravity:local",
          cwd: "/proj-a",
          data: [],
          nativeCapabilities: { goal: true, fork: true, forkHistory: true, side: true },
        };
      }),
      "features/session/capabilities.js": createCapabilitiesMock({
        isAntigravity: () => true,
        isClaude: () => false,
        isCodex: () => false,
        privateInputScope: s => s?.device?.id || null,
        threadReadOnly: () => false,
      }),
      "features/session/instances.js": createInstancesMock({
        conversationInstanceId: () => "antigravity:local",
        activeInstanceId: () => "antigravity:local",
      }),
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
    },
    async loader => {
      const [stateMod, actionsReg, creationStateMod, catalogMod, skillsMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("core/actions.js"),
        loader.importModule("features/composer/creation-state.js"),
        loader.importModule("features/composer/skill-catalog.js"),
        loader.importModule("features/composer/skills.js"),
      ]);
      actionsReg.registerActions({ updateComposer: () => {}, scheduleMessages: () => {} });
      skillCatalogMod = catalogMod;
      registerCleanup(() => skillCatalogMod?.stopCatalogRefresh?.());

      stateMod.setSession({ device: { id: "dev-1", createdAtMs: 1 }, readOnly: false });
      stateMod.setConnected(true);
      creationStateMod.assignCreationBackend("antigravity");
      creationStateMod.setCreationInstanceId("antigravity:local");
      creationStateMod.setCreationProject("proj-a");

      // 1) 新建页冷启动：首次触发加载，不要求先输入 /。
      skillsMod.ensureAntigravityCommandCatalog();
      await settle(2);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].projectId, "proj-a");

      const scopeKey = [...catalogMod.skillCatalogs.keys()][0];
      assert.ok(scopeKey, "首次探测后应在 skillCatalogs 写入对应作用域键");
      const savedRecord = catalogMod.skillCatalogs.get(scopeKey);
      catalogMod.skillCatalogs.clear();

      // 2) 在途去重：同作用域请求未结束时不重复发起。
      catalogMod.skillCatalogRequests.set(scopeKey, Promise.resolve());
      skillsMod.ensureAntigravityCommandCatalog({ interactive: true });
      await settle(2);
      assert.equal(loaded.length, 1);
      catalogMod.skillCatalogRequests.clear();

      // 3) 失败退避期：后台自动探测尊重退避，用户主动点开 + 菜单（interactive: true）立即重试。
      catalogMod.skillCatalogRetryAt.set(scopeKey, Date.now() + 60_000);
      skillsMod.ensureAntigravityCommandCatalog();
      await settle(2);
      assert.equal(loaded.length, 1);
      skillsMod.ensureAntigravityCommandCatalog({ interactive: true });
      await settle(2);
      assert.equal(loaded.length, 2);
      catalogMod.skillCatalogRetryAt.clear();

      // 4) 缓存可用（且四项原生能力完整）时直接复用缓存，不再发网络请求。
      catalogMod.skillCatalogs.set(scopeKey, savedRecord);
      skillsMod.ensureAntigravityCommandCatalog();
      await settle(2);
      assert.equal(loaded.length, 2);
      catalogMod.skillCatalogs.clear();

      // 5) 已有会话已明确 nativeCapabilities.goal、fork、forkHistory 与 side（true/false）时直接跳过，不重复探测。
      mainState.creating = false;
      mainState.selectedId = "antigravity-t1";
      mainState.thread = {
        id: "antigravity-t1",
        backend: "antigravity",
        instanceId: "antigravity:local",
        projectId: "proj-a",
        nativeCapabilities: { goal: true, fork: true, forkHistory: true, side: true },
      };
      skillsMod.ensureAntigravityCommandCatalog({ interactive: true });
      await settle(2);
      assert.equal(loaded.length, 2);

      // 6) 已有会话尚未探测（goal 为 null）时触发探测。
      mainState.thread = {
        id: "antigravity-t1",
        backend: "antigravity",
        instanceId: "antigravity:local",
        projectId: "proj-a",
        nativeCapabilities: { goal: null },
      };
      skillsMod.ensureAntigravityCommandCatalog();
      await settle(2);
      assert.equal(loaded.length, 3);
      catalogMod.stopCatalogRefresh();
    },
    { globals: { document: doc, window: win, location: win.location, localStorage: createMemoryStorage() } },
  );

  // 真实执行 shell.js、session-menu-controller.js、new-chat.js 与 history.js 校验 Antigravity 动态探测接线
  {
    const ensureCalls = [];
    const ensureStub = opts => { ensureCalls.push(opts || {}); };
    const fakeCreateSessionComposer = function fakeCreateSessionComposer() {};
    let capturedPanelOpts = null;
    let capturedHistoryCbArg = null;
    const sDoc = createMockDocument();
    const sWin = createMockWindow(sDoc);
    const domBySel = new Map();
    const getSel = sel => {
      if (!domBySel.has(sel)) {
        const el = sDoc.createElement("div");
        el.id = sel.replace(/^#/, "");
        domBySel.set(sel, el);
      }
      return domBySel.get(sel);
    };
    const appNode = sDoc.createElement("div");
    await withHarnessMocks(
      {
        "ui/dom.js": { $: sel => getSel(sel), element: (t, c, tx) => new FakeDomNode(t, c, tx, sDoc), button: (tx, lb, cb, c) => Object.assign(new FakeDomNode("button", c, tx, sDoc), { onclick: cb }) },
        "ui/popup.js": createPopupMock(),
        "ui/dialog.js": createDialogMock(sDoc),
        "ui/notice.js": createNoticeMock(),
        "ui/clipboard.js": { ...(await import("../../assets/harness/ui/clipboard.js")), copyText: async () => true },
        "ui/input.js": createInputMock(sDoc),
        "ui/select.js": { ...(await import("../../assets/harness/ui/select.js")), setSelectOptions() {} },
        "ui/motion.js": { ...(await import("../../assets/harness/ui/motion.js")), canAnimateMotion: () => false, waitForMotionEnd: () => null },
        "diagnostics.js": createDiagnosticsMock(),
        "attachments.js": createAttachmentsMock(),
        "channels.js": createChannelsMock(),
        "background-tasks.js": { ...(await import("../../assets/harness/background-tasks.js")), watchTaskList: () => ({ value: () => ({ supported: true, items: [], reason: "" }), dispose() {}, observe() {} }) },
        "features/main-navigation.js": { mainNavigationItems: [], isElvesClient: () => true, showConversationPage: () => true, disposeMainNavigation() {}, mountMainNavigation() {} },
        "features/api.js": {
          ...createApiMock(),
          promoteReadPriority() {},
          readTurnIndex: async () => ({}),
          readTurnsAround: async () => ({}),
          hydrateToolOutput: async () => ({}),
        },
        "features/session/lifecycle.js": { disconnect() {}, refreshConnectionFromIndicator() {} },
        "features/session/login.js": { showLogin() {} },
        "features/session/open-in.js": createOpenInMock(sDoc),
        "features/composer/session-composer.js": { createSessionComposer: fakeCreateSessionComposer },
        "features/composer/skills.js": { ensureAntigravityCommandCatalog: ensureStub, syncBackendSkills() {}, syncPaneSkills() {}, scheduleCatalogRefresh() {} },
        "features/conversation/history.js": {
          createMainSessionPanelCallbacks: opts => {
            capturedHistoryCbArg = opts;
            return {};
          },
          loadHistory: async () => {},
          mergeHistoryTurn: () => null,
          reloadThread: async () => {},
          historyPlaceholder: () => null,
          scheduleHistoryLoad() {},
        },
        "features/conversation/conversation-pane.js": {
          createSessionPanel: opts => {
            capturedPanelOpts = opts;
            return new Proxy({
              id: "main", mode: "main", state: { turns: new Map(), selectedId: null, creating: false },
              widthAnchor: { preserve(fn) { fn?.(); }, invalidate() {}, dispose() {} },
              refs: new Proxy({}, { get: () => sDoc.createElement("div") }), elements: { messages: getSel("#messages") },
              dispose() {}, setThread() {},
            }, { get: (t, p) => (p in t ? t[p] : () => {}) });
          },
        },
        "features/session/lazy-session-tools.js": {
          mountLazySessionTools: () => new Proxy({ hasMobileOverlay: () => false }, { get: (t, p) => (p in t ? t[p] : () => {}) }),
        },
        "session-menu.js": { mountSessionMenu: () => new Proxy({}, { get: () => () => {} }) },
        "platform.js": createPlatformMock(),
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(n => [n, async () => {}])));
        const stateMod = await loader.importModule("core/state.js");
        stateMod.setSession({
          transport: "desktop",
          readOnly: false,
          device: { id: "d1", createdAtMs: 1 },
          capabilities: {},
          instances: [
            { id: "codex:local", backend: "codex", ready: true, enabled: true, legacyDefault: true },
            { id: "antigravity:local", backend: "antigravity", ready: true, enabled: true, legacyDefault: true },
          ],
        });
        stateMod.setConnected(true);
        sDoc.querySelector = sel => (sel === "#app" ? appNode : getSel(sel));
        const shellMod = await loader.importModule("features/shell.js");
        shellMod.shell();
        assert.equal(capturedPanelOpts?.mountComposer, fakeCreateSessionComposer, "shell.js 须向主面板接入 createSessionComposer");
        assert.equal(capturedHistoryCbArg?.ensureAntigravityCommandCatalog, ensureStub, "shell.js 须向 createMainSessionPanelCallbacks 注入 ensureAntigravityCommandCatalog");
      },
      {
        globals: {
          document: sDoc, window: sWin, matchMedia: sWin.matchMedia, getComputedStyle: sWin.getComputedStyle,
          requestAnimationFrame: cb => { cb(); return 1; }, cancelAnimationFrame: () => {},
          ResizeObserver: class { observe() {} disconnect() {} }, MutationObserver: class { observe() {} disconnect() {} },
          localStorage: createMemoryStorage(), sessionStorage: createMemoryStorage(),
          location: sWin.location, history: sWin.history,
        },
      }
    );

    // session-menu-controller.js 点击 `+` 按钮触发 interactive 探测 + new-chat.js 切换实例触发探测 + history.js 首读缺能力触发探测
    const mDoc = createMockDocument();
    const mWin = createMockWindow(mDoc);
    const interactiveCalls = [];
    const addBtn = mDoc.createElement("button");
    const prompt = mDoc.createElement("div");
    const menuMainState = {
      creating: true,
      selectedId: null,
      thread: null,
      mainPane: { bumpBinding() {}, setThreadReadState() {}, handleModelsUpdated() {}, state: { historyInitialized: false } },
    };
    await withHarnessMocks(
      {
        "platform.js": createPlatformMock(),
        "attachments.js": createAttachmentsMock(),
        "ui/dom.js": createDomModuleMock(mDoc),
        "ui/icons.js": createIconsMock(mDoc),
        "ui/file-icons.js": { applyWorkspaceFileIcon() {} },
        "ui/notice.js": createNoticeMock(),
        "ui/popup.js": createPopupMock(),
        "core/overlay-coordinator.js": {
          ...(await import("../../assets/harness/core/overlay-coordinator.js")),
          closeOverlaysForOwner() {},
          pathContainsNode: () => false,
          registerOverlay: () => () => {},
        },
        "core/pane-registry.js": {
          ...createPaneRegistryMock(menuMainState).mock,
          readMainComposerState: () => ({
            selectedSkills: [],
            selectedFileMentions: [],
            selectedInlineQuotes: [],
            quotedReferences: [],
            selectedGoal: null,
            selectedScheduledAt: null,
            modelChoiceVersion: 0,
          }),
        },
        "features/api.js": {
          ...createApiMock(),
          promoteReadPriority() {},
          readTurnIndex: async () => ({}),
          readTurnsAround: async () => ({}),
          hydrateToolOutput: async () => ({}),
        },
        "features/composer/prompt-editor.js": createPromptEditorMock(),
        "features/composer/skills.js": {
          ensureAntigravityCommandCatalog: opts => interactiveCalls.push(opts || {}),
          syncPaneSkills() {},
          scheduleCatalogRefresh() {},
        },
        "features/shell-state.js": { ...(await import("../../assets/harness/features/shell-state.js")), sessionTools: null },
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(n => [n, async () => {}])));
        const stateMod = await loader.importModule("core/state.js");
        stateMod.setSession({
          transport: "desktop",
          readOnly: false,
          device: { id: "d1", createdAtMs: 1 },
          capabilities: {},
          instances: [
            { id: "codex:local", backend: "codex", ready: true, enabled: true, legacyDefault: true },
            { id: "antigravity:local", backend: "antigravity", ready: true, enabled: true, legacyDefault: true },
          ],
        });
        stateMod.setConnected(true);
        const [menuMod, newChatMod, historyMod, themeMod] = await Promise.all([
          loader.importModule("features/composer/session-menu-controller.js"),
          loader.importModule("features/composer/new-chat.js"),
          loader.importModule("features/conversation/history.js"),
          loader.importModule("features/appearance/theme.js"),
        ]);
        themeMod.appearance.sessionInstances = { "codex:local": true, "antigravity:local": true };

        // 1) session-menu-controller addBtn.onclick 触发 { interactive: true }
        const ctrl = menuMod.createSessionMenuController({
          pane: { id: "main", primaryMain: true, visible: true, mode: "main", refs: {}, isActiveThread: () => false },
          state: { sending: false, selectedSkills: [], selectedFileMentions: [], selectedGoal: false, selectedScheduledAt: null },
          dom: {
            form: mDoc.createElement("form"), prompt, addBtn, modelBtn: mDoc.createElement("button"),
            modelMenu: mDoc.createElement("div"), skillMenu: mDoc.createElement("div"), skillMenuId: "sm",
            fileMentionMenu: mDoc.createElement("div"), fileMentionMenuId: "fm",
            contextInfoBtn: mDoc.createElement("button"), projectSelect: null,
          },
          capabilities: { writable: true, fixedThread: false },
          attachments: { openFilePicker() {}, canAddLocalInputs: () => false, canAddImages: () => false, openImagePicker() {}, openLocalFilePicker() {} },
          lifecycleAbort: new AbortController(),
          getThreadId: () => "antigravity-1",
          activeThread: () => ({ id: "antigravity-1", backend: "antigravity" }),
          isCreating: () => false,
          getDraftKey: () => "antigravity-1",
          activePaneBackend: () => "antigravity",
          activePaneInstanceId: () => "antigravity:local",
          isReadOnly: () => false,
          isDisposed: () => false,
          hasPendingReceipt: () => false,
          goalComposerReason: () => "",
          rememberDraft() {},
          updateComposer() {},
        });
        addBtn.onclick();
        assert.deepEqual(interactiveCalls.at(-1), { interactive: true }, "点击 + 按钮须触发 ensureAntigravityCommandCatalog({ interactive: true })");
        ctrl.dispose();

        // 2) new-chat.js setCreationBackend 切换 Antigravity 实例触发 ensureAntigravityCommandCatalog()
        const beforeNewChat = interactiveCalls.length;
        newChatMod.setCreationBackend("antigravity:local");
        assert.ok(interactiveCalls.length > beforeNewChat, "new-chat.js 切换实例须触发 ensureAntigravityCommandCatalog()");

        // 3) history.js onThreadReadCommitted 首读缺原生能力字段的 Antigravity 主会话触发 ensureAntigravityCommandCatalog()
        menuMainState.creating = false;
        menuMainState.selectedId = "antigravity-1";
        menuMainState.thread = { id: "antigravity-1", backend: "antigravity", title: "AGY", nativeCapabilities: {} };
        let historyEnsureCount = 0;
        const cbs = historyMod.createMainSessionPanelCallbacks({
          ensureAntigravityCommandCatalog: () => { historyEnsureCount += 1; },
        });
        cbs.onThreadReadCommitted(
          { id: "antigravity-1", backend: "antigravity", title: "AGY", nativeCapabilities: {} },
          { threadId: "antigravity-1", epoch: 1, initialSelection: true }
        );
        assert.equal(historyEnsureCount, 1, "history.js 首读缺能力字段的 Antigravity 会话须触发 ensureAntigravityCommandCatalog()");
      },
      {
        globals: {
          document: mDoc, window: mWin, location: mWin.location, history: mWin.history, matchMedia: mWin.matchMedia,
          EventSource: { OPEN: 1 },
          localStorage: createMemoryStorage(), sessionStorage: createMemoryStorage(),
        },
      }
    );
  }
});

test("Claude 与 Codex 均显示独立提示词优化，不依赖原生连接并保留恢复、附件和写入限制", async () => {
  for (const backend of ["claude", "codex"]) {
    const h = await createIndependentPromptOptimizationHarness(backend);
    const { context, control, prompt } = h;
    const skills = JSON.stringify(context.selectedSkills);
    const images = JSON.stringify(h.attachments);
    assert.equal(control.hidden, false);
    assert.equal(control.disabled, false, "未连接原生服务也可以使用独立优化");
    assert.deepEqual(
      Array.from(h.add.menuOptions, option => option.value || option.label),
      backend === "claude" ? ["images"] : ["compact", "goal", "images"],
    );
    await context.activatePromptOptimization();
    assert.equal(prompt.value, "优化后的需求");
    assert.equal(control.dataset.state, "optimized");
    assert.equal(h.calls.length, 1);
    assert.deepEqual(Object.keys(h.calls[0].payload).sort(), ["input", "recentContext"]);
    assert.deepEqual(h.calls[0].payload.recentContext, { user: "先前需求", assistant: "已有解释" });
    await context.activatePromptOptimization();
    assert.equal(prompt.value, "请整理这段需求");
    assert.equal(h.calls.length, 1, "恢复原文不能再次调用优化服务");
    assert.equal(JSON.stringify(context.selectedSkills), skills);
    assert.equal(JSON.stringify(h.attachments), images);
    for (const lock of ["readOnly", "input", "busy", "stopping", "pending", "capability"]) {
      const blocked = await createIndependentPromptOptimizationHarness(backend);
      if (lock === "input") blocked.prompt.disabled = true;
      else if (lock === "capability") blocked.context.session.capabilities.promptOptimization = false;
      else blocked.context[lock] = lock === "pending" ? {} : true;
      blocked.context.updateComposer();
      assert.equal(blocked.control.hidden, false);
      assert.equal(blocked.control.disabled, true, lock);
      await blocked.context.activatePromptOptimization();
      assert.equal(blocked.calls.length, 0, lock);
    }
  }
});

test("Claude 独立优化取消、继续编辑或切换实例与授权后，迟到结果不能覆盖新草稿，切换草稿仍写回原草稿", async () => {
  for (const change of ["cancel", "edit", "scope", "device", "skills"]) {
    const h = await createIndependentPromptOptimizationHarness();
    const { context, prompt } = h;
    const response = deferred();
    const originalScope = context.scope;
    h.respond = () => response.promise;
    const running = context.activatePromptOptimization();
    assert.equal(h.control.dataset.state, "loading");
    if (change === "cancel") await context.activatePromptOptimization();
    if (change === "edit") prompt.value = "用户继续编辑";
    if (change === "scope") {
      context.scope = "new:project:claude:fixture-b";
      context.selectionVersion++;
      prompt.value = "另一个实例的草稿";
    }
    if (change === "device") {
      context.session.device = { id: "device-b" };
      prompt.value = "新授权的草稿";
    }
    if (change === "skills") context.selectedSkills.push({ name: "new-skill", path: "/fixtures/new-skill" });
    context.updateComposer();
    const currentText = prompt.value;
    const currentImages = JSON.stringify(h.attachments);
    response.resolve({ state: "completed", result: { state: "completed", text: "优化后的原草稿" } });
    await running;
    assert.equal(prompt.value, currentText, change);
    assert.equal(JSON.stringify(h.attachments), currentImages);
    assert.equal(h.calls.filter(call => call.path === "/api/action/optimizePrompt").length, 1);
    assert.equal(
      h.calls.filter(call => call.path === "/api/action/cancelPromptOptimize").length,
      (change === "device" || change === "scope") ? 0 : 1,
      change === "scope" ? "切换草稿/实例不应取消原草稿的优化任务" : "新授权不能取消旧设备的请求",
    );
    if (change === "scope") {
      assert.equal(h.draftMap.get(originalScope)?.text, "优化后的原草稿", "切离后原草稿的后台记录应正常替换为优化结果");
    }
  }
  const failed = await createIndependentPromptOptimizationHarness();
  failed.respond = async () => ({ state: "completed", result: { state: "failed", message: "优化配置不可用" } });
  await failed.context.activatePromptOptimization();
  assert.equal(failed.prompt.value, "请整理这段需求");
  assert.equal(failed.notices.at(-1).error, true);
  assert.equal(failed.control.hidden, false);
  assert.equal(failed.control.disabled, false);
});

test("提示词优化跨会话替换回归：切走后台完成、切回前完成、重绑中间态、并发优化、排队编辑与删除/换授权清理", async () => {
  // 1) 会话 A 触发优化 -> 切到会话 B -> 后台完成 -> B 不受影响 -> 切回 A 已有优化正文且保留“恢复原提示词”与原 Skill 偏移
  {
    const h = await createIndependentPromptOptimizationHarness("codex");
    const { context, prompt, control } = h;
    context.scope = "thread-a";
    prompt.value = "这是一段很长的原始提示词草稿";
    context.selectedSkills = [{ name: "fixture-skill", path: "/fixtures/skill", _offset: 14 }];
    const respA = deferred();
    h.respond = () => respA.promise;

    const taskA = context.activatePromptOptimization();
    assert.equal(control.dataset.state, "loading");

    context.rememberDraft();
    context.scope = "thread-b";
    context.selectionVersion++;
    context.simulateRebind();
    context.updateComposer();
    context.simulateRestoreDraft("thread-b");
    prompt.value = "会话 B 正在写的消息";
    context.rememberDraft();
    context.updateComposer();
    assert.equal(control.dataset.state, "idle", "会话 B 按钮应独立为 idle");
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 0, "切会话绝不能取消原优化");

    respA.resolve({ state: "completed", result: { state: "completed", text: "精简优化稿", totalTokens: 88 } });
    await taskA;
    assert.equal(prompt.value, "会话 B 正在写的消息", "后台完成绝不能覆盖当前会话 B 的输入框");
    assert.equal(h.draftMap.get("thread-a")?.text, "精简优化稿", "后台原会话草稿应已替换为优化结果");
    assert.equal(h.draftMap.get("thread-a")?.skills?.[0]?._offset, 5, "后台写回后 Skill 偏移应钳位到新正文长度");

    context.rememberDraft();
    context.scope = "thread-a";
    context.selectionVersion++;
    context.simulateRebind();
    context.updateComposer();
    context.simulateRestoreDraft("thread-a");
    context.updateComposer();
    assert.equal(prompt.value, "精简优化稿");
    assert.equal(control.dataset.state, "optimized", "切回会话 A 后应保留淡绿色恢复原提示词状态");

    await context.activatePromptOptimization();
    assert.equal(prompt.value, "这是一段很长的原始提示词草稿");
    assert.equal(context.selectedSkills[0]._offset, 14, "恢复原文时应还原原始 Skill 偏移");
    assert.equal(control.dataset.state, "idle");
  }

  // 2) 会话 A 触发优化 -> 切到 B -> 在完成前切回 A（bindingEpoch 递增 + 经历 rebind 中间帧）-> 完成后直接替换 A 前景编辑器
  {
    const h = await createIndependentPromptOptimizationHarness("claude");
    const { context, prompt, control } = h;
    context.scope = "thread-a";
    prompt.value = "待优化 A";
    const respA = deferred();
    h.respond = () => respA.promise;

    const taskA = context.activatePromptOptimization();
    context.rememberDraft();
    context.scope = "thread-b";
    context.selectionVersion++;
    context.simulateRebind();
    context.simulateRestoreDraft("thread-b");
    prompt.value = "会话 B 文本";
    context.rememberDraft();
    context.updateComposer();

    context.scope = "thread-a";
    context.selectionVersion++;
    context.simulateRebind();
    context.updateComposer();
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 0,
      "rebind 后 restoreDraft 前的中间帧不得把旧会话残留文本误判为用户改稿而取消优化");
    context.simulateRestoreDraft("thread-a");
    context.updateComposer();
    assert.equal(control.dataset.state, "loading", "切回仍在优化中的会话 A 应继续显示 loading");

    respA.resolve({ state: "completed", result: { state: "completed", text: "A 前景优化结果", totalTokens: 42 } });
    await taskA;
    assert.equal(prompt.value, "A 前景优化结果", "切回后即使 bindingEpoch 变更也必须正常替换前景编辑器");
    assert.equal(control.dataset.state, "optimized");
  }

  // 3) 会话 A 与会话 B 并发发起提示词优化，各自互不干扰
  {
    const h = await createIndependentPromptOptimizationHarness("codex");
    const { context, prompt, control } = h;
    const pendingByInput = new Map();
    h.respond = payload => {
      const d = deferred();
      pendingByInput.set(payload.input, d);
      return d.promise;
    };

    context.scope = "thread-a";
    prompt.value = "原文 A";
    const taskA = context.activatePromptOptimization();

    context.rememberDraft();
    context.scope = "thread-b";
    context.selectionVersion++;
    context.simulateRebind();
    context.simulateRestoreDraft("thread-b");
    prompt.value = "原文 B";
    context.updateComposer();
    const taskB = context.activatePromptOptimization();
    assert.equal(control.dataset.state, "loading");

    pendingByInput.get("原文 A").resolve({ state: "completed", result: { state: "completed", text: "优化 A" } });
    await taskA;
    assert.equal(h.draftMap.get("thread-a")?.text, "优化 A");
    assert.equal(prompt.value, "原文 B", "A 完成不得影响正在优化中的 B");
    assert.equal(control.dataset.state, "loading");

    pendingByInput.get("原文 B").resolve({ state: "completed", result: { state: "completed", text: "优化 B" } });
    await taskB;
    assert.equal(prompt.value, "优化 B");
    assert.equal(control.dataset.state, "optimized");
  }

  // 4) 排队消息编辑中触发优化 -> 切到其他会话 -> 后台完成写回 queuedEdits 并落盘 sessionStorage/IDB
  {
    const h = await createIndependentPromptOptimizationHarness("codex");
    const { context, prompt } = h;
    context.scope = "thread-q";
    const edit = {
      threadId: "thread-q",
      editId: "qedit-1",
      deviceId: "device-a",
      state: "editing",
      text: "排队原稿",
      skills: [{ name: "fixture-skill", path: "/fixtures/skill", _offset: 4 }],
    };
    context.queuedEdits.set("thread-q", edit);
    context.editingQueuedMessage = edit;
    prompt.value = "排队原稿";
    context.selectedSkills = [{ name: "fixture-skill", path: "/fixtures/skill", _offset: 4 }];
    h.draftMap.set("thread-q", { text: "普通草稿不应被覆盖", skills: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null });
    const respQ = deferred();
    h.respond = () => respQ.promise;

    const taskQ = context.activatePromptOptimization();
    context.editingQueuedMessage = null;
    context.scope = "thread-other";
    context.selectionVersion++;
    context.simulateRebind();
    context.simulateRestoreDraft("thread-other");
    prompt.value = "其他会话草稿";
    context.updateComposer();

    respQ.resolve({ state: "completed", result: { state: "completed", text: "优化后的排队消息" } });
    await taskQ;
    assert.equal(edit.text, "优化后的排队消息", "排队编辑优化完成后应写回对应 queuedEdit 记录");
    assert.equal(h.draftMap.get("thread-q")?.text, "普通草稿不应被覆盖", "排队编辑优化不得覆盖普通草稿");
    assert.equal(prompt.value, "其他会话草稿");
    assert.ok(h.queuedEditPersistCalls.includes("session") && h.queuedEditPersistCalls.includes("idb:qedit-1"),
      "后台排队编辑更新后应持久化到 sessionStorage 与 IndexedDB");
  }

  // 5) 删除后台会话取消在途优化并通知服务端；切换授权仅本地丢弃不发取消请求
  {
    const h = await createIndependentPromptOptimizationHarness("codex");
    const { context, prompt } = h;
    context.scope = "thread-del";
    prompt.value = "待删会话草稿";
    const respDel = deferred();
    h.respond = () => respDel.promise;
    const taskDel = context.activatePromptOptimization();

    context.rememberDraft();
    context.scope = "thread-keep";
    context.selectionVersion++;
    context.simulateRebind();
    context.simulateRestoreDraft("thread-keep");
    context.updateComposer();

    context.cancelPromptOptimizationsForThread("thread-del");
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 1,
      "删除后台会话应主动取消该会话的在途优化");
    respDel.resolve({ state: "completed", result: { state: "completed", text: "不应写回" } });
    await taskDel;
    assert.equal(h.draftMap.get("thread-del")?.text, "待删会话草稿");

    context.scope = "thread-auth";
    prompt.value = "旧授权草稿";
    const respAuth = deferred();
    h.respond = () => respAuth.promise;
    const taskAuth = context.activatePromptOptimization();
    const cancelCountBefore = h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length;
    context.clearPromptOptimizations({ notifyServer: false });
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, cancelCountBefore,
      "切换授权清理不得携带新凭据发送 cancelPromptOptimize");
    respAuth.resolve({ state: "completed", result: { state: "completed", text: "旧授权结果" } });
    await taskAuth;
    assert.equal(prompt.value, "旧授权草稿");
  }

  // 6) R1 回归（Bug 1）：新建页 startNewChat(proj-B) 先 rebind 再改 creationProject，随后 setConnection->updateComposer 早于 restoreDraft，不得误取消 proj-B 优化
  {
    const h = await createIndependentPromptOptimizationHarness("codex");
    const { context, prompt, control } = h;
    context.scope = "$new:proj-B";
    prompt.value = "项目 B 的新建草稿";
    const respB = deferred();
    h.respond = () => respB.promise;
    const taskB = context.activatePromptOptimization();
    assert.equal(control.dataset.state, "loading");

    context.rememberDraft();
    context.scope = "$new:proj-A";
    context.selectionVersion++;
    context.simulateRebind({ expectDraftRestore: true });
    context.simulateRestoreDraft("$new:proj-A");
    prompt.value = "项目 A 的草稿";
    context.rememberDraft();
    context.updateComposer();

    context.selectionVersion++;
    context.simulateRebind({ expectDraftRestore: true });
    context.scope = "$new:proj-B";
    context.updateComposer();
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 0,
      "startNewChat 先 rebind 后改项目时，中间帧 updateComposer 不得误取消目标项目的新建草稿优化");
    context.simulateRestoreDraft("$new:proj-B");
    context.updateComposer();
    assert.equal(control.dataset.state, "loading");
    respB.resolve({ state: "completed", result: { state: "completed", text: "项目 B 优化结果" } });
    await taskB;
    assert.equal(prompt.value, "项目 B 优化结果");
    assert.equal(control.dataset.state, "optimized");
  }

  // 7) R1 回归（Bug 2）：排队编辑期间触发同会话 selectThread(id, { force: true })，先清 editingQueuedMessage 再同键 rebind，不得误取消普通草稿优化
  {
    const h = await createIndependentPromptOptimizationHarness("codex");
    const { context, prompt, control } = h;
    context.scope = "thread-force";
    prompt.value = "普通草稿待优化";
    const respPlain = deferred();
    h.respond = () => respPlain.promise;
    const taskPlain = context.activatePromptOptimization();
    assert.equal(control.dataset.state, "loading");

    context.rememberDraft();
    const qEdit = { threadId: "thread-force", editId: "qe-force", deviceId: "device-a", state: "editing", text: "排队消息正文", skills: [] };
    context.queuedEdits.set("thread-force", qEdit);
    context.editingQueuedMessage = qEdit;
    prompt.value = "排队消息正文";
    context.updateComposer();

    context.editingQueuedMessage = null;
    context.selectionVersion++;
    context.simulateRebind({ expectDraftRestore: true });
    context.updateComposer();
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 0,
      "排队编辑中同会话 force 重载不得误取消该会话普通草稿的在途优化");
    context.simulateRestoreDraft("thread-force");
    context.editingQueuedMessage = qEdit;
    prompt.value = qEdit.text;
    context.updateComposer();

    respPlain.resolve({ state: "completed", result: { state: "completed", text: "普通草稿已优化" } });
    await taskPlain;
    assert.equal(h.draftMap.get("thread-force")?.text, "普通草稿已优化");
    assert.equal(prompt.value, "排队消息正文");
  }

  // 8) 非切草稿的 bumpBinding({ resetToken: false })（如 disconnect）不置 awaitingDraftRestore，后续真实改稿仍能正常取消优化
  {
    const h = await createIndependentPromptOptimizationHarness("codex");
    const { context, prompt } = h;
    context.scope = "thread-disc";
    prompt.value = "断线前草稿";
    const respD = deferred();
    h.respond = () => respD.promise;
    const taskD = context.activatePromptOptimization();
    context.selectionVersion++;
    context.simulateRebind({ expectDraftRestore: false });
    prompt.value = "用户真实修改了草稿";
    context.updateComposer();
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 1,
      "resetToken:false 的 bumpBinding 后用户真实编辑仍须取消在途优化");
    respD.resolve({ state: "completed", result: { state: "completed", text: "迟到结果" } });
    await taskD;
    assert.equal(prompt.value, "用户真实修改了草稿");
  }

  // 9) R2 回归：主/侧双面板同会话共存（隐藏陈旧侧边标签不得自取消主面板优化；侧边发起后切到隐藏标签仍静默同步其 DOM 并在切回后显示优化态）
  {
    const h = await createIndependentPromptOptimizationHarness("codex");
    const { context, prompt, control } = h;
    const optState = {
      hosts: context.promptOptimizationHosts,
      map: context.promptOptimizations,
    };
    assert.ok(optState.hosts && optState.map);
    context.scope = "side-shared-1";
    prompt.value = "主面板新草稿";
    let staleSideVisible = false;
    let staleSideText = "侧边残留旧草稿";
    let staleSideSyncs = 0;
    const staleSideHost = {
      matchesScope: (scopeKey, { requireVisible = false } = {}) => (!requireVisible || staleSideVisible)
        && scopeKey === JSON.stringify(["scope:device-a", "side-shared-1", null]),
      isPaneVisible: () => staleSideVisible,
      isVisible: () => staleSideVisible,
      readSnapshot: () => ({ text: staleSideText, skills: [], blocked: false }),
      writeOptimizationContent: nextText => { staleSideText = nextText; return ""; },
      afterOptimizationApplied: () => {},
      syncButton: () => { staleSideSyncs++; },
    };
    optState.hosts.add(staleSideHost);

    const respS = deferred();
    h.respond = () => respS.promise;
    const taskS = context.activatePromptOptimization();
    assert.equal(control.dataset.state, "loading", "隐藏陈旧侧边面板不得导致主面板优化瞬间自取消");
    assert.equal(staleSideSyncs, 0, "隐藏面板不应被 syncOptimizationHosts 触发被动重算");
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 0);

    staleSideVisible = true;
    respS.resolve({ state: "completed", result: { state: "completed", text: "主面板优化完成稿", totalTokens: 20 } });
    await taskS;
    assert.equal(prompt.value, "主面板优化完成稿", "主面板应正常替换为优化结果");
    assert.equal(staleSideText, "侧边残留旧草稿", "未同步的陈旧侧边面板不得被意外覆写");
    assert.equal(control.dataset.state, "optimized");
    optState.hosts.delete(staleSideHost);

    context.scope = "side-hidden-2";
    prompt.value = "侧边原稿";
    let focusCount = 0;
    const origPane = context.testPane;
    context.testFocusHook = () => { focusCount++; };
    const respH = deferred();
    h.respond = () => respH.promise;
    const taskH = context.activatePromptOptimization();
    assert.equal(control.dataset.state, "loading");
    origPane.visible = false;
    context.updateComposer();
    assert.equal(h.calls.filter(c => c.path === "/api/action/cancelPromptOptimize").length, 0, "隐藏侧边标签不得取消优化");
    respH.resolve({ state: "completed", result: { state: "completed", text: "侧边优化完成稿", totalTokens: 15 } });
    await taskH;
    assert.equal(prompt.value, "侧边优化完成稿", "隐藏但仍保留原草稿 DOM 的侧边面板应在完成时同步更新");
    assert.equal(h.draftMap.get("side-hidden-2")?.text, "侧边优化完成稿");
    assert.equal(focusCount, 0, "隐藏面板更新绝不能抢焦");
    origPane.visible = true;
    context.updateComposer();
    assert.equal(control.dataset.state, "optimized", "切回侧边标签后应立即呈现淡绿色恢复原提示词态");
  }

  // 真实执行 conversation-pane.js、session-send-controller.js、queued-edit.js 与 draft-restore.js 校验重绑与取消/清理闭环
  {
    const doc = createMockDocument();
    const win = createMockWindow(doc);
    const rebindCalls = [];
    const cancelledScopes = [];
    const clearedCalls = [];
    const paneReg = createPaneRegistryMock({ selectedId: "t-1", creating: false, thread: { id: "t-1" } });
    await withHarnessMocks(
      {
        "platform.js": createPlatformMock(),
        "attachments.js": createAttachmentsMock(),
        "channels.js": createChannelsMock(),
        "diagnostics.js": createDiagnosticsMock(),
        "markdown.js": createMarkdownMock(),
        "ui/dom.js": createDomModuleMock(doc),
        "ui/icons.js": createIconsMock(doc),
        "ui/notice.js": createNoticeMock(),
        "ui/popup.js": createPopupMock(),
        "ui/dialog.js": createDialogMock(doc),
        "ui/button.js": createButtonMock(doc),
        "core/pane-registry.js": paneReg.mock,
        "core/stores.js": createStoresMock(),
        "features/api.js": {
          ...createApiMock(),
          promoteReadPriority() {},
          readTurnIndex: async () => ({}),
          readTurnsAround: async () => ({}),
          hydrateToolOutput: async () => ({}),
        },
        "features/composer/prompt-editor.js": createPromptEditorMock(),
        "features/composer/prompt-optimization-state.js": {
          ...(await import("../../assets/harness/features/composer/prompt-optimization-state.js")),
          cancelPromptOptimizationForScope: (scopeKey, opts) => { cancelledScopes.push({ scopeKey, opts }); },
          clearPromptOptimizations: opts => { clearedCalls.push(opts); },
        },
        "features/shell-state.js": { ...(await import("../../assets/harness/features/shell-state.js")), sessionTools: null },
      },
      async loader => {
        const actionsMod = await loader.importModule("core/actions.js");
        actionsMod.registerActions(Object.fromEntries(actionsMod.ACTION_NAMES.map(n => [n, async () => {}])));
        const stateMod = await loader.importModule("core/state.js");
        stateMod.setSession({ transport: "desktop", readOnly: false, device: { id: "dev-rebind", createdAtMs: 1 }, capabilities: {} });
        stateMod.setConnected(true);

        const [paneMod, queuedEditMod, draftRestoreMod, optStateMod, capMod] = await Promise.all([
          loader.importModule("features/conversation/conversation-pane.js"),
          loader.importModule("features/queue/queued-edit.js"),
          loader.importModule("features/composer/draft-restore.js"),
          loader.importModule("features/composer/prompt-optimization-state.js"),
          loader.importModule("features/session/capabilities.js"),
        ]);

        // 1) conversation-pane.js bumpBinding 向 composerController.onRebind 传递 expectDraftRestore（默认随 resetToken !== false）
        const root = doc.createElement("div");
        const messagesEl = doc.createElement("div");
        const scrollBtn = doc.createElement("button");
        doc.body.append(root, messagesEl, scrollBtn);
        const panel = paneMod.createSessionPanel({
          id: "main",
          mode: "main",
          root,
          messages: messagesEl,
          scrollToBottom: scrollBtn,
          mountComposer: () => ({
            onRebind: opts => rebindCalls.push(opts),
            updateComposer() {},
            syncComposerHeight() {},
            closeMenus() {},
            dispose() {},
          }),
        });
        panel.bumpBinding();
        panel.bumpBinding({ resetToken: false });
        assert.deepEqual(rebindCalls, [{ expectDraftRestore: true }, { expectDraftRestore: false }],
          "bumpBinding 必须把 expectDraftRestore 正确透传给 composerController.onRebind");
        panel.dispose();

        // 2) queued-edit.js finishQueuedMessageEdit 取消对应排队编辑作用域的提示词优化
        const editObj = { threadId: "t-queue", editId: "edit-9", pane: null };
        queuedEditMod.finishQueuedMessageEdit(editObj);
        const expectedScope = optStateMod.promptOptimizationScopeKey(capMod.privateInputScope(stateMod.session), "t-queue", "edit-9");
        assert.equal(
          cancelledScopes.some(entry => entry.scopeKey === expectedScope),
          true,
          "finishQueuedMessageEdit 必须取消对应 editId 作用域的提示词优化"
        );

        // 3) draft-restore.js clearPrivateInputs 清理内存提示词优化且 notifyServer: false
        draftRestoreMod.clearPrivateInputs({ persisted: false });
        assert.deepEqual(clearedCalls.at(-1), { notifyServer: false },
          "clearPrivateInputs 必须调用 clearPromptOptimizations({ notifyServer: false })");
      },
      {
        globals: {
          document: doc, window: win, location: win.location, matchMedia: win.matchMedia,
          localStorage: createMemoryStorage(), sessionStorage: createMemoryStorage(),
          ResizeObserver: class { observe() {} disconnect() {} },
          MutationObserver: class { observe() {} disconnect() {} },
        },
      }
    );
  }
});

// ---- 6. Mermaid 渲染根观察与文件预览测试（Tests #40–#43） ----

async function createMermaidRootsHarness({ renderImpl = null } = {}) {
  const observers = [];
  const renderedBlocks = [];
  const doc = createMockDocument();
  const win = createMockWindow(doc);

  class FakeIntersectionObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      this.blocks = new Set();
      this.disconnected = false;
      observers.push(this);
    }
    observe(block) { this.blocks.add(block); }
    unobserve(block) { this.blocks.delete(block); }
    disconnect() { this.disconnected = true; this.blocks.clear(); }
  }

  class FakeDOMParser {
    parseFromString(svgText) {
      const svgNode = new FakeDomNode("svg", "", "", doc);
      svgNode.localName = "svg";
      svgNode.setAttribute("width", "120");
      svgNode.setAttribute("height", "80");
      svgNode.setAttribute("viewBox", "0 0 120 80");
      svgNode._raw = svgText;
      return { documentElement: svgNode };
    }
  }
  class FakeXMLSerializer {
    serializeToString(node) {
      return node?._raw || '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"></svg>';
    }
  }

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      location: win.location,
      IntersectionObserver: FakeIntersectionObserver,
      DOMParser: FakeDOMParser,
      XMLSerializer: FakeXMLSerializer,
      btoa: str => Buffer.from(str, "utf8").toString("base64"),
    },
    mocks: {
      "ui/popup.js": createPopupMock(),
      "vendor/mermaid.esm.js": {
        default: {
          initialize: () => {},
          mermaidAPI: {
            defaultConfig: {},
            reset: () => {},
            render: async (id, source) => {
              if (renderImpl) return renderImpl(id, source);
              return { svg: `<svg width="120" height="80" data-id="${id}"></svg>` };
            },
          },
        },
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const rendererMod = await loader.importModule("markdown-renderer.js");
  const instance = rendererMod.createMarkdownRenderer({
    marked: { parse: s => s, lexer: () => [], use() { return this; } },
    Marked: class Marked { constructor() {} use() { return this; } parse(s) { return s; } lexer() { return []; } },
    Renderer: class Renderer {},
    createDOMPurify: () => ({ addHook() {}, sanitize: s => s }),
  });

  const makeRoot = (name, source = `flowchart TD; ${name} --> B`) => {
    const container = doc.createElement("div");
    container.name = name;
    const block = doc.createElement("div");
    block.className = "mermaid-block";
    block.name = name;
    const header = doc.createElement("div");
    header.className = "code-header";
    const lang = doc.createElement("span");
    lang.textContent = "mermaid";
    const copyBtn = doc.createElement("button");
    copyBtn.className = "copy-code";
    header.append(lang, copyBtn);
    const pre = doc.createElement("pre");
    const code = doc.createElement("code");
    code.textContent = source;
    pre.append(code);
    block.append(header, pre);
    container.append(block);
    container.blocks = [block];
    return container;
  };

  return {
    doc,
    observers,
    renderedBlocks,
    renderer: instance,
    root: makeRoot,
  };
}

test("消息与文件分别观察 Mermaid，打开文件不会取消消息里的离屏图表", async () => {
  const rendered = [];
  const h = await createMermaidRootsHarness({
    renderImpl: async (_id, source) => {
      rendered.push(source);
      return { svg: '<svg width="120" height="80"></svg>' };
    },
  });
  const messages = h.root("message", "flowchart TD; message --> B");
  const files = h.root("file", "flowchart TD; file --> B");
  h.renderer.renderMermaidBlocks(messages);
  h.renderer.renderMermaidBlocks(files);
  assert.equal(h.observers.length, 2);
  assert.equal(h.observers[0].disconnected, false);
  assert.equal(h.observers[0].options.root, messages);
  assert.equal(h.observers[1].options.root, files);

  const doneNames = [];
  for (const observer of h.observers) {
    observer.callback([...observer.blocks].map(target => ({ target, isIntersecting: true })));
  }
  await settle(8);
  for (const block of [...messages.blocks, ...files.blocks]) {
    if (block.classList.contains("mermaid-ready")) doneNames.push(block.name);
  }
  assert.deepEqual(doneNames, ["message", "file"]);
  assert.equal(rendered.length, 2);

  h.renderer.renderMermaidBlocks(messages);
  assert.equal(h.observers.length, 2, "重新扫描复用当前容器的观察器");
});

test("文件关闭、容器移除或主题更新后，旧 Mermaid 任务不能写回新内容", async () => {
  const pendingRenders = new Map();
  const h = await createMermaidRootsHarness({
    renderImpl: (_id, source) => {
      const d = deferred();
      pendingRenders.set(source, d);
      return d.promise;
    },
  });
  const messages = h.root("message", "flowchart TD; msgA --> msgB");
  const files = h.root("file", "flowchart TD; fileA --> fileB");
  h.renderer.renderMermaidBlocks(messages);
  h.renderer.renderMermaidBlocks(files);
  const message = messages.blocks[0];
  const file = files.blocks[0];

  // 启动两个离屏图表的真实渲染任务
  h.observers[0].callback([{ target: message, isIntersecting: true }]);
  h.observers[1].callback([{ target: file, isIntersecting: true }]);
  await settle(2);

  // 关闭文件容器：observer 断开，且延迟完成的旧文件任务不能写回 DOM
  h.renderer.releaseMermaidBlocks(files);
  assert.equal(h.observers[1].disconnected, true);

  // 先解析消息任务（仍有效）再解析已释放的文件任务
  pendingRenders.get("flowchart TD; msgA --> msgB").resolve({ svg: '<svg width="100" height="50"></svg>' });
  await settle(6);
  assert.equal(message.classList.contains("mermaid-ready"), true, "有效消息图表应完成写回");

  if (pendingRenders.has("flowchart TD; fileA --> fileB")) {
    pendingRenders.get("flowchart TD; fileA --> fileB").resolve({ svg: '<svg width="100" height="50"></svg>' });
  }
  await settle(6);
  assert.equal(file.classList.contains("mermaid-ready"), false, "已释放文件容器的旧任务不能写回内容");

  // 主题更新：开启新主题渲染任务后，先前的旧任务不得清除或覆写新主题标识
  const themeSrc = "flowchart TD; themeNode --> B";
  const themeRoot = h.root("theme", themeSrc);
  const themeBlock = themeRoot.blocks[0];
  h.renderer.renderMermaidBlocks(themeRoot);
  h.observers.at(-1).callback([{ target: themeBlock, isIntersecting: true }]);
  await settle(2);
  const oldTask = pendingRenders.get(themeSrc);
  const oldKey = themeBlock.mermaidKey;

  h.doc.documentElement.dataset.theme = "dark";
  h.renderer.renderMermaidBlocks(themeRoot);
  h.observers.at(-1).callback([{ target: themeBlock, isIntersecting: true }]);
  await settle(2);
  const newKey = themeBlock.mermaidKey;
  assert.notEqual(newKey, oldKey);

  // 旧任务完成不得清除新主题标识
  oldTask.resolve({ svg: '<svg width="80" height="40"></svg>' });
  await settle(4);
  assert.equal(themeBlock.mermaidKey, newKey, "旧任务不能清除新主题标识");

  // 容器移除（isConnected = false）：下次任意容器扫描时自动断开离屏容器的 observer
  const fileObsIndex = h.observers.length;
  h.renderer.renderMermaidBlocks(files);
  files.isConnected = false;
  h.renderer.renderMermaidBlocks(messages);
  assert.equal(h.observers[fileObsIndex].disconnected, true);
});

async function createSessionFilesHarness({ requestImpl, renderMermaidBlocksImpl, withStableMessageLayoutImpl } = {}) {
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  const workspace = doc.createElement("div");
  const trigger = doc.createElement("button");
  doc.body.append(workspace, trigger);

  const mutationCallbacks = [];
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      mutationCallbacks.push(this);
    }
    observe() {}
    disconnect() { this.disconnected = true; }
  }

  const timers = new Map();
  let timerSeq = 0;

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      location: win.location,
      history: win.history,
      MutationObserver: FakeMutationObserver,
      requestAnimationFrame: fn => fn(),
      setTimeout: (fn, delay) => {
        const id = ++timerSeq;
        timers.set(id, { fn, delay });
        return id;
      },
      clearTimeout: id => { timers.delete(id); },
    },
    mocks: {
      "channels.js": createChannelsMock({
        requestRemote: async (...args) => requestImpl(...args),
      }),
      "markdown.js": createMarkdownMock({
        markdown: text => `<p>${text}</p>`,
        renderMermaidBlocks: (...args) => renderMermaidBlocksImpl?.(...args),
        withStableMessageLayout: (...args) => (withStableMessageLayoutImpl
          ? withStableMessageLayoutImpl(...args)
          : args[1]?.()),
      }),
      "attachments.js": createAttachmentsMock(),
      "ui/button.js": createButtonMock(doc),
      "ui/input.js": createInputMock(doc),
      "ui/icons.js": createIconsMock(doc),
      "ui/file-icons.js": { applyWorkspaceFileIcon: () => {} },
      "ui/popup.js": createPopupMock(),
      "ui/mobile-screen.js": {
        PANEL_EXIT_RATIO: 0.5,
        PANEL_EXIT_MIN_DURATION_MS: 120,
        MOBILE_SCREEN_ENTER_DURATION_MS: 180,
        MOBILE_SCREEN_EXIT_DURATION_MS: 150,
        MOBILE_SCREEN_DURATION_MS: 180,
        MOBILE_SCREEN_FALLBACK_MS: 300,
        MOBILE_SCREEN_ENTER_FALLBACK_MS: 300,
        MOBILE_SCREEN_VISIBLE_CLASS: "session-tools-visible",
        MOBILE_SCREEN_ROUTE_KEYS: Object.freeze([]),
        clearMobileScreenRoutes: state => ({ ...(state || {}) }),
        stripRelatedReturnToParent: state => ({ ...(state || {}) }),
        acquireWorkspaceInertLock: () => {},
        releaseWorkspaceInertLock: () => {},
        cancelMobileScreenExit: () => {},
        enterMobileScreen: screen => { screen.hidden = false; },
        exitMobileScreen: (screen, opts = {}) => {
          screen.hidden = true;
          const handle = { active: false, cancel() {} };
          opts?.onFinish?.(handle);
          return handle;
        },
        hasTopModalOrPopup: () => false,
        restoreMobileScreenFocus: () => {},
        trapMobileScreenTabFocus: () => {},
        hideMobileScreen: screen => { screen.hidden = true; },
        installScrollShadows: () => ({ update: () => {}, reset: () => {}, dispose: () => {} }),
        showMobileScreen: screen => { screen.hidden = false; },
        isMobileViewport: () => false,
        focusMobileScreenEntry: () => {},
      },
      "file-preview.js": {
        validFileWindow: () => false,
        renderTextWindow: () => {},
        virtualSource: () => {},
        validResource: () => false,
        mountFileMedia: () => () => {},
        validFormat: () => false,
        formatNav: () => {},
        mountPicture: () => () => {},
        renderArchive: () => {},
        renderUnavailableFile: () => {},
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const wrappedRequest = async (endpoint, options, consume) => {
    const payload = typeof options?.body === "string" ? JSON.parse(options.body) : options;
    const data = await requestImpl(endpoint, payload);
    return typeof consume === "function" ? consume(jsonResponse(data, 200)) : data;
  };
  const filesMod = await loader.importModule("session-files.js");
  const controller = filesMod.mountSessionFiles({
    workspace,
    trigger,
    getContext: () => ({ threadId: "thread-1", scopeKey: "scope-1", authorizationKey: "auth-1" }),
    request: wrappedRequest,
  });
  registerCleanup(() => controller.dispose());

  return { doc, workspace, controller, mutationCallbacks, timers };
}

test("文件图表只在当前 Markdown 预览扫描，并使用文件自己的布局事务", async () => {
  const calls = [];
  let capturedBody = null;
  const h = await createSessionFilesHarness({
    requestImpl: async (_path, payload) => {
      if (payload?.path) {
        return {
          ok: true,
          revision: "a".repeat(64),
          kind: "text",
          path: payload.path,
          root: "/project",
          truncated: false,
          text: "# 标题\n\n```mermaid\nflowchart TD; A --> B\n```",
          previewable: true,
          markdown: true,
        };
      }
      return { ok: true, revision: "b".repeat(64), root: "/project", path: "", truncated: false, files: [] };
    },
    renderMermaidBlocksImpl: (root, _onRender, withLayout) => {
      capturedBody = root;
      calls.push(root);
      withLayout?.(() => calls.push("change"));
    },
    withStableMessageLayoutImpl: (root, change) => {
      assert.equal(root, capturedBody);
      calls.push("layout");
      change();
    },
  });

  // 打开 Markdown 文件进入预览态
  await h.controller.openFile("docs/diagram.md");
  calls.length = 0;

  // 主题变化触发真实 MutationObserver -> refreshFileDiagrams()
  assert.ok(h.mutationCallbacks.length >= 1);
  h.mutationCallbacks[0].cb();
  assert.deepEqual(calls, [capturedBody, "layout", "change"]);

  // 1) 切源码模式后不再扫描
  const modeBtn = h.workspace.querySelectorAll("button").find(b => b.getAttribute("aria-label") === "切换源码和预览");
  assert.ok(modeBtn, "应存在源码/预览切换按钮");
  modeBtn.click();
  h.mutationCallbacks[0].cb();
  assert.equal(calls.length, 3, "源码模式不继续渲染图表");

  // 切回预览态再切目录列表，不再扫描
  modeBtn.click();
  calls.length = 0;
  await h.controller.open();
  h.mutationCallbacks[0].cb();
  assert.equal(calls.length, 0, "目录视图不继续渲染图表");

  // 重新打开文件后再 dispose，不再扫描
  await h.controller.openFile("docs/diagram.md");
  calls.length = 0;
  h.controller.dispose();
  h.mutationCallbacks[0].cb();
  assert.equal(calls.length, 0, "已销毁页面不继续渲染图表");
});

test("首次目录尚未返回时可以搜索文件，不把两侧空 root 当成缓存命中", async () => {
  const results = [{ name: "diagram.md", path: "docs/diagram.md", kind: "file" }];
  const searchRequests = [];
  const pendingList = deferred();
  const h = await createSessionFilesHarness({
    requestImpl: async (_path, payload) => {
      if (payload?.query) {
        searchRequests.push(payload);
        return { ok: true, revision: "c".repeat(64), root: "/project", path: "", files: results, truncated: false };
      }
      // 首次目录读取保持挂起，使 listResponse 为 null
      return pendingList.promise;
    },
  });

  // 打开目录（挂起中，listResponse === null）
  void h.controller.open();
  const searchInput = h.workspace.querySelector(".session-tools-file-search");
  assert.ok(searchInput, "应挂载项目文件搜索输入框");
  searchInput.value = "diagram.md";
  searchInput.dispatchEvent({ type: "input" });

  // 仅触发 180ms 搜索防抖回调（不误触发 45s 请求超时定时器）
  const debounceTimers = [...h.timers.entries()].filter(([, entry]) => entry.delay === 180);
  assert.ok(debounceTimers.length > 0);
  for (const [id, entry] of debounceTimers) {
    h.timers.delete(id);
    entry.fn();
  }
  await settle(6);

  assert.equal(searchRequests.length, 1);
  assert.equal(searchRequests[0].query, "diagram.md");
  assert.ok(
    h.workspace.textContent.includes("diagram.md"),
    "首次目录尚未返回时搜索结果应正常渲染",
  );
  pendingList.resolve({ ok: true, revision: "d".repeat(64), root: "/project", path: "", truncated: false, files: [] });
});

// ---- 7. 发送展示缓存 & 延迟重载事件同步测试（Tests #44–#45） ----

test("显式历史回退后迟到成功回执不能复活旧输入，新消息仍可正常确认", async () => {
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  await withHarnessMocks(
    {
      "core/pane-registry.js": createPaneRegistryMock({ selectedId: "main", turns: new Map() }).mock,
      "features/session/capabilities.js": createCapabilitiesMock({ privateInputScope: () => "scope" }),
    },
    async loader => {
      const [stateMod, sentMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("features/queue/sent-display.js"),
      ]);
      stateMod.setSession({ device: { id: "device" } });

      const old = { threadId: "main", clientUserMessageId: "old-client", prompt: "旧问题" };
      const result = { ok: true, threadId: "main", clientUserMessageId: "old-client", deliveryState: "accepted" };
      assert.equal(sentMod.confirmSendDisplay(old, result), true);
      sentMod.clearSentMessageDisplays("main", { retire: true });
      assert.equal(sentMod.confirmSendDisplay(old, result), false);
      assert.equal(sentMod.sentMessageDisplays.size, 0);

      const next = { threadId: "main", clientUserMessageId: "new-client", prompt: "新问题" };
      const nextResult = { ...result, clientUserMessageId: "new-client" };
      assert.equal(sentMod.confirmSendDisplay(next, nextResult), true);
      sentMod.clearSentMessageDisplays("main");
      assert.equal(sentMod.confirmSendDisplay(next, nextResult), true, "普通展示缓存清理不撤销有效发送");
    },
    { globals: { document: doc, window: win, location: win.location } },
  );
});

test("详情错误已进入展示队列后再删除会话，也不能覆盖成功提示", async () => {
  for (const retire of [true, false]) {
    const doc = createMockDocument();
    const win = createMockWindow(doc);
    const notices = [];
    const timers = new Map();
    let timerSeq = 0;
    let deletedMain = false;
    const mainState = { selectedId: "main", selectionVersion: 1 };

    await withHarnessMocks(
      {
        "ui/notice.js": createNoticeMock(msg => notices.push(msg)),
        "core/pane-registry.js": createPaneRegistryMock(mainState).mock,
        "features/session/capabilities.js": createCapabilitiesMock({ privateInputScope: () => "scope" }),
        "features/session/connection-state.js": {
          foregroundReadGeneration: 0,
          refreshTimer: null,
          setRefreshTimer: () => {},
          sidebarTimer: null,
          setSidebarTimer: () => {},
        },
        "features/sidebar/deletion-state.js": createDeletionStateMock({ deleted: id => deletedMain && id === "main" }),
      },
      async loader => {
        const [stateMod, actionsReg, syncMod] = await Promise.all([
          loader.importModule("core/state.js"),
          loader.importModule("core/actions.js"),
          loader.importModule("features/conversation/event-sync.js"),
        ]);
        stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 } });
        const failure = Object.assign(new Error("Codex 操作失败：thread not loaded: main"), { code: 409 });
        actionsReg.registerActions({
          reloadThread: () => {
            const promise = Promise.reject(failure);
            if (retire) {
              queueMicrotask(() => {
                deletedMain = true;
                mainState.selectedId = null;
                mainState.selectionVersion++;
              });
            }
            return promise;
          },
          loadSidebar: async () => {},
        });

        syncMod.scheduleReload();
        for (const [id, entry] of [...timers]) {
          timers.delete(id);
          entry.fn();
        }
        await settle(3);
        assert.deepEqual(notices, retire ? [] : [failure.message]);
      },
      {
        globals: {
          document: doc,
          window: win,
          location: win.location,
          setTimeout: (fn, delay) => {
            const id = ++timerSeq;
            timers.set(id, { fn, delay });
            return id;
          },
          clearTimeout: id => timers.delete(id),
        },
      },
    );
  }
});

// ---- 8. 队列可靠回执、暂停/恢复/引导/删除、定时撤回与停止测试（Tests #46–#67） ----

async function createQueuedReceiptHarness({ disk = createMemoryStorage(), refresh = async () => {}, side = null } = {}) {
  const requests = [];
  const notices = [];
  const refreshes = [];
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
  const optimizeBtn = doc.createElement("button");
  const fastBtn = doc.createElement("button");
  const ownershipRetryBtn = doc.createElement("button");
  const ownershipReleaseBtn = doc.createElement("button");
  const permissionsBtn = doc.createElement("button");
  doc.body.append(pendingArea, queuedArea, scheduledArea, goalArea, approvalArea, metricsNode, prompt);
  const win = createMockWindow(doc);
  win.location = new URL(side ? `http://127.0.0.1:45222/side-thread#thread=${side}` : "http://127.0.0.1:45222/");

  let isActiveThreadFn = () => true;
  let recoveryGeneration = 0;
  let recoveryScope = null;
  let recoveryStorePutFn = async () => {};
  let applyWithdrawalFn = async () => {};
  let reloadScheduledFn = async () => {};
  let recoverFailedInputFn = async () => {};
  let confirmActionFn = async () => true;
  let confirmQueuedSteerHook = null;

  const threadObj = {
    id: side || "main",
    queuedMessages: [{ id: "queued-a", text: "原队列正文" }],
  };
  const mainState = {
    creating: false,
    selectedId: side || "main",
    selectionVersion: 1,
    selectionToken: "selected-a",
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
    primaryMain: true,
    visible: true,
    disposed: false,
    capabilities: { allowCreating: true, queuedEdit: true, allowEdit: true, fullGoalControls: true },
    get bindingEpoch() { return mainState.selectionVersion; },
    streamKeyPrefix: "",
    refs: { queuedArea, pendingArea },
    state: mainState,
    isActiveThread: () => isActiveThreadFn(),
    reloadThread: () => { refreshes.push("thread"); return refresh(); },
    reloadQueue: () => { refreshes.push("queue"); return refresh(); },
    scheduleMessages: () => {},
    renderMessages: () => {},
    applyQueueSnapshot: (messages, _edits, snapshot = null, options = {}) => {
      const targetId = options?.threadId || mainState.selectedId;
      if (!mainState.thread || mainState.thread.id !== targetId || !Array.isArray(messages)) {
        return { decision: "ignore", needsReload: false };
      }
      mainState.thread.queuedMessages = messages;
      if (snapshot && typeof snapshot === "object") {
        if ("queueEpoch" in snapshot) mainState.thread.queueEpoch = snapshot.queueEpoch;
        if ("queueRevision" in snapshot) mainState.thread.queueRevision = snapshot.queueRevision;
        if ("queuePaused" in snapshot) mainState.thread.queuePaused = snapshot.queuePaused;
      }
      return { decision: "apply", needsReload: false };
    },
    handleReceiptResult: async receiptEvent => {
      if (!receiptEvent || typeof receiptEvent !== "object") return;
      const id = mainState.selectedId;
      if (receiptEvent.kind === "queue_completed") {
        const res = receiptEvent.result;
        if (mainState.thread?.id === id) {
          const nextMessages = Array.isArray(res?.queuedMessages)
            ? res.queuedMessages
            : (["steerQueued", "removeQueued"].includes(receiptEvent.action) && receiptEvent.payload?.messageId
              ? (mainState.thread.queuedMessages || []).filter(msg => msg?.id !== receiptEvent.payload.messageId)
              : null);
          if (nextMessages) mainPane.applyQueueSnapshot(nextMessages, res?.queuedEdits, res, { threadId: id });
        }
        if (receiptEvent.action === "steerQueued") {
          void mainPane.reloadThread().catch(error => receiptEvent.onRefreshError?.(error));
        } else {
          void mainPane.reloadQueue().catch(error => receiptEvent.onRefreshError?.(error));
          if (receiptEvent.action === "resumeQueued" && !isActiveThreadFn()) {
            refreshes.push("scheduleReload");
          }
        }
      } else if (receiptEvent.kind === "steer_404_confirmed") {
        const res = receiptEvent.result;
        if (mainState.thread?.id === id) {
          const nextMessages = Array.isArray(res?.queuedMessages)
            ? res.queuedMessages
            : (receiptEvent.payload?.messageId
              ? (mainState.thread.queuedMessages || []).filter(msg => msg?.id !== receiptEvent.payload.messageId)
              : null);
          if (nextMessages) mainPane.applyQueueSnapshot(nextMessages, res?.queuedEdits, res, { threadId: id });
        }
      } else if (receiptEvent.kind === "queue_failed" && ["pauseQueued", "resumeQueued"].includes(receiptEvent.action)) {
        void mainPane.reloadQueue().catch(error => receiptEvent.onRefreshError?.(error));
      }
    },
  };
  const paneReg = createPaneRegistryMock(mainState, {
    mainPane,
    refs: { queuedArea, pendingArea },
    composer: { draftSnapshot: () => draft },
  });

  const recoveryStore = {
    activate: async () => {},
    put: (...args) => recoveryStorePutFn(...args),
    remove: async () => {},
  };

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
      "attachments.js": createAttachmentsMock(),
      "diagnostics.js": createDiagnosticsMock(),
      "platform.js": createPlatformMock(),
      "ui/button.js": createButtonMock(doc),
      "ui/dialog.js": createDialogMock(doc, (...args) => confirmActionFn(...args)),
      "ui/dom.js": createDomModuleMock(doc, {
        "#pending-area": pendingArea,
        "#queued-area": queuedArea,
        "#prompt": prompt,
      }),
      "ui/icons.js": createIconsMock(doc),
      "ui/notice.js": createNoticeMock((message, error) => notices.push({ message, error })),
      "ui/popup.js": createPopupMock(),
      "ui/datetime.js": createDatetimeMock(),
      "ui/tooltip.js": createTooltipMock(),
      "core/pane-registry.js": paneReg.mock,
      "core/stores.js": createStoresMock(recoveryStore),
      "core/util.js": { randomId: () => `queue-receipt-${++sequence}` },
      "features/api.js": createApiMock((path, payload, requestId) => {
        const response = deferred();
        requests.push({ path, payload, requestId, ...response });
        return response.promise;
      }),
      "features/composer/draft-restore.js": createDraftRestoreMock({
        clearSubmittedDraft: (...args) => { clearedDrafts.push(args); draft.text = ""; },
        recoverFailedInput: (...args) => recoverFailedInputFn(...args),
      }),
      "features/composer/prompt-editor.js": createPromptEditorMock(),
      "features/composer/scheduled-message.js": createScheduledMessageMock({
        applyScheduledMessageWithdrawal: (...args) => applyWithdrawalFn(...args),
        reloadScheduledMessages: (...args) => reloadScheduledFn(...args),
      }),
      "features/composer/scheduled-state.js": {
        maxScheduledAtMs: now => now + 86_400_000,
        scheduledTimeLabel: () => "",
      },
      "features/composer/send-timing.js": {
        beginSendTiming: () => null,
        observeSendTimingQueue: () => {},
      },
      "features/conversation/event-sync.js": createEventSyncMock({
        scheduleReload: () => { refreshes.push("scheduleReload"); },
      }),
      "features/conversation/fork.js": {
        openForkResult: async () => {},
        validForkResult: () => false,
      },
      "features/goal/status.js": createGoalStatusMock(),
      "features/messages/message-edit.js": createMessageEditMock(),
      "features/queue/queued-edit.js": createQueuedEditMock(),
      "features/queue/queued-edit-recovery.js": { checkQueuedMessageEdit: async () => null },
      "features/session/capabilities.js": createCapabilitiesMock({
        backendConnected: () => stateMod?.getConnected() ?? true,
        isActiveThread: () => isActiveThreadFn(),
      }),
      "features/session/fast-mode.js": {
        computeFastState: () => ({ visible: false, active: false, writing: false }),
        toggleFastMode: async () => {},
      },
      "features/session/instances.js": createInstancesMock(),
      "features/settings/dialog.js": { openSettingsDialog: () => {} },
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
      "features/composer/metrics-view.js": {
        composerMetricsCacheCountdown: () => null,
        composerMetricsCompact: String,
        composerMetricsDetail: () => null,
        composerMetricsHasTurn: () => false,
        composerMetricsNumber: () => false,
        composerMetricsTimingSummary: () => ({ timingData: null, details: [], modelDurationDetail: "" }),
        composerMetricsTurnDuration: () => null,
        composerMetricsTurnTimings: () => null,
        normalizeComposerMetrics: () => null,
      },
      "features/approval/panel.js": {
        fitApprovalArea: () => {},
        renderApprovals: () => {},
        renderClaudeControlNotices: () => {},
      },
      "features/composer/options.js": {
        modelContextKey: () => "",
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const [
    stateMod,
    actionsReg,
    draftsMod,
    pendingStateMod,
    pendingStoreMod,
    pendingMod,
    queueStateMod,
    sentDisplayMod,
    queueMod,
    auxCtrlMod,
    sendCtrlMod,
  ] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/conversation/pending-store.js"),
    loader.importModule("features/conversation/pending.js"),
    loader.importModule("features/queue/state.js"),
    loader.importModule("features/queue/sent-display.js"),
    loader.importModule("features/queue/queue.js"),
    loader.importModule("features/composer/session-aux-controller.js"),
    loader.importModule("features/composer/session-send-controller.js"),
  ]);

  stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, capabilities: {} });
  stateMod.setConnected(true);
  stateMod.setBusy(false);
  stateMod.setStopping(false);

  actionsReg.registerActions({
    mutate: (...args) => pendingMod.mutate(...args),
    applyQueuedSendResult: (...args) => queueMod.applyQueuedSendResult(...args),
    reloadThread: () => mainPane.reloadThread(),
    scheduleMessages: () => {},
    selectThread: async () => {},
    updateComposer: () => {},
    renderMessages: () => {},
    renderQueueArea: () => {},
  });

  // 恢复已持久化的 pending（与生产冷启动一致）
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
    isCreating: () => false,
    getOwnerScope: () => JSON.stringify([stateMod.session?.device?.id, stateMod.session?.device?.createdAtMs]),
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
      if (mainState.thread?.backend) return mainState.thread.backend;
      if (id.startsWith("claude-")) return "claude";
      if (id.startsWith("agy-")) return "antigravity";
      return "codex";
    },
    activePaneInstanceId: () => "",
    getPendingReceipt: () => pendingStateMod.pending,
    canTakeFocus: () => true,
    draftSnapshot: () => draft,
    rememberDraft: () => {},
    restoreDraft: () => {},
    updateComposer: () => {},
  });

  const sendController = sendCtrlMod.createSessionSendController({
    pane: mainPane,
    capabilities: mainPane.capabilities,
    getThreadId: () => mainState.selectedId,
    isCreating: () => false,
    getOwnerScope: () => JSON.stringify([stateMod.session?.device?.id, stateMod.session?.device?.createdAtMs]),
    getDraftKey: () => mainState.selectedId,
    dom: {
      prompt, optimizeBtn, fastBtn, ownershipRetryBtn, ownershipReleaseBtn,
      permissionsBtn, projectSelect: null,
    },
    state: composerState,
    attachments: { isLoading: () => false, snapshot: () => [] },
    isDisposed: () => false,
    isScopeValid: () => true,
    isReadOnly: () => false,
    activeThread: () => mainState.thread,
    activePaneBackend: () => {
      const id = mainState.selectedId || "";
      if (mainState.thread?.backend) return mainState.thread.backend;
      if (id.startsWith("claude-")) return "claude";
      if (id.startsWith("agy-")) return "antigravity";
      return "codex";
    },
    activePaneInstanceId: () => "",
    effectiveModelId: () => "",
    effectiveEffort: () => "",
    canTakeFocus: () => true,
    updateComposer: () => {},
    renderPendingArea: () => auxController.renderPendingArea(),
    loadScheduledMessages: async () => {},
  });

  registerCleanup(() => {
    auxController.dispose();
    sendController.dispose();
  });

  // 通过真实 renderQueueArea 渲染出的按钮/菜单触发 queue.js 私有操作函数
  const triggerQueueAction = (action, threadId = mainState.selectedId, messageId = "queued-a") => {
    const t = mainState.thread;
    const msg = t?.queuedMessages?.find(m => m.id === messageId);
    const prevManualPaused = msg ? msg.manualPaused : undefined;
    const prevCaps = t?.capabilities;
    if (action === "resumeQueued" && msg) {
      msg.manualPaused = true;
    }
    if (action === "steerQueued" && t?.backend === "claude" && t.capabilities?.remoteQueue !== true) {
      t.capabilities = { ...(t.capabilities || {}), queueSendNow: true };
    }
    const renderRoot = doc.createElement("div");
    queueMod.renderQueueArea(renderRoot, null);
    if (action === "resumeQueued" && msg && prevManualPaused !== true) {
      // 还原测试夹具原始属性（按钮回调闭包已经绑定为 resumeQueuedMessage）
      if (prevManualPaused === undefined) delete msg.manualPaused;
      else msg.manualPaused = prevManualPaused;
    }
    if (action === "steerQueued" && t?.backend === "claude" && prevCaps === undefined) {
      delete t.capabilities;
    }
    const row = renderRoot.querySelectorAll(".queued-message").find(r => r.dataset.messageId === messageId)
      || renderRoot.querySelector(".queued-message");
    assert.ok(row, `队列中缺少消息行 ${messageId}`);
    if (action === "steerQueued" || action === "resumeQueued") {
      const btn = row.querySelector(".queued-steer-button");
      assert.ok(btn, `缺少队列操作按钮 (${action})`);
      btn.onclick();
    } else if (action === "pauseQueued") {
      const menuBtn = row.querySelector(".queued-menu-button");
      const opt = menuBtn?.menuOptions?.find(o => o.value === "pause");
      assert.ok(opt, "缺少暂停消息菜单项");
      opt.action();
    } else if (action === "removeQueued") {
      const menuBtn = row.querySelector(".queued-menu-button");
      const opt = menuBtn?.menuOptions?.find(o => o.value === "remove");
      assert.ok(opt, "缺少删除消息菜单项");
      opt.action();
    }
  };

  // 将 pendingArea 渲染的真实 DOM 节点映射为易断言的 banner 结构（同时保留原 DOM）
  const readPendingBanners = () => {
    auxController.renderPendingArea();
    const banners = pendingArea.querySelectorAll(".pending-banner");
    return banners.map(box => ({
      text: box.ownText || box.textContent,
      children: box.querySelectorAll("button").map(btn => ({
        label: btn.label || btn.textContent,
        aria: btn.aria || btn.getAttribute("aria-label") || "",
        action: btn.action || btn.onclick,
      })),
    }));
  };

  const area = {
    children: [],
  };

  const receipt = (index, state, result = {}) => requests[index].resolve({
    requestId: requests[index].requestId || pendingStateMod.pending?.id,
    state,
    result,
  });
  const completed = index => receipt(index, "completed", {
    ok: true,
    threadId: "main",
    messageId: "queued-a",
    turnId: "active-turn",
    queueEpoch: "current",
    queueRevision: 2,
    queuedMessages: [],
  });

  const invoke = action => {
    triggerQueueAction(action, mainState.selectedId, "queued-a");
    // triggerQueueAction 同步发起底层 Promise；调用方在 resolve/reject 后 await settle() 即可完成收尾
    return settle(1);
  };

  const ctx = {
    get session() { return stateMod.session; },
    set session(v) { stateMod.setSession(v); },
    get connected() { return stateMod.getConnected(); },
    set connected(v) { stateMod.setConnected(v); },
    get busy() { return stateMod.getBusy(); },
    set busy(v) { stateMod.setBusy(v); },
    get stopping() { return stateMod.getStopping(); },
    set stopping(v) { stateMod.setStopping(v); },
    get selectedId() { return mainState.selectedId; },
    set selectedId(v) { mainState.selectedId = v; },
    get thread() { return mainState.thread; },
    set thread(v) { mainState.thread = v; },
    get turns() { return mainState.turns; },
    get pending() { return pendingStateMod.pending; },
    set pending(v) { pendingStateMod.setPending(v); },
    get pendingSteer() { return queueStateMod.pendingSteer; },
    set pendingSteer(v) { queueStateMod.setPendingSteer(v); },
    get recoveryGeneration() { return draftsMod.recoveryGeneration; },
    set recoveryGeneration(v) { draftsMod.setRecoveryGeneration(v); },
    get recoveryStore() { return recoveryStore; },
    set isActiveThread(fn) { isActiveThreadFn = fn; },
    set confirmAction(fn) { confirmActionFn = fn; },
    set applyScheduledMessageWithdrawal(fn) { applyWithdrawalFn = fn; },
    set reloadScheduledMessages(fn) { reloadScheduledFn = fn; },
    set recoverFailedInput(fn) { recoverFailedInputFn = fn; },
    set recoveryStorePut(fn) { recoveryStorePutFn = fn; },
    set confirmQueuedSteerDisplay(fn) { confirmQueuedSteerHook = fn; },
    mutate: (...args) => pendingMod.mutate(...args),
    resolvePending: (...args) => pendingMod.resolvePending(...args),
    savePending: (...args) => pendingStoreMod.savePending(...args),
    confirmQueuedSteerDisplay: (...args) => {
      if (confirmQueuedSteerHook) return confirmQueuedSteerHook(...args);
      return queueMod.confirmQueuedSteerDisplay(...args);
    },
    withSentMessageDisplays: (...args) => sentDisplayMod.withSentMessageDisplays(...args),
    ordinaryInputRecord: record => Boolean(record && ["send", "editMessage", "startThread"].includes(record.action)),
    pauseQueuedMessage: (tid, mid) => { triggerQueueAction("pauseQueued", tid, mid); return settle(1); },
    resumeQueuedMessage: (tid, mid) => { triggerQueueAction("resumeQueued", tid, mid); return settle(1); },
    steerQueuedMessage: (tid, mid) => { triggerQueueAction("steerQueued", tid, mid); return settle(1); },
    removeQueuedMessage: (tid, mid) => { triggerQueueAction("removeQueued", tid, mid); return settle(1); },
    stopGeneration: () => sendController.stopGeneration(),
    renderPending: () => {
      area.children = readPendingBanners();
    },
  };

  // 允许测试覆写 recoveryStore.put
  Object.defineProperty(recoveryStore, "put", {
    configurable: true,
    get: () => recoveryStorePutFn,
    set: fn => { recoveryStorePutFn = fn; },
  });

  return {
    context: ctx, requests, notices, refreshes, timers, draft, area, disk, clearedDrafts,
    receipt, completed, invoke,
  };
}

test("pauseQueued 与 resumeQueued 回执核对校验 messageId、兼容旧快照、空闲恢复补刷且 404 不误判引导成功", async () => {
  // 1) pauseQueued 走回执恢复（服务端带 messageId）：正常落盘并清除 pending。
  const h1 = await createQueuedReceiptHarness();
  h1.invoke("pauseQueued");
  h1.requests[0].reject(Object.assign(new Error("网络中断"), { code: 0 }));
  await settle();
  assert.equal(h1.context.pending.action, "pauseQueued");
  const check1 = h1.context.resolvePending();
  h1.receipt(1, "completed", {
    ok: true, threadId: "main", messageId: "queued-a", queueEpoch: "current", queueRevision: 2,
    queuedMessages: [{ id: "queued-a", text: "原队列正文", manualPaused: true, pausedReason: "已暂停自动发送，点击重试恢复" }],
  });
  await check1;
  assert.equal(h1.context.pending, null);
  assert.equal(h1.context.thread.queuedMessages[0].manualPaused, true);

  // 2) resumeQueued 走回执恢复（兼容旧版无 messageId 但有 queuedMessages 快照）且空闲态补调 scheduleReload。
  const h2 = await createQueuedReceiptHarness();
  h2.context.isActiveThread = () => false;
  h2.context.thread.queuedMessages = [{ id: "queued-a", text: "原队列正文", manualPaused: true }];
  h2.invoke("resumeQueued");
  h2.requests[0].reject(Object.assign(new Error("网络中断"), { code: 0 }));
  await settle();
  const check2 = h2.context.resolvePending();
  h2.receipt(1, "completed", {
    ok: true, threadId: "main", queueEpoch: "current", queueRevision: 3,
    queuedMessages: [{ id: "queued-a", text: "原队列正文", manualPaused: false, pausedReason: null }],
  });
  await check2;
  assert.equal(h2.context.pending, null, "兼容无 messageId 但含队列快照的旧版 resumeQueued 回执不得死锁");
  assert.ok(h2.refreshes.includes("scheduleReload"), "空闲态回执恢复 resumeQueued 应触发 scheduleReload");

  // 3) messageId 显式不匹配时仍保持拒绝并保留 pending；steerQueued 缺少 messageId 仍严格拒绝。
  const h3 = await createQueuedReceiptHarness();
  h3.invoke("pauseQueued");
  h3.requests[0].reject(Object.assign(new Error("网络中断"), { code: 0 }));
  await settle();
  const check3 = h3.context.resolvePending();
  h3.receipt(1, "completed", {
    ok: true, threadId: "main", messageId: "other-msg", queueEpoch: "current", queueRevision: 2, queuedMessages: [],
  });
  await check3;
  assert.equal(h3.context.pending?.action, "pauseQueued", "messageId 不匹配必须拒绝放行");

  // 4) Antigravity / Claude 场景下 pauseQueued 查回执 404 时，绝不误走 steerQueued 历史确认。
  const h4 = await createQueuedReceiptHarness({ side: "agy-thread-1" });
  h4.context.pauseQueuedMessage("agy-thread-1", "queued-a");
  h4.requests[0].reject(Object.assign(new Error("网络中断"), { code: 0 }));
  await settle();
  const check4 = h4.context.resolvePending();
  h4.requests[1].reject(Object.assign(new Error("not found"), { code: 404 }));
  await check4;
  assert.equal(h4.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0, "pauseQueued 遇 404 不得误判为引导成功");
  assert.equal(h4.context.pending?.receiptMissing, true);
  assert.equal(h4.requests.length, 2, "非 steerQueued 遇 404 不应再发 /api/read/queue 或 /api/read/history");

  // 5) 404 (receiptMissing) 与损坏 (unavailable) 终态必须开放“已人工确认”入口，弹窗使用队列语义文案，
  // 确认解锁后刷新队列避免死锁；若弹窗打开期间切换授权代次则拒绝误解锁。
  const confirmTitles = [];
  h4.context.confirmAction = async title => { confirmTitles.push(title); return true; };
  h4.context.renderPending();
  const banner404 = h4.area.children.at(-1);
  const manualBtn404 = banner404.children.find(node => node.label === "已人工确认");
  assert.ok(manualBtn404, "pauseQueued 404 终态必须提供已人工确认入口");
  await manualBtn404.action();
  await settle();
  assert.equal(confirmTitles[0], "解除队列操作锁定");
  assert.equal(h4.context.pending, null);
  assert.ok(h4.refreshes.includes("queue"), "人工确认解锁队列回执后应刷新队列同步服务端状态");

  const h5 = await createQueuedReceiptHarness();
  h5.context.confirmAction = async () => { h5.context.recoveryGeneration++; return true; };
  h5.context.savePending({
    id: "corrupted-rec", action: "resumeQueued", payload: { threadId: "main", messageId: "queued-a" },
    deviceId: "device-a", receiptSurface: "main", invalid: true, time: Date.now() - 60000,
  });
  h5.context.renderPending();
  const bannerUnavailable = h5.area.children.at(-1);
  const manualBtnUnavailable = bannerUnavailable.children.find(node => node.label === "已人工确认");
  assert.ok(manualBtnUnavailable, "损坏的 resumeQueued 回执必须提供已人工确认解锁入口");
  await manualBtnUnavailable.action();
  await settle();
  assert.ok(h5.context.pending, "确认弹窗期间切换授权代次不得误清 pending 或刷新队列");
  assert.deepEqual(h5.refreshes, []);

  // 6) resumeQueued 直接返回 409 或经回执核对返回 failed 时自动刷新队列；但 401 恢复期及 notSubmitted 本地拦截不得误刷队列。
  const h6 = await createQueuedReceiptHarness();
  h6.context.thread.queuedMessages = [{ id: "queued-a", text: "原队列正文", paused: true, manualPaused: true }];
  h6.invoke("resumeQueued");
  h6.requests[0].reject(Object.assign(new Error("该消息因异常或重启已暂停，请直接重试或引导"), { code: 409 }));
  await settle();
  assert.equal(h6.context.pending, null);
  assert.deepEqual(h6.refreshes, ["queue"], "resumeQueued 直接 409 失败后必须刷新队列同步为系统暂停态");

  const h7 = await createQueuedReceiptHarness();
  h7.invoke("resumeQueued");
  h7.requests[0].reject(Object.assign(new Error("网络中断"), { code: 0 }));
  await settle();
  const check7 = h7.context.resolvePending();
  h7.receipt(1, "failed", { ok: false, code: 409, message: "该消息因异常或重启已暂停，请直接重试或引导" });
  await check7;
  assert.equal(h7.context.pending, null);
  assert.deepEqual(h7.refreshes, ["queue"], "resumeQueued 回执核对 failed 后必须刷新队列同步状态");

  const h8 = await createQueuedReceiptHarness();
  h8.invoke("resumeQueued");
  h8.context.connected = false;
  h8.requests[0].reject(Object.assign(new Error("登录已失效"), { code: 401 }));
  await settle();
  assert.deepEqual(h8.refreshes, [], "401/断连恢复期不得误触发 reloadQueue");

  const h9 = await createQueuedReceiptHarness();
  h9.invoke("pauseQueued");
  h9.requests[0].reject(Object.assign(new Error("会话正在删除"), { code: 409, notSubmitted: true }));
  await settle();
  assert.deepEqual(h9.refreshes, [], "notSubmitted 本地拦截不得误触发 reloadQueue");
});

test("排队压缩仅在空闲时重试，成功回执也不伪造用户正文或引导占位", async () => {
  const h = await createQueuedReceiptHarness();
  h.context.thread.queuedMessages[0].action = "compact";
  h.invoke("steerQueued");
  await settle();
  assert.equal(h.requests.length, 0);
  h.context.isActiveThread = () => false;
  h.context.confirmQueuedSteerDisplay("main", "queued-a", { confirmed: true, deliveryState: "accepted" });
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0);
  h.invoke("steerQueued");
  assert.equal(h.context.pendingSteer, null);
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0);
  h.receipt(0, "completed", {
    ok: true, threadId: "main", queueEpoch: "current", queueRevision: 2, queuedMessages: [],
  });
  await settle();
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0);
  assert.equal(h.context.thread.queuedMessages.length, 0);
  assert.equal(h.draft.text, "操作期间保留的普通草稿");
});

test("历史编辑提交前持久保存修改文字，不能把普通输入框草稿误作编辑内容", async () => {
  const h = await createQueuedReceiptHarness();
  const writes = [];
  h.context.recoveryStore.put = async (_scope, entries) => { writes.push(...entries); };
  const ordinary = h.draft.text;
  const payload = {
    threadId: "main", turnId: "old-turn", messageId: "old-message",
    prompt: "修改后的历史问题", historyHead: "native-head", clientUserMessageId: "edited-client",
  };
  const submission = h.context.mutate("editMessage", payload, { reliable: true });
  await settle(2);
  const record = writes.find(entry => entry.kind === "pending").value;
  assert.equal(record.draft.text, payload.prompt);
  assert.equal(record.payload.clientUserMessageId, "edited-client");
  assert.equal(h.draft.text, ordinary, "编辑不能覆盖原有普通草稿");
  assert.equal(h.context.ordinaryInputRecord(record), true, "失败后的编辑文字可沿用草稿恢复");
  h.receipt(0, "completed", {
    ok: true, threadId: "main", deliveryState: "accepted", clientUserMessageId: "edited-client",
  });
  await submission;
  assert.equal(h.draft.text, ordinary);
});

test("Claude 引导确认前不展示正文，成功后保留一份消息", async () => {
  const h = await createQueuedReceiptHarness();
  h.context.thread.backend = "claude";
  h.invoke("steerQueued");
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0);
  h.receipt(0, "completed", {
    ok: true, threadId: "main", scope: "all",
    queuedMessages: h.context.thread.queuedMessages, queuedEdits: [],
  });
  await settle();
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 1);
  assert.equal(h.context.pendingSteer, null);
  assert.equal(h.context.pending, null);
  assert.equal(h.requests.length, 1);
  assert.equal(h.draft.text, "操作期间保留的普通草稿");
});

test("引导原生正文早于回执时按身份接收，确认前不凭同文问题展示消息", async () => {
  const h = await createQueuedReceiptHarness();
  h.context.thread.queuedMessages[0].clientUserMessageId = "old-client";
  h.invoke("steerQueued");
  const preview = h.context.pendingSteer;
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0);
  h.context.turns.set("active-turn", {
    id: "active-turn",
    status: "inProgress",
    items: [{
      id: "original", type: "userMessage", clientId: "initial-client",
      content: [{ type: "text", text: preview.text }],
    }],
  });
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 1,
    "同文初始问题不能被误判为引导已送达");
  h.context.turns.get("active-turn").items.push({
    id: "server-steer", type: "userMessage", clientId: "restored-client",
    restoreMessage: { id: "queued-a" }, content: [{ type: "text", text: preview.text }],
  });
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 2);
  h.completed(0);
  await settle();
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 2, "成功回执不能重复插入引导正文");
  assert.equal(h.context.pendingSteer, null);
  assert.equal(h.requests.length, 1);
});

test("引导成功后历史空档和迟到读取不移除正文，也不影响后续引导", async () => {
  const reload = deferred();
  const h = await createQueuedReceiptHarness({ refresh: () => reload.promise });
  h.invoke("steerQueued");
  const preview = h.context.pendingSteer;
  h.completed(0);
  await settle();
  assert.equal(h.context.pendingSteer, null);
  const displayed = h.context.withSentMessageDisplays().flatMap(turn => turn.items);
  assert.equal(displayed.length, 1);
  assert.equal(displayed[0].content[0].text, preview.text);
  reload.resolve();
  await settle();
  assert.equal(h.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 1,
    "成功后的读取缺项不能清掉已确认内容");

  const laterReload = deferred();
  const later = await createQueuedReceiptHarness({ refresh: () => laterReload.promise });
  later.invoke("steerQueued");
  later.completed(0);
  await settle();
  const nextPreview = { threadId: "main", messageId: "queued-b", text: "下一条消息" };
  later.context.pendingSteer = nextPreview;
  laterReload.resolve();
  await settle();
  assert.equal(later.context.pendingSteer, nextPreview);
});

test("已收到原生消息时回执立即确认，慢查询、旧授权和发送占位不能误判", async () => {
  const reads = [];
  const late = deferred();
  const current = {
    action: "send",
    deviceId: "device-a",
    payload: { threadId: "thread-a", clientUserMessageId: "client-a" },
  };
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  const mainState = { selectedId: "thread-a", turns: new Map() };

  await withHarnessMocks(
    {
      "core/pane-registry.js": createPaneRegistryMock(mainState).mock,
      "features/api.js": createApiMock(async (...args) => {
        reads.push(args);
        return late.promise;
      }),
      "features/conversation/receipt-context.js": {
        receiptNotice: () => {},
      },
    },
    async loader => {
      const [stateMod, pendingStateMod] = await Promise.all([
        loader.importModule("core/state.js"),
        loader.importModule("features/conversation/pending-state.js"),
      ]);
      stateMod.setSession({ device: { id: "device-a" }, capabilities: { queueSendRecovery: true } });

      const waiting = pendingStateMod.confirmPendingSend(current);
      assert.equal(reads.length, 1);
      mainState.turns.set("turn", {
        id: "turn",
        items: [{ type: "userMessage", id: "server-user", clientId: "client-a" }],
      });
      const accepted = await pendingStateMod.confirmPendingSend(current);
      assert.equal(accepted.deliveryState, "accepted");
      assert.equal(accepted.messageId, "server-user");
      assert.equal(reads.length, 1, "无需再查询已确认的原生消息");
      assert.equal(await pendingStateMod.confirmPendingSend({ ...current, deviceId: "other-device" }), null);
      assert.equal(await pendingStateMod.confirmPendingSend(current, { threadId: "other-thread" }), null);
      late.resolve({ confirmed: false });
      await waiting;
      for (const patch of [
        { pendingUserMessageAdmission: true },
        { id: null },
        { items: [{ type: "userMessage", clientId: "client-a", remotePendingInput: true }] },
        { items: [{ type: "steeringUserMessage", clientId: "client-a", status: "pending" }] },
      ]) {
        mainState.turns.set("turn", {
          id: "turn",
          items: [{ type: "userMessage", id: "server-user", clientId: "client-a" }],
          ...patch,
        });
        assert.equal(await pendingStateMod.confirmPendingSend(current), null);
      }
    },
    { globals: { document: doc, window: win, location: win.location } },
  );
});

test("侧边引导在实时轮次、重进历史与迟到旧状态中只显示一份正文", async () => {
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  const mainState = {
    turns: new Map(),
    itemVersions: new Map(),
    turnVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
  };

  await withHarnessMocks(
    {
      "core/pane-registry.js": createPaneRegistryMock(mainState).mock,
      "features/api.js": createApiMock(),
      "features/composer/skills.js": { ensureAntigravityCommandCatalog: () => {} },
      "features/conversation/pending-state.js": {
        pending: null,
        validSkillSelection: () => true,
        validQueuedImageSources: () => true,
        setPending: () => null,
        pendingSendRequest: null,
        setPendingSendRequest: () => null,
        reportMutationError: () => {},
        acceptedSendItem: () => null,
        confirmPendingSend: async () => null,
        sendNotDelivered: async () => false,
      },
    },
    async loader => {
      const [historyMod, transcriptEventsMod] = await Promise.all([
        loader.importModule("features/conversation/history.js"),
        loader.importModule("features/conversation/transcript-events.js"),
      ]);
      const steer = {
        id: "local",
        type: "steeringUserMessage",
        status: "accepted",
        serverUserMessageId: "server",
        clientUserMessageId: "logical",
        input: [{ type: "text", text: "补充正文" }],
      };
      const marker = { id: "server", type: "steered" };
      for (const items of [[steer, marker], [marker, steer]]) {
        const turn = historyMod.mergeHistoryTurn({ id: "turn", status: "completed", items }, 0);
        assert.equal(turn.items.length, 1);
        assert.equal(turn.items[0].type, "userMessage");
        assert.equal(turn.items[0].content[0].text, "补充正文");
        mainState.turns.set(turn.id, turn);
        assert.equal(transcriptEventsMod.mergeItemProjection(turn.items[0], marker).type, "userMessage");
        const stale = historyMod.mergeHistoryTurn({ id: "turn", status: "completed", items: [marker] }, 100);
        assert.equal(stale.items[0].type, "userMessage", "迟到旧分页不能再次抹掉正文");
        mainState.turns.clear();
      }
    },
    { globals: { document: doc, window: win, location: win.location } },
  );
});

test("定时消息撤回先可靠保存原输入，未知回执刷新后只查询原请求并回填一次", async () => {
  const first = await createQueuedReceiptHarness();
  const writes = [];
  const restored = [];
  first.context.recoveryStore.put = async (_scope, entries) => { writes.push(...entries); };
  first.context.applyScheduledMessageWithdrawal = async (record, result) => { restored.push([record.id, result]); };
  const payload = { threadId: "main", messageId: "scheduled-a", expectedUpdatedAtMs: 10 };
  const original = {
    ok: true, threadId: "main", messageId: "scheduled-a", sendAtMs: Date.now() + 60_000,
    draft: { threadId: "main", prompt: "完整原输入", files: [{ kind: "file", name: "原附件.txt" }] },
  };
  const operation = first.context.mutate("withdrawScheduledMessage", payload, { reliable: true, recoveryData: original });
  await settle();
  assert.equal(writes[0].kind, "pending");
  assert.deepEqual(writes[0].value.scheduledMessageData, original);
  assert.equal(writes[0].value.draft.text, first.draft.text);
  assert.equal(first.requests.length, 1);
  const id = first.requests[0].requestId;
  first.receipt(0, "unknown", { outcomeUnknown: true });
  await assert.rejects(operation, /未知/);
  assert.equal(first.requests[1].path, `/api/receipts/${id}`);
  first.receipt(1, "unknown", { outcomeUnknown: true });
  await settle();
  assert.equal(restored.length, 0);
  first.context.renderPending();
  assert.match(first.area.children[0].text, /定时消息撤回/);
  assert.deepEqual(first.area.children[0].children.map(node => node.label), ["查回执"]);

  const reopened = await createQueuedReceiptHarness({ disk: first.disk });
  reopened.context.applyScheduledMessageWithdrawal = async (record, result) => { restored.push([record.id, result]); };
  reopened.context.reloadScheduledMessages = async () => {};
  assert.equal(reopened.context.pending.invalid, undefined);
  const check = reopened.context.resolvePending();
  reopened.receipt(0, "completed", original);
  await check;
  assert.equal(restored.length, 1);
  assert.equal(restored[0][0], id);
  assert.equal(reopened.context.pending, null);
  assert.equal(reopened.requests.filter(request => request.path.startsWith("/api/action/")).length, 0);
  assert.equal(reopened.clearedDrafts.length, 0, "撤回不能走普通发送的清稿分支");
});

test("定时消息撤回无法可靠备份时不提交，回填失败继续保留原请求", async () => {
  const h = await createQueuedReceiptHarness();
  const payload = { threadId: "main", messageId: "scheduled-a", expectedUpdatedAtMs: 10 };
  h.context.recoveryStore.put = async () => { throw new Error("磁盘不可写"); };
  await assert.rejects(
    h.context.mutate("withdrawScheduledMessage", payload, { reliable: true, recoveryData: { draft: { prompt: "原文" } } }),
    /磁盘不可写/,
  );
  assert.equal(h.requests.length, 0);

  const next = await createQueuedReceiptHarness();
  next.context.applyScheduledMessageWithdrawal = async () => { throw new Error("草稿保存失败"); };
  const operation = next.context.mutate("withdrawScheduledMessage", payload, { reliable: true });
  await settle();
  next.receipt(0, "completed", { ok: true });
  await assert.rejects(operation, /草稿保存失败/);
  assert.ok(next.context.pending);
  assert.ok(next.timers.size);
});

test("队列引导和删除unknown保留原回执，刷新只读恢复且不清普通草稿", async () => {
  for (const action of ["steerQueued", "removeQueued"]) {
    const first = await createQueuedReceiptHarness();
    const original = structuredClone(first.draft);
    first.invoke(action);
    assert.equal(first.requests.length, 1);
    const id = first.requests[0].requestId;
    assert.equal(first.context.pending.id, id);
    first.receipt(0, "unknown", { ok: false, outcomeUnknown: true });
    await settle();
    assert.equal(first.context.withSentMessageDisplays().flatMap(turn => turn.items).length, 0,
      "未知引导回执不能展示正文");
    assert.equal(first.notices.length, 0, "快速返回未确认时不得抢先弹出错误提示");
    assert.equal(first.requests[1].path, `/api/receipts/${id}`);
    first.invoke(action);
    first.invoke(action === "steerQueued" ? "removeQueued" : "steerQueued");
    await settle();
    assert.equal(first.requests.length, 2, "未知期间不能再次引导、删除或普通发送补偿");
    first.receipt(1, "unknown", { ok: false, outcomeUnknown: true });
    await settle();
    assert.equal(first.context.pending.id, id);
    first.context.renderPending();
    assert.equal(first.area.children.length, 1, "真实 unknown 可以立即核对，不按等待时长推断异常");
    const banner = first.area.children[0];
    assert.match(banner.text, /正在确认队列.*结果/);
    assert.deepEqual(banner.children.map(node => node.label), ["查回执"]);
    assert.match(banner.children[0].aria, /只查询原队列操作回执/);
    assert.deepEqual(first.draft, original);

    const reopened = await createQueuedReceiptHarness({ disk: first.disk });
    assert.equal(reopened.context.pending.id, id, "刷新必须接受这两个既有动作的原记录");
    assert.equal(reopened.context.pending.invalid, undefined);
    reopened.draft.text = "刷新后继续编辑的新普通稿";
    const retained = structuredClone(reopened.draft);
    const recovery = reopened.context.resolvePending();
    assert.equal(reopened.requests.length, 1);
    assert.equal(reopened.requests[0].path, `/api/receipts/${id}`);
    reopened.completed(0);
    await recovery;
    assert.equal(reopened.context.pending, null);
    assert.equal(reopened.disk.getItem("elves-pending"), null);
    assert.deepEqual(reopened.draft, retained);
    assert.deepEqual(reopened.clearedDrafts, []);
    assert.equal(reopened.requests.filter(request => request.path.startsWith("/api/action/")).length, 0);
    assert.deepEqual(reopened.refreshes, [action === "steerQueued" ? "thread" : "queue"]);
    assert.equal(
      reopened.context.withSentMessageDisplays().flatMap(turn => turn.items).length,
      action === "steerQueued" ? 1 : 0,
      "原回执恢复后才确认引导正文，删除不产生正文",
    );
  }
});

test("队列写回包中断仍只查同一原回执，明确失败解锁且保留普通草稿", async () => {
  for (const action of ["steerQueued", "removeQueued"]) {
    const fixture = await createQueuedReceiptHarness();
    const original = structuredClone(fixture.draft);
    fixture.invoke(action);
    const id = fixture.requests[0].requestId;
    fixture.requests[0].reject(new TypeError("response body interrupted"));
    await settle();
    assert.equal(fixture.notices.length, 0, "传输中断不等于原生操作失败，等待原回执期间不立即弹红提示");
    assert.equal(fixture.context.pending.id, id);
    assert.equal(fixture.requests[1].path, `/api/receipts/${id}`);
    fixture.receipt(1, "failed", { ok: false, code: 409, message: "原队列已过期" });
    await settle();
    assert.ok(fixture.notices.some(item => item.error === true && item.message === "原队列已过期"));
    assert.equal(fixture.context.pending, null);
    assert.deepEqual(fixture.draft, original);
    assert.deepEqual(fixture.clearedDrafts, []);
    assert.equal(fixture.requests.filter(request => request.path.startsWith("/api/action/")).length, 1);
    assert.deepEqual(fixture.refreshes, []);
  }
});

test("队列写请求仍在途时并发读取的404不显示未确认，不重复提交", async () => {
  const h = await createQueuedReceiptHarness();
  h.invoke("steerQueued");
  const current = h.context.pending;
  const read = h.context.resolvePending(current);
  assert.equal(h.requests[1].path, `/api/receipts/${current.id}`);
  h.requests[1].reject(Object.assign(new Error("未找到"), { code: 404 }));
  await read;
  current.time -= 300000;
  h.context.renderPending();
  assert.equal(h.area.children.length, 0);
  assert.equal(h.context.pending, current);
  assert.deepEqual(h.notices, []);
  h.completed(0);
  await settle();
  assert.equal(h.context.pending, null);
  assert.equal(h.requests.filter(r => r.path.startsWith("/api/action/")).length, 1);
});

test("可靠权限提交明确409失败直接释放原回执，不留查回执横幅", async () => {
  const h = await createQueuedReceiptHarness();
  const action = h.context.mutate("setPermissions", { threadId: "main", permissionMode: "default" }, { reliable: true });
  h.requests[0].reject(Object.assign(new Error("权限配置已变化"), { code: 409 }));
  await assert.rejects(action, /权限配置已变化/);
  assert.equal(h.context.pending, null);
  assert.equal(h.requests.length, 1, "明确失败不需要查询原回执");
});

test("发送已明确失败时恢复草稿出错，不得再次改成送达未知", async () => {
  const h = await createQueuedReceiptHarness();
  h.context.pending = {
    id: "original",
    action: "send",
    deviceId: "device-a",
    receiptState: "unknown",
    payload: { threadId: "main", clientUserMessageId: "message", prompt: "保留原输入" },
  };
  h.context.recoverFailedInput = async () => { throw new Error("存储暂时不可用"); };
  const check = h.context.resolvePending();
  h.receipt(0, "failed", { ok: false, notSent: true, message: "原生明确拒绝" });
  await check;
  assert.equal(h.context.pending.receiptState, "failed");
  h.context.renderPending();
  assert.equal(h.area.children.length, 0, "失败后只保留草稿恢复错误，不再要求核对送达");
});

test("队列原回执404或结果身份不符继续保锁，不重复写入", async () => {
  for (const action of ["steerQueued", "removeQueued"]) {
    const fixture = await createQueuedReceiptHarness();
    fixture.invoke(action);
    const id = fixture.requests[0].requestId;
    fixture.receipt(0, "unknown", { ok: false, outcomeUnknown: true });
    await settle();
    fixture.requests[1].reject(Object.assign(new Error("original receipt missing"), { code: 404 }));
    await settle();
    assert.equal(fixture.context.pending.id, id);
    assert.equal(fixture.context.pending.receiptMissing, true);
    assert.deepEqual(fixture.notices, [], "不存在的回执保持页内提示，不反复弹红色错误");
    const check = fixture.context.resolvePending();
    fixture.receipt(2, "completed", { ok: true, threadId: "other-thread", messageId: "queued-a" });
    await check;
    assert.equal(fixture.context.pending.id, id);
    fixture.invoke(action);
    await settle();
    assert.equal(fixture.requests.filter(request => request.path.startsWith("/api/action/")).length, 1);
    assert.deepEqual(fixture.clearedDrafts, []);
  }
});

test("队列明确未派发的409立即结束等待，保留普通草稿且不查询不存在的回执", async () => {
  const h = await createQueuedReceiptHarness();
  const original = structuredClone(h.draft);
  h.invoke("steerQueued");
  h.requests[0].reject(Object.assign(new Error("验收入口未开放此操作"), { code: 409, notSubmitted: true }));
  await settle();
  assert.equal(h.context.pending, null);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.draft, original);
  assert.deepEqual(h.clearedDrafts, []);
});

test("Claude 旧队列回执缺失时，以原生接收记录和当前队列核对残留，不能凭404假定完成", async () => {
  for (const delivered of [true, false]) {
    const h = await createQueuedReceiptHarness();
    const original = structuredClone(h.draft);
    const threadId = "claude-12345678-1234-1234-1234-123456789abc";
    h.context.selectedId = threadId;
    h.context.thread.id = threadId;
    h.context.thread.backend = "claude";
    h.context.steerQueuedMessage(threadId, "queued-a");
    h.receipt(0, "unknown", { ok: false, outcomeUnknown: true });
    await settle();
    h.requests[1].reject(Object.assign(new Error("missing"), { code: 404 }));
    await settle();
    assert.equal(h.requests[2].path, "/api/read/queue");
    h.requests[2].resolve({ ok: true, threadId, queuedMessages: [{ id: "other-message" }], queuedEdits: [] });
    await settle();
    assert.equal(h.requests[3].path, "/api/read/history");
    h.requests[3].resolve({
      ok: true,
      threadId,
      data: [{ items: [{ type: "userMessage", clientId: delivered ? "queued-a" : "unrelated-message" }] }],
    });
    await settle();
    if (delivered) {
      assert.equal(h.context.pending, null);
      assert.deepEqual(h.context.thread.queuedMessages.map(message => message.id), ["other-message"]);
    } else {
      assert.equal(h.context.pending.receiptMissing, true);
      assert.equal(h.context.thread.queuedMessages[0].id, "queued-a");
    }
    assert.equal(h.requests.filter(request => request.path.startsWith("/api/action/")).length, 1);
    assert.deepEqual(h.notices, []);
    assert.deepEqual(h.draft, original);
    assert.deepEqual(h.clearedDrafts, []);
  }
});

test("正常可靠引导不等待后续会话读取，也不额外查询原回执", async () => {
  const read = deferred();
  const fixture = await createQueuedReceiptHarness({ refresh: () => read.promise });
  const original = structuredClone(fixture.draft);
  fixture.invoke("steerQueued");
  fixture.completed(0);
  await settle();
  assert.equal(fixture.context.pending, null);
  assert.deepEqual(fixture.refreshes, ["thread"]);
  assert.equal(fixture.requests.length, 1, "正常成功不串行追加回执或队列读取");
  assert.deepEqual(fixture.draft, original);
  read.resolve();
});

test("旧授权的可靠请求错误不显示旧提示，不查询回执或改新pending", async () => {
  for (const action of ["send", "steerQueued", "removeQueued"]) {
    for (const change of ["device", "created-at", "generation"]) {
      const fixture = await createQueuedReceiptHarness();
      const original = structuredClone(fixture.draft);
      const operation = fixture.context.mutate(
        action,
        { threadId: "main", messageId: "queued-a", prompt: "原提交", skills: [] },
        { reliable: true },
      ).catch(error => error);
      await settle(2);
      assert.equal(fixture.requests.length, 1);
      if (change === "generation") ++fixture.context.recoveryGeneration;
      else {
        fixture.context.session = {
          ...fixture.context.session,
          device: {
            id: change === "device" ? "device-b" : "device-a",
            createdAtMs: change === "created-at" ? 2 : 1,
          },
        };
      }
      const newPending = { id: "new-original-receipt", action: "send" };
      fixture.context.pending = newPending;
      fixture.requests[0].reject(Object.assign(new Error("old response failed"), { code: 503 }));
      await operation;
      assert.equal(fixture.context.pending, newPending);
      assert.deepEqual(fixture.notices, []);
      assert.equal(fixture.requests.length, 1);
      assert.deepEqual(fixture.refreshes, []);
      assert.deepEqual(fixture.draft, original);
    }
  }
});

test("停止回执cleanupPending仅提示清理尚未确认，正常清理仍显示原成功提示", async () => {
  for (const cleanupPending of [true, false]) {
    const fixture = await createQueuedReceiptHarness();
    const operation = fixture.context.stopGeneration();
    assert.equal(fixture.requests[0].path, "/api/action/stop");
    fixture.receipt(0, "completed", { ok: true, threadId: "main", cleanupPending });
    await operation;
    assert.equal(fixture.notices.length, 1);
    assert.match(fixture.notices[0].message, cleanupPending ? /后台终端清理尚未确认/ : /已请求停止并清理/);
    assert.equal(fixture.context.stopping, false);
    assert.equal(fixture.requests.length, 1);
  }
});

// ---- 9. 侧栏并发读合并 & 前后台生命周期退役测试（Tests #68–#72） ----

async function createSidebarReadHarness() {
  const reads = [];
  const notices = [];
  const doc = createMockDocument();
  const sidebarContent = doc.createElement("div");
  sidebarContent.id = "sidebar-content";
  const viewToggle = doc.createElement("button");
  viewToggle.id = "sidebar-view-toggle";
  const projectSelect = doc.createElement("select");
  projectSelect.id = "project-select";
  doc.body.append(sidebarContent, viewToggle, projectSelect);
  const win = createMockWindow(doc);

  const mainState = { selectedId: null, thread: null, turns: new Map() };
  const paneReg = createPaneRegistryMock(mainState, { refs: { projectSelect } });

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      location: win.location,
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
    },
    mocks: {
      "platform.js": createPlatformMock(),
      "workspace-preview.js": { normalizeWorkspacePreview: v => v, openWorkspacePreviewWindow: () => {} },
      "ui/button.js": createButtonMock(doc),
      "ui/dialog.js": createDialogMock(doc),
      "ui/dom.js": createDomModuleMock(doc, {
        "#sidebar-content": sidebarContent,
        "#sidebar-view-toggle": viewToggle,
        "#project-select": projectSelect,
      }),
      "ui/icons.js": createIconsMock(doc),
      "ui/input.js": createInputMock(doc),
      "ui/notice.js": createNoticeMock(message => notices.push(message)),
      "ui/popup.js": createPopupMock(),
      "core/pane-registry.js": paneReg.mock,
      "features/api.js": createApiMock(async (path, payload) => {
        assert.equal(path, "/api/read/sidebar");
        const request = { ...deferred(), payload };
        reads.push(request);
        return request.promise;
      }),
      "features/appearance/theme.js": { appearance: { projectThreadLimit: 5 } },
      "features/composer/new-chat.js": { changeCreationProject: () => {} },
      "features/conversation/selection.js": { startNewChat: () => {} },
      "features/messages/user-content.js": { markVisibleThreadRead: () => {} },
      "features/session/connection-state.js": {
        foregroundReadGeneration: 0,
        initialAuthenticationRequired: false,
        recordRuntimeDiagnostic: () => {},
        currentChannelMeasurements: () => [],
        markMessageChannelUnavailable: () => {},
      },
      "features/session/instances.js": createInstancesMock(),
      "features/session/open-in.js": createOpenInMock(doc),
      "features/sidebar/deletion-state.js": createDeletionStateMock(),
      "features/sidebar/filters.js": { projectTypeVisible: () => true, renderSessionFilter: () => {}, sessionTypeVisible: () => true },
      "features/sidebar/selected-thread-reconcile.js": { createSelectedThreadReconciler: () => ({ reconcile: () => {} }) },
      "features/sidebar/thread-deletion.js": createThreadDeletionMock(),
      "session-id-copy.js": { copySessionId: () => {}, formatSessionIdForCopy: id => id },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsReg, listStateMod, sidebarActions, listMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/sidebar/list-state.js"),
    loader.importModule("features/sidebar/actions.js"),
    loader.importModule("features/sidebar/list.js"),
  ]);

  stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, readOnly: false, serviceConnected: true });
  stateMod.setConnected(true);
  listStateMod.setSidebarFilterDeviceId("device-a");

  actionsReg.registerActions({
    mutate: async () => ({ ok: true }),
    loadSidebar: (...args) => listMod.loadSidebar(...args),
    renderSidebar: () => {},
    reloadThread: async () => {},
    selectThread: async () => {},
  });

  const snapshot = pinned => ({
    preferences: { mode: "list" },
    recent: pinned ? [] : [{ id: "main", title: "主会话" }],
    pinnedThreads: pinned ? [{ id: "main", title: "主会话" }] : [],
    projects: [],
    nextCursor: null,
  });

  const context = {
    get sidebar() { return stateMod.getSidebar(); },
    get sidebarBusy() { return sidebarActions.sidebarBusy; },
    loadSidebar: (...args) => listMod.loadSidebar(...args),
    changeSidebar: (...args) => sidebarActions.changeSidebar(...args),
  };

  return { context, reads, notices, snapshot };
}

test("并发侧栏普通读取共享原请求，不在完成后重复读取", async () => {
  const { context, reads, snapshot } = await createSidebarReadHarness();
  const first = context.loadSidebar();
  const second = context.loadSidebar();
  const poll = context.loadSidebar(null, { resourcePriority: "background" });
  assert.equal(reads.length, 1);
  reads[0].resolve(snapshot(false));
  await settle(2);
  assert.equal(reads.length, 1);
  await Promise.all([first, second, poll]);
  assert.equal(context.sidebar.recent[0].id, "main");
});

test("置顶完成时已有旧侧栏读取，必须补读并显示新的置顶结果", async () => {
  const { context, reads, snapshot, notices } = await createSidebarReadHarness();
  const oldRead = context.loadSidebar();
  const pin = context.changeSidebar({ threadId: "main", pinned: true });
  await settle(2);
  assert.equal(reads.length, 1);
  reads[0].resolve(snapshot(false));
  await settle(2);
  assert.equal(reads.length, 2);
  reads[1].resolve(snapshot(true));
  await Promise.all([oldRead, pin]);
  assert.equal(context.sidebar.pinnedThreads[0].id, "main");
  assert.equal(context.sidebar.recent.length, 0);
  assert.equal(context.sidebarBusy, false);
  assert.deepEqual(notices, []);
});

test("侧栏旧请求失败后仍完成已要求的新读取，普通并发读不增加第三次请求", async () => {
  const { context, reads, snapshot } = await createSidebarReadHarness();
  const first = context.loadSidebar();
  const fresh = context.loadSidebar(null, { fresh: true });
  reads[0].reject(new Error("旧读取失败"));
  await settle(2);
  assert.equal(reads.length, 2);
  const poll = context.loadSidebar();
  reads[1].resolve(snapshot(true));
  await settle(2);
  assert.equal(reads.length, 2);
  await Promise.all([first, fresh, poll]);
  assert.equal(context.sidebar.pinnedThreads[0].id, "main");
});

// [M1 VM 迁移] 原 2 条切片旧 history.js:loadHistory / historyRequest.latestPending 的前后台测试已改写为单源行为测试，
// 见 scripts/session-model.test.mjs“[M1] 单源 fetchSessionHistory 前后台代次隔离...”与 scripts/conversation-pane-parity.test.mjs Suite 7。

async function createLifecycleHarness() {
  const refreshes = [];
  const pendingWrite = new AbortController();
  const doc = createMockDocument();
  const win = createMockWindow(doc);
  let mainPaneOverride = null;

  const mainState = {
    selectedId: "thread-a",
    selectionVersion: 1,
    turns: new Map([["turn-a", { id: "turn-a", text: "保留已显示内容" }]]),
  };
  const draftsMap = new Map([["thread-a", "保留原草稿"]]);
  const paneReg = createPaneRegistryMock(mainState, {
    getMainPane: () => mainPaneOverride || paneReg.mainPane,
  });

  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
      location: win.location,
      navigator: { onLine: true },
      EventSource: { OPEN: 1, CLOSED: 2 },
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
    },
    mocks: {
      "attachments.js": createAttachmentsMock(),
      "channels.js": createChannelsMock(),
      "diagnostics.js": createDiagnosticsMock(),
      "platform.js": createPlatformMock(),
      "pwa.js": { isPwaStandalone: () => false },
      "ui/dom.js": createDomModuleMock(doc),
      "ui/notice.js": createNoticeMock(),
      "ui/popup.js": createPopupMock(),
      "core/pane-registry.js": paneReg.mock,
      "features/api.js": createApiMock(),
      "features/composer/draft-restore.js": createDraftRestoreMock(),
      "features/composer/scheduled-message.js": createScheduledMessageMock(),
      "features/conversation/event-sync.js": createEventSyncMock(),
      "features/conversation/events.js": { receive: () => {}, scheduleRelatedMenuRefresh: () => {} },
      "features/conversation/pending.js": { mutate: async () => ({}), resolvePending: async () => {} },
      "features/goal/status.js": createGoalStatusMock(),
      "features/messages/message-edit.js": createMessageEditMock(),
      "features/messages/media.js": {
        messageImage: () => null,
        resolvePendingFileReferencesInRoot: () => {},
        setMarkdown: () => {},
        installMarkdownRefresh: () => {},
        renderImageViewGroup: () => null,
        renderImageViewItem: () => null,
      },
      "features/queue/queued-edit.js": createQueuedEditMock(),
      "features/session/capabilities.js": createCapabilitiesMock({
        privateInputScope: s => s?.device?.id || null,
      }),
      "features/session/instances.js": createInstancesMock(),
      "features/settings/shared.js": {
        syncSharedSettings: () => {},
        refreshSharedSettings: async () => {},
        receiveSharedSettings: () => {},
        saveSharedSettings: async () => {},
      },
      "features/sidebar/list.js": {
        threadMenuOptions: () => [],
        projectMenuOptions: () => [],
        syncClientUnreadBadge: () => {},
        stopClientUnreadBadgePolling: () => {},
        startClientUnreadBadgePolling: () => {},
        loadSidebar: async () => {},
        installSidebarPrioritySortSync: () => {},
        isRecentPriorityPendingState: () => false,
        reconcileRecentPriorityStatusState: () => {},
        recentPriorityMenuOptions: () => [],
        renderSidebar: () => {},
        flushDeferredSidebarRender: () => {},
      },
    },
  });
  registerCleanup(() => loader.dispose());

  const [stateMod, actionsReg, connStateMod, selStateMod, listStateMod, pendingStateMod, draftsMod, lifecycleMod] = await Promise.all([
    loader.importModule("core/state.js"),
    loader.importModule("core/actions.js"),
    loader.importModule("features/session/connection-state.js"),
    loader.importModule("features/conversation/selection-state.js"),
    loader.importModule("features/sidebar/list-state.js"),
    loader.importModule("features/conversation/pending-state.js"),
    loader.importModule("features/composer/drafts.js"),
    loader.importModule("features/session/lifecycle.js"),
  ]);

  draftsMod.drafts.set("thread-a", "保留原草稿");
  stateMod.setSession({ device: { id: "device-a", createdAtMs: 1 }, serviceConnected: true });
  stateMod.setConnected(true);
  pendingStateMod.setPending({ id: "pending-write", state: "unknown", controller: pendingWrite });

  actionsReg.registerActions({
    loadSidebar: async () => {},
    reloadThread: async () => {
      const job = deferred();
      refreshes.push(job);
      await job.promise;
    },
    updateComposer: () => {},
    renderSidebar: () => {},
  });

  const context = {
    get refreshRequest() { return connStateMod.refreshRequest; },
    get selectionController() { return selStateMod.selectionController; },
    set selectionController(v) { selStateMod.setSelectionController(v); },
    get sidebarRequest() { return listStateMod.sidebarRequest; },
    set sidebarRequest(v) { listStateMod.setSidebarRequest(v); },
    get pending() { return pendingStateMod.pending; },
    get drafts() { return draftsMod.drafts; },
    get turns() { return mainState.turns; },
    getMainConversationPane: () => mainPaneOverride || paneReg.mainPane,
    setMainConversationPane: p => { mainPaneOverride = p; },
    refreshAll: (...args) => connStateMod.refreshAll(...args),
    retireForegroundReads: (...args) => lifecycleMod.retireForegroundReads(...args),
  };

  return { context, refreshes, pendingWrite };
}

test("后台刷新任务退役后不阻挡前台刷新，也不覆盖新刷新所有权", async () => {
  const { context, refreshes } = await createLifecycleHarness();
  const oldRefresh = context.refreshAll();
  const queuedAgain = context.refreshAll({ fresh: true });
  assert.equal(refreshes.length, 1, "在途刷新期间收到 fresh 请求应复用原任务并排入 again，不立即并发第二次刷新");
  context.retireForegroundReads();
  const newRefresh = context.refreshAll({ fresh: true });
  assert.equal(refreshes.length, 2, "退役后前台刷新必须立即启动新任务，不被旧任务阻挡");
  refreshes[0].resolve();
  await Promise.all([oldRefresh, queuedAgain]);
  const coalesced = context.refreshAll();
  assert.equal(refreshes.length, 2, "旧退役任务结束后既不得触发旧 again 刷新，也不得清空新刷新所有权");
  refreshes[1].resolve();
  await Promise.all([newRefresh, coalesced]);
});

test("后台只取消显示读取，保留原写请求、未知回执、草稿和已显示内容", async () => {
  const { context, pendingWrite } = await createLifecycleHarness();
  const selection = new AbortController();
  const sidebar = new AbortController();
  const abortedReasons = [];
  const origMainPane = context.getMainConversationPane();
  context.setMainConversationPane({ ...origMainPane, abortReads: reason => abortedReasons.push(reason) });
  context.selectionController = selection;
  context.sidebarRequest = { controller: sidebar };
  const pending = context.pending;
  const drafts = context.drafts;
  const turns = context.turns;
  context.retireForegroundReads();
  assert.equal(selection.signal.aborted, true);
  assert.equal(sidebar.signal.aborted, true);
  assert.equal(abortedReasons.length, 1, "退后台必须通过主面板 abortReads 取消前台显示读取");
  assert.equal(pendingWrite.signal.aborted, false);
  assert.equal(context.pending, pending);
  assert.equal(context.pending.state, "unknown");
  assert.equal(context.drafts, drafts);
  assert.equal(context.turns, turns);
  assert.equal(context.drafts.get("thread-a"), "保留原草稿");
});
